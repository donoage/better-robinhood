import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  computeDte,
  computeMidSubCents,
  computeSideFavorableMidSubCents,
  computeSpreadBps,
  EQUITY_MIN_TICKS,
  getEquityMarketSessionStatus,
  getTickForPrice,
  PENNY_MIN_TICKS,
  resolveOptionSessionRouting,
  roundToTick,
  WORKING_ORDER_STATE_SET,
  type BrokerOrder,
  type CockpitSnapshot,
  type CreatePriceTriggerRequest,
  type EquityOrderIntentInput,
  type EquityPosition,
  type EquityPriceBookSnapshot,
  type OptionAction,
  type OptionContractQuote,
  type OptionPosition,
  type SingleLegOrderIntent,
} from '@better-robinhood/shared';
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Crosshair,
  Layers,
  Link2,
  List,
  SlidersHorizontal,
} from 'lucide-react';
import { cockpitApi } from '../api/client';
import {
  PRIVACY_MASK_COMPACT,
  PRIVACY_MASK_QTY,
  redactSensitiveMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import { getOptionFlattenGuard } from '../lib/executionGuards';
import { HoldConfirmButton } from './HoldConfirmButton';
import { TickerLogo } from './TickerLogo';
import {
  makeEquityInstrumentKey,
  makeOptionInstrumentKey,
  publishLadderHover,
  subscribeChartHover,
} from '../lib/ladderChartSync';
import {
  buildLadderPriceRows,
  getTriggerChipKind,
  getTriggerColumnSide,
  type ExtendedPriceTrigger,
} from './tradeLadderLogic';
import { CockpitSelect, type CockpitSelectOption } from './CockpitSelect';

const ORDER_TEMPLATE_OPTIONS: readonly CockpitSelectOption<OrderTemplate>[] = [
  { value: 'Single', label: 'Standard', hint: 'Exact' },
  { value: 'SMART', label: 'SMART', hint: 'Mid→Touch' },
];
import {
  formatClockTime,
  formatCompactDollars,
  formatContractLabel,
  formatDteBadge,
  formatIntEnUs,
  formatPct,
  formatSubCentsPlain,
  generateUuidV4,
  GTH_MARK_BADGE_LABEL,
  GTH_MARK_TOOLTIP_LABEL,
} from '../utils/format';
import { formatCompactSize, isPassiveLadderPrice } from './tradeLadderLogic';

export interface TosTapePrint {
  id: string;
  tsMs: number;
  priceSubCents: number;
  size: number;
  side: 'up' | 'down' | 'flat';
}

export interface TosActiveTraderCellProps {
  slotId: string;
  mode: 'option' | 'equity';
  onChangeMode?: (nextMode: 'option' | 'equity') => void;
  snapshot: CockpitSnapshot | null;
  quote?: OptionContractQuote | null;
  position?: OptionPosition | null;
  availableOptions?: readonly OptionContractQuote[];
  onSelectOptionId?: (optionId: string) => void;
  equitySymbol?: string;
  equityPriceSubCents?: number | null;
  equityChangePct?: number | null;
  equityPosition?: EquityPosition | null;
  equityBook?: EquityPriceBookSnapshot | null;
  onChangeEquitySymbol?: (nextSymbol: string) => void;
  tapePrints: readonly TosTapePrint[];
  safetyMode: ExecutionSafetyMode;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  isFlatteningAll?: boolean;
  flatteningOptionIds?: ReadonlySet<string>;
  flattenLockedOptionIds?: ReadonlySet<string>;
  smartFastPace?: boolean;
  smartFallbackToMarket?: boolean;
  onSubmitOrder: (refId: string, intent: SingleLegOrderIntent) => Promise<boolean>;
  onCancelOrder: (brokerOrderId: string) => Promise<void>;
  onFlattenPosition: (pos: OptionPosition) => Promise<boolean | void>;
  onSubmitEquityOrder?: (refId: string, intent: EquityOrderIntentInput) => Promise<boolean>;
  onCancelEquityOrder?: (brokerOrderId: string) => Promise<void>;
  onFlattenEquityPosition?: (pos: EquityPosition, maxQuantity?: number) => Promise<boolean | void>;
  onCreatePriceTrigger?: (req: CreatePriceTriggerRequest) => Promise<void>;
  onCancelPriceTrigger?: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
  onLinkSymbol?: (symbol: string) => void;
  linkGroup?: number;
  onCycleLinkGroup?: () => void;
}

type OrderTemplate = 'Single' | 'SMART';
type RightPanelView = 'AT' | 'L2' | 'GREEKS';

interface PendingOrderConfirm {
  kind: 'ORDER';
  intent: SingleLegOrderIntent;
  label: string;
  tone: 'buy' | 'sell';
}

interface PendingEquityOrderConfirm {
  kind: 'EQUITY_ORDER';
  intent: EquityOrderIntentInput;
  label: string;
  tone: 'buy' | 'sell';
}

interface PendingFlattenConfirm {
  kind: 'FLATTEN';
  position: OptionPosition;
  label: string;
}

interface PendingEquityFlattenConfirm {
  kind: 'EQUITY_FLATTEN';
  position: EquityPosition;
  label: string;
}

interface PendingTriggerConfirm {
  kind: 'TRIGGER';
  request: CreatePriceTriggerRequest;
  positionType: 'long' | 'short';
  positionQty: number;
  label: string;
}

type PendingConfirm =
  | PendingOrderConfirm
  | PendingEquityOrderConfirm
  | PendingFlattenConfirm
  | PendingEquityFlattenConfirm
  | PendingTriggerConfirm;

interface StatusPill {
  tone: 'warn' | 'error' | 'info' | 'ok';
  text: string;
}

interface EquityLadderRow {
  key: string;
  priceSubCents: number;
  bidQty: number;
  askQty: number;
  isBid: boolean;
  isAsk: boolean;
  isLast: boolean;
  isAvg: boolean;
}

const OPTION_QTY_PRESETS = [1, 5, 10, 25] as const;
const EQUITY_QTY_PRESETS = [100, 300, 500] as const;
const LADDER_HALF_ROWS = 80; // 161 tick-aligned option rungs: deep range above & below mark in 2×1, 2×2, 2×3, and maximized views
const DOM_ROW_HEIGHT_PX = 20;
const DOM_OVERSCAN_ROWS = 8;
const EQUITY_L2_MAX_LEVELS = 40; // Keep L2 depth-bar normalization & imbalance telemetry capped at 40 levels per side
const DEFAULT_DOM_SPLIT_PCT = 62;
const MIN_DOM_SPLIT_PCT = 35;
const MAX_DOM_SPLIT_PCT = 80;
const CONFIRM_TIMEOUT_MS = 10_000;
const CONFIRM_ANTIBOUNCE_MS = 180;

function formatEquityQty(qty: number): string {
  if (!Number.isFinite(qty)) return '0';
  if (Number.isInteger(qty)) return String(qty);
  return qty.toFixed(2);
}

function formatCompactTelemetryDollars(cents: number, signed = false): string {
  const abs = Math.abs(cents) / 100;
  const prefix = cents < 0 ? '-' : signed && cents > 0 ? '+' : '';
  if (abs >= 1_000_000) return `${prefix}$${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${prefix}$${(abs / 1_000).toFixed(1)}k`;
  if (abs >= 100 || Math.abs(abs - Math.round(abs)) < 0.005) {
    return `${prefix}$${formatIntEnUs(Math.round(abs))}`;
  }
  return formatCompactDollars(cents, signed);
}

export function buildTosFlattenButtonKey(params: {
  mode: 'option' | 'equity';
  accountNumber: string;
  optionId?: string | null;
  equitySymbol?: string | null;
  positionType?: 'long' | 'short' | null;
  quantity?: number | null;
  safetyMode: ExecutionSafetyMode;
}): string {
  const target =
    params.mode === 'equity'
      ? `${(params.equitySymbol ?? '').trim().toUpperCase()}:long:${params.quantity ?? 0}`
      : `${params.optionId ?? ''}:${params.positionType ?? 'none'}:${params.quantity ?? 0}`;
  return `flatten:${params.accountNumber}:${params.mode}:${target}:${params.safetyMode}`;
}

export function isOvernightStaleStopTriggerBlocked(
  quote: Pick<OptionContractQuote, 'overnightStaleRth'> | null | undefined,
  position: Pick<OptionPosition, 'overnightStaleRth'> | null | undefined,
): boolean {
  return Boolean(quote?.overnightStaleRth || position?.overnightStaleRth);
}

export const TosActiveTraderCell: React.FC<TosActiveTraderCellProps> = React.memo(
  ({
    slotId,
    mode,
    onChangeMode,
    snapshot,
    quote = null,
    position = null,
    availableOptions = [],
    onSelectOptionId,
    equitySymbol = 'SPY',
    equityPriceSubCents = null,
    equityChangePct = null,
    equityPosition = null,
    equityBook = null,
    onChangeEquitySymbol,
    tapePrints,
    safetyMode,
    isLiveMode,
    isFrozenQuotes,
    isFlatteningAll = false,
    flatteningOptionIds,
    flattenLockedOptionIds,
    smartFastPace = false,
    smartFallbackToMarket = false,
    onSubmitOrder,
    onCancelOrder,
    onFlattenPosition,
    onSubmitEquityOrder,
    onCancelEquityOrder,
    onFlattenEquityPosition,
    onCreatePriceTrigger,
    onCancelPriceTrigger,
    onLinkSymbol,
    linkGroup = 0,
    onCycleLinkGroup,
  }) => {
    const policy = snapshot?.policy ?? null;
    const privacyMode = usePrivacyMode();
    const activeAccountNumber =
      snapshot?.activeAccountNumber ??
      position?.accountNumber ??
      equityPosition?.accountNumber ??
      '';
    const activeAccount = useMemo(
      () => snapshot?.accounts.find((a) => a.accountNumber === activeAccountNumber) ?? null,
      [snapshot?.accounts, activeAccountNumber],
    );
    const isAccountTradable = Boolean(activeAccount?.agenticAllowed);

    const rawNowMs = snapshot?.serverNowMs ?? Date.now();
    const nowMs = Math.floor(rawNowMs / 60_000) * 60_000;
    const [qty, setQty] = useState<number>(() => (mode === 'equity' ? 100 : 1));
    const [qtyDraft, setQtyDraft] = useState<string>(() => (mode === 'equity' ? '100' : '1'));
    const [template, setTemplate] = useState<OrderTemplate>('Single');
    const [autoSend, setAutoSend] = useState<boolean>(false);
    const [mainView, setMainView] = useState<RightPanelView>('AT');
    const [showAt, setShowAt] = useState<boolean>(true);
    const [showTs, setShowTs] = useState<boolean>(false);
    const [domSplitPct, setDomSplitPct] = useState<number>(DEFAULT_DOM_SPLIT_PCT);
    const [isDraggingSplit, setIsDraggingSplit] = useState<boolean>(false);
    const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
    const [confirmLocked, setConfirmLocked] = useState<boolean>(false);
    const [confirmRemainingSec, setConfirmRemainingSec] = useState<number>(
      Math.ceil(CONFIRM_TIMEOUT_MS / 1000),
    );
    const [statusPill, setStatusPill] = useState<StatusPill | null>(null);
    const [busy, setBusy] = useState<boolean>(false);

    // Editable equity symbol state
    const [editingSymbol, setEditingSymbol] = useState<boolean>(false);
    const [symbolDraft, setSymbolDraft] = useState<string>(equitySymbol);
    const symbolInputRef = useRef<HTMLInputElement | null>(null);
    const cancelSymbolOnBlurRef = useRef<boolean>(false);
    const domChartHoverRowRef = useRef<HTMLElement | null>(null);
    const equityLadderRowsRef = useRef<EquityLadderRow[]>([]);

    // Anchor price & virtualized DOM scroll state (never auto-centers while/after user scrolls)
    const [anchorSubCents, setAnchorSubCents] = useState<number>(0);
    const [equityAnchorSubCents, setEquityAnchorSubCents] = useState<number>(0);
    const [isHoveringDom, setIsHoveringDom] = useState<boolean>(false);
    const [userScrolledAway, setUserScrolledAway] = useState<boolean>(false);
    const [recenterNonce, setRecenterNonce] = useState<number>(0);
    const [domScrollTop, setDomScrollTop] = useState<number>(0);
    const [domViewportHeight, setDomViewportHeight] = useState<number>(320);
    const domScrollRef = useRef<HTMLDivElement | null>(null);
    const domScrollTopRef = useRef<number>(0);
    const domViewportHeightRef = useRef<number>(320);
    const domScrollRafRef = useRef<number | null>(null);
    const programmaticClearRafRef = useRef<number | null>(null);
    const isProgrammaticScrollRef = useRef<boolean>(false);
    const pendingRecenterRef = useRef<boolean>(false);
    const userScrolledAwayRef = useRef<boolean>(false);
    userScrolledAwayRef.current = userScrolledAway;
    const lastCenteredKeyRef = useRef<string>('');
    const splitContainerRef = useRef<HTMLDivElement | null>(null);
    const lastOptionIdRef = useRef<string | null>(null);
    const lastEquitySymRef = useRef<string>(equitySymbol);
    const prevModeRef = useRef<'option' | 'equity'>(mode);
    const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const busyRef = useRef<boolean>(false);
    const dragCleanupRef = useRef<(() => void) | null>(null);
    const pendingConfirmCreatedAtRef = useRef<number>(0);
    const confirmLockedRef = useRef<boolean>(false);
    confirmLockedRef.current = confirmLocked;

    const flashStatus = useCallback(
      (
        tone: StatusPill['tone'],
        text: string,
      ) => {
        if (statusTimerRef.current !== null) {
          clearTimeout(statusTimerRef.current);
        }
        setStatusPill({
          tone,
          text,
        });
        statusTimerRef.current = setTimeout(() => {
          statusTimerRef.current = null;
          setStatusPill(null);
        }, 4200);
      },
      [],
    );

    useEffect(() => {
      return () => {
        if (statusTimerRef.current !== null) {
          clearTimeout(statusTimerRef.current);
        }
        if (domScrollRafRef.current !== null) {
          window.cancelAnimationFrame(domScrollRafRef.current);
          domScrollRafRef.current = null;
        }
        if (programmaticClearRafRef.current !== null) {
          window.cancelAnimationFrame(programmaticClearRafRef.current);
          programmaticClearRafRef.current = null;
        }
        publishLadderHover(null);
        dragCleanupRef.current?.();
      };
    }, []);

    // Subscribe to Chart crosshair -> highlight matching DOM row at 60fps (0 React re-renders)
    const chartSyncOptionId = quote?.optionId ?? null;
    const chartSyncBelowTick = quote?.minTicks.belowTickSubCents ?? 100;
    const chartSyncAboveTick = quote?.minTicks.aboveTickSubCents ?? 100;
    const chartSyncCutoff = quote?.minTicks.cutoffPriceSubCents ?? 0;
    useEffect(() => {
      let lastSnappedPrice = -1;
      const clearHighlight = () => {
        lastSnappedPrice = -1;
        if (domChartHoverRowRef.current) {
          domChartHoverRowRef.current.removeAttribute('data-chart-hover');
          domChartHoverRowRef.current = null;
        }
      };
      if (!showAt || mainView !== 'AT') {
        clearHighlight();
        return;
      }
      const myKey =
        mode === 'option'
          ? chartSyncOptionId
            ? makeOptionInstrumentKey(chartSyncOptionId)
            : null
          : equitySymbol
            ? makeEquityInstrumentKey(equitySymbol)
            : null;
      if (!myKey) {
        clearHighlight();
        return;
      }
      const optTickSpec = {
        belowTickSubCents: chartSyncBelowTick,
        aboveTickSubCents: chartSyncAboveTick,
        cutoffPriceSubCents: chartSyncCutoff,
      };
      const unsub = subscribeChartHover((ev) => {
        if (!ev || ev.instrumentKey !== myKey || ev.priceSubCents <= 0) {
          clearHighlight();
          return;
        }
        const scroller = domScrollRef.current;
        if (!scroller) {
          clearHighlight();
          return;
        }
        let targetRowPrice = 0;
        if (mode === 'option') {
          targetRowPrice = roundToTick(ev.priceSubCents, optTickSpec, 'nearest');
        } else {
          // Match nearest rendered equity DOM row (handles $0.01, $0.10 >= $1k, $0.25 >= $4k, and L2 levels)
          const eqRows = equityLadderRowsRef.current;
          let bestDist = Infinity;
          for (const r of eqRows) {
            const dist = Math.abs(r.priceSubCents - ev.priceSubCents);
            if (dist < bestDist) {
              bestDist = dist;
              targetRowPrice = r.priceSubCents;
            }
          }
          if (targetRowPrice <= 0) {
            targetRowPrice = roundToTick(ev.priceSubCents, EQUITY_MIN_TICKS, 'nearest');
          }
        }
        if (targetRowPrice === lastSnappedPrice) return;
        lastSnappedPrice = targetRowPrice;
        const rowEl = scroller.querySelector<HTMLElement>(`[data-dom-row-price="${targetRowPrice}"]`);
        if (rowEl === domChartHoverRowRef.current) return;
        clearHighlight();
        if (rowEl) {
          rowEl.setAttribute('data-chart-hover', 'true');
          domChartHoverRowRef.current = rowEl;
        }
      });
      return () => {
        unsub();
        clearHighlight();
      };
    }, [
      showAt,
      mainView,
      mode,
      chartSyncOptionId,
      chartSyncBelowTick,
      chartSyncAboveTick,
      chartSyncCutoff,
      equitySymbol,
    ]);

    useEffect(() => {
      setSymbolDraft(equitySymbol);
    }, [equitySymbol]);

    useEffect(() => {
      if (editingSymbol) {
        symbolInputRef.current?.focus();
        symbolInputRef.current?.select();
      }
    }, [editingSymbol]);

    // Reset autoSend automatically whenever not ARMED_ONE_CLICK or not LIVE
    useEffect(() => {
      if (safetyMode !== 'ARMED_ONE_CLICK' || !isLiveMode) {
        setAutoSend(false);
      }
    }, [safetyMode, isLiveMode]);

    // Reset safe default quantity & view when flipping between Option and Stock modes
    useEffect(() => {
      if (prevModeRef.current === mode) return;
      prevModeRef.current = mode;
      const defaultQty = mode === 'equity' ? 100 : 1;
      setQty(defaultQty);
      setQtyDraft(String(defaultQty));
      if (mode === 'equity') {
        setMainView((v) => (v === 'GREEKS' ? 'AT' : v));
      }
    }, [mode]);

    // Clear staged confirmation if contract, account, position, acks, or safety regime change
    useEffect(() => {
      setPendingConfirm(null);
    }, [
      quote?.optionId,
      quote?.overnightStaleRth,
      equitySymbol,
      mode,
      safetyMode,
      isLiveMode,
      isFrozenQuotes,
      activeAccountNumber,
      position?.optionId,
      position?.positionType,
      position?.quantity,
      position?.availableQty,
      position?.overnightStaleRth,
      equityPosition?.symbol,
      equityPosition?.accountNumber,
      equityPosition?.quantity,
      equityPosition?.availableQty,
    ]);

    // Inline 2-step confirmation anti-bounce (180ms), 10s auto-timeout, and Escape dismiss
    useEffect(() => {
      if (!pendingConfirm) {
        pendingConfirmCreatedAtRef.current = 0;
        setConfirmLocked(false);
        setConfirmRemainingSec(Math.ceil(CONFIRM_TIMEOUT_MS / 1000));
        return;
      }
      const createdAtMs = Date.now();
      pendingConfirmCreatedAtRef.current = createdAtMs;
      setConfirmLocked(true);
      setConfirmRemainingSec(Math.ceil(CONFIRM_TIMEOUT_MS / 1000));

      const antiBounceTimer = setTimeout(() => {
        setConfirmLocked(false);
      }, CONFIRM_ANTIBOUNCE_MS);

      const countdownInterval = setInterval(() => {
        const remMs = CONFIRM_TIMEOUT_MS - (Date.now() - createdAtMs);
        if (remMs <= 0) {
          setPendingConfirm(null);
        } else {
          setConfirmRemainingSec(Math.ceil(remMs / 1000));
        }
      }, 1_000);

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          setPendingConfirm(null);
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => {
        clearTimeout(antiBounceTimer);
        clearInterval(countdownInterval);
        window.removeEventListener('keydown', onKeyDown);
      };
    }, [pendingConfirm]);

    // Option pricing math
    const minTicks = quote?.minTicks ?? PENNY_MIN_TICKS;
    const minTickFloor = Math.max(100, minTicks.belowTickSubCents);

    const safeBidSubCents =
      quote && quote.bidSubCents > 0 ? roundToTick(quote.bidSubCents, minTicks, 'down') : 0;
    const safeAskSubCents =
      quote && quote.askSubCents > 0 ? roundToTick(quote.askSubCents, minTicks, 'up') : 0;
    const liveMidSubCents = quote
      ? computeMidSubCents(quote.bidSubCents, quote.askSubCents, minTicks, undefined, quote.markSubCents)
      : 0;
    const liveMarkSubCents = quote
      ? quote.markSubCents > 0
        ? quote.markSubCents
        : liveMidSubCents
      : 0;
    const roundedMarkSubCents =
      quote && liveMarkSubCents > 0 ? roundToTick(liveMarkSubCents, minTicks, 'nearest') : 0;
    const roundedLastSubCents =
      quote && quote.lastTradeSubCents > 0
        ? roundToTick(quote.lastTradeSubCents, minTicks, 'nearest')
        : 0;
    const roundedAvgCostSubCents =
      quote && position && position.averageCostPerShareSubCents > 0
        ? roundToTick(position.averageCostPerShareSubCents, minTicks, 'nearest')
        : 0;

    // Keep anchor stable unless switching contracts, initializing, or mark drifts outside the middle band
    useEffect(() => {
      if (mode !== 'option') return;
      const optId = quote?.optionId ?? null;
      const targetCenter =
        roundedMarkSubCents > 0
          ? roundedMarkSubCents
          : safeBidSubCents > 0 && safeAskSubCents > 0
            ? roundToTick(Math.round((safeBidSubCents + safeAskSubCents) / 2), minTicks, 'nearest')
            : safeAskSubCents > 0
              ? safeAskSubCents
              : safeBidSubCents > 0
                ? safeBidSubCents
                : minTickFloor;

      if (optId !== lastOptionIdRef.current) {
        lastOptionIdRef.current = optId;
        userScrolledAwayRef.current = false;
        setUserScrolledAway(false);
        setAnchorSubCents(targetCenter);
        return;
      }
      if (isHoveringDom || userScrolledAway || targetCenter <= 0) return;
      if (anchorSubCents <= 0) {
        setAnchorSubCents(targetCenter);
        return;
      }
      const tickStep = Math.max(minTickFloor, getTickForPrice(anchorSubCents, minTicks));
      const halfBand = Math.floor(LADDER_HALF_ROWS / 2) * tickStep;
      if (Math.abs(targetCenter - anchorSubCents) > halfBand) {
        setAnchorSubCents(targetCenter);
      }
    }, [
      mode,
      quote?.optionId,
      roundedMarkSubCents,
      safeBidSubCents,
      safeAskSubCents,
      minTicks,
      minTickFloor,
      isHoveringDom,
      userScrolledAway,
      anchorSubCents,
    ]);

    const dte = quote ? computeDte(quote.expirationDate, nowMs) : 1;
    const is0Dte = mode === 'option' && Boolean(quote) && dte <= 0;
    const spreadBps = quote ? computeSpreadBps(quote.bidSubCents, quote.askSubCents) : 0;
    const isWideSpread =
      mode === 'option' &&
      Boolean(quote) &&
      !quote?.overnightStaleRth &&
      (Boolean(quote?.overnightMarkOnly) || spreadBps >= (policy?.spreadWarningBps ?? 500));
    const allowShortOptions = policy?.allowShortOptions ?? true;
    const allowMarketOrders = policy?.allowMarketOrders ?? true;

    const quoteRouting = quote
      ? resolveOptionSessionRouting({
          nowMs,
          symbol: quote.symbol,
          expirationDate: quote.expirationDate,
          settleOnOpen: quote.settleOnOpen ?? position?.settleOnOpen,
          overnightMarkOnly: quote.overnightMarkOnly,
          overnightStaleRth: quote.overnightStaleRth,
          markSubCents: quote.markSubCents,
        })
      : null;
    const isOvernightLiveMark = Boolean(quoteRouting?.hasGthLiveMark);
    const isExtendedCurb = Boolean(quoteRouting?.isExtendedOrAllHours);
    const isMarketDisabledOutsideRth = Boolean(quoteRouting?.marketOrdersBlocked);

    const heldLongQty = position && position.positionType === 'long' ? position.availableQty : 0;
    const heldShortQty = position && position.positionType === 'short' ? position.availableQty : 0;

    // Deduplicated options for dropdown
    const selectorOptions = useMemo(() => {
      const map = new Map<string, OptionContractQuote>();
      if (quote) {
        map.set(quote.optionId, quote);
      }
      for (const opt of availableOptions) {
        if (!map.has(opt.optionId)) {
          map.set(opt.optionId, opt);
        }
      }
      return Array.from(map.values());
    }, [availableOptions, quote]);

    // Working broker orders for this option contract (or equity symbol in Stock mode)
    const equityWorkingOrders = useMemo(() => {
      if (mode !== 'equity' || !equitySymbol || !snapshot?.equityOrders) {
        return [];
      }
      const sym = equitySymbol.trim().toUpperCase();
      return snapshot.equityOrders.filter((order) => {
        if (!WORKING_ORDER_STATE_SET.has(order.state.toLowerCase())) return false;
        if (activeAccountNumber && order.accountNumber !== activeAccountNumber) return false;
        return order.symbol.trim().toUpperCase() === sym;
      });
    }, [mode, equitySymbol, snapshot?.equityOrders, activeAccountNumber]);

    const contractWorkingOrders = useMemo(() => {
      if (mode !== 'option' || !quote?.optionId || !snapshot?.brokerOrders) {
        return [] as BrokerOrder[];
      }
      return snapshot.brokerOrders.filter((order) => {
        if (order.isMultiLeg) return false;
        if (!WORKING_ORDER_STATE_SET.has(order.state.toLowerCase())) return false;
        if (activeAccountNumber && order.accountNumber !== activeAccountNumber) return false;
        return order.legs[0]?.optionId === quote.optionId;
      });
    }, [mode, quote?.optionId, snapshot?.brokerOrders, activeAccountNumber]);

    const armedOptionTriggers = useMemo<ExtendedPriceTrigger[]>(() => {
      if (mode !== 'option' || !quote?.optionId || !snapshot?.priceTriggers) {
        return [];
      }
      return (snapshot.priceTriggers as ExtendedPriceTrigger[]).filter((t) => {
        if (t.optionId !== quote.optionId) return false;
        if (activeAccountNumber && t.accountNumber !== activeAccountNumber) return false;
        if (t.status !== 'ARMED' && t.status !== 'TRIGGERED') return false;
        return t.priceBasis === 'OPTION_MARK';
      });
    }, [mode, quote?.optionId, snapshot?.priceTriggers, activeAccountNumber]);

    const {
      workingBuyCount,
      workingSellCount,
      buyOrdersByPrice,
      sellOrdersByPrice,
      equityBuyOrdersByPrice,
      equitySellOrdersByPrice,
      buyTriggersByPrice,
      sellTriggersByPrice,
    } = useMemo(() => {
      let buyCount = 0;
      let sellCount = 0;
      const buyMap = new Map<number, BrokerOrder[]>();
      const sellMap = new Map<number, BrokerOrder[]>();
      const eqBuyMap = new Map<number, typeof equityWorkingOrders>();
      const eqSellMap = new Map<number, typeof equityWorkingOrders>();
      const buyTrigMap = new Map<number, ExtendedPriceTrigger[]>();
      const sellTrigMap = new Map<number, ExtendedPriceTrigger[]>();
      if (mode === 'equity') {
        for (const order of equityWorkingOrders) {
          const px =
            order.limitPriceSubCents != null && order.limitPriceSubCents > 0
              ? roundToTick(order.limitPriceSubCents, EQUITY_MIN_TICKS, 'nearest')
              : 0;
          if (order.side === 'buy') {
            buyCount += 1;
            if (px > 0) {
              const list = eqBuyMap.get(px) ?? [];
              list.push(order);
              eqBuyMap.set(px, list);
            }
          } else {
            sellCount += 1;
            if (px > 0) {
              const list = eqSellMap.get(px) ?? [];
              list.push(order);
              eqSellMap.set(px, list);
            }
          }
        }
        return {
          workingBuyCount: buyCount,
          workingSellCount: sellCount,
          buyOrdersByPrice: buyMap,
          sellOrdersByPrice: sellMap,
          equityBuyOrdersByPrice: eqBuyMap,
          equitySellOrdersByPrice: eqSellMap,
          buyTriggersByPrice: buyTrigMap,
          sellTriggersByPrice: sellTrigMap,
        };
      }
      for (const order of contractWorkingOrders) {
        const leg = order.legs[0];
        if (!leg) continue;
        const px =
          order.limitPriceSubCents > 0
            ? (roundToTick(order.limitPriceSubCents, minTicks, 'nearest') as number)
            : roundedMarkSubCents;
        if (leg.side === 'buy') {
          buyCount += 1;
          const list = buyMap.get(px) ?? [];
          list.push(order);
          buyMap.set(px, list);
        } else {
          sellCount += 1;
          const list = sellMap.get(px) ?? [];
          list.push(order);
          sellMap.set(px, list);
        }
      }
      for (const trigger of armedOptionTriggers) {
        const px = roundToTick(trigger.targetUnderlyingSubCents, minTicks, 'nearest');
        const side = getTriggerColumnSide(trigger);
        if (side === 'buy') {
          const list = buyTrigMap.get(px) ?? [];
          list.push(trigger);
          buyTrigMap.set(px, list);
        } else {
          const list = sellTrigMap.get(px) ?? [];
          list.push(trigger);
          sellTrigMap.set(px, list);
        }
      }
      return {
        workingBuyCount: buyCount,
        workingSellCount: sellCount,
        buyOrdersByPrice: buyMap,
        sellOrdersByPrice: sellMap,
        equityBuyOrdersByPrice: eqBuyMap,
        equitySellOrdersByPrice: eqSellMap,
        buyTriggersByPrice: buyTrigMap,
        sellTriggersByPrice: sellTrigMap,
      };
    }, [
      mode,
      equityWorkingOrders,
      contractWorkingOrders,
      armedOptionTriggers,
      minTicks,
      roundedMarkSubCents,
    ]);

    // Full tick-aligned price ladder for Option DOM (161 rungs centered on live mark/anchor, O(N) incremental)
    const hasOptionQuote = mode === 'option' && Boolean(quote);
    const belowTickSubCents = minTicks.belowTickSubCents;
    const aboveTickSubCents = minTicks.aboveTickSubCents;
    const cutoffPriceSubCents = minTicks.cutoffPriceSubCents;
    const optionLadderPrices = useMemo(() => {
      if (!hasOptionQuote) return [] as number[];
      const center = anchorSubCents > 0 ? anchorSubCents : roundedMarkSubCents || minTickFloor;
      return buildLadderPriceRows(
        center,
        { belowTickSubCents, aboveTickSubCents, cutoffPriceSubCents },
        LADDER_HALF_ROWS,
      );
    }, [
      hasOptionQuote,
      anchorSubCents,
      roundedMarkSubCents,
      belowTickSubCents,
      aboveTickSubCents,
      cutoffPriceSubCents,
      minTickFloor,
    ]);

    const optionCenterPrice = useMemo(() => {
      if (optionLadderPrices.length === 0) return 0;
      if (roundedMarkSubCents > 0 && optionLadderPrices.includes(roundedMarkSubCents)) {
        return roundedMarkSubCents;
      }
      if (anchorSubCents > 0 && optionLadderPrices.includes(anchorSubCents)) {
        return anchorSubCents;
      }
      return optionLadderPrices[Math.floor(optionLadderPrices.length / 2)] ?? 0;
    }, [optionLadderPrices, roundedMarkSubCents, anchorSubCents]);

    const optionMaxBookSize = useMemo(() => {
      const b = quote?.bidSize ?? 0;
      const a = quote?.askSize ?? 0;
      return Math.max(1, b, a);
    }, [quote?.bidSize, quote?.askSize]);

    // Only consume equityBook when its symbol matches active symbol
    const matchedEquityBook = useMemo(() => {
      if (!equityBook) return null;
      const bookSym = equityBook.symbol.trim().toUpperCase();
      const targetEqSym = equitySymbol.trim().toUpperCase();
      const targetOptSym = quote?.symbol?.trim().toUpperCase() ?? '';
      if (mode === 'equity') {
        return targetEqSym && bookSym === targetEqSym ? equityBook : null;
      }
      if ((targetEqSym && bookSym === targetEqSym) || (targetOptSym && bookSym === targetOptSym)) {
        return equityBook;
      }
      return null;
    }, [equityBook, equitySymbol, quote?.symbol, mode]);

    const l2DisplaySymbol = (
      matchedEquityBook?.symbol ||
      (mode === 'option' ? equitySymbol || quote?.symbol || '' : equitySymbol)
    )
      .trim()
      .toUpperCase();

    // Sorted L2 book & imbalance telemetry (gated so option-mode AT/Greeks pods skip sorting)
    const needsEquityBook = mode === 'equity' || mainView === 'L2';
    const {
      sortedEquityBids,
      sortedEquityAsks,
      l2MaxDepthQty,
      l2TotalBidQty,
      l2TotalAskQty,
      l2BidImbalancePct,
    } = useMemo(() => {
      if (!needsEquityBook || !matchedEquityBook) {
        return {
          sortedEquityBids: [] as EquityPriceBookSnapshot['bids'],
          sortedEquityAsks: [] as EquityPriceBookSnapshot['asks'],
          l2MaxDepthQty: 1,
          l2TotalBidQty: 0,
          l2TotalAskQty: 0,
          l2BidImbalancePct: 50,
        };
      }
      const rawBids = (matchedEquityBook.bids ?? []).filter((b) => b.priceSubCents > 0);
      const rawAsks = (matchedEquityBook.asks ?? []).filter((a) => a.priceSubCents > 0);
      const descBids = [...rawBids]
        .sort((a, b) => b.priceSubCents - a.priceSubCents)
        .slice(0, EQUITY_L2_MAX_LEVELS);
      const ascAsks = [...rawAsks]
        .sort((a, b) => a.priceSubCents - b.priceSubCents)
        .slice(0, EQUITY_L2_MAX_LEVELS);
      let maxQty = 1;
      let totalBid = 0;
      let totalAsk = 0;
      for (const b of descBids) {
        if (b.quantity > maxQty) maxQty = b.quantity;
        totalBid += b.quantity;
      }
      for (const a of ascAsks) {
        if (a.quantity > maxQty) maxQty = a.quantity;
        totalAsk += a.quantity;
      }
      const totalAll = totalBid + totalAsk;
      const bidPct = totalAll > 0 ? Math.round((totalBid / totalAll) * 100) : 50;
      return {
        sortedEquityBids: descBids,
        sortedEquityAsks: ascAsks,
        l2MaxDepthQty: maxQty,
        l2TotalBidQty: totalBid,
        l2TotalAskQty: totalAsk,
        l2BidImbalancePct: bidPct,
      };
    }, [needsEquityBook, matchedEquityBook]);

    // Equity L2 best bid/ask and ladder rows
    const equityBestBid = useMemo(() => {
      if (sortedEquityBids.length > 0) {
        return sortedEquityBids[0]!.priceSubCents;
      }
      return equityPosition && equityPosition.bidSubCents > 0 ? equityPosition.bidSubCents : 0;
    }, [sortedEquityBids, equityPosition]);

    const equityBestAsk = useMemo(() => {
      if (sortedEquityAsks.length > 0) {
        return sortedEquityAsks[0]!.priceSubCents;
      }
      return equityPosition && equityPosition.askSubCents > 0 ? equityPosition.askSubCents : 0;
    }, [sortedEquityAsks, equityPosition]);

    const equityLivePrice =
      equityPriceSubCents && equityPriceSubCents > 0
        ? equityPriceSubCents
        : equityPosition && equityPosition.lastPriceSubCents > 0
          ? equityPosition.lastPriceSubCents
          : equityBestBid > 0 && equityBestAsk > 0
            ? Math.round((equityBestBid + equityBestAsk) / 2)
            : 0;

    // Keep equity fallback anchor stable so $0.01 ticks never shift DOM rows under the cursor
    useEffect(() => {
      if (mode !== 'equity') return;
      if (lastEquitySymRef.current !== equitySymbol) {
        lastEquitySymRef.current = equitySymbol;
        userScrolledAwayRef.current = false;
        setUserScrolledAway(false);
        setEquityAnchorSubCents(equityLivePrice > 0 ? equityLivePrice : 0);
        return;
      }
      if (equityAnchorSubCents <= 0 && equityLivePrice > 0) {
        setEquityAnchorSubCents(equityLivePrice);
      }
    }, [mode, equitySymbol, equityLivePrice, equityAnchorSubCents]);

    const { equityLadderRows, equityCenterKey, equityMaxDepthQty, hasRealEquityBook } = useMemo(() => {
      if (mode !== 'equity') {
        return {
          equityLadderRows: [] as EquityLadderRow[],
          equityCenterKey: '',
          equityMaxDepthQty: 1,
          hasRealEquityBook: false,
        };
      }
      const avgPx = equityPosition?.averageCostSubCents ?? 0;

      if (sortedEquityBids.length > 0 || sortedEquityAsks.length > 0) {
        const topAsksDesc = [...sortedEquityAsks].reverse();
        const topBidsDesc = sortedEquityBids;

        const bestAskPx = sortedEquityAsks[0]?.priceSubCents ?? 0;
        const bestBidPx = sortedEquityBids[0]?.priceSubCents ?? 0;

        let maxQty = 1;
        const rows: EquityLadderRow[] = [];

        for (const lvl of topAsksDesc) {
          if (lvl.quantity > maxQty) maxQty = lvl.quantity;
          rows.push({
            key: `ask-${lvl.priceSubCents}`,
            priceSubCents: lvl.priceSubCents,
            bidQty: 0,
            askQty: lvl.quantity,
            isBid: false,
            isAsk: lvl.priceSubCents === bestAskPx,
            isLast: equityLivePrice > 0 && Math.abs(lvl.priceSubCents - equityLivePrice) <= 50,
            isAvg: avgPx > 0 && Math.abs(lvl.priceSubCents - avgPx) <= 50,
          });
        }
        for (const lvl of topBidsDesc) {
          if (lvl.quantity > maxQty) maxQty = lvl.quantity;
          rows.push({
            key: `bid-${lvl.priceSubCents}`,
            priceSubCents: lvl.priceSubCents,
            bidQty: lvl.quantity,
            askQty: 0,
            isBid: lvl.priceSubCents === bestBidPx,
            isAsk: false,
            isLast: equityLivePrice > 0 && Math.abs(lvl.priceSubCents - equityLivePrice) <= 50,
            isAvg: avgPx > 0 && Math.abs(lvl.priceSubCents - avgPx) <= 50,
          });
        }

        const spreadRow =
          rows.find((r) => r.isBid) ??
          rows.find((r) => r.isAsk) ??
          rows[Math.floor(rows.length / 2)];

        return {
          equityLadderRows: rows,
          equityCenterKey: spreadRow?.key ?? '',
          equityMaxDepthQty: maxQty,
          hasRealEquityBook: true,
        };
      }

      const rows: EquityLadderRow[] = [];
      let centerKey = '';
      const anchorPx = equityAnchorSubCents > 0 ? equityAnchorSubCents : equityLivePrice;
      if (anchorPx > 0) {
        const tickStep =
          anchorPx >= 40_000_000
            ? 2500
            : anchorPx >= 10_000_000
              ? 1000
              : 100;
        const center = Math.max(tickStep, Math.round(anchorPx / tickStep) * tickStep);
        const liveSnapped =
          equityLivePrice > 0
            ? Math.max(tickStep, Math.round(equityLivePrice / tickStep) * tickStep)
            : center;
        const seenPx = new Set<number>();
        for (let offset = LADDER_HALF_ROWS; offset >= -LADDER_HALF_ROWS; offset--) {
          const px = Math.max(tickStep, center + offset * tickStep);
          if (seenPx.has(px)) continue;
          seenPx.add(px);
          const key = `tick-${px}`;
          if (px === liveSnapped || (centerKey === '' && offset === 0)) centerKey = key;
          rows.push({
            key,
            priceSubCents: px,
            bidQty: 0,
            askQty: 0,
            isBid: equityBestBid > 0 && Math.abs(px - equityBestBid) < tickStep,
            isAsk: equityBestAsk > 0 && Math.abs(px - equityBestAsk) < tickStep,
            isLast: px === liveSnapped,
            isAvg: avgPx > 0 && Math.abs(px - avgPx) < tickStep,
          });
        }
      }
      return {
        equityLadderRows: rows,
        equityCenterKey: centerKey,
        equityMaxDepthQty: 1,
        hasRealEquityBook: false,
      };
    }, [
      mode,
      sortedEquityBids,
      sortedEquityAsks,
      equityPosition,
      equityAnchorSubCents,
      equityLivePrice,
      equityBestBid,
      equityBestAsk,
    ]);
    equityLadderRowsRef.current = equityLadderRows;

    const isHoveringDomRef = useRef(isHoveringDom);
    isHoveringDomRef.current = isHoveringDom;

    const optionCenterIdx = useMemo(() => {
      if (mode !== 'option' || optionLadderPrices.length === 0) return -1;
      const idx = optionLadderPrices.indexOf(optionCenterPrice);
      return idx >= 0 ? idx : Math.floor(optionLadderPrices.length / 2);
    }, [mode, optionLadderPrices, optionCenterPrice]);

    const equityCenterIdx = useMemo(() => {
      if (mode !== 'equity' || equityLadderRows.length === 0) return -1;
      const idx = equityLadderRows.findIndex((r) => r.key === equityCenterKey);
      return idx >= 0 ? idx : Math.floor(equityLadderRows.length / 2);
    }, [mode, equityLadderRows, equityCenterKey]);

    const activeCenterIdx = mode === 'option' ? optionCenterIdx : equityCenterIdx;
    const activeCenterIdxRef = useRef(activeCenterIdx);
    activeCenterIdxRef.current = activeCenterIdx;
    const totalRowsRef = useRef<number>(0);
    totalRowsRef.current = mode === 'option' ? optionLadderPrices.length : equityLadderRows.length;

    // O(1) arithmetic DOM centering — zero offsetTop / clientHeight / scrollTop forced synchronous layouts
    const scrollDomToCenter = useCallback((forceWrite = false) => {
      const container = domScrollRef.current;
      const idx = activeCenterIdxRef.current;
      if (!container || idx < 0) return;
      const viewH =
        container.clientHeight > 0
          ? container.clientHeight
          : domViewportHeightRef.current > 0
            ? domViewportHeightRef.current
            : 320;
      const maxScroll = Math.max(0, totalRowsRef.current * DOM_ROW_HEIGHT_PX - viewH);
      const targetTop = Math.max(
        0,
        Math.min(maxScroll, Math.round(idx * DOM_ROW_HEIGHT_PX - viewH / 2 + DOM_ROW_HEIGHT_PX / 2)),
      );
      if (forceWrite || Math.abs(domScrollTopRef.current - targetTop) >= 1) {
        isProgrammaticScrollRef.current = true;
        if (programmaticClearRafRef.current !== null) {
          window.cancelAnimationFrame(programmaticClearRafRef.current);
        }
        domScrollTopRef.current = targetTop;
        container.scrollTop = targetTop;
        setDomScrollTop(targetTop);
        programmaticClearRafRef.current = window.requestAnimationFrame(() => {
          programmaticClearRafRef.current = null;
          isProgrammaticScrollRef.current = false;
        });
      }
    }, []);

    const handleUserDomScrollIntent = useCallback(() => {
      if (isProgrammaticScrollRef.current) {
        isProgrammaticScrollRef.current = false;
        if (programmaticClearRafRef.current !== null) {
          window.cancelAnimationFrame(programmaticClearRafRef.current);
          programmaticClearRafRef.current = null;
        }
      }
      pendingRecenterRef.current = false;
    }, []);

    const handleDomScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
      const container = e.currentTarget;
      const nextTop = container.scrollTop;
      domScrollTopRef.current = nextTop;

      if (!isProgrammaticScrollRef.current && activeCenterIdxRef.current >= 0) {
        const viewH = container.clientHeight || domViewportHeightRef.current || 320;
        const maxScroll = Math.max(0, totalRowsRef.current * DOM_ROW_HEIGHT_PX - viewH);
        const expectedCenter = Math.max(
          0,
          Math.min(
            maxScroll,
            Math.round(activeCenterIdxRef.current * DOM_ROW_HEIGHT_PX - viewH / 2 + DOM_ROW_HEIGHT_PX / 2),
          ),
        );
        const delta = Math.abs(nextTop - expectedCenter);
        if (delta > DOM_ROW_HEIGHT_PX * 1.5) {
          if (!userScrolledAwayRef.current) {
            userScrolledAwayRef.current = true;
            setUserScrolledAway(true);
          }
        } else if (delta <= 10) {
          if (userScrolledAwayRef.current) {
            userScrolledAwayRef.current = false;
            setUserScrolledAway(false);
          }
        }
      }

      if (domScrollRafRef.current !== null) return;
      domScrollRafRef.current = window.requestAnimationFrame(() => {
        domScrollRafRef.current = null;
        setDomScrollTop(domScrollTopRef.current);
      });
    }, []);

    const handleExplicitCenterDom = useCallback(() => {
      userScrolledAwayRef.current = false;
      setUserScrolledAway(false);
      if (mode === 'option' && roundedMarkSubCents > 0) {
        setAnchorSubCents(roundedMarkSubCents);
      } else if (mode === 'equity' && equityLivePrice > 0) {
        setEquityAnchorSubCents(equityLivePrice);
      }
      pendingRecenterRef.current = true;
      setRecenterNonce((n) => n + 1);
    }, [mode, roundedMarkSubCents, equityLivePrice]);

    // Execute explicit recenter right after updated anchor/rows commit to the DOM
    useLayoutEffect(() => {
      if (!pendingRecenterRef.current) return;
      if (!showAt || mainView !== 'AT' || activeCenterIdx < 0) return;
      pendingRecenterRef.current = false;
      scrollDomToCenter(true);
    }, [recenterNonce, optionLadderPrices, equityLadderRows, activeCenterIdx, showAt, mainView, scrollDomToCenter]);

    // Track DOM viewport height & re-center ONLY when user has not scrolled away
    useEffect(() => {
      if (!showAt || mainView !== 'AT') return;
      const container = domScrollRef.current;
      if (!container) return;
      const initH = Math.round(container.clientHeight);
      if (initH > 0 && Math.abs(initH - domViewportHeightRef.current) >= 4) {
        domViewportHeightRef.current = initH;
        setDomViewportHeight(initH);
      }
      if (typeof ResizeObserver === 'undefined') return;
      let lastH = domViewportHeightRef.current;
      let rafId = 0;
      const ro = new ResizeObserver((entries) => {
        const h = Math.round(entries[0]?.contentRect.height ?? container.clientHeight);
        if (h > 0 && Math.abs(h - lastH) >= 4) {
          lastH = h;
          domViewportHeightRef.current = h;
          window.cancelAnimationFrame(rafId);
          rafId = window.requestAnimationFrame(() => {
            setDomViewportHeight(h);
            if (!isHoveringDomRef.current && !userScrolledAwayRef.current) {
              scrollDomToCenter();
            }
          });
        }
      });
      ro.observe(container);
      return () => {
        window.cancelAnimationFrame(rafId);
        ro.disconnect();
      };
    }, [showAt, mainView, scrollDomToCenter]);

    // Auto-center ONLY on initial mount or contract/symbol/mode switch — never fight user scrolling!
    useEffect(() => {
      if (!showAt || mainView !== 'AT') return;
      if (activeCenterIdx < 0) return;
      const contextKey = `${mode}|${mode === 'option' ? (quote?.optionId ?? '') : equitySymbol}`;
      const isNewContext = lastCenteredKeyRef.current !== contextKey;
      if (isNewContext) {
        lastCenteredKeyRef.current = contextKey;
        userScrolledAwayRef.current = false;
        setUserScrolledAway(false);
        scrollDomToCenter(true);
        return;
      }
      // Restore previously saved scroll offset if user peeked at L2/Greeks and returned
      const container = domScrollRef.current;
      if (container && domScrollTopRef.current >= 0 && Math.abs(container.scrollTop - domScrollTopRef.current) >= 4) {
        isProgrammaticScrollRef.current = true;
        container.scrollTop = domScrollTopRef.current;
        if (programmaticClearRafRef.current !== null) {
          window.cancelAnimationFrame(programmaticClearRafRef.current);
        }
        programmaticClearRafRef.current = window.requestAnimationFrame(() => {
          programmaticClearRafRef.current = null;
          isProgrammaticScrollRef.current = false;
        });
      }
    }, [
      mode,
      showAt,
      mainView,
      quote?.optionId,
      equitySymbol,
      activeCenterIdx,
      scrollDomToCenter,
    ]);

    const domLiveOffscreenDir: 'above' | 'below' | null = useMemo(() => {
      if (!showAt || mainView !== 'AT' || activeCenterIdx < 0) return null;
      const rowTop = activeCenterIdx * DOM_ROW_HEIGHT_PX;
      const rowBottom = rowTop + DOM_ROW_HEIGHT_PX;
      if (rowBottom < domScrollTop + 4) return 'above';
      if (rowTop > domScrollTop + domViewportHeight - 4) return 'below';
      return null;
    }, [showAt, mainView, activeCenterIdx, domScrollTop, domViewportHeight]);

    // Vertical resize handle drag between DOM (AT) and Time & Sales (TS)
    const handleStartSplitDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const container = splitContainerRef.current;
      if (!container) return;

      dragCleanupRef.current?.();
      setIsDraggingSplit(true);

      const updateWidth = (clientX: number) => {
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) return;
        const pct = ((clientX - rect.left) / rect.width) * 100;
        const clamped = Math.max(MIN_DOM_SPLIT_PCT, Math.min(MAX_DOM_SPLIT_PCT, pct));
        setDomSplitPct(clamped);
      };

      const onPointerMove = (moveEvent: PointerEvent) => {
        updateWidth(moveEvent.clientX);
      };

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
        window.removeEventListener('blur', onPointerUp);
        document.body.style.cursor = '';
        dragCleanupRef.current = null;
        setIsDraggingSplit(false);
      };

      const onPointerUp = () => {
        cleanup();
      };

      document.body.style.cursor = 'col-resize';
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
      window.addEventListener('blur', onPointerUp);
      dragCleanupRef.current = cleanup;
    }, []);

    const handleHoverWarmQuote = useCallback(() => {
      if (mode === 'option' && quote?.optionId && isLiveMode) {
        void cockpitApi.warmQuote(quote.optionId, { source: 'hover' });
      }
    }, [mode, quote?.optionId, isLiveMode]);

    const handleIntentWarmQuote = useCallback(() => {
      if (mode === 'option' && quote?.optionId && isLiveMode) {
        void cockpitApi.warmQuote(quote.optionId, { source: 'intent' });
      }
    }, [mode, quote?.optionId, isLiveMode]);

    // Safety & action helpers
    const resolveOptionAction = useCallback(
      (side: 'buy' | 'sell'): { action: OptionAction; blockedReason?: string } => {
        if (side === 'buy') {
          if (position?.positionType === 'short') {
            if (qty <= heldShortQty) return { action: 'BTC' };
            return {
              action: 'BTC',
              blockedReason:
                heldShortQty > 0
                  ? `Only ${privacyMode ? PRIVACY_MASK_QTY : heldShortQty} short avail`
                  : 'Short qty locked by working orders',
            };
          }
          return { action: 'BTO' };
        }
        if (position?.positionType === 'long') {
          if (qty <= heldLongQty) return { action: 'STC' };
          return {
            action: 'STC',
            blockedReason:
              heldLongQty > 0
                ? `Only ${privacyMode ? PRIVACY_MASK_QTY : heldLongQty} long avail`
                : 'Long qty locked by working orders',
          };
        }
        if (!allowShortOptions) {
          return { action: 'STO', blockedReason: 'STO disabled in Risk Policy' };
        }
        return { action: 'STO' };
      },
      [position?.positionType, qty, heldShortQty, heldLongQty, allowShortOptions, privacyMode],
    );

    const hasPlaceEquityCap = snapshot?.equityCapabilities?.hasPlaceEquityOrder ?? false;

    const checkLiveOrderGates = useCallback((): string | null => {
      if (mode === 'equity') {
        if (!hasPlaceEquityCap || !onSubmitEquityOrder) {
          return 'Equity orders not supported on this MCP server';
        }
        if (!equitySymbol || !activeAccountNumber) {
          return 'Select a stock symbol';
        }
      } else if (!quote || !activeAccountNumber) {
        return 'Select an option contract';
      }
      if (!isLiveMode) {
        return 'READ-ONLY';
      }
      if (isFrozenQuotes) {
        return 'FROZEN';
      }
      if (!isAccountTradable) {
        return 'Read-Only';
      }
      return null;
    }, [mode, hasPlaceEquityCap, onSubmitEquityOrder, equitySymbol, quote, activeAccountNumber, isLiveMode, isFrozenQuotes, isAccountTradable]);

    const canDirectFire = isLiveMode && safetyMode === 'ARMED_ONE_CLICK' && autoSend;

    const executeEquityIntentNow = useCallback(
      async (intent: EquityOrderIntentInput, label: string) => {
        if (!onSubmitEquityOrder || busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
          const ok = await onSubmitEquityOrder(generateUuidV4(), intent);
          if (ok) flashStatus('ok', `Sent ${label}`);
          else flashStatus('error', 'Equity order rejected');
        } catch {
          flashStatus('error', 'Equity order failed');
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [onSubmitEquityOrder, flashStatus],
    );

    const stageOrSendEquityOrder = useCallback(
      (params: { side: 'buy' | 'sell'; orderType: 'market' | 'limit' | 'smart_chase'; limitPriceSubCents: number }) => {
        const gateErr = checkLiveOrderGates();
        if (gateErr) {
          flashStatus('warn', gateErr);
          return;
        }
        const sym = equitySymbol.trim().toUpperCase();
        const eqSession = getEquityMarketSessionStatus(nowMs);
        const marketHours = eqSession.is24HourSession
          ? 'all_day_hours'
          : eqSession.isExtendedHours
            ? 'extended_hours'
            : 'regular_hours';
        const effectiveOrderType =
          params.orderType === 'market' && !eqSession.isRegularHours ? 'limit' : params.orderType;
        if (effectiveOrderType === 'limit' && params.limitPriceSubCents <= 0) {
          flashStatus('warn', `No live ${sym} quote available for Limit order`);
          return;
        }
        const roundedLimit =
          (effectiveOrderType === 'limit' || effectiveOrderType === 'smart_chase') &&
          params.limitPriceSubCents > 0
            ? roundToTick(
                params.limitPriceSubCents,
                EQUITY_MIN_TICKS,
                params.side === 'buy' ? 'up' : 'down',
              )
            : 0;
        const intent: EquityOrderIntentInput = {
          accountNumber: activeAccountNumber,
          symbol: sym,
          side: params.side,
          orderType: effectiveOrderType,
          quantity: Math.max(1, Math.trunc(qty)),
          limitPriceSubCents: roundedLimit,
          timeInForce: 'gfd',
          marketHours,
          skipBrokerReview: true,
          ackWideSpread: false,
          ackCollarOverride: false,
          smartFastPace,
          smartFallbackToMarket,
        };
        const typeTag =
          effectiveOrderType === 'market'
            ? 'MKT'
            : effectiveOrderType === 'smart_chase'
              ? 'SMART'
              : `@ $${formatSubCentsPlain(roundedLimit)}`;
        const label = `${params.side.toUpperCase()} ${intent.quantity} ${sym} ${typeTag}`;
        const mustConfirm =
          params.orderType === 'market' || effectiveOrderType === 'market';
        if (canDirectFire && !mustConfirm) {
          void executeEquityIntentNow(intent, label);
        } else {
          setPendingConfirm({ kind: 'EQUITY_ORDER', intent, label, tone: params.side });
        }
      },
      [
        checkLiveOrderGates,
        flashStatus,
        equitySymbol,
        nowMs,
        activeAccountNumber,
        qty,
        smartFastPace,
        smartFallbackToMarket,
        canDirectFire,
        executeEquityIntentNow,
      ],
    );

    const executeIntentNow = useCallback(
      async (intent: SingleLegOrderIntent, label: string) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
          const ok = await onSubmitOrder(generateUuidV4(), intent);
          if (ok) {
            flashStatus('ok', `Sent ${label}`);
          } else {
            flashStatus('warn', `Rejected: ${label}`);
          }
        } catch {
          flashStatus('error', `Failed: ${label}`);
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [onSubmitOrder, flashStatus],
    );

    const stageOrSendOptionOrder = useCallback(
      (params: {
        side: 'buy' | 'sell';
        orderType: 'limit' | 'market' | 'smart_chase';
        limitPriceSubCents: number;
        ackCollarOverride?: boolean;
      }) => {
        const gateErr = checkLiveOrderGates();
        if (gateErr) {
          flashStatus(mode === 'equity' ? 'info' : 'warn', gateErr);
          return;
        }
        if (!quote || !activeAccountNumber) return;

        const { action, blockedReason } = resolveOptionAction(params.side);
        if (blockedReason) {
          flashStatus('warn', blockedReason);
          return;
        }

        if (quote.overnightStaleRth) {
          flashStatus('warn', 'Stale RTH quote — execution blocked awaiting 24/5 mark');
          return;
        }

        if (params.orderType === 'market') {
          if (!allowMarketOrders) {
            flashStatus('warn', 'Market orders disabled in Risk Policy');
            return;
          }
          if (isMarketDisabledOutsideRth) {
            flashStatus('warn', 'Market orders disabled outside RTH — use SMART or Limit');
            return;
          }
          if (params.side === 'buy' && safeAskSubCents <= 0) {
            flashStatus('warn', 'No live ask quote — cannot MKT buy');
            return;
          }
          if (params.side === 'sell' && safeBidSubCents <= 0) {
            flashStatus('warn', 'Zero bid — cannot MKT sell');
            return;
          }
        }

        const resolvedPriceSubCents =
          params.limitPriceSubCents > 0
            ? params.limitPriceSubCents
            : roundedMarkSubCents > 0
              ? roundedMarkSubCents
              : quote.markSubCents;

        if (resolvedPriceSubCents <= 0) {
          flashStatus('warn', 'No valid quote price');
          return;
        }

        const safeLimitPrice = Math.max(
          minTickFloor,
          roundToTick(resolvedPriceSubCents, minTicks, 'nearest'),
        );

        const intent: SingleLegOrderIntent = {
          accountNumber: activeAccountNumber,
          optionId: quote.optionId,
          symbol: quote.symbol,
          strikeSubCents: quote.strikeSubCents,
          expirationDate: quote.expirationDate,
          optionType: quote.optionType,
          action,
          orderType: params.orderType,
          quantity: Math.max(1, Math.trunc(qty)),
          limitPriceSubCents: safeLimitPrice,
          timeInForce: 'gfd',
          marketHours: isExtendedCurb ? 'regular_curb_hours' : 'regular_hours',
          skipBrokerReview: true,
          ack0dte: true,
          ackWideSpread: true,
          ackCollarOverride: params.ackCollarOverride ?? false,
          smartMaxSteps: smartFastPace ? 2 : 3,
          smartFastPace,
          smartFallbackToMarket: isMarketDisabledOutsideRth
            ? false
            : smartFallbackToMarket && allowMarketOrders,
        };

        const typeTag =
          params.orderType === 'market'
            ? 'MKT'
            : params.orderType === 'smart_chase'
              ? 'SMART'
              : `@ $${formatSubCentsPlain(safeLimitPrice)}`;
        const label = `${action} ${intent.quantity}× ${typeTag}`;

        // Always keep 2-step inline confirmation for STO and opening MKT orders even when autoSend is checked
        const isClose = action === 'STC' || action === 'BTC';
        const mustConfirm = action === 'STO' || (!isClose && params.orderType === 'market');

        if (canDirectFire && !mustConfirm) {
          void executeIntentNow(intent, label);
        } else {
          setPendingConfirm({
            kind: 'ORDER',
            intent,
            label,
            tone: params.side,
          });
        }
      },
      [
        checkLiveOrderGates,
        flashStatus,
        mode,
        quote,
        activeAccountNumber,
        resolveOptionAction,
        allowMarketOrders,
        isExtendedCurb,
        isMarketDisabledOutsideRth,
        safeAskSubCents,
        safeBidSubCents,
        roundedMarkSubCents,
        minTickFloor,
        minTicks,
        qty,
        smartFastPace,
        smartFallbackToMarket,
        canDirectFire,
        executeIntentNow,
      ],
    );

    const handleMarketButtonClick = useCallback(
      (side: 'buy' | 'sell') => {
        const gateErr = checkLiveOrderGates();
        if (gateErr) {
          flashStatus('warn', gateErr);
          return;
        }
        if (mode === 'equity') {
          const fallbackPx = equityPriceSubCents ?? equityPosition?.lastPriceSubCents ?? 0;
          const refPx =
            side === 'buy'
              ? equityBestAsk > 0
                ? equityBestAsk
                : fallbackPx
              : equityBestBid > 0
                ? equityBestBid
                : fallbackPx;
          stageOrSendEquityOrder({
            side,
            orderType: template === 'SMART' ? 'smart_chase' : 'market',
            limitPriceSubCents: refPx,
          });
          return;
        }

        if (!quote) {
          flashStatus('warn', 'Select an option contract');
          return;
        }
        if (quote.overnightStaleRth) {
          flashStatus('warn', 'Stale RTH quote — execution blocked awaiting 24/5 mark');
          return;
        }

        const markAnchorSubCents =
          roundedMarkSubCents > 0
            ? roundedMarkSubCents
            : quote.markSubCents > 0
              ? roundToTick(quote.markSubCents, minTicks, 'nearest')
              : 0;

        if (template === 'Single') {
          if (isMarketDisabledOutsideRth) {
            const extLimitPrice =
              side === 'buy'
                ? safeAskSubCents || markAnchorSubCents
                : safeBidSubCents || markAnchorSubCents;
            if (extLimitPrice <= 0) {
              flashStatus('warn', 'No valid quote or GTH mark price');
              return;
            }
            stageOrSendOptionOrder({
              side,
              orderType: 'limit',
              limitPriceSubCents: extLimitPrice,
            });
            return;
          }
          if (!allowMarketOrders) {
            flashStatus('warn', 'Market orders disabled in Risk Policy');
            return;
          }
          if (side === 'buy' && safeAskSubCents <= 0) {
            flashStatus('warn', 'No live ask quote — cannot MKT buy');
            return;
          }
          if (side === 'sell' && safeBidSubCents <= 0) {
            flashStatus('warn', 'Zero bid — cannot MKT sell');
            return;
          }
          stageOrSendOptionOrder({
            side,
            orderType: 'market',
            limitPriceSubCents: side === 'buy' ? safeAskSubCents : safeBidSubCents,
          });
          return;
        }

        const hasSmartAnchor =
          isOvernightLiveMark || (side === 'buy' ? safeAskSubCents > 0 : safeBidSubCents > 0);
        if (!hasSmartAnchor) {
          flashStatus(
            'warn',
            side === 'buy'
              ? 'No live ask quote for SMART buy — use LIMIT'
              : 'No live bid quote for SMART sell — use LIMIT',
          );
          return;
        }
        const smartRefPrice = isOvernightLiveMark
          ? markAnchorSubCents
          : computeSideFavorableMidSubCents(
              side,
              quote.bidSubCents,
              quote.askSubCents,
              minTicks,
              quote.markSubCents,
            );
        stageOrSendOptionOrder({
          side,
          orderType: 'smart_chase',
          limitPriceSubCents: smartRefPrice > 0 ? smartRefPrice : markAnchorSubCents,
        });
      },
      [
        mode,
        quote,
        flashStatus,
        checkLiveOrderGates,
        equityPriceSubCents,
        equityPosition,
        equityBestAsk,
        equityBestBid,
        stageOrSendEquityOrder,
        template,
        allowMarketOrders,
        isExtendedCurb,
        isMarketDisabledOutsideRth,
        isOvernightLiveMark,
        safeAskSubCents,
        safeBidSubCents,
        roundedMarkSubCents,
        minTicks,
        stageOrSendOptionOrder,
      ],
    );

    const handleCancelAllClick = useCallback(async () => {
      if (!isAccountTradable) {
        flashStatus('warn', 'Read-Only');
        return;
      }
      if (mode === 'equity') {
        if (!onCancelEquityOrder || equityWorkingOrders.length === 0) {
          flashStatus('info', 'No working equity orders');
          return;
        }
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
          const results = await Promise.allSettled(
            equityWorkingOrders.map((order) => onCancelEquityOrder(order.brokerOrderId)),
          );
          const okCount = results.filter((r) => r.status === 'fulfilled').length;
          const failCount = results.length - okCount;
          if (failCount === 0) {
            flashStatus('ok', `Cancel sent (${okCount})`);
          } else if (okCount > 0) {
            flashStatus('warn', `Cancelled ${okCount}/${results.length} (${failCount} failed)`);
          } else {
            flashStatus('error', `Cancel failed (${failCount})`);
          }
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
        return;
      }
      if (contractWorkingOrders.length === 0 && armedOptionTriggers.length === 0) {
        flashStatus('info', 'No working orders or triggers');
        return;
      }
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        const cancelTrigger =
          onCancelPriceTrigger ??
          ((triggerId: string, cancelGroup?: boolean) =>
            cockpitApi.cancelPriceTrigger(triggerId, cancelGroup));
        const results = await Promise.allSettled([
          ...contractWorkingOrders.map((order) => onCancelOrder(order.brokerOrderId)),
          ...armedOptionTriggers.map((t) => cancelTrigger(t.id, false)),
        ]);
        const okCount = results.filter((r) => r.status === 'fulfilled').length;
        const failCount = results.length - okCount;
        if (failCount === 0) {
          flashStatus('ok', `Cancel sent (${okCount})`);
        } else if (okCount > 0) {
          flashStatus('warn', `Cancelled ${okCount}/${results.length} (${failCount} failed)`);
        } else {
          flashStatus('error', `Cancel failed (${failCount})`);
        }
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    }, [
      mode,
      flashStatus,
      isAccountTradable,
      equityWorkingOrders,
      onCancelEquityOrder,
      contractWorkingOrders,
      armedOptionTriggers,
      onCancelOrder,
      onCancelPriceTrigger,
    ]);

    const handleCancelSingleOrder = useCallback(
      async (e: React.MouseEvent, brokerOrderId: string) => {
        e.stopPropagation();
        if (!isAccountTradable) {
          flashStatus('warn', 'Read-Only');
          return;
        }
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
          await onCancelOrder(brokerOrderId);
          flashStatus('ok', 'Cancel requested');
        } catch {
          flashStatus('error', 'Cancel failed');
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [isAccountTradable, onCancelOrder, flashStatus],
    );

    const handleCancelSingleEquityOrder = useCallback(
      async (e: React.MouseEvent, brokerOrderId: string) => {
        e.stopPropagation();
        if (!isAccountTradable || !onCancelEquityOrder) {
          flashStatus('warn', 'Read-Only');
          return;
        }
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
          await onCancelEquityOrder(brokerOrderId);
          flashStatus('ok', 'Cancel requested');
        } catch {
          flashStatus('error', 'Cancel failed');
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [isAccountTradable, onCancelEquityOrder, flashStatus],
    );

    const handleCancelSingleTrigger = useCallback(
      async (e: React.MouseEvent, triggerId: string) => {
        e.stopPropagation();
        if (!isAccountTradable) {
          flashStatus('warn', 'Read-Only');
          return;
        }
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
          if (onCancelPriceTrigger) {
            await onCancelPriceTrigger(triggerId, false);
          } else {
            await cockpitApi.cancelPriceTrigger(triggerId, false);
          }
          flashStatus('ok', 'Trigger disarmed');
        } catch {
          flashStatus('error', 'Failed to disarm trigger');
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [isAccountTradable, onCancelPriceTrigger, flashStatus],
    );

    const executeFlattenNow = useCallback(
      async (pos: OptionPosition) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
          const ok = await onFlattenPosition(pos);
          if (ok === false) {
            flashStatus('error', 'Flatten failed');
          } else {
            flashStatus('ok', `Flatten sent (${privacyMode ? PRIVACY_MASK_QTY : pos.quantity}×)`);
          }
        } catch {
          flashStatus('error', 'Flatten failed');
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [onFlattenPosition, flashStatus, privacyMode],
    );

    const isPosFlattening =
      busy ||
      isFlatteningAll ||
      Boolean(mode === 'option' && position && flatteningOptionIds?.has(position.optionId));

    const flattenGuard = getOptionFlattenGuard({
      isLiveMode,
      hasPosition:
        mode === 'equity'
          ? Boolean(equityPosition && equityPosition.quantity > 0 && onFlattenEquityPosition)
          : Boolean(position && position.quantity > 0),
      tradable:
        mode === 'equity'
          ? Boolean(isAccountTradable && equityPosition?.tradable)
          : Boolean(isAccountTradable && position?.tradable),
      isFrozenQuotes,
      unsupportedReason:
        mode === 'equity' && !hasPlaceEquityCap
          ? 'Equity orders not supported on this MCP server'
          : null,
      isStaleOvernightRth:
        mode === 'option' && Boolean(position?.overnightStaleRth || quote?.overnightStaleRth),
      isFlattening: isPosFlattening,
      lockedState:
        mode === 'option' && position && flattenLockedOptionIds?.has(position.optionId)
          ? 'LOCKED'
          : null,
    });

    const handleExecuteFlatten = useCallback(async () => {
      if (flattenGuard.disabled) return;
      if (mode === 'equity') {
        if (!hasPlaceEquityCap || !equityPosition || equityPosition.quantity <= 0 || !onFlattenEquityPosition) return;
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
          const ok = await onFlattenEquityPosition(equityPosition);
          if (ok === false) {
            flashStatus('error', 'Flatten failed');
          } else {
            flashStatus('ok', `Flatten sent (${equityPosition.symbol})`);
          }
        } catch {
          flashStatus('error', 'Flatten failed');
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
        return;
      }
      if (!position || position.quantity <= 0) return;
      await executeFlattenNow(position);
    }, [
      flattenGuard.disabled,
      mode,
      hasPlaceEquityCap,
      equityPosition,
      onFlattenEquityPosition,
      flashStatus,
      position,
      executeFlattenNow,
    ]);

    const handleDomCellClick = useCallback(
      (e: React.MouseEvent, rowPriceSubCents: number, side: 'buy' | 'sell') => {
        if (mode === 'equity') {
          stageOrSendEquityOrder({
            side,
            orderType: 'limit',
            limitPriceSubCents: rowPriceSubCents,
          });
          return;
        }
        if (e.shiftKey && onCreatePriceTrigger && position && position.quantity > 0 && quote) {
          const gateErr = checkLiveOrderGates();
          if (gateErr) {
            flashStatus('warn', gateErr);
            return;
          }
          if (isOvernightStaleStopTriggerBlocked(quote, position)) {
            flashStatus('warn', 'Stale RTH quote — stop trigger blocked awaiting live 24/5 mark');
            return;
          }
          const condition = position.positionType === 'long' ? 'LTE' : 'GTE';
          const liveMarkSub = roundedMarkSubCents > 0 ? roundedMarkSubCents : quote.markSubCents;
          if (liveMarkSub > 0) {
            if (condition === 'LTE' && rowPriceSubCents >= liveMarkSub) {
              flashStatus(
                'warn',
                `Stop must be below mark ($${formatSubCentsPlain(liveMarkSub)})`,
              );
              return;
            }
            if (condition === 'GTE' && rowPriceSubCents <= liveMarkSub) {
              flashStatus(
                'warn',
                `Stop must be above mark ($${formatSubCentsPlain(liveMarkSub)})`,
              );
              return;
            }
          }
          const req: CreatePriceTriggerRequest = {
            accountNumber: activeAccountNumber,
            optionId: quote.optionId,
            priceBasis: 'OPTION_MARK',
            triggerRole: 'EXIT',
            quantity: Math.min(position.quantity, Math.max(1, Math.trunc(qty))),
            exitPercent: 100,
            exitStyle: 'SMART',
            condition,
            targetUnderlyingSubCents: rowPriceSubCents,
            allowImmediateTrigger: false,
          };
          setPendingConfirm({
            kind: 'TRIGGER',
            request: req,
            positionType: position.positionType,
            positionQty: position.quantity,
            label: `STOP ${condition === 'LTE' ? '≤' : '≥'} $${formatSubCentsPlain(rowPriceSubCents)}`,
          });
          return;
        }
        const refBid = safeBidSubCents > 0 ? safeBidSubCents : roundedMarkSubCents;
        const refAsk = safeAskSubCents > 0 ? safeAskSubCents : roundedMarkSubCents;
        stageOrSendOptionOrder({
          side,
          orderType: 'limit',
          limitPriceSubCents: rowPriceSubCents,
          ackCollarOverride: isPassiveLadderPrice(
            side,
            rowPriceSubCents,
            refBid,
            refAsk,
          ),
        });
      },
      [
        mode,
        stageOrSendEquityOrder,
        flashStatus,
        onCreatePriceTrigger,
        position,
        quote,
        checkLiveOrderGates,
        activeAccountNumber,
        qty,
        stageOrSendOptionOrder,
        safeBidSubCents,
        safeAskSubCents,
        roundedMarkSubCents,
      ],
    );

    const handleConfirmPending = useCallback(async () => {
      if (!pendingConfirm) return;
      if (
        confirmLockedRef.current ||
        Date.now() - pendingConfirmCreatedAtRef.current < CONFIRM_ANTIBOUNCE_MS
      ) {
        return;
      }
      const item = pendingConfirm;
      setPendingConfirm(null);
      const gateErr = checkLiveOrderGates();
      if (gateErr) {
        flashStatus('warn', gateErr);
        return;
      }
      if (item.kind === 'EQUITY_ORDER') {
        if (
          item.intent.accountNumber !== activeAccountNumber ||
          item.intent.symbol.trim().toUpperCase() !== equitySymbol.trim().toUpperCase()
        ) {
          flashStatus('warn', 'Equity order context changed — re-stage');
          return;
        }
        await executeEquityIntentNow(item.intent, item.label);
        return;
      }
      if (item.kind === 'EQUITY_FLATTEN') {
        if (
          !equityPosition ||
          item.position.symbol.trim().toUpperCase() !== equityPosition.symbol.trim().toUpperCase() ||
          item.position.accountNumber !== activeAccountNumber ||
          item.position.quantity !== equityPosition.quantity ||
          !equityPosition.tradable
        ) {
          flashStatus('warn', 'Equity position changed or not tradable');
          return;
        }
        if (onFlattenEquityPosition && !busyRef.current) {
          busyRef.current = true;
          setBusy(true);
          try {
            const ok = await onFlattenEquityPosition(equityPosition);
            if (ok === false) {
              flashStatus('error', 'Flatten failed');
            } else {
              flashStatus('ok', `Flatten sent (${equityPosition.symbol})`);
            }
          } catch {
            flashStatus('error', 'Flatten failed');
          } finally {
            busyRef.current = false;
            setBusy(false);
          }
        }
        return;
      }
      if (item.kind === 'ORDER') {
        if (
          item.intent.accountNumber !== activeAccountNumber ||
          item.intent.optionId !== quote?.optionId
        ) {
          flashStatus('warn', 'Order context changed — re-stage');
          return;
        }
        await executeIntentNow(item.intent, item.label);
      } else if (item.kind === 'FLATTEN') {
        if (
          !position ||
          item.position.optionId !== position.optionId ||
          item.position.accountNumber !== activeAccountNumber ||
          item.position.quantity !== position.quantity ||
          item.position.positionType !== position.positionType ||
          !position.tradable
        ) {
          flashStatus('warn', 'Position changed or not tradable');
          return;
        }
        await executeFlattenNow(position);
      } else if (item.kind === 'TRIGGER' && onCreatePriceTrigger) {
        if (isOvernightStaleStopTriggerBlocked(quote, position)) {
          flashStatus('warn', 'Stale RTH quote — stop trigger blocked awaiting live 24/5 mark');
          return;
        }
        if (
          item.request.accountNumber !== activeAccountNumber ||
          item.request.optionId !== quote?.optionId ||
          !position ||
          position.optionId !== item.request.optionId ||
          position.positionType !== item.positionType ||
          position.quantity !== item.positionQty
        ) {
          flashStatus('warn', 'Trigger context changed — re-stage');
          return;
        }
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
          await onCreatePriceTrigger(item.request);
          flashStatus('ok', `Armed ${item.label}`);
        } catch {
          flashStatus('error', 'Failed to arm stop');
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }
    }, [
      pendingConfirm,
      checkLiveOrderGates,
      flashStatus,
      activeAccountNumber,
      equitySymbol,
      equityPosition,
      executeEquityIntentNow,
      onFlattenEquityPosition,
      quote,
      position,
      executeIntentNow,
      executeFlattenNow,
      onCreatePriceTrigger,
    ]);

    const applyQty = useCallback((next: number) => {
      const clamped = Math.max(1, Math.min(99_999, Math.trunc(next)));
      setQty(clamped);
      setQtyDraft(String(clamped));
    }, []);

    const handleSubmitSymbolEdit = useCallback(
      (e: React.FormEvent) => {
        e.preventDefault();
        const cleaned = symbolDraft.trim().toUpperCase().replace(/[^A-Z0-9.\-^/]/g, '');
        setEditingSymbol(false);
        if (cleaned && cleaned !== equitySymbol.toUpperCase()) {
          onChangeEquitySymbol?.(cleaned);
        } else {
          setSymbolDraft(equitySymbol);
        }
      },
      [symbolDraft, equitySymbol, onChangeEquitySymbol],
    );

    // Reverse-chronological tape prints (newest first without mutating prop)
    const newestTapePrints = useMemo(() => {
      if (tapePrints.length <= 1) return tapePrints;
      const first = tapePrints[0];
      const last = tapePrints[tapePrints.length - 1];
      if (first && last && first.tsMs < last.tsMs) {
        return [...tapePrints].reverse();
      }
      return tapePrints;
    }, [tapePrints]);

    // Telemetry values
    const netPosValue =
      mode === 'option'
        ? position
          ? position.positionType === 'short'
            ? -position.quantity
            : position.quantity
          : 0
        : equityPosition?.quantity ?? 0;

    const avgPriceText =
      mode === 'option'
        ? position && position.averageCostPerShareSubCents > 0
          ? `$${formatSubCentsPlain(position.averageCostPerShareSubCents)}`
          : 'N/A'
        : equityPosition && equityPosition.averageCostSubCents > 0
          ? `$${formatSubCentsPlain(equityPosition.averageCostSubCents)}`
          : 'N/A';

    const pnlOpenCents =
      mode === 'option'
        ? position?.unrealizedPnlCents ?? null
        : equityPosition?.totalPnlCents ?? null;

    const secondaryTelemetryLabel = mode === 'equity' ? 'P/L Day' : 'Value';
    const secondaryTelemetryCents =
      mode === 'equity'
        ? equityPosition?.dayPnlCents ?? null
        : position?.marketValueCents ?? null;

    const qtyPresets = mode === 'equity' ? EQUITY_QTY_PRESETS : OPTION_QTY_PRESETS;
    const qtyStep = mode === 'equity' ? 100 : 1;

    const linkedSym = mode === 'option' ? quote?.symbol ?? '' : equitySymbol;
    const headerBidText =
      mode === 'option'
        ? safeBidSubCents > 0
          ? formatSubCentsPlain(safeBidSubCents)
          : '—'
        : equityBestBid > 0
          ? formatSubCentsPlain(equityBestBid)
          : '—';
    const headerAskText =
      mode === 'option'
        ? safeAskSubCents > 0
          ? formatSubCentsPlain(safeAskSubCents)
          : '—'
        : equityBestAsk > 0
          ? formatSubCentsPlain(equityBestAsk)
          : '—';

    return (
      <div
        data-testid={`tos-at-cell-${slotId}`}
        className="@container h-full w-full min-w-0 flex flex-col overflow-hidden [contain:style] bg-[#141517] border border-white/[0.075] text-[#D8DDE6] select-none"
      >
        {/* 1. Top Header Bar — locked to exact h-[28px] px-2 matching TosChartTile */}
        <div className="shrink-0 h-[28px] px-2 flex items-center justify-between gap-1.5 bg-[#181A1E] border-b border-white/[0.075] min-w-0 overflow-hidden">
          <div className="flex items-center gap-1 flex-1 min-w-0 overflow-hidden">
            {/* Compact Link Group Badge (replaces misleading sell-red "Link" button) */}
            {onCycleLinkGroup ? (
              <button
                type="button"
                title={
                  linkGroup === 0
                    ? 'Unlinked pod — click to assign Link Group 1'
                    : `Link Group ${linkGroup} — click to cycle group`
                }
                onClick={onCycleLinkGroup}
                className={`h-[20px] w-[20px] shrink-0 rounded-[4px] border font-mono-num text-2xs font-bold inline-flex items-center justify-center leading-none transition-colors ${
                  linkGroup === 1
                    ? 'bg-[#6E2B2B]/75 text-[#F2BCB6] border-[#D1594D]/45'
                    : linkGroup === 2
                      ? 'bg-[#163834] text-[#7FE0D6] border-[#26A69A]/50'
                      : linkGroup === 3
                        ? 'bg-[#3A2E14] text-[#F0CE86] border-[#D4A14B]/50'
                        : linkGroup === 4
                          ? 'bg-[#1A2B45] text-[#93C5FD] border-[#4A90E2]/50'
                          : 'bg-white/[0.04] text-[#7E8591] border-white/[0.1] hover:text-[#E8EAEE]'
                }`}
              >
                {linkGroup === 0 ? '—' : linkGroup}
              </button>
            ) : onLinkSymbol && linkedSym && linkedSym !== equitySymbol ? (
              <button
                type="button"
                title={`Sync chart to ${linkedSym}`}
                onClick={() => onLinkSymbol(linkedSym)}
                className="h-[20px] px-1.5 shrink-0 rounded-[4px] bg-white/[0.06] hover:bg-white/[0.11] text-[#CFD4DC] border border-white/[0.12] font-mono-num text-2xs font-semibold inline-flex items-center gap-1 whitespace-nowrap transition-colors"
              >
                <Link2 className="w-2.5 h-2.5 shrink-0" strokeWidth={1.6} />
                <span>Sync</span>
              </button>
            ) : null}

            {mode === 'option' ? (
              <div className="flex items-center gap-1 flex-1 min-w-0 overflow-hidden">
                <TickerLogo symbol={quote?.symbol ?? equitySymbol} size={13} />
                <CockpitSelect
                  aria-label={`Select option contract for ${slotId}`}
                  value={quote?.optionId ?? ''}
                  options={
                    selectorOptions.length === 0
                      ? [{ value: '', label: 'No contract', disabled: true }]
                      : selectorOptions.map((opt) => ({
                          value: opt.optionId,
                          label: formatContractLabel(opt),
                        }))
                  }
                  onChange={(next) => {
                    if (next) onSelectOptionId?.(next);
                  }}
                  placeholder="No contract"
                  disabled={selectorOptions.length === 0}
                  size="xs"
                  mono
                  minMenuWidth={184}
                  triggerClassName="flex-1 min-w-[104px] font-semibold"
                />
                {is0Dte && (
                  <span className="hidden @[440px]:inline-flex shrink-0 px-1 py-px rounded-[4px] bg-[#D4A14B]/14 border border-[#D4A14B]/35 font-mono-num text-2xs font-semibold text-[#E6C27D] whitespace-nowrap">
                    {formatDteBadge(dte)}
                  </span>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-1 min-w-0 overflow-hidden">
                {editingSymbol && onChangeEquitySymbol ? (
                  <form onSubmit={handleSubmitSymbolEdit} className="inline-flex items-center gap-1 shrink-0">
                    <TickerLogo symbol={equitySymbol} size={13} />
                    <input
                      ref={symbolInputRef}
                      type="text"
                      value={symbolDraft}
                      onChange={(e) => setSymbolDraft(e.target.value.toUpperCase())}
                      onBlur={() => {
                        if (cancelSymbolOnBlurRef.current) {
                          cancelSymbolOnBlurRef.current = false;
                          return;
                        }
                        const cleaned = symbolDraft
                          .trim()
                          .toUpperCase()
                          .replace(/[^A-Z0-9.\-^/]/g, '');
                        setEditingSymbol(false);
                        if (cleaned && cleaned !== equitySymbol.toUpperCase()) {
                          onChangeEquitySymbol?.(cleaned);
                        } else {
                          setSymbolDraft(equitySymbol);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelSymbolOnBlurRef.current = true;
                          setEditingSymbol(false);
                          setSymbolDraft(equitySymbol);
                        }
                      }}
                      maxLength={12}
                      aria-label="Equity symbol"
                      className="w-[62px] h-[20px] px-1.5 rounded-[4px] bg-[#1E2025] border border-[#26A69A]/55 font-mono-num text-compact font-bold text-[#E8EAEE] uppercase focus:outline-none"
                    />
                  </form>
                ) : (
                  <button
                    type="button"
                    disabled={!onChangeEquitySymbol}
                    title={onChangeEquitySymbol ? 'Click to change symbol' : equitySymbol}
                    onClick={() => {
                      if (onChangeEquitySymbol) {
                        setSymbolDraft(equitySymbol);
                        setEditingSymbol(true);
                      }
                    }}
                    className={`shrink-0 h-[20px] px-1.5 rounded-[4px] bg-[#1E2025] border border-white/[0.09] font-mono-num text-compact font-bold text-[#E8EAEE] whitespace-nowrap inline-flex items-center gap-1 ${
                      onChangeEquitySymbol ? 'hover:border-white/25 cursor-pointer' : ''
                    }`}
                  >
                    <TickerLogo symbol={equitySymbol} size={13} />
                    <span>{equitySymbol}</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Right Header Telemetry: Price, %chg, optional B/A on wider cells, Net Pos */}
          <div className="flex items-center gap-1.5 shrink-0 font-mono-num text-compact tabular-nums whitespace-nowrap">
            {mode === 'option' ? (
              <span className="font-semibold text-[#E8EAEE] whitespace-nowrap">
                {liveMarkSubCents > 0 ? `$${formatSubCentsPlain(liveMarkSubCents)}` : '—'}
              </span>
            ) : (
              <div className="flex items-center gap-1 shrink-0">
                <span className="font-semibold text-[#E8EAEE] whitespace-nowrap">
                  {equityLivePrice > 0 ? formatSubCentsPlain(equityLivePrice) : '—'}
                </span>
                {equityChangePct != null && Number.isFinite(equityChangePct) && (
                  <span
                    className={`text-compact font-medium whitespace-nowrap ${
                      equityChangePct > 0
                        ? 'text-[#33B8AB]'
                        : equityChangePct < 0
                          ? 'text-[#DE6E62]'
                          : 'text-[#858C98]'
                    }`}
                  >
                    {formatPct(equityChangePct, true, 2)}
                  </span>
                )}
              </div>
            )}

            {mode === 'option' && quote?.overnightStaleRth ? (
              <span
                title="Stale RTH close quote — awaiting live 24/5 overnight mark (execution blocked)"
                className="px-1 py-px rounded-[4px] bg-[#D1594D]/14 border border-[#D1594D]/35 text-2xs font-semibold text-[#EDA199] whitespace-nowrap"
              >
                Stale RTH
              </span>
            ) : mode === 'option' && quote?.overnightMarkOnly ? (
              <span
                title={GTH_MARK_TOOLTIP_LABEL}
                className="px-1 py-px rounded-[4px] bg-[#D4A14B]/14 border border-[#D4A14B]/35 text-2xs font-semibold text-[#E6C27D] whitespace-nowrap"
              >
                {GTH_MARK_BADGE_LABEL}
              </span>
            ) : (
              <span className="hidden @[480px]:inline text-2xs text-[#858C98] whitespace-nowrap">
                B:<span className="text-[#33B8AB] ml-0.5">{headerBidText}</span> A:
                <span className="text-[#DE6E62] ml-0.5">{headerAskText}</span>
              </span>
            )}

            <button
              type="button"
              disabled={netPosValue === 0}
              onClick={() => {
                const absQty = Math.trunc(Math.abs(netPosValue));
                if (absQty > 0) applyQty(absQty);
              }}
              title={
                netPosValue !== 0
                  ? 'Click to set order quantity to open position size'
                  : 'Flat position'
              }
              className={`px-1 py-px rounded-[4px] text-2xs font-semibold border whitespace-nowrap transition-colors ${
                netPosValue > 0
                  ? 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#64CFC4] hover:bg-[#26A69A]/24 cursor-pointer'
                  : netPosValue < 0
                    ? 'bg-[#D1594D]/14 border-[#D1594D]/35 text-[#EDA199] hover:bg-[#D1594D]/24 cursor-pointer'
                    : 'bg-white/[0.04] border-white/[0.08] text-[#858C98] cursor-default'
              }`}
            >
              Pos:{' '}
              {privacyMode
                ? PRIVACY_MASK_QTY
                : mode === 'equity'
                  ? formatEquityQty(netPosValue)
                  : netPosValue > 0
                    ? `+${netPosValue}`
                    : String(netPosValue)}
            </button>
          </div>
        </div>

        {/* 2. ToS Order Action Bar — aligned on consistent px-2 grid */}
        <div
          onMouseEnter={handleHoverWarmQuote}
          className="shrink-0 px-2 py-1.5 bg-[#181A1E] border-b border-white/[0.075] flex flex-col gap-1.5"
        >
          {/* Primary 4 Matte OpenMarket Action Buttons */}
          <div className="grid grid-cols-4 gap-1">
            <button
              type="button"
              disabled={busy || (mode === 'option' && Boolean(quote?.overnightStaleRth))}
              onPointerDown={handleIntentWarmQuote}
              onClick={() => handleMarketButtonClick('buy')}
              title={
                mode === 'option' && quote?.overnightStaleRth
                  ? 'Stale frozen RTH quote — waiting for live 24/5 GTH mark'
                  : template === 'SMART'
                    ? isOvernightLiveMark && mode === 'option'
                      ? `Buy via GTH SMART Auto-Walk anchored on live ${GTH_MARK_BADGE_LABEL} Mark`
                      : 'Buy via SMART Auto-Walk (starts at MID and walks to Ask)'
                    : mode === 'option' && isMarketDisabledOutsideRth
                      ? 'GTH / Curb Limit Buy at Ask/Mark (Market orders disabled outside RTH)'
                      : 'Buy at Market price'
              }
              className="h-[22px] min-w-0 px-1 rounded-[4px] bg-[#163834] hover:bg-[#1D4943] active:bg-[#122D2A] border border-[#26A69A]/45 text-[#A7E6DF] font-display text-compact font-semibold tracking-tight whitespace-nowrap overflow-hidden truncate disabled:opacity-45 transition-colors"
            >
              {template === 'SMART'
                ? 'Buy SMART'
                : (mode === 'option' && isMarketDisabledOutsideRth) ||
                    (mode === 'equity' && !getEquityMarketSessionStatus(nowMs).isRegularHours)
                  ? 'Buy LMT'
                  : 'Buy MKT'}
            </button>
            <button
              type="button"
              disabled={busy || (mode === 'option' && Boolean(quote?.overnightStaleRth))}
              onPointerDown={handleIntentWarmQuote}
              onClick={() => handleMarketButtonClick('sell')}
              title={
                mode === 'option' && quote?.overnightStaleRth
                  ? 'Stale frozen RTH quote — waiting for live 24/5 GTH mark'
                  : template === 'SMART'
                    ? isOvernightLiveMark && mode === 'option'
                      ? `Sell via GTH SMART Auto-Walk anchored on live ${GTH_MARK_BADGE_LABEL} Mark`
                      : 'Sell via SMART Auto-Walk (starts at MID and walks to Bid)'
                    : mode === 'option' && isMarketDisabledOutsideRth
                      ? 'GTH / Curb Limit Sell at Bid/Mark (Market orders disabled outside RTH)'
                      : mode === 'equity' && !getEquityMarketSessionStatus(nowMs).isRegularHours
                        ? 'Extended / 24H Limit Sell at Bid (Market orders disabled outside RTH)'
                        : 'Sell at Market price'
              }
              className="h-[22px] min-w-0 px-1 rounded-[4px] bg-[#3B1E1C] hover:bg-[#4C2623] active:bg-[#2F1715] border border-[#D1594D]/45 text-[#F2BCB6] font-display text-compact font-semibold tracking-tight whitespace-nowrap overflow-hidden truncate disabled:opacity-45 transition-colors"
            >
              {template === 'SMART'
                ? 'Sell SMART'
                : (mode === 'option' && isMarketDisabledOutsideRth) ||
                    (mode === 'equity' && !getEquityMarketSessionStatus(nowMs).isRegularHours)
                  ? 'Sell LMT'
                  : 'Sell MKT'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCancelAllClick()}
              title={
                mode === 'option'
                  ? 'Cancel all working orders and armed option-mark stops on this contract'
                  : 'Cancel all working equity orders for this symbol'
              }
              className="h-[22px] min-w-0 px-1 rounded-[4px] bg-[#1E2025] hover:bg-[#262930] border border-white/[0.09] text-[#CFD4DC] font-display text-compact font-medium tracking-tight whitespace-nowrap overflow-hidden truncate disabled:opacity-45 transition-colors"
            >
              Cancel{
                (mode === 'equity'
                  ? equityWorkingOrders.length
                  : contractWorkingOrders.length + armedOptionTriggers.length) > 0
                  ? ` (${mode === 'equity' ? equityWorkingOrders.length : contractWorkingOrders.length + armedOptionTriggers.length})`
                  : ''
              }
            </button>
            <HoldConfirmButton
              key={buildTosFlattenButtonKey({
                mode,
                accountNumber: activeAccountNumber,
                optionId: quote?.optionId ?? position?.optionId ?? '',
                equitySymbol,
                positionType: mode === 'option' ? position?.positionType : 'long',
                quantity: mode === 'option' ? position?.quantity : equityPosition?.quantity,
                safetyMode,
              })}
              mode={safetyMode}
              tone="amber"
              size="xs"
              holdDurationMs={220}
              requireHoldEvenWhenOneClick={true}
              disabled={flattenGuard.disabled}
              disabledTitle={flattenGuard.disabledTitle}
              idleTitle="Cancel working orders & armed TP/SL triggers on this contract, then close full position"
              onWarmStart={handleIntentWarmQuote}
              onExecute={handleExecuteFlatten}
              label="Flatten"
              confirmLabel="Flatten"
              executingLabel="…"
              dataTestId={`tos-cell-flatten-${slotId}`}
              className="!h-[22px] min-w-0 !px-1 !rounded-[4px] font-display !text-compact font-semibold tracking-tight whitespace-nowrap overflow-hidden truncate"
            />
          </div>

          {/* Qty Row + Quick Presets */}
          <div className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 min-w-0">
            <div className="flex items-center gap-1 shrink-0">
              <span className="text-compact font-medium text-[#858C98]">Qty</span>
              <button
                type="button"
                aria-label={`Decrease quantity by ${qtyStep}`}
                onClick={() => applyQty(qty - qtyStep)}
                className="h-[20px] px-1.5 rounded-[4px] bg-[#1E2025] hover:bg-[#262930] border border-white/[0.09] font-mono-num text-2xs font-medium text-[#CFD4DC] inline-flex items-center justify-center whitespace-nowrap"
              >
                -{qtyStep}
              </button>
              <input
                type="text"
                inputMode="numeric"
                aria-label="Order quantity"
                value={qtyDraft}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => {
                  const cleaned = e.target.value.replace(/[^0-9]/g, '');
                  setQtyDraft(cleaned);
                  const parsed = Number.parseInt(cleaned, 10);
                  if (Number.isFinite(parsed) && parsed > 0) {
                    setQty(Math.min(99_999, parsed));
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const parsed = Number.parseInt(qtyDraft, 10);
                    if (Number.isFinite(parsed) && parsed > 0) {
                      applyQty(parsed);
                    } else {
                      setQtyDraft(String(qty));
                    }
                    e.currentTarget.blur();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setQtyDraft(String(qty));
                    e.currentTarget.blur();
                  }
                }}
                onBlur={() => setQtyDraft(String(qty))}
                className="w-10 h-[20px] px-1 text-center rounded-[4px] bg-[#141517] border border-white/[0.1] font-mono-num text-compact font-semibold text-[#E8EAEE] focus:outline-none focus:border-[#26A69A]/50"
              />
              <button
                type="button"
                aria-label={`Increase quantity by ${qtyStep}`}
                onClick={() => applyQty(qty + qtyStep)}
                className="h-[20px] px-1.5 rounded-[4px] bg-[#1E2025] hover:bg-[#262930] border border-white/[0.09] font-mono-num text-2xs font-medium text-[#CFD4DC] inline-flex items-center justify-center whitespace-nowrap"
              >
                +{qtyStep}
              </button>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {qtyPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => applyQty(preset)}
                  className={`h-[20px] px-1.5 rounded-[4px] font-mono-num text-compact font-medium border whitespace-nowrap transition-colors ${
                    qty === preset
                      ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517] font-semibold'
                      : 'bg-[#1E2025] border-white/[0.075] text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-[#262930]'
                  }`}
                >
                  {preset}
                </button>
              ))}
              {Math.trunc(Math.abs(netPosValue)) >= 2 && (
                <button
                  type="button"
                  onClick={() => applyQty(Math.max(1, Math.floor(Math.abs(netPosValue) / 2)))}
                  title={`Half position (${privacyMode ? PRIVACY_MASK_QTY : Math.max(1, Math.floor(Math.abs(netPosValue) / 2))})`}
                  className="h-[20px] px-1.5 rounded-[4px] font-mono-num text-compact font-semibold border border-[#D4A14B]/30 bg-[#1E2025] text-[#D4A14B] hover:border-[#D4A14B]/60 whitespace-nowrap transition-colors"
                >
                  ½
                </button>
              )}
              {Math.trunc(Math.abs(netPosValue)) >= 1 && (
                <button
                  type="button"
                  onClick={() => applyQty(Math.trunc(Math.abs(netPosValue)))}
                  title={`Full position (${privacyMode ? PRIVACY_MASK_QTY : Math.trunc(Math.abs(netPosValue))})`}
                  className={`h-[20px] px-1.5 rounded-[4px] font-mono-num text-compact font-semibold border whitespace-nowrap transition-colors ${
                    qty === Math.trunc(Math.abs(netPosValue))
                      ? 'bg-[#352814] border-[#D4A14B]/55 text-[#E8C684]'
                      : 'bg-[#1E2025] border-[#D4A14B]/30 text-[#E8C684] hover:border-[#D4A14B]/60'
                  }`}
                >
                  POS
                </button>
              )}
            </div>
          </div>

          {/* Mode, Template & Auto-Send Row */}
          <div className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 min-w-0 text-compact">
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 min-w-0">
              {onChangeMode && (
                <div
                  role="group"
                  aria-label={`Active Trader mode for ${slotId}`}
                  className="inline-flex items-center shrink-0 rounded-[4px] bg-[#141517] border border-white/[0.09] p-px font-mono-num text-2xs"
                >
                  <button
                    type="button"
                    aria-pressed={mode === 'option'}
                    onClick={() => {
                      if (mode !== 'option') onChangeMode('option');
                    }}
                    className={`h-[18px] px-1.5 rounded-[3px] font-semibold whitespace-nowrap transition-colors ${
                      mode === 'option'
                        ? 'bg-[#E8EAEE] text-[#141517]'
                        : 'text-[#858C98] hover:text-[#E8EAEE]'
                    }`}
                  >
                    Option
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === 'equity'}
                    onClick={() => {
                      if (mode !== 'equity') onChangeMode('equity');
                    }}
                    className={`h-[18px] px-1.5 rounded-[3px] font-semibold whitespace-nowrap transition-colors ${
                      mode === 'equity'
                        ? 'bg-[#E8EAEE] text-[#141517]'
                        : 'text-[#858C98] hover:text-[#E8EAEE]'
                    }`}
                  >
                    Stock
                  </button>
                </div>
              )}
              <CockpitSelect
                aria-label="Order template"
                title="Order style: Standard (Market / exact Limit) or SMART (auto-walk Mid to Touch)"
                value={template}
                options={ORDER_TEMPLATE_OPTIONS}
                onChange={setTemplate}
                size="xs"
                mono
                minMenuWidth={140}
                triggerClassName="font-medium"
              />

              {mode === 'option' && is0Dte && (
                <span
                  role="status"
                  title="0DTE contract expires today"
                  className="inline-flex items-center px-1.5 py-px rounded-[4px] bg-[#D4A14B]/12 border border-[#D4A14B]/35 text-2xs font-medium text-[#E6C27D] shrink-0 whitespace-nowrap"
                >
                  0DTE
                </span>
              )}

              {mode === 'option' && isWideSpread && (
                <span
                  role="status"
                  title={
                    quote?.overnightMarkOnly
                      ? `Overnight ${GTH_MARK_BADGE_LABEL} mark only (NBBO paused) — verify limit price`
                      : `Wide bid/ask spread (${(spreadBps / 100).toFixed(1)}%) — verify limit price`
                  }
                  className="inline-flex items-center gap-1 px-1.5 py-px rounded-[4px] bg-[#D4A14B]/12 border border-[#D4A14B]/35 text-2xs font-medium text-[#E6C27D] shrink-0 whitespace-nowrap"
                >
                  <AlertTriangle className="w-2.5 h-2.5 text-[#D4A14B] shrink-0" />
                  <span>
                    {quote?.overnightMarkOnly ? 'GTH' : `Wide ${(spreadBps / 100).toFixed(1)}%`}
                  </span>
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {mode === 'equity' && !hasPlaceEquityCap ? (
                <span className="px-1.5 py-px rounded-[4px] bg-white/[0.04] border border-white/[0.08] font-mono-num text-2xs text-[#858C98] whitespace-nowrap">
                  View Only
                </span>
              ) : !isLiveMode ? (
                <span className="px-1.5 py-px rounded-[4px] bg-[#D4A14B]/14 border border-[#D4A14B]/35 font-mono-num text-2xs font-semibold text-[#E6C27D] whitespace-nowrap">
                  READ-ONLY
                </span>
              ) : isFrozenQuotes ? (
                <span className="px-1.5 py-px rounded-[4px] bg-[#D1594D]/14 border border-[#D1594D]/35 font-mono-num text-2xs font-semibold text-[#EDA199] whitespace-nowrap">
                  FROZEN
                </span>
              ) : !isAccountTradable ? (
                <span
                  title="Primary account is read-only over Robinhood MCP — switch to Agentic account to trade"
                  className="px-1.5 py-px rounded-[4px] bg-[#D4A14B]/14 border border-[#D4A14B]/35 font-mono-num text-2xs font-semibold text-[#E6C27D] whitespace-nowrap"
                >
                  Read-Only
                </span>
              ) : null}

              {(mode === 'option' || hasPlaceEquityCap) && (
                <label
                  title={
                    safetyMode !== 'ARMED_ONE_CLICK'
                      ? 'Direct send requires ARMED 1-CLICK & LIVE (STO & opening MKT always confirm)'
                      : 'Auto-send single click for limits & closes (STO & opening MKT always confirm)'
                  }
                  className="inline-flex items-center gap-1 cursor-pointer text-[#B4BAC4] hover:text-[#E8EAEE] whitespace-nowrap"
                >
                  <input
                    type="checkbox"
                    checked={autoSend}
                    disabled={!isLiveMode || safetyMode !== 'ARMED_ONE_CLICK'}
                    onChange={(e) => setAutoSend(e.target.checked)}
                    className="w-3 h-3 shrink-0 disabled:opacity-40"
                  />
                  <span className="text-compact font-medium">Auto send</span>
                </label>
              )}
            </div>
          </div>

          {/* Inline 2-Step Confirmation Bar */}
          {pendingConfirm && (
            <div
              data-testid={`tos-at-confirm-${slotId}`}
              className="mt-0.5 px-1.5 py-1 rounded-[4px] bg-[#1E2025] border border-[#D4A14B]/45 flex items-center justify-between gap-1.5"
            >
              <span className="font-mono-num text-compact font-semibold text-[#E6C27D] truncate">
                Confirm{' '}
                {privacyMode ? redactSensitiveMessage(pendingConfirm.label) : pendingConfirm.label}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={busy || confirmLocked}
                  onClick={() => void handleConfirmPending()}
                  className={`h-[19px] px-2 rounded-[4px] font-display text-compact font-semibold border transition-colors disabled:opacity-60 ${
                    (pendingConfirm.kind === 'ORDER' || pendingConfirm.kind === 'EQUITY_ORDER') &&
                    pendingConfirm.tone === 'buy'
                      ? 'bg-[#163834] hover:bg-[#1D4943] border-[#26A69A]/45 text-[#A7E6DF]'
                      : 'bg-[#3B1E1C] hover:bg-[#4C2623] border-[#D1594D]/45 text-[#F2BCB6]'
                  }`}
                >
                  Confirm{' '}
                  <span className={`font-mono-num ${confirmLocked ? 'opacity-60' : 'opacity-100'}`}>
                    {confirmRemainingSec}s
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setPendingConfirm(null)}
                  aria-label="Cancel staged order"
                  className="h-[19px] px-1.5 rounded-[4px] bg-white/[0.07] hover:bg-white/[0.13] text-[#CFD4DC] font-display text-compact font-medium"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Inline Status / Safety Pill */}
          {statusPill && (
            <div
              role="status"
              className={`px-1.5 py-0.5 rounded-[4px] border flex items-center justify-between gap-1 font-mono-num text-2xs font-medium ${
                statusPill.tone === 'error'
                  ? 'bg-[#D1594D]/14 border-[#D1594D]/35 text-[#EDA199]'
                  : statusPill.tone === 'warn'
                    ? 'bg-[#D4A14B]/14 border-[#D4A14B]/35 text-[#E6C27D]'
                    : statusPill.tone === 'ok'
                      ? 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#64CFC4]'
                      : 'bg-white/[0.06] border-white/[0.12] text-[#CFD4DC]'
              }`}
            >
              <span className="truncate">
                {privacyMode ? redactSensitiveMessage(statusPill.text) : statusPill.text}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setStatusPill(null)}
                  className="px-1 py-px rounded-[4px] bg-white/[0.06] hover:bg-white/[0.12] text-2xs text-current"
                >
                  Close
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 3. Position Telemetry Row — compact non-truncating metrics */}
        <div className="shrink-0 h-[22px] px-2 bg-[#141517] border-b border-white/[0.075] flex items-center justify-between gap-1.5 font-mono-num text-compact tabular-nums overflow-hidden">
          <span
            title={
              mode === 'equity'
                ? 'Working Buy / Sell orders on this symbol'
                : 'Working Buy / Sell orders on this contract'
            }
            className="text-[#858C98] whitespace-nowrap"
          >
            <span className="hidden @[270px]:inline">Orders</span>
            <span className="@[270px]:hidden">Ord</span>:{' '}
            <span className="text-[#33B8AB] font-semibold">{workingBuyCount}</span>/
            <span className="text-[#DE6E62] font-semibold">{workingSellCount}</span>
          </span>
          <span className="text-[#858C98] whitespace-nowrap">
            Avg: <span className="text-[#E8EAEE] font-semibold">{avgPriceText}</span>
          </span>
          <span
            title={
              privacyMode
                ? 'Privacy Mode active — P/L hidden'
                : pnlOpenCents != null
                  ? `P/L Open: ${formatCompactDollars(pnlOpenCents, true)}`
                  : 'P/L Open'
            }
            className="text-[#858C98] whitespace-nowrap"
          >
            P/L:{' '}
            <span
              className={`font-semibold ${
                pnlOpenCents == null || pnlOpenCents === 0
                  ? 'text-[#858C98]'
                  : pnlOpenCents > 0
                    ? 'text-[#33B8AB]'
                    : 'text-[#DE6E62]'
              }`}
            >
              {pnlOpenCents != null
                ? privacyMode
                  ? PRIVACY_MASK_COMPACT
                  : formatCompactTelemetryDollars(pnlOpenCents, true)
                : '—'}
            </span>
          </span>
          <span
            title={
              privacyMode
                ? `Privacy Mode active — ${secondaryTelemetryLabel} hidden`
                : secondaryTelemetryCents != null
                  ? `${secondaryTelemetryLabel}: ${formatCompactDollars(secondaryTelemetryCents, mode === 'equity')}`
                  : secondaryTelemetryLabel
            }
            className="hidden @[340px]:inline text-[#858C98] whitespace-nowrap"
          >
            {secondaryTelemetryLabel}:{' '}
            <span
              className={`font-semibold ${
                secondaryTelemetryCents == null
                  ? 'text-[#858C98]'
                  : mode === 'equity'
                    ? secondaryTelemetryCents > 0
                      ? 'text-[#33B8AB]'
                      : secondaryTelemetryCents < 0
                        ? 'text-[#DE6E62]'
                        : 'text-[#858C98]'
                    : 'text-[#C6CCD5]'
              }`}
            >
              {secondaryTelemetryCents != null
                ? privacyMode
                  ? PRIVACY_MASK_COMPACT
                  : formatCompactTelemetryDollars(secondaryTelemetryCents, mode === 'equity')
                : '—'}
            </span>
          </span>
        </div>

        {/* Clear Horizontal View Toggle Bar with consistent thin iconography */}
        <div className="shrink-0 h-[24px] px-2 bg-[#181A1E] border-b border-white/[0.075] flex items-center justify-between gap-1 overflow-hidden">
          <div className="flex items-center gap-1 min-w-0">
            <button
              type="button"
              aria-pressed={showAt && mainView === 'AT'}
              onClick={() => {
                if (showAt && mainView === 'AT') {
                  if (showTs) setShowAt(false);
                } else {
                  setMainView('AT');
                  setShowAt(true);
                }
              }}
              className={`h-[18px] px-1.5 rounded-[4px] border font-mono-num text-2xs font-semibold inline-flex items-center gap-1 whitespace-nowrap transition-colors ${
                showAt && mainView === 'AT'
                  ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517]'
                  : 'bg-transparent border-white/[0.08] text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
              }`}
            >
              <List className="hidden @[380px]:inline-block w-2.5 h-2.5 shrink-0" strokeWidth={1.6} />
              <span>Ladder</span>
            </button>
            <button
              type="button"
              aria-pressed={showTs}
              onClick={() => {
                if (showTs && !showAt) {
                  setShowAt(true);
                  setShowTs(false);
                } else {
                  setShowTs((v) => !v);
                }
              }}
              className={`h-[18px] px-1.5 rounded-[4px] border font-mono-num text-2xs font-semibold inline-flex items-center gap-1 whitespace-nowrap transition-colors ${
                showTs
                  ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517]'
                  : 'bg-transparent border-white/[0.08] text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
              }`}
            >
              <Activity className="hidden @[380px]:inline-block w-2.5 h-2.5 shrink-0" strokeWidth={1.6} />
              <span>Tape</span>
            </button>
            <button
              type="button"
              aria-pressed={showAt && mainView === 'L2'}
              onClick={() => {
                if (showAt && mainView === 'L2') {
                  setMainView('AT');
                } else {
                  setMainView('L2');
                  setShowAt(true);
                }
              }}
              className={`h-[18px] px-1.5 rounded-[4px] border font-mono-num text-2xs font-semibold inline-flex items-center gap-1 whitespace-nowrap transition-colors ${
                showAt && mainView === 'L2'
                  ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517]'
                  : 'bg-transparent border-white/[0.08] text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
              }`}
            >
              <Layers className="hidden @[380px]:inline-block w-2.5 h-2.5 shrink-0" strokeWidth={1.6} />
              <span>{mode === 'option' ? 'L2 Book' : 'Depth'}</span>
            </button>
            {mode === 'option' && (
              <button
                type="button"
                aria-pressed={showAt && mainView === 'GREEKS'}
                onClick={() => {
                  if (showAt && mainView === 'GREEKS') {
                    setMainView('AT');
                  } else {
                    setMainView('GREEKS');
                    setShowAt(true);
                  }
                }}
                className={`h-[18px] px-1.5 rounded-[4px] border font-mono-num text-2xs font-semibold inline-flex items-center gap-1 whitespace-nowrap transition-colors ${
                  showAt && mainView === 'GREEKS'
                    ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517]'
                    : 'bg-transparent border-white/[0.08] text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
                }`}
              >
                <SlidersHorizontal className="hidden @[380px]:inline-block w-2.5 h-2.5 shrink-0" strokeWidth={1.6} />
                <span>Greeks</span>
              </button>
            )}
          </div>

          {showAt && mainView === 'AT' && (
            <button
              type="button"
              data-testid={`tos-dom-center-btn-${slotId}`}
              title="Center ladder on live price"
              onClick={handleExplicitCenterDom}
              className={`h-[18px] px-1.5 shrink-0 rounded-[4px] border font-mono-num text-2xs font-medium inline-flex items-center gap-1 whitespace-nowrap transition-colors ${
                userScrolledAway || domLiveOffscreenDir !== null
                  ? 'bg-[#2B2214] border-[#D4A14B]/55 text-[#E8C684] hover:bg-[#352814]'
                  : 'bg-[#1E2025] hover:bg-[#262930] border-white/[0.09] text-[#CFD4DC]'
              }`}
            >
              <Crosshair className="w-2.5 h-2.5 shrink-0" strokeWidth={1.6} />
              <span>Center</span>
            </button>
          )}
        </div>

        {/* 4. Split Body: DOM Price Ladder / L2 + Draggable Split + Collapsible Tape */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          <div ref={splitContainerRef} className="flex-1 min-w-0 flex overflow-hidden">
            {/* Primary DOM / L2 Pane */}
            {showAt && (
              <div
                style={showTs ? { width: `${domSplitPct}%` } : undefined}
                className={`${
                  showTs ? 'shrink-0' : 'flex-1'
                } min-w-0 flex flex-col overflow-hidden bg-[#141517]`}
                onMouseEnter={() => {
                  setIsHoveringDom(true);
                  handleHoverWarmQuote();
                }}
                onMouseLeave={() => {
                  setIsHoveringDom(false);
                  publishLadderHover(null);
                }}
              >
                {mainView === 'AT' ? (
                  <>
                    {/* DOM Header — balanced tracks (compact 5-col when Tape split is open so BUY/SELL never collapse) */}
                    <div
                      className={`shrink-0 grid ${
                        showTs
                          ? 'grid-cols-[minmax(28px,1fr)_36px_46px_36px_minmax(28px,1fr)]'
                          : 'grid-cols-[44px_minmax(0,1fr)_52px_54px_52px_minmax(0,1fr)]'
                      } h-[20px] items-center bg-[#181A1E] border-b border-white/[0.075] font-mono-num text-2xs font-semibold uppercase tracking-tight text-[#858C98]`}
                    >
                      {!showTs && <span className="text-right pr-1.5 whitespace-nowrap">VOL</span>}
                      <span className="text-center whitespace-nowrap text-[#33B8AB]/90">BUY</span>
                      <span className="text-right pr-1 whitespace-nowrap">{showTs ? 'BID' : 'BID SZ'}</span>
                      <span className="text-center whitespace-nowrap text-[#C6CCD5]">{showTs ? 'PX' : 'PRICE'}</span>
                      <span className="text-left pl-1 whitespace-nowrap">{showTs ? 'ASK' : 'ASK SZ'}</span>
                      <span className="text-center whitespace-nowrap text-[#DE6E62]/90">SELL</span>
                    </div>

                    {/* Virtualized DOM Stage with zero-shift floating live-price recenter pills */}
                    <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
                      {domLiveOffscreenDir === 'above' && (
                        <button
                          type="button"
                          onClick={handleExplicitCenterDom}
                          className="absolute top-0 inset-x-0 z-20 py-0.5 px-2 bg-[#162726]/95 border-b border-[#26A69A]/45 font-mono-num text-2xs font-semibold text-[#A7E6DF] hover:bg-[#1D3533] flex items-center justify-center gap-1"
                        >
                          <ArrowUp className="w-2.5 h-2.5" />
                          <span>
                            Live $
                            {formatSubCentsPlain(
                              mode === 'option' ? roundedMarkSubCents : equityLivePrice,
                            )}{' '}
                            · Center
                          </span>
                        </button>
                      )}
                      <div
                        ref={domScrollRef}
                        onWheel={handleUserDomScrollIntent}
                        onTouchMove={handleUserDomScrollIntent}
                        onScroll={handleDomScroll}
                        onPointerMove={(e) => {
                          const target = e.target as HTMLElement | null;
                          const rowEl = target?.closest<HTMLElement>('[data-dom-row-price]');
                          const rowPx = Number(rowEl?.dataset.domRowPrice);
                          const sideAttr = target?.closest<HTMLElement>('[data-dom-side]')?.dataset.domSide;
                          const side = sideAttr === 'buy' || sideAttr === 'sell' ? sideAttr : null;
                          const key =
                            mode === 'option'
                              ? quote?.optionId
                                ? makeOptionInstrumentKey(quote.optionId)
                                : null
                              : equitySymbol
                                ? makeEquityInstrumentKey(equitySymbol)
                                : null;
                          if (key && Number.isFinite(rowPx) && rowPx > 0) {
                            publishLadderHover({ instrumentKey: key, priceSubCents: rowPx, side });
                          } else {
                            publishLadderHover(null);
                          }
                        }}
                        onPointerDown={(e) => {
                          const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
                            'button[data-dom-side]',
                          );
                          if (btn) handleIntentWarmQuote();
                        }}
                        onClick={(e) => {
                          const target = e.target as HTMLElement | null;
                          const cancelTrigBtn = target?.closest<HTMLButtonElement>(
                            'button[data-dom-cancel-trigger]',
                          );
                          if (cancelTrigBtn) {
                            const trigId = cancelTrigBtn.dataset.domCancelTrigger;
                            if (trigId) void handleCancelSingleTrigger(e, trigId);
                            return;
                          }
                          const cancelEqBtn = target?.closest<HTMLButtonElement>(
                            'button[data-dom-cancel-equity-order]',
                          );
                          if (cancelEqBtn) {
                            const orderId = cancelEqBtn.dataset.domCancelEquityOrder;
                            if (orderId) void handleCancelSingleEquityOrder(e, orderId);
                            return;
                          }
                          const cancelBtn = target?.closest<HTMLButtonElement>('button[data-dom-cancel-order]');
                          if (cancelBtn) {
                            const orderId = cancelBtn.dataset.domCancelOrder;
                            if (orderId) void handleCancelSingleOrder(e, orderId);
                            return;
                          }
                          const cellBtn = target?.closest<HTMLButtonElement>('button[data-dom-side]');
                          if (cellBtn) {
                            const px = Number(cellBtn.dataset.domPrice);
                            const side = cellBtn.dataset.domSide;
                            if (Number.isFinite(px) && px > 0 && (side === 'buy' || side === 'sell')) {
                              handleDomCellClick(e, px, side);
                            }
                          }
                        }}
                        className="relative flex-1 min-h-0 overflow-y-auto cockpit-scroll [contain:layout_style_paint]"
                      >
                      {mode === 'option' ? (
                        !quote ? (
                          <div className="h-full flex items-center justify-center p-3 text-center text-compact text-[#686F7B]">
                            Select an option contract to load DOM ladder
                          </div>
                        ) : (
                          (() => {
                            const totalRows = optionLadderPrices.length;
                            const startIdx = Math.max(
                              0,
                              Math.floor(domScrollTop / DOM_ROW_HEIGHT_PX) - DOM_OVERSCAN_ROWS,
                            );
                            const endIdx = Math.min(
                              totalRows,
                              Math.ceil((domScrollTop + domViewportHeight) / DOM_ROW_HEIGHT_PX) +
                                DOM_OVERSCAN_ROWS,
                            );
                            const visiblePrices = optionLadderPrices.slice(startIdx, endIdx);
                            return (
                              <div style={{ height: totalRows * DOM_ROW_HEIGHT_PX, position: 'relative' }}>
                                <div
                                  style={{ transform: `translateY(${startIdx * DOM_ROW_HEIGHT_PX}px)` }}
                                  className="divide-y divide-white/[0.04]"
                                >
                                  {visiblePrices.map((rowPrice) => {
                                    const rowPriceText = formatSubCentsPlain(rowPrice);
                                    const isBid =
                                      !quote.overnightMarkOnly &&
                                      safeBidSubCents > 0 &&
                                      rowPrice === safeBidSubCents;
                                    const isAsk =
                                      !quote.overnightMarkOnly &&
                                      safeAskSubCents > 0 &&
                                      rowPrice === safeAskSubCents;
                                    const isMark =
                                      roundedMarkSubCents > 0 && rowPrice === roundedMarkSubCents;
                                    const isLast =
                                      roundedLastSubCents > 0 && rowPrice === roundedLastSubCents;
                                    const isAvg =
                                      roundedAvgCostSubCents > 0 && rowPrice === roundedAvgCostSubCents;
                                    const rowBuyOrders = buyOrdersByPrice.get(rowPrice);
                                    const rowSellOrders = sellOrdersByPrice.get(rowPrice);
                                    const rowBuyTriggers = buyTriggersByPrice.get(rowPrice);
                                    const rowSellTriggers = sellTriggersByPrice.get(rowPrice);
                                    const bidSize = isBid ? (quote.bidSize ?? 0) : 0;
                                    const askSize = isAsk ? (quote.askSize ?? 0) : 0;
                                    const bidPct =
                                      bidSize > 0 ? Math.min(100, (bidSize / optionMaxBookSize) * 100) : 0;
                                    const askPct =
                                      askSize > 0 ? Math.min(100, (askSize / optionMaxBookSize) * 100) : 0;

                                    return (
                                      <div
                                        key={rowPrice}
                                        data-dom-row-price={rowPrice}
                                        className={`grid ${
                                          showTs
                                            ? 'grid-cols-[minmax(28px,1fr)_36px_46px_36px_minmax(28px,1fr)]'
                                            : 'grid-cols-[44px_minmax(0,1fr)_52px_54px_52px_minmax(0,1fr)]'
                                        } h-[20px] items-stretch font-mono-num text-compact tabular-nums ${
                                          isAvg
                                            ? 'bg-[#D4A14B]/12 ring-1 ring-inset ring-[#D4A14B]/35'
                                            : isMark
                                              ? 'bg-white/[0.06]'
                                              : 'hover:bg-white/[0.025]'
                                        }`}
                                      >
                                        {/* Volume / Marker (omitted in compact Tape-split layout to preserve BUY/SELL width) */}
                                        {!showTs && (
                                          <div className="flex items-center justify-end pr-1.5 text-2xs text-[#686F7B] whitespace-nowrap">
                                            {isLast && quote.volume ? (
                                              <span className="text-[#858C98]">
                                                {formatCompactSize(quote.volume)}
                                              </span>
                                            ) : isAvg ? (
                                              <span className="text-[#E6C27D] font-semibold">AVG</span>
                                            ) : null}
                                          </div>
                                        )}

                                        {/* Buy Order / Trigger Click Cell */}
                                        <div className="relative flex items-center justify-center border-l border-white/[0.045]">
                                          {rowBuyOrders && rowBuyOrders.length > 0 ? (
                                            <button
                                              type="button"
                                              title="Click to cancel working buy order"
                                              data-dom-cancel-order={rowBuyOrders[0]!.brokerOrderId}
                                              className="w-[92%] h-[16px] rounded-[3px] bg-[#163834] hover:bg-[#4C2623] border border-[#26A69A]/45 text-[#A7E6DF] text-2xs font-semibold inline-flex items-center justify-center whitespace-nowrap"
                                            >
                                              B
                                              {privacyMode
                                                ? '•'
                                                : rowBuyOrders.reduce(
                                                    (acc, o) => acc + (o.remainingQuantity || o.quantity),
                                                    0,
                                                  )}
                                            </button>
                                          ) : rowBuyTriggers && rowBuyTriggers.length > 0 ? (
                                            <button
                                              type="button"
                                              title="Click to disarm option-mark trigger"
                                              data-dom-cancel-trigger={rowBuyTriggers[0]!.id}
                                              className="w-[92%] h-[16px] rounded-[3px] bg-[#352814] hover:bg-[#4C2623] border border-[#D4A14B]/55 text-[#E8C684] text-2xs font-semibold inline-flex items-center justify-center whitespace-nowrap"
                                            >
                                              {getTriggerChipKind(rowBuyTriggers[0]!)}
                                            </button>
                                          ) : (
                                            <button
                                              type="button"
                                              aria-label={`Buy limit at ${rowPriceText}`}
                                              title="Click = Limit Buy · Shift+Click = Option-Mark Stop"
                                              data-dom-side="buy"
                                              data-dom-price={rowPrice}
                                              className="w-full h-full hover:bg-[#26A69A]/18 text-transparent hover:text-[#64CFC4] focus-visible:text-[#64CFC4] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[#E8EAEE]/70 text-2xs font-semibold"
                                            >
                                              BUY
                                            </button>
                                          )}
                                        </div>

                                        {/* Bid Size + Translucent Teal Depth Bar */}
                                        <div className="relative flex items-center justify-end pr-1.5 border-l border-white/[0.045] overflow-hidden">
                                          {bidPct > 0 && (
                                            <span
                                              aria-hidden="true"
                                              style={{
                                                width: `${bidPct}%`,
                                                backgroundColor: 'rgba(38, 166, 154, 0.22)',
                                              }}
                                              className="pointer-events-none absolute inset-y-0 right-0"
                                            />
                                          )}
                                          <span
                                            className={`relative z-10 text-2xs whitespace-nowrap ${
                                              isBid ? 'text-[#64CFC4] font-semibold' : 'text-[#858C98]'
                                            }`}
                                          >
                                            {bidSize > 0 ? formatCompactSize(bidSize) : ''}
                                          </span>
                                        </div>

                                        {/* Center Price */}
                                        <div
                                          className={`flex items-center justify-center border-x border-white/[0.07] font-semibold whitespace-nowrap ${
                                            isMark
                                              ? 'bg-[#22252C] text-[#E8EAEE]'
                                              : isBid
                                                ? 'text-[#33B8AB]'
                                                : isAsk
                                                  ? 'text-[#DE6E62]'
                                                  : 'text-[#B8BFC9]'
                                          }`}
                                        >
                                          {rowPriceText}
                                        </div>

                                        {/* Ask Size + Translucent Coral Depth Bar */}
                                        <div className="relative flex items-center justify-start pl-1.5 border-r border-white/[0.045] overflow-hidden">
                                          {askPct > 0 && (
                                            <span
                                              aria-hidden="true"
                                              style={{
                                                width: `${askPct}%`,
                                                backgroundColor: 'rgba(209, 89, 77, 0.22)',
                                              }}
                                              className="pointer-events-none absolute inset-y-0 left-0"
                                            />
                                          )}
                                          <span
                                            className={`relative z-10 text-2xs whitespace-nowrap ${
                                              isAsk ? 'text-[#EDA199] font-semibold' : 'text-[#858C98]'
                                            }`}
                                          >
                                            {askSize > 0 ? formatCompactSize(askSize) : ''}
                                          </span>
                                        </div>

                                        {/* Sell Order / Trigger Click Cell */}
                                        <div className="relative flex items-center justify-center">
                                          {rowSellOrders && rowSellOrders.length > 0 ? (
                                            <button
                                              type="button"
                                              title="Click to cancel working sell order"
                                              data-dom-cancel-order={rowSellOrders[0]!.brokerOrderId}
                                              className="w-[92%] h-[16px] rounded-[3px] bg-[#3B1E1C] hover:bg-[#4C2623] border border-[#D1594D]/45 text-[#F2BCB6] text-2xs font-semibold inline-flex items-center justify-center whitespace-nowrap"
                                            >
                                              S
                                              {privacyMode
                                                ? '•'
                                                : rowSellOrders.reduce(
                                                    (acc, o) => acc + (o.remainingQuantity || o.quantity),
                                                    0,
                                                  )}
                                            </button>
                                          ) : rowSellTriggers && rowSellTriggers.length > 0 ? (
                                            <button
                                              type="button"
                                              title="Click to disarm option-mark trigger"
                                              data-dom-cancel-trigger={rowSellTriggers[0]!.id}
                                              className="w-[92%] h-[16px] rounded-[3px] bg-[#352814] hover:bg-[#4C2623] border border-[#D4A14B]/55 text-[#E8C684] text-2xs font-semibold inline-flex items-center justify-center whitespace-nowrap"
                                            >
                                              {getTriggerChipKind(rowSellTriggers[0]!)}
                                            </button>
                                          ) : (
                                            <button
                                              type="button"
                                              aria-label={`Sell limit at ${rowPriceText}`}
                                              title="Click = Limit Sell · Shift+Click = Option-Mark Stop"
                                              data-dom-side="sell"
                                              data-dom-price={rowPrice}
                                              className="w-full h-full hover:bg-[#D1594D]/18 text-transparent hover:text-[#EDA199] focus-visible:text-[#EDA199] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[#E8EAEE]/70 text-2xs font-semibold"
                                            >
                                              SELL
                                            </button>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          })()
                        )
                      ) : equityLadderRows.length === 0 ? (
                        <div className="h-full flex items-center justify-center p-3 text-center text-compact text-[#686F7B]">
                          Waiting for {equitySymbol} L2 / quote ticks…
                        </div>
                      ) : (
                        (() => {
                          const totalRows = equityLadderRows.length;
                          const startIdx = Math.max(
                            0,
                            Math.floor(domScrollTop / DOM_ROW_HEIGHT_PX) - DOM_OVERSCAN_ROWS,
                          );
                          const endIdx = Math.min(
                            totalRows,
                            Math.ceil((domScrollTop + domViewportHeight) / DOM_ROW_HEIGHT_PX) +
                              DOM_OVERSCAN_ROWS,
                          );
                          const visibleEquityRows = equityLadderRows.slice(startIdx, endIdx);
                          return (
                            <>
                              <div style={{ height: totalRows * DOM_ROW_HEIGHT_PX, position: 'relative' }}>
                                <div
                                  style={{ transform: `translateY(${startIdx * DOM_ROW_HEIGHT_PX}px)` }}
                                  className="divide-y divide-white/[0.04]"
                                >
                                  {visibleEquityRows.map((row) => {
                                    const bidPct =
                                      row.bidQty > 0
                                        ? Math.min(100, (row.bidQty / equityMaxDepthQty) * 100)
                                        : 0;
                                    const askPct =
                                      row.askQty > 0
                                        ? Math.min(100, (row.askQty / equityMaxDepthQty) * 100)
                                        : 0;

                                    const eqBuyOrders = equityBuyOrdersByPrice.get(row.priceSubCents);
                                    const eqSellOrders = equitySellOrdersByPrice.get(row.priceSubCents);

                                    return (
                                      <div
                                        key={row.key}
                                        data-dom-row-price={row.priceSubCents}
                                        className={`grid ${
                                          showTs
                                            ? 'grid-cols-[minmax(28px,1fr)_36px_46px_36px_minmax(28px,1fr)]'
                                            : 'grid-cols-[44px_minmax(0,1fr)_52px_54px_52px_minmax(0,1fr)]'
                                        } h-[20px] items-stretch font-mono-num text-compact tabular-nums ${
                                          row.isAvg
                                            ? 'bg-[#D4A14B]/12 ring-1 ring-inset ring-[#D4A14B]/35'
                                            : row.isLast
                                              ? 'bg-white/[0.055]'
                                              : 'hover:bg-white/[0.025]'
                                        }`}
                                      >
                                        {!showTs && (
                                          <div className="flex items-center justify-end pr-1.5 text-2xs text-[#686F7B] whitespace-nowrap">
                                            {row.isAvg ? (
                                              <span className="text-[#E6C27D] font-semibold">AVG</span>
                                            ) : row.isLast ? (
                                              <span className="text-[#E8EAEE] font-semibold">LAST</span>
                                            ) : null}
                                          </div>
                                        )}

                                        <div className="flex items-center justify-center border-l border-white/[0.045]">
                                          {eqBuyOrders && eqBuyOrders.length > 0 ? (
                                            <button
                                              type="button"
                                              title="Click to cancel working equity buy order"
                                              data-dom-cancel-equity-order={eqBuyOrders[0]!.brokerOrderId}
                                              className="w-[92%] h-[16px] rounded-[3px] bg-[#163834] hover:bg-[#4C2623] border border-[#26A69A]/45 text-[#A7E6DF] text-2xs font-semibold inline-flex items-center justify-center whitespace-nowrap"
                                            >
                                              B
                                              {privacyMode
                                                ? '•'
                                                : formatEquityQty(
                                                    eqBuyOrders.reduce(
                                                      (acc, o) => acc + (o.remainingQuantity || o.quantity),
                                                      0,
                                                    ),
                                                  )}
                                            </button>
                                          ) : (
                                            <button
                                              type="button"
                                              aria-label={`Equity buy cell ${formatSubCentsPlain(row.priceSubCents)}`}
                                              data-dom-side="buy"
                                              data-dom-price={row.priceSubCents}
                                              className="w-full h-full hover:bg-[#26A69A]/14 text-transparent hover:text-[#64CFC4]/85 focus-visible:text-[#64CFC4] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[#E8EAEE]/70 text-2xs font-semibold"
                                            >
                                              {hasPlaceEquityCap ? 'BUY' : 'VIEW'}
                                            </button>
                                          )}
                                        </div>

                                        <div className="relative flex items-center justify-end pr-1.5 border-l border-white/[0.045] overflow-hidden">
                                          {bidPct > 0 && (
                                            <span
                                              aria-hidden="true"
                                              style={{
                                                width: `${bidPct}%`,
                                                backgroundColor: 'rgba(38, 166, 154, 0.22)',
                                              }}
                                              className="pointer-events-none absolute inset-y-0 right-0"
                                            />
                                          )}
                                          <span
                                            className={`relative z-10 text-2xs whitespace-nowrap ${
                                              row.isBid ? 'text-[#64CFC4] font-semibold' : 'text-[#64CFC4]/75'
                                            }`}
                                          >
                                            {row.bidQty > 0 ? formatCompactSize(row.bidQty) : ''}
                                          </span>
                                        </div>

                                        <div
                                          className={`flex items-center justify-center border-x border-white/[0.07] font-semibold whitespace-nowrap ${
                                            row.isLast
                                              ? 'bg-[#22252C] text-[#E8EAEE]'
                                              : row.isBid
                                                ? 'text-[#33B8AB]'
                                                : row.isAsk
                                                  ? 'text-[#DE6E62]'
                                                  : 'text-[#B8BFC9]'
                                          }`}
                                        >
                                          {formatSubCentsPlain(row.priceSubCents)}
                                        </div>

                                        <div className="relative flex items-center justify-start pl-1.5 border-r border-white/[0.045] overflow-hidden">
                                          {askPct > 0 && (
                                            <span
                                              aria-hidden="true"
                                              style={{
                                                width: `${askPct}%`,
                                                backgroundColor: 'rgba(209, 89, 77, 0.22)',
                                              }}
                                              className="pointer-events-none absolute inset-y-0 left-0"
                                            />
                                          )}
                                          <span
                                            className={`relative z-10 text-2xs whitespace-nowrap ${
                                              row.isAsk ? 'text-[#EDA199] font-semibold' : 'text-[#EDA199]/75'
                                            }`}
                                          >
                                            {row.askQty > 0 ? formatCompactSize(row.askQty) : ''}
                                          </span>
                                        </div>

                                        <div className="flex items-center justify-center">
                                          {eqSellOrders && eqSellOrders.length > 0 ? (
                                            <button
                                              type="button"
                                              title="Click to cancel working equity sell order"
                                              data-dom-cancel-equity-order={eqSellOrders[0]!.brokerOrderId}
                                              className="w-[92%] h-[16px] rounded-[3px] bg-[#3B1E1C] hover:bg-[#4C2623] border border-[#D1594D]/45 text-[#F2BCB6] text-2xs font-semibold inline-flex items-center justify-center whitespace-nowrap"
                                            >
                                              S
                                              {privacyMode
                                                ? '•'
                                                : formatEquityQty(
                                                    eqSellOrders.reduce(
                                                      (acc, o) => acc + (o.remainingQuantity || o.quantity),
                                                      0,
                                                    ),
                                                  )}
                                            </button>
                                          ) : (
                                            <button
                                              type="button"
                                              aria-label={`Equity sell cell ${formatSubCentsPlain(row.priceSubCents)}`}
                                              data-dom-side="sell"
                                              data-dom-price={row.priceSubCents}
                                              className="w-full h-full hover:bg-[#D1594D]/14 text-transparent hover:text-[#EDA199]/85 focus-visible:text-[#EDA199] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[#E8EAEE]/70 text-2xs font-semibold"
                                            >
                                              {hasPlaceEquityCap ? 'SELL' : 'VIEW'}
                                            </button>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            </>
                          );
                        })()
                      )}
                      </div>
                      {domLiveOffscreenDir === 'below' && (
                        <button
                          type="button"
                          onClick={handleExplicitCenterDom}
                          className="absolute bottom-0 inset-x-0 z-20 py-0.5 px-2 bg-[#162726]/95 border-t border-[#26A69A]/45 font-mono-num text-2xs font-semibold text-[#A7E6DF] hover:bg-[#1D3533] flex items-center justify-center gap-1"
                        >
                          <ArrowDown className="w-2.5 h-2.5" />
                          <span>
                            Live $
                            {formatSubCentsPlain(
                              mode === 'option' ? roundedMarkSubCents : equityLivePrice,
                            )}{' '}
                            · Center
                          </span>
                        </button>
                      )}
                    </div>

                    {mode === 'equity' && equityLadderRows.length > 0 && !hasRealEquityBook && (
                      <div className="shrink-0 px-2 py-0.5 text-center font-mono-num text-2xs text-[#686F7B] bg-[#111214] border-t border-white/[0.06]">
                        L2 Depth Unavailable · Anchored on Last
                      </div>
                    )}

                    {/* Subtle Footer Strip for Option Center when drifted */}
                    {mode === 'option' &&
                      quote &&
                      roundedMarkSubCents > 0 &&
                      anchorSubCents !== roundedMarkSubCents && (
                        <button
                          type="button"
                          onClick={handleExplicitCenterDom}
                          className="shrink-0 h-[18px] px-2 bg-[#181A1E] hover:bg-[#22252C] border-t border-white/[0.075] flex items-center justify-center font-mono-num text-2xs font-medium text-[#64CFC4]"
                        >
                          Center @ ${formatSubCentsPlain(roundedMarkSubCents)}
                        </button>
                      )}
                  </>
                ) : mainView === 'L2' ? (
                  /* Real-Time Underlying Equity Level 2 Order Book (shared by Option L2 Book & Equity Depth) */
                  <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[#141517]">
                    {/* Imbalance summary strip when L2 levels are present */}
                    {l2TotalBidQty + l2TotalAskQty > 0 && (
                      <div className="shrink-0 px-1.5 py-1 bg-[#181A1E] border-b border-white/[0.065] space-y-1">
                        <div className="flex items-center justify-between font-mono-num text-2xs tabular-nums">
                          <span className="text-[#33B8AB] font-semibold">
                            Bid {l2BidImbalancePct}% ({formatCompactSize(l2TotalBidQty)})
                          </span>
                          <span className="text-[#DE6E62] font-semibold">
                            Ask {100 - l2BidImbalancePct}% ({formatCompactSize(l2TotalAskQty)})
                          </span>
                        </div>
                        <div className="h-[3px] w-full rounded-full overflow-hidden bg-[#262930] flex">
                          <div
                            style={{ width: `${l2BidImbalancePct}%` }}
                            className="h-full bg-[#26A69A]"
                          />
                          <div
                            style={{ width: `${100 - l2BidImbalancePct}%` }}
                            className="h-full bg-[#D1594D]"
                          />
                        </div>
                      </div>
                    )}

                    <div className="shrink-0 grid grid-cols-4 h-[19px] px-1 items-center bg-[#181A1E] border-b border-white/[0.075] font-mono-num text-2xs font-semibold uppercase text-[#858C98]">
                      <span>Bid Sz</span>
                      <span className="text-right pr-1 text-[#33B8AB]">Bid</span>
                      <span className="pl-1 text-[#DE6E62]">Ask</span>
                      <span className="text-right">Ask Sz</span>
                    </div>

                    <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll divide-y divide-white/[0.04]">
                      {Math.max(sortedEquityBids.length, sortedEquityAsks.length) === 0 ? (
                        <div className="h-full flex items-center justify-center p-3 text-center font-mono-num text-compact text-[#686F7B]">
                          Level 2 order book unavailable for {l2DisplaySymbol || equitySymbol}
                        </div>
                      ) : (
                        Array.from({
                          length: Math.max(sortedEquityBids.length, sortedEquityAsks.length),
                        }).map((_, idx) => {
                          const bid = sortedEquityBids[idx];
                          const ask = sortedEquityAsks[idx];
                          const bidW = bid
                            ? Math.min(100, (bid.quantity / l2MaxDepthQty) * 100)
                            : 0;
                          const askW = ask
                            ? Math.min(100, (ask.quantity / l2MaxDepthQty) * 100)
                            : 0;
                          return (
                            <div
                              key={idx}
                              className="grid grid-cols-4 h-[20px] items-center font-mono-num text-compact tabular-nums"
                            >
                              <div className="relative h-full flex items-center pl-1 overflow-hidden">
                                {bidW > 0 && (
                                  <span
                                    aria-hidden="true"
                                    style={{
                                      width: `${bidW}%`,
                                      backgroundColor: 'rgba(38, 166, 154, 0.22)',
                                    }}
                                    className="pointer-events-none absolute inset-y-0 left-0"
                                  />
                                )}
                                <span className="relative z-10 text-[#9AA1AC]">
                                  {bid ? formatCompactSize(bid.quantity) : ''}
                                </span>
                              </div>
                              <span className="text-right pr-1 font-semibold text-[#33B8AB] border-r border-white/[0.07]">
                                {bid ? formatSubCentsPlain(bid.priceSubCents) : ''}
                              </span>
                              <span className="pl-1 font-semibold text-[#DE6E62]">
                                {ask ? formatSubCentsPlain(ask.priceSubCents) : ''}
                              </span>
                              <div className="relative h-full flex items-center justify-end pr-1 overflow-hidden">
                                {askW > 0 && (
                                  <span
                                    aria-hidden="true"
                                    style={{
                                      width: `${askW}%`,
                                      backgroundColor: 'rgba(209, 89, 77, 0.22)',
                                    }}
                                    className="pointer-events-none absolute inset-y-0 right-0"
                                  />
                                )}
                                <span className="relative z-10 text-[#9AA1AC]">
                                  {ask ? formatCompactSize(ask.quantity) : ''}
                                </span>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>

                    {mode === 'option' && (
                      <div className="shrink-0 px-1.5 py-1 bg-[#181A1E] border-t border-white/[0.075] font-mono-num text-2xs text-[#858C98] truncate text-center">
                        {l2DisplaySymbol || equitySymbol} Equity L2 · Options provide NBBO top-of-book
                      </div>
                    )}
                  </div>
                ) : (
                  /* Contract NBBO & Greeks View */
                  <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[#141517]">
                    <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll p-2 font-mono-num text-compact space-y-2">
                      <div className="text-2xs uppercase tracking-wider font-semibold text-[#858C98]">
                        NBBO &amp; Contract Greeks
                      </div>
                      {!quote ? (
                        <div className="text-[#686F7B]">No contract selected</div>
                      ) : (
                        <div className="grid grid-cols-2 gap-1.5">
                          {quote.overnightStaleRth ? (
                            <div className="col-span-2 p-1.5 rounded-[4px] bg-[#181A1E] border border-[#D1594D]/35 flex items-center justify-between gap-2">
                              <div>
                                <div className="text-2xs text-[#EDA199]">
                                  STALE RTH CLOSE (EXEC BLOCKED)
                                </div>
                                <div className="text-[#E8EAEE] font-semibold">
                                  ${formatSubCentsPlain(quote.markSubCents)}
                                </div>
                              </div>
                              <span
                                title="Stale RTH close quote — awaiting live 24/5 overnight mark (execution blocked)"
                                className="px-1.5 py-0.5 rounded-[4px] bg-[#D1594D]/14 border border-[#D1594D]/35 text-2xs font-semibold text-[#EDA199] whitespace-nowrap"
                              >
                                Stale RTH
                              </span>
                            </div>
                          ) : quote.overnightMarkOnly ? (
                            <div className="col-span-2 p-1.5 rounded-[4px] bg-[#181A1E] border border-[#D4A14B]/30 flex items-center justify-between gap-2">
                              <div>
                                <div className="text-2xs text-[#858C98]">
                                  OVERNIGHT MARK (NBBO PAUSED)
                                </div>
                                <div className="text-[#E8EAEE] font-semibold">
                                  ${formatSubCentsPlain(quote.markSubCents)}
                                </div>
                              </div>
                              <span
                                title={GTH_MARK_TOOLTIP_LABEL}
                                className="px-1.5 py-0.5 rounded-[4px] bg-[#D4A14B]/14 border border-[#D4A14B]/35 text-2xs font-semibold text-[#E6C27D] whitespace-nowrap"
                              >
                                {GTH_MARK_BADGE_LABEL}
                              </span>
                            </div>
                          ) : (
                            <>
                              <div className="p-1.5 rounded-[4px] bg-[#181A1E] border border-white/[0.075]">
                                <div className="text-2xs text-[#858C98]">BID × SZ</div>
                                <div className="text-[#33B8AB] font-semibold">
                                  ${formatSubCentsPlain(quote.bidSubCents)} × {quote.bidSize ?? 0}
                                </div>
                              </div>
                              <div className="p-1.5 rounded-[4px] bg-[#181A1E] border border-white/[0.075]">
                                <div className="text-2xs text-[#858C98]">ASK × SZ</div>
                                <div className="text-[#DE6E62] font-semibold">
                                  ${formatSubCentsPlain(quote.askSubCents)} × {quote.askSize ?? 0}
                                </div>
                              </div>
                            </>
                          )}
                          <div className="p-1.5 rounded-[4px] bg-[#181A1E] border border-white/[0.075]">
                            <div className="text-2xs text-[#858C98]">DELTA / GAMMA</div>
                            <div className="text-[#E8EAEE] font-medium">
                              {quote.delta != null ? quote.delta.toFixed(3) : '—'} /{' '}
                              {quote.gamma != null ? quote.gamma.toFixed(3) : '—'}
                            </div>
                          </div>
                          <div className="p-1.5 rounded-[4px] bg-[#181A1E] border border-white/[0.075]">
                            <div className="text-2xs text-[#858C98]">THETA / IV</div>
                            <div className="text-[#E8EAEE] font-medium">
                              {quote.theta != null ? quote.theta.toFixed(3) : '—'} /{' '}
                              {quote.impliedVolatility != null
                                ? `${(quote.impliedVolatility * 100).toFixed(1)}%`
                                : '—'}
                            </div>
                          </div>
                          <div className="p-1.5 rounded-[4px] bg-[#181A1E] border border-white/[0.075]">
                            <div className="text-2xs text-[#858C98]">VOLUME</div>
                            <div className="text-[#C6CCD5] font-medium">
                              {quote.volume != null ? formatIntEnUs(quote.volume) : '—'}
                            </div>
                          </div>
                          <div className="p-1.5 rounded-[4px] bg-[#181A1E] border border-white/[0.075]">
                            <div className="text-2xs text-[#858C98]">OPEN INT</div>
                            <div className="text-[#C6CCD5] font-medium">
                              {quote.openInterest != null
                                ? formatIntEnUs(quote.openInterest)
                                : '—'}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Draggable Vertical Resize Handle between DOM (AT) and Time & Sales (TS) */}
            {showAt && showTs && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize DOM and Time & Sales"
                aria-valuenow={Math.round(domSplitPct)}
                aria-valuemin={MIN_DOM_SPLIT_PCT}
                aria-valuemax={MAX_DOM_SPLIT_PCT}
                tabIndex={0}
                data-testid={`tos-at-split-${slotId}`}
                title="Drag to resize Ladder / Tape · Double-click to reset"
                onPointerDown={handleStartSplitDrag}
                onDoubleClick={() => setDomSplitPct(DEFAULT_DOM_SPLIT_PCT)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    setDomSplitPct((p) => Math.max(MIN_DOM_SPLIT_PCT, p - 3));
                  } else if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    setDomSplitPct((p) => Math.min(MAX_DOM_SPLIT_PCT, p + 3));
                  }
                }}
                className="w-[5px] -mx-[2px] z-10 shrink-0 cursor-col-resize group flex items-center justify-center touch-none focus:outline-none"
              >
                <div
                  className={`h-full transition-all ${
                    isDraggingSplit
                      ? 'w-[2px] bg-[#26A69A]/75'
                      : 'w-[1px] bg-white/[0.075] group-hover:w-[2px] group-hover:bg-[#26A69A]/55 group-focus-visible:w-[2px] group-focus-visible:bg-[#26A69A]/70'
                  }`}
                />
              </div>
            )}

            {/* Collapsible Time & Sales (TS) Pane */}
            {showTs && (
              <div
                data-testid={`tos-at-ts-${slotId}`}
                className="flex-1 min-w-0 flex flex-col overflow-hidden bg-[#111214]"
              >
                <div className="shrink-0 grid grid-cols-[68px_minmax(0,1fr)_minmax(0,0.75fr)] h-[19px] px-1 items-center bg-[#181A1E] border-b border-white/[0.075] font-mono-num text-2xs font-semibold uppercase text-[#858C98]">
                  <span className="whitespace-nowrap">Time</span>
                  <span className="text-right truncate">Price</span>
                  <span className="text-right truncate">Size</span>
                </div>
                <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll divide-y divide-white/[0.035]">
                  {newestTapePrints.length === 0 ? (
                    <div className="px-1.5 py-3 text-center font-mono-num text-2xs text-[#686F7B]">
                      Waiting for ticks…
                    </div>
                  ) : (
                    newestTapePrints.slice(0, 60).map((print) => (
                      <div
                        key={print.id}
                        className={`grid grid-cols-[68px_minmax(0,1fr)_minmax(0,0.75fr)] h-[18px] px-1 items-center font-mono-num text-2xs tabular-nums ${
                          print.side === 'up'
                            ? 'text-[#33B8AB]'
                            : print.side === 'down'
                              ? 'text-[#DE6E62]'
                              : 'text-[#B8BFC9]'
                        }`}
                      >
                        <span className="text-[#7A818E] whitespace-nowrap">
                          {formatClockTime(print.tsMs)}
                        </span>
                        <span className="text-right font-medium truncate">
                          {formatSubCentsPlain(print.priceSubCents)}
                        </span>
                        <span className="text-right truncate">
                          {formatCompactSize(print.size) || '0'}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  },
  (prev, next) => {
    if (
      prev.slotId !== next.slotId ||
      prev.mode !== next.mode ||
      prev.quote !== next.quote ||
      prev.position !== next.position ||
      prev.availableOptions !== next.availableOptions ||
      prev.onSelectOptionId !== next.onSelectOptionId ||
      prev.equitySymbol !== next.equitySymbol ||
      (prev.mode === 'equity' &&
        (prev.equityPriceSubCents !== next.equityPriceSubCents ||
          prev.equityChangePct !== next.equityChangePct)) ||
      prev.equityPosition !== next.equityPosition ||
      prev.equityBook !== next.equityBook ||
      prev.linkGroup !== next.linkGroup ||
      prev.onCycleLinkGroup !== next.onCycleLinkGroup ||
      prev.onChangeEquitySymbol !== next.onChangeEquitySymbol ||
      prev.onChangeMode !== next.onChangeMode ||
      prev.tapePrints !== next.tapePrints ||
      prev.safetyMode !== next.safetyMode ||
      prev.isLiveMode !== next.isLiveMode ||
      prev.isFrozenQuotes !== next.isFrozenQuotes ||
      prev.isFlatteningAll !== next.isFlatteningAll ||
      prev.flatteningOptionIds !== next.flatteningOptionIds ||
      prev.flattenLockedOptionIds !== next.flattenLockedOptionIds ||
      prev.smartFastPace !== next.smartFastPace ||
      prev.smartFallbackToMarket !== next.smartFallbackToMarket ||
      prev.onSubmitOrder !== next.onSubmitOrder ||
      prev.onCancelOrder !== next.onCancelOrder ||
      prev.onFlattenPosition !== next.onFlattenPosition ||
      prev.onSubmitEquityOrder !== next.onSubmitEquityOrder ||
      prev.onCancelEquityOrder !== next.onCancelEquityOrder ||
      prev.onFlattenEquityPosition !== next.onFlattenEquityPosition ||
      prev.onCreatePriceTrigger !== next.onCreatePriceTrigger ||
      prev.onCancelPriceTrigger !== next.onCancelPriceTrigger ||
      prev.onLinkSymbol !== next.onLinkSymbol
    ) {
      return false;
    }
    if (prev.snapshot === next.snapshot) return true;
    if (!prev.snapshot || !next.snapshot) return false;
    // Ignore snapshot.localOrders mutations and sub-minute serverNowMs ticks
    return (
      prev.snapshot.policy === next.snapshot.policy &&
      prev.snapshot.activeAccountNumber === next.snapshot.activeAccountNumber &&
      prev.snapshot.accounts === next.snapshot.accounts &&
      prev.snapshot.brokerOrders === next.snapshot.brokerOrders &&
      prev.snapshot.equityOrders === next.snapshot.equityOrders &&
      prev.snapshot.priceTriggers === next.snapshot.priceTriggers &&
      prev.snapshot.equityCapabilities === next.snapshot.equityCapabilities &&
      Math.floor((prev.snapshot.serverNowMs ?? 0) / 60_000) ===
        Math.floor((next.snapshot.serverNowMs ?? 0) / 60_000)
    );
  },
);

TosActiveTraderCell.displayName = 'TosActiveTraderCell';
