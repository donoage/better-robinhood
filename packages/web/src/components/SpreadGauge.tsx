import React, { useId } from 'react';
import {
  computeSpreadBps,
  SUBCENTS_PER_DOLLAR,
  type OptionAction,
  type OrderExecutionType,
} from '@better-robinhood/shared';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';

export interface SpreadGaugeProps {
  bidSubCents: number;
  askSubCents: number;
  midSubCents?: number;
  limitPriceSubCents: number;
  bidSize?: number | null;
  askSize?: number | null;
  overnightMarkOnly?: boolean;
  overnightStaleRth?: boolean;
  action: OptionAction;
  spreadWarningBps: number;
  orderType?: OrderExecutionType;
  onSelectPrice?: (priceSubCents: number) => void;
  onPegBid?: () => void;
  onPegMid?: () => void;
  onPegAsk?: () => void;
  interactive?: boolean;
}

/**
 * Interactive Visual Bid–Mid–Ask Price Rail & NBBO Depth Visualizer.
 * Styled to the OpenMarket editorial dark/paper system with zero neon bloom.
 */
export const SpreadGauge: React.FC<SpreadGaugeProps> = React.memo(
  ({
    bidSubCents,
    askSubCents,
    midSubCents: midSubCentsProp,
    limitPriceSubCents,
    bidSize,
    askSize,
    overnightMarkOnly,
    overnightStaleRth,
    action,
    spreadWarningBps,
    orderType = 'limit',
    onSelectPrice,
    onPegBid,
    onPegMid,
    onPegAsk,
    interactive,
  }) => {
    const uid = useId();
    const isPaper = useIsPaperTheme();
    const isInteractive =
      interactive ?? Boolean(onPegBid || onPegMid || onPegAsk || onSelectPrice);

    const safeBid = Number.isFinite(bidSubCents) && bidSubCents > 0 ? bidSubCents : 0;
    const safeAsk = Number.isFinite(askSubCents) && askSubCents > 0 ? askSubCents : 0;
    const safeLimit =
      Number.isFinite(limitPriceSubCents) && limitPriceSubCents >= 0 ? limitPriceSubCents : 0;

    const hasBid = safeBid > 0;
    const hasAsk = safeAsk > 0;
    const hasBothSides = hasBid && hasAsk;

    const spreadSubCents = hasBothSides ? Math.max(0, safeAsk - safeBid) : 0;
    const spreadBps = hasBothSides ? computeSpreadBps(safeBid, safeAsk) : 0;
    const isWide = hasBothSides && spreadBps >= spreadWarningBps;

    const midSubCents =
      midSubCentsProp != null && Number.isFinite(midSubCentsProp) && midSubCentsProp > 0
        ? midSubCentsProp
        : hasBothSides
          ? Math.round((safeBid + safeAsk) / 2)
          : hasBid
            ? safeBid
            : hasAsk
              ? safeAsk
              : 0;

    const anchorLow = hasBothSides
      ? safeBid
      : hasBid
        ? safeBid
        : hasAsk
          ? safeAsk
          : safeLimit;
    const anchorHigh = hasBothSides
      ? safeAsk
      : hasAsk
        ? safeAsk
        : hasBid
          ? safeBid
          : Math.max(safeLimit, 1000);
    const padSpan = Math.max(spreadSubCents * 0.65, 300);
    const trackMin = Math.max(0, anchorLow - padSpan);
    const trackMax = Math.max(trackMin + 100, anchorHigh + padSpan);
    const trackSpan = Math.max(1, trackMax - trackMin);

    const W = 240;
    const xFor = (px: number) => {
      if (!Number.isFinite(px)) return W / 2;
      return Math.max(10, Math.min(W - 10, ((px - trackMin) / trackSpan) * W));
    };

    const bidX = xFor(safeBid);
    const askX = xFor(safeAsk);
    const midX = xFor(midSubCents);
    const limitX = xFor(safeLimit);

    const isBuy = action === 'BTO' || action === 'BTC';
    const touchSubCents = isBuy
      ? hasAsk
        ? safeAsk
        : midSubCents
      : hasBid
        ? safeBid
        : midSubCents;
    const touchX = xFor(touchSubCents);

    const isSmartChase = orderType === 'smart_chase';
    const isMarket = orderType === 'market';

    const isCrossingFar =
      !isSmartChase &&
      !isMarket &&
      ((isBuy && safeAsk > 0 && safeLimit > safeAsk) ||
        (!isBuy && safeBid > 0 && safeLimit < safeBid));

    const safeBidSize = bidSize != null && Number.isFinite(bidSize) && bidSize > 0 ? bidSize : 0;
    const safeAskSize = askSize != null && Number.isFinite(askSize) && askSize > 0 ? askSize : 0;
    const totalSize = safeBidSize + safeAskSize;
    const bidRatio = totalSize > 0 ? safeBidSize / totalSize : 0.5;
    const askRatio = 1 - bidRatio;
    const bidDominant = totalSize > 0 && bidRatio >= 0.58;
    const askDominant = totalSize > 0 && askRatio >= 0.58;

    const bullColor = isPaper ? '#1E8A7E' : '#26A69A';
    const bearColor = isPaper ? '#C44E43' : '#D1594D';
    const goldColor = isPaper ? '#A97A26' : '#D4A14B';
    const inkColor = isPaper ? '#181A1E' : '#E8EAEE';
    const surfaceBg = isPaper ? '#F6F3EB' : '#141517';

    const markerFill = isMarket || isCrossingFar ? goldColor : inkColor;
    const markerStroke =
      isMarket || isCrossingFar
        ? surfaceBg
        : isSmartChase
          ? goldColor
          : isBuy
            ? bullColor
            : bearColor;
    const markerHalo =
      isMarket || isCrossingFar
        ? isPaper
          ? 'rgba(169, 122, 38, 0.20)'
          : 'rgba(212, 161, 75, 0.22)'
        : isSmartChase
          ? isPaper
            ? 'rgba(169, 122, 38, 0.16)'
            : 'rgba(212, 161, 75, 0.18)'
          : isPaper
            ? 'rgba(24, 26, 30, 0.12)'
            : 'rgba(232, 234, 238, 0.14)';

    // Smart Chase trajectory points from MID -> Touch
    const chaseLeft = Math.min(midX, touchX);
    const chaseWidth = Math.abs(touchX - midX);
    const chaseDir = touchX >= midX ? 1 : -1;
    const chaseStepDots = [0.25, 0.5, 0.75].map((t) => midX + (touchX - midX) * t);
    const activeMarkerX = isMarket ? touchX : isSmartChase ? midX : limitX;

    // Active zone highlighting for interactive Bid | Mid | Ask pills
    const lockedSpread = bidSubCents > 0 && bidSubCents === askSubCents;
    const bidActive =
      orderType === 'limit' &&
      !lockedSpread &&
      bidSubCents > 0 &&
      Math.abs(limitPriceSubCents - bidSubCents) <= 50;
    const askActive =
      orderType === 'limit' &&
      !lockedSpread &&
      askSubCents > 0 &&
      Math.abs(limitPriceSubCents - askSubCents) <= 50;
    const midActive =
      orderType === 'limit' &&
      !bidActive &&
      !askActive &&
      midSubCents > 0 &&
      Math.abs(limitPriceSubCents - midSubCents) <= 50;

    const handleSnapBid = () => {
      if (!isInteractive || bidSubCents <= 0) return;
      if (onPegBid) {
        onPegBid();
      } else {
        onSelectPrice?.(bidSubCents);
      }
    };

    const handleSnapMid = () => {
      if (!isInteractive || midSubCents <= 0) return;
      if (onPegMid) {
        onPegMid();
      } else {
        onSelectPrice?.(midSubCents);
      }
    };

    const handleSnapAsk = () => {
      if (!isInteractive || askSubCents <= 0) return;
      if (onPegAsk) {
        onPegAsk();
      } else {
        onSelectPrice?.(askSubCents);
      }
    };

    const handleTrackClick = (e: React.MouseEvent<SVGSVGElement>) => {
      if (!isInteractive) return;
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.width <= 0) return;
      const clickX = ((e.clientX - rect.left) / rect.width) * W;
      const targets: Array<{ x: number; run: () => void }> = [];
      if (hasBid) targets.push({ x: bidX, run: handleSnapBid });
      if (midSubCents > 0) targets.push({ x: midX, run: handleSnapMid });
      if (hasAsk) targets.push({ x: askX, run: handleSnapAsk });
      if (targets.length === 0) return;
      let best = targets[0]!;
      let bestDist = Math.abs(clickX - best.x);
      for (let i = 1; i < targets.length; i++) {
        const d = Math.abs(clickX - targets[i]!.x);
        if (d < bestDist) {
          bestDist = d;
          best = targets[i]!;
        }
      }
      best.run();
    };

    return (
      <div
        className={`rounded-[6px] border p-2.5 select-none flex flex-col gap-2 ${
          isPaper
            ? 'bg-[#F6F3EB] border-[#181A1E]/[0.10]'
            : 'bg-[#141517] border-white/[0.075]'
        }`}
      >
        {/* Top Caption: NBBO Depth + Spread + Active Execution Tag */}
        <div className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 text-compact whitespace-nowrap">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className={`uppercase tracking-wider font-semibold text-compact ${
                isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'
              }`}
            >
              {overnightStaleRth
                ? 'Stale RTH'
                : overnightMarkOnly
                  ? 'GTH Overnight'
                  : 'NBBO Depth'}
            </span>
            <span
              title={
                overnightStaleRth
                  ? 'Stale RTH close quote — awaiting live 24/5 overnight mark (execution blocked)'
                  : overnightMarkOnly
                    ? 'Live 15s overnight mark from Robinhood 24/5 feed (Robinhood MCP option NBBO pauses outside RTH)'
                    : hasBothSides
                      ? `Bid-Ask spread: $${(spreadSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} (${(spreadBps / 100).toFixed(1)}% of mid)`
                      : undefined
              }
              className={`font-mono-num px-1.5 py-px rounded-[4px] text-compact font-medium ${
                overnightStaleRth
                  ? isPaper
                    ? 'bg-[#A97A26]/[0.14] text-[#8C641C]'
                    : 'bg-[#D4A14B]/[0.14] text-[#D4A14B]'
                  : overnightMarkOnly
                    ? isPaper
                      ? 'bg-[#1E8A7E]/[0.12] text-[#125C54]'
                      : 'bg-[#26A69A]/[0.14] text-[#64CFC4]'
                    : !hasBothSides || isWide
                      ? isPaper
                        ? 'bg-[#A97A26]/[0.14] text-[#8C641C]'
                        : 'bg-[#D4A14B]/[0.14] text-[#D4A14B]'
                      : isPaper
                        ? 'bg-[#181A1E]/[0.06] text-[#5C626E]'
                        : 'bg-white/[0.05] text-[#8F95A0]'
              }`}
            >
              {overnightStaleRth
                ? 'Awaiting 24/5 mark'
                : overnightMarkOnly
                  ? 'NBBO paused'
                  : hasBothSides
                    ? `$${(spreadSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} · ${(spreadBps / 100).toFixed(1)}%`
                    : hasBid
                      ? 'No ask'
                      : hasAsk
                        ? 'No bid'
                        : 'No NBBO'}
            </span>
          </div>

          <div className="font-mono-num text-compact flex items-center gap-1 shrink-0">
            {isSmartChase ? (
              <span
                className={`px-1.5 py-px rounded-[4px] font-semibold tracking-tight inline-flex items-center gap-0.5 ${
                  isPaper
                    ? 'bg-[#181A1E]/[0.07] text-[#181A1E]'
                    : 'bg-white/[0.07] text-[#E8EAEE]'
                }`}
              >
                <span className={isPaper ? 'text-[#A97A26]' : 'text-[#D4A14B]'}>⚡</span>
                <span>
                  {overnightStaleRth
                    ? 'STALE RTH'
                    : overnightMarkOnly
                      ? 'GTH 15s MARK'
                      : isBuy
                        ? 'MID → ASK'
                        : 'MID → BID'}
                </span>
              </span>
            ) : isMarket ? (
              <span
                className={`px-1.5 py-px rounded-[4px] font-semibold ${
                  isPaper
                    ? 'bg-[#A97A26]/[0.14] text-[#8C641C]'
                    : 'bg-[#D4A14B]/[0.14] text-[#D4A14B]'
                }`}
              >
                MKT ~${(touchSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
              </span>
            ) : isCrossingFar ? (
              <span
                className={`px-1.5 py-px rounded-[4px] font-semibold ${
                  isPaper
                    ? 'bg-[#A97A26]/[0.14] text-[#8C641C]'
                    : 'bg-[#D4A14B]/[0.14] text-[#D4A14B]'
                }`}
              >
                LIMIT · OUT
              </span>
            ) : (
              <span
                className={`px-1.5 py-px rounded-[4px] font-semibold ${
                  isPaper
                    ? 'bg-[#181A1E]/[0.07] text-[#181A1E]'
                    : 'bg-white/[0.06] text-[#E8EAEE]'
                }`}
              >
                LIMIT ${(limitPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
              </span>
            )}
          </div>
        </div>

        {/* GPU-Composited SVG NBBO Track + Smart Chase / Market / Limit Marker */}
        <svg
          viewBox={`0 0 ${W} 26`}
          onClick={handleTrackClick}
          className={`w-full h-[26px] block overflow-visible ${isInteractive ? 'cursor-pointer' : ''}`}
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={`${uid}-nbbo-band`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor={bullColor} stopOpacity={0.76} />
              <stop offset="50%" stopColor={inkColor} stopOpacity={0.18} />
              <stop offset="100%" stopColor={bearColor} stopOpacity={0.76} />
            </linearGradient>
            <linearGradient
              id={`${uid}-chase-ribbon`}
              x1={isBuy ? '0' : '1'}
              y1="0"
              x2={isBuy ? '1' : '0'}
              y2="0"
            >
              <stop offset="0%" stopColor={goldColor} stopOpacity={0.08} />
              <stop offset="70%" stopColor={goldColor} stopOpacity={0.24} />
              <stop offset="100%" stopColor={inkColor} stopOpacity={0.34} />
            </linearGradient>
          </defs>

          {/* Base Rail */}
          <rect
            x={4}
            y={10.5}
            width={W - 8}
            height={5}
            rx={2.5}
            fill={isPaper ? 'rgba(24, 26, 30, 0.08)' : 'rgba(255, 255, 255, 0.07)'}
          />

          {/* Active Teal-Jade to Terracotta-Coral NBBO Band (only when both sides quoted) */}
          {hasBothSides && (
            <rect
              x={Math.min(bidX, askX)}
              y={10.5}
              width={Math.max(4, Math.abs(askX - bidX))}
              height={5}
              rx={2.5}
              fill={`url(#${uid}-nbbo-band)`}
              className="transition-all duration-200 ease-out"
            />
          )}

          {/* Smart Chase MID->Touch Trajectory Ribbon + Marching Line + Step Dots + Arrowhead */}
          {isSmartChase && hasBothSides && chaseWidth > 2 && (
            <g>
              <rect
                x={chaseLeft}
                y={8}
                width={chaseWidth}
                height={10}
                rx={4}
                fill={`url(#${uid}-chase-ribbon)`}
              />
              <path
                d={`M ${midX.toFixed(1)},13 L ${(touchX - chaseDir * 4.5).toFixed(1)},13`}
                fill="none"
                stroke={goldColor}
                strokeWidth={1.5}
                strokeDasharray="4 4"
                strokeLinecap="round"
                className="svg-chase-flow"
              />
              {chaseStepDots.map((cx, i) => (
                <circle
                  key={i}
                  cx={cx}
                  cy={13}
                  r={1.2}
                  fill={inkColor}
                  opacity={0.55 + i * 0.12}
                />
              ))}
              <polygon
                points={`${(touchX - chaseDir * 1.5).toFixed(1)},13 ${(touchX - chaseDir * 6.5).toFixed(1)},10 ${(touchX - chaseDir * 6.5).toFixed(1)},16`}
                fill={goldColor}
              />
              <circle
                cx={touchX}
                cy={13}
                r={4}
                fill={isPaper ? 'rgba(169, 122, 38, 0.12)' : 'rgba(212, 161, 75, 0.12)'}
                stroke={goldColor}
                strokeWidth={1}
                strokeDasharray="2 1.5"
              />
            </g>
          )}

          {/* Bid / Mid / Ask Tick Marks (hide unquoted sides) */}
          {hasBid && (
            <line
              x1={bidX}
              y1={4}
              x2={bidX}
              y2={22}
              stroke={bullColor}
              strokeWidth={1.5}
              strokeLinecap="round"
              className="transition-all duration-200 ease-out"
            />
          )}
          {midSubCents > 0 && (
            <g
              style={{
                transform: `translate3d(${midX.toFixed(1)}px, 13px, 0)`,
                transition: 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <circle
                r={5.2}
                fill={isPaper ? 'rgba(24, 26, 30, 0.10)' : 'rgba(232, 234, 238, 0.11)'}
                className="animate-pulse"
              />
              <line
                x1={0}
                y1={-6}
                x2={0}
                y2={6}
                stroke={isPaper ? 'rgba(24, 26, 30, 0.34)' : 'rgba(232, 234, 238, 0.34)'}
                strokeWidth={1.1}
                strokeLinecap="round"
              />
            </g>
          )}
          {hasAsk && (
            <line
              x1={askX}
              y1={4}
              x2={askX}
              y2={22}
              stroke={bearColor}
              strokeWidth={1.5}
              strokeLinecap="round"
              className="transition-all duration-200 ease-out"
            />
          )}

          {/* GPU-Animated Active Price / Touch Marker Dot */}
          <g
            style={{
              transform: `translate3d(${activeMarkerX.toFixed(1)}px, 13px, 0)`,
              transition: 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)',
            }}
          >
            {isMarket && (
              <circle
                r={8}
                fill={isPaper ? 'rgba(169, 122, 38, 0.20)' : 'rgba(212, 161, 75, 0.22)'}
                className="animate-radar-ping"
              />
            )}
            <circle r={isMarket ? 7.5 : 6.8} fill={markerHalo} />
            <circle r={4} fill={markerFill} stroke={markerStroke} strokeWidth={1.5} />
          </g>
        </svg>

        {/* Interactive 3-Zone Direct-Manipulation Bid | Mid | Ask Rail Buttons */}
        <div
          role="group"
          aria-label="Snap order price to NBBO"
          className="grid grid-cols-3 gap-1"
        >
          <button
            type="button"
            aria-label="Snap to Bid"
            aria-pressed={bidActive}
            disabled={!isInteractive || bidSubCents <= 0}
            onClick={handleSnapBid}
            title={
              isInteractive
                ? `Snap limit to Bid $${(bidSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} (Hotkey: B)`
                : undefined
            }
            className={`rounded-[4px] px-2 py-1.5 text-left border transition-colors font-mono-num ${
              bidActive
                ? isPaper
                  ? 'bg-[#1E8A7E]/[0.14] border-[#1E8A7E]/50'
                  : 'bg-[#26A69A]/[0.15] border-[#26A69A]/55'
                : isInteractive
                  ? isPaper
                    ? 'bg-[#EFECE4] border-[#181A1E]/[0.10] hover:bg-[#E5E1D7] hover:border-[#1E8A7E]/45 cursor-pointer'
                    : 'bg-[#181A1E] border-white/[0.075] hover:bg-[#1E2025] hover:border-[#26A69A]/45 cursor-pointer'
                  : isPaper
                    ? 'bg-[#EFECE4] border-[#181A1E]/[0.08] cursor-default'
                    : 'bg-[#181A1E] border-white/[0.06] cursor-default'
            } disabled:opacity-45`}
          >
            <div
              className={`flex items-center justify-between text-2xs uppercase tracking-wider font-semibold ${
                isPaper ? 'text-[#5C626E]' : 'text-[#7E8591]'
              }`}
            >
              <span>Bid</span>
              {isInteractive && (
                <kbd
                  className={`px-1 py-0 rounded-[3px] border text-2xs leading-tight font-mono-num ${
                    isPaper
                      ? 'bg-[#E5E1D7] border-[#181A1E]/[0.14] text-[#5C626E]'
                      : 'bg-[#141517] border-white/[0.10] text-[#7E8591]'
                  }`}
                >
                  B
                </kbd>
              )}
            </div>
            <div
              className={`text-xs font-bold leading-tight mt-0.5 ${
                isPaper ? 'text-[#1E8A7E]' : 'text-[#26A69A]'
              }`}
            >
              ${(bidSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
            </div>
          </button>

          <button
            type="button"
            aria-label="Snap to Mid"
            aria-pressed={midActive}
            disabled={
              !isInteractive ||
              midSubCents <= 0 ||
              (Boolean(overnightStaleRth) && !hasBid && !hasAsk)
            }
            onClick={handleSnapMid}
            title={
              isInteractive
                ? `Snap limit to Mid $${(midSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} (Hotkey: M)`
                : undefined
            }
            className={`rounded-[4px] px-2 py-1.5 text-center border transition-colors font-mono-num ${
              midActive
                ? isPaper
                  ? 'bg-[#181A1E]/[0.10] border-[#181A1E]/35'
                  : 'bg-[#E8EAEE]/[0.12] border-[#E8EAEE]/35'
                : isSmartChase
                  ? isPaper
                    ? 'bg-[#EFECE4] border-[#A97A26]/40 hover:bg-[#E5E1D7] hover:border-[#A97A26]/65 cursor-pointer'
                    : 'bg-[#181A1E] border-[#D4A14B]/40 hover:bg-[#1E2025] hover:border-[#D4A14B]/65 cursor-pointer'
                  : isInteractive
                    ? isPaper
                      ? 'bg-[#EFECE4] border-[#181A1E]/[0.10] hover:bg-[#E5E1D7] hover:border-[#181A1E]/25 cursor-pointer'
                      : 'bg-[#181A1E] border-white/[0.075] hover:bg-[#1E2025] hover:border-white/[0.18] cursor-pointer'
                    : isPaper
                      ? 'bg-[#EFECE4] border-[#181A1E]/[0.08] cursor-default'
                      : 'bg-[#181A1E] border-white/[0.06] cursor-default'
            } disabled:opacity-45`}
          >
            <div
              className={`flex items-center justify-center gap-1 text-2xs uppercase tracking-wider font-semibold ${
                isPaper ? 'text-[#5C626E]' : 'text-[#7E8591]'
              }`}
            >
              <span>Mid</span>
              {isInteractive && (
                <kbd
                  className={`px-1 py-0 rounded-[3px] border text-2xs leading-tight font-mono-num ${
                    isPaper
                      ? 'bg-[#E5E1D7] border-[#181A1E]/[0.14] text-[#5C626E]'
                      : 'bg-[#141517] border-white/[0.10] text-[#7E8591]'
                  }`}
                >
                  M
                </kbd>
              )}
            </div>
            <div
              className={`text-xs font-bold leading-tight mt-0.5 ${
                isPaper ? 'text-[#181A1E]' : 'text-[#E8EAEE]'
              }`}
            >
              ${(midSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
            </div>
          </button>

          <button
            type="button"
            aria-label="Snap to Ask"
            aria-pressed={askActive}
            disabled={!isInteractive || askSubCents <= 0}
            onClick={handleSnapAsk}
            title={
              isInteractive
                ? `Snap limit to Ask $${(askSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} (Hotkey: A)`
                : undefined
            }
            className={`rounded-[4px] px-2 py-1.5 text-right border transition-colors font-mono-num ${
              askActive
                ? isPaper
                  ? 'bg-[#C44E43]/[0.14] border-[#C44E43]/50'
                  : 'bg-[#D1594D]/[0.15] border-[#D1594D]/55'
                : isInteractive
                  ? isPaper
                    ? 'bg-[#EFECE4] border-[#181A1E]/[0.10] hover:bg-[#E5E1D7] hover:border-[#C44E43]/45 cursor-pointer'
                    : 'bg-[#181A1E] border-white/[0.075] hover:bg-[#1E2025] hover:border-[#D1594D]/45 cursor-pointer'
                  : isPaper
                    ? 'bg-[#EFECE4] border-[#181A1E]/[0.08] cursor-default'
                    : 'bg-[#181A1E] border-white/[0.06] cursor-default'
            } disabled:opacity-45`}
          >
            <div
              className={`flex items-center justify-between text-2xs uppercase tracking-wider font-semibold ${
                isPaper ? 'text-[#5C626E]' : 'text-[#7E8591]'
              }`}
            >
              {isInteractive ? (
                <kbd
                  className={`px-1 py-0 rounded-[3px] border text-2xs leading-tight font-mono-num ${
                    isPaper
                      ? 'bg-[#E5E1D7] border-[#181A1E]/[0.14] text-[#5C626E]'
                      : 'bg-[#141517] border-white/[0.10] text-[#7E8591]'
                  }`}
                >
                  A
                </kbd>
              ) : (
                <span />
              )}
              <span>Ask</span>
            </div>
            <div
              className={`text-xs font-bold leading-tight mt-0.5 ${
                isPaper ? 'text-[#C44E43]' : 'text-[#DE6E62]'
              }`}
            >
              ${(askSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
            </div>
          </button>
        </div>

        {/* Sleek Hairline Bid-vs-Ask Size Liquidity Bar */}
        <div className="flex items-center justify-between gap-2 text-compact font-mono-num whitespace-nowrap">
          <span
            title="Contracts quoted at best Bid"
            className={`font-medium shrink-0 ${
              isPaper ? 'text-[#1E8A7E]' : 'text-[#26A69A]/90'
            }`}
          >
            {bidSize != null ? `${bidSize.toLocaleString('en-US')} bid` : '—'}
          </span>

          {totalSize > 0 ? (
            <div
              className={`relative flex-1 h-[4px] rounded-full overflow-hidden ${
                isPaper ? 'bg-[#181A1E]/[0.08]' : 'bg-white/[0.07]'
              }`}
            >
              <div
                className={`absolute inset-0 origin-left transition-transform duration-200 ease-out ${
                  isPaper
                    ? bidDominant
                      ? 'bg-[#1E8A7E]'
                      : 'bg-[#1E8A7E]/75'
                    : bidDominant
                      ? 'bg-[#33B8AB]'
                      : 'bg-[#26A69A]/75'
                }`}
                style={{ transform: `scaleX(${bidRatio})` }}
              />
              <div
                className={`absolute inset-0 origin-right transition-transform duration-200 ease-out ${
                  isPaper
                    ? askDominant
                      ? 'bg-[#C44E43]'
                      : 'bg-[#C44E43]/75'
                    : askDominant
                      ? 'bg-[#DE6E62]'
                      : 'bg-[#D1594D]/75'
                }`}
                style={{ transform: `scaleX(${askRatio})` }}
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0"
                style={{
                  transform: `translate3d(${((bidRatio - 1) * 100).toFixed(2)}%, 0, 0)`,
                  transition: 'transform 180ms ease-out',
                }}
              >
                <span
                  className={`absolute right-0 inset-y-0 w-[1.5px] ${
                    isPaper ? 'bg-[#181A1E]' : 'bg-[#E8EAEE]'
                  }`}
                />
              </div>
            </div>
          ) : (
            <div
              className={`flex-1 h-[4px] rounded-full ${
                isPaper ? 'bg-[#181A1E]/[0.06]' : 'bg-white/[0.05]'
              }`}
            />
          )}

          <span
            title="Contracts quoted at best Ask"
            className={`font-medium shrink-0 ${
              isPaper ? 'text-[#C44E43]' : 'text-[#DE6E62]/90'
            }`}
          >
            {askSize != null ? `${askSize.toLocaleString('en-US')} ask` : '—'}
          </span>
        </div>
      </div>
    );
  },
);
SpreadGauge.displayName = 'SpreadGauge';
