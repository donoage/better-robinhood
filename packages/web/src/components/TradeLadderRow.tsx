import React from 'react';
import type { BrokerOrder } from '@better-robinhood/shared';
import { formatSubCentsPlain } from '../utils/format';
import {
  formatCompactSignedDollars,
  formatCompactSize,
  getTriggerChipKind,
  getTriggerChipQtyLabel,
  getTriggerTooltip,
  type ExtendedPriceTrigger,
  type LadderSide,
  type MovingLadderItem,
} from './tradeLadderLogic';

const EMPTY_ORDERS: readonly BrokerOrder[] = [];
const EMPTY_TRIGGERS: readonly ExtendedPriceTrigger[] = [];

export interface TradeLadderRowProps {
  rowPrice: number;
  centerRowRef?: React.Ref<HTMLDivElement>;
  isMarkRow: boolean;
  isBidRow: boolean;
  isAskRow: boolean;
  isLastRow: boolean;
  isAvgRow: boolean;
  avgCostSubCents: number;
  bidSize: number | null | undefined;
  askSize: number | null | undefined;
  bidDepthPct: number;
  askDepthPct: number;
  tickOpenPnlDollars: number | null;
  bidHoverPreview: string | null;
  askHoverPreview: string | null;
  rowBuyOrders: readonly BrokerOrder[] | undefined;
  rowSellOrders: readonly BrokerOrder[] | undefined;
  rowBuyTriggers: readonly ExtendedPriceTrigger[] | undefined;
  rowSellTriggers: readonly ExtendedPriceTrigger[] | undefined;
  positionQty: number;
  isDragTarget: boolean;
  isMoveSourceRow: boolean;
  isMovingActive: boolean;
  movingItemId: string | null;
  isDraggingActive: boolean;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  busy: boolean;
  onRowDragOver: (e: React.DragEvent<HTMLDivElement>, rowPrice: number) => void;
  onRowDragLeave: (e: React.DragEvent<HTMLDivElement>, rowPrice: number) => void;
  onRowDrop: (e: React.DragEvent<HTMLDivElement>, rowPrice: number) => void;
  onRowMoveClick: (rowPrice: number) => void;
  onCellClick: (e: React.MouseEvent<HTMLButtonElement>, rowPrice: number, side: LadderSide) => void;
  onStartDragItem: (e: React.DragEvent<HTMLDivElement>, item: MovingLadderItem) => void;
  onEndDragItem: () => void;
  onToggleMoveItem: (e: React.MouseEvent<HTMLDivElement>, item: MovingLadderItem) => void;
  onCancelSingleOrder: (e: React.MouseEvent<HTMLButtonElement>, brokerOrderId: string) => void;
  onCancelSingleTrigger: (e: React.MouseEvent<HTMLButtonElement>, triggerId: string) => void;
  onIntentWarm?: () => void;
}

export const TradeLadderRow: React.FC<TradeLadderRowProps> = React.memo(
  ({
    rowPrice,
    centerRowRef,
    isMarkRow,
    isBidRow,
    isAskRow,
    isLastRow,
    isAvgRow,
    avgCostSubCents,
    bidSize,
    askSize,
    bidDepthPct,
    askDepthPct,
    tickOpenPnlDollars,
    bidHoverPreview,
    askHoverPreview,
    rowBuyOrders = EMPTY_ORDERS,
    rowSellOrders = EMPTY_ORDERS,
    rowBuyTriggers = EMPTY_TRIGGERS,
    rowSellTriggers = EMPTY_TRIGGERS,
    positionQty,
    isDragTarget,
    isMoveSourceRow,
    isMovingActive,
    movingItemId,
    isLiveMode,
    isFrozenQuotes,
    busy,
    onRowDragOver,
    onRowDragLeave,
    onRowDrop,
    onRowMoveClick,
    onCellClick,
    onStartDragItem,
    onEndDragItem,
    onToggleMoveItem,
    onCancelSingleOrder,
    onCancelSingleTrigger,
    onIntentWarm,
  }) => {
    const priceText = formatSubCentsPlain(rowPrice);

    return (
      <div
        ref={centerRowRef}
        data-ladder-price={rowPrice}
        onDragOver={(e) => onRowDragOver(e, rowPrice)}
        onDragLeave={(e) => onRowDragLeave(e, rowPrice)}
        onDrop={(e) => onRowDrop(e, rowPrice)}
        onClick={() => {
          if (isMovingActive) {
            onRowMoveClick(rowPrice);
          }
        }}
        className={`grid items-stretch min-h-[29px] transition-colors ${
          isDragTarget
            ? 'bg-[#D4A14B]/20 ring-1 ring-inset ring-[#D4A14B]/65'
            : isMoveSourceRow
              ? 'bg-[#D4A14B]/10'
              : isMarkRow
                ? 'bg-white/[0.05]'
                : 'hover:bg-white/[0.025]'
        } ${isMovingActive ? 'cursor-pointer' : ''}`}
        style={{ gridTemplateColumns: '64px 1fr 80px 1fr 64px' }}
      >
        {/* COL 1: BUY WORKING ORDERS & BUY STOPS */}
        <div className="px-0.5 py-0.5 flex flex-col items-center justify-center gap-0.5 border-r border-white/[0.05]">
          {rowBuyOrders.map((order) => {
            const label = `LMT ${order.remainingQuantity}`;
            const item: MovingLadderItem = {
              kind: 'order',
              id: order.brokerOrderId,
              side: 'buy',
              label,
              fromPriceSubCents: rowPrice,
              order,
            };
            const isSelectedToMove = movingItemId === order.brokerOrderId;
            return (
              <div
                key={order.brokerOrderId}
                draggable={isLiveMode && !isFrozenQuotes}
                onDragStart={(e) => onStartDragItem(e, item)}
                onDragEnd={onEndDragItem}
                onClick={(e) => onToggleMoveItem(e, item)}
                title={`Buy ${label} @ $${priceText} — Drag or click to move`}
                className={`w-full h-[20px] px-1 rounded-[4px] font-mono-num text-2xs font-bold inline-flex items-center justify-between gap-0.5 cursor-grab active:cursor-grabbing border transition-colors ${
                  isSelectedToMove
                    ? 'bg-[#26A69A] text-[#141517] border-[#E8EAEE]'
                    : 'bg-[#163834] text-[#A7E6DF] border-[#26A69A]/45 hover:bg-[#1D4943]'
                }`}
              >
                <span className="truncate leading-none">{label}</span>
                <button
                  type="button"
                  onClick={(e) => onCancelSingleOrder(e, order.brokerOrderId)}
                  aria-label={`Cancel buy order ${label}`}
                  className="opacity-75 hover:opacity-100 leading-none shrink-0"
                >
                  ×
                </button>
              </div>
            );
          })}

          {rowBuyTriggers.map((trigger) => {
            const kind = getTriggerChipKind(trigger);
            const qtyText = getTriggerChipQtyLabel(trigger, positionQty);
            const label = `${kind} ${qtyText}`;
            const item: MovingLadderItem = {
              kind: 'trigger',
              id: trigger.id,
              side: 'buy',
              label,
              fromPriceSubCents: rowPrice,
              trigger,
            };
            const isSelectedToMove = movingItemId === trigger.id;
            return (
              <div
                key={trigger.id}
                draggable={isLiveMode && !isFrozenQuotes}
                onDragStart={(e) => onStartDragItem(e, item)}
                onDragEnd={onEndDragItem}
                onClick={(e) => onToggleMoveItem(e, item)}
                title={getTriggerTooltip(trigger, 'Buy', label, rowPrice)}
                className={`w-full h-[20px] px-1 rounded-[4px] font-mono-num text-2xs font-bold inline-flex items-center justify-between gap-0.5 cursor-grab active:cursor-grabbing border transition-colors ${
                  isSelectedToMove
                    ? 'bg-[#D4A14B] text-[#141517] border-[#E8EAEE]'
                    : kind === 'TRL'
                      ? 'bg-[#352814] text-[#E8C684] border-[#D4A14B]/60 hover:bg-[#43331A]'
                      : kind === 'TP'
                        ? 'bg-[#352814]/85 text-[#E8C684] border-[#D4A14B]/45 hover:bg-[#43331A]'
                        : 'bg-[#352814]/75 text-[#D4A14B] border-[#D4A14B]/40 hover:bg-[#43331A]'
                }`}
              >
                <span className="truncate leading-none">{label}</span>
                <button
                  type="button"
                  onClick={(e) => onCancelSingleTrigger(e, trigger.id)}
                  aria-label={`Cancel buy trigger ${label}`}
                  className="opacity-75 hover:opacity-100 leading-none shrink-0"
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>

        {/* COL 2: BID CLICKABLE DEPTH COLUMN */}
        <button
          type="button"
          disabled={busy}
          onPointerDown={onIntentWarm}
          onClick={(e) => onCellClick(e, rowPrice, 'buy')}
          aria-label={`Buy at $${priceText}`}
          className={`group/bid relative flex items-center justify-end pr-2 overflow-hidden border-r border-white/[0.06] transition-colors focus:outline-none ${
            isBidRow
              ? 'bg-[#26A69A]/[0.12] hover:bg-[#26A69A]/[0.18]'
              : 'bg-transparent hover:bg-[#26A69A]/[0.12]'
          }`}
        >
          {bidDepthPct > 0 && (
            <span
              aria-hidden="true"
              style={{
                width: `${bidDepthPct}%`,
                backgroundColor: 'rgba(38, 166, 154, 0.22)',
              }}
              className="pointer-events-none absolute right-0 top-0.5 bottom-0.5 border-l border-[#26A69A]/45 rounded-l-[2px]"
            />
          )}
          <span className="relative z-10 flex items-center gap-1 font-mono-num text-data">
            {bidHoverPreview && (
              <span
                aria-hidden="true"
                className={`opacity-0 group-hover/bid:opacity-100 group-focus-visible/bid:opacity-100 transition-opacity px-1 py-px rounded-[3px] text-2xs font-bold tracking-wide leading-none ${
                  bidHoverPreview === 'STP' ||
                  bidHoverPreview === 'TRL' ||
                  bidHoverPreview === 'OCO' ||
                  bidHoverPreview === 'MOVE'
                    ? 'bg-[#352814] text-[#E8C684]'
                    : 'bg-[#163834] text-[#A7E6DF]'
                }`}
              >
                {bidHoverPreview}
              </span>
            )}
            {isBidRow && (
              <span className="font-bold text-[#33B8AB]">
                {formatCompactSize(bidSize) || 'BID'}
              </span>
            )}
          </span>
        </button>

        {/* COL 3: CENTER PRICE COLUMN */}
        <div
          className={`relative px-1 flex flex-col items-center justify-center leading-tight border-r border-white/[0.06] ${
            isMarkRow
              ? 'border-l-2 border-l-[#D4A14B] bg-[#1E2025]'
              : isBidRow
                ? 'border-l-2 border-l-[#26A69A] bg-[#162221]'
                : isAskRow
                  ? 'border-l-2 border-l-[#D1594D] bg-[#221919]'
                  : 'bg-[#181A1E]'
          }`}
        >
          <div className="flex items-center justify-center gap-0.5 w-full">
            <span
              className={`font-mono-num text-data tracking-tight ${
                isMarkRow
                  ? 'font-bold text-[#E8EAEE]'
                  : isBidRow
                    ? 'font-bold text-[#33B8AB]'
                    : isAskRow
                      ? 'font-bold text-[#DE6E62]'
                      : isLastRow
                        ? 'font-semibold text-[#E8EAEE]'
                        : 'font-medium text-[#A9B0BC]'
              }`}
            >
              ${priceText}
            </span>
            {isAvgRow && (
              <span
                title={`Position Avg Cost $${formatSubCentsPlain(avgCostSubCents)}`}
                className="px-1 py-px rounded-[3px] font-mono-num text-2xs font-bold bg-[#D4A14B]/18 text-[#E8C684] leading-none"
              >
                AVG
              </span>
            )}
          </div>
          {tickOpenPnlDollars !== null && (
            <span
              className={`font-mono-num text-2xs leading-none mt-0.5 ${
                tickOpenPnlDollars > 0
                  ? 'text-[#33B8AB]/85'
                  : tickOpenPnlDollars < 0
                    ? 'text-[#DE6E62]/85'
                    : 'text-[#686F7B]'
              }`}
            >
              {formatCompactSignedDollars(tickOpenPnlDollars)}
            </span>
          )}
        </div>

        {/* COL 4: ASK CLICKABLE DEPTH COLUMN */}
        <button
          type="button"
          disabled={busy}
          onPointerDown={onIntentWarm}
          onClick={(e) => onCellClick(e, rowPrice, 'sell')}
          aria-label={`Sell at $${priceText}`}
          className={`group/ask relative flex items-center justify-start pl-2 overflow-hidden border-r border-white/[0.05] transition-colors focus:outline-none ${
            isAskRow
              ? 'bg-[#D1594D]/[0.12] hover:bg-[#D1594D]/[0.18]'
              : 'bg-transparent hover:bg-[#D1594D]/[0.12]'
          }`}
        >
          {askDepthPct > 0 && (
            <span
              aria-hidden="true"
              style={{
                width: `${askDepthPct}%`,
                backgroundColor: 'rgba(209, 89, 77, 0.22)',
              }}
              className="pointer-events-none absolute left-0 top-0.5 bottom-0.5 border-r border-[#D1594D]/45 rounded-r-[2px]"
            />
          )}
          <span className="relative z-10 flex items-center gap-1 font-mono-num text-data">
            {isAskRow && (
              <span className="font-bold text-[#DE6E62]">
                {formatCompactSize(askSize) || 'ASK'}
              </span>
            )}
            {askHoverPreview && (
              <span
                aria-hidden="true"
                className={`opacity-0 group-hover/ask:opacity-100 group-focus-visible/ask:opacity-100 transition-opacity px-1 py-px rounded-[3px] text-2xs font-bold tracking-wide leading-none ${
                  askHoverPreview === 'STP' ||
                  askHoverPreview === 'TRL' ||
                  askHoverPreview === 'OCO' ||
                  askHoverPreview === 'MOVE'
                    ? 'bg-[#352814] text-[#E8C684]'
                    : 'bg-[#3B1E1C] text-[#F2BCB6]'
                }`}
              >
                {askHoverPreview}
              </span>
            )}
          </span>
        </button>

        {/* COL 5: SELL WORKING ORDERS & SELL STOPS */}
        <div className="px-0.5 py-0.5 flex flex-col items-center justify-center gap-0.5">
          {rowSellOrders.map((order) => {
            const label = `LMT ${order.remainingQuantity}`;
            const item: MovingLadderItem = {
              kind: 'order',
              id: order.brokerOrderId,
              side: 'sell',
              label,
              fromPriceSubCents: rowPrice,
              order,
            };
            const isSelectedToMove = movingItemId === order.brokerOrderId;
            return (
              <div
                key={order.brokerOrderId}
                draggable={isLiveMode && !isFrozenQuotes}
                onDragStart={(e) => onStartDragItem(e, item)}
                onDragEnd={onEndDragItem}
                onClick={(e) => onToggleMoveItem(e, item)}
                title={`Sell ${label} @ $${priceText} — Drag or click to move`}
                className={`w-full h-[20px] px-1 rounded-[4px] font-mono-num text-2xs font-bold inline-flex items-center justify-between gap-0.5 cursor-grab active:cursor-grabbing border transition-colors ${
                  isSelectedToMove
                    ? 'bg-[#D1594D] text-[#141517] border-[#E8EAEE]'
                    : 'bg-[#3B1E1C] text-[#F2BCB6] border-[#D1594D]/45 hover:bg-[#4C2623]'
                }`}
              >
                <span className="truncate leading-none">{label}</span>
                <button
                  type="button"
                  onClick={(e) => onCancelSingleOrder(e, order.brokerOrderId)}
                  aria-label={`Cancel sell order ${label}`}
                  className="opacity-75 hover:opacity-100 leading-none shrink-0"
                >
                  ×
                </button>
              </div>
            );
          })}

          {rowSellTriggers.map((trigger) => {
            const kind = getTriggerChipKind(trigger);
            const qtyText = getTriggerChipQtyLabel(trigger, positionQty);
            const label = `${kind} ${qtyText}`;
            const item: MovingLadderItem = {
              kind: 'trigger',
              id: trigger.id,
              side: 'sell',
              label,
              fromPriceSubCents: rowPrice,
              trigger,
            };
            const isSelectedToMove = movingItemId === trigger.id;
            return (
              <div
                key={trigger.id}
                draggable={isLiveMode && !isFrozenQuotes}
                onDragStart={(e) => onStartDragItem(e, item)}
                onDragEnd={onEndDragItem}
                onClick={(e) => onToggleMoveItem(e, item)}
                title={getTriggerTooltip(trigger, 'Sell', label, rowPrice)}
                className={`w-full h-[20px] px-1 rounded-[4px] font-mono-num text-2xs font-bold inline-flex items-center justify-between gap-0.5 cursor-grab active:cursor-grabbing border transition-colors ${
                  isSelectedToMove
                    ? 'bg-[#D4A14B] text-[#141517] border-[#E8EAEE]'
                    : kind === 'TRL'
                      ? 'bg-[#352814] text-[#E8C684] border-[#D4A14B]/60 hover:bg-[#43331A]'
                      : kind === 'TP'
                        ? 'bg-[#352814]/85 text-[#E8C684] border-[#D4A14B]/45 hover:bg-[#43331A]'
                        : 'bg-[#352814]/75 text-[#D4A14B] border-[#D4A14B]/40 hover:bg-[#43331A]'
                }`}
              >
                <span className="truncate leading-none">{label}</span>
                <button
                  type="button"
                  onClick={(e) => onCancelSingleTrigger(e, trigger.id)}
                  aria-label={`Cancel sell trigger ${label}`}
                  className="opacity-75 hover:opacity-100 leading-none shrink-0"
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      </div>
    );
  },
);

TradeLadderRow.displayName = 'TradeLadderRow';
