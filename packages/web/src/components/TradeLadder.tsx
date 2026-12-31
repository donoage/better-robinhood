import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  computeDte,
  computeMidSubCents,
  computeSideFavorableMidSubCents,
  computeSpreadBps,
  formatCentsDisplay,
  getTickForPrice,
  resolveOptionSessionRouting,
  roundToTick,
  WORKING_ORDER_STATE_SET,
  type BrokerOrder,
  type CockpitSnapshot,
  type CreatePriceTriggerRequest,
  type EquityPriceBookSnapshot,
  type OptionAction,
  type OptionContractQuote,
  type OptionPosition,
  type SingleLegOrderIntent,
  type TriggerCondition,
} from '@better-robinhood/shared';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Layers,
  Minus,
  MoveVertical,
  Plus,
  ShieldAlert,
  X,
  Zap,
} from 'lucide-react';
import { cockpitApi } from '../api/client';
import {
  PRIVACY_MASK_AMOUNT,
  PRIVACY_MASK_QTY,
  redactSensitiveMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import {
  formatDteBadge,
  formatExpNumeric,
  formatPct,
  formatStrikeCompact,
  formatSubCentsPlain,
  generateUuidV4,
  GTH_MARK_BADGE_LABEL,
  GTH_MARK_TOOLTIP_LABEL,
} from '../utils/format';
import { isCashIndexSymbol } from '../lib/chartUtils';
import {
  makeOptionInstrumentKey,
  publishLadderHover,
  subscribeChartHover,
} from '../lib/ladderChartSync';
import { HoldConfirmButton } from './HoldConfirmButton';
import { TickerLogo } from './TickerLogo';
import {
  buildLadderPriceRows,
  computeLadderHoverBadges,
  computeTickOpenPnlDollars,
  computeViewportOffscreenActive,
  countRemainingTicksBelow,
  formatTrailBps,
  getPriceOffscreenDirection,
  getTriggerColumnSide,
  isPassiveLadderPrice,
  LADDER_EXPAND_STEP_TICKS,
  LADDER_GRID_COLUMNS,
  LADDER_HALF_TICKS,
  LADDER_MAX_EXTRA_TICKS,
  QTY_PRESETS,
  TRAIL_DOLLAR_PRESETS,
  TRAIL_PERCENT_PRESETS,
  type ExtendedCreatePriceTriggerRequest,
  type ExtendedPriceTrigger,
  type LadderClickMode,
  type LadderSide,
  type MovingLadderItem,
  type ResolvedLadderClick,
  type TrailUnit,
} from './tradeLadderLogic';
import { TradeLadderRow } from './TradeLadderRow';

export interface TradeLadderProps {
  snapshot: CockpitSnapshot | null;
  quote: OptionContractQuote | null;
  siblingQuote?: OptionContractQuote | null;
  position: OptionPosition | null;
  quantity: number;
  safetyMode?: ExecutionSafetyMode;
  isFrozenQuotes: boolean;
  isLiveMode: boolean;
  smartFastPace?: boolean;
  smartFallbackToMarket?: boolean;
  onChangeQuantity: (qty: number) => void;
  onFlipCallPut?: (target: 'call' | 'put') => void;
  onSubmitOrder: (refId: string, intent: SingleLegOrderIntent) => Promise<boolean>;
  onWalkOrder: (
    order: BrokerOrder,
    newLimitSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelOrder: (brokerOrderId: string) => Promise<void>;
  onFlattenPosition: (pos: OptionPosition) => Promise<boolean | void>;
  onCreatePriceTrigger: (req: CreatePriceTriggerRequest) => Promise<void>;
  onCancelPriceTrigger: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
  onMovePriceTrigger?: (triggerId: string, newTargetSubCents: number) => Promise<void>;
  onToggleTradingMode: (nextMode: 'READ_ONLY' | 'LIVE') => Promise<void>;
  onSwitchToChain?: () => void;
  onCloseBlade?: () => void;
  isActive?: boolean;
}

const LADDER_CONFIRM_TIMEOUT_MS = 10_000;
const LADDER_CONFIRM_ANTIBOUNCE_MS = 180;

interface PendingLadderConfirm {
  resolved: ResolvedLadderClick;
  createdAtMs: number;
}

function isHighRiskLadderAction(resolved: ResolvedLadderClick): boolean {
  if (resolved.action === 'STO' || resolved.triggerRole === 'ENTRY_SELL') return true;
  if (resolved.kind === 'MARKET' && resolved.action === 'BTO') {
    return true;
  }
  return false;
}

export function isSamePendingLadderConfirmation(
  prev: ResolvedLadderClick,
  next: ResolvedLadderClick,
): boolean {
  return (
    prev.kind === next.kind &&
    prev.side === next.side &&
    prev.action === next.action &&
    prev.priceSubCents === next.priceSubCents &&
    prev.quantity === next.quantity &&
    prev.optionId === next.optionId &&
    prev.accountNumber === next.accountNumber &&
    prev.triggerRole === next.triggerRole &&
    prev.condition === next.condition &&
    prev.tpSubCents === next.tpSubCents &&
    prev.tpCondition === next.tpCondition &&
    prev.slSubCents === next.slSubCents &&
    prev.slCondition === next.slCondition &&
    prev.trailOffsetSubCents === next.trailOffsetSubCents &&
    prev.trailPercentBps === next.trailPercentBps
  );
}

export const TradeLadder: React.FC<TradeLadderProps> = React.memo(
  ({
    snapshot,
    quote,
    siblingQuote = null,
    position,
    quantity,
    safetyMode = 'SAFE',
    isFrozenQuotes,
    isLiveMode,
    smartFastPace = false,
    smartFallbackToMarket = false,
    onChangeQuantity,
    onFlipCallPut,
    onSubmitOrder,
    onWalkOrder,
    onCancelOrder,
    onFlattenPosition,
    onCreatePriceTrigger,
    onCancelPriceTrigger,
    onMovePriceTrigger,
    onToggleTradingMode,
    onSwitchToChain,
    onCloseBlade,
    isActive = true,
  }) => {
    const policy = snapshot?.policy ?? null;
    const activeAccountNumber = snapshot?.activeAccountNumber ?? position?.accountNumber ?? '';
    const activeAccount = useMemo(
      () => snapshot?.accounts.find((a) => a.accountNumber === activeAccountNumber) ?? null,
      [snapshot?.accounts, activeAccountNumber],
    );
    const isAccountTradable = activeAccount ? activeAccount.agenticAllowed : false;
    const isSim = Boolean(snapshot?.isSimServer);

    const privacyMode = usePrivacyMode();

    const serverNowMinuteMs = snapshot?.serverNowMs
      ? Math.floor(snapshot.serverNowMs / 60_000) * 60_000
      : 0;

    const [clickMode, setClickMode] = useState<LadderClickMode>('AUTO');
    const [ocoTpOffsetSubCents, setOcoTpOffsetSubCents] = useState<number>(2000); // +$0.20
    const [ocoSlOffsetSubCents, setOcoSlOffsetSubCents] = useState<number>(1500); // -$0.15
    const [trailUnit, setTrailUnit] = useState<TrailUnit>('dollar');
    const [trailDollarSubCents, setTrailDollarSubCents] = useState<number>(1500); // $0.15
    const [trailPercentBps, setTrailPercentBps] = useState<number>(1000); // 10%
    const [qtyInputText, setQtyInputText] = useState<string>(() => String(quantity));
    const [isEditingQty, setIsEditingQty] = useState<boolean>(false);
    const [confirmEnableLive, setConfirmEnableLive] = useState<boolean>(false);
    const [l2Expanded, setL2Expanded] = useState<boolean>(false);
    const [l2Book, setL2Book] = useState<EquityPriceBookSnapshot | null>(null);
    const [l2Loading, setL2Loading] = useState<boolean>(false);

    // Anchor price & dynamic top/bottom expansion for the vertical ladder; never auto-centers while/after user scrolls
    const [anchorSubCents, setAnchorSubCents] = useState<number>(0);
    const [extraTicksAbove, setExtraTicksAbove] = useState<number>(0);
    const [extraTicksBelow, setExtraTicksBelow] = useState<number>(0);
    const [isHoveringLadder, setIsHoveringLadder] = useState<boolean>(false);
    const [userScrolledAway, setUserScrolledAway] = useState<boolean>(false);
    const [visibleRowRange, setVisibleRowRange] = useState<{ start: number; end: number }>({
      start: 0,
      end: 250,
    });

    // Move mode, Drag-and-Drop, safety confirmation/hold, and busy/notice states
    const [movingItem, setMovingItem] = useState<MovingLadderItem | null>(null);
    const [draggingItem, setDraggingItem] = useState<MovingLadderItem | null>(null);
    const [dragOverPrice, setDragOverPrice] = useState<number | null>(null);
    const [pendingConfirm, setPendingConfirm] = useState<PendingLadderConfirm | null>(null);
    const [confirmRemainingSec, setConfirmRemainingSec] = useState<number>(
      Math.ceil(LADDER_CONFIRM_TIMEOUT_MS / 1000),
    );
    const [confirmLocked, setConfirmLocked] = useState<boolean>(false);
    const [holdingCell, setHoldingCell] = useState<{
      rowPrice: number;
      side: LadderSide;
      durationMs: number;
    } | null>(null);
    const [busy, setBusy] = useState<boolean>(false);
    const [notice, setNotice] = useState<{ tone: 'warn' | 'info' | 'error'; text: string } | null>(
      null,
    );

    const busyRef = useRef(false);
    const safetyModeRef = useRef<ExecutionSafetyMode>(safetyMode);
    safetyModeRef.current = safetyMode;
    const pendingConfirmRef = useRef<PendingLadderConfirm | null>(null);
    pendingConfirmRef.current = pendingConfirm;
    const confirmLockedRef = useRef<boolean>(false);
    confirmLockedRef.current = confirmLocked;
    const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const holdFiredRef = useRef<boolean>(false);
    const holdFiredResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const holdingCellRef = useRef<{ rowPrice: number; side: LadderSide } | null>(null);
    holdingCellRef.current = holdingCell
      ? { rowPrice: holdingCell.rowPrice, side: holdingCell.side }
      : null;
    const movingItemRef = useRef<MovingLadderItem | null>(null);
    movingItemRef.current = movingItem;
    const draggingItemRef = useRef<MovingLadderItem | null>(null);
    draggingItemRef.current = draggingItem;
    const dragOverPriceRef = useRef<number | null>(null);
    dragOverPriceRef.current = dragOverPrice;
    const ladderSectionRef = useRef<HTMLElement | null>(null);
    const ladderScrollRef = useRef<HTMLDivElement | null>(null);
    const ladderContainerHeightRef = useRef<number>(0);
    const ladderScrollTopRef = useRef<number>(0);
    const centerRowRef = useRef<HTMLDivElement | null>(null);
    const isHoveringLadderRef = useRef<boolean>(false);
    isHoveringLadderRef.current = isHoveringLadder;
    const userScrolledAwayRef = useRef<boolean>(false);
    userScrolledAwayRef.current = userScrolledAway;
    const isProgrammaticScrollRef = useRef<boolean>(false);
    const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const scrollRafRef = useRef<number | null>(null);
    const lastOptionIdRef = useRef<string | null>(null);
    const activeOptionIdRef = useRef<string | null>(null);
    activeOptionIdRef.current = quote?.optionId ?? null;
    const chartHighlightedRowRef = useRef<HTMLElement | null>(null);
    const manualAnchorRef = useRef<boolean>(false);
    const pendingScrollBehaviorRef = useRef<ScrollBehavior | null>(null);
    const hasCenteredActiveContractRef = useRef<boolean>(false);
    const pendingPrependScrollHeightRef = useRef<number | null>(null);
    const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const showNotice = useCallback((tone: 'warn' | 'info' | 'error', text: string) => {
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
      }
      setNotice({ tone, text });
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice(null);
      }, 3600);
    }, []);

    const clearCellHold = useCallback(() => {
      if (holdTimerRef.current !== null) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      if (holdFiredResetTimerRef.current !== null) {
        clearTimeout(holdFiredResetTimerRef.current);
        holdFiredResetTimerRef.current = null;
      }
      setHoldingCell(null);
    }, []);

    useEffect(() => {
      return () => {
        if (noticeTimerRef.current !== null) {
          clearTimeout(noticeTimerRef.current);
        }
        if (holdTimerRef.current !== null) {
          clearTimeout(holdTimerRef.current);
        }
        if (holdFiredResetTimerRef.current !== null) {
          clearTimeout(holdFiredResetTimerRef.current);
        }
        if (programmaticScrollTimerRef.current !== null) {
          clearTimeout(programmaticScrollTimerRef.current);
        }
        if (scrollRafRef.current !== null) {
          window.cancelAnimationFrame(scrollRafRef.current);
        }
        publishLadderHover(null);
      };
    }, []);

    // Clear published ladder hover when switching contracts
    useEffect(() => {
      publishLadderHover(null);
    }, [quote?.optionId]);

    // Subscribe to Contract Chart vertical crosshair -> highlight matching snapped price row at 60fps (0 React re-renders)
    const chartSyncOptionId = quote?.optionId ?? null;
    const chartSyncBelowTick = quote?.minTicks.belowTickSubCents ?? 100;
    const chartSyncAboveTick = quote?.minTicks.aboveTickSubCents ?? 100;
    const chartSyncCutoff = quote?.minTicks.cutoffPriceSubCents ?? 0;
    useEffect(() => {
      let lastSnappedPrice = -1;
      const clearHighlight = () => {
        lastSnappedPrice = -1;
        if (chartHighlightedRowRef.current) {
          chartHighlightedRowRef.current.removeAttribute('data-chart-hover');
          chartHighlightedRowRef.current = null;
        }
      };
      if (!chartSyncOptionId) {
        clearHighlight();
        return;
      }
      const myKey = makeOptionInstrumentKey(chartSyncOptionId);
      const tickSpec = {
        belowTickSubCents: chartSyncBelowTick,
        aboveTickSubCents: chartSyncAboveTick,
        cutoffPriceSubCents: chartSyncCutoff,
      };
      const unsub = subscribeChartHover((ev) => {
        if (!ev || ev.instrumentKey !== myKey || ev.priceSubCents <= 0) {
          clearHighlight();
          return;
        }
        const snapped = roundToTick(ev.priceSubCents, tickSpec, 'nearest');
        if (snapped === lastSnappedPrice) return;
        lastSnappedPrice = snapped;
        const scroller = ladderScrollRef.current;
        if (!scroller) {
          clearHighlight();
          return;
        }
        const rowEl = scroller.querySelector<HTMLElement>(`[data-ladder-price="${snapped}"]`);
        if (rowEl === chartHighlightedRowRef.current) return;
        clearHighlight();
        if (rowEl) {
          rowEl.setAttribute('data-chart-hover', 'true');
          chartHighlightedRowRef.current = rowEl;
        }
      });
      return () => {
        unsub();
        clearHighlight();
      };
    }, [chartSyncOptionId, chartSyncBelowTick, chartSyncAboveTick, chartSyncCutoff]);

    // Reset staged inline confirmation & any active cell hold whenever contract, account, mode, or position changes
    useEffect(() => {
      setPendingConfirm(null);
      setConfirmLocked(false);
      setConfirmRemainingSec(Math.ceil(LADDER_CONFIRM_TIMEOUT_MS / 1000));
      clearCellHold();
      holdFiredRef.current = false;
    }, [
      quote?.optionId,
      activeAccountNumber,
      safetyMode,
      isLiveMode,
      isFrozenQuotes,
      quantity,
      clickMode,
      ocoTpOffsetSubCents,
      ocoSlOffsetSubCents,
      trailUnit,
      trailDollarSubCents,
      trailPercentBps,
      position?.optionId,
      position?.positionType,
      position?.quantity,
      position?.availableQty,
      clearCellHold,
    ]);

    // Inline 2-step confirmation anti-bounce (180ms), 10s auto-reset, and Escape dismiss
    useEffect(() => {
      if (!pendingConfirm) {
        setConfirmLocked(false);
        setConfirmRemainingSec(Math.ceil(LADDER_CONFIRM_TIMEOUT_MS / 1000));
        return;
      }
      setConfirmLocked(true);
      setConfirmRemainingSec(Math.ceil(LADDER_CONFIRM_TIMEOUT_MS / 1000));

      const antiBounceTimer = setTimeout(() => {
        setConfirmLocked(false);
      }, LADDER_CONFIRM_ANTIBOUNCE_MS);

      const countdownInterval = setInterval(() => {
        const remMs = LADDER_CONFIRM_TIMEOUT_MS - (Date.now() - pendingConfirm.createdAtMs);
        if (remMs <= 0) {
          setPendingConfirm(null);
        } else {
          setConfirmRemainingSec(Math.ceil(remMs / 1000));
        }
      }, 1_000);

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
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

    // Cancel active cell hold on Escape, blur, or modifier release
    useEffect(() => {
      if (!holdingCell) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          clearCellHold();
        }
      };
      const onModKeyUp = (e: KeyboardEvent) => {
        if (e.key === 'Meta' || e.key === 'Control') {
          clearCellHold();
        }
      };
      const onWindowBlur = () => {
        clearCellHold();
      };
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onModKeyUp);
      window.addEventListener('blur', onWindowBlur);
      return () => {
        window.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('keyup', onModKeyUp);
        window.removeEventListener('blur', onWindowBlur);
      };
    }, [holdingCell, clearCellHold]);

    // Keep qty text synced when external quantity changes
    useEffect(() => {
      if (!isEditingQty) {
        setQtyInputText(String(quantity));
      }
    }, [quantity, isEditingQty]);

    const minTicks = quote?.minTicks ?? {
      belowTickSubCents: 100,
      aboveTickSubCents: 100,
      cutoffPriceSubCents: 0,
    };
    const minTickFloor = Math.max(100, minTicks.belowTickSubCents);

    const safeBidSubCents =
      quote && quote.bidSubCents > 0 ? roundToTick(quote.bidSubCents, quote.minTicks, 'down') : 0;
    const safeAskSubCents =
      quote && quote.askSubCents > 0 ? roundToTick(quote.askSubCents, quote.minTicks, 'up') : 0;

    const liveMidSubCents = quote
      ? computeMidSubCents(
          quote.bidSubCents,
          quote.askSubCents,
          quote.minTicks,
          undefined,
          quote.markSubCents,
        )
      : 0;

    const liveMarkSubCents = quote
      ? quote.markSubCents > 0
        ? quote.markSubCents
        : liveMidSubCents
      : 0;

    const roundedMarkSubCents =
      quote && liveMarkSubCents > 0
        ? roundToTick(liveMarkSubCents, quote.minTicks, 'nearest')
        : 0;

    const roundedLastSubCents =
      quote && quote.lastTradeSubCents > 0
        ? roundToTick(quote.lastTradeSubCents, quote.minTicks, 'nearest')
        : 0;

    const roundedAvgCostSubCents =
      quote && position && position.averageCostPerShareSubCents > 0
        ? roundToTick(position.averageCostPerShareSubCents, quote.minTicks, 'nearest')
        : 0;

    const dte = quote ? computeDte(quote.expirationDate, serverNowMinuteMs || Date.now()) : 1;
    const is0Dte = dte <= 0;

    const spreadBps = quote ? computeSpreadBps(quote.bidSubCents, quote.askSubCents) : 0;
    const isOvernightStaleRth = Boolean(quote?.overnightStaleRth);
    const isOvernightMarkOnly = Boolean(quote?.overnightMarkOnly && !isOvernightStaleRth);
    const hasOvernightNbboPause = isOvernightMarkOnly || isOvernightStaleRth;
    const isWideSpread =
      !isOvernightStaleRth &&
      (isOvernightMarkOnly || spreadBps >= (policy?.spreadWarningBps ?? 500));

    const heldLongQty = position && position.positionType === 'long' ? position.availableQty : 0;
    const heldShortQty = position && position.positionType === 'short' ? position.availableQty : 0;
    const totalLongQty = position && position.positionType === 'long' ? position.quantity : 0;
    const totalShortQty = position && position.positionType === 'short' ? position.quantity : 0;
    const allowShortOptions = policy?.allowShortOptions ?? true;
    const allowMarketOrders = policy?.allowMarketOrders ?? true;
    const ladderRouting = quote
      ? resolveOptionSessionRouting({
          nowMs: serverNowMinuteMs || Date.now(),
          symbol: quote.symbol,
          expirationDate: quote.expirationDate,
          settleOnOpen: quote.settleOnOpen ?? position?.settleOnOpen,
          overnightMarkOnly: quote.overnightMarkOnly,
          overnightStaleRth: quote.overnightStaleRth,
          markSubCents: quote.markSubCents,
        })
      : null;
    const isExtendedCurb = Boolean(ladderRouting?.isExtendedOrAllHours);
    const isMarketDisabledOutsideRth = Boolean(ladderRouting?.marketOrdersBlocked);
    const refAskSubCents = safeAskSubCents > 0 ? safeAskSubCents : roundedMarkSubCents;
    const refBidSubCents = safeBidSubCents > 0 ? safeBidSubCents : roundedMarkSubCents;

    // Scroll helper — centers the target anchor row inside the ladder scroll viewport
    const scrollToCenterRow = useCallback((behavior: ScrollBehavior = 'smooth') => {
      const container = ladderScrollRef.current;
      const row = centerRowRef.current;
      if (!container || !row) return;
      const targetTop = Math.max(
        0,
        row.offsetTop - container.clientHeight / 2 + row.clientHeight / 2,
      );
      isProgrammaticScrollRef.current = true;
      if (programmaticScrollTimerRef.current !== null) {
        clearTimeout(programmaticScrollTimerRef.current);
      }
      programmaticScrollTimerRef.current = setTimeout(
        () => {
          programmaticScrollTimerRef.current = null;
          isProgrammaticScrollRef.current = false;
        },
        behavior === 'smooth' ? 420 : 80,
      );
      ladderScrollTopRef.current = targetTop;
      container.scrollTo({ top: targetTop, behavior });
    }, []);

    // Re-anchor & auto-center when contract changes or first quote arrives
    useEffect(() => {
      const nextOptionId = quote?.optionId ?? null;
      if (nextOptionId !== lastOptionIdRef.current) {
        lastOptionIdRef.current = nextOptionId;
        hasCenteredActiveContractRef.current = false;
        manualAnchorRef.current = false;
        userScrolledAwayRef.current = false;
        setUserScrolledAway(false);
        pendingPrependScrollHeightRef.current = null;
        setExtraTicksAbove(0);
        setExtraTicksBelow(0);
        setMovingItem(null);
        setDraggingItem(null);
        setDragOverPrice(null);
        setConfirmEnableLive(false);
        if (roundedMarkSubCents > 0) {
          setAnchorSubCents(roundedMarkSubCents);
          pendingScrollBehaviorRef.current = 'auto';
        } else {
          setAnchorSubCents(0);
          pendingScrollBehaviorRef.current = null;
        }
        return;
      }
      if (anchorSubCents <= 0 && roundedMarkSubCents > 0 && !manualAnchorRef.current) {
        hasCenteredActiveContractRef.current = false;
        setAnchorSubCents(roundedMarkSubCents);
        pendingScrollBehaviorRef.current = 'auto';
      }
    }, [quote?.optionId, roundedMarkSubCents, anchorSubCents]);

    // Clear transient interaction state when kept mounted in background
    useEffect(() => {
      if (isActive) return;
      clearCellHold();
      setPendingConfirm(null);
      setMovingItem(null);
      setDraggingItem(null);
      setDragOverPrice(null);
      setConfirmEnableLive(false);
      setIsHoveringLadder(false);
      publishLadderHover(null);
    }, [isActive, clearCellHold]);

    // On-demand underlying Level 2 Order Book polling (ONLY when ladder is active & L2 drawer is expanded; skipped for cash indexes)
    const activeL2Symbol = quote?.symbol ?? null;
    useEffect(() => {
      if (!isActive || !l2Expanded || !activeL2Symbol || isCashIndexSymbol(activeL2Symbol)) {
        setL2Loading(false);
        if (activeL2Symbol && isCashIndexSymbol(activeL2Symbol)) setL2Book(null);
        return;
      }
      let active = true;
      let controller: AbortController | null = null;
      const sym = activeL2Symbol.trim().toUpperCase();
      setL2Book((prev) => (prev && prev.symbol.trim().toUpperCase() === sym ? prev : null));
      setL2Loading(true);

      const fetchBook = () => {
        if (!active || document.hidden) return;
        controller?.abort();
        const nextCtrl = new AbortController();
        controller = nextCtrl;
        cockpitApi
          .getEquityPriceBook(sym, nextCtrl.signal)
          .then((book) => {
            if (active && !nextCtrl.signal.aborted) {
              setL2Book(book);
              setL2Loading(false);
            }
          })
          .catch(() => {
            if (active && !nextCtrl.signal.aborted) {
              setL2Loading(false);
            }
          });
      };

      fetchBook();
      const timer = window.setInterval(fetchBook, 3_000);
      return () => {
        active = false;
        window.clearInterval(timer);
        controller?.abort();
      };
    }, [isActive, l2Expanded, activeL2Symbol]);

    // Execute queued scroll-to-center synchronously before paint so Chain <-> Ladder switches are instant
    useLayoutEffect(() => {
      if (!isActive || anchorSubCents <= 0) return;
      const queued =
        pendingScrollBehaviorRef.current ??
        (!hasCenteredActiveContractRef.current && !userScrolledAwayRef.current ? 'auto' : null);
      if (!queued) return;
      const container = ladderScrollRef.current;
      const row = centerRowRef.current;
      if (!container || !row || container.clientHeight <= 0) return;
      pendingScrollBehaviorRef.current = null;
      hasCenteredActiveContractRef.current = true;
      scrollToCenterRow(queued);
    }, [isActive, quote?.optionId, anchorSubCents, extraTicksAbove, extraTicksBelow, scrollToCenterRow]);

    // Preserve visible viewport position when prepending more ticks at the top of the ladder
    useLayoutEffect(() => {
      const prevHeight = pendingPrependScrollHeightRef.current;
      if (prevHeight === null) return;
      pendingPrependScrollHeightRef.current = null;
      const container = ladderScrollRef.current;
      if (!container) return;
      const delta = container.scrollHeight - prevHeight;
      if (delta > 0) {
        container.scrollTop += delta;
      }
    }, [extraTicksAbove]);

    // Escape key cancels Move Mode
    useEffect(() => {
      if (!movingItem) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          setMovingItem(null);
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [movingItem]);

    // Filter working single-leg orders for this contract
    const workingOrders = useMemo<BrokerOrder[]>(() => {
      if (!quote || !snapshot?.brokerOrders) return [];
      return snapshot.brokerOrders.filter((order) => {
        if (order.isMultiLeg || order.legs.length !== 1) return false;
        const leg = order.legs[0];
        if (!leg || leg.optionId !== quote.optionId) return false;
        if (activeAccountNumber && order.accountNumber !== activeAccountNumber) return false;
        if (!WORKING_ORDER_STATE_SET.has(order.state.toLowerCase())) return false;
        return order.remainingQuantity > 0;
      });
    }, [quote, snapshot?.brokerOrders, activeAccountNumber]);

    // Filter armed OPTION_MARK triggers for this contract
    const armedOptionTriggers = useMemo<ExtendedPriceTrigger[]>(() => {
      if (!quote || !snapshot?.priceTriggers) return [];
      return (snapshot.priceTriggers as ExtendedPriceTrigger[]).filter((t) => {
        if (t.optionId !== quote.optionId) return false;
        if (activeAccountNumber && t.accountNumber !== activeAccountNumber) return false;
        if (t.status !== 'ARMED' && t.status !== 'TRIGGERED') return false;
        return t.priceBasis === 'OPTION_MARK';
      });
    }, [quote, snapshot?.priceTriggers, activeAccountNumber]);

    const totalActiveCount = workingOrders.length + armedOptionTriggers.length;

    // Effective anchor always guaranteed to be present in priceRows
    const effectiveAnchorSubCents = useMemo<number>(() => {
      if (!quote) return 0;
      if (anchorSubCents > 0) return roundToTick(anchorSubCents, quote.minTicks, 'nearest');
      if (roundedMarkSubCents > 0) return roundedMarkSubCents;
      return minTickFloor;
    }, [quote, anchorSubCents, roundedMarkSubCents, minTickFloor]);

    // Generate tick-aligned descending prices around effectiveAnchorSubCents (201 base rows + expandable top/bottom)
    // Memoized on primitive tick geometry so live quote ticks never rebuild the ladder or P&L map.
    const hasQuote = Boolean(quote);
    const belowTickSubCents = minTicks.belowTickSubCents;
    const aboveTickSubCents = minTicks.aboveTickSubCents;
    const cutoffPriceSubCents = minTicks.cutoffPriceSubCents;
    const priceRows = useMemo<number[]>(() => {
      if (!hasQuote || effectiveAnchorSubCents <= 0) return [];
      return buildLadderPriceRows(
        effectiveAnchorSubCents,
        { belowTickSubCents, aboveTickSubCents, cutoffPriceSubCents },
        LADDER_HALF_TICKS,
        extraTicksAbove,
        extraTicksBelow,
      );
    }, [
      hasQuote,
      effectiveAnchorSubCents,
      belowTickSubCents,
      aboveTickSubCents,
      cutoffPriceSubCents,
      extraTicksAbove,
      extraTicksBelow,
    ]);

    const maxLadderPrice = priceRows[0] ?? 0;
    const minLadderPrice = priceRows[priceRows.length - 1] ?? 0;
    const canExpandAbove = extraTicksAbove < LADDER_MAX_EXTRA_TICKS && maxLadderPrice > 0;
    const nextExpandBelowCount = useMemo(
      () =>
        extraTicksBelow < LADDER_MAX_EXTRA_TICKS && minLadderPrice > minTickFloor
          ? countRemainingTicksBelow(
              minLadderPrice,
              { belowTickSubCents, aboveTickSubCents, cutoffPriceSubCents },
              Math.min(LADDER_EXPAND_STEP_TICKS, LADDER_MAX_EXTRA_TICKS - extraTicksBelow),
            )
          : 0,
      [
        extraTicksBelow,
        minLadderPrice,
        minTickFloor,
        belowTickSubCents,
        aboveTickSubCents,
        cutoffPriceSubCents,
      ],
    );
    const canExpandBelow = nextExpandBelowCount > 0;

    const handleExpandAbove = useCallback(() => {
      if (extraTicksAbove >= LADDER_MAX_EXTRA_TICKS) return;
      manualAnchorRef.current = true;
      pendingScrollBehaviorRef.current = null;
      const container = ladderScrollRef.current;
      if (container) {
        pendingPrependScrollHeightRef.current = container.scrollHeight;
      }
      setExtraTicksAbove((prev) => Math.min(LADDER_MAX_EXTRA_TICKS, prev + LADDER_EXPAND_STEP_TICKS));
    }, [extraTicksAbove]);

    const handleExpandBelow = useCallback(() => {
      if (extraTicksBelow >= LADDER_MAX_EXTRA_TICKS) return;
      manualAnchorRef.current = true;
      pendingScrollBehaviorRef.current = null;
      setExtraTicksBelow((prev) => Math.min(LADDER_MAX_EXTRA_TICKS, prev + LADDER_EXPAND_STEP_TICKS));
    }, [extraTicksBelow]);

    // Precompute open P&L per tick price so quote/hover ticks don't recompute across all rows
    const tickOpenPnlByPrice = useMemo<Map<number, number | null>>(() => {
      const map = new Map<number, number | null>();
      if (!position || position.quantity <= 0) return map;
      for (const rowPrice of priceRows) {
        map.set(rowPrice, computeTickOpenPnlDollars(rowPrice, position));
      }
      return map;
    }, [priceRows, position]);

    // Track visible row indices for viewport-accurate offscreen indicators (without ever yanking scroll)
    const syncVisibleRowRange = useCallback(() => {
      const container = ladderScrollRef.current;
      if (!container || priceRows.length === 0) return;
      const viewH = container.clientHeight || ladderContainerHeightRef.current || 0;
      if (viewH <= 0) return;
      const rowH = Math.max(18, centerRowRef.current?.clientHeight || 22);
      const topOffset = canExpandAbove ? 24 : 0;
      const scrollTop = container.scrollTop;
      const start = Math.max(
        0,
        Math.min(priceRows.length - 1, Math.floor(Math.max(0, scrollTop - topOffset) / rowH)),
      );
      const end = Math.max(
        start,
        Math.min(priceRows.length - 1, Math.floor(Math.max(0, scrollTop - topOffset + viewH - 4) / rowH)),
      );
      setVisibleRowRange((prev) =>
        prev.start === start && prev.end === end ? prev : { start, end },
      );
    }, [priceRows.length, canExpandAbove]);

    const handleUserScrollIntent = useCallback(() => {
      // User wheel/touch input always immediately cancels any in-flight programmatic scroll
      if (isProgrammaticScrollRef.current) {
        isProgrammaticScrollRef.current = false;
        if (programmaticScrollTimerRef.current !== null) {
          clearTimeout(programmaticScrollTimerRef.current);
          programmaticScrollTimerRef.current = null;
        }
      }
      pendingScrollBehaviorRef.current = null;
    }, []);

    const handleLadderScroll = useCallback(
      (e: React.UIEvent<HTMLDivElement>) => {
        const container = e.currentTarget;
        const nextTop = container.scrollTop;
        ladderScrollTopRef.current = nextTop;

        if (!isProgrammaticScrollRef.current) {
          const row = centerRowRef.current;
          if (row && container.clientHeight > 0) {
            const centerTop = Math.max(
              0,
              row.offsetTop - container.clientHeight / 2 + row.clientHeight / 2,
            );
            const delta = Math.abs(nextTop - centerTop);
            if (delta > 28) {
              if (!userScrolledAwayRef.current) {
                userScrolledAwayRef.current = true;
                setUserScrolledAway(true);
              }
            } else if (delta <= 14 && !manualAnchorRef.current) {
              if (userScrolledAwayRef.current) {
                userScrolledAwayRef.current = false;
                setUserScrolledAway(false);
              }
            }
          }
        }

        if (scrollRafRef.current === null) {
          scrollRafRef.current = window.requestAnimationFrame(() => {
            scrollRafRef.current = null;
            syncVisibleRowRange();
          });
        }
      },
      [syncVisibleRowRange],
    );

    // Track viewport resize & center ONLY on initial mount when user has not scrolled away.
    // Deliberately excludes clickMode so toggling LMT/STP/TRAIL/OCO never jumps the ladder.
    const hasLadderViewport = Boolean(quote) && effectiveAnchorSubCents > 0;
    useEffect(() => {
      const container = ladderScrollRef.current;
      if (!hasLadderViewport || !container) return;

      let rafId: number | null = null;
      const syncOrInitialCenter = () => {
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          if (
            !isHoveringLadderRef.current &&
            !manualAnchorRef.current &&
            !userScrolledAwayRef.current
          ) {
            scrollToCenterRow('auto');
          }
          syncVisibleRowRange();
        });
      };

      syncOrInitialCenter();

      if (typeof ResizeObserver === 'undefined') {
        return () => {
          if (rafId !== null) window.cancelAnimationFrame(rafId);
        };
      }

      const observer = new ResizeObserver((entries) => {
        const h = entries[0]?.contentRect?.height ?? container.clientHeight;
        if (h > 0) ladderContainerHeightRef.current = h;
        syncOrInitialCenter();
      });
      if (container.clientHeight > 0) {
        ladderContainerHeightRef.current = container.clientHeight;
      }
      observer.observe(container);

      return () => {
        observer.disconnect();
        if (rafId !== null) window.cancelAnimationFrame(rafId);
      };
    }, [hasLadderViewport, scrollToCenterRow, syncVisibleRowRange]);

    // Never auto-center when the user is scrolling, has scrolled away, or is hovering.
    // Only re-anchor if untouched and the live mark completely leaves the 201-row price array.
    useEffect(() => {
      if (
        !hasQuote ||
        roundedMarkSubCents <= 0 ||
        anchorSubCents <= 0 ||
        isHoveringLadder ||
        manualAnchorRef.current ||
        userScrolledAway ||
        priceRows.length === 0
      ) {
        return;
      }
      const markRowIdx = priceRows.indexOf(roundedMarkSubCents);
      if (markRowIdx === -1) {
        setAnchorSubCents(roundedMarkSubCents);
        pendingScrollBehaviorRef.current = 'smooth';
      }
    }, [hasQuote, roundedMarkSubCents, anchorSubCents, isHoveringLadder, userScrolledAway, priceRows]);

    // Index working orders & armed option triggers by snapped tick row + viewport-aware offscreen summary
    const {
      buyOrdersByPrice,
      sellOrdersByPrice,
      buyTriggersByPrice,
      sellTriggersByPrice,
      activeSnappedPrices,
    } = useMemo(() => {
      const buyOrders = new Map<number, BrokerOrder[]>();
      const sellOrders = new Map<number, BrokerOrder[]>();
      const buyTriggers = new Map<number, ExtendedPriceTrigger[]>();
      const sellTriggers = new Map<number, ExtendedPriceTrigger[]>();
      const snappedAll: number[] = [];

      if (!quote) {
        return {
          buyOrdersByPrice: buyOrders,
          sellOrdersByPrice: sellOrders,
          buyTriggersByPrice: buyTriggers,
          sellTriggersByPrice: sellTriggers,
          activeSnappedPrices: snappedAll,
        };
      }

      for (const order of workingOrders) {
        const leg = order.legs[0];
        if (!leg) continue;
        const snapped = roundToTick(order.limitPriceSubCents, quote.minTicks, 'nearest');
        snappedAll.push(snapped);
        if (
          (maxLadderPrice > 0 && snapped > maxLadderPrice) ||
          (minLadderPrice > 0 && snapped < minLadderPrice)
        ) {
          continue;
        }
        const map = leg.side === 'buy' ? buyOrders : sellOrders;
        const bucket = map.get(snapped);
        if (bucket) {
          bucket.push(order);
        } else {
          map.set(snapped, [order]);
        }
      }

      for (const trigger of armedOptionTriggers) {
        const snapped = roundToTick(trigger.targetUnderlyingSubCents, quote.minTicks, 'nearest');
        snappedAll.push(snapped);
        if (
          (maxLadderPrice > 0 && snapped > maxLadderPrice) ||
          (minLadderPrice > 0 && snapped < minLadderPrice)
        ) {
          continue;
        }
        const side = getTriggerColumnSide(trigger);
        const map = side === 'buy' ? buyTriggers : sellTriggers;
        const bucket = map.get(snapped);
        if (bucket) {
          bucket.push(trigger);
        } else {
          map.set(snapped, [trigger]);
        }
      }

      return {
        buyOrdersByPrice: buyOrders,
        sellOrdersByPrice: sellOrders,
        buyTriggersByPrice: buyTriggers,
        sellTriggersByPrice: sellTriggers,
        activeSnappedPrices: snappedAll,
      };
    }, [quote, workingOrders, armedOptionTriggers, maxLadderPrice, minLadderPrice]);

    const {
      aboveCount: offscreenAboveCount,
      belowCount: offscreenBelowCount,
      nearestAbovePrice: nearestOffscreenAbovePrice,
      nearestBelowPrice: nearestOffscreenBelowPrice,
    } = useMemo(
      () =>
        computeViewportOffscreenActive(
          activeSnappedPrices,
          priceRows,
          visibleRowRange.start,
          visibleRowRange.end,
        ),
      [activeSnappedPrices, priceRows, visibleRowRange.start, visibleRowRange.end],
    );

    const markOffscreenDir = useMemo(
      () =>
        getPriceOffscreenDirection(
          roundedMarkSubCents,
          priceRows,
          visibleRowRange.start,
          visibleRowRange.end,
        ),
      [roundedMarkSubCents, priceRows, visibleRowRange.start, visibleRowRange.end],
    );

    const handleJumpToPrice = useCallback(
      (targetPriceSubCents: number) => {
        if (!quote || targetPriceSubCents <= 0) return;
        manualAnchorRef.current = true;
        userScrolledAwayRef.current = true;
        setUserScrolledAway(true);
        pendingPrependScrollHeightRef.current = null;
        const snapped = roundToTick(targetPriceSubCents, quote.minTicks, 'nearest');
        const rangeChanged = extraTicksAbove !== 0 || extraTicksBelow !== 0;
        if (rangeChanged) {
          setExtraTicksAbove(0);
          setExtraTicksBelow(0);
        }
        if (snapped === effectiveAnchorSubCents && !rangeChanged) {
          scrollToCenterRow('smooth');
        } else {
          setAnchorSubCents(snapped);
          pendingScrollBehaviorRef.current = 'smooth';
        }
      },
      [quote, effectiveAnchorSubCents, extraTicksAbove, extraTicksBelow, scrollToCenterRow],
    );

    const handleCenterLadder = useCallback(() => {
      if (!quote) return;
      manualAnchorRef.current = false;
      userScrolledAwayRef.current = false;
      setUserScrolledAway(false);
      pendingPrependScrollHeightRef.current = null;
      const target =
        roundedMarkSubCents > 0
          ? roundedMarkSubCents
          : safeBidSubCents > 0
            ? safeBidSubCents
            : safeAskSubCents > 0
              ? safeAskSubCents
              : minTickFloor;
      const rangeChanged = extraTicksAbove !== 0 || extraTicksBelow !== 0;
      if (rangeChanged) {
        setExtraTicksAbove(0);
        setExtraTicksBelow(0);
      }
      if (target === anchorSubCents && !rangeChanged) {
        scrollToCenterRow('smooth');
      } else {
        setAnchorSubCents(target);
        pendingScrollBehaviorRef.current = 'smooth';
      }
    }, [
      quote,
      roundedMarkSubCents,
      safeBidSubCents,
      safeAskSubCents,
      minTickFloor,
      anchorSubCents,
      extraTicksAbove,
      extraTicksBelow,
      scrollToCenterRow,
    ]);

    // Spacebar quick-recenter when hovering or focused inside the ladder (never steals from inputs/buttons or open modals)
    useEffect(() => {
      if (!isActive) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.defaultPrevented) return;
        if (e.code !== 'Space' || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
        if (
          document.querySelector(
            '[aria-modal="true"], [role="dialog"], [data-cockpit-select-menu="true"]',
          ) !== null
        ) {
          return;
        }
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.tagName === 'BUTTON' ||
            target.isContentEditable ||
            Boolean(target.closest('button, [role="button"], [role="listbox"]')))
        ) {
          return;
        }
        const insideLadder =
          isHoveringLadderRef.current ||
          Boolean(ladderSectionRef.current?.contains(document.activeElement));
        if (!insideLadder) return;
        e.preventDefault();
        handleCenterLadder();
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [isActive, handleCenterLadder]);

    // Build a SingleLegOrderIntent with consistent cockpit defaults
    const buildOrderIntent = useCallback(
      (params: {
        action: OptionAction;
        orderType: 'limit' | 'market' | 'smart_chase';
        limitPriceSubCents: number;
        qty?: number;
        accountNumber?: string;
        ackCollarOverride?: boolean;
      }): SingleLegOrderIntent | null => {
        const acct = params.accountNumber ?? activeAccountNumber;
        if (!quote || !acct) return null;
        const effectiveQty = Math.max(1, Math.trunc(params.qty ?? quantity));
        return {
          accountNumber: acct,
          optionId: quote.optionId,
          symbol: quote.symbol,
          strikeSubCents: quote.strikeSubCents,
          expirationDate: quote.expirationDate,
          optionType: quote.optionType,
          action: params.action,
          orderType: params.orderType,
          quantity: effectiveQty,
          limitPriceSubCents: Math.max(minTickFloor, params.limitPriceSubCents),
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
      },
      [
        quote,
        activeAccountNumber,
        quantity,
        minTickFloor,
        isExtendedCurb,
        isMarketDisabledOutsideRth,
        smartFastPace,
        smartFallbackToMarket,
        allowMarketOrders,
      ],
    );

    const resolveLimitAction = useCallback(
      (side: LadderSide): { action: OptionAction; blockedReason?: string } => {
        if (side === 'buy') {
          if (position?.positionType === 'short') {
            if (quantity <= heldShortQty) {
              return { action: 'BTC' };
            }
            return {
              action: 'BTC',
              blockedReason:
                heldShortQty > 0
                  ? `Only ${privacyMode ? PRIVACY_MASK_QTY : heldShortQty} short available to cover`
                  : 'All short contracts are locked by working orders',
            };
          }
          return { action: 'BTO' };
        }
        // sell side
        if (position?.positionType === 'long') {
          if (quantity <= heldLongQty) {
            return { action: 'STC' };
          }
          return {
            action: 'STC',
            blockedReason:
              heldLongQty > 0
                ? `Only ${privacyMode ? PRIVACY_MASK_QTY : heldLongQty} long available to sell`
                : 'All long contracts are locked by working orders',
          };
        }
        if (!allowShortOptions) {
          return {
            action: 'STO',
            blockedReason: 'Short options (STO) disabled in Risk Settings',
          };
        }
        return { action: 'STO' };
      },
      [position?.positionType, quantity, heldShortQty, heldLongQty, allowShortOptions, privacyMode],
    );

    // Resolve what clicking (priceSubCents, side) in the ladder means under the active clickMode
    const resolveLadderClick = useCallback(
      (priceSubCents: number, side: LadderSide): ResolvedLadderClick => {
        const refAsk = refAskSubCents;
        const refBid = refBidSubCents;
        const priceStr = `$${formatSubCentsPlain(priceSubCents)}`;
        const snapQty = quantity;
        const snapAcct = activeAccountNumber ?? '';
        const snapOptionId = quote?.optionId ?? '';

        // 1. Trailing Stop Mode (TRAIL)
        if (clickMode === 'TRAIL') {
          const markRef = liveMarkSubCents > 0 ? liveMarkSubCents : roundedMarkSubCents;
          if (!position || position.quantity <= 0) {
            return {
              kind: 'TRAIL',
              side,
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'EXIT',
              shortTag: 'TRL',
              summary: `TRL ${snapQty}× @ ${priceStr}`,
              tone: 'amber',
              blockedReason: 'Trailing stop requires an open position',
            };
          }

          if (position.positionType === 'long') {
            if (snapQty > totalLongQty) {
              return {
                kind: 'TRAIL',
                side: 'sell',
                priceSubCents,
                quantity: snapQty,
                accountNumber: snapAcct,
                optionId: snapOptionId,
                triggerRole: 'EXIT',
                condition: 'LTE',
                shortTag: 'TRL',
                summary: `TRL Sell ${snapQty}× @ ${priceStr}`,
                tone: 'amber',
                blockedReason: `Trail qty (${snapQty}) exceeds held long position (${privacyMode ? PRIVACY_MASK_QTY : totalLongQty})`,
              };
            }
            if (side !== 'sell') {
              return {
                kind: 'TRAIL',
                side,
                priceSubCents,
                quantity: snapQty,
                accountNumber: snapAcct,
                optionId: snapOptionId,
                triggerRole: 'EXIT',
                shortTag: 'TRL',
                summary: `TRL ${snapQty}× @ ${priceStr}`,
                tone: 'amber',
                blockedReason: 'Click a Sell price below Mark to arm LONG trailing stop',
              };
            }
            if (markRef <= 0 || priceSubCents >= markRef) {
              return {
                kind: 'TRAIL',
                side: 'sell',
                priceSubCents,
                quantity: snapQty,
                accountNumber: snapAcct,
                optionId: snapOptionId,
                triggerRole: 'EXIT',
                condition: 'LTE',
                shortTag: 'TRL',
                summary: `TRL Sell ${snapQty}× @ ${priceStr}`,
                tone: 'amber',
                blockedReason: 'Click a price below live Mark to arm LONG trailing stop',
              };
            }
            const trailOffsetSubCents = Math.max(100, Math.abs(markRef - priceSubCents));
            return {
              kind: 'TRAIL',
              side: 'sell',
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'EXIT',
              condition: 'LTE',
              trailOffsetSubCents,
              shortTag: 'TRL',
              summary: `TRL Sell ${snapQty}× @ ${priceStr} (-$${formatSubCentsPlain(trailOffsetSubCents)} trail)`,
              tone: 'amber',
            };
          }

          // SHORT position: trailing stop sits above Mark on the Buy side
          if (snapQty > totalShortQty) {
            return {
              kind: 'TRAIL',
              side: 'buy',
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'EXIT',
              condition: 'GTE',
              shortTag: 'TRL',
              summary: `TRL Cover ${snapQty}× @ ${priceStr}`,
              tone: 'amber',
              blockedReason: `Trail qty (${snapQty}) exceeds held short position (${privacyMode ? PRIVACY_MASK_QTY : totalShortQty})`,
            };
          }
          if (side !== 'buy') {
            return {
              kind: 'TRAIL',
              side,
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'EXIT',
              shortTag: 'TRL',
              summary: `TRL ${snapQty}× @ ${priceStr}`,
              tone: 'amber',
              blockedReason: 'Click a Buy price above Mark to arm SHORT trailing stop',
            };
          }
          if (markRef <= 0 || priceSubCents <= markRef) {
            return {
              kind: 'TRAIL',
              side: 'buy',
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'EXIT',
              condition: 'GTE',
              shortTag: 'TRL',
              summary: `TRL Cover ${snapQty}× @ ${priceStr}`,
              tone: 'amber',
              blockedReason: 'Click a price above live Mark to arm SHORT trailing stop',
            };
          }
          const trailOffsetSubCents = Math.max(100, Math.abs(markRef - priceSubCents));
          return {
            kind: 'TRAIL',
            side: 'buy',
            priceSubCents,
            quantity: snapQty,
            accountNumber: snapAcct,
            optionId: snapOptionId,
            triggerRole: 'EXIT',
            condition: 'GTE',
            trailOffsetSubCents,
            shortTag: 'TRL',
            summary: `TRL Cover ${snapQty}× @ ${priceStr} (+$${formatSubCentsPlain(trailOffsetSubCents)} trail)`,
            tone: 'amber',
          };
        }

        // 2. OCO Bracket Mode (open positions only — server triggers require a filled position)
        if (clickMode === 'OCO') {
          const isExitLong = position?.positionType === 'long' && side === 'sell';
          const isExitShort = position?.positionType === 'short' && side === 'buy';

          if (!isExitLong && !isExitShort) {
            return {
              kind: 'OCO_EXIT',
              side,
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'EXIT',
              shortTag: 'OCO',
              summary: `OCO ${snapQty}× @ ${priceStr}`,
              tone: 'amber',
              blockedReason: position && position.quantity > 0
                ? `Click the ${position.positionType === 'long' ? 'Sell' : 'Buy'} side to arm OCO exit bracket`
                : 'OCO brackets require an open position — enter first, then arm TP + SL',
            };
          }

          if (isExitLong && snapQty > totalLongQty) {
            return {
              kind: 'OCO_EXIT',
              side,
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'EXIT',
              shortTag: 'OCO',
              summary: `OCO ${snapQty}× @ ${priceStr}`,
              tone: 'amber',
              blockedReason: `OCO qty (${snapQty}) exceeds held long position (${privacyMode ? PRIVACY_MASK_QTY : totalLongQty})`,
            };
          }
          if (isExitShort && snapQty > totalShortQty) {
            return {
              kind: 'OCO_EXIT',
              side,
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'EXIT',
              shortTag: 'OCO',
              summary: `OCO ${snapQty}× @ ${priceStr}`,
              tone: 'amber',
              blockedReason: `OCO qty (${snapQty}) exceeds held short position (${privacyMode ? PRIVACY_MASK_QTY : totalShortQty})`,
            };
          }

          const markRef = roundedMarkSubCents > 0 ? roundedMarkSubCents : priceSubCents;
          let tpSubCents: number;
          let slSubCents: number;
          const tpCondition: TriggerCondition = isExitLong ? 'GTE' : 'LTE';
          const slCondition: TriggerCondition = isExitLong ? 'LTE' : 'GTE';

          if (isExitLong) {
            if (priceSubCents > markRef) {
              tpSubCents = priceSubCents;
              slSubCents = roundToTick(
                Math.max(minTickFloor, markRef - ocoSlOffsetSubCents),
                minTicks,
                'down',
              );
            } else if (priceSubCents < markRef) {
              slSubCents = priceSubCents;
              tpSubCents = roundToTick(markRef + ocoTpOffsetSubCents, minTicks, 'up');
            } else {
              tpSubCents = roundToTick(priceSubCents + ocoTpOffsetSubCents, minTicks, 'up');
              slSubCents = roundToTick(
                Math.max(minTickFloor, priceSubCents - ocoSlOffsetSubCents),
                minTicks,
                'down',
              );
            }
          } else {
            // Closing a short position
            if (priceSubCents < markRef) {
              tpSubCents = priceSubCents;
              slSubCents = roundToTick(markRef + ocoSlOffsetSubCents, minTicks, 'up');
            } else if (priceSubCents > markRef) {
              slSubCents = priceSubCents;
              tpSubCents = roundToTick(
                Math.max(minTickFloor, markRef - ocoTpOffsetSubCents),
                minTicks,
                'down',
              );
            } else {
              tpSubCents = roundToTick(
                Math.max(minTickFloor, priceSubCents - ocoTpOffsetSubCents),
                minTicks,
                'down',
              );
              slSubCents = roundToTick(priceSubCents + ocoSlOffsetSubCents, minTicks, 'up');
            }
          }

          const ocoInvalid =
            isExitLong ? tpSubCents <= slSubCents : tpSubCents >= slSubCents;

          return {
            kind: 'OCO_EXIT',
            side,
            priceSubCents,
            quantity: snapQty,
            accountNumber: snapAcct,
            optionId: snapOptionId,
            triggerRole: 'EXIT',
            tpSubCents,
            tpCondition,
            slSubCents,
            slCondition,
            shortTag: 'OCO',
            summary: `OCO ${snapQty}× · TP $${formatSubCentsPlain(tpSubCents)} / SL $${formatSubCentsPlain(slSubCents)}`,
            tone: 'amber',
            blockedReason: ocoInvalid
              ? 'OCO TP and SL prices must be distinct on opposite sides'
              : undefined,
          };
        }

        // 3. Explicit STP mode, or AUTO stop zones
        const isAutoBuyStop = clickMode === 'AUTO' && side === 'buy' && refAsk > 0 && priceSubCents > refAsk;
        const isAutoSellStop = clickMode === 'AUTO' && side === 'sell' && refBid > 0 && priceSubCents < refBid;

        if (clickMode === 'STP' || isAutoBuyStop || isAutoSellStop) {
          if (side === 'buy') {
            if (position?.positionType === 'short' && totalShortQty > 0) {
              return {
                kind: 'STOP',
                side: 'buy',
                priceSubCents,
                quantity: snapQty,
                accountNumber: snapAcct,
                optionId: snapOptionId,
                triggerRole: 'EXIT',
                condition: 'GTE',
                shortTag: 'STP',
                summary: `Cover STP ${snapQty}× @ ≥ ${priceStr}`,
                tone: 'amber',
                blockedReason:
                  snapQty > totalShortQty
                    ? `Cover stop qty (${snapQty}) exceeds held short (${privacyMode ? PRIVACY_MASK_QTY : totalShortQty})`
                    : undefined,
              };
            }
            return {
              kind: 'STOP',
              side: 'buy',
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'ENTRY_BUY',
              condition: 'GTE',
              shortTag: 'STP',
              summary: `Buy STP ${snapQty}× @ ≥ ${priceStr}`,
              tone: 'amber',
            };
          }
          if (position?.positionType === 'long' && totalLongQty > 0) {
            return {
              kind: 'STOP',
              side: 'sell',
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'EXIT',
              condition: 'LTE',
              shortTag: 'STP',
              summary: `Stop-Loss ${snapQty}× @ ≤ ${priceStr}`,
              tone: 'amber',
              blockedReason:
                snapQty > totalLongQty
                  ? `Stop-loss qty (${snapQty}) exceeds held long (${privacyMode ? PRIVACY_MASK_QTY : totalLongQty})`
                  : undefined,
            };
          }
          if (!allowShortOptions) {
            return {
              kind: 'STOP',
              side: 'sell',
              priceSubCents,
              quantity: snapQty,
              accountNumber: snapAcct,
              optionId: snapOptionId,
              triggerRole: 'ENTRY_SELL',
              condition: 'LTE',
              shortTag: 'STP',
              summary: `Sell STP ${snapQty}× @ ≤ ${priceStr}`,
              tone: 'amber',
              blockedReason: 'Short options (STO) disabled in Risk Settings',
            };
          }
          return {
            kind: 'STOP',
            side: 'sell',
            priceSubCents,
            quantity: snapQty,
            accountNumber: snapAcct,
            optionId: snapOptionId,
            triggerRole: 'ENTRY_SELL',
            condition: 'LTE',
            shortTag: 'STP',
            summary: `Short STP ${snapQty}× @ ≤ ${priceStr}`,
            tone: 'amber',
          };
        }

        // 4. Limit order (LMT mode or AUTO limit zone)
        const { action, blockedReason } = resolveLimitAction(side);
        return {
          kind: 'LIMIT',
          side,
          action,
          priceSubCents,
          quantity: snapQty,
          accountNumber: snapAcct,
          optionId: snapOptionId,
          shortTag: 'LMT',
          summary: `${action} LMT ${snapQty}× @ ${priceStr}`,
          tone: side === 'buy' ? 'emerald' : 'crimson',
          blockedReason,
        };
      },
      [
        quote,
        activeAccountNumber,
        refAskSubCents,
        refBidSubCents,
        liveMarkSubCents,
        roundedMarkSubCents,
        clickMode,
        position,
        minTickFloor,
        minTicks,
        ocoSlOffsetSubCents,
        ocoTpOffsetSubCents,
        quantity,
        resolveLimitAction,
        totalShortQty,
        totalLongQty,
        allowShortOptions,
        privacyMode,
      ],
    );

    const checkExecutionGate = useCallback(
      (resolved: ResolvedLadderClick): string | null => {
        if (!quote) return 'Select an option contract first';
        if (!isAccountTradable) return 'Active account is read-only — switch to Agentic account';
        if (!isLiveMode) return 'READ-ONLY mode active — enable LIVE trading to execute';
        if (isFrozenQuotes) return 'Quotes are FROZEN — execution paused';
        if (isOvernightStaleRth) {
          return 'Stale RTH quote — execution blocked awaiting live 24/5 mark';
        }
        if (resolved.blockedReason) return resolved.blockedReason;
        if (resolved.kind === 'MARKET') {
          if (!allowMarketOrders) return 'Market orders disabled in Risk Settings';
          if (isMarketDisabledOutsideRth) {
            return 'Market orders disabled outside RTH — use SMART or LMT';
          }
          if (resolved.side === 'buy' && quote.askSubCents <= 0) {
            return 'Cannot Buy MKT with $0.00 ask';
          }
          if (resolved.side === 'sell' && quote.bidSubCents <= 0) {
            return 'Cannot Sell MKT with $0.00 bid';
          }
        }
        return null;
      },
      [
        quote,
        isAccountTradable,
        isLiveMode,
        isFrozenQuotes,
        isOvernightStaleRth,
        allowMarketOrders,
        isMarketDisabledOutsideRth,
      ],
    );

    // Execute a resolved ladder action immediately (using snapshotted qty/account/optionId)
    const executeResolvedAction = useCallback(
      async (resolved: ResolvedLadderClick) => {
        if (!quote || !activeAccountNumber || busyRef.current) return;
        if (
          resolved.optionId !== quote.optionId ||
          resolved.accountNumber !== activeAccountNumber
        ) {
          showNotice('warn', 'Contract or account changed — action cancelled');
          return;
        }
        const gateErr = checkExecutionGate(resolved);
        if (gateErr) {
          showNotice('warn', gateErr);
          return;
        }
        const execQty = resolved.quantity;
        const execAcct = resolved.accountNumber;
        busyRef.current = true;
        setBusy(true);
        try {
          if (resolved.kind === 'LIMIT' || resolved.kind === 'MARKET') {
            if (!resolved.action) return;
            const isPassiveLimit =
              resolved.kind === 'LIMIT' &&
              isPassiveLadderPrice(
                resolved.side,
                resolved.priceSubCents,
                refBidSubCents,
                refAskSubCents,
              );
            const intent = buildOrderIntent({
              action: resolved.action,
              orderType: resolved.kind === 'MARKET' ? 'market' : 'limit',
              limitPriceSubCents: resolved.priceSubCents,
              qty: execQty,
              accountNumber: execAcct,
              ackCollarOverride: isPassiveLimit,
            });
            if (!intent) return;
            await onSubmitOrder(generateUuidV4(), intent);
            return;
          }

          if (resolved.kind === 'TRAIL') {
            const exitPct =
              position && position.quantity > 0
                ? Math.max(1, Math.min(100, Math.round((execQty / position.quantity) * 100)))
                : 100;
            const req: ExtendedCreatePriceTriggerRequest = {
              accountNumber: execAcct,
              optionId: resolved.optionId,
              priceBasis: 'OPTION_MARK',
              triggerRole: 'EXIT',
              quantity: execQty,
              exitPercent: exitPct,
              exitStyle: 'SMART',
              confirmTicks: 1,
              condition: resolved.condition ?? (resolved.side === 'buy' ? 'GTE' : 'LTE'),
              targetUnderlyingSubCents: resolved.priceSubCents,
              ...(resolved.trailOffsetSubCents != null
                ? { trailOffsetSubCents: resolved.trailOffsetSubCents }
                : {}),
              ...(resolved.trailPercentBps != null
                ? { trailPercentBps: resolved.trailPercentBps }
                : {}),
              allowImmediateTrigger: false,
            };
            await onCreatePriceTrigger(req as CreatePriceTriggerRequest);
            return;
          }

          if (resolved.kind === 'STOP') {
            const exitPct =
              resolved.triggerRole === 'EXIT' && position && position.quantity > 0
                ? Math.max(1, Math.min(100, Math.round((execQty / position.quantity) * 100)))
                : 100;
            const req: ExtendedCreatePriceTriggerRequest = {
              accountNumber: execAcct,
              optionId: resolved.optionId,
              priceBasis: 'OPTION_MARK',
              triggerRole: resolved.triggerRole ?? 'EXIT',
              quantity: execQty,
              exitPercent: exitPct,
              exitStyle: 'SMART',
              confirmTicks: 1,
              condition: resolved.condition ?? (resolved.side === 'buy' ? 'GTE' : 'LTE'),
              targetUnderlyingSubCents: resolved.priceSubCents,
              allowImmediateTrigger: false,
            };
            await onCreatePriceTrigger(req as CreatePriceTriggerRequest);
            return;
          }

          if (resolved.kind === 'OCO_EXIT') {
            const exitPct =
              position && position.quantity > 0
                ? Math.max(1, Math.min(100, Math.round((execQty / position.quantity) * 100)))
                : 100;
            const req: ExtendedCreatePriceTriggerRequest = {
              accountNumber: execAcct,
              optionId: resolved.optionId,
              priceBasis: 'OPTION_MARK',
              triggerRole: 'EXIT',
              quantity: execQty,
              exitPercent: exitPct,
              exitStyle: 'SMART',
              confirmTicks: 1,
              takeProfitUnderlyingSubCents: resolved.tpSubCents ?? null,
              takeProfitCondition: resolved.tpCondition,
              stopLossUnderlyingSubCents: resolved.slSubCents ?? null,
              stopLossCondition: resolved.slCondition,
              allowImmediateTrigger: false,
            };
            await onCreatePriceTrigger(req as CreatePriceTriggerRequest);
            return;
          }
        } catch (err) {
          showNotice('error', err instanceof Error ? err.message : 'Ladder action failed');
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [
        quote,
        activeAccountNumber,
        checkExecutionGate,
        showNotice,
        refBidSubCents,
        refAskSubCents,
        buildOrderIntent,
        onSubmitOrder,
        onWalkOrder,
        position,
        onCreatePriceTrigger,
      ],
    );

    // Direct execution after a HoldConfirmButton has already satisfied safetyMode
    const executeDirectAction = useCallback(
      async (resolved: ResolvedLadderClick) => {
        const gateErr = checkExecutionGate(resolved);
        if (gateErr) {
          showNotice('warn', gateErr);
          return;
        }
        setMovingItem(null);
        setPendingConfirm(null);
        await executeResolvedAction(resolved);
      },
      [checkExecutionGate, showNotice, executeResolvedAction],
    );

    const dispatchWithSafety = useCallback(
      (resolved: ResolvedLadderClick) => {
        const gateErr = checkExecutionGate(resolved);
        if (gateErr) {
          showNotice('warn', gateErr);
          return;
        }
        setMovingItem(null);
        const highRisk = isHighRiskLadderAction(resolved);
        const effectiveMode: ExecutionSafetyMode =
          safetyMode === 'ARMED_ONE_CLICK' && highRisk ? 'ARMED_HOLD' : safetyMode;

        if (effectiveMode === 'ARMED_ONE_CLICK') {
          setPendingConfirm(null);
          void executeResolvedAction(resolved);
          return;
        }

        // SAFE (or keyboard/fallback invocation when hold is required): stage 2-step inline confirm
        const cur = pendingConfirmRef.current;
        if (cur && isSamePendingLadderConfirmation(cur.resolved, resolved)) {
          if (
            !confirmLockedRef.current &&
            Date.now() - cur.createdAtMs >= LADDER_CONFIRM_ANTIBOUNCE_MS
          ) {
            setPendingConfirm(null);
            void executeResolvedAction(resolved);
          }
          return;
        }

        setPendingConfirm({ resolved, createdAtMs: Date.now() });
      },
      [checkExecutionGate, showNotice, safetyMode, executeResolvedAction],
    );

    const handleConfirmPending = useCallback(() => {
      const cur = pendingConfirmRef.current;
      if (!cur) return;
      if (
        confirmLockedRef.current ||
        Date.now() - cur.createdAtMs < LADDER_CONFIRM_ANTIBOUNCE_MS
      ) {
        return;
      }
      setPendingConfirm(null);
      if (cur.resolved.kind === 'TRAIL' && cur.resolved.trailOffsetSubCents != null) {
        setTrailUnit('dollar');
        setTrailDollarSubCents(cur.resolved.trailOffsetSubCents);
      }
      void executeResolvedAction(cur.resolved);
    }, [executeResolvedAction]);

    // Move an existing working order or armed option trigger to a new tick price
    const executeMoveToPrice = useCallback(
      async (item: MovingLadderItem, targetPriceSubCents: number) => {
        if (!quote || !activeAccountNumber || busyRef.current) return;
        if (!isAccountTradable) {
          showNotice(
            'warn',
            'Active account is read-only — switch to Agentic account to modify orders',
          );
          return;
        }
        if (!isLiveMode || isFrozenQuotes) {
          showNotice('warn', !isLiveMode ? 'Enable LIVE mode to modify orders' : 'Quotes FROZEN');
          return;
        }
        const snappedTarget = roundToTick(targetPriceSubCents, quote.minTicks, 'nearest');
        if (snappedTarget === item.fromPriceSubCents) {
          setMovingItem(null);
          return;
        }
        busyRef.current = true;
        setBusy(true);
        try {
          if (item.kind === 'order' && item.order) {
            const isPassiveWalk = isPassiveLadderPrice(
              item.side,
              snappedTarget,
              refBidSubCents,
              refAskSubCents,
            );
            await onWalkOrder(item.order, snappedTarget, isPassiveWalk);
          } else if (item.kind === 'trigger' && item.trigger) {
            if (onMovePriceTrigger) {
              await onMovePriceTrigger(item.trigger.id, snappedTarget);
            } else {
              // Fallback: cancel & re-create at the new option-mark price
              await onCancelPriceTrigger(item.trigger.id, false);
              const req: ExtendedCreatePriceTriggerRequest = {
                accountNumber: item.trigger.accountNumber || activeAccountNumber,
                optionId: item.trigger.optionId,
                priceBasis: 'OPTION_MARK',
                triggerRole: item.trigger.triggerRole ?? 'EXIT',
                quantity: item.trigger.quantity ?? quantity,
                exitPercent: item.trigger.exitPercent,
                exitStyle: item.trigger.exitStyle,
                confirmTicks: item.trigger.confirmTicks,
                condition: item.trigger.condition,
                targetUnderlyingSubCents: snappedTarget,
                ...(item.trigger.trailOffsetSubCents != null
                  ? { trailOffsetSubCents: item.trigger.trailOffsetSubCents }
                  : {}),
                ...(item.trigger.trailPercentBps != null
                  ? { trailPercentBps: item.trigger.trailPercentBps }
                  : {}),
                allowImmediateTrigger: false,
              };
              await onCreatePriceTrigger(req as CreatePriceTriggerRequest);
            }
          }
          setMovingItem(null);
        } catch (err) {
          showNotice('error', err instanceof Error ? err.message : 'Failed to move order');
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [
        quote,
        activeAccountNumber,
        isAccountTradable,
        isLiveMode,
        isFrozenQuotes,
        showNotice,
        refBidSubCents,
        refAskSubCents,
        onWalkOrder,
        onMovePriceTrigger,
        onCancelPriceTrigger,
        onCreatePriceTrigger,
        quantity,
      ],
    );

    // Quick Action Strip Handlers (invoked by HoldConfirmButton after safetyMode confirmation/hold)
    const handleBuyMkt = useCallback(async () => {
      if (!quote || !activeAccountNumber) return;
      const { action, blockedReason } = resolveLimitAction('buy');
      const price = safeAskSubCents > 0 ? safeAskSubCents : roundedMarkSubCents || minTickFloor;
      await executeDirectAction({
        kind: 'MARKET',
        side: 'buy',
        action,
        priceSubCents: price,
        quantity,
        accountNumber: activeAccountNumber,
        optionId: quote.optionId,
        shortTag: 'MKT',
        summary: `${action} MKT ${quantity}× (est $${formatSubCentsPlain(price)})`,
        tone: 'emerald',
        blockedReason,
      });
    }, [
      quote,
      activeAccountNumber,
      resolveLimitAction,
      safeAskSubCents,
      roundedMarkSubCents,
      minTickFloor,
      executeDirectAction,
      quantity,
    ]);

    const handleSellMkt = useCallback(async () => {
      if (!quote || !activeAccountNumber) return;
      const { action, blockedReason } = resolveLimitAction('sell');
      const price = safeBidSubCents > 0 ? safeBidSubCents : roundedMarkSubCents || minTickFloor;
      await executeDirectAction({
        kind: 'MARKET',
        side: 'sell',
        action,
        priceSubCents: price,
        quantity,
        accountNumber: activeAccountNumber,
        optionId: quote.optionId,
        shortTag: 'MKT',
        summary: `${action} MKT ${quantity}× (est $${formatSubCentsPlain(price)})`,
        tone: 'crimson',
        blockedReason,
      });
    }, [
      quote,
      activeAccountNumber,
      resolveLimitAction,
      safeBidSubCents,
      roundedMarkSubCents,
      minTickFloor,
      executeDirectAction,
      quantity,
    ]);

    const executeSmartSide = useCallback(
      async (side: LadderSide) => {
        if (!quote || !activeAccountNumber || busyRef.current) return;
        if (!isAccountTradable) {
          showNotice('warn', 'Active account is read-only — switch to Agentic account');
          return;
        }
        if (!isLiveMode) {
          showNotice('warn', 'READ-ONLY mode active — enable LIVE trading to execute');
          return;
        }
        if (isFrozenQuotes) {
          showNotice('warn', 'Quotes are FROZEN — execution paused');
          return;
        }
        if (isOvernightStaleRth) {
          showNotice('warn', 'Stale RTH quote — execution blocked awaiting live 24/5 mark');
          return;
        }
        const { action, blockedReason } = resolveLimitAction(side);
        if (blockedReason) {
          showNotice('warn', blockedReason);
          return;
        }
        const hasGthLiveMark = isOvernightMarkOnly && quote.markSubCents > 0;
        const hasSideNbbo = side === 'buy' ? safeAskSubCents > 0 : safeBidSubCents > 0;
        if (!hasGthLiveMark && !hasSideNbbo) {
          showNotice(
            'warn',
            side === 'buy'
              ? 'No live ask quote for SMART buy — use LIMIT'
              : 'No live bid quote for SMART sell — use LIMIT',
          );
          return;
        }
        const smartPrice = hasGthLiveMark
          ? roundToTick(quote.markSubCents, quote.minTicks, 'nearest')
          : computeSideFavorableMidSubCents(
              side,
              quote.bidSubCents,
              quote.askSubCents,
              quote.minTicks,
              quote.markSubCents,
            );
        if (smartPrice <= 0) {
          showNotice('warn', 'No valid quote price for SMART order');
          return;
        }
        const intent = buildOrderIntent({
          action,
          orderType: 'smart_chase',
          limitPriceSubCents: smartPrice,
          qty: quantity,
          accountNumber: activeAccountNumber,
        });
        if (!intent) return;
        setMovingItem(null);
        setPendingConfirm(null);
        busyRef.current = true;
        setBusy(true);
        try {
          await onSubmitOrder(generateUuidV4(), intent);
        } catch (err) {
          showNotice('error', err instanceof Error ? err.message : 'SMART order failed');
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [
        quote,
        activeAccountNumber,
        isAccountTradable,
        isLiveMode,
        isFrozenQuotes,
        isOvernightStaleRth,
        isOvernightMarkOnly,
        resolveLimitAction,
        safeAskSubCents,
        safeBidSubCents,
        buildOrderIntent,
        quantity,
        onSubmitOrder,
        showNotice,
      ],
    );

    const handleBuySmart = useCallback(() => executeSmartSide('buy'), [executeSmartSide]);
    const handleSellSmart = useCallback(() => executeSmartSide('sell'), [executeSmartSide]);

    const handleJoinBid = useCallback(async () => {
      const targetPrice = isOvernightMarkOnly ? roundedMarkSubCents : safeBidSubCents;
      if (!quote || !activeAccountNumber || targetPrice <= 0) {
        showNotice('warn', isOvernightMarkOnly ? 'No live GTH Mark price' : 'No live Bid price to join');
        return;
      }
      const { action, blockedReason } = resolveLimitAction('buy');
      await executeDirectAction({
        kind: 'LIMIT',
        side: 'buy',
        action,
        priceSubCents: targetPrice,
        quantity,
        accountNumber: activeAccountNumber,
        optionId: quote.optionId,
        shortTag: 'LMT',
        summary: `${action} LMT ${quantity}× @ ${isOvernightMarkOnly ? 'Mark' : 'Bid'} $${formatSubCentsPlain(targetPrice)}`,
        tone: 'emerald',
        blockedReason,
      });
    }, [
      quote,
      activeAccountNumber,
      isOvernightMarkOnly,
      roundedMarkSubCents,
      safeBidSubCents,
      showNotice,
      resolveLimitAction,
      executeDirectAction,
      quantity,
    ]);

    const handleJoinAsk = useCallback(async () => {
      const targetPrice = isOvernightMarkOnly ? roundedMarkSubCents : safeAskSubCents;
      if (!quote || !activeAccountNumber || targetPrice <= 0) {
        showNotice('warn', isOvernightMarkOnly ? 'No live GTH Mark price' : 'No live Ask price to join');
        return;
      }
      const { action, blockedReason } = resolveLimitAction('sell');
      await executeDirectAction({
        kind: 'LIMIT',
        side: 'sell',
        action,
        priceSubCents: targetPrice,
        quantity,
        accountNumber: activeAccountNumber,
        optionId: quote.optionId,
        shortTag: 'LMT',
        summary: `${action} LMT ${quantity}× @ ${isOvernightMarkOnly ? 'Mark' : 'Ask'} $${formatSubCentsPlain(targetPrice)}`,
        tone: 'crimson',
        blockedReason,
      });
    }, [
      quote,
      activeAccountNumber,
      isOvernightMarkOnly,
      roundedMarkSubCents,
      safeAskSubCents,
      showNotice,
      resolveLimitAction,
      executeDirectAction,
      quantity,
    ]);

    const cancelAllOnContract = useCallback(async () => {
      const orderIds = workingOrders.map((o) => o.brokerOrderId);
      const triggerIds = armedOptionTriggers.map((t) => t.id);
      if (orderIds.length === 0 && triggerIds.length === 0) return;
      await Promise.allSettled([
        ...orderIds.map((id) => onCancelOrder(id)),
        ...triggerIds.map((id) => onCancelPriceTrigger(id, false)),
      ]);
    }, [workingOrders, armedOptionTriggers, onCancelOrder, onCancelPriceTrigger]);

    const handleCancelAll = useCallback(async () => {
      if (busyRef.current || totalActiveCount === 0) return;
      if (!isAccountTradable) {
        showNotice('warn', 'Primary account is read-only — switch to Agentic account to cancel');
        return;
      }
      busyRef.current = true;
      setBusy(true);
      setMovingItem(null);
      try {
        await cancelAllOnContract();
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    }, [totalActiveCount, isAccountTradable, showNotice, cancelAllOnContract]);

    const handleFlatten = useCallback(async () => {
      if (!position || position.quantity <= 0 || busyRef.current) return;
      if (isOvernightStaleRth || position.overnightStaleRth) {
        showNotice('warn', 'Stale RTH quote — execution blocked awaiting live 24/5 mark');
        return;
      }
      busyRef.current = true;
      setBusy(true);
      setMovingItem(null);
      try {
        // Call flatten FIRST so exit stops/trails remain intact if flatten fails or aborts;
        // the server automatically cancels working broker orders and disarms exit triggers once flat.
        await onFlattenPosition(position);
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    }, [position, isOvernightStaleRth, showNotice, onFlattenPosition]);

    const handleCancelSingleOrder = useCallback(
      async (e: React.MouseEvent, brokerOrderId: string) => {
        e.stopPropagation();
        if (busyRef.current) return;
        if (!isAccountTradable) {
          showNotice('warn', 'Primary account is read-only — switch to Agentic account to cancel');
          return;
        }
        busyRef.current = true;
        setBusy(true);
        try {
          if (movingItem?.id === brokerOrderId) setMovingItem(null);
          await onCancelOrder(brokerOrderId);
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [isAccountTradable, showNotice, movingItem?.id, onCancelOrder],
    );

    const handleCancelSingleTrigger = useCallback(
      async (e: React.MouseEvent, triggerId: string) => {
        e.stopPropagation();
        if (busyRef.current) return;
        if (!isAccountTradable) {
          showNotice('warn', 'Primary account is read-only — switch to Agentic account to cancel');
          return;
        }
        busyRef.current = true;
        setBusy(true);
        try {
          if (movingItem?.id === triggerId) setMovingItem(null);
          await onCancelPriceTrigger(triggerId, false);
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      },
      [isAccountTradable, showNotice, movingItem?.id, onCancelPriceTrigger],
    );

    const handleHoverWarmQuote = useCallback(() => {
      if (quote?.optionId && isLiveMode) {
        void cockpitApi.warmQuote(quote.optionId, { source: 'hover' });
      }
    }, [quote?.optionId, isLiveMode]);

    const handleIntentWarmQuote = useCallback(() => {
      if (quote?.optionId && isLiveMode) {
        void cockpitApi.warmQuote(quote.optionId, { source: 'intent' });
      }
    }, [quote?.optionId, isLiveMode]);

    const handleStepQty = useCallback(
      (delta: number) => {
        const next = Math.max(1, Math.min(500, quantity + delta));
        onChangeQuantity(next);
      },
      [quantity, onChangeQuantity],
    );

    const flushManualQty = useCallback(() => {
      setIsEditingQty(false);
      const trimmed = qtyInputText.trim();
      const parsed = /^\d+$/.test(trimmed) ? Math.trunc(Number(trimmed)) : NaN;
      if (Number.isFinite(parsed) && parsed >= 1) {
        const clamped = Math.min(500, parsed);
        onChangeQuantity(clamped);
        setQtyInputText(String(clamped));
      } else {
        setQtyInputText(String(quantity));
      }
    }, [qtyInputText, quantity, onChangeQuantity]);

    const handleInlineEnableLive = useCallback(() => {
      if (isSim || confirmEnableLive) {
        setConfirmEnableLive(false);
        void onToggleTradingMode('LIVE');
      } else {
        setConfirmEnableLive(true);
      }
    }, [isSim, confirmEnableLive, onToggleTradingMode]);

    const handleArmConfiguredTrail = useCallback(async () => {
      if (!quote || !position || position.quantity <= 0) {
        showNotice('warn', 'Open a position to arm a trailing stop');
        return;
      }
      const markRef = liveMarkSubCents > 0 ? liveMarkSubCents : roundedMarkSubCents;
      if (markRef <= 0) {
        showNotice('warn', 'Waiting for live option Mark quote');
        return;
      }
      const isLong = position.positionType === 'long';
      const offsetSubCents =
        trailUnit === 'dollar'
          ? trailDollarSubCents
          : Math.max(minTickFloor, Math.round((markRef * trailPercentBps) / 10_000));
      const targetSubCents = isLong
        ? roundToTick(Math.max(minTickFloor, markRef - offsetSubCents), quote.minTicks, 'down')
        : roundToTick(markRef + offsetSubCents, quote.minTicks, 'up');

      if (isLong && targetSubCents >= markRef) {
        showNotice('warn', 'Option mark is too low for a trailing stop below Mark');
        return;
      }

      const trailDesc =
        trailUnit === 'dollar'
          ? `${isLong ? '-' : '+'}$${formatSubCentsPlain(trailDollarSubCents)}`
          : formatTrailBps(trailPercentBps);

      await executeDirectAction({
        kind: 'TRAIL',
        side: isLong ? 'sell' : 'buy',
        priceSubCents: targetSubCents,
        quantity,
        accountNumber: activeAccountNumber ?? '',
        optionId: quote.optionId,
        triggerRole: 'EXIT',
        condition: isLong ? 'LTE' : 'GTE',
        ...(trailUnit === 'dollar'
          ? { trailOffsetSubCents: trailDollarSubCents }
          : { trailPercentBps }),
        shortTag: 'TRL',
        summary: `TRL ${isLong ? 'Sell' : 'Cover'} ${quantity}× (${trailDesc} · stop $${formatSubCentsPlain(targetSubCents)})`,
        tone: 'amber',
        blockedReason:
          quantity > position.quantity
            ? `Trail qty (${quantity}) exceeds held position (${privacyMode ? PRIVACY_MASK_QTY : position.quantity})`
            : undefined,
      });
    }, [
      quote,
      activeAccountNumber,
      position,
      showNotice,
      liveMarkSubCents,
      roundedMarkSubCents,
      trailUnit,
      trailDollarSubCents,
      trailPercentBps,
      minTickFloor,
      executeDirectAction,
      quantity,
      privacyMode,
    ]);

    // Keep latest mutable handlers in refs so TradeLadderRow memo callbacks keep stable identity across quote ticks
    const executeMoveToPriceRef = useRef(executeMoveToPrice);
    executeMoveToPriceRef.current = executeMoveToPrice;
    const resolveLadderClickRef = useRef(resolveLadderClick);
    resolveLadderClickRef.current = resolveLadderClick;
    const checkExecutionGateRef = useRef(checkExecutionGate);
    checkExecutionGateRef.current = checkExecutionGate;
    const executeResolvedActionRef = useRef(executeResolvedAction);
    executeResolvedActionRef.current = executeResolvedAction;
    const dispatchWithSafetyRef = useRef(dispatchWithSafety);
    dispatchWithSafetyRef.current = dispatchWithSafety;
    const handleIntentWarmQuoteRef = useRef(handleIntentWarmQuote);
    handleIntentWarmQuoteRef.current = handleIntentWarmQuote;
    const showNoticeRef = useRef(showNotice);
    showNoticeRef.current = showNotice;
    const cancelSingleOrderRef = useRef(handleCancelSingleOrder);
    cancelSingleOrderRef.current = handleCancelSingleOrder;
    const cancelSingleTriggerRef = useRef(handleCancelSingleTrigger);
    cancelSingleTriggerRef.current = handleCancelSingleTrigger;

    const handleRowDragOver = useCallback(
      (e: React.DragEvent<HTMLDivElement>, rowPrice: number) => {
        if (!draggingItemRef.current) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (dragOverPriceRef.current !== rowPrice) setDragOverPrice(rowPrice);
      },
      [],
    );

    const handleRowDrop = useCallback((e: React.DragEvent<HTMLDivElement>, rowPrice: number) => {
      e.preventDefault();
      const item = draggingItemRef.current;
      setDraggingItem(null);
      setDragOverPrice(null);
      if (item) {
        void executeMoveToPriceRef.current(item, rowPrice);
      }
    }, []);

    const handleRowMoveClick = useCallback((rowPrice: number) => {
      const item = movingItemRef.current;
      if (item) {
        void executeMoveToPriceRef.current(item, rowPrice);
      }
    }, []);

    const handleRowCellPointerDown = useCallback(
      (e: React.PointerEvent<HTMLButtonElement>, rowPrice: number, side: LadderSide) => {
        handleIntentWarmQuoteRef.current();
        holdFiredRef.current = false;
        if (e.button !== 0 || busyRef.current || movingItemRef.current) return;
        const resolved = resolveLadderClickRef.current(rowPrice, side);
        const highRisk = isHighRiskLadderAction(resolved);
        const curSafetyMode = safetyModeRef.current;
        const effectiveCellMode: ExecutionSafetyMode =
          curSafetyMode === 'ARMED_ONE_CLICK' && highRisk ? 'ARMED_HOLD' : curSafetyMode;
        if (effectiveCellMode !== 'ARMED_HOLD') return;

        const gateErr = checkExecutionGateRef.current(resolved);
        if (gateErr) {
          showNoticeRef.current('warn', gateErr);
          return;
        }

        e.preventDefault();
        clearCellHold();
        const durationMs = highRisk ? 220 : 160;
        setHoldingCell({ rowPrice, side, durationMs });
        holdTimerRef.current = setTimeout(() => {
          holdTimerRef.current = null;
          holdFiredRef.current = true;
          setHoldingCell(null);
          setPendingConfirm(null);
          if (resolved.kind === 'TRAIL' && resolved.trailOffsetSubCents != null) {
            setTrailUnit('dollar');
            setTrailDollarSubCents(resolved.trailOffsetSubCents);
          }
          void executeResolvedActionRef.current(resolved);
        }, durationMs);
      },
      [clearCellHold],
    );

    const handleRowCellPointerEnd = useCallback(() => {
      if (holdTimerRef.current !== null) {
        clearCellHold();
      }
      if (holdFiredRef.current) {
        if (holdFiredResetTimerRef.current !== null) {
          clearTimeout(holdFiredResetTimerRef.current);
        }
        holdFiredResetTimerRef.current = setTimeout(() => {
          holdFiredResetTimerRef.current = null;
          holdFiredRef.current = false;
        }, 0);
      }
    }, [clearCellHold]);

    const handleRowCellClick = useCallback(
      (e: React.MouseEvent<HTMLButtonElement>, rowPrice: number, side: LadderSide) => {
        e.stopPropagation();
        if (holdFiredRef.current) {
          if (holdFiredResetTimerRef.current !== null) {
            clearTimeout(holdFiredResetTimerRef.current);
            holdFiredResetTimerRef.current = null;
          }
          holdFiredRef.current = false;
          return;
        }
        const item = movingItemRef.current;
        if (item) {
          void executeMoveToPriceRef.current(item, rowPrice);
          return;
        }
        const resolved = resolveLadderClickRef.current(rowPrice, side);
        const highRisk = isHighRiskLadderAction(resolved);
        const curSafetyMode = safetyModeRef.current;
        const effectiveCellMode: ExecutionSafetyMode =
          curSafetyMode === 'ARMED_ONE_CLICK' && highRisk ? 'ARMED_HOLD' : curSafetyMode;

        // In ARMED_HOLD (or high-risk STO/opening MKT in ARMED_ONE_CLICK), pointer clicks must hold to fire;
        // keyboard activations (detail === 0) fall back to 2-step inline confirmation.
        if (effectiveCellMode === 'ARMED_HOLD' && e.detail > 0) {
          return;
        }

        if (
          effectiveCellMode === 'ARMED_ONE_CLICK' &&
          resolved.kind === 'TRAIL' &&
          resolved.trailOffsetSubCents != null
        ) {
          setTrailUnit('dollar');
          setTrailDollarSubCents(resolved.trailOffsetSubCents);
        }
        dispatchWithSafetyRef.current(resolved);
      },
      [],
    );

    const handleStableCancelOrder = useCallback(
      (e: React.MouseEvent<HTMLElement>, brokerOrderId: string) => {
        void cancelSingleOrderRef.current(e, brokerOrderId);
      },
      [],
    );

    const handleStableCancelTrigger = useCallback(
      (e: React.MouseEvent<HTMLElement>, triggerId: string) => {
        void cancelSingleTriggerRef.current(e, triggerId);
      },
      [],
    );

    const handleStartDragItem = useCallback(
      (e: React.DragEvent<HTMLDivElement>, item: MovingLadderItem) => {
        e.stopPropagation();
        setDraggingItem(item);
        setMovingItem(null);
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', item.id);
      },
      [],
    );

    const handleEndDragItem = useCallback(() => {
      setDraggingItem(null);
      setDragOverPrice(null);
    }, []);

    const handleToggleMoveItem = useCallback(
      (e: React.MouseEvent<HTMLDivElement>, item: MovingLadderItem) => {
        e.stopPropagation();
        setMovingItem((cur) => (cur?.id === item.id ? null : item));
      },
      [],
    );

    const handleDelegatedDragOver = useCallback(
      (e: React.DragEvent<HTMLDivElement>) => {
        if (!draggingItemRef.current) return;
        const rowEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-ladder-price]');
        if (!rowEl) {
          if (dragOverPriceRef.current !== null) setDragOverPrice(null);
          return;
        }
        const rowPrice = Number(rowEl.dataset.ladderPrice);
        if (!Number.isFinite(rowPrice) || rowPrice <= 0) return;
        handleRowDragOver(e, rowPrice);
      },
      [handleRowDragOver],
    );

    const handleDelegatedDragLeave = useCallback(
      (e: React.DragEvent<HTMLDivElement>) => {
        if (!draggingItemRef.current) return;
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        if (dragOverPriceRef.current !== null) setDragOverPrice(null);
      },
      [],
    );

    const handleDelegatedDrop = useCallback(
      (e: React.DragEvent<HTMLDivElement>) => {
        const rowEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-ladder-price]');
        if (!rowEl) return;
        const rowPrice = Number(rowEl.dataset.ladderPrice);
        if (!Number.isFinite(rowPrice) || rowPrice <= 0) return;
        handleRowDrop(e, rowPrice);
      },
      [handleRowDrop],
    );

    const handleDelegatedPointerDown = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-cell-side]');
        if (!btn) return;
        const rowEl = btn.closest<HTMLElement>('[data-ladder-price]');
        const rowPrice = Number(rowEl?.dataset.ladderPrice);
        const side = btn.dataset.cellSide as LadderSide | undefined;
        if (!Number.isFinite(rowPrice) || rowPrice <= 0 || (side !== 'buy' && side !== 'sell')) return;
        handleRowCellPointerDown(e as unknown as React.PointerEvent<HTMLButtonElement>, rowPrice, side);
      },
      [handleRowCellPointerDown],
    );

    const handleDelegatedPointerMove = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        const target = e.target as HTMLElement | null;
        const rowEl = target?.closest<HTMLElement>('[data-ladder-price]');
        const rowPrice = Number(rowEl?.dataset.ladderPrice);
        const btn = target?.closest<HTMLButtonElement>('button[data-cell-side]');
        const side = btn?.dataset.cellSide as LadderSide | undefined;

        const optId = activeOptionIdRef.current;
        if (optId && Number.isFinite(rowPrice) && rowPrice > 0) {
          publishLadderHover({
            instrumentKey: makeOptionInstrumentKey(optId),
            priceSubCents: rowPrice,
            side: side === 'buy' || side === 'sell' ? side : null,
          });
        } else {
          publishLadderHover(null);
        }

        const activeHold = holdingCellRef.current;
        if (!activeHold) return;
        if (!btn || rowPrice !== activeHold.rowPrice || side !== activeHold.side) {
          handleRowCellPointerEnd();
        }
      },
      [handleRowCellPointerEnd],
    );

    const handleDelegatedClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        const target = e.target as HTMLElement | null;
        const btn = target?.closest<HTMLButtonElement>('button[data-cell-side]');
        if (btn) {
          const rowEl = btn.closest<HTMLElement>('[data-ladder-price]');
          const rowPrice = Number(rowEl?.dataset.ladderPrice);
          const side = btn.dataset.cellSide as LadderSide | undefined;
          if (Number.isFinite(rowPrice) && rowPrice > 0 && (side === 'buy' || side === 'sell')) {
            handleRowCellClick(e as unknown as React.MouseEvent<HTMLButtonElement>, rowPrice, side);
          }
          return;
        }
        if (movingItemRef.current) {
          const rowEl = target?.closest<HTMLElement>('[data-ladder-price]');
          const rowPrice = Number(rowEl?.dataset.ladderPrice);
          if (Number.isFinite(rowPrice) && rowPrice > 0) {
            handleRowMoveClick(rowPrice);
          }
        }
      },
      [handleRowCellClick, handleRowMoveClick],
    );

    // Stepper tick size for OCO TP/SL & TRAIL dollar offset controls
    const ocoStepSubCents = quote
      ? Math.max(500, getTickForPrice(Math.max(minTickFloor, roundedMarkSubCents), quote.minTicks))
      : 500;
    const trailDollarStepSubCents = quote
      ? Math.max(minTickFloor, getTickForPrice(Math.max(minTickFloor, roundedMarkSubCents), quote.minTicks))
      : 500;

    // Empty state when no contract is selected
    if (!quote) {
      return (
        <section
          aria-label="Active Trader Price Ladder"
          data-trade-ladder="true"
          className="h-full w-full flex flex-col cockpit-panel !border-0 !rounded-none !shadow-none bg-[#141517] overflow-hidden"
        >
          <div className="shrink-0 px-2 min-h-[36px] py-1.5 bg-[#141517] border-b border-white/[0.075] flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5 min-w-0">
              {onSwitchToChain && (
                <div
                  role="group"
                  aria-label="Left pane view mode"
                  title="Switch left pane between Option Chain and Price Ladder (Press V)"
                  className="inline-flex items-center bg-[#181A1E] border border-white/[0.08] rounded-md p-0.5 font-display text-compact shrink-0"
                >
                  <button
                    type="button"
                    data-testid={isActive ? 'left-pane-chain' : undefined}
                    aria-pressed={false}
                    onClick={onSwitchToChain}
                    title="Switch to Option Chain (V)"
                    className="h-5 w-[52px] rounded inline-flex items-center justify-center text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.06] font-semibold transition-colors"
                  >
                    Chain
                  </button>
                  <button
                    type="button"
                    data-testid={isActive ? 'left-pane-ladder' : undefined}
                    aria-pressed={true}
                    className="h-5 w-[56px] rounded inline-flex items-center justify-center bg-[#E8EAEE] text-[#111214] font-semibold"
                  >
                    Ladder
                  </button>
                  <kbd
                    aria-hidden="true"
                    className="ml-0.5 mr-0.5 px-1 h-4 inline-flex items-center justify-center rounded bg-white/[0.05] border border-white/[0.08] font-mono-num text-[9px] text-[#7D8492]"
                  >
                    V
                  </kbd>
                </div>
              )}
              <span className="font-display text-xs font-semibold text-[#8F95A0] tracking-tight truncate">
                Active Trader
              </span>
            </div>
            {onCloseBlade && (
              <button
                type="button"
                onClick={onCloseBlade}
                aria-label="Close order blade"
                className="h-6 w-6 rounded-[4px] text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.07] inline-flex items-center justify-center transition-colors shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <div className="flex-1 flex flex-col items-center justify-center px-5 text-center">
            <div className="font-display text-xs font-semibold text-[#E8EAEE]">
              Active Trader Ladder Ready
            </div>
            <p className="text-data text-[#858C98] mt-1.5 leading-relaxed">
              Select any option contract from the Chain or Holdings to open the 1-click vertical
              price ladder, drag-to-walk orders, and live OCO brackets.
            </p>
          </div>
        </section>
      );
    }

    const heroContractName = `${quote.symbol} ${formatStrikeCompact(quote.strikeSubCents)}${
      quote.optionType === 'call' ? 'C' : 'P'
    }`;
    const expNumeric = formatExpNumeric(quote.expirationDate);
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

    const maxBookSize = Math.max(1, quote.bidSize ?? 0, quote.askSize ?? 0);
    const hasPosition = Boolean(position && position.quantity > 0);
    const isLongPos = position?.positionType === 'long';

    const marketButtonsDisabled =
      busy ||
      !isLiveMode ||
      !isAccountTradable ||
      isFrozenQuotes ||
      isOvernightStaleRth ||
      !allowMarketOrders ||
      isMarketDisabledOutsideRth;

    const buySideAction = resolveLimitAction('buy').action;
    const sellSideAction = resolveLimitAction('sell').action;
    const isBuyMktHighRisk = buySideAction === 'BTO';
    const isSellSideHighRisk = sellSideAction === 'STO';

    const isLadderLockedRo = !isLiveMode || !isAccountTradable;
    const executionBadge = isLadderLockedRo
      ? {
          label: 'Read-Only',
          className: 'text-[#D4A14B]',
          title: !isAccountTradable
            ? 'Active account is read-only — switch to Agentic account to trade'
            : 'READ-ONLY mode active — enable LIVE trading to execute',
        }
      : isFrozenQuotes
        ? {
            label: 'Frozen',
            className: 'text-[#DE6E62]',
            title: 'Quotes are frozen — execution paused until live quotes resume',
          }
        : safetyMode === 'SAFE'
          ? {
              label: 'SAFE · 2-Step',
              className: 'text-[#9AA1AC]',
              title: 'SAFE mode: inline 2-step confirmation required on ladder actions',
            }
          : safetyMode === 'ARMED_HOLD'
            ? {
                label: 'Hold 160ms',
                className: 'text-[#D4A14B]',
                title: 'ARMED Hold: press & hold 160ms (220ms on STO, opening MKT, or Flatten)',
              }
            : {
                label: '1-Click Auto',
                className: 'text-[#33B8AB]',
                title: 'ARMED 1-Click Direct (STO, opening MKT, and Flatten still require 220ms hold)',
              };

    return (
      <section
        ref={ladderSectionRef}
        aria-label="Active Trader Price Ladder"
        data-trade-ladder="true"
        className="h-full w-full flex flex-col cockpit-panel !border-0 !rounded-none !shadow-none bg-[#141517] overflow-hidden select-none"
      >
        {/* 1. HEADER BAR (Row 1 shares exact px-2 py-1.5 min-h-[36px] geometry with ChainPanel for 0px shift) */}
        <div className="shrink-0 px-2 pt-1.5 pb-2 border-b border-white/[0.075] bg-[#141517]">
          {/* Row 1: Chain|Ladder Toggle + Logo + Contract + Exp + DTE + Live Mark + Close */}
          <div className="min-h-[24px] flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5 min-w-0">
              {onSwitchToChain && (
                <div
                  role="group"
                  aria-label="Left pane view mode"
                  title="Switch left pane between Option Chain and Price Ladder (Press V)"
                  className="inline-flex items-center bg-[#181A1E] border border-white/[0.08] rounded-md p-0.5 font-display text-compact shrink-0"
                >
                  <button
                    type="button"
                    data-testid={isActive ? 'left-pane-chain' : undefined}
                    aria-pressed={false}
                    onClick={onSwitchToChain}
                    title="Switch to Option Chain (V)"
                    className="h-5 w-[52px] rounded inline-flex items-center justify-center text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.06] font-semibold transition-colors"
                  >
                    Chain
                  </button>
                  <button
                    type="button"
                    data-testid={isActive ? 'left-pane-ladder' : undefined}
                    aria-pressed={true}
                    className="h-5 w-[56px] rounded inline-flex items-center justify-center bg-[#E8EAEE] text-[#111214] font-semibold"
                  >
                    Ladder
                  </button>
                  <kbd
                    aria-hidden="true"
                    className="ml-0.5 mr-0.5 px-1 h-4 inline-flex items-center justify-center rounded bg-white/[0.05] border border-white/[0.08] font-mono-num text-[9px] text-[#7D8492]"
                  >
                    V
                  </kbd>
                </div>
              )}
              <TickerLogo symbol={quote.symbol} size={18} />
              <span className="font-display font-bold text-sm text-[#E8EAEE] tracking-tight truncate">
                {heroContractName}
              </span>
              <span className="font-mono-num text-data text-[#858C98] font-medium shrink-0">
                {expNumeric}
              </span>
              {is0Dte ? (
                <span
                  title="0DTE contract expires today"
                  className="px-1.5 py-px rounded-[4px] font-mono-num text-2xs font-bold bg-[#D4A14B]/14 text-[#E8C684] border border-[#D4A14B]/35 shrink-0"
                >
                  {formatDteBadge(dte)}
                </span>
              ) : (
                <span className="font-mono-num text-compact text-[#686F7B] font-medium shrink-0">
                  {formatDteBadge(dte)}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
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

          {/* Row 2: Call/Put Quick Flip + Ticket | Ladder Toggle */}
          <div className="mt-1.5 flex items-center justify-between gap-1.5">
            <div
              role="group"
              aria-label="Contract type Call or Put"
              className="inline-flex items-center gap-0.5 bg-[#141517] border border-white/[0.075] rounded-[4px] p-0.5 font-mono-num text-compact"
            >
              <button
                type="button"
                disabled={quote.optionType !== 'call' && (!siblingQuote || !onFlipCallPut)}
                onClick={() => {
                  if (quote.optionType !== 'call' && onFlipCallPut) onFlipCallPut('call');
                }}
                className={`px-1.5 py-0.5 rounded-[3px] transition-colors disabled:opacity-40 ${
                  quote.optionType === 'call'
                    ? 'bg-[#163834] text-[#A7E6DF] border border-[#26A69A]/35 font-bold'
                    : 'text-[#858C98] hover:text-[#E8EAEE]'
                }`}
              >
                Call{callPrice > 0 ? ` $${formatSubCentsPlain(callPrice)}` : ''}
              </button>
              <button
                type="button"
                disabled={quote.optionType !== 'put' && (!siblingQuote || !onFlipCallPut)}
                onClick={() => {
                  if (quote.optionType !== 'put' && onFlipCallPut) onFlipCallPut('put');
                }}
                className={`px-1.5 py-0.5 rounded-[3px] transition-colors disabled:opacity-40 ${
                  quote.optionType === 'put'
                    ? 'bg-[#3B1E1C] text-[#F2BCB6] border border-[#D1594D]/35 font-bold'
                    : 'text-[#858C98] hover:text-[#E8EAEE]'
                }`}
              >
                Put{putPrice > 0 ? ` $${formatSubCentsPlain(putPrice)}` : ''}
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              {isOvernightStaleRth ? (
                <span
                  title="Stale RTH close quote — awaiting live 24/5 overnight mark (execution blocked)"
                  className="px-1 py-px rounded-[4px] font-mono-num text-2xs font-semibold bg-[#D1594D]/14 text-[#EDA199] border border-[#D1594D]/35"
                >
                  Stale RTH
                </span>
              ) : isWideSpread ? (
                <span
                  title={
                    isOvernightMarkOnly
                      ? GTH_MARK_TOOLTIP_LABEL
                      : `Bid/Ask spread is ${(spreadBps / 100).toFixed(1)}%`
                  }
                  className={
                    isOvernightMarkOnly
                      ? 'px-1 py-px rounded-[4px] font-mono-num text-2xs font-semibold bg-[#26A69A]/14 text-[#64CFC4] border border-[#26A69A]/35'
                      : 'px-1 py-px rounded-[4px] font-mono-num text-2xs font-semibold bg-[#D4A14B]/14 text-[#E8C684] border border-[#D4A14B]/35'
                  }
                >
                  {isOvernightMarkOnly ? GTH_MARK_BADGE_LABEL : `${(spreadBps / 100).toFixed(0)}% spread`}
                </span>
              ) : null}
              <span
                title={executionBadge.title}
                className={`font-mono-num text-compact font-semibold ${executionBadge.className}`}
              >
                {executionBadge.label}
              </span>
            </div>
          </div>
        </div>

        {/* 2. TOS ACTIVE TRADER ACTION STRIP */}
        <div
          onMouseEnter={handleHoverWarmQuote}
          className="shrink-0 px-2.5 py-2 border-b border-white/[0.075] bg-[#141517] space-y-1.5"
        >
          {/* Row 1: Buy MKT/SMART | Sell MKT/SMART | Join Bid / Buy Mark | Join Ask / Sell Mark */}
          <div className="grid grid-cols-4 gap-1">
            {isExtendedCurb ? (
              <HoldConfirmButton
                key={`buy-smart:${activeAccountNumber}:${quote.optionId}:${buySideAction}:${quantity}:${safetyMode}`}
                mode={safetyMode}
                tone="emerald"
                size="xs"
                holdDurationMs={160}
                requireHoldEvenWhenOneClick={false}
                disabled={
                  busy ||
                  !isLiveMode ||
                  !isAccountTradable ||
                  isFrozenQuotes ||
                  isOvernightStaleRth ||
                  (isOvernightMarkOnly ? roundedMarkSubCents <= 0 : safeAskSubCents <= 0)
                }
                disabledTitle={
                  isOvernightStaleRth
                    ? 'Stale RTH quote — execution blocked awaiting live 24/5 mark'
                    : !isOvernightMarkOnly && safeAskSubCents <= 0
                      ? 'No live ask quote for SMART buy — use LIMIT'
                      : undefined
                }
                idleTitle={
                  isOvernightMarkOnly
                    ? `GTH SMART Buy (${buySideAction}) anchored on ${GTH_MARK_BADGE_LABEL} Mark $${formatSubCentsPlain(roundedMarkSubCents)}`
                    : `Curb SMART Buy (${buySideAction}) — Auto-Walk Mid→Ask`
                }
                label="Buy SMART"
                confirmLabel={`SMART ${buySideAction}`}
                executingLabel="Sending…"
                onWarmStart={handleIntentWarmQuote}
                onExecute={handleBuySmart}
                className="w-full !h-6 !px-1 !text-data font-semibold tracking-tight"
              />
            ) : (
              <HoldConfirmButton
                key={`buy-mkt:${activeAccountNumber}:${quote.optionId}:${buySideAction}:${quantity}:${safetyMode}`}
                mode={safetyMode}
                tone="emerald"
                size="xs"
                holdDurationMs={isBuyMktHighRisk ? 220 : 160}
                requireHoldEvenWhenOneClick={isBuyMktHighRisk}
                disabled={marketButtonsDisabled || quote.askSubCents <= 0}
                disabledTitle={
                  isOvernightStaleRth
                    ? 'Stale RTH quote — execution blocked awaiting live 24/5 mark'
                    : isMarketDisabledOutsideRth
                      ? 'Market orders disabled outside RTH — use SMART or LMT'
                      : !allowMarketOrders
                        ? 'Market orders disabled in Risk Settings'
                        : quote.askSubCents <= 0
                          ? 'Cannot Buy MKT with $0.00 ask'
                          : undefined
                }
                idleTitle="Market Buy (uses Ask/Mark touch)"
                label="Buy MKT"
                confirmLabel={`MKT ${buySideAction}`}
                executingLabel="Sending…"
                onWarmStart={handleIntentWarmQuote}
                onExecute={handleBuyMkt}
                className="w-full !h-6 !px-1 !text-data font-semibold tracking-tight"
              />
            )}
            {isExtendedCurb ? (
              <HoldConfirmButton
                key={`sell-smart:${activeAccountNumber}:${quote.optionId}:${sellSideAction}:${quantity}:${safetyMode}`}
                mode={safetyMode}
                tone={isSellSideHighRisk ? 'orange' : 'crimson'}
                size="xs"
                holdDurationMs={isSellSideHighRisk ? 220 : 160}
                requireHoldEvenWhenOneClick={isSellSideHighRisk}
                disabled={
                  busy ||
                  !isLiveMode ||
                  !isAccountTradable ||
                  isFrozenQuotes ||
                  isOvernightStaleRth ||
                  (isOvernightMarkOnly ? roundedMarkSubCents <= 0 : safeBidSubCents <= 0)
                }
                disabledTitle={
                  isOvernightStaleRth
                    ? 'Stale RTH quote — execution blocked awaiting live 24/5 mark'
                    : !isOvernightMarkOnly && safeBidSubCents <= 0
                      ? 'No live bid quote for SMART sell — use LIMIT'
                      : undefined
                }
                idleTitle={
                  isOvernightMarkOnly
                    ? `GTH SMART Sell (${sellSideAction}) anchored on ${GTH_MARK_BADGE_LABEL} Mark $${formatSubCentsPlain(roundedMarkSubCents)}`
                    : `Curb SMART Sell (${sellSideAction}) — Auto-Walk Mid→Bid`
                }
                label="Sell SMART"
                confirmLabel={`SMART ${sellSideAction}`}
                executingLabel="Sending…"
                onWarmStart={handleIntentWarmQuote}
                onExecute={handleSellSmart}
                className="w-full !h-6 !px-1 !text-data font-semibold tracking-tight"
              />
            ) : (
              <HoldConfirmButton
                key={`sell-mkt:${activeAccountNumber}:${quote.optionId}:${sellSideAction}:${quantity}:${safetyMode}`}
                mode={safetyMode}
                tone={isSellSideHighRisk ? 'orange' : 'crimson'}
                size="xs"
                holdDurationMs={isSellSideHighRisk ? 220 : 160}
                requireHoldEvenWhenOneClick={isSellSideHighRisk}
                disabled={marketButtonsDisabled || quote.bidSubCents <= 0}
                disabledTitle={
                  isOvernightStaleRth
                    ? 'Stale RTH quote — execution blocked awaiting live 24/5 mark'
                    : isMarketDisabledOutsideRth
                      ? 'Market orders disabled outside RTH — use SMART or LMT'
                      : !allowMarketOrders
                        ? 'Market orders disabled in Risk Settings'
                        : quote.bidSubCents <= 0
                          ? 'Cannot Sell MKT with $0.00 bid'
                          : undefined
                }
                idleTitle="Market Sell (uses Bid/Mark touch)"
                label="Sell MKT"
                confirmLabel={`MKT ${sellSideAction}`}
                executingLabel="Sending…"
                onWarmStart={handleIntentWarmQuote}
                onExecute={handleSellMkt}
                className="w-full !h-6 !px-1 !text-data font-semibold tracking-tight"
              />
            )}
            <HoldConfirmButton
              key={`join-bid:${activeAccountNumber}:${quote.optionId}:${buySideAction}:${quantity}:${safetyMode}:${isOvernightMarkOnly ? 'mark' : 'bid'}`}
              mode={safetyMode}
              tone="emerald"
              size="xs"
              holdDurationMs={160}
              requireHoldEvenWhenOneClick={false}
              disabled={
                busy ||
                !isLiveMode ||
                !isAccountTradable ||
                isFrozenQuotes ||
                isOvernightStaleRth ||
                (isOvernightMarkOnly ? roundedMarkSubCents <= 0 : safeBidSubCents <= 0)
              }
              disabledTitle={
                isOvernightStaleRth
                  ? 'Stale RTH quote — execution blocked awaiting live 24/5 mark'
                  : undefined
              }
              idleTitle={
                isOvernightMarkOnly
                  ? `Limit Buy (${buySideAction}) @ ${GTH_MARK_BADGE_LABEL} Mark $${formatSubCentsPlain(roundedMarkSubCents)}`
                  : `Join Bid @ $${formatSubCentsPlain(safeBidSubCents)}`
              }
              label={isOvernightMarkOnly ? 'Buy Mark' : 'Join Bid'}
              confirmLabel={isOvernightMarkOnly ? `Mark ${buySideAction}` : `Bid ${buySideAction}`}
              executingLabel="Sending…"
              onWarmStart={handleIntentWarmQuote}
              onExecute={handleJoinBid}
              className="w-full !h-6 !px-1 !text-data font-medium tracking-tight"
            />
            <HoldConfirmButton
              key={`join-ask:${activeAccountNumber}:${quote.optionId}:${sellSideAction}:${quantity}:${safetyMode}:${isOvernightMarkOnly ? 'mark' : 'ask'}`}
              mode={safetyMode}
              tone={isSellSideHighRisk ? 'orange' : 'crimson'}
              size="xs"
              holdDurationMs={isSellSideHighRisk ? 220 : 160}
              requireHoldEvenWhenOneClick={isSellSideHighRisk}
              disabled={
                busy ||
                !isLiveMode ||
                !isAccountTradable ||
                isFrozenQuotes ||
                isOvernightStaleRth ||
                (isOvernightMarkOnly ? roundedMarkSubCents <= 0 : safeAskSubCents <= 0)
              }
              disabledTitle={
                isOvernightStaleRth
                  ? 'Stale RTH quote — execution blocked awaiting live 24/5 mark'
                  : undefined
              }
              idleTitle={
                isOvernightMarkOnly
                  ? `Limit Sell (${sellSideAction}) @ ${GTH_MARK_BADGE_LABEL} Mark $${formatSubCentsPlain(roundedMarkSubCents)}`
                  : `Join Ask @ $${formatSubCentsPlain(safeAskSubCents)}`
              }
              label={isOvernightMarkOnly ? 'Sell Mark' : 'Join Ask'}
              confirmLabel={isOvernightMarkOnly ? `Mark ${sellSideAction}` : `Ask ${sellSideAction}`}
              executingLabel="Sending…"
              onWarmStart={handleIntentWarmQuote}
              onExecute={handleJoinAsk}
              className="w-full !h-6 !px-1 !text-data font-medium tracking-tight"
            />
          </div>

          {/* Row 2: Cancel (with badge) | Flatten | Center */}
          <div className="grid grid-cols-3 gap-1">
            <button
              type="button"
              disabled={busy || totalActiveCount === 0 || !isAccountTradable}
              onClick={() => void handleCancelAll()}
              title="Cancel all working orders & armed option-price triggers on this contract"
              className="h-6 rounded-[4px] border text-data font-medium inline-flex items-center justify-center gap-1 transition-colors bg-[#1E2025] border-white/[0.09] text-[#CFD4DC] hover:bg-[#262930] hover:border-white/[0.18] hover:text-[#E8EAEE] disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span>Cancel</span>
              {totalActiveCount > 0 && (
                <span className="font-mono-num text-compact font-bold px-1 py-px rounded-[3px] bg-[#352814] text-[#E8C684] border border-[#D4A14B]/35 leading-none">
                  {totalActiveCount}
                </span>
              )}
            </button>

            <HoldConfirmButton
              key={`flatten:${activeAccountNumber}:${quote.optionId}:${position?.positionType ?? 'none'}:${position?.quantity ?? 0}:${safetyMode}`}
              dataTestId="ladder-flatten-btn"
              mode={safetyMode}
              tone="amber"
              size="xs"
              holdDurationMs={220}
              requireHoldEvenWhenOneClick={true}
              disabled={
                busy ||
                !hasPosition ||
                !isLiveMode ||
                !isAccountTradable ||
                isFrozenQuotes ||
                isOvernightStaleRth ||
                Boolean(position?.overnightStaleRth)
              }
              disabledTitle={
                !hasPosition
                  ? 'No open position to flatten'
                  : !isLiveMode
                    ? 'Enable LIVE mode to flatten'
                    : isFrozenQuotes
                      ? 'Unavailable while quotes are frozen'
                      : isOvernightStaleRth || position?.overnightStaleRth
                        ? 'Stale RTH quote — execution blocked awaiting live 24/5 mark'
                        : undefined
              }
              idleTitle="Flatten full position & disarm open orders"
              label="Flatten"
              confirmLabel={`FLATTEN ${privacyMode ? PRIVACY_MASK_QTY : position?.quantity ?? ''}`}
              executingLabel="Closing…"
              onWarmStart={handleIntentWarmQuote}
              onExecute={handleFlatten}
              className="w-full !h-6 !px-1 !text-data font-semibold tracking-tight"
            />

            <button
              type="button"
              onClick={handleCenterLadder}
              data-testid="ladder-center-btn"
              title="Re-center price ladder on live Mark (Space while hovering ladder)"
              className={`h-6 rounded-[4px] border text-data font-medium inline-flex items-center justify-center gap-1 transition-colors ${
                userScrolledAway || markOffscreenDir !== null
                  ? 'bg-[#2B2214] border-[#D4A14B]/55 text-[#E8C684] hover:bg-[#352814]'
                  : 'bg-[#1E2025] border-white/[0.09] text-[#9AA1AC] hover:bg-[#262930] hover:border-white/[0.18] hover:text-[#E8EAEE]'
              }`}
            >
              <Crosshair className="w-3 h-3" />
              <span>Center</span>
            </button>
          </div>
        </div>

        {/* 3. TOS QTY + TEMPLATE / ORDER-MODE STRIP */}
        <div className="shrink-0 px-2.5 py-1.5 border-b border-white/[0.075] bg-[#181A1E] space-y-1.5">
          {/* Qty stepper + presets */}
          <div className="flex items-center justify-between gap-1.5">
            <div className="inline-flex items-center bg-[#141517] border border-white/[0.09] rounded-[4px] overflow-hidden h-6">
              <button
                type="button"
                onClick={() => handleStepQty(-1)}
                disabled={quantity <= 1}
                aria-label="Decrease quantity"
                className="w-5 h-full inline-flex items-center justify-center text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-white/[0.07] disabled:opacity-35 transition-colors"
              >
                <Minus className="w-3 h-3" />
              </button>
              <input
                type="text"
                inputMode="numeric"
                aria-label="Order quantity"
                value={qtyInputText}
                onFocus={(e) => {
                  setIsEditingQty(true);
                  e.currentTarget.select();
                }}
                onChange={(e) => setQtyInputText(e.target.value.replace(/[^\d]/g, ''))}
                onBlur={flushManualQty}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    flushManualQty();
                    e.currentTarget.blur();
                  } else if (e.key === 'Escape') {
                    setQtyInputText(String(quantity));
                    setIsEditingQty(false);
                    e.currentTarget.blur();
                  }
                }}
                className="w-9 h-full bg-transparent text-center font-mono-num text-data font-bold text-[#E8EAEE] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => handleStepQty(1)}
                disabled={quantity >= 500}
                aria-label="Increase quantity"
                className="w-5 h-full inline-flex items-center justify-center text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-white/[0.07] disabled:opacity-35 transition-colors"
              >
                <Plus className="w-3 h-3" />
              </button>
            </div>

            <div className="flex items-center gap-0.5">
              {QTY_PRESETS.map((preset) => {
                const active = quantity === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => onChangeQuantity(preset)}
                    className={`h-6 min-w-[26px] px-1 rounded-[4px] font-mono-num text-compact font-semibold border transition-colors ${
                      active
                        ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517]'
                        : 'bg-[#1E2025] border-white/[0.075] text-[#9AA1AC] hover:text-[#E8EAEE] hover:border-white/[0.16]'
                    }`}
                  >
                    {preset}
                  </button>
                );
              })}
              {hasPosition && position && position.availableQty >= 2 && (
                <button
                  type="button"
                  onClick={() =>
                    onChangeQuantity(Math.max(1, Math.floor(position.availableQty / 2)))
                  }
                  title={`Set order quantity to half available position (${privacyMode ? PRIVACY_MASK_QTY : Math.max(1, Math.floor(position.availableQty / 2))}×)`}
                  className={`h-6 px-1.5 rounded-[4px] font-mono-num text-compact font-semibold border transition-colors ${
                    quantity === Math.max(1, Math.floor(position.availableQty / 2))
                      ? 'bg-[#352814] border-[#D4A14B]/55 text-[#E8C684]'
                      : 'bg-[#1E2025] border-[#D4A14B]/25 text-[#D4A14B] hover:border-[#D4A14B]/55'
                  }`}
                >
                  ½
                </button>
              )}
              {hasPosition && position && position.availableQty > 0 && (
                <button
                  type="button"
                  onClick={() => onChangeQuantity(Math.min(500, position.availableQty))}
                  title={`Set order quantity to full available position (${privacyMode ? PRIVACY_MASK_QTY : position.availableQty}×)`}
                  className={`h-6 px-1.5 rounded-[4px] font-mono-num text-compact font-semibold border transition-colors ${
                    quantity === Math.min(500, position.availableQty)
                      ? 'bg-[#352814] border-[#D4A14B]/55 text-[#E8C684]'
                      : 'bg-[#1E2025] border-[#D4A14B]/25 text-[#E8C684] hover:border-[#D4A14B]/55'
                  }`}
                >
                  POS
                </button>
              )}
            </div>
          </div>

          {/* Click Mode Segmented Toggle: AUTO | LMT | STP | TRAIL | OCO */}
          <div
            role="group"
            aria-label="Ladder click order mode"
            className="grid grid-cols-5 gap-0.5 bg-[#141517] border border-white/[0.075] rounded-[4px] p-0.5"
          >
            {(['AUTO', 'LMT', 'STP', 'TRAIL', 'OCO'] as const).map((mode) => {
              const active = clickMode === mode;
              const activeStyle =
                mode === 'OCO' || mode === 'STP' || mode === 'TRAIL'
                  ? 'bg-[#352814] text-[#E8C684] font-bold border border-[#D4A14B]/45'
                  : 'bg-[#E8EAEE] text-[#141517] font-bold';
              return (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setClickMode(mode)}
                  title={
                    mode === 'AUTO'
                      ? 'TOS Auto: Limit at/better than touch, Stop beyond touch'
                      : mode === 'LMT'
                        ? 'Always place Limit orders at clicked tick'
                        : mode === 'STP'
                          ? 'Always place Option-Price Stop triggers at clicked tick'
                          : mode === 'TRAIL'
                            ? 'Programmatic Trailing Stop: ratchets automatically with live option Mark'
                            : 'OCO Bracket: attach Take-Profit & Stop-Loss option-mark triggers'
                  }
                  className={`h-5 rounded-[3px] text-compact tracking-wide transition-colors ${
                    active ? activeStyle : 'text-[#858C98] hover:text-[#E8EAEE]'
                  }`}
                >
                  {mode}
                </button>
              );
            })}
          </div>

          {/* TRAIL Inline Trailing Stop Control Bar */}
          {clickMode === 'TRAIL' && (
            <div className="pt-0.5 space-y-1">
              <div className="flex items-center justify-between gap-1">
                {/* Unit toggle: $ | % */}
                <div
                  role="group"
                  aria-label="Trailing stop unit"
                  className="inline-flex items-center bg-[#141517] border border-white/[0.08] rounded-[4px] p-0.5 h-6 shrink-0"
                >
                  <button
                    type="button"
                    onClick={() => setTrailUnit('dollar')}
                    className={`px-1.5 h-full rounded-[3px] text-compact font-mono-num font-bold transition-colors ${
                      trailUnit === 'dollar'
                        ? 'bg-[#352814] text-[#E8C684]'
                        : 'text-[#858C98] hover:text-[#E8EAEE]'
                    }`}
                  >
                    $
                  </button>
                  <button
                    type="button"
                    onClick={() => setTrailUnit('percent')}
                    className={`px-1.5 h-full rounded-[3px] text-compact font-mono-num font-bold transition-colors ${
                      trailUnit === 'percent'
                        ? 'bg-[#352814] text-[#E8C684]'
                        : 'text-[#858C98] hover:text-[#E8EAEE]'
                    }`}
                  >
                    %
                  </button>
                </div>

                {/* Custom − / + stepper */}
                <div className="flex-1 flex items-center justify-between bg-[#352814]/70 border border-[#D4A14B]/35 rounded-[4px] px-1.5 h-6 min-w-0">
                  <button
                    type="button"
                    onClick={() => {
                      if (trailUnit === 'dollar') {
                        setTrailDollarSubCents((v) =>
                          Math.max(minTickFloor, v - trailDollarStepSubCents),
                        );
                      } else {
                        setTrailPercentBps((v) => Math.max(100, v - 100));
                      }
                    }}
                    aria-label="Decrease trail offset"
                    className="w-4 h-4 rounded-[3px] inline-flex items-center justify-center text-[#E8C684] hover:bg-[#D4A14B]/20 shrink-0"
                  >
                    <Minus className="w-2.5 h-2.5" />
                  </button>
                  <span className="font-mono-num text-compact font-bold text-[#E8C684] truncate px-1">
                    {trailUnit === 'dollar'
                      ? `$${formatSubCentsPlain(trailDollarSubCents)}`
                      : formatTrailBps(trailPercentBps)}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (trailUnit === 'dollar') {
                        setTrailDollarSubCents((v) => v + trailDollarStepSubCents);
                      } else {
                        setTrailPercentBps((v) => Math.min(9000, v + 100));
                      }
                    }}
                    aria-label="Increase trail offset"
                    className="w-4 h-4 rounded-[3px] inline-flex items-center justify-center text-[#E8C684] hover:bg-[#D4A14B]/20 shrink-0"
                  >
                    <Plus className="w-2.5 h-2.5" />
                  </button>
                </div>

                {/* Arm Trail button (respects safetyMode) */}
                <HoldConfirmButton
                  key={`arm-trail:${activeAccountNumber}:${quote.optionId}:${quantity}:${trailUnit}:${trailDollarSubCents}:${trailPercentBps}:${safetyMode}`}
                  mode={safetyMode}
                  tone="amber"
                  size="xs"
                  holdDurationMs={160}
                  requireHoldEvenWhenOneClick={false}
                  disabled={
                    busy || !hasPosition || !isLiveMode || !isAccountTradable || isFrozenQuotes
                  }
                  disabledTitle="Open a position to arm a trailing stop"
                  idleTitle={`Arm server-side OPTION_MARK trailing stop (${
                    trailUnit === 'dollar'
                      ? `$${formatSubCentsPlain(trailDollarSubCents)}`
                      : formatTrailBps(trailPercentBps)
                  })`}
                  label="Arm Trail"
                  confirmLabel="Confirm Trail"
                  executingLabel="Arming…"
                  onExecute={handleArmConfiguredTrail}
                  className="!h-6 !px-2 !text-compact font-semibold tracking-tight shrink-0"
                />
              </div>

              {/* Quick trail presets */}
              <div className="grid grid-cols-5 gap-0.5">
                {trailUnit === 'dollar'
                  ? TRAIL_DOLLAR_PRESETS.map((preset) => {
                      const active = trailDollarSubCents === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setTrailDollarSubCents(preset)}
                          className={`h-5 rounded-[4px] font-mono-num text-compact font-semibold border transition-colors ${
                            active
                              ? 'bg-[#352814] border-[#D4A14B]/45 text-[#E8C684]'
                              : 'bg-[#1E2025] border-white/[0.075] text-[#858C98] hover:text-[#E8EAEE] hover:border-white/[0.16]'
                          }`}
                        >
                          ${formatSubCentsPlain(preset)}
                        </button>
                      );
                    })
                  : TRAIL_PERCENT_PRESETS.map((presetBps) => {
                      const active = trailPercentBps === presetBps;
                      return (
                        <button
                          key={presetBps}
                          type="button"
                          onClick={() => setTrailPercentBps(presetBps)}
                          className={`h-5 rounded-[4px] font-mono-num text-compact font-semibold border transition-colors ${
                            active
                              ? 'bg-[#352814] border-[#D4A14B]/45 text-[#E8C684]'
                              : 'bg-[#1E2025] border-white/[0.075] text-[#858C98] hover:text-[#E8EAEE] hover:border-white/[0.16]'
                          }`}
                        >
                          {formatTrailBps(presetBps)}
                        </button>
                      );
                    })}
              </div>
            </div>
          )}

          {/* OCO Inline TP / SL Offset Steppers */}
          {clickMode === 'OCO' && (
            <div className="flex items-center justify-between gap-1.5 pt-0.5">
              <div className="flex-1 flex items-center justify-between bg-[#163834]/65 border border-[#26A69A]/35 rounded-[4px] px-1.5 h-6">
                <span className="font-mono-num text-compact font-bold text-[#A7E6DF]">
                  TP +${formatSubCentsPlain(ocoTpOffsetSubCents)}
                </span>
                <div className="inline-flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() =>
                      setOcoTpOffsetSubCents((v) => Math.max(minTickFloor, v - ocoStepSubCents))
                    }
                    aria-label="Decrease TP offset"
                    className="w-4 h-4 rounded-[3px] inline-flex items-center justify-center text-[#A7E6DF] hover:bg-[#26A69A]/20"
                  >
                    <Minus className="w-2.5 h-2.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setOcoTpOffsetSubCents((v) => v + ocoStepSubCents)}
                    aria-label="Increase TP offset"
                    className="w-4 h-4 rounded-[3px] inline-flex items-center justify-center text-[#A7E6DF] hover:bg-[#26A69A]/20"
                  >
                    <Plus className="w-2.5 h-2.5" />
                  </button>
                </div>
              </div>

              <div className="flex-1 flex items-center justify-between bg-[#3B1E1C]/65 border border-[#D1594D]/35 rounded-[4px] px-1.5 h-6">
                <span className="font-mono-num text-compact font-bold text-[#F2BCB6]">
                  SL -${formatSubCentsPlain(ocoSlOffsetSubCents)}
                </span>
                <div className="inline-flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() =>
                      setOcoSlOffsetSubCents((v) => Math.max(minTickFloor, v - ocoStepSubCents))
                    }
                    aria-label="Decrease SL offset"
                    className="w-4 h-4 rounded-[3px] inline-flex items-center justify-center text-[#F2BCB6] hover:bg-[#D1594D]/20"
                  >
                    <Minus className="w-2.5 h-2.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setOcoSlOffsetSubCents((v) => v + ocoStepSubCents)}
                    aria-label="Increase SL offset"
                    className="w-4 h-4 rounded-[3px] inline-flex items-center justify-center text-[#F2BCB6] hover:bg-[#D1594D]/20"
                  >
                    <Plus className="w-2.5 h-2.5" />
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 4. TOS LIVE POSITION & P&L TELEMETRY BAR */}
        <div className="shrink-0 px-2.5 py-1.5 border-b border-white/[0.075] bg-[#141517] flex items-center justify-between gap-1.5 min-h-[28px]">
          <div className="flex items-center gap-1.5 min-w-0">
            {hasPosition && position ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    if (position.availableQty > 0) {
                      onChangeQuantity(Math.min(500, position.availableQty));
                    }
                  }}
                  title={
                    position.availableQty > 0
                      ? `Click to set order quantity to available position (${privacyMode ? PRIVACY_MASK_QTY : position.availableQty}×)`
                      : 'Position quantity'
                  }
                  className={`px-1.5 py-px rounded-[4px] font-mono-num text-compact font-bold shrink-0 transition-colors ${
                    isLongPos
                      ? 'bg-[#163834] text-[#A7E6DF] border border-[#26A69A]/40 hover:bg-[#1D4943]'
                      : 'bg-[#3B1E1C] text-[#F2BCB6] border border-[#D1594D]/40 hover:bg-[#4C2623]'
                  }`}
                >
                  POS:{' '}
                  {privacyMode
                    ? `${isLongPos ? `+${PRIVACY_MASK_QTY} LONG` : `-${PRIVACY_MASK_QTY} SHORT`}`
                    : isLongPos
                      ? `+${position.quantity} LONG`
                      : `-${position.quantity} SHORT`}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (roundedAvgCostSubCents > 0) {
                      handleJumpToPrice(roundedAvgCostSubCents);
                    }
                  }}
                  title="Jump ladder to position Avg Cost row"
                  className="font-mono-num text-compact text-[#9AA1AC] hover:text-[#E8C684] underline-offset-2 hover:underline shrink-0 transition-colors"
                >
                  AVG ${formatSubCentsPlain(position.averageCostPerShareSubCents)}
                </button>
              </>
            ) : (
              <span className="font-mono-num text-compact text-[#686F7B] font-medium">
                POS: FLAT
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {userScrolledAway && (
              <button
                type="button"
                onClick={handleCenterLadder}
                data-testid="ladder-free-scroll-pill"
                title="Auto-center paused while scrolled — click or press Space to recenter on live Mark"
                className="inline-flex items-center gap-1 px-1.5 py-px rounded-[4px] font-mono-num text-compact font-medium bg-[#352814] hover:bg-[#43331A] text-[#E8C684] border border-[#D4A14B]/40 transition-colors"
              >
                <Crosshair className="w-2.5 h-2.5" />
                <span>Recenter</span>
              </button>
            )}
            {hasPosition && position ? (
              <span
                className={`font-mono-num text-data font-bold ${
                  position.unrealizedPnlCents >= 0 ? 'text-[#33B8AB]' : 'text-[#DE6E62]'
                }`}
              >
                {privacyMode
                  ? PRIVACY_MASK_AMOUNT
                  : formatCentsDisplay(position.unrealizedPnlCents, true)}{' '}
                ({formatPct(position.unrealizedPnlPct, true, 1)})
              </span>
            ) : isLadderLockedRo ? (
              <span className="font-mono-num text-compact text-[#9AA1AC] font-medium">
                Read-Only
              </span>
            ) : isFrozenQuotes ? (
              <span className="font-mono-num text-compact text-[#DE6E62] font-medium">
                Frozen
              </span>
            ) : !userScrolledAway ? (
              <span className={`font-mono-num text-compact font-medium ${executionBadge.className}`}>
                {executionBadge.label}
              </span>
            ) : null}
          </div>
        </div>

        {/* 5. DOCKED READ-ONLY / ACCOUNT LOCK STRIP (static above column header — never occludes price rows) */}
        {isLadderLockedRo && (
          <div className="shrink-0 px-2.5 py-1 border-b border-[#D4A14B]/30 bg-[#181A1E] flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-compact text-[#C6CCD5] min-w-0 truncate">
              <ShieldAlert className="w-3 h-3 text-[#D4A14B] shrink-0" />
              <span className="truncate">
                {!isAccountTradable
                  ? 'Primary account Read-Only · Ladder locked'
                  : 'READ-ONLY · Ladder locked'}
              </span>
            </span>
            {isAccountTradable && !isLiveMode && (
              <button
                type="button"
                onClick={handleInlineEnableLive}
                className={`shrink-0 px-2 py-0.5 rounded-[4px] text-compact font-bold transition-colors ${
                  confirmEnableLive
                    ? 'bg-[#D4A14B] text-[#141517]'
                    : 'bg-[#1E2025] border border-white/[0.1] text-[#E8EAEE] hover:bg-[#262930]'
                }`}
              >
                {confirmEnableLive ? 'Confirm LIVE?' : 'Enable LIVE'}
              </button>
            )}
          </div>
        )}

        {/* 5b. DOCKED WIDE-SPREAD / GTH WARNING STRIP (static above column header — never occludes price rows) */}
        {!isLadderLockedRo && isWideSpread && (
          <div
            role="status"
            className="shrink-0 px-2.5 py-1 border-b border-[#D4A14B]/30 bg-[#241E14] flex items-center gap-1.5 text-compact text-[#E8C684]"
          >
            <AlertTriangle className="w-3 h-3 text-[#D4A14B] shrink-0" />
            <span className="truncate">
              {isOvernightMarkOnly
                ? 'GTH overnight (NBBO paused) — check limit price'
                : `Wide spread (${(spreadBps / 100).toFixed(1)}%) — check limit price`}
            </span>
          </div>
        )}

        {/* 6. 5-COLUMN VERTICAL PRICE LADDER HEADER */}
        <div
          data-ladder-header="true"
          className="shrink-0 grid items-center overflow-y-auto overflow-x-hidden cockpit-scroll [scrollbar-gutter:stable] border-b border-white/[0.075] bg-[#181A1E] text-compact font-semibold tracking-wider uppercase text-[#858C98] h-6"
          style={{ gridTemplateColumns: LADDER_GRID_COLUMNS }}
        >
          <div className="text-center border-r border-transparent text-[#33B8AB]/90">BUY</div>
          <div className="text-right pr-2 border-r border-transparent text-[#33B8AB]/90">BID</div>
          <div
            data-ladder-header-price="true"
            className={`px-1.5 border-l-2 border-l-transparent border-r border-transparent flex items-center text-[#C6CCD5] ${
              hasPosition ? 'justify-between' : 'justify-center'
            }`}
          >
            <span>PRICE</span>
            {hasPosition && <span className="text-[#858C98]">P&amp;L</span>}
          </div>
          <div className="text-left pl-2 border-r border-transparent text-[#DE6E62]/90">ASK</div>
          <div className="text-center text-[#DE6E62]/90">SELL</div>
        </div>

        {/* ZERO-SHIFT LADDER STAGE: transient banners/gates/offscreen indicators float as absolute overlays so price rows NEVER shift under a stationary cursor */}
        <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
          {(pendingConfirm || movingItem || notice || offscreenAboveCount > 0 || markOffscreenDir === 'above') && (
            <div className="pointer-events-none absolute top-0 inset-x-0 z-20 flex flex-col">
              {pendingConfirm ? (
                <div
                  role="status"
                  data-testid="ladder-confirm-bar"
                  className={`pointer-events-auto px-2.5 py-1.5 border-b flex items-center justify-between gap-2 ${
                    pendingConfirm.resolved.tone === 'emerald'
                      ? 'bg-[#132C29] border-[#26A69A]/50 text-[#A7E6DF]'
                      : pendingConfirm.resolved.tone === 'crimson'
                        ? 'bg-[#321917] border-[#D1594D]/50 text-[#F2BCB6]'
                        : 'bg-[#2B2214] border-[#D4A14B]/50 text-[#E8C684]'
                  }`}
                >
                  <span className="font-mono-num text-compact font-bold truncate">
                    {privacyMode
                      ? redactSensitiveMessage(pendingConfirm.resolved.summary)
                      : pendingConfirm.resolved.summary}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={confirmLocked || busy}
                      onClick={handleConfirmPending}
                      data-testid="ladder-confirm-send-btn"
                      className={`px-2 py-0.5 rounded-[4px] font-mono-num text-compact font-bold transition-colors disabled:opacity-60 ${
                        pendingConfirm.resolved.tone === 'emerald'
                          ? 'bg-[#26A69A] text-[#111214] hover:bg-[#33B8AB]'
                          : pendingConfirm.resolved.tone === 'crimson'
                            ? 'bg-[#D1594D] text-[#FAF0EF] hover:bg-[#DE6E62]'
                            : 'bg-[#D4A14B] text-[#111214] hover:bg-[#E0B366]'
                      }`}
                    >
                      Confirm{' '}
                      <span className={confirmLocked ? 'opacity-60' : 'opacity-100'}>
                        {confirmRemainingSec}s
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setPendingConfirm(null)}
                      className="px-1.5 py-0.5 rounded-[4px] bg-[#1E2025] border border-white/[0.12] text-compact font-semibold text-[#E8EAEE] hover:bg-[#262930]"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : movingItem ? (
                <div
                  role="status"
                  className="pointer-events-auto px-2.5 py-1.5 border-b border-[#D4A14B]/40 bg-[#241E14] flex items-center justify-between gap-2"
                >
                  <div className="flex items-center gap-1.5 min-w-0 text-data text-[#E8C684]">
                    <MoveVertical className="w-3.5 h-3.5 text-[#D4A14B] shrink-0" />
                    <span className="truncate">
                      Moving <strong className="font-mono-num text-[#E8EAEE]">{movingItem.label}</strong> from{' '}
                      <strong className="font-mono-num text-[#E8EAEE]">
                        ${formatSubCentsPlain(movingItem.fromPriceSubCents)}
                      </strong>{' '}
                      — click any price row · Esc
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setMovingItem(null)}
                    className="shrink-0 px-1.5 py-0.5 rounded-[4px] bg-[#1E2025] border border-white/[0.12] text-compact font-semibold text-[#E8EAEE] hover:bg-[#262930]"
                  >
                    Cancel
                  </button>
                </div>
              ) : notice ? (
                <div
                  role="status"
                  className={`pointer-events-auto px-2.5 py-1 border-b text-compact font-medium flex items-center justify-between gap-2 ${
                    notice.tone === 'error'
                      ? 'bg-[#3B1E1C] border-[#D1594D]/40 text-[#F2BCB6]'
                      : 'bg-[#241E14] border-[#D4A14B]/35 text-[#E8C684]'
                  }`}
                >
                  <span className="truncate">
                    {privacyMode ? redactSensitiveMessage(notice.text) : notice.text}
                  </span>
                  <button
                    type="button"
                    onClick={() => setNotice(null)}
                    aria-label="Dismiss notice"
                    className="text-[#E8EAEE]/70 hover:text-[#E8EAEE] shrink-0"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ) : null}

              {offscreenAboveCount > 0 && (
                <button
                  type="button"
                  onClick={() => handleJumpToPrice(nearestOffscreenAbovePrice)}
                  className="pointer-events-auto w-full py-0.5 px-2 bg-[#241E14] border-b border-[#D4A14B]/35 text-compact font-mono-num text-[#E8C684] hover:bg-[#352814] flex items-center justify-center gap-1"
                >
                  <ArrowUp className="w-2.5 h-2.5" />
                  <span>
                    {offscreenAboveCount} active above (${formatSubCentsPlain(nearestOffscreenAbovePrice)})
                  </span>
                </button>
              )}
              {markOffscreenDir === 'above' && roundedMarkSubCents > 0 && (
                <button
                  type="button"
                  data-testid="ladder-recenter-above-pill"
                  onClick={handleCenterLadder}
                  className="pointer-events-auto w-full py-0.5 px-2 bg-[#162726]/95 border-b border-[#26A69A]/45 text-compact font-mono-num text-[#A7E6DF] hover:bg-[#1D3533] flex items-center justify-center gap-1"
                >
                  <ArrowUp className="w-2.5 h-2.5" />
                  <span>Live Mark ${formatSubCentsPlain(roundedMarkSubCents)} · Center</span>
                </button>
              )}
            </div>
          )}

          {/* 5-COLUMN SCROLLABLE PRICE LADDER BODY (delegated handlers + CSS containment) */}
          <div
            ref={ladderScrollRef}
            onWheel={handleUserScrollIntent}
            onTouchMove={handleUserScrollIntent}
            onScroll={handleLadderScroll}
            onMouseEnter={() => {
              setIsHoveringLadder(true);
              handleHoverWarmQuote();
            }}
            onMouseLeave={() => {
              setIsHoveringLadder(false);
              handleRowCellPointerEnd();
              publishLadderHover(null);
            }}
            onDragOver={handleDelegatedDragOver}
            onDragLeave={handleDelegatedDragLeave}
            onDrop={handleDelegatedDrop}
            onPointerDown={handleDelegatedPointerDown}
            onPointerMove={handleDelegatedPointerMove}
            onPointerUp={handleRowCellPointerEnd}
            onPointerCancel={handleRowCellPointerEnd}
            onClick={handleDelegatedClick}
            className="relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden cockpit-scroll [scrollbar-gutter:stable] [contain:layout_style_paint] bg-[#141517] divide-y divide-white/[0.04]"
          >
            {canExpandAbove && (
              <button
                type="button"
                data-testid="ladder-expand-above-btn"
                onClick={handleExpandAbove}
                className="w-full py-1 px-2 bg-[#181A1E] hover:bg-[#202328] text-compact font-mono-num text-[#9AA1AC] hover:text-[#E8EAEE] flex items-center justify-center gap-1 transition-colors"
              >
                <ArrowUp className="w-2.5 h-2.5" />
                <span>Load +{LADDER_EXPAND_STEP_TICKS} rows above (${formatSubCentsPlain(maxLadderPrice)})</span>
              </button>
            )}
            {priceRows.map((rowPrice) => {
              const isMarkRow = roundedMarkSubCents > 0 && rowPrice === roundedMarkSubCents;
              const isAnchorRow = effectiveAnchorSubCents > 0 && rowPrice === effectiveAnchorSubCents;
              const isBidRow = !hasOvernightNbboPause && safeBidSubCents > 0 && rowPrice === safeBidSubCents;
              const isAskRow = !hasOvernightNbboPause && safeAskSubCents > 0 && rowPrice === safeAskSubCents;
              const isLastRow = roundedLastSubCents > 0 && rowPrice === roundedLastSubCents;
              const isAvgRow = hasPosition && roundedAvgCostSubCents > 0 && rowPrice === roundedAvgCostSubCents;

              const { bidHoverPreview, askHoverPreview } = computeLadderHoverBadges({
                rowPrice,
                clickMode,
                isMoving: movingItem !== null,
                positionType: position?.positionType ?? null,
                quantity,
                heldLongQty,
                heldShortQty,
                totalLongQty,
                totalShortQty,
                allowShortOptions,
                roundedMarkSubCents,
                refAskSubCents,
                refBidSubCents,
              });

              const bidDepthPct =
                isBidRow && quote.bidSize && quote.bidSize > 0
                  ? Math.max(18, Math.min(100, Math.round((quote.bidSize / maxBookSize) * 100)))
                  : 0;
              const askDepthPct =
                isAskRow && quote.askSize && quote.askSize > 0
                  ? Math.max(18, Math.min(100, Math.round((quote.askSize / maxBookSize) * 100)))
                  : 0;

              return (
                <TradeLadderRow
                  key={rowPrice}
                  rowPrice={rowPrice}
                  privacyMode={privacyMode}
                  centerRowRef={isAnchorRow ? centerRowRef : undefined}
                  isMarkRow={isMarkRow}
                  isBidRow={isBidRow}
                  isAskRow={isAskRow}
                  isLastRow={isLastRow}
                  isAvgRow={isAvgRow}
                  avgCostSubCents={position?.averageCostPerShareSubCents ?? 0}
                  bidSize={isBidRow ? quote.bidSize : null}
                  askSize={isAskRow ? quote.askSize : null}
                  bidDepthPct={bidDepthPct}
                  askDepthPct={askDepthPct}
                  tickOpenPnlDollars={tickOpenPnlByPrice.get(rowPrice) ?? null}
                  bidHoverPreview={bidHoverPreview}
                  askHoverPreview={askHoverPreview}
                  rowBuyOrders={buyOrdersByPrice.get(rowPrice)}
                  rowSellOrders={sellOrdersByPrice.get(rowPrice)}
                  rowBuyTriggers={buyTriggersByPrice.get(rowPrice)}
                  rowSellTriggers={sellTriggersByPrice.get(rowPrice)}
                  positionQty={position?.quantity ?? 0}
                  isDragTarget={draggingItem !== null && dragOverPrice === rowPrice}
                  isMoveSourceRow={movingItem !== null && movingItem.fromPriceSubCents === rowPrice}
                  isMovingActive={movingItem !== null}
                  movingItemId={movingItem?.id ?? null}
                  isDraggingActive={draggingItem !== null}
                  isLiveMode={isLiveMode}
                  isAccountTradable={isAccountTradable}
                  isFrozenQuotes={isFrozenQuotes}
                  busy={busy}
                  holdingSide={holdingCell?.rowPrice === rowPrice ? holdingCell.side : null}
                  holdingDurationMs={holdingCell?.rowPrice === rowPrice ? holdingCell.durationMs : 160}
                  pendingConfirmSide={
                    pendingConfirm?.resolved.priceSubCents === rowPrice
                      ? pendingConfirm.resolved.side
                      : null
                  }
                  onStartDragItem={handleStartDragItem}
                  onEndDragItem={handleEndDragItem}
                  onToggleMoveItem={handleToggleMoveItem}
                  onCancelSingleOrder={handleStableCancelOrder}
                  onCancelSingleTrigger={handleStableCancelTrigger}
                />
              );
            })}
            {canExpandBelow && (
              <button
                type="button"
                data-testid="ladder-expand-below-btn"
                onClick={handleExpandBelow}
                className="w-full py-1 px-2 bg-[#181A1E] hover:bg-[#202328] text-compact font-mono-num text-[#9AA1AC] hover:text-[#E8EAEE] flex items-center justify-center gap-1 transition-colors"
              >
                <ArrowDown className="w-2.5 h-2.5" />
                <span>
                  Load +{nextExpandBelowCount} {nextExpandBelowCount === 1 ? 'row' : 'rows'} below ($
                  {formatSubCentsPlain(minLadderPrice)})
                </span>
              </button>
            )}
            {offscreenBelowCount > 0 && <div className="h-6 shrink-0" aria-hidden="true" />}
          </div>

          {/* Off-screen orders/triggers & live mark indicators BELOW viewport (floating overlay — zero row shift) */}
          {(offscreenBelowCount > 0 || (markOffscreenDir === 'below' && roundedMarkSubCents > 0)) && (
            <div className="pointer-events-none absolute bottom-0 inset-x-0 z-20 flex flex-col">
              {markOffscreenDir === 'below' && roundedMarkSubCents > 0 && (
                <button
                  type="button"
                  data-testid="ladder-recenter-below-pill"
                  onClick={handleCenterLadder}
                  className="pointer-events-auto w-full py-0.5 px-2 bg-[#162726]/95 border-t border-[#26A69A]/45 text-compact font-mono-num text-[#A7E6DF] hover:bg-[#1D3533] flex items-center justify-center gap-1"
                >
                  <ArrowDown className="w-2.5 h-2.5" />
                  <span>Live Mark ${formatSubCentsPlain(roundedMarkSubCents)} · Center</span>
                </button>
              )}
              {offscreenBelowCount > 0 && (
                <button
                  type="button"
                  onClick={() => handleJumpToPrice(nearestOffscreenBelowPrice)}
                  className="pointer-events-auto w-full py-0.5 px-2 bg-[#241E14] border-t border-[#D4A14B]/35 text-compact font-mono-num text-[#E8C684] hover:bg-[#352814] flex items-center justify-center gap-1"
                >
                  <ArrowDown className="w-2.5 h-2.5" />
                  <span>
                    {offscreenBelowCount} active below (${formatSubCentsPlain(nearestOffscreenBelowPrice)})
                  </span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* COLLAPSIBLE UNDERLYING LEVEL 2 ORDER BOOK DRAWER (on-demand — zero overhead when collapsed) */}
        <div className="shrink-0 border-t border-white/[0.075] bg-[#141517]">
          <button
            type="button"
            data-testid="ladder-l2-toggle-btn"
            aria-expanded={l2Expanded}
            onClick={() => setL2Expanded((v) => !v)}
            className="w-full px-2.5 py-1 flex items-center justify-between gap-2 text-compact hover:bg-white/[0.03] transition-colors"
          >
            <span className="inline-flex items-center gap-1.5 font-sans uppercase tracking-wider text-[#9AA1AC] font-semibold">
              <Layers className="w-3 h-3 text-[#26A69A]" />
              <span>{quote.symbol} Level 2 Book</span>
              {l2Expanded && l2Book && (l2Book.bids.length > 0 || l2Book.asks.length > 0) && (() => {
                const totalBid = l2Book.bids.slice(0, 5).reduce((s, b) => s + b.quantity, 0);
                const totalAsk = l2Book.asks.slice(0, 5).reduce((s, a) => s + a.quantity, 0);
                const denom = totalBid + totalAsk;
                if (denom <= 0) return null;
                const bidPct = Math.round((totalBid / denom) * 100);
                return (
                  <span
                    className={`font-mono-num normal-case tracking-normal px-1 py-px rounded text-2xs font-semibold ${
                      bidPct >= 55
                        ? 'bg-[#26A69A]/15 text-[#4DC4B8]'
                        : bidPct <= 45
                          ? 'bg-[#D1594D]/15 text-[#E88A80]'
                          : 'bg-white/[0.06] text-[#9AA1AC]'
                    }`}
                  >
                    Bid {bidPct}% / Ask {100 - bidPct}%
                  </span>
                );
              })()}
            </span>
            {l2Expanded ? (
              <ChevronDown className="w-3.5 h-3.5 text-[#858C98] shrink-0" />
            ) : (
              <ChevronUp className="w-3.5 h-3.5 text-[#858C98] shrink-0" />
            )}
          </button>

          {l2Expanded && (
            <div
              data-testid="ladder-l2-book-panel"
              className="border-t border-white/[0.06] px-2.5 py-1.5 font-mono-num text-compact bg-[#121316]"
            >
              {l2Loading && !l2Book ? (
                <div className="text-center py-2 text-[#858C98]">Loading {quote.symbol} Level 2…</div>
              ) : !l2Book || (l2Book.bids.length === 0 && l2Book.asks.length === 0) ? (
                <div className="text-center py-2 text-[#858C98]">No Level 2 depth available</div>
              ) : (() => {
                const bids = l2Book.bids.slice(0, 6);
                const asks = l2Book.asks.slice(0, 6);
                const maxQty = Math.max(
                  1,
                  ...bids.map((b) => b.quantity),
                  ...asks.map((a) => a.quantity),
                );
                const rows = Math.max(bids.length, asks.length);
                return (
                  <div className="space-y-0.5">
                    <div className="grid grid-cols-2 gap-2 text-2xs uppercase text-[#7D8492] pb-0.5">
                      <div className="flex justify-between">
                        <span>Bid Sz</span>
                        <span>Bid</span>
                      </div>
                      <div className="flex justify-between">
                        <span>Ask</span>
                        <span>Ask Sz</span>
                      </div>
                    </div>
                    {Array.from({ length: rows }).map((_, i) => {
                      const b = bids[i];
                      const a = asks[i];
                      return (
                        <div key={i} className="grid grid-cols-2 gap-2 tabular-nums">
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
                              {b ? b.quantity.toLocaleString('en-US') : '—'}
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
                              {a ? a.quantity.toLocaleString('en-US') : '—'}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          )}
        </div>

        {/* COMPACT FOOTER STATUS LINE + ALWAYS-ACCESSIBLE RANGE EXPAND CONTROLS */}
        <div className="shrink-0 px-2.5 py-1 border-t border-white/[0.075] bg-[#181A1E] flex items-center justify-between gap-1.5 text-compact font-mono-num text-[#858C98]">
          <span className="inline-flex items-center gap-1 min-w-0 truncate">
            <Zap className="w-2.5 h-2.5 text-[#D4A14B] shrink-0" />
            <span className="truncate">
              {isOvernightStaleRth
                ? `Stale RTH Close $${formatSubCentsPlain(roundedMarkSubCents)} · Exec blocked`
                : isOvernightMarkOnly
                  ? `${GTH_MARK_BADGE_LABEL} Mark $${formatSubCentsPlain(roundedMarkSubCents)} · NBBO paused`
                  : `Bid $${formatSubCentsPlain(safeBidSubCents)} · Ask $${formatSubCentsPlain(safeAskSubCents)}`}
            </span>
          </span>
          <div className="inline-flex items-center gap-1 shrink-0">
            {canExpandAbove && (
              <button
                type="button"
                data-testid="ladder-footer-expand-above-btn"
                onClick={handleExpandAbove}
                title={`Add +${LADDER_EXPAND_STEP_TICKS} rows above $${formatSubCentsPlain(maxLadderPrice)}`}
                className="px-1 py-px rounded-[3px] bg-white/[0.04] hover:bg-[#202328] border border-white/[0.08] text-[#9AA1AC] hover:text-[#E8EAEE] inline-flex items-center gap-0.5 transition-colors"
              >
                <ArrowUp className="w-2.5 h-2.5" />
                <span>+{LADDER_EXPAND_STEP_TICKS}</span>
              </button>
            )}
            {canExpandBelow && (
              <button
                type="button"
                data-testid="ladder-footer-expand-below-btn"
                onClick={handleExpandBelow}
                title={`Add +${nextExpandBelowCount} rows below $${formatSubCentsPlain(minLadderPrice)}`}
                className="px-1 py-px rounded-[3px] bg-white/[0.04] hover:bg-[#202328] border border-white/[0.08] text-[#9AA1AC] hover:text-[#E8EAEE] inline-flex items-center gap-0.5 transition-colors"
              >
                <ArrowDown className="w-2.5 h-2.5" />
                <span>+{nextExpandBelowCount}</span>
              </button>
            )}
            <span className="ml-0.5">
              Tick ${formatSubCentsPlain(getTickForPrice(Math.max(minTickFloor, roundedMarkSubCents), minTicks))}
            </span>
          </div>
        </div>
      </section>
    );
  },
  (prev, next) => {
    const prevActive = prev.isActive ?? true;
    const nextActive = next.isActive ?? true;
    if (!prevActive && !nextActive) return true;
    if (prevActive !== nextActive) return false;
    if (
      prev.quote !== next.quote ||
      prev.siblingQuote !== next.siblingQuote ||
      prev.position !== next.position ||
      prev.quantity !== next.quantity ||
      prev.safetyMode !== next.safetyMode ||
      prev.isLiveMode !== next.isLiveMode ||
      prev.isFrozenQuotes !== next.isFrozenQuotes ||
      prev.smartFastPace !== next.smartFastPace ||
      prev.smartFallbackToMarket !== next.smartFallbackToMarket ||
      prev.onChangeQuantity !== next.onChangeQuantity ||
      prev.onFlipCallPut !== next.onFlipCallPut ||
      prev.onSubmitOrder !== next.onSubmitOrder ||
      prev.onWalkOrder !== next.onWalkOrder ||
      prev.onCancelOrder !== next.onCancelOrder ||
      prev.onFlattenPosition !== next.onFlattenPosition ||
      prev.onCreatePriceTrigger !== next.onCreatePriceTrigger ||
      prev.onCancelPriceTrigger !== next.onCancelPriceTrigger ||
      prev.onMovePriceTrigger !== next.onMovePriceTrigger ||
      prev.onToggleTradingMode !== next.onToggleTradingMode ||
      prev.onSwitchToChain !== next.onSwitchToChain ||
      prev.onCloseBlade !== next.onCloseBlade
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
      prev.snapshot.isSimServer === next.snapshot.isSimServer &&
      prev.snapshot.brokerOrders === next.snapshot.brokerOrders &&
      prev.snapshot.priceTriggers === next.snapshot.priceTriggers &&
      Math.floor((prev.snapshot.serverNowMs ?? 0) / 60_000) ===
        Math.floor((next.snapshot.serverNowMs ?? 0) / 60_000)
    );
  },
);

TradeLadder.displayName = 'TradeLadder';
