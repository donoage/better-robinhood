import React, { useId, useMemo, useState } from 'react';
import type { ComboPayoffResult } from '../lib/spreadAnalytics';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';
import { PRIVACY_MASK_AMOUNT, usePrivacyMode } from '../state/privacyMode';

export interface ComboPayoffChartProps {
  payoff: ComboPayoffResult;
  underlyingPrice: number;
  height?: number;
  showT0Default?: boolean;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Interactive SVG Multi-Leg Combo Payoff Diagram.
 * Visual language matches PayoffChart.tsx (OpenMarket editorial Dark + Warm Paper).
 */
export const ComboPayoffChart: React.FC<ComboPayoffChartProps> = React.memo(
  ({ payoff, underlyingPrice, height = 160, showT0Default = true }) => {
    const uid = useId();
    const isPaper = useIsPaperTheme();
    const privacyMode = usePrivacyMode();
    const [hoverIdx, setHoverIdx] = useState<number | null>(null);
    const [showT0, setShowT0] = useState<boolean>(showT0Default);

    const W = 520;
    const H = height;
    const padL = 12;
    const padR = 12;
    const padT = 22;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const formatDollar = (v: number | null, unlimitedLabel = '∞'): string => {
      if (v === null || !Number.isFinite(v)) return unlimitedLabel;
      if (privacyMode) return PRIVACY_MASK_AMOUNT;
      const sign = v > 0 ? '+' : v < 0 ? '-' : '';
      return `${sign}$${Math.abs(v).toLocaleString('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      })}`;
    };

    const geom = useMemo(() => {
      const { points, minPrice, maxPrice, breakevens } = payoff;
      if (points.length === 0) return null;

      const allPnls = points.flatMap((p) => (showT0 ? [p.expiryPnl, p.t0Pnl] : [p.expiryPnl]));
      const rawMax = Math.max(...allPnls, 10);
      const rawMin = Math.min(...allPnls, -10);
      const maxAbs = Math.max(Math.abs(rawMax), Math.abs(rawMin), 1);
      const yMax = Math.max(rawMax * 1.15, maxAbs * 0.35);
      const yMin = Math.min(rawMin * 1.15, -maxAbs * 0.35);
      const ySpan = yMax - yMin || 1;
      const xSpan = maxPrice - minPrice || 1;

      const xForPrice = (px: number) => padL + ((px - minPrice) / xSpan) * plotW;
      const yForPnl = (pnl: number) => padT + (1 - (pnl - yMin) / ySpan) * plotH;

      const zeroY = yForPnl(0);
      const coords = points.map((pt) => ({
        x: xForPrice(pt.underlyingPrice),
        y: yForPnl(pt.expiryPnl),
        t0Y: yForPnl(pt.t0Pnl),
        price: pt.underlyingPrice,
        expiryPnl: pt.expiryPnl,
        t0Pnl: pt.t0Pnl,
      }));

      const expiryLinePath = coords
        .map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
        .join(' ');
      const t0LinePath = coords
        .map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.t0Y.toFixed(1)}`)
        .join(' ');

      const first = coords[0]!;
      const last = coords[coords.length - 1]!;
      const areaPath = `${expiryLinePath} L${last.x.toFixed(1)},${zeroY.toFixed(1)} L${first.x.toFixed(1)},${zeroY.toFixed(1)} Z`;

      const spotX = clamp(xForPrice(underlyingPrice), padL, W - padR);
      const spotText = `Spot $${underlyingPrice.toFixed(2)}`;
      const spotPillW = Math.max(66, spotText.length * 5.2 + 12);
      const spotPillX = clamp(spotX, padL + spotPillW / 2, W - padR - spotPillW / 2);

      // Compute non-overlapping breakeven pills along bottom band
      const beMarkers: Array<{ x: number; price: number; label: string; pillX: number; pillW: number }> = [];
      let prevRight = padL - 10;
      for (const be of breakevens) {
        if (be < minPrice || be > maxPrice) continue;
        const x = xForPrice(be);
        const label = `BE $${be.toFixed(2)}`;
        const pillW = Math.max(58, label.length * 5.2 + 10);
        let pillX = clamp(x, padL + pillW / 2, W - padR - pillW / 2);
        if (pillX - pillW / 2 < prevRight + 4) {
          pillX = Math.min(W - padR - pillW / 2, prevRight + 4 + pillW / 2);
        }
        prevRight = pillX + pillW / 2;
        beMarkers.push({ x, price: be, label, pillX, pillW });
      }

      return {
        coords,
        expiryLinePath,
        t0LinePath,
        areaPath,
        zeroY,
        spotX,
        spotText,
        spotPillW,
        spotPillX,
        beMarkers,
      };
    }, [payoff, plotW, plotH, underlyingPrice, showT0, W, H]);

    const hoveredPoint = hoverIdx !== null && geom ? geom.coords[hoverIdx] ?? null : null;

    const updateHover = (clientX: number, svgEl: SVGSVGElement) => {
      if (!geom || geom.coords.length === 0) return;
      const rect = svgEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const relX = ((clientX - rect.left) / rect.width) * W;
      let bestIdx = 0;
      let bestDist = Math.abs(geom.coords[0]!.x - relX);
      for (let i = 1; i < geom.coords.length; i += 1) {
        const dist = Math.abs(geom.coords[i]!.x - relX);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      setHoverIdx(bestIdx);
    };

    // OpenMarket Dark / Paper SVG tokens
    const canvasBg = isPaper ? '#F6F3EB' : '#141517';
    const pillBg = isPaper ? '#EFECE4' : '#181A1E';
    const pillElevatedBg = isPaper ? '#E5E1D7' : '#1E2025';
    const inkColor = isPaper ? '#181A1E' : '#E8EAEE';
    const mutedInk = isPaper ? '#5C626E' : '#8F95A0';
    const bullStroke = isPaper ? '#1E8A7E' : '#33B8AB';
    const bullFillBase = isPaper ? '#1E8A7E' : '#26A69A';
    const bearStroke = isPaper ? '#C44E43' : '#DE6E62';
    const bearFillBase = isPaper ? '#C44E43' : '#D1594D';
    const t0Stroke = isPaper ? '#4B6B9B' : '#7AA2E3';

    const hoverTooltip = useMemo(() => {
      if (!hoveredPoint) return null;
      const priceStr = `$${hoveredPoint.price.toFixed(2)}`;
      const expStr = `Exp ${formatDollar(hoveredPoint.expiryPnl)}`;
      const t0Str = showT0 ? ` · T+0 ${formatDollar(hoveredPoint.t0Pnl)}` : '';
      const fullText = `${priceStr} · ${expStr}${t0Str}`;
      const pillW = Math.max(110, fullText.length * 5.2 + 16);
      const pillH = 17;
      const pillX = clamp(hoveredPoint.x - pillW / 2, padL, W - padR - pillW);
      let pillY = hoveredPoint.y - pillH - 8;
      if (pillY < padT) {
        pillY = Math.min(H - padB - pillH - 2, hoveredPoint.y + 8);
      }
      pillY = clamp(pillY, 2, H - pillH - 2);
      return { priceStr, expStr, t0Str, pillW, pillH, pillX, pillY };
    }, [hoveredPoint, showT0, privacyMode, H]);

    return (
      <div
        className={`rounded-[6px] border px-3 py-2.5 select-none ${
          isPaper
            ? 'bg-[#F6F3EB] border-[#181A1E]/[0.10]'
            : 'bg-[#141517] border-white/[0.075]'
        }`}
      >
        {/* Top Metrics Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-compact mb-1.5 font-mono-num">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <span className={isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'}>
              Max Profit{' '}
              <strong className={isPaper ? 'text-[#1E8A7E]' : 'text-[#33B8AB]'}>
                {formatDollar(payoff.maxProfitDollars, '∞')}
              </strong>
            </span>
            <span className={isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'}>
              Max Loss{' '}
              <strong className={isPaper ? 'text-[#C44E43]' : 'text-[#DE6E62]'}>
                {formatDollar(payoff.maxLossDollars, '∞')}
              </strong>
            </span>
            <span className={isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'}>
              BE{' '}
              <strong className={isPaper ? 'text-[#181A1E]' : 'text-[#E8EAEE]'}>
                {payoff.breakevens.length > 0
                  ? payoff.breakevens.map((b) => `$${b.toFixed(2)}`).join(' / ')
                  : '—'}
              </strong>
            </span>
            {payoff.riskRewardRatio !== null && (
              <span className={isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'}>
                R:R{' '}
                <strong className={isPaper ? 'text-[#181A1E]' : 'text-[#E8EAEE]'}>
                  {payoff.riskRewardRatio.toFixed(2)}×
                </strong>
              </span>
            )}
          </div>

          {/* T+0 Curve Toggle */}
          <button
            type="button"
            aria-pressed={showT0}
            onClick={() => setShowT0((v) => !v)}
            className={`px-2 py-0.5 rounded-[4px] border text-2xs font-semibold transition-colors ${
              showT0
                ? isPaper
                  ? 'bg-[#4B6B9B]/15 border-[#4B6B9B]/40 text-[#2E4B78]'
                  : 'bg-[#7AA2E3]/15 border-[#7AA2E3]/40 text-[#9EC0F5]'
                : isPaper
                  ? 'bg-[#EFECE4] border-[#181A1E]/10 text-[#5C626E]'
                  : 'bg-[#181A1E] border-white/[0.08] text-[#7E8591]'
            }`}
          >
            T+0 Theo
          </button>
        </div>

        {!geom ? (
          <div className="h-[140px] flex items-center justify-center font-mono-num text-data text-[#646A75]">
            Add at least 2 option legs to visualize combo payoff
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${W} ${H}`}
            style={{ height: `${H}px` }}
            className="w-full block cursor-crosshair touch-none overflow-visible"
            onPointerMove={(e) => updateHover(e.clientX, e.currentTarget)}
            onPointerDown={(e) => updateHover(e.clientX, e.currentTarget)}
            onPointerLeave={() => setHoverIdx(null)}
            onPointerCancel={() => setHoverIdx(null)}
            role="img"
            aria-label="Multi-leg combo payoff chart"
          >
            <defs>
              <clipPath id={`${uid}-clip-profit`}>
                <rect x={0} y={0} width={W} height={Math.max(0, geom.zeroY)} />
              </clipPath>
              <clipPath id={`${uid}-clip-loss`}>
                <rect
                  x={0}
                  y={Math.max(0, geom.zeroY)}
                  width={W}
                  height={Math.max(0, H - geom.zeroY)}
                />
              </clipPath>
              <linearGradient id={`${uid}-grad-profit`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={bullFillBase} stopOpacity={0.28} />
                <stop offset="55%" stopColor={bullFillBase} stopOpacity={0.11} />
                <stop offset="100%" stopColor={bullFillBase} stopOpacity={0.01} />
              </linearGradient>
              <linearGradient id={`${uid}-grad-loss`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={bearFillBase} stopOpacity={0.01} />
                <stop offset="45%" stopColor={bearFillBase} stopOpacity={0.11} />
                <stop offset="100%" stopColor={bearFillBase} stopOpacity={0.28} />
              </linearGradient>
            </defs>

            {/* Zero P&L Horizon Line */}
            <line
              x1={padL}
              y1={geom.zeroY}
              x2={W - padR}
              y2={geom.zeroY}
              stroke={isPaper ? 'rgba(24, 26, 30, 0.20)' : 'rgba(255, 255, 255, 0.16)'}
              strokeWidth={1}
              strokeDasharray="3 3"
            />

            {/* Profit Zone */}
            <g clipPath={`url(#${uid}-clip-profit)`}>
              <path d={geom.areaPath} fill={`url(#${uid}-grad-profit)`} />
              <path
                d={geom.expiryLinePath}
                fill="none"
                stroke={bullStroke}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>

            {/* Loss Zone */}
            <g clipPath={`url(#${uid}-clip-loss)`}>
              <path d={geom.areaPath} fill={`url(#${uid}-grad-loss)`} />
              <path
                d={geom.expiryLinePath}
                fill="none"
                stroke={bearStroke}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>

            {/* T+0 Theoretical Curve */}
            {showT0 && (
              <path
                d={geom.t0LinePath}
                fill="none"
                stroke={t0Stroke}
                strokeWidth={1.35}
                strokeDasharray="4 3"
                opacity={0.9}
              />
            )}

            {/* Breakeven Markers */}
            {geom.beMarkers.map((be, idx) => (
              <g key={`${be.price.toFixed(2)}-${idx}`}>
                <line
                  x1={be.x}
                  y1={padT}
                  x2={be.x}
                  y2={H - padB}
                  stroke={isPaper ? 'rgba(24, 26, 30, 0.45)' : 'rgba(232, 234, 238, 0.45)'}
                  strokeWidth={1}
                  strokeDasharray="3 3"
                />
                <circle
                  cx={be.x}
                  cy={geom.zeroY}
                  r={3}
                  fill={canvasBg}
                  stroke={inkColor}
                  strokeWidth={1.4}
                />
                <rect
                  x={be.pillX - be.pillW / 2}
                  y={H - 15}
                  width={be.pillW}
                  height={13}
                  rx={3}
                  fill={pillElevatedBg}
                  stroke={isPaper ? 'rgba(24, 26, 30, 0.22)' : 'rgba(232, 234, 238, 0.22)'}
                  strokeWidth={0.8}
                />
                <text
                  x={be.pillX}
                  y={H - 5.8}
                  textAnchor="middle"
                  fill={inkColor}
                  className="font-mono-num"
                  fontSize={8}
                  fontWeight={600}
                >
                  {be.label}
                </text>
              </g>
            ))}

            {/* Spot Price Line + Top Pill */}
            <line
              x1={geom.spotX}
              y1={padT - 2}
              x2={geom.spotX}
              y2={H - padB}
              stroke={isPaper ? 'rgba(24, 26, 30, 0.28)' : 'rgba(255, 255, 255, 0.24)'}
              strokeWidth={1}
            />
            <g>
              <rect
                x={geom.spotPillX - geom.spotPillW / 2}
                y={2}
                width={geom.spotPillW}
                height={14}
                rx={3}
                fill={pillBg}
                stroke={isPaper ? 'rgba(24, 26, 30, 0.16)' : 'rgba(255, 255, 255, 0.14)'}
                strokeWidth={0.8}
              />
              <text
                x={geom.spotPillX}
                y={11.5}
                textAnchor="middle"
                fill={mutedInk}
                className="font-mono-num"
                fontSize={8}
                fontWeight={600}
              >
                {geom.spotText}
              </text>
            </g>

            {/* Interactive Hover Crosshair & Tooltip */}
            {hoveredPoint && hoverTooltip && (
              <g pointerEvents="none">
                <line
                  x1={hoveredPoint.x}
                  y1={padT}
                  x2={hoveredPoint.x}
                  y2={H - padB}
                  stroke={isPaper ? 'rgba(24, 26, 30, 0.55)' : 'rgba(232, 234, 238, 0.55)'}
                  strokeWidth={1}
                />
                <circle
                  cx={hoveredPoint.x}
                  cy={hoveredPoint.y}
                  r={3.5}
                  fill={hoveredPoint.expiryPnl >= 0 ? bullStroke : bearStroke}
                  stroke={canvasBg}
                  strokeWidth={1.5}
                />
                {showT0 && (
                  <circle
                    cx={hoveredPoint.x}
                    cy={hoveredPoint.t0Y}
                    r={2.8}
                    fill={t0Stroke}
                    stroke={canvasBg}
                    strokeWidth={1.2}
                  />
                )}
                <rect
                  x={hoverTooltip.pillX}
                  y={hoverTooltip.pillY}
                  width={hoverTooltip.pillW}
                  height={hoverTooltip.pillH}
                  rx={4}
                  fill={pillElevatedBg}
                  stroke={isPaper ? 'rgba(24, 26, 30, 0.28)' : 'rgba(232, 234, 238, 0.28)'}
                  strokeWidth={0.9}
                />
                <text
                  x={hoverTooltip.pillX + hoverTooltip.pillW / 2}
                  y={hoverTooltip.pillY + 11.5}
                  textAnchor="middle"
                  fill={inkColor}
                  className="font-mono-num"
                  fontSize={8.5}
                  fontWeight={600}
                >
                  {hoverTooltip.priceStr} · {hoverTooltip.expStr}
                  {hoverTooltip.t0Str}
                </text>
              </g>
            )}
          </svg>
        )}
      </div>
    );
  },
);

ComboPayoffChart.displayName = 'ComboPayoffChart';
