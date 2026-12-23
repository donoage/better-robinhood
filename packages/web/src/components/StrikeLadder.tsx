import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeDte,
  computeMidSubCents,
  SUBCENTS_PER_DOLLAR,
  type ChainSnapshot,
  type OptionAction,
  type OptionContractQuote,
  type OrderExecutionType,
  type StrikeRow,
} from '@better-robinhood/shared';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { cockpitApi } from '../api/client';
import { PRIVACY_MASK_QTY, usePrivacyMode } from '../state/privacyMode';
import { type ExecutionSafetyMode, useHoldAction } from '../hooks/useHoldAction';
import { computeExpectedMoveSubCents, estimateOptionPopPct } from '../lib/chartsAndAnalytics';
import {
  formatPct,
  formatStrike,
  formatStrikeCompact,
  formatSubCentsPlain,
  usePriceFlashRef,
} from '../utils/format';
import { HoldConfirmButton } from './HoldConfirmButton';
import { Sparkline } from './Sparkline';

export type ChainViewMode = 'straddle' | 'calls' | 'puts';
export type StrikeRadius = 6 | 12 | 20 | 50;

function formatDeltaCell(delta: number | null | undefined): string {
  if (delta == null || !Number.isFinite(delta)) return '—';
  if (Math.abs(delta) < 0.005) return '0.00';
  return delta.toFixed(2);
}

function formatGammaCell(gamma: number | null | undefined): string {
  if (gamma == null || !Number.isFinite(gamma)) return '—';
  const abs = Math.abs(gamma);
  if (abs < 0.0005) return '.000';
  if (abs >= 1) return gamma.toFixed(2);
  const compact = abs.toFixed(3).replace(/^0/, '');
  return gamma < 0 ? `-${compact}` : compact;
}

function computeContractLivePop(
  quote: OptionContractQuote | null | undefined,
  spotDollars: number,
  dte: number,
): { popPct: number; breakevenDollars: number } | null {
  if (!quote || spotDollars <= 0 || quote.strikeSubCents <= 0) return null;
  const midSubCents =
    quote.bidSubCents > 0 && quote.askSubCents > 0
      ? computeMidSubCents(quote.bidSubCents, quote.askSubCents, quote.minTicks)
      : quote.markSubCents > 0
        ? quote.markSubCents
        : quote.lastTradeSubCents;
  const strikeDollars = quote.strikeSubCents / SUBCENTS_PER_DOLLAR;
  const midDollars = midSubCents > 0 ? midSubCents / SUBCENTS_PER_DOLLAR : 0;
  const breakevenDollars =
    quote.optionType === 'call'
      ? strikeDollars + midDollars
      : Math.max(0.01, strikeDollars - midDollars);
  const popPct = estimateOptionPopPct({
    optionType: quote.optionType,
    action: 'BTO',
    spotDollars,
    breakevenDollars,
    delta: quote.delta,
    iv: quote.impliedVolatility,
    dte,
  });
  if (popPct == null) return null;
  return { popPct, breakevenDollars };
}

function popTextClass(popPct: number | null | undefined): string {
  if (popPct == null) return 'text-[#646A75]';
  if (popPct >= 50) return 'text-[#26A69A]/90';
  if (popPct >= 30) return 'text-[#C6CBD6]';
  return 'text-[#646A75]';
}

export function getVisibleStrikes(chain: ChainSnapshot | null, strikeRadius: StrikeRadius): StrikeRow[] {
  // Descending order: highest strike at top, lowest strike at bottom (matches chart/DOM price axis)
  const allDesc = [...(chain?.strikes ?? [])].sort((a, b) => b.strikeSubCents - a.strikeSubCents);
  if (allDesc.length === 0) return [];
  if (strikeRadius >= 50) return allDesc;
  const spot = chain?.underlyingPriceSubCents ?? 0;
  let closestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < allDesc.length; i++) {
    const dist = Math.abs(allDesc[i]!.strikeSubCents - spot);
    if (dist < bestDist) {
      bestDist = dist;
      closestIdx = i;
    }
  }
  const start = Math.max(0, closestIdx - strikeRadius);
  const end = Math.min(allDesc.length, closestIdx + strikeRadius + 1);
  return allDesc.slice(start, end);
}

export interface LoadedTicketSelection {
  quote: OptionContractQuote;
  action: OptionAction;
  limitPriceSubCents: number;
  pegSource: 'BID' | 'MID' | 'ASK';
}

interface StrikeLadderProps {
  chain: ChainSnapshot | null;
  viewMode: ChainViewMode;
  strikeRadius: StrikeRadius;
  selectedOptionId: string | null;
  focusedStrikeIndex: number;
  directFireEnabled: boolean;
  safetyMode: ExecutionSafetyMode;
  isLiveMode?: boolean;
  isFrozenQuotes: boolean;
  isStaleTransition?: boolean;
  isChainLoading?: boolean;
  ticketQty: number;
  orderType: OrderExecutionType;
  tradableOptionIds?: ReadonlySet<string>;
  flatteningOptionIds?: ReadonlySet<string>;
  lockedOptionIds?: ReadonlySet<string>;
  flattenLockedOptionIds?: ReadonlySet<string>;
  heldQtyByOptionId?: ReadonlyMap<string, number>;
  onSelectContract: (selection: LoadedTicketSelection) => void;
  onDirectLadderOrder: (quote: OptionContractQuote, action: OptionAction) => Promise<void>;
  onFlattenContract?: (quote: OptionContractQuote, heldQty: number) => Promise<void>;
  onFocusStrikeIndex?: (idx: number) => void;
}

interface StrikeFlattenButtonProps {
  quote: OptionContractQuote;
  heldQty: number;
  safetyMode: ExecutionSafetyMode;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  isTradable: boolean;
  isStaleTransition?: boolean;
  isFlattening?: boolean;
  isLocked?: boolean;
  compact?: boolean;
  onFlattenContract: (quote: OptionContractQuote, heldQty: number) => Promise<void>;
}

const StrikeFlattenButton = React.memo<StrikeFlattenButtonProps>(
  ({
    quote,
    heldQty,
    safetyMode,
    isLiveMode,
    isFrozenQuotes,
    isTradable,
    isStaleTransition = false,
    isFlattening = false,
    isLocked = false,
    compact = false,
    onFlattenContract,
  }) => {
    const absQty = Math.abs(heldQty);
    const privacyMode = usePrivacyMode();
    const displayQty = privacyMode ? PRIVACY_MASK_QTY : String(absQty);
    const isShort = heldQty < 0;
    const cp = quote.optionType === 'call' ? 'C' : 'P';
    const contractText = `${quote.symbol} ${formatStrikeCompact(quote.strikeSubCents)}${cp}`;
    const disabled =
      !isLiveMode ||
      safetyMode === 'SAFE' ||
      isFrozenQuotes ||
      !isTradable ||
      isStaleTransition ||
      isFlattening ||
      isLocked;
    const requireHold = true;

    const disabledTitle = isFlattening
      ? `Flattening ${contractText}…`
      : isLocked
        ? `${contractText} — order transition in progress`
        : isStaleTransition
          ? 'Chain switching — wait for fresh quotes'
          : !isTradable
            ? `${contractText} (${isShort ? 'SHORT' : 'LONG'} ${displayQty}×) — position in read-only account`
            : !isLiveMode
              ? `${contractText} (${isShort ? 'SHORT' : 'LONG'} ${displayQty}×) — enable LIVE mode to flatten`
              : safetyMode === 'SAFE'
                ? `${contractText} (${isShort ? 'SHORT' : 'LONG'} ${displayQty}×) — ARM execution in top bar to flatten`
                : `${contractText} — quotes FROZEN, refresh before flattening`;

    const holdHint = `Flatten ALL ${displayQty}× ${contractText} (${
      isShort ? 'SHORT' : 'LONG'
    }) — cancels resting orders & closes full position (Hold 220ms)`;

    const handleHoverWarm = useCallback(() => {
      if (isLiveMode && quote.optionId) {
        void cockpitApi.warmQuote(quote.optionId, { source: 'hover' });
      }
    }, [isLiveMode, quote.optionId]);

    const handleWarmStart = useCallback(() => {
      if (isLiveMode && quote.optionId) {
        void cockpitApi.warmQuote(quote.optionId, { source: 'intent' });
      }
    }, [isLiveMode, quote.optionId]);

    const handleExecute = useCallback(() => {
      return onFlattenContract(quote, heldQty);
    }, [onFlattenContract, quote, heldQty]);

    return (
      <div
        className="inline-flex items-center justify-center shrink-0"
        onMouseEnter={handleHoverWarm}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') e.stopPropagation();
        }}
        onKeyUp={(e) => {
          if (e.key !== 'Escape') e.stopPropagation();
        }}
      >
        <HoldConfirmButton
          mode={safetyMode}
          tone="crimson"
          size="xs"
          holdDurationMs={220}
          requireHoldEvenWhenOneClick={requireHold}
          disabled={disabled}
          disabledTitle={disabledTitle}
          holdHint={holdHint}
          onWarmStart={handleWarmStart}
          onExecute={handleExecute}
          dataTestId={`strike-flatten-${quote.optionType}-${quote.optionId}`}
          className={`!h-[19px] !rounded-[4px] font-mono-num tabular-nums !leading-none !font-bold ${
            compact ? '!px-1 @[560px]:!text-compact !text-2xs' : '!px-1.5 !text-compact'
          } ${
            disabled
              ? isShort
                ? '!bg-[#C96240]/12 !border-[#C96240]/35 !text-[#DE9A84]/85'
                : '!bg-[#D1594D]/10 !border-[#D1594D]/30 !text-[#DE6E62]/80'
              : isShort
                ? 'hazard-stripe-short text-[#FFD1C9] hover:!border-[#C96240]'
                : '!bg-[#D1594D]/18 !border-[#D1594D]/55 !text-[#DE6E62] hover:!bg-[#D1594D]/30 hover:!text-white'
          }`}
          label={
            isFlattening ? (
              <span>…</span>
            ) : compact ? (
              <span title={holdHint} className="whitespace-nowrap">
                <span className="@[545px]:hidden">✕{displayQty}</span>
                <span className="hidden @[545px]:inline">FLAT {displayQty}</span>
              </span>
            ) : (
              <span title={holdHint} className="whitespace-nowrap">
                FLAT {displayQty}
              </span>
            )
          }
          confirmLabel={`FLAT ${displayQty}`}
          executingLabel="…"
        />
      </div>
    );
  },
);
StrikeFlattenButton.displayName = 'StrikeFlattenButton';

interface TickCellButtonProps {
  quote: OptionContractQuote | null;
  contractKey: string;
  priceSubCents: number;
  sizeRatio: number;
  side: 'bid' | 'ask';
  action: OptionAction;
  directFireActive: boolean;
  isLiveMode: boolean;
  safetyMode: ExecutionSafetyMode;
  ticketQty: number;
  orderType: OrderExecutionType;
  heldQty: number;
  rowIndex: number;
  onSelectSide: (
    quote: OptionContractQuote | null,
    heldQty: number,
    side: 'bid' | 'ask',
    rowIndex: number,
  ) => void;
  onDirectFire: (quote: OptionContractQuote, action: OptionAction) => Promise<void>;
}

const TickCellSelectButton = React.memo<{
  quote: OptionContractQuote | null;
  contractKey: string;
  priceSubCents: number;
  sizeRatio: number;
  side: 'bid' | 'ask';
  action: OptionAction;
  heldQty: number;
  rowIndex: number;
  onSelectSide: (
    quote: OptionContractQuote | null,
    heldQty: number,
    side: 'bid' | 'ask',
    rowIndex: number,
  ) => void;
}>(
  ({
    quote,
    contractKey,
    priceSubCents,
    sizeRatio,
    side,
    action,
    heldQty,
    rowIndex,
    onSelectSide,
  }) => {
    const overnightLiveMarkSubCents =
      priceSubCents <= 0 &&
      quote?.overnightMarkOnly &&
      !quote?.overnightStaleRth &&
      quote.markSubCents > 0
        ? quote.markSubCents
        : 0;
    const overnightStaleRefMarkSubCents =
      priceSubCents <= 0 &&
      overnightLiveMarkSubCents <= 0 &&
      quote?.overnightStaleRth &&
      quote.markSubCents > 0
        ? quote.markSubCents
        : 0;
    const displayPriceSubCents =
      priceSubCents > 0
        ? priceSubCents
        : overnightLiveMarkSubCents > 0
          ? overnightLiveMarkSubCents
          : overnightStaleRefMarkSubCents;
    const flashRef = usePriceFlashRef(displayPriceSubCents, contractKey);

    const handleSelectClick = useCallback(
      (e: React.MouseEvent) => {
        e.stopPropagation();
        onSelectSide(quote, heldQty, side, rowIndex);
      },
      [onSelectSide, quote, heldQty, side, rowIndex],
    );

    const tooltip = quote?.overnightStaleRth
      ? quote.markSubCents > 0
        ? `Prior RTH Mark $${formatSubCentsPlain(quote.markSubCents)} (awaiting live GTH 24/5 print — execution blocked until fresh GTH mark)`
        : `Overnight GTH quote stale (awaiting live 24/5 mark) — click to inspect`
      : quote?.overnightMarkOnly
        ? `GTH 15s Mark $${formatSubCentsPlain(quote.markSubCents)} (NBBO paused overnight) — click to load ${action}`
        : side === 'bid'
          ? action === 'STC'
            ? 'Load STC (Sell to Close) @ BID'
            : 'Load STO (Sell to Open SHORT) @ BID'
          : action === 'BTC'
            ? 'Load BTC (Cover Short) @ ASK'
            : 'Load BTO (Buy to Open) @ ASK';

    const baseColorClass =
      side === 'bid'
        ? 'bg-transparent hover:bg-white/[0.07] text-[#26A69A] border border-transparent hover:border-white/[0.09]'
        : 'bg-transparent hover:bg-white/[0.07] text-[#D1594D] border border-transparent hover:border-white/[0.09]';

    return (
      <button
        type="button"
        data-cell={side}
        title={tooltip}
        onClick={handleSelectClick}
        className={`relative w-full h-[21px] rounded-[4px] font-mono-num tabular-nums text-data @[560px]:text-xs leading-none font-semibold overflow-hidden flex items-center justify-center shrink-0 select-none ${baseColorClass}`}
      >
        {sizeRatio > 0 && priceSubCents > 0 && (
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute inset-0 ${
              side === 'bid'
                ? 'origin-right bg-[#26A69A]/[0.08]'
                : 'origin-left bg-[#D1594D]/[0.08]'
            }`}
            style={{ transform: `scaleX(${sizeRatio})` }}
          />
        )}
        <span ref={flashRef} aria-hidden="true" className="tick-flash-overlay" />
        <span className="relative z-10">
          {priceSubCents > 0 ? (
            formatSubCentsPlain(priceSubCents)
          ) : overnightLiveMarkSubCents > 0 ? (
            <span className="opacity-70">{formatSubCentsPlain(overnightLiveMarkSubCents)}</span>
          ) : overnightStaleRefMarkSubCents > 0 ? (
            <span className="text-[#6E7582] opacity-75">
              {formatSubCentsPlain(overnightStaleRefMarkSubCents)}
            </span>
          ) : (
            '—'
          )}
        </span>
      </button>
    );
  },
);
TickCellSelectButton.displayName = 'TickCellSelectButton';

const TickCellDirectFireButton = React.memo<TickCellButtonProps>(
  ({
    quote,
    contractKey,
    priceSubCents,
    sizeRatio,
    side,
    action,
    isLiveMode,
    safetyMode,
    ticketQty,
    orderType,
    onDirectFire,
  }) => {
    const flashRef = usePriceFlashRef(priceSubCents, contractKey);
    const isShortEntry = action === 'STO';
    const isOpeningMarket = (action === 'BTO' || action === 'STO') && orderType === 'market';

    const handleDirectExecute = useCallback(() => {
      if (!quote) return;
      return onDirectFire(quote, action);
    }, [quote, action, onDirectFire]);

    const handleHoverWarm = useCallback(() => {
      if (isLiveMode && quote?.optionId) {
        void cockpitApi.warmQuote(quote.optionId, { source: 'hover' });
      }
    }, [isLiveMode, quote?.optionId]);

    const handleWarmStart = useCallback(() => {
      if (isLiveMode && quote?.optionId) {
        void cockpitApi.warmQuote(quote.optionId, { source: 'intent' });
      }
    }, [isLiveMode, quote?.optionId]);

    const directHoldMs = isShortEntry || isOpeningMarket ? 220 : 160;
    const hold = useHoldAction({
      mode: safetyMode,
      disabled: false,
      // STO and opening MKT (BTO Market) ALWAYS enforce Hold 220ms even in ARMED_ONE_CLICK;
      // closing MKT/SMART exits (STC/BTC) allow 1-click!
      requireHoldEvenWhenOneClick: isShortEntry || isOpeningMarket,
      holdDurationMs: directHoldMs,
      onExecute: handleDirectExecute,
      onWarmStart: handleWarmStart,
    });

    const modeTag =
      orderType === 'smart_chase' ? 'SMART' : orderType === 'market' ? 'MKT' : 'LMT';

    const tooltip = `⚡ DIRECT ${modeTag} ${action} ${ticketQty}× @ $${formatSubCentsPlain(priceSubCents)} (${
      hold.effectiveMode === 'ARMED_HOLD' ? `Hold ${directHoldMs}ms` : '1-Click'
    })`;

    const baseColorClass =
      side === 'bid'
        ? isShortEntry
          ? 'bg-[#C96240]/12 hover:bg-[#C96240]/22 text-[#DE7A5B] border border-[#C96240]/45 hover:border-[#C96240]/80'
          : 'bg-[#26A69A]/12 hover:bg-[#26A69A]/22 text-[#2EB5A8] border border-[#D4A14B]/35 hover:border-[#26A69A]/70'
        : 'bg-[#D1594D]/12 hover:bg-[#D1594D]/22 text-[#DE6E62] border border-[#D4A14B]/35 hover:border-[#D1594D]/70';

    const sweepGradient =
      action === 'STO'
        ? 'bg-gradient-to-r from-[#C96240]/80 via-[#D1594D]/85 to-[#D4A14B]/90'
        : side === 'bid'
          ? 'bg-gradient-to-r from-[#D1594D]/75 via-[#DE6E62]/85 to-[#D4A14B]/85'
          : 'bg-gradient-to-r from-[#26A69A]/75 via-[#2EB5A8]/85 to-[#6ED2C8]/90';

    return (
      <button
        type="button"
        data-cell={side}
        title={tooltip}
        onMouseEnter={handleHoverWarm}
        className={`relative w-full h-[21px] rounded-[4px] font-mono-num tabular-nums text-data @[560px]:text-xs leading-none font-semibold overflow-hidden flex items-center justify-center shrink-0 select-none ${baseColorClass} ${
          hold.isHolding ? 'border-white/75' : ''
        }`}
        onPointerDown={(e: React.PointerEvent) => {
          e.stopPropagation();
          hold.handlers.onPointerDown(e);
        }}
        onPointerUp={hold.handlers.onPointerUp}
        onPointerLeave={hold.handlers.onPointerLeave}
        onPointerCancel={hold.handlers.onPointerCancel}
        onBlur={hold.handlers.onBlur}
        onKeyDown={hold.handlers.onKeyDown}
        onKeyUp={hold.handlers.onKeyUp}
        onClick={hold.handlers.onClick}
      >
        {sizeRatio > 0 && priceSubCents > 0 && (
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute inset-0 ${
              side === 'bid'
                ? 'origin-right bg-[#26A69A]/[0.08]'
                : 'origin-left bg-[#D1594D]/[0.08]'
            }`}
            style={{ transform: `scaleX(${sizeRatio})` }}
          />
        )}
        <span ref={flashRef} aria-hidden="true" className="tick-flash-overlay" />
        {hold.effectiveMode === 'ARMED_HOLD' && hold.isHolding && (
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute inset-0 hold-sweep-active ${sweepGradient}`}
            style={{ '--hold-ms': `${hold.holdDurationMs}ms` } as React.CSSProperties}
          />
        )}
        <span className="relative z-10">
          {hold.isExecuting ? (
            <span className="text-compact font-bold text-white tracking-tight">…</span>
          ) : hold.isHolding ? (
            <span className="text-compact font-bold text-white tracking-tight">{action}</span>
          ) : (
            formatSubCentsPlain(priceSubCents)
          )}
        </span>
      </button>
    );
  },
);
TickCellDirectFireButton.displayName = 'TickCellDirectFireButton';

const TickCellButton = React.memo<TickCellButtonProps>((props) => {
  const canDirectFire =
    props.directFireActive &&
    Boolean(props.quote) &&
    props.priceSubCents > 0 &&
    !props.quote?.overnightMarkOnly &&
    !props.quote?.overnightStaleRth;

  if (canDirectFire) {
    return <TickCellDirectFireButton {...props} />;
  }
  return (
    <TickCellSelectButton
      quote={props.quote}
      contractKey={props.contractKey}
      priceSubCents={props.priceSubCents}
      sizeRatio={props.sizeRatio}
      side={props.side}
      action={props.action}
      heldQty={props.heldQty}
      rowIndex={props.rowIndex}
      onSelectSide={props.onSelectSide}
    />
  );
});
TickCellButton.displayName = 'TickCellButton';

function isSameStrikeQuoteDisplay(
  a: OptionContractQuote | null,
  b: OptionContractQuote | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.optionId === b.optionId &&
    a.bidSubCents === b.bidSubCents &&
    a.askSubCents === b.askSubCents &&
    a.markSubCents === b.markSubCents &&
    a.lastTradeSubCents === b.lastTradeSubCents &&
    a.bidSize === b.bidSize &&
    a.askSize === b.askSize &&
    a.delta === b.delta &&
    a.gamma === b.gamma &&
    a.openInterest === b.openInterest &&
    a.impliedVolatility === b.impliedVolatility &&
    Boolean(a.overnightMarkOnly) === Boolean(b.overnightMarkOnly) &&
    Boolean(a.overnightStaleRth) === Boolean(b.overnightStaleRth)
  );
}

interface StrikeLadderRowProps {
  row: StrikeRow;
  rowKey: string;
  idx: number;
  viewMode: ChainViewMode;
  callItm: boolean;
  putItm: boolean;
  isFocused: boolean;
  callSelected: boolean;
  putSelected: boolean;
  callOiRatio: number;
  putOiRatio: number;
  callGammaRatio: number;
  putGammaRatio: number;
  callBidSizeRatio: number;
  callAskSizeRatio: number;
  putBidSizeRatio: number;
  putAskSizeRatio: number;
  heldCallQty: number;
  heldPutQty: number;
  callPopPct: number | null;
  callBreakevenDollars: number | null;
  putPopPct: number | null;
  putBreakevenDollars: number | null;
  emBoundarySide: 'upper' | 'lower' | null;
  directFireActive: boolean;
  directHintPrefix: string;
  isLiveMode: boolean;
  safetyMode: ExecutionSafetyMode;
  isFrozenQuotes: boolean;
  isStaleTransition: boolean;
  ticketQty: number;
  orderType: OrderExecutionType;
  privacyMode: boolean;
  callTradable: boolean;
  putTradable: boolean;
  callFlattening: boolean;
  putFlattening: boolean;
  callLocked: boolean;
  putLocked: boolean;
  onSelectSide: (
    quote: OptionContractQuote | null,
    heldQty: number,
    clicked: 'bid' | 'ask' | 'body',
    rowIndex?: number,
  ) => void;
  onDirectFire: (quote: OptionContractQuote, action: OptionAction) => Promise<void>;
  onFlattenContract?: (quote: OptionContractQuote, heldQty: number) => Promise<void>;
}

const StrikeLadderRow = React.memo<StrikeLadderRowProps>(
  ({
    row,
    rowKey,
    idx,
    viewMode,
    callItm,
    putItm,
    isFocused,
    callSelected,
    putSelected,
    callOiRatio,
    putOiRatio,
    callGammaRatio,
    putGammaRatio,
    callBidSizeRatio,
    callAskSizeRatio,
    putBidSizeRatio,
    putAskSizeRatio,
    heldCallQty,
    heldPutQty,
    callPopPct,
    callBreakevenDollars,
    putPopPct,
    putBreakevenDollars,
    emBoundarySide,
    directFireActive,
    directHintPrefix,
    isLiveMode,
    safetyMode,
    isFrozenQuotes,
    isStaleTransition,
    ticketQty,
    orderType,
    privacyMode,
    callTradable,
    putTradable,
    callFlattening,
    putFlattening,
    callLocked,
    putLocked,
    onSelectSide,
    onDirectFire,
    onFlattenContract,
  }) => {
    const callBidAction: OptionAction = heldCallQty > 0 ? 'STC' : 'STO';
    const callAskAction: OptionAction = heldCallQty < 0 ? 'BTC' : 'BTO';
    const putBidAction: OptionAction = heldPutQty > 0 ? 'STC' : 'STO';
    const putAskAction: OptionAction = heldPutQty < 0 ? 'BTC' : 'BTO';

    if (viewMode === 'straddle') {
      const callMidHint =
        heldCallQty > 0 ? 'STC @ MID' : heldCallQty < 0 ? 'BTC @ MID' : 'BTO @ MID';
      const putMidHint =
        heldPutQty > 0 ? 'STC @ MID' : heldPutQty < 0 ? 'BTC @ MID' : 'BTO @ MID';
      return (
        <div
          data-strike-idx={idx}
          className={`grid grid-cols-[minmax(0,1fr)_54px_minmax(0,1fr)] @[480px]:grid-cols-[minmax(0,1fr)_58px_minmax(0,1fr)] @[560px]:grid-cols-[minmax(0,1fr)_68px_minmax(0,1fr)] items-stretch gap-0.5 px-1 border-b border-white/[0.04] hover:bg-white/[0.02] transition-colors duration-100 [contain:layout_style] ${
            isFocused ? 'bg-white/[0.04]' : ''
          }`}
        >
          {/* CALL HALF: [Γ >=480px] | Δ | POP | [Pos/FLAT] | BID | ASK */}
          <div
            onClick={() => onSelectSide(row.call, heldCallQty, 'body', idx)}
            className={`group/half relative grid grid-cols-[34px_27px_minmax(12px,1fr)_40px_40px] @[480px]:grid-cols-[32px_35px_27px_minmax(16px,1fr)_40px_40px] @[560px]:grid-cols-[36px_38px_30px_minmax(16px,1fr)_48px_48px] items-center gap-0.5 @[560px]:gap-1 px-0.5 py-[1.5px] rounded-[5px] cursor-pointer overflow-hidden transition-colors duration-100 ${
              callSelected
                ? 'ring-1 ring-inset ring-[#26A69A]/70 bg-[#26A69A]/[0.11] shadow-[inset_2px_0_0_#26A69A]'
                : callItm
                  ? 'bg-white/[0.025] hover:bg-white/[0.055]'
                  : 'bg-transparent hover:bg-white/[0.03]'
            }`}
          >
            {/* GPU scaleX OI Depth Bar */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 origin-right bg-gradient-to-l from-[#26A69A]/[0.07] to-transparent"
              style={{ transform: `scaleX(${callOiRatio})` }}
            />

            {/* GPU scaleX Subtle Gamma Hairline */}
            {callGammaRatio > 0.08 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute bottom-0 left-0 right-0 h-[1px] origin-right bg-gradient-to-l from-white/25 via-white/8 to-transparent"
                style={{ transform: `scaleX(${callGammaRatio})` }}
              />
            )}

            <span
              title={
                row.call?.gamma != null ? `Call Gamma: ${row.call.gamma.toFixed(4)}` : undefined
              }
              className="hidden @[480px]:block relative z-10 @[480px]:col-start-1 row-start-1 min-w-0 overflow-hidden pl-0.5 @[560px]:pl-1 font-mono-num tabular-nums text-compact leading-none text-[#7A8190]/85 text-left whitespace-nowrap"
            >
              {formatGammaCell(row.call?.gamma)}
            </span>

            <span
              title={
                row.call?.delta != null ? `Call Delta: ${row.call.delta.toFixed(3)}` : undefined
              }
              className="relative z-10 col-start-1 @[480px]:col-start-2 row-start-1 min-w-0 overflow-hidden pl-0.5 @[480px]:pl-0 font-mono-num tabular-nums text-compact @[560px]:text-data leading-none text-[#9BA1AE] text-left @[480px]:text-right whitespace-nowrap"
            >
              {formatDeltaCell(row.call?.delta)}
            </span>

            <span
              data-testid="call-pop-cell"
              title={
                callPopPct != null && callBreakevenDollars != null
                  ? `Live Call POP · Long BTO: ${callPopPct}% · Short STO: ${100 - callPopPct}% · Breakeven $${callBreakevenDollars.toFixed(2)}`
                  : 'Probability unavailable'
              }
              className={`relative z-10 col-start-2 @[480px]:col-start-3 row-start-1 min-w-0 overflow-hidden font-mono-num tabular-nums text-compact leading-none font-medium text-right whitespace-nowrap ${popTextClass(callPopPct)}`}
            >
              {callPopPct != null ? `${callPopPct}%` : '—'}
            </span>

            {/* BID & ASK placed before Pos/Hint in DOM order so pure-CSS ~ sibling hover works without :has() */}
            <div data-cell-wrap="bid" className="relative z-10 col-start-4 @[480px]:col-start-5 row-start-1 min-w-0">
              <TickCellButton
                quote={row.call}
                contractKey={`${row.call?.optionId ?? rowKey}:bid`}
                priceSubCents={row.call?.bidSubCents ?? 0}
                sizeRatio={callBidSizeRatio}
                side="bid"
                action={callBidAction}
                directFireActive={directFireActive}
                isLiveMode={isLiveMode}
                safetyMode={safetyMode}
                ticketQty={ticketQty}
                orderType={orderType}
                heldQty={heldCallQty}
                rowIndex={idx}
                onSelectSide={onSelectSide}
                onDirectFire={onDirectFire}
              />
            </div>
            <div data-cell-wrap="ask" className="relative z-10 col-start-5 @[480px]:col-start-6 row-start-1 min-w-0">
              <TickCellButton
                quote={row.call}
                contractKey={`${row.call?.optionId ?? rowKey}:ask`}
                priceSubCents={row.call?.askSubCents ?? 0}
                sizeRatio={callAskSizeRatio}
                side="ask"
                action={callAskAction}
                directFireActive={directFireActive}
                isLiveMode={isLiveMode}
                safetyMode={safetyMode}
                ticketQty={ticketQty}
                orderType={orderType}
                heldQty={heldCallQty}
                rowIndex={idx}
                onSelectSide={onSelectSide}
                onDirectFire={onDirectFire}
              />
            </div>

            {/* Held Position Flatten Button OR Pure-CSS Hover Action Hint (visually col 3 below 480px, col 4 at >=480px) */}
            {heldCallQty !== 0 && row.call && onFlattenContract ? (
              <div className="relative z-10 col-start-3 @[480px]:col-start-4 row-start-1 min-w-0 h-[20px] flex items-center justify-center overflow-hidden">
                <StrikeFlattenButton
                  quote={row.call}
                  heldQty={heldCallQty}
                  safetyMode={safetyMode}
                  isLiveMode={isLiveMode}
                  isFrozenQuotes={isFrozenQuotes}
                  isTradable={callTradable}
                  isStaleTransition={isStaleTransition}
                  isFlattening={callFlattening}
                  isLocked={callLocked}
                  compact
                  onFlattenContract={onFlattenContract}
                />
              </div>
            ) : heldCallQty !== 0 ? (
              <div className="relative z-10 col-start-3 @[480px]:col-start-4 row-start-1 min-w-0 h-[20px] flex items-center justify-center overflow-hidden">
                <span
                  title={
                    privacyMode
                      ? `Held ${heldCallQty > 0 ? 'LONG' : 'SHORT'} Call (Privacy Mode)`
                      : `Held ${heldCallQty > 0 ? 'LONG' : 'SHORT'} ${Math.abs(heldCallQty)}x Call`
                  }
                  className={`px-0.5 @[500px]:px-1 py-px rounded font-mono-num tabular-nums text-2xs @[500px]:text-2xs leading-none font-bold whitespace-nowrap ${
                    heldCallQty > 0
                      ? 'bg-[#26A69A]/18 text-[#2EB5A8]'
                      : 'hazard-stripe-short text-[#FFD1C9]'
                  }`}
                >
                  {privacyMode
                    ? heldCallQty > 0
                      ? `+${PRIVACY_MASK_QTY}`
                      : `-${PRIVACY_MASK_QTY}`
                    : heldCallQty > 0
                      ? `+${heldCallQty}`
                      : `${heldCallQty}`}
                  <span className="hidden @[500px]:inline">x</span>
                </span>
              </div>
            ) : (
              <div
                aria-hidden="true"
                data-mid-hint={callMidHint}
                data-bid-hint={`${directHintPrefix}${callBidAction} @ BID`}
                data-ask-hint={`${directHintPrefix}${callAskAction} @ ASK`}
                data-bid-sto={callBidAction === 'STO' ? '1' : undefined}
                className="sl-hover-hint relative z-10 col-start-3 @[480px]:col-start-4 row-start-1 min-w-0 h-[20px] hidden @[540px]:block pointer-events-none overflow-hidden"
              />
            )}
          </div>

          {/* CENTER STRIKE COLUMN (Continuous subtle vertical hairline rail framing Call | Strike | Put) */}
          <div
            data-strike-subcents={row.strikeSubCents}
            className="flex items-center justify-center gap-0.5 py-[1.5px] border-x border-white/[0.05] bg-white/[0.02] font-mono-num tabular-nums text-data @[560px]:text-xs leading-none font-bold text-[#F4F5F7] select-none whitespace-nowrap"
          >
            <span>{formatStrike(row.strikeSubCents)}</span>
            {emBoundarySide !== null && (
              <span
                title={
                  emBoundarySide === 'upper'
                    ? 'Upper 1σ Expected Move boundary'
                    : 'Lower 1σ Expected Move boundary'
                }
                className="px-0.5 py-px rounded bg-[#D4A14B]/[0.16] text-2xs font-bold text-[#D4A14B] leading-none shrink-0"
              >
                1σ
              </span>
            )}
          </div>

          {/* PUT HALF: BID | ASK | [Pos/FLAT] | POP | Δ | [Γ >=480px] */}
          <div
            onClick={() => onSelectSide(row.put, heldPutQty, 'body', idx)}
            className={`group/half relative grid grid-cols-[40px_40px_minmax(12px,1fr)_27px_34px] @[480px]:grid-cols-[40px_40px_minmax(16px,1fr)_27px_35px_32px] @[560px]:grid-cols-[48px_48px_minmax(16px,1fr)_30px_38px_36px] items-center gap-0.5 @[560px]:gap-1 px-0.5 py-[1.5px] rounded-[5px] cursor-pointer overflow-hidden transition-colors duration-100 ${
              putSelected
                ? 'ring-1 ring-inset ring-[#D1594D]/70 bg-[#D1594D]/[0.11] shadow-[inset_-2px_0_0_#D1594D]'
                : putItm
                  ? 'bg-white/[0.025] hover:bg-white/[0.055]'
                  : 'bg-transparent hover:bg-white/[0.03]'
            }`}
          >
            {/* GPU scaleX OI Depth Bar */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 origin-left bg-gradient-to-r from-[#D1594D]/[0.07] to-transparent"
              style={{ transform: `scaleX(${putOiRatio})` }}
            />

            {/* GPU scaleX Subtle Gamma Hairline */}
            {putGammaRatio > 0.08 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute bottom-0 left-0 right-0 h-[1px] origin-left bg-gradient-to-r from-white/25 via-white/8 to-transparent"
                style={{ transform: `scaleX(${putGammaRatio})` }}
              />
            )}

            <div data-cell-wrap="bid" className="relative z-10 col-start-1 row-start-1 min-w-0">
              <TickCellButton
                quote={row.put}
                contractKey={`${row.put?.optionId ?? rowKey}:bid`}
                priceSubCents={row.put?.bidSubCents ?? 0}
                sizeRatio={putBidSizeRatio}
                side="bid"
                action={putBidAction}
                directFireActive={directFireActive}
                isLiveMode={isLiveMode}
                safetyMode={safetyMode}
                ticketQty={ticketQty}
                orderType={orderType}
                heldQty={heldPutQty}
                rowIndex={idx}
                onSelectSide={onSelectSide}
                onDirectFire={onDirectFire}
              />
            </div>
            <div data-cell-wrap="ask" className="relative z-10 col-start-2 row-start-1 min-w-0">
              <TickCellButton
                quote={row.put}
                contractKey={`${row.put?.optionId ?? rowKey}:ask`}
                priceSubCents={row.put?.askSubCents ?? 0}
                sizeRatio={putAskSizeRatio}
                side="ask"
                action={putAskAction}
                directFireActive={directFireActive}
                isLiveMode={isLiveMode}
                safetyMode={safetyMode}
                ticketQty={ticketQty}
                orderType={orderType}
                heldQty={heldPutQty}
                rowIndex={idx}
                onSelectSide={onSelectSide}
                onDirectFire={onDirectFire}
              />
            </div>

            {/* Held Position Flatten Button OR Pure-CSS Hover Action Hint (explicit col-start-3 so hidden hint <540px never shifts POP/Δ/Γ) */}
            {heldPutQty !== 0 && row.put && onFlattenContract ? (
              <div className="relative z-10 col-start-3 row-start-1 min-w-0 h-[20px] flex items-center justify-center overflow-hidden">
                <StrikeFlattenButton
                  quote={row.put}
                  heldQty={heldPutQty}
                  safetyMode={safetyMode}
                  isLiveMode={isLiveMode}
                  isFrozenQuotes={isFrozenQuotes}
                  isTradable={putTradable}
                  isStaleTransition={isStaleTransition}
                  isFlattening={putFlattening}
                  isLocked={putLocked}
                  compact
                  onFlattenContract={onFlattenContract}
                />
              </div>
            ) : heldPutQty !== 0 ? (
              <div className="relative z-10 col-start-3 row-start-1 min-w-0 h-[20px] flex items-center justify-center overflow-hidden">
                <span
                  title={
                    privacyMode
                      ? `Held ${heldPutQty > 0 ? 'LONG' : 'SHORT'} Put (Privacy Mode)`
                      : `Held ${heldPutQty > 0 ? 'LONG' : 'SHORT'} ${Math.abs(heldPutQty)}x Put`
                  }
                  className={`px-0.5 @[500px]:px-1 py-px rounded font-mono-num tabular-nums text-2xs @[500px]:text-2xs leading-none font-bold whitespace-nowrap ${
                    heldPutQty > 0
                      ? 'bg-[#26A69A]/18 text-[#2EB5A8]'
                      : 'hazard-stripe-short text-[#FFD1C9]'
                  }`}
                >
                  {privacyMode
                    ? heldPutQty > 0
                      ? `+${PRIVACY_MASK_QTY}`
                      : `-${PRIVACY_MASK_QTY}`
                    : heldPutQty > 0
                      ? `+${heldPutQty}`
                      : `${heldPutQty}`}
                  <span className="hidden @[500px]:inline">x</span>
                </span>
              </div>
            ) : (
              <div
                aria-hidden="true"
                data-mid-hint={putMidHint}
                data-bid-hint={`${directHintPrefix}${putBidAction} @ BID`}
                data-ask-hint={`${directHintPrefix}${putAskAction} @ ASK`}
                data-bid-sto={putBidAction === 'STO' ? '1' : undefined}
                className="sl-hover-hint relative z-10 col-start-3 row-start-1 min-w-0 h-[20px] hidden @[540px]:block pointer-events-none overflow-hidden"
              />
            )}

            <span
              data-testid="put-pop-cell"
              title={
                putPopPct != null && putBreakevenDollars != null
                  ? `Live Put POP · Long BTO: ${putPopPct}% · Short STO: ${100 - putPopPct}% · Breakeven $${putBreakevenDollars.toFixed(2)}`
                  : 'Probability unavailable'
              }
              className={`relative z-10 col-start-4 row-start-1 min-w-0 overflow-hidden font-mono-num tabular-nums text-compact leading-none font-medium text-left whitespace-nowrap ${popTextClass(putPopPct)}`}
            >
              {putPopPct != null ? `${putPopPct}%` : '—'}
            </span>

            <span
              title={
                row.put?.delta != null ? `Put Delta: ${row.put.delta.toFixed(3)}` : undefined
              }
              className="relative z-10 col-start-5 row-start-1 min-w-0 overflow-hidden pr-0.5 @[480px]:pr-0 font-mono-num tabular-nums text-compact @[560px]:text-data leading-none text-[#9BA1AE] text-right @[480px]:text-left whitespace-nowrap"
            >
              {formatDeltaCell(row.put?.delta)}
            </span>

            <span
              title={
                row.put?.gamma != null ? `Put Gamma: ${row.put.gamma.toFixed(4)}` : undefined
              }
              className="hidden @[480px]:block relative z-10 @[480px]:col-start-6 row-start-1 min-w-0 overflow-hidden pr-0.5 @[560px]:pr-1 font-mono-num tabular-nums text-compact leading-none text-[#7A8190]/85 text-right whitespace-nowrap"
            >
              {formatGammaCell(row.put?.gamma)}
            </span>
          </div>
        </div>
      );
    }

    /* SINGLE-SIDE VIEW (Calls Only or Puts Only): STRIKE | POP | Δ | Γ | OI | POS | BID | ASK */
    const isCalls = viewMode === 'calls';
    const q = isCalls ? row.call : row.put;
    const held = isCalls ? heldCallQty : heldPutQty;
    const itm = isCalls ? callItm : putItm;
    const selected = isCalls ? callSelected : putSelected;
    const oiRatio = isCalls ? callOiRatio : putOiRatio;
    const gammaRatio = isCalls ? callGammaRatio : putGammaRatio;
    const bidSizeRatio = isCalls ? callBidSizeRatio : putBidSizeRatio;
    const askSizeRatio = isCalls ? callAskSizeRatio : putAskSizeRatio;
    const bidAction: OptionAction = held > 0 ? 'STC' : 'STO';
    const askAction: OptionAction = held < 0 ? 'BTC' : 'BTO';
    const singlePopPct = isCalls ? callPopPct : putPopPct;
    const singleBeDollars = isCalls ? callBreakevenDollars : putBreakevenDollars;
    const singleTradable = isCalls ? callTradable : putTradable;
    const singleFlattening = isCalls ? callFlattening : putFlattening;
    const singleLocked = isCalls ? callLocked : putLocked;

    return (
      <div
        data-strike-idx={idx}
        onClick={() => onSelectSide(q, held, 'body', idx)}
        className={`group/half relative grid grid-cols-[58px_32px_34px_minmax(0,1fr)_46px_46px] @[420px]:grid-cols-[66px_36px_38px_42px_minmax(0,1fr)_50px_50px] @[500px]:grid-cols-[72px_36px_40px_38px_46px_minmax(0,1fr)_52px_52px] items-center gap-1 px-2 py-[1.5px] border-b border-white/[0.04] cursor-pointer overflow-hidden [contain:layout_style] ${
          selected
            ? isCalls
              ? 'bg-[#26A69A]/[0.11] ring-1 ring-inset ring-[#26A69A]/70 shadow-[inset_2px_0_0_#26A69A]'
              : 'bg-[#D1594D]/[0.11] ring-1 ring-inset ring-[#D1594D]/70 shadow-[inset_2px_0_0_#D1594D]'
            : itm
              ? 'bg-white/[0.025] hover:bg-white/[0.055]'
              : 'bg-transparent hover:bg-white/[0.03]'
        } ${isFocused && !selected ? 'bg-white/[0.04]' : ''}`}
      >
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 origin-left ${
            isCalls
              ? 'bg-gradient-to-r from-[#26A69A]/[0.07] to-transparent'
              : 'bg-gradient-to-r from-[#D1594D]/[0.07] to-transparent'
          }`}
          style={{ transform: `scaleX(${oiRatio})` }}
        />
        {gammaRatio > 0.08 && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute bottom-0 left-0 right-0 h-[1px] origin-left bg-gradient-to-r from-white/25 via-white/8 to-transparent"
            style={{ transform: `scaleX(${gammaRatio})` }}
          />
        )}
        <span className="relative z-10 font-mono-num tabular-nums text-xs leading-none font-bold text-[#E8EAEE] inline-flex items-center gap-0.5 whitespace-nowrap">
          <span>{formatStrike(row.strikeSubCents)}</span>
          <span className={`text-compact ${isCalls ? 'text-[#26A69A]' : 'text-[#D1594D]'}`}>
            {isCalls ? 'C' : 'P'}
          </span>
          {emBoundarySide !== null && (
            <span
              title={
                emBoundarySide === 'upper'
                  ? 'Upper 1σ Expected Move boundary'
                  : 'Lower 1σ Expected Move boundary'
              }
              className="px-0.5 py-px rounded bg-[#D4A14B]/[0.16] text-2xs font-bold text-[#D4A14B] leading-none"
            >
              1σ
            </span>
          )}
        </span>
        <span
          title={
            singlePopPct != null && singleBeDollars != null
              ? `Live POP · Long BTO: ${singlePopPct}% · Short STO: ${100 - singlePopPct}% · Breakeven $${singleBeDollars.toFixed(2)}`
              : 'Probability unavailable'
          }
          className={`relative z-10 font-mono-num tabular-nums text-compact leading-none font-medium text-right whitespace-nowrap ${popTextClass(singlePopPct)}`}
        >
          {singlePopPct != null ? `${singlePopPct}%` : '—'}
        </span>
        <span className="relative z-10 font-mono-num tabular-nums text-data leading-none text-[#9BA1AE] text-right whitespace-nowrap">
          {formatDeltaCell(q?.delta)}
        </span>
        <span className="hidden @[500px]:block relative z-10 font-mono-num tabular-nums text-compact leading-none text-[#7A8190]/80 text-right whitespace-nowrap">
          {formatGammaCell(q?.gamma)}
        </span>
        <span className="hidden @[420px]:block relative z-10 font-mono-num tabular-nums text-compact leading-none text-[#5E6472] text-right whitespace-nowrap">
          {q?.openInterest != null ? `${(q.openInterest / 1000).toFixed(1)}k` : '—'}
        </span>
        <div className="relative z-10 flex items-center justify-center gap-1 min-w-0">
          {held !== 0 && (
            <span
              className={`px-1 py-px rounded font-mono-num tabular-nums text-2xs leading-none font-bold whitespace-nowrap ${
                held > 0
                  ? 'bg-[#26A69A]/16 text-[#2EB5A8]'
                  : 'hazard-stripe-short text-[#FFD1C9]'
              }`}
            >
              {privacyMode
                ? held > 0
                  ? `+${PRIVACY_MASK_QTY}`
                  : `-${PRIVACY_MASK_QTY}`
                : held > 0
                  ? `+${held}x`
                  : `${held}x`}
            </span>
          )}
          {held !== 0 && q && onFlattenContract && (
            <StrikeFlattenButton
              quote={q}
              heldQty={held}
              safetyMode={safetyMode}
              isLiveMode={isLiveMode}
              isFrozenQuotes={isFrozenQuotes}
              isTradable={singleTradable}
              isStaleTransition={isStaleTransition}
              isFlattening={singleFlattening}
              isLocked={singleLocked}
              onFlattenContract={onFlattenContract}
            />
          )}
          {held === 0 && (
            <span className="font-mono-num text-2xs font-semibold text-[#9BA1AE] opacity-0 group-hover/half:opacity-90 truncate">
              {directHintPrefix}
              BTO / STO
            </span>
          )}
        </div>
        <div className="relative z-10 min-w-0">
          <TickCellButton
            quote={q}
            contractKey={`${q?.optionId ?? rowKey}:bid`}
            priceSubCents={q?.bidSubCents ?? 0}
            sizeRatio={bidSizeRatio}
            side="bid"
            action={bidAction}
            directFireActive={directFireActive}
            isLiveMode={isLiveMode}
            safetyMode={safetyMode}
            ticketQty={ticketQty}
            orderType={orderType}
            heldQty={held}
            rowIndex={idx}
            onSelectSide={onSelectSide}
            onDirectFire={onDirectFire}
          />
        </div>
        <div className="relative z-10 min-w-0">
          <TickCellButton
            quote={q}
            contractKey={`${q?.optionId ?? rowKey}:ask`}
            priceSubCents={q?.askSubCents ?? 0}
            sizeRatio={askSizeRatio}
            side="ask"
            action={askAction}
            directFireActive={directFireActive}
            isLiveMode={isLiveMode}
            safetyMode={safetyMode}
            ticketQty={ticketQty}
            orderType={orderType}
            heldQty={held}
            rowIndex={idx}
            onSelectSide={onSelectSide}
            onDirectFire={onDirectFire}
          />
        </div>
      </div>
    );
  },
  (prev, next) => {
    if (
      prev.rowKey !== next.rowKey ||
      prev.idx !== next.idx ||
      prev.viewMode !== next.viewMode ||
      prev.callItm !== next.callItm ||
      prev.putItm !== next.putItm ||
      prev.isFocused !== next.isFocused ||
      prev.callSelected !== next.callSelected ||
      prev.putSelected !== next.putSelected ||
      prev.callOiRatio !== next.callOiRatio ||
      prev.putOiRatio !== next.putOiRatio ||
      prev.callGammaRatio !== next.callGammaRatio ||
      prev.putGammaRatio !== next.putGammaRatio ||
      prev.callBidSizeRatio !== next.callBidSizeRatio ||
      prev.callAskSizeRatio !== next.callAskSizeRatio ||
      prev.putBidSizeRatio !== next.putBidSizeRatio ||
      prev.putAskSizeRatio !== next.putAskSizeRatio ||
      prev.heldCallQty !== next.heldCallQty ||
      prev.heldPutQty !== next.heldPutQty ||
      prev.callPopPct !== next.callPopPct ||
      prev.callBreakevenDollars !== next.callBreakevenDollars ||
      prev.putPopPct !== next.putPopPct ||
      prev.putBreakevenDollars !== next.putBreakevenDollars ||
      prev.emBoundarySide !== next.emBoundarySide ||
      prev.directFireActive !== next.directFireActive ||
      prev.directHintPrefix !== next.directHintPrefix ||
      prev.isLiveMode !== next.isLiveMode ||
      prev.safetyMode !== next.safetyMode ||
      prev.isFrozenQuotes !== next.isFrozenQuotes ||
      prev.isStaleTransition !== next.isStaleTransition ||
      prev.ticketQty !== next.ticketQty ||
      prev.orderType !== next.orderType ||
      prev.privacyMode !== next.privacyMode ||
      prev.callTradable !== next.callTradable ||
      prev.putTradable !== next.putTradable ||
      prev.callFlattening !== next.callFlattening ||
      prev.putFlattening !== next.putFlattening ||
      prev.callLocked !== next.callLocked ||
      prev.putLocked !== next.putLocked ||
      prev.onSelectSide !== next.onSelectSide ||
      prev.onDirectFire !== next.onDirectFire ||
      prev.onFlattenContract !== next.onFlattenContract
    ) {
      return false;
    }
    if (prev.row.strikeSubCents !== next.row.strikeSubCents) return false;
    return (
      isSameStrikeQuoteDisplay(prev.row.call, next.row.call) &&
      isSameStrikeQuoteDisplay(prev.row.put, next.row.put)
    );
  },
);
StrikeLadderRow.displayName = 'StrikeLadderRow';

export const StrikeLadder = React.memo<StrikeLadderProps>(
  ({
    chain,
    viewMode,
    strikeRadius,
    selectedOptionId,
    focusedStrikeIndex,
    directFireEnabled,
    safetyMode,
    isLiveMode = false,
    isFrozenQuotes,
    isStaleTransition = false,
    isChainLoading = false,
    ticketQty,
    orderType,
    tradableOptionIds,
    flatteningOptionIds,
    lockedOptionIds,
    flattenLockedOptionIds,
    heldQtyByOptionId,
    onSelectContract,
    onDirectLadderOrder,
    onFlattenContract,
    onFocusStrikeIndex,
  }) => {
    const underlyingPriceSubCents = chain?.underlyingPriceSubCents ?? 0;
    const scrollContainerRef = useRef<HTMLDivElement>(null);
    const atmLaserRef = useRef<HTMLDivElement>(null);
    const lastCenteredKeyRef = useRef<string>('');
    const prevFocusedStrikeIndexRef = useRef<number>(focusedStrikeIndex);
    const atmScrollRafRef = useRef<number | null>(null);
    const [atmOffscreenDir, setAtmOffscreenDir] = useState<'above' | 'below' | null>(null);

    // Filter strikes to ±strikeRadius around ATM (shared with App keyboard navigation)
    const {
      visibleStrikes,
      atmSplitAfterIndex,
      maxOi,
      maxGamma,
      maxBookSize,
      emLowerStrikeSubCents,
      emUpperStrikeSubCents,
    } = useMemo(() => {
      const sliced = getVisibleStrikes(chain, strikeRadius);
      if (sliced.length === 0) {
        return {
          visibleStrikes: [] as StrikeRow[],
          atmSplitAfterIndex: -1,
          maxOi: 1,
          maxGamma: 0.0001,
          maxBookSize: 1,
          emLowerStrikeSubCents: null as number | null,
          emUpperStrikeSubCents: null as number | null,
        };
      }

      // Descending order: place ATM laser after the lowest visible strike >= spot
      // (so strikes >= spot sit above the laser and strikes < spot sit below it)
      let splitIdx = -1;
      for (let i = 0; i < sliced.length; i++) {
        if (sliced[i]!.strikeSubCents >= underlyingPriceSubCents) {
          splitIdx = i;
        }
      }

      let peakOi = 1;
      let peakGamma = 0.0001;
      let peakBookSize = 1;
      for (const r of sliced) {
        peakOi = Math.max(peakOi, r.call?.openInterest ?? 0, r.put?.openInterest ?? 0);
        peakGamma = Math.max(
          peakGamma,
          Math.abs(r.call?.gamma ?? 0),
          Math.abs(r.put?.gamma ?? 0),
        );
        peakBookSize = Math.max(
          peakBookSize,
          r.call?.bidSize ?? 0,
          r.call?.askSize ?? 0,
          r.put?.bidSize ?? 0,
          r.put?.askSize ?? 0,
        );
      }

      // Compute Tastytrade 1-SD expected move boundary strikes framing [spot - EM, spot + EM].
      let emLower: number | null = null;
      let emUpper: number | null = null;
      const em = chain
        ? computeExpectedMoveSubCents(chain.strikes, underlyingPriceSubCents)
        : null;
      if (em && chain && sliced.length > 0 && underlyingPriceSubCents > 0) {
        const visibleSet = new Set(sliced.map((r) => r.strikeSubCents));
        let bestLowStrike: number | null = null;
        let bestLowDist = Infinity;
        let bestHighStrike: number | null = null;
        let bestHighDist = Infinity;
        for (const r of chain.strikes) {
          if (r.strikeSubCents < underlyingPriceSubCents) {
            const d = Math.abs(r.strikeSubCents - em.lowerSubCents);
            if (d < bestLowDist) {
              bestLowDist = d;
              bestLowStrike = r.strikeSubCents;
            }
          }
          if (r.strikeSubCents > underlyingPriceSubCents) {
            const d = Math.abs(r.strikeSubCents - em.upperSubCents);
            if (d < bestHighDist) {
              bestHighDist = d;
              bestHighStrike = r.strikeSubCents;
            }
          }
        }
        if (bestLowStrike !== null && visibleSet.has(bestLowStrike)) {
          emLower = bestLowStrike;
        }
        if (bestHighStrike !== null && visibleSet.has(bestHighStrike)) {
          emUpper = bestHighStrike;
        }
      }

      return {
        visibleStrikes: sliced,
        atmSplitAfterIndex: splitIdx,
        maxOi: peakOi,
        maxGamma: peakGamma,
        maxBookSize: peakBookSize,
        emLowerStrikeSubCents: emLower,
        emUpperStrikeSubCents: emUpper,
      };
    }, [chain, underlyingPriceSubCents, strikeRadius]);

    const hasVisibleStrikes = visibleStrikes.length > 0;
    const centerKey = `${chain?.symbol ?? ''}|${chain?.selectedExpiration ?? ''}|${viewMode}|${strikeRadius}|${hasVisibleStrikes ? '1' : '0'}`;

    const syncAtmOffscreen = useCallback(() => {
      const container = scrollContainerRef.current;
      const laser = atmLaserRef.current;
      if (!container || !laser) {
        setAtmOffscreenDir(null);
        return;
      }
      const cRect = container.getBoundingClientRect();
      const lRect = laser.getBoundingClientRect();
      if (lRect.bottom < cRect.top + 4) {
        setAtmOffscreenDir((prev) => (prev === 'above' ? prev : 'above'));
      } else if (lRect.top > cRect.bottom - 4) {
        setAtmOffscreenDir((prev) => (prev === 'below' ? prev : 'below'));
      } else {
        setAtmOffscreenDir((prev) => (prev === null ? prev : null));
      }
    }, []);

    const scrollToAtm = useCallback((behavior: ScrollBehavior = 'auto') => {
      const container = scrollContainerRef.current;
      const laser = atmLaserRef.current;
      if (!container || !laser) return;
      const cRect = container.getBoundingClientRect();
      const lRect = laser.getBoundingClientRect();
      const targetScrollTop =
        container.scrollTop +
        (lRect.top - cRect.top) -
        container.clientHeight / 2 +
        lRect.height / 2;
      container.scrollTo({ top: Math.max(0, targetScrollTop), behavior });
      setAtmOffscreenDir(null);
    }, []);

    useEffect(() => {
      return () => {
        if (atmScrollRafRef.current !== null) {
          window.cancelAnimationFrame(atmScrollRafRef.current);
        }
      };
    }, []);

    // Container-scoped scroll math — centers ATM laser bar on symbol/exp/view/radius switch without ever scrolling outer containers!
    useEffect(() => {
      if (!hasVisibleStrikes) return;
      lastCenteredKeyRef.current = centerKey;
      prevFocusedStrikeIndexRef.current = focusedStrikeIndex;
      scrollToAtm('auto');
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [centerKey, hasVisibleStrikes, scrollToAtm]);

    // Keep keyboard-focused strike visible ONLY when focusedStrikeIndex actually changes (never clobbering initial ATM centering)
    useEffect(() => {
      if (!hasVisibleStrikes) return;
      if (prevFocusedStrikeIndexRef.current === focusedStrikeIndex) return;
      prevFocusedStrikeIndexRef.current = focusedStrikeIndex;
      if (lastCenteredKeyRef.current !== centerKey) return;
      const container = scrollContainerRef.current;
      if (!container) return;
      const rowEl = container.querySelector<HTMLElement>(
        `[data-strike-idx="${focusedStrikeIndex}"]`,
      );
      if (!rowEl) return;
      const cRect = container.getBoundingClientRect();
      const rRect = rowEl.getBoundingClientRect();
      if (rRect.top < cRect.top) {
        container.scrollTop = Math.max(0, container.scrollTop + (rRect.top - cRect.top));
      } else if (rRect.bottom > cRect.bottom) {
        container.scrollTop = Math.max(0, container.scrollTop + (rRect.bottom - cRect.bottom));
      }
      syncAtmOffscreen();
    }, [focusedStrikeIndex, hasVisibleStrikes, centerKey, syncAtmOffscreen]);

    const handleStrikeScroll = useCallback(() => {
      if (atmScrollRafRef.current !== null) return;
      atmScrollRafRef.current = window.requestAnimationFrame(() => {
        atmScrollRafRef.current = null;
        syncAtmOffscreen();
      });
    }, [syncAtmOffscreen]);

    const handleClickSide = useCallback(
      (
        quote: OptionContractQuote | null,
        heldQty: number,
        clicked: 'bid' | 'ask' | 'body',
        rowIndex?: number,
      ) => {
        if (rowIndex !== undefined) {
          onFocusStrikeIndex?.(rowIndex);
        }
        if (!quote) return;
        if (clicked === 'ask') {
          const action: OptionAction = heldQty < 0 ? 'BTC' : 'BTO';
          const px = quote.askSubCents > 0 ? quote.askSubCents : quote.markSubCents;
          onSelectContract({ quote, action, limitPriceSubCents: px, pegSource: 'ASK' });
          return;
        }
        if (clicked === 'bid') {
          const action: OptionAction = heldQty > 0 ? 'STC' : 'STO';
          const px = quote.bidSubCents > 0 ? quote.bidSubCents : quote.markSubCents;
          onSelectContract({ quote, action, limitPriceSubCents: px, pegSource: 'BID' });
          return;
        }
        // Respect held inventory on row-body click!
        const action: OptionAction = heldQty > 0 ? 'STC' : heldQty < 0 ? 'BTC' : 'BTO';
        const mid = computeMidSubCents(
          quote.bidSubCents,
          quote.askSubCents,
          quote.minTicks,
          undefined,
          quote.markSubCents,
        );
        onSelectContract({ quote, action, limitPriceSubCents: mid, pegSource: 'MID' });
      },
      [onSelectContract, onFocusStrikeIndex],
    );

    const spotDollars = underlyingPriceSubCents / SUBCENTS_PER_DOLLAR;
    const privacyMode = usePrivacyMode();
    const chainDte = chain
      ? computeDte(chain.selectedExpiration, chain.asOfMs || Date.now())
      : 0;

    // Precompute live POP for all visible strikes so hover/focus/selection renders skip 200+ BS evaluations
    const popByOptionId = useMemo<Map<string, { popPct: number; breakevenDollars: number }>>(() => {
      const map = new Map<string, { popPct: number; breakevenDollars: number }>();
      if (spotDollars <= 0 || visibleStrikes.length === 0) return map;
      for (const row of visibleStrikes) {
        if (row.call) {
          const pop = computeContractLivePop(row.call, spotDollars, chainDte);
          if (pop) map.set(row.call.optionId, pop);
        }
        if (row.put) {
          const pop = computeContractLivePop(row.put, spotDollars, chainDte);
          if (pop) map.set(row.put.optionId, pop);
        }
      }
      return map;
    }, [visibleStrikes, spotDollars, chainDte]);

    if (!chain || visibleStrikes.length === 0) {
      return (
        <div className="flex-1 flex items-center justify-center p-6 text-xs text-[#646A75] bg-[#141517]">
          {chain ? 'No strikes returned for selected expiration.' : 'Loading live option chain telemetry…'}
        </div>
      );
    }

    const upUnderlying = chain.underlyingChangePct >= 0;
    const directFireActive =
      directFireEnabled &&
      isLiveMode &&
      safetyMode !== 'SAFE' &&
      !isFrozenQuotes &&
      !isStaleTransition &&
      !isChainLoading;
    const directHintPrefix = directFireActive ? '⚡ ' : '';

    const sizeRatioOf = (sz: number | null | undefined) => {
      if (!sz || sz <= 0 || maxBookSize <= 0) return 0;
      return Math.min(1, Math.max(0.08, sz / maxBookSize));
    };

    const renderAtmLaser = () => (
      <div
        key="atm-laser"
        ref={atmLaserRef}
        className="atm-laser-bar px-2.5 py-1 flex items-center justify-between gap-2 select-none text-compact"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            aria-hidden="true"
            className={`inline-flex rounded-full h-1.5 w-1.5 shrink-0 ring-2 ${
              upUnderlying ? 'bg-[#26A69A] ring-[#26A69A]/25' : 'bg-[#D1594D] ring-[#D1594D]/25'
            }`}
          />
          <span className="font-display font-bold text-data tracking-wide text-[#F4F5F7]">
            {chain.symbol}
          </span>
          <span className="font-mono-num tabular-nums text-xs font-bold text-[#F4F5F7] leading-none">
            ${(chain.underlyingPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
          </span>
          <span
            className={`px-1.5 py-[2px] rounded-[4px] font-mono-num tabular-nums text-compact font-semibold leading-none ${
              upUnderlying
                ? 'bg-[#26A69A]/[0.12] text-[#26A69A]'
                : 'bg-[#D1594D]/[0.12] text-[#D1594D]'
            }`}
          >
            {formatPct(chain.underlyingChangePct, true, 2)}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="px-1.5 py-[2px] rounded-[4px] bg-white/[0.05] border border-white/[0.08] text-2xs uppercase tracking-[0.09em] text-[#8F95A0] font-semibold leading-none">
            ATM Spot
          </span>
          <Sparkline
            values={chain.underlyingSparkline}
            width={52}
            height={14}
            positive={upUnderlying}
          />
        </div>
      </div>
    );

    return (
      <div className="@container flex-1 min-h-0 flex flex-col overflow-hidden bg-[#141517]">
        {/* Column Header — Pixel-Aligned Above Every Data Column ([Γ >=480px] | Δ | POP | BID | ASK || STRIKE || BID | ASK | POP | Δ | [Γ >=480px]) */}
        <div className="shrink-0 bg-[#121316] border-b border-white/[0.075] text-compact leading-none uppercase tracking-wider font-semibold text-[#646A75]">
          {viewMode === 'straddle' ? (
            <div className="grid grid-cols-[minmax(0,1fr)_54px_minmax(0,1fr)] @[480px]:grid-cols-[minmax(0,1fr)_58px_minmax(0,1fr)] @[560px]:grid-cols-[minmax(0,1fr)_68px_minmax(0,1fr)] items-stretch gap-0.5 px-1">
              <div className="grid grid-cols-[34px_27px_minmax(12px,1fr)_40px_40px] @[480px]:grid-cols-[32px_35px_27px_minmax(16px,1fr)_40px_40px] @[560px]:grid-cols-[36px_38px_30px_minmax(16px,1fr)_48px_48px] items-center gap-0.5 @[560px]:gap-1 px-0.5 py-1.5">
                <span className="hidden @[480px]:block pl-0.5 @[560px]:pl-1 text-left text-[#646A75] tabular-nums" title="Call Gamma">
                  Γ
                </span>
                <span className="pl-0.5 @[480px]:pl-0 text-left @[480px]:text-right text-[#26A69A]/85" title="Call Delta">
                  Δ
                </span>
                <span className="text-right text-[#D4A14B]/85" title="Live Call Probability of Profit (Long BTO POP %)">
                  POP
                </span>
                <span className="text-center text-2xs text-[#26A69A]/65 truncate">
                  <span className="hidden @[545px]:inline">CALLS</span>
                </span>
                <span className="text-center text-[#26A69A]/80">BID</span>
                <span className="text-center text-[#D1594D]/80">ASK</span>
              </div>
              <div className="flex items-center justify-center py-1.5 border-x border-white/[0.05] bg-white/[0.02] text-center text-[#8F95A0]">
                STRIKE
              </div>
              <div className="grid grid-cols-[40px_40px_minmax(12px,1fr)_27px_34px] @[480px]:grid-cols-[40px_40px_minmax(16px,1fr)_27px_35px_32px] @[560px]:grid-cols-[48px_48px_minmax(16px,1fr)_30px_38px_36px] items-center gap-0.5 @[560px]:gap-1 px-0.5 py-1.5">
                <span className="text-center text-[#26A69A]/80">BID</span>
                <span className="text-center text-[#D1594D]/80">ASK</span>
                <span className="text-center text-2xs text-[#D1594D]/65 truncate">
                  <span className="hidden @[545px]:inline">PUTS</span>
                </span>
                <span className="text-left text-[#D4A14B]/85" title="Live Put Probability of Profit (Long BTO POP %)">
                  POP
                </span>
                <span className="pr-0.5 @[480px]:pr-0 text-right @[480px]:text-left text-[#D1594D]/85" title="Put Delta">
                  Δ
                </span>
                <span className="hidden @[480px]:block pr-0.5 @[560px]:pr-1 text-right text-[#646A75] tabular-nums" title="Put Gamma">
                  Γ
                </span>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-[58px_32px_34px_minmax(0,1fr)_46px_46px] @[420px]:grid-cols-[66px_36px_38px_42px_minmax(0,1fr)_50px_50px] @[500px]:grid-cols-[72px_36px_40px_38px_46px_minmax(0,1fr)_52px_52px] items-center gap-1 px-2 py-1.5">
              <span>STRIKE</span>
              <span className="text-right text-[#D4A14B]/85" title="Live Probability of Profit (Long BTO POP %)">
                POP
              </span>
              <span className="text-right">Δ</span>
              <span className="hidden @[500px]:block text-right text-[#646A75]">Γ</span>
              <span className="hidden @[420px]:block text-right">OI</span>
              <span className="text-center">POS</span>
              <span className="text-center text-[#26A69A]/80">BID</span>
              <span className="text-center text-[#D1594D]/80">ASK</span>
            </div>
          )}
        </div>

        {/* Scrollable Strike Rows with zero-shift floating Jump-to-ATM pill when scrolled off-screen */}
        <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden bg-[#141517]">
          {atmOffscreenDir === 'above' && underlyingPriceSubCents > 0 && (
            <button
              type="button"
              data-testid="strike-ladder-jump-atm-above"
              onClick={() => scrollToAtm('smooth')}
              className="absolute top-0 inset-x-0 z-20 py-0.5 px-2 bg-[#162726]/95 border-b border-[#26A69A]/45 text-compact font-mono-num text-[#A7E6DF] hover:bg-[#1D3533] flex items-center justify-center gap-1"
            >
              <ArrowUp className="w-2.5 h-2.5" />
              <span>
                ATM {chain.symbol} ${(underlyingPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} · Jump
              </span>
            </button>
          )}
          <div
            ref={scrollContainerRef}
            onScroll={handleStrikeScroll}
            className="relative flex-1 overflow-y-auto overflow-x-hidden cockpit-scroll [contain:layout_style_paint] bg-[#141517]"
          >
          {atmSplitAfterIndex === -1 && renderAtmLaser()}

          {visibleStrikes.map((row, idx) => {
            const rowKey = `${chain.symbol}:${chain.selectedExpiration}:${row.strikeSubCents}`;
            const callItm = underlyingPriceSubCents > 0 && row.strikeSubCents < underlyingPriceSubCents;
            const putItm = underlyingPriceSubCents > 0 && row.strikeSubCents > underlyingPriceSubCents;
            const isFocused = idx === focusedStrikeIndex;

            const callSelected = Boolean(row.call && row.call.optionId === selectedOptionId);
            const putSelected = Boolean(row.put && row.put.optionId === selectedOptionId);

            // GPU scaleX ratios (0..1) — zero width:% layout triggers
            const callOiRatio = Math.min(
              1,
              Math.max(
                0,
                row.call?.openInterest != null
                  ? row.call.openInterest / maxOi
                  : row.call?.delta != null
                    ? Math.abs(row.call.delta) * 0.55
                    : 0,
              ),
            );
            const putOiRatio = Math.min(
              1,
              Math.max(
                0,
                row.put?.openInterest != null
                  ? row.put.openInterest / maxOi
                  : row.put?.delta != null
                    ? Math.abs(row.put.delta) * 0.55
                    : 0,
              ),
            );
            const callGammaRatio = Math.min(
              1,
              Math.max(0, row.call?.gamma != null ? Math.abs(row.call.gamma) / maxGamma : 0),
            );
            const putGammaRatio = Math.min(
              1,
              Math.max(0, row.put?.gamma != null ? Math.abs(row.put.gamma) / maxGamma : 0),
            );

            const heldCallQty =
              row.call && heldQtyByOptionId
                ? (heldQtyByOptionId.get(row.call.optionId) ?? 0)
                : row.heldCallQty;
            const heldPutQty =
              row.put && heldQtyByOptionId
                ? (heldQtyByOptionId.get(row.put.optionId) ?? 0)
                : row.heldPutQty;
            const effectiveFlattenLocks = flattenLockedOptionIds ?? lockedOptionIds;

            const emBoundarySide: 'upper' | 'lower' | null =
              row.strikeSubCents === emUpperStrikeSubCents
                ? 'upper'
                : row.strikeSubCents === emLowerStrikeSubCents
                  ? 'lower'
                  : null;
            const callPop = row.call ? (popByOptionId.get(row.call.optionId) ?? null) : null;
            const putPop = row.put ? (popByOptionId.get(row.put.optionId) ?? null) : null;

            return (
              <React.Fragment key={rowKey}>
                <StrikeLadderRow
                  row={row}
                  rowKey={rowKey}
                  idx={idx}
                  viewMode={viewMode}
                  callItm={callItm}
                  putItm={putItm}
                  isFocused={isFocused}
                  callSelected={callSelected}
                  putSelected={putSelected}
                  callOiRatio={callOiRatio}
                  putOiRatio={putOiRatio}
                  callGammaRatio={callGammaRatio}
                  putGammaRatio={putGammaRatio}
                  callBidSizeRatio={sizeRatioOf(row.call?.bidSize)}
                  callAskSizeRatio={sizeRatioOf(row.call?.askSize)}
                  putBidSizeRatio={sizeRatioOf(row.put?.bidSize)}
                  putAskSizeRatio={sizeRatioOf(row.put?.askSize)}
                  heldCallQty={heldCallQty}
                  heldPutQty={heldPutQty}
                  callPopPct={callPop?.popPct ?? null}
                  callBreakevenDollars={callPop?.breakevenDollars ?? null}
                  putPopPct={putPop?.popPct ?? null}
                  putBreakevenDollars={putPop?.breakevenDollars ?? null}
                  emBoundarySide={emBoundarySide}
                  directFireActive={directFireActive}
                  directHintPrefix={directHintPrefix}
                  isLiveMode={isLiveMode}
                  safetyMode={safetyMode}
                  isFrozenQuotes={isFrozenQuotes}
                  isStaleTransition={isStaleTransition}
                  ticketQty={ticketQty}
                  orderType={orderType}
                  privacyMode={privacyMode}
                  callTradable={
                    row.call && tradableOptionIds ? tradableOptionIds.has(row.call.optionId) : true
                  }
                  putTradable={
                    row.put && tradableOptionIds ? tradableOptionIds.has(row.put.optionId) : true
                  }
                  callFlattening={Boolean(row.call && flatteningOptionIds?.has(row.call.optionId))}
                  putFlattening={Boolean(row.put && flatteningOptionIds?.has(row.put.optionId))}
                  callLocked={Boolean(row.call && effectiveFlattenLocks?.has(row.call.optionId))}
                  putLocked={Boolean(row.put && effectiveFlattenLocks?.has(row.put.optionId))}
                  onSelectSide={handleClickSide}
                  onDirectFire={onDirectLadderOrder}
                  onFlattenContract={onFlattenContract}
                />
                {idx === atmSplitAfterIndex && renderAtmLaser()}
              </React.Fragment>
            );
          })}
          </div>
          {atmOffscreenDir === 'below' && underlyingPriceSubCents > 0 && (
            <button
              type="button"
              data-testid="strike-ladder-jump-atm-below"
              onClick={() => scrollToAtm('smooth')}
              className="absolute bottom-0 inset-x-0 z-20 py-0.5 px-2 bg-[#162726]/95 border-t border-[#26A69A]/45 text-compact font-mono-num text-[#A7E6DF] hover:bg-[#1D3533] flex items-center justify-center gap-1"
            >
              <ArrowDown className="w-2.5 h-2.5" />
              <span>
                ATM {chain.symbol} ${(underlyingPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} · Jump
              </span>
            </button>
          )}
        </div>
      </div>
    );
  },
);
StrikeLadder.displayName = 'StrikeLadder';
