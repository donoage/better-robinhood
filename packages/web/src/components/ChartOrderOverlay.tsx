import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  getTickForPrice,
  parseDecimalToSubCents,
  PENNY_MIN_TICKS,
  resolveIndexQuoteSymbol,
  resolveOptionSessionRouting,
  SUBCENTS_PER_DOLLAR,
  type BrokerOrder,
  type CockpitSnapshot,
  type CreatePriceTriggerRequest,
  type EquityBrokerOrder,
  type EquityMarketSessionState,
  type EquityOrderIntentInput,
  type EquityPosition,
  type MinTicks,
  type OptionContractQuote,
  type OptionPosition,
  type PriceTrigger,
  type SingleLegOrderIntent,
  type TriggerCondition,
  type TriggerExitStyle,
} from '@better-robinhood/shared';
import type { IChartApi, ISeriesApi, MouseEventParams, Time } from 'lightweight-charts';
import {
  AlertTriangle,
  GripVertical,
  Loader2,
  Lock,
  Minus,
  Plus,
  ShieldAlert,
  X,
  Zap,
} from 'lucide-react';
import type { ExecutionSafetyMode } from '../hooks/useHoldAction';
import {
  buildChartOrderItems,
  computeOcoBracketMetrics,
  computeProjectedPnl,
  floorShareQty,
  getChartActionBlockReason,
  isCashIndexSymbol,
  isEquitySessionOutsideRth,
  isValidTriggerMoveSide,
  resolveEquityChartMarketHours,
  resolvePillCollisions,
  resolveSmartChartActions,
  snapChartPriceSubCents,
  stepChartPriceSubCents,
  type ChartOrderActionId,
  type ChartOrderKind,
  type ChartOrderOverlayItem,
  type ChartTradeTarget,
  type PositionedOverlayItem,
} from '../lib/chartOrderOverlay';
import { getExecutionBoundaryBlock } from '../lib/executionGuards';
import { PRIVACY_MASK_QTY, usePrivacyMode } from '../state/privacyMode';
import { formatContractLabel, generateUuidV4 } from '../utils/format';
import { HoldConfirmButton, type HoldButtonTone } from './HoldConfirmButton';

export interface ChartTradeContext {
  chartKind: ChartOrderKind;
  symbol: string;
  optionId?: string | null;
  accountNumber: string | null;
  isAccountTradable: boolean;
  safetyMode: ExecutionSafetyMode;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  equityMarketSession?: EquityMarketSessionState | null;
  preferredTarget?: ChartTradeTarget | null;
  equityPosition?: EquityPosition | null;
  optionPosition?: OptionPosition | null;
  allOptionPositions?: readonly OptionPosition[];
  optionQuote?: OptionContractQuote | null;
  workingOptionOrders?: readonly BrokerOrder[];
  workingEquityOrders?: readonly EquityBrokerOrder[];
  priceTriggers?: readonly PriceTrigger[];
  onSubmitOrder?: (refId: string, intent: SingleLegOrderIntent) => Promise<boolean>;
  onWalkOrder?: (
    order: BrokerOrder,
    newLimitPriceSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelOrder?: (brokerOrderId: string) => Promise<void>;
  onSubmitEquityOrder?: (refId: string, intent: EquityOrderIntentInput) => Promise<boolean>;
  onWalkEquityOrder?: (
    brokerOrderId: string,
    newLimitPriceSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelEquityOrder?: (brokerOrderId: string) => Promise<void>;
  onCreatePriceTrigger?: (req: CreatePriceTriggerRequest) => Promise<void>;
  onMovePriceTrigger?: (triggerId: string, newTargetSubCents: number) => Promise<void>;
  onCancelPriceTrigger?: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
  onToggleTradingMode?: (mode: 'READ_ONLY' | 'LIVE') => Promise<void>;
}

export interface ChartOrderOverlayProps {
  chartRef: React.MutableRefObject<IChartApi | null>;
  chartReadyNonce: number;
  chartStyle?: 'candles' | 'area';
  disableShiftClick?: boolean;
  getPriceSeries: () => ISeriesApi<'Candlestick'> | ISeriesApi<'Area'> | null;
  containerRef: React.MutableRefObject<HTMLDivElement | null>;
  barsLength: number;
  liveSpotSubCents: number | null;
  isPaper: boolean;
  pickMode: boolean;
  onPickModeChange: (next: boolean) => void;
  context: ChartTradeContext;
}

interface PopoverDraftState {
  anchorClientX: number;
  anchorClientY: number;
  target: ChartTradeTarget;
  selectedOptionId: string | null;
  action: ChartOrderActionId;
  priceInput: string;
  limitPriceInput: string;
  limitManuallyEdited: boolean;
  tpPriceInput: string;
  slPriceInput: string;
  qtyInput: string;
  tif: 'gfd' | 'gtc';
  stopVia: 'broker' | 'trigger';
  stopLimitSide: 'buy' | 'sell';
  exitStyle: TriggerExitStyle;
  exitPercent: 25 | 50 | 75 | 100;
  ackCollarOverride: boolean;
}

interface ActiveDragState {
  item: ChartOrderOverlayItem;
  startClientY: number;
  currentY: number;
  snappedSubCents: number;
  valid: boolean;
  invalidReason?: string;
}

function subCentsToText(sc: number): string {
  if (sc > 0 && sc < SUBCENTS_PER_DOLLAR) {
    return (sc / SUBCENTS_PER_DOLLAR).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  }
  return (sc / SUBCENTS_PER_DOLLAR).toFixed(2);
}

function parseInputSubCents(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const sc = parseDecimalToSubCents(trimmed);
    return sc > 0 ? sc : null;
  } catch {
    return null;
  }
}

function formatPnlCompact(dollars: number | null, privacyMode: boolean): string | null {
  if (dollars === null || !Number.isFinite(dollars)) return null;
  if (privacyMode) return dollars >= 0 ? '+$•••' : '-$•••';
  const abs = Math.abs(dollars);
  const sign = dollars >= 0 ? '+' : '-';
  if (abs >= 1000) return `${sign}$${(abs / 1000).toFixed(1)}k`;
  return `${sign}$${abs.toFixed(abs < 10 ? 2 : 0)}`;
}

function toneToHoldTone(tone: 'bull' | 'bear' | 'warn'): HoldButtonTone {
  if (tone === 'bull') return 'emerald';
  if (tone === 'bear') return 'crimson';
  return 'amber';
}

function computeAutoStopLimitSubCents(
  stopSubCents: number,
  side: 'buy' | 'sell',
  chartKind: ChartOrderKind,
  minTicks?: MinTicks | null,
): number {
  const tick =
    chartKind === 'option_contract'
      ? getTickForPrice(stopSubCents, minTicks ?? PENNY_MIN_TICKS)
      : 100;
  const offset = Math.max(tick, Math.round(stopSubCents * 0.002));
  return Math.max(
    tick,
    snapChartPriceSubCents(
      (stopSubCents + (side === 'sell' ? -offset : offset)) / SUBCENTS_PER_DOLLAR,
      { chartKind, minTicks },
    ),
  );
}

function computeDefaultOcoPrices(params: {
  target: ChartTradeTarget;
  chartKind: ChartOrderKind;
  refSpot: number;
  optionPosition?: OptionPosition | null;
  minTicks?: MinTicks | null;
}): { defaultTp: number; defaultSl: number } {
  const { target, chartKind, refSpot, optionPosition, minTicks } = params;
  const isOption = target === 'option';
  const isShortOpt = isOption && optionPosition?.positionType === 'short';
  const bullishOpt =
    !isOption || chartKind === 'option_contract'
      ? !isShortOpt
      : !optionPosition ||
        (optionPosition.positionType === 'long' && optionPosition.optionType === 'call') ||
        (optionPosition.positionType === 'short' && optionPosition.optionType === 'put');

  const tpMult =
    chartKind === 'option_contract' ? (isShortOpt ? 0.6 : 1.5) : bullishOpt ? 1.02 : 0.98;
  const slMult =
    chartKind === 'option_contract' ? (isShortOpt ? 1.3 : 0.75) : bullishOpt ? 0.985 : 1.015;
  const defaultTp = snapChartPriceSubCents((refSpot * tpMult) / SUBCENTS_PER_DOLLAR, {
    chartKind,
    minTicks,
  });
  const defaultSl = snapChartPriceSubCents((refSpot * slMult) / SUBCENTS_PER_DOLLAR, {
    chartKind,
    minTicks,
  });
  return { defaultTp, defaultSl };
}

function toBoundarySnapshot(ctx: ChartTradeContext): CockpitSnapshot {
  return {
    activeAccountNumber: ctx.accountNumber,
    policy: { mode: ctx.isLiveMode ? 'LIVE' : 'READ_ONLY' },
    accounts: ctx.accountNumber
      ? [{ accountNumber: ctx.accountNumber, agenticAllowed: ctx.isAccountTradable }]
      : [],
  } as unknown as CockpitSnapshot;
}

function isItemOvernightStaleRth(
  item: ChartOrderOverlayItem,
  ctx: ChartTradeContext,
): boolean {
  if (item.assetClass !== 'option') return false;
  const optId =
    item.trigger?.optionId ?? item.brokerOrder?.legs[0]?.optionId ?? ctx.optionId ?? null;
  if (
    ctx.optionQuote &&
    (!optId || ctx.optionQuote.optionId === optId) &&
    ctx.optionQuote.overnightStaleRth
  ) {
    return true;
  }
  if (
    ctx.optionPosition &&
    (!optId || ctx.optionPosition.optionId === optId) &&
    ctx.optionPosition.overnightStaleRth
  ) {
    return true;
  }
  if (optId && ctx.allOptionPositions) {
    for (const pos of ctx.allOptionPositions) {
      if (
        pos.optionId === optId &&
        (!ctx.accountNumber || pos.accountNumber === ctx.accountNumber) &&
        pos.overnightStaleRth
      ) {
        return true;
      }
    }
  }
  return false;
}

const MIN_QUICK_ADD_WIDTH_PX = 220;

export const ChartOrderOverlay: React.FC<ChartOrderOverlayProps> = ({
  chartRef,
  chartReadyNonce,
  chartStyle = 'candles',
  disableShiftClick = false,
  getPriceSeries,
  containerRef,
  barsLength,
  liveSpotSubCents,
  isPaper,
  pickMode,
  onPickModeChange,
  context,
}) => {
  const privacyMode = usePrivacyMode();
  const [paneBounds, setPaneBounds] = useState<{
    top: number;
    height: number;
    width: number;
    rightAxisWidth: number;
  }>({ top: 0, height: 0, width: 0, rightAxisWidth: 56 });
  const [positionedItems, setPositionedItems] = useState<PositionedOverlayItem[]>([]);
  const [popover, setPopover] = useState<PopoverDraftState | null>(null);
  const [dragState, setDragState] = useState<ActiveDragState | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Imperative refs for zero-rerender 60fps right-axis `+` button tracking
  const quickAddBtnRef = useRef<HTMLButtonElement | null>(null);
  const quickAddPriceLabelRef = useRef<HTMLSpanElement | null>(null);
  const quickAddHoveredRef = useRef<boolean>(false);
  const hoverPriceSubCentsRef = useRef<number | null>(null);
  const hoverLocalYRef = useRef<number>(0);

  const isQuickAddHovered = useCallback((): boolean => {
    if (quickAddHoveredRef.current) return true;
    const btn = quickAddBtnRef.current;
    if (!btn) return false;
    try {
      return btn.matches(':hover');
    } catch {
      return false;
    }
  }, []);

  const showQuickAdd = useCallback((localY: number, snappedSubCents: number) => {
    hoverPriceSubCentsRef.current = snappedSubCents;
    hoverLocalYRef.current = localY;
    if (quickAddBtnRef.current) {
      quickAddBtnRef.current.style.transform = `translate3d(0, ${Math.round(localY - 11)}px, 0)`;
      quickAddBtnRef.current.dataset.visible = 'true';
    }
    if (quickAddPriceLabelRef.current) {
      quickAddPriceLabelRef.current.textContent = `$${subCentsToText(snappedSubCents)}`;
    }
  }, []);

  const hideQuickAdd = useCallback(() => {
    quickAddHoveredRef.current = false;
    hoverPriceSubCentsRef.current = null;
    if (quickAddBtnRef.current) {
      quickAddBtnRef.current.dataset.visible = 'false';
    }
  }, []);
  const syncRafRef = useRef<number | null>(null);
  const popoverElRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const dragRef = useRef<ActiveDragState | null>(null);
  dragRef.current = dragState;
  const pickModeRef = useRef(pickMode);
  pickModeRef.current = pickMode;
  const onPickModeChangeRef = useRef(onPickModeChange);
  onPickModeChangeRef.current = onPickModeChange;
  const contextRef = useRef(context);
  contextRef.current = context;
  const liveSpotRef = useRef(liveSpotSubCents);
  liveSpotRef.current = liveSpotSubCents;
  const paneBoundsRef = useRef(paneBounds);
  const positionedItemsRef = useRef<PositionedOverlayItem[]>(positionedItems);
  positionedItemsRef.current = positionedItems;
  paneBoundsRef.current = paneBounds;

  const minTicks =
    context.chartKind === 'option_contract'
      ? (context.optionQuote?.minTicks ?? context.optionPosition?.minTicks ?? PENNY_MIN_TICKS)
      : null;

  const formatQty = useCallback(
    (q: number) => {
      if (privacyMode) return PRIVACY_MASK_QTY;
      return Number.isInteger(q) ? String(q) : q.toFixed(2).replace(/\.?0+$/, '');
    },
    [privacyMode],
  );

  const items = useMemo(
    () =>
      buildChartOrderItems({
        chartKind: context.chartKind,
        symbol: context.symbol,
        optionId: context.optionId,
        accountNumber: context.accountNumber,
        liveSpotSubCents,
        equityPosition: context.equityPosition,
        optionPosition: context.optionPosition,
        allOptionPositions: context.allOptionPositions,
        workingOptionOrders: context.workingOptionOrders,
        workingEquityOrders: context.workingEquityOrders,
        priceTriggers: context.priceTriggers,
        formatQty,
      }),
    [
      context.chartKind,
      context.symbol,
      context.optionId,
      context.accountNumber,
      liveSpotSubCents,
      context.equityPosition,
      context.optionPosition,
      context.allOptionPositions,
      context.workingOptionOrders,
      context.workingEquityOrders,
      context.priceTriggers,
      formatQty,
    ],
  );

  const itemsRef = useRef(items);
  itemsRef.current = items;

  const measurePane0 = useCallback(() => {
    const container = containerRef.current;
    const chart = chartRef.current;
    if (!container || !chart) return null;
    const rootRect = container.getBoundingClientRect();
    if (rootRect.width <= 0 || rootRect.height <= 0) return null;

    let top = 0;
    let height = rootRect.height;
    try {
      const pane0El = chart.panes?.()[0]?.getHTMLElement?.();
      if (pane0El) {
        const pRect = pane0El.getBoundingClientRect();
        if (pRect.height > 0) {
          top = Math.max(0, Math.round(pRect.top - rootRect.top));
          height = Math.round(pRect.height);
        }
      }
    } catch {
      // fall back to full container rect
    }

    let rightAxisWidth = 56;
    try {
      const w = chart.priceScale('right').width();
      if (Number.isFinite(w) && w > 24 && w < 140) {
        rightAxisWidth = Math.round(w);
      }
    } catch {
      // keep default
    }

    return { top, height, width: Math.round(rootRect.width), rightAxisWidth };
  }, [chartRef, containerRef]);

  const recomputePositions = useCallback(() => {
    const series = getPriceSeries();
    const bounds = measurePane0();
    if (!series || !bounds || bounds.height <= 0) {
      setPositionedItems((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    const prevBounds = paneBoundsRef.current;
    if (
      prevBounds.top !== bounds.top ||
      prevBounds.height !== bounds.height ||
      prevBounds.width !== bounds.width ||
      prevBounds.rightAxisWidth !== bounds.rightAxisWidth
    ) {
      paneBoundsRef.current = bounds;
      setPaneBounds(bounds);
    }

    if (bounds.width < MIN_QUICK_ADD_WIDTH_PX) {
      hideQuickAdd();
    }

    const raw: Array<{ item: ChartOrderOverlayItem; anchorY: number }> = [];
    for (const item of itemsRef.current) {
      const coord = series.priceToCoordinate(item.priceSubCents / SUBCENTS_PER_DOLLAR);
      if (coord === null || !Number.isFinite(coord)) continue;
      raw.push({ item, anchorY: coord });
    }
    const next = resolvePillCollisions(raw, bounds.height, 22, 3);
    setPositionedItems((prev) => {
      if (
        prev.length === next.length &&
        prev.every(
          (entry, idx) =>
            entry.item === next[idx]?.item &&
            entry.anchorY === next[idx]?.anchorY &&
            entry.pillY === next[idx]?.pillY,
        )
      ) {
        return prev;
      }
      return next;
    });
  }, [getPriceSeries, hideQuickAdd, measurePane0]);

  const scheduleRecompute = useCallback(() => {
    if (syncRafRef.current !== null) return;
    syncRafRef.current = window.requestAnimationFrame(() => {
      syncRafRef.current = null;
      recomputePositions();
    });
  }, [recomputePositions]);

  // Open frosted order/stop popover at a specific chart price & screen coordinate
  const openPopoverAtPrice = useCallback(
    (priceSubCents: number, clientX: number, clientY: number) => {
      const ctx = contextRef.current;
      const spot = liveSpotRef.current;
      const plan = resolveSmartChartActions({
        chartKind: ctx.chartKind,
        symbol: ctx.symbol,
        targetSubCents: priceSubCents,
        spotSubCents: spot,
        equityPosition: ctx.equityPosition,
        optionPosition: ctx.optionPosition,
        optionQuote: ctx.optionQuote,
        preferredTarget: ctx.preferredTarget,
      });

      const outsideRth = isEquitySessionOutsideRth(ctx.equityMarketSession);
      const isOption = plan.defaultTarget === 'option';
      const optAvail = ctx.optionPosition
        ? (ctx.optionPosition.availableQty ?? ctx.optionPosition.quantity)
        : 0;
      const optFallbackQty = optAvail > 0 ? optAvail : (ctx.optionPosition?.quantity ?? 1);
      const eqAvail = ctx.equityPosition
        ? (ctx.equityPosition.availableQty ?? ctx.equityPosition.quantity)
        : 0;
      const eqRawQty = eqAvail > 0 ? eqAvail : (ctx.equityPosition?.quantity ?? 0);
      const eqDefaultQty =
        eqRawQty > 0
          ? outsideRth
            ? Math.max(1, Math.floor(eqRawQty))
            : floorShareQty(eqRawQty)
          : 10;
      const defaultQty = isOption
        ? String(Math.max(1, Math.round(optFallbackQty)))
        : String(eqDefaultQty);

      const hasShares = Boolean(ctx.equityPosition && ctx.equityPosition.quantity > 0);
      const defaultStopLimitSide: 'buy' | 'sell' =
        hasShares && (!spot || priceSubCents <= spot) ? 'sell' : 'buy';

      const tick =
        ctx.chartKind === 'option_contract'
          ? getTickForPrice(
              priceSubCents,
              ctx.optionQuote?.minTicks ?? ctx.optionPosition?.minTicks ?? PENNY_MIN_TICKS,
            )
          : 100;
      const limitOffset = Math.max(tick, Math.round(priceSubCents * 0.002));
      const defaultLimitForStop = Math.max(
        tick,
        snapChartPriceSubCents(
          (priceSubCents + (defaultStopLimitSide === 'sell' ? -limitOffset : limitOffset)) /
            SUBCENTS_PER_DOLLAR,
          { chartKind: ctx.chartKind, minTicks: ctx.optionQuote?.minTicks ?? ctx.optionPosition?.minTicks },
        ),
      );

      const refSpot = spot && spot > 0 ? spot : priceSubCents;
      const { defaultTp, defaultSl } = computeDefaultOcoPrices({
        target: plan.defaultTarget,
        chartKind: ctx.chartKind,
        refSpot,
        optionPosition: ctx.optionPosition,
        minTicks: ctx.optionQuote?.minTicks ?? ctx.optionPosition?.minTicks,
      });

      setFormError(null);
      setPopover({
        anchorClientX: clientX,
        anchorClientY: clientY,
        target: plan.defaultTarget,
        selectedOptionId: ctx.optionPosition?.optionId ?? ctx.optionId ?? null,
        action: plan.defaultAction,
        priceInput: subCentsToText(priceSubCents),
        limitPriceInput: subCentsToText(defaultLimitForStop),
        limitManuallyEdited: false,
        tpPriceInput: subCentsToText(
          plan.defaultAction === 'TAKE_PROFIT' ? priceSubCents : defaultTp,
        ),
        slPriceInput: subCentsToText(
          plan.defaultAction === 'STOP_LOSS' ? priceSubCents : defaultSl,
        ),
        qtyInput: defaultQty,
        tif: 'gfd',
        stopVia: outsideRth ? 'trigger' : 'broker',
        stopLimitSide: defaultStopLimitSide,
        exitStyle: 'SMART',
        exitPercent: 100,
        ackCollarOverride: false,
      });
      if (pickModeRef.current) {
        onPickModeChangeRef.current(false);
      }
    },
    [],
  );

  // Sync pill positions when items, bars, chartStyle (Candles/Area), or live spot change
  useEffect(() => {
    scheduleRecompute();
  }, [items, barsLength, chartStyle, liveSpotSubCents, scheduleRecompute]);

  // Zero-bar fallback: if user clicks `+ Order` on a 0DTE/after-hours chart with 0 bars,
  // open the popover immediately at liveSpotSubCents instead of silently dead-clicking.
  useEffect(() => {
    if (!pickMode || barsLength > 0) return;
    const spot = liveSpotRef.current;
    const container = containerRef.current;
    if (!spot || spot <= 0 || !container) return;
    const rect = container.getBoundingClientRect();
    openPopoverAtPrice(spot, rect.right - 40, rect.top + Math.round(rect.height * 0.45));
  }, [pickMode, barsLength, containerRef, openPopoverAtPrice]);

  // Subscribe to chart range/crosshair/resize + right-click & Shift+Click on Pane 0
  useEffect(() => {
    const chart = chartRef.current;
    const container = containerRef.current;
    if (!chart || !container) return;

    const onVisibleRange = () => scheduleRecompute();
    const onCrosshair = (param: MouseEventParams<Time>) => {
      const series = getPriceSeries();
      const bounds = paneBoundsRef.current;
      if (dragRef.current || bounds.width < MIN_QUICK_ADD_WIDTH_PX) {
        hideQuickAdd();
        return;
      }
      // Lightweight Charts clears the crosshair (`point === undefined`) the
      // moment the pointer moves from the canvas onto the floating `+` button
      // sibling. Keep the button visible and locked to its hovered price while
      // the pointer is over it so hovering/clicking never flickers.
      if (isQuickAddHovered()) {
        return;
      }
      // Only show the floating `+` button for real user pointer events on THIS chart,
      // never for programmatic synced-crosshair broadcasts from sibling tiles or narrow quad-grid tiles.
      if (!series || !param.point || param.sourceEvent === undefined) {
        hideQuickAdd();
        return;
      }
      const y = param.point.y;
      if (!Number.isFinite(y) || y < 8 || y > bounds.height - 8) {
        hideQuickAdd();
        return;
      }
      // Do not paint the floating `+ $price` pill on top of an existing order/stop
      // pill's `×` cancel button at the same vertical lane.
      if (positionedItemsRef.current.some((entry) => Math.abs(entry.pillY - y) < 16)) {
        hideQuickAdd();
        return;
      }
      const rawPrice = series.coordinateToPrice(y);
      if (rawPrice === null || !Number.isFinite(rawPrice) || rawPrice <= 0) {
        hideQuickAdd();
        return;
      }
      const ctx = contextRef.current;
      const snapped = snapChartPriceSubCents(rawPrice, {
        chartKind: ctx.chartKind,
        minTicks: ctx.optionQuote?.minTicks ?? ctx.optionPosition?.minTicks,
      });
      showQuickAdd(y, snapped);
    };

    const onShiftPointerDown = (e: PointerEvent) => {
      if (disableShiftClick) return;
      if (e.button !== 0 || !e.shiftKey || e.defaultPrevented) return;
      if (
        e.target instanceof Element &&
        e.target.closest('button, input, select, textarea, a, [role="button"], [role="dialog"]')
      ) {
        return;
      }
      const series = getPriceSeries();
      const bounds = measurePane0() ?? paneBoundsRef.current;
      if (!series || bounds.height <= 0) return;
      const rect = container.getBoundingClientRect();
      const localY = e.clientY - (rect.top + bounds.top);
      const localX = e.clientX - rect.left;
      if (localY < 0 || localY > bounds.height || localX > bounds.width - bounds.rightAxisWidth) {
        return;
      }
      const rawPrice = series.coordinateToPrice(localY);
      if (rawPrice === null || !Number.isFinite(rawPrice) || rawPrice <= 0) return;
      e.preventDefault();
      e.stopPropagation();
      const ctx = contextRef.current;
      const snapped = snapChartPriceSubCents(rawPrice, {
        chartKind: ctx.chartKind,
        minTicks: ctx.optionQuote?.minTicks ?? ctx.optionPosition?.minTicks,
      });
      openPopoverAtPrice(snapped, e.clientX, e.clientY);
    };

    const onContextMenu = (e: MouseEvent) => {
      const series = getPriceSeries();
      const bounds = measurePane0() ?? paneBoundsRef.current;
      if (!series || bounds.height <= 0) return;
      const rect = container.getBoundingClientRect();
      const localY = e.clientY - (rect.top + bounds.top);
      const localX = e.clientX - rect.left;
      if (localY < 0 || localY > bounds.height || localX > bounds.width - bounds.rightAxisWidth) {
        return;
      }
      const rawPrice = series.coordinateToPrice(localY);
      if (rawPrice === null || !Number.isFinite(rawPrice) || rawPrice <= 0) return;
      e.preventDefault();
      e.stopPropagation();
      const ctx = contextRef.current;
      const snapped = snapChartPriceSubCents(rawPrice, {
        chartKind: ctx.chartKind,
        minTicks: ctx.optionQuote?.minTicks ?? ctx.optionPosition?.minTicks,
      });
      openPopoverAtPrice(snapped, e.clientX, e.clientY);
    };

    const onPointerMoveAxis = () => scheduleRecompute();
    const onWheel = () => scheduleRecompute();
    const onContainerPointerLeave = (e: PointerEvent) => {
      if (e.relatedTarget instanceof Node && quickAddBtnRef.current?.contains(e.relatedTarget)) {
        // Set synchronously before Lightweight Charts' canvas `mouseleave`
        // triggers `onCrosshair({ point: undefined })` on the same transition.
        quickAddHoveredRef.current = true;
        return;
      }
      hideQuickAdd();
    };

    chart.timeScale().subscribeVisibleLogicalRangeChange(onVisibleRange);
    chart.subscribeCrosshairMove(onCrosshair);
    container.addEventListener('pointerdown', onShiftPointerDown, true);
    container.addEventListener('contextmenu', onContextMenu);
    container.addEventListener('wheel', onWheel, { passive: true });
    container.addEventListener('pointerup', onPointerMoveAxis, { passive: true });
    container.addEventListener('pointerleave', onContainerPointerLeave, { passive: true });

    const resizeObs =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => scheduleRecompute())
        : null;
    resizeObs?.observe(container);

    scheduleRecompute();

    return () => {
      if (syncRafRef.current !== null) {
        window.cancelAnimationFrame(syncRafRef.current);
        syncRafRef.current = null;
      }
      try {
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(onVisibleRange);
        chart.unsubscribeCrosshairMove(onCrosshair);
      } catch {
        // ignore if chart already disposed
      }
      container.removeEventListener('pointerdown', onShiftPointerDown, true);
      container.removeEventListener('contextmenu', onContextMenu);
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('pointerup', onPointerMoveAxis);
      container.removeEventListener('pointerleave', onContainerPointerLeave);
      resizeObs?.disconnect();
    };
  }, [
    chartRef,
    chartReadyNonce,
    containerRef,
    disableShiftClick,
    getPriceSeries,
    hideQuickAdd,
    isQuickAddHovered,
    measurePane0,
    openPopoverAtPrice,
    scheduleRecompute,
    showQuickAdd,
  ]);

  // Exit pick mode on Escape even when no popover is open (ensures ChartCanvas/tiles never trap pick mode)
  useEffect(() => {
    if (!pickMode || popover) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        hideQuickAdd();
        onPickModeChangeRef.current(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [pickMode, popover, hideQuickAdd]);

  // Close popover on Escape or outside click
  useEffect(() => {
    if (!popover) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPopover(null);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (popoverElRef.current && target && popoverElRef.current.contains(target)) return;
      setPopover(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [popover]);

  // Clean up any active drag listeners on unmount
  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  // Reset popover when account, symbol, or contract changes
  useEffect(() => {
    setPopover(null);
    setFormError(null);
  }, [context.accountNumber, context.symbol, context.optionId]);

  const getPillDragBlock = useCallback((item: ChartOrderOverlayItem) => {
    const ctx = contextRef.current;
    const targetAccountNumber =
      item.trigger?.accountNumber ??
      item.brokerOrder?.accountNumber ??
      item.equityOrder?.accountNumber ??
      ctx.accountNumber;
    return getExecutionBoundaryBlock({
      snapshot: toBoundarySnapshot(ctx),
      isFrozenQuotes: ctx.isFrozenQuotes,
      actionLabel: 'Move',
      targetAccountNumber,
      tradable: ctx.isAccountTradable,
      overnightStaleRth: isItemOvernightStaleRth(item, ctx),
    });
  }, []);

  // Drag-to-move/walk pointer handler on order & trigger pills
  const startPillDrag = useCallback(
    (item: ChartOrderOverlayItem, e: React.PointerEvent) => {
      if (!item.draggable || e.button !== 0 || busyIds.has(item.id)) return;
      if (getPillDragBlock(item)) return;
      dragCleanupRef.current?.();
      e.preventDefault();
      e.stopPropagation();
      const container = containerRef.current;
      const series = getPriceSeries();
      if (!container || !series) return;

      const bounds = measurePane0() ?? paneBoundsRef.current;
      const rect = container.getBoundingClientRect();
      const initialY = Math.max(4, Math.min(bounds.height - 4, e.clientY - (rect.top + bounds.top)));
      const startState: ActiveDragState = {
        item,
        startClientY: e.clientY,
        currentY: initialY,
        snappedSubCents: item.priceSubCents,
        valid: true,
      };
      dragRef.current = startState;
      setDragState(startState);

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKey, true);
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
        dragRef.current = null;
        setDragState(null);
      };

      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          cleanup();
        }
      };

      const onMove = (ev: PointerEvent) => {
        const curSeries = getPriceSeries();
        if (!curSeries) return;
        const b = paneBoundsRef.current;
        const r = container.getBoundingClientRect();
        const localY = Math.max(4, Math.min(b.height - 4, ev.clientY - (r.top + b.top)));
        const rawPrice = curSeries.coordinateToPrice(localY);
        if (rawPrice === null || !Number.isFinite(rawPrice) || rawPrice <= 0) return;
        const ctx = contextRef.current;
        const snapped = snapChartPriceSubCents(rawPrice, {
          chartKind: ctx.chartKind,
          minTicks: ctx.optionQuote?.minTicks ?? ctx.optionPosition?.minTicks,
        });

        let valid = true;
        let invalidReason: string | undefined;
        if (item.kind === 'trigger' && item.trigger) {
          const check = isValidTriggerMoveSide(item.trigger, snapped, liveSpotRef.current);
          valid = check.valid;
          invalidReason = check.reason;
        }

        const nextDrag: ActiveDragState = {
          item,
          startClientY: startState.startClientY,
          currentY: localY,
          snappedSubCents: snapped,
          valid,
          invalidReason,
        };
        dragRef.current = nextDrag;
        setDragState(nextDrag);
      };

      const onCancel = () => cleanup();

      const onUp = (ev: PointerEvent) => {
        const latest = dragRef.current;
        cleanup();
        if (!latest || !latest.valid) return;
        if (Math.abs(ev.clientY - latest.startClientY) < 4) return;
        if (latest.snappedSubCents === item.priceSubCents) return;
        if (getPillDragBlock(item)) return;

        const ctx = contextRef.current;
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.add(item.id);
          return next;
        });

        const clearBusy = () => {
          setBusyIds((prev) => {
            if (!prev.has(item.id)) return prev;
            const next = new Set(prev);
            next.delete(item.id);
            return next;
          });
        };

        if (item.kind === 'trigger' && item.trigger && ctx.onMovePriceTrigger) {
          void ctx
            .onMovePriceTrigger(item.trigger.id, latest.snappedSubCents)
            .catch(() => {})
            .finally(clearBusy);
        } else if (item.kind === 'working_limit' && item.brokerOrder && ctx.onWalkOrder) {
          void ctx
            .onWalkOrder(item.brokerOrder, latest.snappedSubCents)
            .catch(() => {})
            .finally(clearBusy);
        } else if (item.kind === 'working_limit' && item.equityOrder && ctx.onWalkEquityOrder) {
          void ctx
            .onWalkEquityOrder(item.equityOrder.brokerOrderId, latest.snappedSubCents)
            .catch(() => {})
            .finally(clearBusy);
        } else {
          clearBusy();
        }
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKey, true);
    },
    [busyIds, containerRef, getPillDragBlock, getPriceSeries, measurePane0],
  );

  // Inline 1-click cancel handler on pills
  const handleCancelItem = useCallback(
    (item: ChartOrderOverlayItem, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const ctx = contextRef.current;
      if (busyIds.has(item.id) || !ctx.isAccountTradable) return;
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.add(item.id);
        return next;
      });
      const clearBusy = () => {
        setBusyIds((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      };

      if (item.kind === 'trigger' && item.trigger && ctx.onCancelPriceTrigger) {
        const cancelGroup = Boolean(item.ocoGroupId && e.shiftKey);
        void ctx
          .onCancelPriceTrigger(item.trigger.id, cancelGroup)
          .catch(() => {})
          .finally(clearBusy);
      } else if (item.brokerOrder && ctx.onCancelOrder) {
        void ctx
          .onCancelOrder(item.brokerOrder.brokerOrderId)
          .catch(() => {})
          .finally(clearBusy);
      } else if (item.equityOrder && ctx.onCancelEquityOrder) {
        void ctx
          .onCancelEquityOrder(item.equityOrder.brokerOrderId)
          .catch(() => {})
          .finally(clearBusy);
      } else {
        clearBusy();
      }
    },
    [busyIds],
  );

  // Open option positions matching this symbol (supports multi-contract selector on underlying chart)
  const symbolOptionPositions = useMemo(() => {
    const canon = resolveIndexQuoteSymbol(context.symbol);
    const list = (context.allOptionPositions ?? []).filter(
      (p) =>
        p.quantity > 0 &&
        p.tradable &&
        (!context.accountNumber || p.accountNumber === context.accountNumber) &&
        resolveIndexQuoteSymbol(p.symbol) === canon,
    );
    if (
      context.optionPosition &&
      context.optionPosition.quantity > 0 &&
      !list.some((p) => p.optionId === context.optionPosition!.optionId)
    ) {
      return [context.optionPosition, ...list];
    }
    return list;
  }, [context.allOptionPositions, context.optionPosition, context.symbol, context.accountNumber]);

  const activeOptionPosition = useMemo(() => {
    if (context.chartKind === 'option_contract') return context.optionPosition ?? null;
    if (popover?.selectedOptionId) {
      const matched = symbolOptionPositions.find((p) => p.optionId === popover.selectedOptionId);
      if (matched) return matched;
    }
    return context.optionPosition ?? symbolOptionPositions[0] ?? null;
  }, [context.chartKind, context.optionPosition, popover?.selectedOptionId, symbolOptionPositions]);

  // Derived popover state & preview geometry
  const popoverTargetSubCents = popover ? parseInputSubCents(popover.priceInput) : null;
  const popoverLimitSubCents = popover ? parseInputSubCents(popover.limitPriceInput) : null;
  const popoverTpSubCents = popover ? parseInputSubCents(popover.tpPriceInput) : null;
  const popoverSlSubCents = popover ? parseInputSubCents(popover.slPriceInput) : null;
  const popoverQtyNum = popover ? Number(popover.qtyInput) : 0;

  const popoverActionPlan = useMemo(() => {
    if (!popover) return null;
    return resolveSmartChartActions({
      chartKind: context.chartKind,
      symbol: context.symbol,
      targetSubCents: popoverTargetSubCents ?? liveSpotSubCents ?? 100,
      spotSubCents: liveSpotSubCents,
      equityPosition: context.equityPosition,
      optionPosition: activeOptionPosition,
      optionQuote: context.optionQuote,
      preferredTarget: popover.target,
    });
  }, [
    popover,
    popoverTargetSubCents,
    context.chartKind,
    context.symbol,
    context.equityPosition,
    activeOptionPosition,
    context.optionQuote,
    liveSpotSubCents,
  ]);

  const effectiveAction: ChartOrderActionId =
    popover && popoverActionPlan
      ? popoverActionPlan.actions.some((a) => a.id === popover.action)
        ? popover.action
        : popoverActionPlan.defaultAction
      : (popover?.action ?? 'BUY_LIMIT');

  const isExitPercentTrigger = Boolean(
    popover &&
      (effectiveAction === 'OCO_BRACKET' ||
        effectiveAction === 'TAKE_PROFIT' ||
        (effectiveAction === 'STOP_LOSS' &&
          (popover.target === 'option' || popover.stopVia === 'trigger'))),
  );
  const isEntryQtyTrigger = Boolean(
    popover &&
      effectiveAction === 'BUY_STOP' &&
      popover.target === 'equity' &&
      popover.stopVia === 'trigger',
  );

  const isOpeningShortOption = Boolean(
    popover &&
      popoverActionPlan &&
      popover.target === 'option' &&
      context.chartKind === 'option_contract' &&
      effectiveAction === 'SELL_LIMIT' &&
      popoverActionPlan.optionSellAction === 'STO',
  );

  const popoverPnl = useMemo(() => {
    if (!popover || !popoverTargetSubCents) return null;
    const isOpt = popover.target === 'option';
    if (isOpt && context.chartKind === 'option_contract') {
      return computeProjectedPnl({
        targetSubCents: popoverTargetSubCents,
        spotSubCents: liveSpotSubCents,
        avgCostSubCents: context.optionPosition?.averageCostPerShareSubCents ?? null,
        quantity: Number.isFinite(popoverQtyNum) && popoverQtyNum > 0 ? popoverQtyNum : 1,
        multiplier: context.optionPosition?.multiplier ?? 100,
        isShort: context.optionPosition?.positionType === 'short',
      });
    }
    return computeProjectedPnl({
      targetSubCents: popoverTargetSubCents,
      spotSubCents: liveSpotSubCents,
      avgCostSubCents: !isOpt ? (context.equityPosition?.averageCostSubCents ?? null) : null,
      quantity: Number.isFinite(popoverQtyNum) && popoverQtyNum > 0 ? popoverQtyNum : 1,
      multiplier: 1,
    });
  }, [
    popover,
    popoverTargetSubCents,
    popoverQtyNum,
    context.chartKind,
    context.optionPosition,
    context.equityPosition,
    liveSpotSubCents,
  ]);

  const popoverOcoMetrics = useMemo(() => {
    if (!popover || effectiveAction !== 'OCO_BRACKET') return null;
    const isOptContract = context.chartKind === 'option_contract';
    const isUnderlyingOpt = context.chartKind === 'underlying' && popover.target === 'option';
    const bullishOpt =
      !activeOptionPosition ||
      (activeOptionPosition.positionType === 'long' &&
        activeOptionPosition.optionType === 'call') ||
      (activeOptionPosition.positionType === 'short' &&
        activeOptionPosition.optionType === 'put');
    return computeOcoBracketMetrics({
      tpSubCents: popoverTpSubCents,
      slSubCents: popoverSlSubCents,
      spotSubCents: liveSpotSubCents,
      avgCostSubCents: isOptContract
        ? (activeOptionPosition?.averageCostPerShareSubCents ?? null)
        : popover.target === 'equity'
          ? (context.equityPosition?.averageCostSubCents ?? null)
          : null,
      quantity: Number.isFinite(popoverQtyNum) && popoverQtyNum > 0 ? popoverQtyNum : 1,
      multiplier: isOptContract ? (activeOptionPosition?.multiplier ?? 100) : 1,
      isShort: isOptContract
        ? activeOptionPosition?.positionType === 'short'
        : isUnderlyingOpt
          ? !bullishOpt
          : false,
    });
  }, [
    popover,
    effectiveAction,
    popoverTpSubCents,
    popoverSlSubCents,
    popoverQtyNum,
    context.chartKind,
    activeOptionPosition,
    context.equityPosition,
    liveSpotSubCents,
  ]);

  // Compute live preview Y coordinates for the open popover (single line OR dual OCO shaded zones)
  const previewCoords = useMemo(() => {
    if (!popover) return null;
    const series = getPriceSeries();
    if (!series || paneBounds.height <= 0) return null;
    const spotY =
      liveSpotSubCents && liveSpotSubCents > 0
        ? series.priceToCoordinate(liveSpotSubCents / SUBCENTS_PER_DOLLAR)
        : null;

    if (effectiveAction === 'OCO_BRACKET') {
      const tpY = popoverTpSubCents
        ? series.priceToCoordinate(popoverTpSubCents / SUBCENTS_PER_DOLLAR)
        : null;
      const slY = popoverSlSubCents
        ? series.priceToCoordinate(popoverSlSubCents / SUBCENTS_PER_DOLLAR)
        : null;
      return { mode: 'oco' as const, spotY, tpY, slY };
    }

    const targetY = popoverTargetSubCents
      ? series.priceToCoordinate(popoverTargetSubCents / SUBCENTS_PER_DOLLAR)
      : null;
    return { mode: 'single' as const, spotY, targetY };
  }, [
    popover,
    effectiveAction,
    popoverTargetSubCents,
    popoverTpSubCents,
    popoverSlSubCents,
    liveSpotSubCents,
    paneBounds.height,
    getPriceSeries,
  ]);

  // Guardrail check for popover CTA
  const executionBlock = useMemo(() => {
    const quoteMatchesActiveOpt =
      context.chartKind === 'option_contract' ||
      (Boolean(context.optionQuote?.optionId) &&
        context.optionQuote?.optionId === activeOptionPosition?.optionId);
    const boundary = getExecutionBoundaryBlock({
      snapshot: toBoundarySnapshot(context),
      isFrozenQuotes: context.isFrozenQuotes,
      actionLabel: 'Order',
      targetAccountNumber: context.accountNumber,
      tradable: context.isAccountTradable,
      overnightStaleRth: Boolean(
        popover?.target === 'option' &&
          ((quoteMatchesActiveOpt && context.optionQuote?.overnightStaleRth) ||
            activeOptionPosition?.overnightStaleRth),
      ),
    });
    if (boundary) {
      return {
        reason: boundary.detail,
        canEnableLive:
          boundary.code === 'READ_ONLY_MODE' &&
          context.isAccountTradable &&
          Boolean(context.onToggleTradingMode),
      };
    }
    if (popover?.target === 'equity' && isCashIndexSymbol(context.symbol)) {
      return {
        reason: `${context.symbol} is a cash index — trade options instead`,
        canEnableLive: false,
      };
    }
    if (popover) {
      const actionBlock = getChartActionBlockReason({
        target: popover.target,
        action: effectiveAction,
        stopLimitSide: popover.stopLimitSide,
        hasShares: Boolean(context.equityPosition && context.equityPosition.quantity > 0),
      });
      if (actionBlock) {
        return { reason: actionBlock, canEnableLive: false };
      }
    }
    return null;
  }, [context, activeOptionPosition, popover, effectiveAction]);

  // Submit handler for the On-Chart Order Popover
  const handleSubmitPopover = useCallback(async () => {
    if (!popover || !context.accountNumber || submitting) return;
    setFormError(null);

    const qty = Number(popover.qtyInput);
    const snapOpts = { chartKind: context.chartKind, minTicks };
    const snappedTarget = popoverTargetSubCents
      ? snapChartPriceSubCents(popoverTargetSubCents / SUBCENTS_PER_DOLLAR, snapOpts)
      : null;
    const snappedLimit = popoverLimitSubCents
      ? snapChartPriceSubCents(popoverLimitSubCents / SUBCENTS_PER_DOLLAR, snapOpts)
      : null;
    const snappedTp = popoverTpSubCents
      ? snapChartPriceSubCents(popoverTpSubCents / SUBCENTS_PER_DOLLAR, snapOpts)
      : null;
    const snappedSl = popoverSlSubCents
      ? snapChartPriceSubCents(popoverSlSubCents / SUBCENTS_PER_DOLLAR, snapOpts)
      : null;

    if (effectiveAction === 'OCO_BRACKET') {
      if (!snappedTp || !snappedSl) {
        setFormError('Enter valid Take Profit and Stop Loss prices.');
        return;
      }
    } else if (!snappedTarget) {
      setFormError('Enter a valid target price.');
      return;
    }

    const outsideRth = isEquitySessionOutsideRth(context.equityMarketSession);
    if (
      popover.target === 'equity' &&
      outsideRth &&
      !isExitPercentTrigger &&
      Number.isFinite(qty) &&
      Math.abs(qty - Math.round(qty)) > 1e-9
    ) {
      setFormError('Fractional shares are RTH-only — enter whole shares during extended/24H hours.');
      return;
    }

    if (
      popover.target === 'equity' &&
      outsideRth &&
      (effectiveAction === 'STOP_LIMIT' ||
        ((effectiveAction === 'STOP_LOSS' || effectiveAction === 'BUY_STOP') &&
          popover.stopVia === 'broker'))
    ) {
      setFormError('Broker stops are RTH-only — switch Route via to Auto Trigger for extended/24H hours.');
      return;
    }

    if (
      effectiveAction === 'BUY_STOP' &&
      liveSpotSubCents &&
      liveSpotSubCents > 0 &&
      snappedTarget !== null &&
      snappedTarget <= liveSpotSubCents
    ) {
      setFormError(`Buy Stop must be above current price ($${subCentsToText(liveSpotSubCents)})`);
      return;
    }

    if (
      popover.target === 'equity' &&
      effectiveAction === 'STOP_LOSS' &&
      liveSpotSubCents &&
      liveSpotSubCents > 0 &&
      snappedTarget !== null &&
      snappedTarget >= liveSpotSubCents
    ) {
      setFormError(`Stop Loss must be below current price ($${subCentsToText(liveSpotSubCents)})`);
      return;
    }

    if (
      popover.target === 'equity' &&
      effectiveAction === 'OCO_BRACKET' &&
      liveSpotSubCents &&
      liveSpotSubCents > 0
    ) {
      if (snappedTp !== null && snappedTp <= liveSpotSubCents) {
        setFormError(`Take Profit must be above current price ($${subCentsToText(liveSpotSubCents)})`);
        return;
      }
      if (snappedSl !== null && snappedSl >= liveSpotSubCents) {
        setFormError(`Stop Loss must be below current price ($${subCentsToText(liveSpotSubCents)})`);
        return;
      }
    }

    // Validate option trigger side-of-spot for STOP_LOSS, TAKE_PROFIT, and OCO_BRACKET
    if (
      popover.target === 'option' &&
      (effectiveAction === 'STOP_LOSS' ||
        effectiveAction === 'TAKE_PROFIT' ||
        effectiveAction === 'OCO_BRACKET') &&
      liveSpotSubCents &&
      liveSpotSubCents > 0 &&
      activeOptionPosition
    ) {
      const priceBasis = context.chartKind === 'option_contract' ? 'OPTION_MARK' : 'UNDERLYING';
      const isShort = activeOptionPosition.positionType === 'short';
      const profitsOnRise =
        priceBasis === 'OPTION_MARK'
          ? !isShort
          : (activeOptionPosition.positionType === 'long' &&
              activeOptionPosition.optionType === 'call') ||
            (activeOptionPosition.positionType === 'short' &&
              activeOptionPosition.optionType === 'put');
      const tpCond: TriggerCondition = profitsOnRise ? 'GTE' : 'LTE';
      const slCond: TriggerCondition = profitsOnRise ? 'LTE' : 'GTE';
      const spotText = `$${subCentsToText(liveSpotSubCents)}`;
      const checkCond = (label: string, val: number | null, cond: TriggerCondition): string | null => {
        if (val === null) return null;
        if (cond === 'GTE' && val <= liveSpotSubCents) return `${label} must be above current price (${spotText})`;
        if (cond === 'LTE' && val >= liveSpotSubCents) return `${label} must be below current price (${spotText})`;
        return null;
      };
      if (effectiveAction === 'OCO_BRACKET') {
        const err =
          checkCond('Take Profit', snappedTp, tpCond) ??
          checkCond('Stop Loss', snappedSl, slCond);
        if (err) {
          setFormError(err);
          return;
        }
      } else {
        const cond = effectiveAction === 'TAKE_PROFIT' ? tpCond : slCond;
        const err = checkCond(
          effectiveAction === 'TAKE_PROFIT' ? 'Take Profit' : 'Stop Loss',
          snappedTarget,
          cond,
        );
        if (err) {
          setFormError(err);
          return;
        }
      }
    }

    if (!isExitPercentTrigger && (!Number.isFinite(qty) || qty <= 0)) {
      setFormError('Enter a positive quantity.');
      return;
    }

    setSubmitting(true);
    try {
      const refId = generateUuidV4();

      // 1. Option Contract Limit Order
      if (
        popover.target === 'option' &&
        context.chartKind === 'option_contract' &&
        (effectiveAction === 'BUY_LIMIT' || effectiveAction === 'SELL_LIMIT')
      ) {
        const quote = context.optionQuote;
        const pos = activeOptionPosition;
        const optId = quote?.optionId ?? pos?.optionId ?? context.optionId;
        if (!optId || !context.onSubmitOrder) {
          setFormError('Option contract details unavailable.');
          return;
        }
        const plan = popoverActionPlan;
        const action =
          effectiveAction === 'BUY_LIMIT'
            ? (plan?.optionBuyAction ?? 'BTO')
            : (plan?.optionSellAction ?? 'STC');
        const routing = resolveOptionSessionRouting({
          nowMs: Date.now(),
          symbol: quote?.symbol ?? pos?.symbol ?? context.symbol,
          expirationDate: quote?.expirationDate ?? pos?.expirationDate,
          settleOnOpen: quote?.settleOnOpen ?? pos?.settleOnOpen,
          overnightMarkOnly: quote?.overnightMarkOnly ?? pos?.overnightMarkOnly,
          overnightStaleRth: quote?.overnightStaleRth ?? pos?.overnightStaleRth,
          markSubCents: quote?.markSubCents ?? pos?.markSubCents,
        });
        const ok = await context.onSubmitOrder(refId, {
          accountNumber: context.accountNumber,
          optionId: optId,
          symbol: quote?.symbol ?? pos?.symbol ?? context.symbol,
          strikeSubCents: quote?.strikeSubCents ?? pos?.strikeSubCents ?? 100,
          expirationDate: quote?.expirationDate ?? pos?.expirationDate ?? '',
          optionType: quote?.optionType ?? pos?.optionType ?? 'call',
          action,
          orderType: 'limit',
          quantity: Math.max(1, Math.round(qty)),
          limitPriceSubCents: snappedTarget!,
          timeInForce: popover.tif,
          marketHours: routing.marketHours,
          skipBrokerReview: true,
          ack0dte: false,
          ackWideSpread: false,
          ackCollarOverride: popover.ackCollarOverride,
        });
        if (ok) {
          setPopover(null);
        } else {
          setFormError(
            popover.ackCollarOverride
              ? 'Order was rejected — check banner/toast for details.'
              : 'Order rejected — check details or enable Collar Override if price is far from market.',
          );
        }
        return;
      }

      // 2. Option Trigger (OPTION_MARK on contract chart OR UNDERLYING on underlying chart)
      if (popover.target === 'option') {
        const pos = activeOptionPosition;
        if (!pos || !context.onCreatePriceTrigger) {
          setFormError('Open an option position first to arm an auto-exit trigger.');
          return;
        }
        const priceBasis = context.chartKind === 'option_contract' ? 'OPTION_MARK' : 'UNDERLYING';
        const isShort = pos.positionType === 'short';
        const profitsOnRise =
          priceBasis === 'OPTION_MARK'
            ? !isShort
            : (pos.positionType === 'long' && pos.optionType === 'call') ||
              (pos.positionType === 'short' && pos.optionType === 'put');
        const tpCond: TriggerCondition = profitsOnRise ? 'GTE' : 'LTE';
        const slCond: TriggerCondition = profitsOnRise ? 'LTE' : 'GTE';

        if (effectiveAction === 'OCO_BRACKET') {
          await context.onCreatePriceTrigger({
            accountNumber: context.accountNumber,
            assetClass: 'option',
            optionId: pos.optionId,
            priceBasis,
            triggerRole: 'EXIT',
            exitPercent: popover.exitPercent,
            exitStyle: popover.exitStyle,
            confirmTicks: 1,
            takeProfitUnderlyingSubCents: snappedTp!,
            takeProfitCondition: tpCond,
            stopLossUnderlyingSubCents: snappedSl!,
            stopLossCondition: slCond,
          });
        } else {
          const cond = effectiveAction === 'TAKE_PROFIT' ? tpCond : slCond;
          await context.onCreatePriceTrigger({
            accountNumber: context.accountNumber,
            assetClass: 'option',
            optionId: pos.optionId,
            priceBasis,
            triggerRole: 'EXIT',
            exitPercent: popover.exitPercent,
            exitStyle: popover.exitStyle,
            confirmTicks: 1,
            condition: cond,
            targetUnderlyingSubCents: snappedTarget!,
          });
        }
        setPopover(null);
        return;
      }

      // 3. Equity Trigger (OCO Bracket OR Auto-Trigger Stop/Breakout)
      if (
        effectiveAction === 'OCO_BRACKET' ||
        ((effectiveAction === 'STOP_LOSS' || effectiveAction === 'BUY_STOP') &&
          popover.stopVia === 'trigger')
      ) {
        if (!context.onCreatePriceTrigger) {
          setFormError('Trigger creation unavailable.');
          return;
        }
        if (effectiveAction === 'OCO_BRACKET') {
          await context.onCreatePriceTrigger({
            accountNumber: context.accountNumber,
            assetClass: 'equity',
            symbol: context.symbol,
            optionId: `eq:${context.symbol}`,
            priceBasis: 'UNDERLYING',
            triggerRole: 'EXIT',
            exitPercent: popover.exitPercent,
            exitStyle: popover.exitStyle,
            confirmTicks: 1,
            takeProfitUnderlyingSubCents: snappedTp!,
            takeProfitCondition: 'GTE',
            stopLossUnderlyingSubCents: snappedSl!,
            stopLossCondition: 'LTE',
          });
        } else if (effectiveAction === 'BUY_STOP') {
          await context.onCreatePriceTrigger({
            accountNumber: context.accountNumber,
            assetClass: 'equity',
            symbol: context.symbol,
            optionId: `eq:${context.symbol}`,
            priceBasis: 'UNDERLYING',
            triggerRole: 'ENTRY_BUY',
            quantity: qty,
            exitPercent: 100,
            exitStyle: popover.exitStyle,
            confirmTicks: 1,
            condition: 'GTE',
            targetUnderlyingSubCents: snappedTarget!,
          });
        } else {
          await context.onCreatePriceTrigger({
            accountNumber: context.accountNumber,
            assetClass: 'equity',
            symbol: context.symbol,
            optionId: `eq:${context.symbol}`,
            priceBasis: 'UNDERLYING',
            triggerRole: 'EXIT',
            exitPercent: popover.exitPercent,
            exitStyle: popover.exitStyle,
            confirmTicks: 1,
            condition: 'LTE',
            targetUnderlyingSubCents: snappedTarget!,
          });
        }
        setPopover(null);
        return;
      }

      // 4. Native Broker Equity Order (Limit / Stop / Stop-Limit)
      if (!context.onSubmitEquityOrder) {
        setFormError('Equity order routing unavailable.');
        return;
      }
      const isBuy = effectiveAction === 'BUY_LIMIT' || effectiveAction === 'BUY_STOP';
      if (effectiveAction === 'STOP_LIMIT' && !snappedLimit) {
        setFormError('Enter a valid Limit price for Stop-Limit order.');
        return;
      }

      const orderType =
        effectiveAction === 'BUY_LIMIT' || effectiveAction === 'SELL_LIMIT'
          ? 'limit'
          : effectiveAction === 'STOP_LIMIT'
            ? 'stop_limit'
            : 'stop';

      const intent: EquityOrderIntentInput = {
        accountNumber: context.accountNumber,
        symbol: context.symbol,
        side: effectiveAction === 'STOP_LIMIT' ? popover.stopLimitSide : isBuy ? 'buy' : 'sell',
        orderType,
        quantity: qty,
        limitPriceSubCents:
          orderType === 'limit'
            ? snappedTarget!
            : orderType === 'stop_limit'
              ? snappedLimit!
              : 0,
        ...(orderType === 'stop' || orderType === 'stop_limit'
          ? { stopPriceSubCents: snappedTarget! }
          : {}),
        timeInForce: popover.tif,
        marketHours:
          orderType === 'limit'
            ? resolveEquityChartMarketHours(context.equityMarketSession)
            : 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: popover.ackCollarOverride,
      };
      const ok = await context.onSubmitEquityOrder(refId, intent);
      if (ok) {
        setPopover(null);
      } else {
        setFormError(
          popover.ackCollarOverride
            ? 'Order was rejected — check banner/toast for details.'
            : 'Order rejected — check details or enable Collar Override if price is far from market.',
        );
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Order failed');
    } finally {
      setSubmitting(false);
    }
  }, [
    popover,
    effectiveAction,
    isExitPercentTrigger,
    context,
    submitting,
    minTicks,
    popoverActionPlan,
    popoverTargetSubCents,
    popoverLimitSubCents,
    popoverTpSubCents,
    popoverSlSubCents,
    liveSpotSubCents,
  ]);

  // Compute clamped viewport coordinates for the portaled popover
  const popoverPos = useMemo(() => {
    if (!popover) return null;
    const popW = 286;
    const popH = effectiveAction === 'OCO_BRACKET' ? 320 : 284;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    let left = popover.anchorClientX - popW - 14;
    if (left < 12) left = Math.min(vw - popW - 12, popover.anchorClientX + 14);
    left = Math.max(12, Math.min(vw - popW - 12, left));
    let top = popover.anchorClientY - Math.round(popH * 0.42);
    top = Math.max(12, Math.min(vh - popH - 12, top));
    return { left, top, width: popW };
  }, [popover, effectiveAction]);

  const activeActionMeta =
    popoverActionPlan?.actions.find((a) => a.id === effectiveAction) ??
    popoverActionPlan?.actions[0] ??
    null;

  const contractHeaderTitle =
    (context.chartKind === 'option_contract' || popover?.target === 'option') &&
    (context.optionQuote || activeOptionPosition)
      ? formatContractLabel({
          symbol:
            (context.chartKind === 'option_contract' ? context.optionQuote?.symbol : null) ??
            activeOptionPosition?.symbol ??
            context.optionQuote!.symbol,
          strikeSubCents:
            (context.chartKind === 'option_contract'
              ? context.optionQuote?.strikeSubCents
              : null) ??
            activeOptionPosition?.strikeSubCents ??
            context.optionQuote!.strikeSubCents,
          optionType:
            (context.chartKind === 'option_contract' ? context.optionQuote?.optionType : null) ??
            activeOptionPosition?.optionType ??
            context.optionQuote!.optionType,
          expirationDate:
            (context.chartKind === 'option_contract'
              ? context.optionQuote?.expirationDate
              : null) ??
            activeOptionPosition?.expirationDate ??
            context.optionQuote!.expirationDate,
        })
      : context.symbol;

  return (
    <>
      {/* Pane 0 Scoped Interactive Overlay Layer */}
      <div
        data-testid={`chart-order-overlay-${context.chartKind === 'option_contract' ? 'contract' : context.symbol}`}
        style={{
          top: `${paneBounds.top}px`,
          height: paneBounds.height > 0 ? `${paneBounds.height}px` : '100%',
        }}
        className="pointer-events-none absolute inset-x-0 z-20 overflow-hidden select-none"
      >
        {/* Dedicated Transparent Pick-Mode Capture Surface over Pane 0 (immune to chart drag/pan handlers) */}
        {pickMode && (
          <div
            data-testid="chart-pick-capture"
            style={{ right: `${paneBounds.rightAxisWidth}px` }}
            onPointerMove={(e) => {
              const series = getPriceSeries();
              if (!series) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const localY = e.clientY - rect.top;
              if (localY < 4 || localY > rect.height - 4) return;
              const rawPrice = series.coordinateToPrice(localY);
              if (rawPrice === null || !Number.isFinite(rawPrice) || rawPrice <= 0) return;
              const ctx = contextRef.current;
              const snapped = snapChartPriceSubCents(rawPrice, {
                chartKind: ctx.chartKind,
                minTicks: ctx.optionQuote?.minTicks ?? ctx.optionPosition?.minTicks,
              });
              showQuickAdd(localY, snapped);
            }}
            onPointerLeave={hideQuickAdd}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              const series = getPriceSeries();
              if (!series) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const localY = e.clientY - rect.top;
              const rawPrice = series.coordinateToPrice(localY);
              if (rawPrice === null || !Number.isFinite(rawPrice) || rawPrice <= 0) return;
              e.preventDefault();
              e.stopPropagation();
              const ctx = contextRef.current;
              const snapped = snapChartPriceSubCents(rawPrice, {
                chartKind: ctx.chartKind,
                minTicks: ctx.optionQuote?.minTicks ?? ctx.optionPosition?.minTicks,
              });
              openPopoverAtPrice(snapped, e.clientX, e.clientY);
            }}
            className="pointer-events-auto absolute inset-y-0 left-0 z-10 cursor-crosshair"
          />
        )}

        {/* Live Preview Zones when Popover is Open */}
        {previewCoords && previewCoords.mode === 'oco' && previewCoords.spotY !== null && (
          <>
            {previewCoords.tpY !== null && (
              <div
                style={{
                  top: `${Math.min(previewCoords.spotY, previewCoords.tpY)}px`,
                  height: `${Math.max(2, Math.abs(previewCoords.tpY - previewCoords.spotY))}px`,
                  right: `${paneBounds.rightAxisWidth}px`,
                }}
                className="chart-oco-zone-tp pointer-events-none absolute left-0"
              />
            )}
            {previewCoords.slY !== null && (
              <div
                style={{
                  top: `${Math.min(previewCoords.spotY, previewCoords.slY)}px`,
                  height: `${Math.max(2, Math.abs(previewCoords.slY - previewCoords.spotY))}px`,
                  right: `${paneBounds.rightAxisWidth}px`,
                }}
                className="chart-oco-zone-sl pointer-events-none absolute left-0"
              />
            )}
            {previewCoords.tpY !== null && (
              <div
                style={{
                  transform: `translate3d(0, ${Math.round(previewCoords.tpY)}px, 0)`,
                  right: `${paneBounds.rightAxisWidth}px`,
                }}
                className="pointer-events-none absolute left-0 top-0 border-t border-dashed border-[#26A69A]"
              />
            )}
            {previewCoords.slY !== null && (
              <div
                style={{
                  transform: `translate3d(0, ${Math.round(previewCoords.slY)}px, 0)`,
                  right: `${paneBounds.rightAxisWidth}px`,
                }}
                className="pointer-events-none absolute left-0 top-0 border-t border-dashed border-[#D1594D]"
              />
            )}
          </>
        )}

        {previewCoords && previewCoords.mode === 'single' && previewCoords.targetY !== null && (
          <div
            style={{
              transform: `translate3d(0, ${Math.round(previewCoords.targetY)}px, 0)`,
              right: `${paneBounds.rightAxisWidth}px`,
            }}
            className={`pointer-events-none absolute left-0 top-0 border-t-[1.5px] border-dashed ${
              activeActionMeta?.tone === 'bull'
                ? 'border-[#26A69A]'
                : activeActionMeta?.tone === 'bear'
                  ? 'border-[#D1594D]'
                  : 'border-[#D4A14B]'
            }`}
          />
        )}

        {/* Active On-Chart Lines & Interactive Right-Docked Pills */}
        {positionedItems.map(({ item, anchorY, pillY }) => {
          const isBeingDragged = dragState?.item.id === item.id;
          const isBusy = busyIds.has(item.id);
          const dragBlock = item.draggable ? getPillDragBlock(item) : null;
          const canDrag = item.draggable && !dragBlock;
          const pnlText = formatPnlCompact(item.pnlDollars, privacyMode);
          const lineColorClass =
            item.tone === 'bull'
              ? isPaper
                ? 'border-[#1E8A7E]/80'
                : 'border-[#26A69A]/80'
              : item.tone === 'bear'
                ? isPaper
                  ? 'border-[#C44E43]/80'
                  : 'border-[#D1594D]/80'
                : item.tone === 'warn'
                  ? isPaper
                    ? 'border-[#A88132]/85'
                    : 'border-[#D4A14B]/85'
                  : isPaper
                    ? 'border-[#181A1E]/40'
                    : 'border-white/35';
          const lineStyleClass =
            item.lineStyle === 'dotted'
              ? 'border-dotted'
              : item.lineStyle === 'dashed'
                ? 'border-dashed'
                : 'border-solid';

          return (
            <React.Fragment key={item.id}>
              {/* Exact Horizontal Price Line */}
              <div
                style={{
                  transform: `translate3d(0, ${Math.round(anchorY)}px, 0)`,
                  right: `${paneBounds.rightAxisWidth}px`,
                }}
                className={`pointer-events-none absolute left-0 top-0 border-t ${lineColorClass} ${lineStyleClass} ${
                  isBeingDragged ? 'opacity-30' : 'opacity-90'
                }`}
              />

              {/* Interactive Floating Order/Stop Pill */}
              <div
                data-testid={`chart-order-pill-${item.id}`}
                data-tone={item.tone}
                data-kind={item.kind}
                style={{
                  transform: `translate3d(0, ${Math.round(pillY - 11)}px, 0)`,
                  right: `${paneBounds.rightAxisWidth + 6}px`,
                }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  if (canDrag) startPillDrag(item, e);
                }}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                title={
                  canDrag
                    ? `${item.tag} @ $${subCentsToText(item.priceSubCents)} — Drag vertically to move · Click × to cancel`
                    : item.draggable && dragBlock
                      ? `${item.tag} @ $${subCentsToText(item.priceSubCents)} — Drag blocked: ${dragBlock.detail}`
                      : item.kind === 'working_stop'
                        ? `${item.tag} @ $${subCentsToText(item.priceSubCents)} — Cancel & re-place to adjust stop`
                        : `${item.tag} @ $${subCentsToText(item.priceSubCents)}`
                }
                className={`chart-order-pill pointer-events-auto absolute top-0 z-20 h-[22px] inline-flex items-center gap-1 pl-1 pr-1 rounded-[4px] font-mono-num text-[10px] leading-none whitespace-nowrap ${
                  canDrag ? 'cursor-ns-resize' : 'cursor-default'
                } ${isBeingDragged ? 'opacity-40' : ''}`}
              >
                {/* Drag Grip / Trigger Bolt / Stop Pin */}
                {isBusy ? (
                  <Loader2 className="w-2.5 h-2.5 animate-spin opacity-80 shrink-0" />
                ) : item.draggable ? (
                  <GripVertical className="w-2.5 h-2.5 opacity-60 shrink-0" aria-hidden="true" />
                ) : item.kind === 'working_stop' ? (
                  <Lock className="w-2.5 h-2.5 opacity-65 shrink-0" aria-hidden="true" />
                ) : item.kind === 'trigger' ? (
                  <Zap className="w-2.5 h-2.5 opacity-80 shrink-0" aria-hidden="true" />
                ) : null}

                <span className="font-bold tracking-tight">{item.tag}</span>
                {item.detailText && <span className="opacity-80">{item.detailText}</span>}
                <span className="font-semibold">${subCentsToText(item.priceSubCents)}</span>
                {pnlText && (
                  <span
                    className={`font-semibold ${
                      (item.pnlDollars ?? 0) >= 0
                        ? isPaper
                          ? 'text-[#14655C]'
                          : 'text-[#7FE0D6]'
                        : isPaper
                          ? 'text-[#9E3930]'
                          : 'text-[#F2BCB6]'
                    }`}
                  >
                    {pnlText}
                  </span>
                )}

                {item.cancellable && (
                  <button
                    type="button"
                    data-testid={`chart-pill-cancel-${item.id}`}
                    disabled={isBusy || !context.isAccountTradable}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => handleCancelItem(item, e)}
                    aria-label={`Cancel ${item.tag} at $${subCentsToText(item.priceSubCents)}`}
                    title={
                      !context.isAccountTradable
                        ? 'Read-only account — switch to Agentic account to cancel'
                        : item.ocoGroupId
                          ? 'Click to cancel this leg · Shift+Click to cancel entire OCO bracket'
                          : 'Cancel'
                    }
                    className="ml-0.5 h-4 w-4 rounded-[3px] inline-flex items-center justify-center opacity-75 hover:opacity-100 hover:bg-black/20 disabled:opacity-35 disabled:cursor-not-allowed transition-colors shrink-0"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                )}
              </div>
            </React.Fragment>
          );
        })}

        {/* Active Drag Ghost Line + Live HUD Readout */}
        {dragState && (
          <>
            <div
              style={{
                transform: `translate3d(0, ${Math.round(dragState.currentY)}px, 0)`,
                right: `${paneBounds.rightAxisWidth}px`,
              }}
              className={`pointer-events-none absolute left-0 top-0 border-t-2 border-dashed ${
                dragState.valid ? 'border-[#33B8AB]' : 'border-[#D1594D]'
              }`}
            />
            <div
              data-testid="chart-drag-ghost-hud"
              style={{
                transform: `translate3d(0, ${Math.round(Math.max(4, Math.min(paneBounds.height - 26, dragState.currentY - 12)))}px, 0)`,
                right: `${paneBounds.rightAxisWidth + 8}px`,
              }}
              className={`chart-drag-ghost pointer-events-none absolute top-0 h-[24px] px-2 rounded-[4px] font-mono-num text-[10px] font-bold inline-flex items-center gap-1.5 whitespace-nowrap ${
                dragState.valid ? 'chart-drag-ghost-valid' : 'chart-drag-ghost-invalid'
              }`}
            >
              <span>{dragState.item.tag}</span>
              <span>${subCentsToText(dragState.snappedSubCents)}</span>
              {dragState.valid ? (
                <span className="opacity-80">
                  {dragState.snappedSubCents >= dragState.item.priceSubCents ? '+' : ''}
                  {((dragState.snappedSubCents - dragState.item.priceSubCents) / SUBCENTS_PER_DOLLAR).toFixed(2)}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1">
                  <AlertTriangle className="w-2.5 h-2.5" />
                  {dragState.invalidReason ?? 'Invalid'}
                </span>
              )}
              <span className="opacity-65 text-[9px]">Esc</span>
            </div>
          </>
        )}

        {/* Right-Axis Floating `+` Quick-Order Trigger (60fps imperative translate3d) */}
        <button
          ref={quickAddBtnRef}
          type="button"
          data-testid="chart-quick-add-btn"
          style={{
            right: `${paneBounds.rightAxisWidth + 3}px`,
          }}
          onPointerEnter={() => {
            quickAddHoveredRef.current = true;
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onPointerLeave={(e) => {
            quickAddHoveredRef.current = false;
            const container = containerRef.current;
            if (e.relatedTarget instanceof Node && container?.contains(e.relatedTarget)) {
              const rect = container.getBoundingClientRect();
              const b = paneBoundsRef.current;
              const localX = e.clientX - rect.left;
              const localY = e.clientY - (rect.top + b.top);
              const insidePlot =
                localX >= 0 &&
                localX <= b.width - b.rightAxisWidth &&
                localY >= 8 &&
                localY <= b.height - 8;
              if (insidePlot) return;
            }
            hideQuickAdd();
          }}
          onClick={(e) => {
            e.stopPropagation();
            const px = hoverPriceSubCentsRef.current;
            const container = containerRef.current;
            if (!px || !container) return;
            const rect = container.getBoundingClientRect();
            const b = paneBoundsRef.current;
            const anchorY = rect.top + b.top + hoverLocalYRef.current;
            hideQuickAdd();
            openPopoverAtPrice(px, rect.right - b.rightAxisWidth - 20, anchorY);
          }}
          title="Place Stop or Limit order at this price level"
          aria-label={`Place Stop or Limit order on ${context.symbol}`}
          className={`chart-quick-plus absolute top-0 z-10 h-[22px] ${
            paneBounds.width > 0 && paneBounds.width < 280 ? 'w-[22px] justify-center px-0' : 'pl-1 pr-1.5'
          } rounded-[4px] font-mono-num text-[10px] font-bold inline-flex items-center gap-0.5 transition-opacity duration-75`}
        >
          <Plus className="w-3 h-3 shrink-0" strokeWidth={2.2} />
          <span
            ref={quickAddPriceLabelRef}
            className={paneBounds.width > 0 && paneBounds.width < 280 ? 'hidden' : 'leading-none'}
          />
        </button>
      </div>

      {/* Portaled Frosted Arc-UI On-Chart Order & Stop Popover */}
      {popover &&
        popoverPos &&
        popoverActionPlan &&
        createPortal(
          <div
            ref={popoverElRef}
            role="dialog"
            aria-label={`Set Stop or Limit on ${contractHeaderTitle}`}
            data-testid="chart-order-popover"
            style={{
              left: `${popoverPos.left}px`,
              top: `${popoverPos.top}px`,
              width: `${popoverPos.width}px`,
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className="chart-order-popover fixed z-[80] rounded-[10px] p-2.5 flex flex-col gap-2 select-none"
          >
            {/* Header Strip */}
            <div className="flex items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-display text-xs font-bold truncate text-[var(--om-text)]">
                  {contractHeaderTitle}
                </span>
                {popoverPnl?.pctFromSpot != null && effectiveAction !== 'OCO_BRACKET' && (
                  <span
                    className={`font-mono-num text-[10px] font-semibold px-1 py-px rounded ${
                      popoverPnl.pctFromSpot >= 0
                        ? 'bg-[var(--tone-bull-bg)] text-[var(--tone-bull-text)]'
                        : 'bg-[var(--tone-bear-bg)] text-[var(--tone-bear-text)]'
                    }`}
                  >
                    {popoverPnl.pctFromSpot >= 0 ? '+' : ''}
                    {popoverPnl.pctFromSpot.toFixed(2)}%
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {popoverActionPlan.availableTargets.length > 1 && (
                  <div
                    role="group"
                    aria-label="Order asset target"
                    className="inline-flex items-center p-0.5 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--om-border)] text-[10px] font-display font-semibold"
                  >
                    {(['equity', 'option'] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => {
                          const targetSc = popoverTargetSubCents ?? liveSpotSubCents ?? 100;
                          const nextPlan = resolveSmartChartActions({
                            chartKind: context.chartKind,
                            symbol: context.symbol,
                            targetSubCents: targetSc,
                            spotSubCents: liveSpotSubCents,
                            equityPosition: context.equityPosition,
                            optionPosition: activeOptionPosition,
                            optionQuote: context.optionQuote,
                            preferredTarget: t,
                          });
                          const refSpot =
                            liveSpotSubCents && liveSpotSubCents > 0 ? liveSpotSubCents : targetSc;
                          const { defaultTp, defaultSl } = computeDefaultOcoPrices({
                            target: t,
                            chartKind: context.chartKind,
                            refSpot,
                            optionPosition: activeOptionPosition,
                            minTicks,
                          });
                          const outsideRthSwitch = isEquitySessionOutsideRth(
                            context.equityMarketSession,
                          );
                          const optAvailSwitch = activeOptionPosition
                            ? (activeOptionPosition.availableQty ?? activeOptionPosition.quantity)
                            : 0;
                          const eqAvailSwitch = context.equityPosition
                            ? (context.equityPosition.availableQty ?? context.equityPosition.quantity)
                            : 0;
                          const eqSwitchQty =
                            eqAvailSwitch > 0
                              ? outsideRthSwitch
                                ? Math.max(1, Math.floor(eqAvailSwitch))
                                : floorShareQty(eqAvailSwitch)
                              : 10;
                          setPopover((cur) =>
                            cur
                              ? {
                                  ...cur,
                                  target: t,
                                  action: nextPlan.defaultAction,
                                  ackCollarOverride: false,
                                  tpPriceInput: subCentsToText(
                                    nextPlan.defaultAction === 'TAKE_PROFIT' ? targetSc : defaultTp,
                                  ),
                                  slPriceInput: subCentsToText(
                                    nextPlan.defaultAction === 'STOP_LOSS' ? targetSc : defaultSl,
                                  ),
                                  qtyInput:
                                    t === 'option'
                                      ? String(
                                          Math.max(
                                            1,
                                            Math.round(
                                              optAvailSwitch > 0
                                                ? optAvailSwitch
                                                : (activeOptionPosition?.quantity ?? 1),
                                            ),
                                          ),
                                        )
                                      : String(eqSwitchQty),
                                }
                              : null,
                          );
                          setFormError(null);
                        }}
                        className={`px-1.5 h-[18px] rounded-[3px] transition-colors ${
                          popover.target === t
                            ? 'bg-[var(--om-text)] text-[var(--arc-surface-0)]'
                            : 'text-[var(--om-text-secondary)] hover:text-[var(--om-text)]'
                        }`}
                      >
                        {t === 'equity' ? 'Shares' : 'Option'}
                      </button>
                    ))}
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setPopover(null)}
                  aria-label="Close chart order popover"
                  className="h-5 w-5 rounded-[4px] inline-flex items-center justify-center text-[var(--om-text-secondary)] hover:text-[var(--om-text)] hover:bg-[var(--arc-surface-3)] transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* Multi-contract selector when underlying chart has >1 open option position */}
            {context.chartKind === 'underlying' &&
              popover.target === 'option' &&
              symbolOptionPositions.length > 1 && (
                <select
                  aria-label="Target option contract"
                  data-testid="chart-option-contract-select"
                  value={activeOptionPosition?.optionId ?? ''}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    const nextPos =
                      symbolOptionPositions.find((p) => p.optionId === nextId) ?? null;
                    const targetSc = popoverTargetSubCents ?? liveSpotSubCents ?? 100;
                    const refSpot =
                      liveSpotSubCents && liveSpotSubCents > 0 ? liveSpotSubCents : targetSc;
                    const { defaultTp, defaultSl } = computeDefaultOcoPrices({
                      target: 'option',
                      chartKind: context.chartKind,
                      refSpot,
                      optionPosition: nextPos,
                      minTicks: nextPos?.minTicks ?? minTicks,
                    });
                    setPopover((cur) =>
                      cur
                        ? {
                            ...cur,
                            selectedOptionId: nextId,
                            ackCollarOverride: false,
                            tpPriceInput: subCentsToText(
                              effectiveAction === 'TAKE_PROFIT' ? targetSc : defaultTp,
                            ),
                            slPriceInput: subCentsToText(
                              effectiveAction === 'STOP_LOSS' ? targetSc : defaultSl,
                            ),
                            qtyInput: nextPos
                              ? String(
                                  Math.max(
                                    1,
                                    Math.round(nextPos.availableQty ?? nextPos.quantity),
                                  ),
                                )
                              : cur.qtyInput,
                          }
                        : null,
                    );
                    setFormError(null);
                  }}
                  className="w-full h-6 px-1.5 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--om-border)] font-mono-num text-[10px] font-semibold text-[var(--om-text)] focus:outline-none"
                >
                  {symbolOptionPositions.map((pos) => (
                    <option key={pos.optionId} value={pos.optionId}>
                      {formatContractLabel(pos)} ({pos.positionType === 'short' ? '-' : '+'}
                      {pos.quantity})
                    </option>
                  ))}
                </select>
              )}

            {/* Action Mode Pills */}
            <div
              role="group"
              aria-label="Order or stop type"
              className="flex items-center gap-1 flex-wrap"
            >
              {popoverActionPlan.actions.map((act) => {
                const active = effectiveAction === act.id;
                const activeCls =
                  act.tone === 'bull'
                    ? 'bg-[var(--tone-bull-bg)] border-[var(--tone-bull-border)] text-[var(--tone-bull-text)]'
                    : act.tone === 'bear'
                      ? 'bg-[var(--tone-bear-bg)] border-[var(--tone-bear-border)] text-[var(--tone-bear-text)]'
                      : 'bg-[var(--tone-warn-bg)] border-[var(--tone-warn-border)] text-[var(--tone-warn-text)]';
                return (
                  <button
                    key={act.id}
                    type="button"
                    data-testid={`chart-action-${act.id}`}
                    aria-pressed={active}
                    title={act.description}
                    onClick={() => {
                      setFormError(null);
                      setPopover((cur) => {
                        if (!cur) return null;
                        let nextLimit = cur.limitPriceInput;
                        if (act.id === 'STOP_LIMIT' && !cur.limitManuallyEdited) {
                          const stopSc =
                            parseInputSubCents(cur.priceInput) ?? liveSpotSubCents ?? 100;
                          nextLimit = subCentsToText(
                            computeAutoStopLimitSubCents(
                              stopSc,
                              cur.stopLimitSide,
                              context.chartKind,
                              minTicks,
                            ),
                          );
                        }
                        return {
                          ...cur,
                          action: act.id,
                          ackCollarOverride: false,
                          limitPriceInput: nextLimit,
                        };
                      });
                    }}
                    className={`h-[22px] px-2 rounded-[5px] border font-display text-[10px] font-semibold transition-colors ${
                      active
                        ? activeCls
                        : 'bg-[var(--arc-surface-1)] border-[var(--om-border)] text-[var(--om-text-secondary)] hover:text-[var(--om-text)]'
                    }`}
                  >
                    {act.shortLabel}
                  </button>
                );
              })}
            </div>

            {/* Price Inputs: Single / Stop-Limit / OCO Bracket */}
            {effectiveAction === 'OCO_BRACKET' ? (
              <div className="flex flex-col gap-1.5">
                <div className="grid grid-cols-2 gap-1.5">
                  <label className="flex flex-col gap-0.5">
                    <span className="font-mono-num text-[9px] uppercase tracking-wider text-[var(--om-bull)] font-semibold">
                      Take Profit
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      data-testid="chart-oco-tp-input"
                      value={popover.tpPriceInput}
                      onChange={(e) =>
                        setPopover((cur) => (cur ? { ...cur, tpPriceInput: e.target.value } : null))
                      }
                      className="h-7 px-2 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--tone-bull-border)] font-mono-num text-xs font-semibold text-[var(--om-text)] focus:outline-none"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="font-mono-num text-[9px] uppercase tracking-wider text-[var(--om-bear)] font-semibold">
                      Stop Loss
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      data-testid="chart-oco-sl-input"
                      value={popover.slPriceInput}
                      onChange={(e) =>
                        setPopover((cur) => (cur ? { ...cur, slPriceInput: e.target.value } : null))
                      }
                      className="h-7 px-2 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--tone-bear-border)] font-mono-num text-xs font-semibold text-[var(--om-text)] focus:outline-none"
                    />
                  </label>
                </div>

                {/* Live Risk/Reward Telemetry Strip */}
                {popoverOcoMetrics && (
                  <div className="flex items-center justify-between px-2 py-1 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--om-border)] font-mono-num text-[10px]">
                    {context.chartKind === 'underlying' && popover.target === 'option' ? (
                      <>
                        <span className="text-[var(--om-bull)] font-semibold">
                          TP {popoverTpSubCents ? `$${subCentsToText(popoverTpSubCents)}` : '—'}
                        </span>
                        <span className="text-[var(--om-warn)] font-bold">
                          {popoverOcoMetrics.riskRewardRatio
                            ? `R:R ${popoverOcoMetrics.riskRewardRatio.toFixed(1)}×`
                            : 'OCO'}
                        </span>
                        <span className="text-[var(--om-bear)] font-semibold">
                          SL {popoverSlSubCents ? `$${subCentsToText(popoverSlSubCents)}` : '—'}
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="text-[var(--om-bull)] font-semibold">
                          TP {formatPnlCompact(popoverOcoMetrics.rewardDollars, privacyMode) ?? '—'}
                        </span>
                        <span className="text-[var(--om-warn)] font-bold">
                          {popoverOcoMetrics.riskRewardRatio
                            ? `R:R ${popoverOcoMetrics.riskRewardRatio.toFixed(1)}×`
                            : 'OCO'}
                        </span>
                        <span className="text-[var(--om-bear)] font-semibold">
                          SL{' '}
                          {formatPnlCompact(
                            popoverOcoMetrics.riskDollars !== null
                              ? -popoverOcoMetrics.riskDollars
                              : null,
                            privacyMode,
                          ) ?? '—'}
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="Decrease price by one tick"
                    onClick={() => {
                      const curSc = popoverTargetSubCents ?? liveSpotSubCents ?? 100;
                      const nextSc = stepChartPriceSubCents(curSc, -1, {
                        chartKind: context.chartKind,
                        minTicks,
                      });
                      setPopover((cur) => {
                        if (!cur) return null;
                        const nextLimit = cur.limitManuallyEdited
                          ? cur.limitPriceInput
                          : subCentsToText(
                              computeAutoStopLimitSubCents(
                                nextSc,
                                cur.stopLimitSide,
                                context.chartKind,
                                minTicks,
                              ),
                            );
                        return { ...cur, priceInput: subCentsToText(nextSc), limitPriceInput: nextLimit };
                      });
                    }}
                    className="h-7 w-7 rounded-[5px] bg-[var(--arc-surface-1)] border border-[var(--om-border)] hover:bg-[var(--arc-surface-3)] inline-flex items-center justify-center text-[var(--om-text)] shrink-0"
                  >
                    <Minus className="w-3 h-3" />
                  </button>
                  <div className="relative flex-1">
                    <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 font-mono-num text-xs text-[var(--om-text-secondary)]">
                      $
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      data-testid="chart-order-price-input"
                      aria-label="Order or stop price"
                      value={popover.priceInput}
                      onChange={(e) => {
                        const rawVal = e.target.value;
                        const parsed = parseInputSubCents(rawVal);
                        setPopover((cur) => {
                          if (!cur) return null;
                          const nextLimit =
                            !parsed || cur.limitManuallyEdited
                              ? cur.limitPriceInput
                              : subCentsToText(
                                  computeAutoStopLimitSubCents(
                                    parsed,
                                    cur.stopLimitSide,
                                    context.chartKind,
                                    minTicks,
                                  ),
                                );
                          return { ...cur, priceInput: rawVal, limitPriceInput: nextLimit };
                        });
                      }}
                      className="w-full h-7 pl-5 pr-2 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--om-border-strong)] font-mono-num text-xs font-bold text-[var(--om-text)] focus:outline-none focus:border-[var(--om-bull)]"
                    />
                  </div>
                  <button
                    type="button"
                    aria-label="Increase price by one tick"
                    onClick={() => {
                      const curSc = popoverTargetSubCents ?? liveSpotSubCents ?? 100;
                      const nextSc = stepChartPriceSubCents(curSc, 1, {
                        chartKind: context.chartKind,
                        minTicks,
                      });
                      setPopover((cur) => {
                        if (!cur) return null;
                        const nextLimit = cur.limitManuallyEdited
                          ? cur.limitPriceInput
                          : subCentsToText(
                              computeAutoStopLimitSubCents(
                                nextSc,
                                cur.stopLimitSide,
                                context.chartKind,
                                minTicks,
                              ),
                            );
                        return { ...cur, priceInput: subCentsToText(nextSc), limitPriceInput: nextLimit };
                      });
                    }}
                    className="h-7 w-7 rounded-[5px] bg-[var(--arc-surface-1)] border border-[var(--om-border)] hover:bg-[var(--arc-surface-3)] inline-flex items-center justify-center text-[var(--om-text)] shrink-0"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                </div>

                {effectiveAction === 'STOP_LIMIT' && (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2 text-[10px]">
                      <span className="font-mono-num text-[var(--om-text-secondary)]">Side</span>
                      <div className="inline-flex p-0.5 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--om-border)] font-display font-semibold">
                        {(['buy', 'sell'] as const).map((s) => (
                          <button
                            key={s}
                            type="button"
                            data-testid={`chart-stop-limit-side-${s}`}
                            onClick={() =>
                              setPopover((cur) => {
                                if (!cur) return null;
                                const baseSc = parseInputSubCents(cur.priceInput) ?? liveSpotSubCents ?? 100;
                                const nextLimit = cur.limitManuallyEdited
                                  ? cur.limitPriceInput
                                  : subCentsToText(
                                      Math.max(
                                        100,
                                        snapChartPriceSubCents(
                                          (baseSc +
                                            (s === 'sell' ? -1 : 1) *
                                              Math.max(100, Math.round(baseSc * 0.002))) /
                                            SUBCENTS_PER_DOLLAR,
                                          { chartKind: context.chartKind, minTicks },
                                        ),
                                      ),
                                    );
                                return { ...cur, stopLimitSide: s, limitPriceInput: nextLimit };
                              })
                            }
                            className={`px-2 h-[18px] rounded-[3px] capitalize transition-colors ${
                              popover.stopLimitSide === s
                                ? s === 'buy'
                                  ? 'bg-[var(--om-bull)] text-[#111214]'
                                  : 'bg-[var(--om-bear)] text-white'
                                : 'text-[var(--om-text-secondary)] hover:text-[var(--om-text)]'
                            }`}
                          >
                            {s}
                          </button>
                        ))}
                      </div>
                    </div>
                    <label className="flex items-center justify-between gap-2">
                      <span className="font-mono-num text-[10px] text-[var(--om-text-secondary)] shrink-0">
                        Limit Price
                      </span>
                      <div className="relative w-32">
                        <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 font-mono-num text-xs text-[var(--om-text-secondary)]">
                          $
                        </span>
                        <input
                          type="text"
                          inputMode="decimal"
                          data-testid="chart-stop-limit-input"
                          value={popover.limitPriceInput}
                          onChange={(e) =>
                            setPopover((cur) =>
                              cur
                                ? {
                                    ...cur,
                                    limitPriceInput: e.target.value,
                                    limitManuallyEdited: true,
                                  }
                                : null,
                            )
                          }
                          className="w-full h-6 pl-5 pr-2 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--om-border)] font-mono-num text-data font-semibold text-[var(--om-text)] focus:outline-none"
                        />
                      </div>
                    </label>
                  </div>
                )}

                {popoverPnl?.projectedPnlDollars !== null && popoverPnl?.projectedPnlDollars !== undefined && (
                  <div className="flex items-center justify-between px-2 py-0.5 rounded-[4px] bg-[var(--arc-surface-0)] font-mono-num text-[10px]">
                    <span className="text-[var(--om-text-secondary)]">Est. P&amp;L at level</span>
                    <span
                      className={`font-bold ${
                        popoverPnl.projectedPnlDollars >= 0
                          ? 'text-[var(--om-bull)]'
                          : 'text-[var(--om-bear)]'
                      }`}
                    >
                      {formatPnlCompact(popoverPnl.projectedPnlDollars, privacyMode)}
                      {popoverPnl.projectedPnlPct !== null && !privacyMode
                        ? ` (${popoverPnl.projectedPnlPct >= 0 ? '+' : ''}${popoverPnl.projectedPnlPct.toFixed(1)}%)`
                        : ''}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Equity Stop Execution Path: Native Broker Stop vs Server Auto-Trigger */}
            {popover.target === 'equity' &&
              (effectiveAction === 'STOP_LOSS' || effectiveAction === 'BUY_STOP') && (
                <div className="flex items-center justify-between gap-2 text-[10px]">
                  <span className="font-mono-num text-[var(--om-text-secondary)] inline-flex items-center gap-1">
                    <span>Route via</span>
                    {isEquitySessionOutsideRth(context.equityMarketSession) && (
                      <span className="px-1 rounded bg-[var(--tone-warn-bg)] text-[var(--tone-warn-text)] text-[9px] font-bold">
                        {context.equityMarketSession === 'OVERNIGHT_24H' ? '24H' : 'EXT'}
                      </span>
                    )}
                  </span>
                  <div className="inline-flex p-0.5 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--om-border)] font-display font-semibold">
                    {(
                      [
                        { id: 'broker' as const, label: 'Broker Stop' },
                        { id: 'trigger' as const, label: 'Auto Trigger' },
                      ] as const
                    ).map((opt) => {
                      const brokerDisabled =
                        opt.id === 'broker' &&
                        isEquitySessionOutsideRth(context.equityMarketSession);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={brokerDisabled}
                          title={
                            brokerDisabled
                              ? 'Broker Stop-Market is RTH only — use Auto Trigger for Extended/24H hours'
                              : undefined
                          }
                          data-testid={`chart-stop-via-${opt.id}`}
                          onClick={() =>
                            setPopover((cur) => (cur ? { ...cur, stopVia: opt.id } : null))
                          }
                          className={`px-1.5 h-[18px] rounded-[3px] transition-colors ${
                            brokerDisabled
                              ? 'opacity-40 cursor-not-allowed text-[var(--om-text-muted)]'
                              : popover.stopVia === opt.id
                                ? 'bg-[var(--om-text)] text-[var(--arc-surface-0)]'
                                : 'text-[var(--om-text-secondary)] hover:text-[var(--om-text)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

            {/* Quantity / Exit % + TIF / Exit Style Row */}
            <div className="flex items-center justify-between gap-1.5">
              {isExitPercentTrigger ? (
                <>
                  <div className="inline-flex items-center gap-0.5">
                    {([25, 50, 75, 100] as const).map((pct) => (
                      <button
                        key={pct}
                        type="button"
                        onClick={() =>
                          setPopover((cur) => (cur ? { ...cur, exitPercent: pct } : null))
                        }
                        className={`h-6 px-1.5 rounded-[4px] border font-mono-num text-[10px] font-semibold ${
                          popover.exitPercent === pct
                            ? 'bg-[var(--om-text)] text-[var(--arc-surface-0)] border-transparent'
                            : 'bg-[var(--arc-surface-1)] border-[var(--om-border)] text-[var(--om-text-secondary)] hover:text-[var(--om-text)]'
                        }`}
                      >
                        {pct}%
                      </button>
                    ))}
                  </div>
                  <div className="inline-flex p-0.5 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--om-border)] font-mono-num text-[10px] font-semibold">
                    {(['SMART', 'MKT'] as const).map((style) => (
                      <button
                        key={style}
                        type="button"
                        onClick={() =>
                          setPopover((cur) => (cur ? { ...cur, exitStyle: style } : null))
                        }
                        className={`px-1.5 h-[18px] rounded-[3px] ${
                          popover.exitStyle === style
                            ? 'bg-[var(--om-text)] text-[var(--arc-surface-0)]'
                            : 'text-[var(--om-text-secondary)]'
                        }`}
                      >
                        {style}
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-1 min-w-0">
                    <input
                      type="text"
                      inputMode="decimal"
                      data-testid="chart-order-qty-input"
                      aria-label="Quantity"
                      value={popover.qtyInput}
                      onChange={(e) =>
                        setPopover((cur) => (cur ? { ...cur, qtyInput: e.target.value } : null))
                      }
                      className="w-14 h-6 px-1.5 rounded-[4px] bg-[var(--arc-surface-0)] border border-[var(--om-border)] font-mono-num text-data font-bold text-[var(--om-text)] focus:outline-none"
                    />
                    <div className="inline-flex items-center gap-0.5">
                      {(popover.target === 'option' ? [1, 2, 5] : [10, 25, 100]).map((q) => (
                        <button
                          key={q}
                          type="button"
                          onClick={() =>
                            setPopover((cur) => (cur ? { ...cur, qtyInput: String(q) } : null))
                          }
                          className="h-6 px-1.5 rounded-[4px] bg-[var(--arc-surface-1)] border border-[var(--om-border)] hover:bg-[var(--arc-surface-3)] font-mono-num text-[10px] font-semibold text-[var(--om-text-secondary)] hover:text-[var(--om-text)]"
                        >
                          {q}
                        </button>
                      ))}
                      {((popover.target === 'equity' &&
                        context.equityPosition &&
                        context.equityPosition.quantity > 0) ||
                        (popover.target === 'option' &&
                          activeOptionPosition &&
                          activeOptionPosition.quantity > 0)) && (
                        <button
                          type="button"
                          onClick={() => {
                            const outsideRthAll = isEquitySessionOutsideRth(
                              context.equityMarketSession,
                            );
                            const eqMaxRaw =
                              context.equityPosition?.availableQty ??
                              context.equityPosition?.quantity ??
                              0;
                            const maxQ =
                              popover.target === 'equity'
                                ? outsideRthAll
                                  ? Math.floor(eqMaxRaw)
                                  : floorShareQty(eqMaxRaw)
                                : (activeOptionPosition?.availableQty ??
                                  activeOptionPosition?.quantity ??
                                  0);
                            if (maxQ > 0) {
                              setPopover((cur) => (cur ? { ...cur, qtyInput: String(maxQ) } : null));
                            }
                          }}
                          className="h-6 px-1.5 rounded-[4px] bg-[var(--tone-warn-bg)] border border-[var(--tone-warn-border)] font-mono-num text-[10px] font-semibold text-[var(--tone-warn-text)]"
                        >
                          All
                        </button>
                      )}
                    </div>
                  </div>
                  {isEntryQtyTrigger ? (
                    <div className="inline-flex p-0.5 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--om-border)] font-mono-num text-[10px] font-semibold shrink-0">
                      {(['SMART', 'MKT'] as const).map((style) => (
                        <button
                          key={style}
                          type="button"
                          onClick={() =>
                            setPopover((cur) => (cur ? { ...cur, exitStyle: style } : null))
                          }
                          className={`px-1.5 h-[18px] rounded-[3px] ${
                            popover.exitStyle === style
                              ? 'bg-[var(--om-text)] text-[var(--arc-surface-0)]'
                              : 'text-[var(--om-text-secondary)]'
                          }`}
                        >
                          {style}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="inline-flex p-0.5 rounded-[5px] bg-[var(--arc-surface-0)] border border-[var(--om-border)] font-mono-num text-[10px] font-semibold shrink-0">
                      {(['gfd', 'gtc'] as const).map((tif) => (
                        <button
                          key={tif}
                          type="button"
                          onClick={() => setPopover((cur) => (cur ? { ...cur, tif } : null))}
                          className={`px-1.5 h-[18px] rounded-[3px] uppercase ${
                            popover.tif === tif
                              ? 'bg-[var(--om-text)] text-[var(--arc-surface-0)]'
                              : 'text-[var(--om-text-secondary)]'
                          }`}
                        >
                          {tif}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Guardrail / Error Banner */}
            {(executionBlock || formError) && (
              <div className="flex items-center justify-between gap-2 px-2 py-1 rounded-[5px] bg-[var(--banner-warn-bg)] border border-[var(--banner-warn-border)] text-[var(--banner-warn-text)] text-[10px]">
                <span className="inline-flex items-center gap-1 min-w-0 truncate">
                  <ShieldAlert className="w-3 h-3 shrink-0" />
                  <span className="truncate">{formError ?? executionBlock?.reason}</span>
                </span>
                {executionBlock?.canEnableLive && context.onToggleTradingMode && (
                  <button
                    type="button"
                    data-testid="chart-popover-enable-live"
                    onClick={() => void context.onToggleTradingMode?.('LIVE')}
                    className="px-1.5 h-5 rounded bg-[var(--om-bull)] text-[#111214] font-display font-bold text-[10px] shrink-0"
                  >
                    Go LIVE
                  </button>
                )}
                {!executionBlock &&
                  formError &&
                  !popover.ackCollarOverride &&
                  (effectiveAction === 'BUY_LIMIT' ||
                    effectiveAction === 'SELL_LIMIT' ||
                    effectiveAction === 'STOP_LIMIT') && (
                    <button
                      type="button"
                      data-testid="chart-popover-collar-override"
                      onClick={() => {
                        setPopover((cur) => (cur ? { ...cur, ackCollarOverride: true } : null));
                        setFormError(null);
                      }}
                      className="px-1.5 h-5 rounded bg-[var(--tone-warn-bg)] border border-[var(--tone-warn-border)] text-[var(--tone-warn-text)] font-display font-bold text-[10px] shrink-0"
                    >
                      Override Collar
                    </button>
                  )}
              </div>
            )}

            {/* Safety-Gated Primary Submit Button (Keyed on full order identity so edits reset SAFE/HOLD!) */}
            <HoldConfirmButton
              key={`${context.accountNumber ?? ''}:${context.symbol}:${context.optionId ?? ''}:${popover.selectedOptionId ?? ''}:${popover.target}:${effectiveAction}:${popover.stopLimitSide}:${popover.priceInput}:${popover.limitPriceInput}:${popover.tpPriceInput}:${popover.slPriceInput}:${popover.qtyInput}:${popover.tif}:${popover.stopVia}:${popover.exitPercent}:${popover.exitStyle}:${popover.ackCollarOverride ? '1' : '0'}:${context.safetyMode}`}
              mode={context.safetyMode}
              requireHoldEvenWhenOneClick={isOpeningShortOption}
              holdDurationMs={isOpeningShortOption ? 220 : undefined}
              tone={
                effectiveAction === 'STOP_LIMIT'
                  ? popover.stopLimitSide === 'buy'
                    ? 'emerald'
                    : 'crimson'
                  : toneToHoldTone(activeActionMeta?.tone ?? 'warn')
              }
              size="sm"
              dataTestId="chart-order-submit-btn"
              disabled={Boolean(executionBlock) || submitting}
              disabledTitle={executionBlock?.reason}
              label={
                submitting
                  ? 'Routing…'
                  : effectiveAction === 'OCO_BRACKET'
                    ? `Arm OCO (${popover.exitPercent}%)`
                    : effectiveAction === 'STOP_LIMIT'
                      ? `${popover.stopLimitSide === 'buy' ? 'Buy' : 'Sell'} Stop-Limit @ $${popover.priceInput || '—'}`
                      : `${activeActionMeta?.label ?? 'Submit'} @ $${popover.priceInput || '—'}`
              }
              confirmLabel={
                effectiveAction === 'OCO_BRACKET'
                  ? 'Confirm Arm OCO'
                  : effectiveAction === 'STOP_LIMIT'
                    ? `Confirm ${popover.stopLimitSide === 'buy' ? 'Buy' : 'Sell'} Stp-Lmt @ $${popover.priceInput}`
                    : `Confirm ${activeActionMeta?.shortLabel ?? 'Order'} @ $${popover.priceInput}`
              }
              onExecute={handleSubmitPopover}
              className="w-full"
            />
          </div>,
          document.body,
        )}
    </>
  );
};
