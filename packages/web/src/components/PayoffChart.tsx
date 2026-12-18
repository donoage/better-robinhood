import React, { useId, useMemo, useState } from 'react';
import {
  computeEstimatedShortCollateralCents,
  computeOptionPayoffCurve,
  formatCentsDisplay,
  SUBCENTS_PER_DOLLAR,
  type OptionAction,
  type OptionType,
} from '@better-robinhood/shared';
import {
  computeOptionHeatmapGrid,
  estimateOptionPopPct,
  type HeatmapCell,
} from '../lib/chartsAndAnalytics';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';
import {
  PRIVACY_MASK_AMOUNT,
  PRIVACY_MASK_COMPACT,
  usePrivacyMode,
} from '../state/privacyMode';

interface PayoffChartProps {
  optionType: OptionType;
  action: OptionAction;
  strikeSubCents: number;
  limitPriceSubCents: number;
  underlyingPriceSubCents: number;
  quantity: number;
  multiplier: number;
  iv?: number | null;
  delta?: number | null;
  dte?: number | null;
  compactMetrics?: boolean;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function formatCompactCellPnl(v: number): string {
  const abs = Math.abs(v);
  const sign = v > 0.5 ? '+' : v < -0.5 ? '-' : '';
  if (abs >= 10_000) return `${sign}$${(abs / 1000).toFixed(0)}k`;
  if (abs >= 1_000) return `${sign}$${(abs / 1000).toFixed(1)}k`;
  return `${sign}$${Math.round(abs)}`;
}

/**
 * Interactive SVG Payoff & Breakeven Visualizer embedded inside the Quick Order Ticket.
 * Styled to the OpenMarket editorial Dark + Warm Paper system with zero neon bloom.
 */
export const PayoffChart: React.FC<PayoffChartProps> = React.memo(
  ({
    optionType,
    action,
    strikeSubCents,
    limitPriceSubCents,
    underlyingPriceSubCents,
    quantity,
    multiplier,
    iv,
    delta,
    dte,
    compactMetrics = false,
  }) => {
    const uid = useId();
    const isPaper = useIsPaperTheme();
    const privacyMode = usePrivacyMode();
    const [viewMode, setViewMode] = useState<'curve' | 'heat'>('curve');
    const [hoverIdx, setHoverIdx] = useState<number | null>(null);
    const [hoveredHeatCell, setHoveredHeatCell] = useState<HeatmapCell | null>(null);

    const safeQty = Number.isFinite(quantity) && quantity >= 1 ? Math.trunc(quantity) : 1;
    const safeMult = Number.isFinite(multiplier) && multiplier >= 1 ? multiplier : 100;
    const strikeDollars =
      Number.isFinite(strikeSubCents) && strikeSubCents > 0
        ? strikeSubCents / SUBCENTS_PER_DOLLAR
        : 1;
    const premiumDollars =
      Number.isFinite(limitPriceSubCents) && limitPriceSubCents > 0
        ? Math.max(0.01, limitPriceSubCents / SUBCENTS_PER_DOLLAR)
        : 0.01;
    const underlyingDollars =
      Number.isFinite(underlyingPriceSubCents) && underlyingPriceSubCents > 0
        ? underlyingPriceSubCents / SUBCENTS_PER_DOLLAR
        : strikeDollars;

    const payoff = useMemo(
      () =>
        computeOptionPayoffCurve({
          optionType,
          action,
          strikeDollars,
          premiumDollars,
          underlyingDollars,
          quantity: safeQty,
          multiplier: safeMult,
          steps: 53,
        }),
      [optionType, action, strikeDollars, premiumDollars, underlyingDollars, safeQty, safeMult],
    );

    const collateralCents = useMemo(() => {
      if (action !== 'STO') return null;
      return computeEstimatedShortCollateralCents({
        optionType,
        strikeSubCents,
        limitPriceSubCents,
        quantity: safeQty,
        multiplier: safeMult,
      });
    }, [action, optionType, strikeSubCents, limitPriceSubCents, safeQty, safeMult]);

    // Tastytrade POP % (only for opening BTO/STO trades)
    const popPct = useMemo(
      () =>
        estimateOptionPopPct({
          optionType,
          action,
          spotDollars: underlyingDollars,
          breakevenDollars: payoff.breakeven,
          delta,
          iv,
          dte,
        }),
      [optionType, action, underlyingDollars, payoff.breakeven, delta, iv, dte],
    );

    // Lazy OptionStrat 5x5 Black-Scholes P&L Heatmap — computed ONLY when Heat tab is active!
    const heatmap = useMemo(() => {
      if (viewMode !== 'heat') return null;
      return computeOptionHeatmapGrid({
        optionType,
        action,
        strikeDollars,
        premiumDollars,
        spotDollars: underlyingDollars,
        iv,
        dte,
        quantity: safeQty,
        multiplier: safeMult,
      });
    }, [
      viewMode,
      optionType,
      action,
      strikeDollars,
      premiumDollars,
      underlyingDollars,
      iv,
      dte,
      safeQty,
      safeMult,
    ]);

    // SVG layout coordinates
    const W = 380;
    const H = 104;
    const padL = 8;
    const padR = 8;
    const padT = 16;
    const padB = 18;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const strikeText = `K ${strikeDollars.toFixed(strikeDollars % 1 === 0 ? 0 : 1)}`;
    const beText = `BE $${payoff.breakeven.toFixed(2)}`;
    const spotText = `Spot $${underlyingDollars.toFixed(2)}`;

    const geom = useMemo(() => {
      const { points, minPrice, maxPrice, breakeven } = payoff;
      const pnls = points.map((p) => p.pnlDollars);
      const rawMax = Math.max(...pnls, 10);
      const rawMin = Math.min(...pnls, -10);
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
        y: yForPnl(pt.pnlDollars),
        price: pt.underlyingPrice,
        pnl: pt.pnlDollars,
      }));

      const linePath = coords
        .map((c, idx) => `${idx === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
        .join(' ');

      const first = coords[0]!;
      const last = coords[coords.length - 1]!;
      const areaPath = `${linePath} L${last.x.toFixed(1)},${zeroY.toFixed(1)} L${first.x.toFixed(1)},${zeroY.toFixed(1)} Z`;

      const spotX = clamp(xForPrice(underlyingDollars), padL, W - padR);
      const strikeX = clamp(xForPrice(strikeDollars), padL, W - padR);
      const beX = xForPrice(breakeven);
      const beInBounds = breakeven >= minPrice && breakeven <= maxPrice;

      const spotIntrinsic =
        optionType === 'call'
          ? Math.max(0, underlyingDollars - strikeDollars)
          : Math.max(0, strikeDollars - underlyingDollars);
      const isShort = action === 'STO' || action === 'BTC';
      const spotPnl =
        (isShort ? premiumDollars - spotIntrinsic : spotIntrinsic - premiumDollars) *
        safeQty *
        safeMult;
      const spotY = yForPnl(spotPnl);

      // Overlap-free SVG pill geometry for Strike (bottom), BE (bottom or top fallback), and Spot (top)
      const strikePillW = Math.max(36, strikeText.length * 5.2 + 10);
      const bePillW = Math.max(58, beText.length * 5.2 + 12);
      const spotPillW = Math.max(64, spotText.length * 5.0 + 10);

      const strikePillX = clamp(strikeX, padL + strikePillW / 2, W - padR - strikePillW / 2);
      const spotPillX = clamp(spotX, padL + spotPillW / 2, W - padR - spotPillW / 2);

      let bePillX = clamp(beX, padL + bePillW / 2, W - padR - bePillW / 2);
      let bePillY = H - 14;
      const minBottomGap = Math.max(24, (strikePillW + bePillW) / 2 + 6);

      if (
        beInBounds &&
        (Math.abs(beX - strikeX) < 24 || Math.abs(bePillX - strikePillX) < minBottomGap)
      ) {
        const pushRight = beX >= strikeX;
        const nudged = pushRight ? strikePillX + minBottomGap : strikePillX - minBottomGap;
        const clampedNudged = clamp(nudged, padL + bePillW / 2, W - padR - bePillW / 2);
        if (Math.abs(clampedNudged - strikePillX) >= minBottomGap - 2) {
          bePillX = clampedNudged;
        } else {
          // Lift BE pill cleanly into top band avoiding Spot label
          bePillY = 1;
          const minTopGap = (spotPillW + bePillW) / 2 + 6;
          if (Math.abs(bePillX - spotPillX) < minTopGap) {
            const topRight = spotPillX + minTopGap;
            const topLeft = spotPillX - minTopGap;
            bePillX =
              topRight + bePillW / 2 <= W - padR
                ? topRight
                : clamp(topLeft, padL + bePillW / 2, W - padR - bePillW / 2);
          }
        }
      }

      return {
        coords,
        linePath,
        areaPath,
        zeroY,
        spotX,
        spotY,
        spotPnl,
        strikeX,
        beX,
        beInBounds,
        strikePillW,
        strikePillX,
        bePillW,
        bePillX,
        bePillY,
        spotPillX,
      };
    }, [
      payoff,
      plotW,
      plotH,
      underlyingDollars,
      strikeDollars,
      optionType,
      action,
      premiumDollars,
      safeQty,
      safeMult,
      strikeText,
      beText,
      spotText,
    ]);

    const hoveredPoint = hoverIdx !== null ? geom.coords[hoverIdx] ?? null : null;

    const updateHoverFromClientX = (clientX: number, svgEl: SVGSVGElement) => {
      const rect = svgEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const relX = ((clientX - rect.left) / rect.width) * W;
      const ratio = clamp((relX - padL) / plotW, 0, 1);
      const idx = Math.round(ratio * (geom.coords.length - 1));
      setHoverIdx(idx);
    };

    const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
      updateHoverFromClientX(e.clientX, e.currentTarget);
    };

    const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
      updateHoverFromClientX(e.clientX, e.currentTarget);
    };

    const formatDollar = (v: number | null, unlimitedLabel = '∞') => {
      if (v === null || !Number.isFinite(v)) return unlimitedLabel;
      if (privacyMode) return PRIVACY_MASK_AMOUNT;
      const sign = v > 0 ? '+' : v < 0 ? '-' : '';
      return `${sign}$${Math.abs(v).toLocaleString('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      })}`;
    };

    const isShortProfile = action === 'STO' || action === 'BTC';
    const isSto = action === 'STO';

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

    // Floating SVG tooltip pill geometry for active hover scrub
    const hoverTooltip = useMemo(() => {
      if (!hoveredPoint) return null;
      const priceStr = `$${hoveredPoint.price.toFixed(2)}`;
      const pnlStr = formatDollar(hoveredPoint.pnl);
      const fullText = `${priceStr} · ${pnlStr}`;
      const pillW = Math.max(88, fullText.length * 5.3 + 14);
      const pillH = 16;
      const pillX = clamp(hoveredPoint.x - pillW / 2, padL, W - padR - pillW);
      let pillY = hoveredPoint.y - pillH - 8;
      if (pillY < padT) {
        pillY = Math.min(H - padB - pillH - 1, hoveredPoint.y + 8);
      }
      pillY = clamp(pillY, 2, H - pillH - 2);
      return { priceStr, pnlStr, pillW, pillH, pillX, pillY };
    }, [hoveredPoint, privacyMode]);

    return (
      <div
        className={`rounded-[6px] border px-3 py-2 select-none ${
          isPaper
            ? 'bg-[#F6F3EB] border-[#181A1E]/[0.10]'
            : 'bg-[#141517] border-white/[0.075]'
        }`}
      >
        {/* Compact Telemetry Metrics Header + POP % + Curve|Heat Toggle */}
        <div className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 text-compact mb-1.5">
          {compactMetrics ? (
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0 font-mono-num text-compact">
              <span
                title="Maximum possible profit at expiration"
                className={`${isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'} whitespace-nowrap`}
              >
                Profit{' '}
                <strong className={isPaper ? 'text-[#1E8A7E]' : 'text-[#26A69A]'}>
                  {formatDollar(payoff.maxProfitDollars, '∞')}
                </strong>
              </span>
              <span className={isPaper ? 'text-[#181A1E]/20' : 'text-white/15'}>·</span>
              <span
                title={isSto && collateralCents !== null ? 'Estimated short option collateral' : 'Maximum possible loss at expiration'}
                className={`${isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'} whitespace-nowrap`}
              >
                {isSto && collateralCents !== null ? (
                  <>
                    Collateral{' '}
                    <strong className={isPaper ? 'text-[#C44E43]' : 'text-[#DE6E62]'}>
                      {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(collateralCents)}
                    </strong>
                  </>
                ) : (
                  <>
                    Loss{' '}
                    <strong className={isPaper ? 'text-[#C44E43]' : 'text-[#DE6E62]'}>
                      {formatDollar(payoff.maxLossDollars, '∞')}
                    </strong>
                  </>
                )}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0 shrink">
              <span
                className={`uppercase tracking-wider font-semibold text-compact whitespace-nowrap ${
                  isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'
                }`}
              >
                {isShortProfile ? 'Short Payoff' : 'Payoff'}
              </span>
              {popPct !== null && (
                <span
                  data-testid="payoff-pop-pill"
                  title="Estimated Probability of Profit at expiration (Tastytrade POP %)"
                  className={`px-1.5 py-px rounded-[4px] font-mono-num text-compact font-semibold whitespace-nowrap shrink-0 ${
                    popPct >= 50
                      ? isPaper
                        ? 'bg-[#1E8A7E]/[0.12] text-[#1E8A7E]'
                        : 'bg-[#26A69A]/[0.14] text-[#26A69A]'
                      : popPct >= 35
                        ? isPaper
                          ? 'bg-[#181A1E]/[0.07] text-[#3B404A]'
                          : 'bg-white/[0.07] text-[#C5CBD6]'
                        : isPaper
                          ? 'bg-[#C44E43]/[0.12] text-[#C44E43]'
                          : 'bg-[#D1594D]/[0.14] text-[#DE6E62]'
                  }`}
                >
                  POP {popPct}%
                </span>
              )}
              <span
                title="Underlying breakeven price at expiration"
                className={`font-mono-num text-compact whitespace-nowrap truncate ${
                  isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'
                }`}
              >
                Breakeven{' '}
                <strong className={isPaper ? 'text-[#181A1E]' : 'text-[#E8EAEE]'}>
                  ${payoff.breakeven.toFixed(2)}
                </strong>
              </span>
            </div>
          )}
          <div className="flex items-center gap-2 shrink-0 font-mono-num whitespace-nowrap">
            {!compactMetrics && (
              <>
                <span
                  className={`hidden min-[1440px]:inline whitespace-nowrap ${
                    isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'
                  }`}
                >
                  Max Profit{' '}
                  <strong className={isPaper ? 'text-[#1E8A7E]' : 'text-[#26A69A]'}>
                    {formatDollar(payoff.maxProfitDollars, '∞')}
                  </strong>
                </span>
                <span
                  className={`hidden min-[1520px]:inline whitespace-nowrap ${
                    isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'
                  }`}
                >
                  {isSto && collateralCents !== null ? (
                    <>
                      Collateral{' '}
                      <strong className={isPaper ? 'text-[#C44E43]' : 'text-[#DE6E62]'}>
                        {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(collateralCents)}
                      </strong>
                    </>
                  ) : (
                    <>
                      Max Loss{' '}
                      <strong className={isPaper ? 'text-[#C44E43]' : 'text-[#DE6E62]'}>
                        {formatDollar(payoff.maxLossDollars, '∞')}
                      </strong>
                    </>
                  )}
                </span>
              </>
            )}

            {/* Editorial Curve | Heat Segmented Toggle */}
            <div
              role="group"
              aria-label="Payoff visualizer mode"
              className={`inline-flex items-center border rounded-[4px] p-0.5 text-compact font-mono-num font-semibold ${
                isPaper
                  ? 'bg-[#EFECE4] border-[#181A1E]/[0.10]'
                  : 'bg-[#181A1E] border-white/[0.075]'
              }`}
            >
              <button
                type="button"
                aria-pressed={viewMode === 'curve'}
                title="Expiration P&L curve by underlying price"
                onClick={() => {
                  setViewMode('curve');
                  setHoveredHeatCell(null);
                }}
                className={`min-w-[24px] min-h-[24px] px-2 rounded-[3px] inline-flex items-center justify-center transition-colors ${
                  viewMode === 'curve'
                    ? isPaper
                      ? 'bg-[#181A1E] text-[#F6F3EB]'
                      : 'bg-[#E8EAEE] text-[#141517]'
                    : isPaper
                      ? 'text-[#5C626E] hover:text-[#181A1E]'
                      : 'text-[#7E8591] hover:text-[#E8EAEE]'
                }`}
              >
                Curve
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'heat'}
                title="5×5 P&L heatmap across underlying price & time to expiration"
                onClick={() => setViewMode('heat')}
                className={`min-w-[24px] min-h-[24px] px-2 rounded-[3px] inline-flex items-center justify-center transition-colors ${
                  viewMode === 'heat'
                    ? isPaper
                      ? 'bg-[#181A1E] text-[#F6F3EB]'
                      : 'bg-[#E8EAEE] text-[#141517]'
                    : isPaper
                      ? 'text-[#5C626E] hover:text-[#181A1E]'
                      : 'text-[#7E8591] hover:text-[#E8EAEE]'
                }`}
              >
                Heat
              </button>
            </div>
          </div>
        </div>

        {viewMode === 'heat' && heatmap ? (
          /* OptionStrat-Style 5x5 Price x Time Black-Scholes P&L Heatmap (Exact h-[90px], CLS = 0) */
          <div
            data-testid="payoff-heatmap"
            className="h-[90px] flex flex-col justify-between gap-1 font-mono-num"
            onMouseLeave={() => setHoveredHeatCell(null)}
          >
            {/* Header row: Hover Summary or Col Time Labels */}
            <div className="grid grid-cols-[42px_repeat(5,1fr)] items-center gap-1 text-2xs leading-none">
              {hoveredHeatCell ? (
                <div
                  className={`col-span-6 flex items-center justify-between px-1.5 py-0.5 rounded-[4px] border text-2xs ${
                    isPaper
                      ? 'bg-[#EFECE4] border-[#181A1E]/[0.12]'
                      : 'bg-[#181A1E] border-white/[0.10]'
                  }`}
                >
                  <span className={`${isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'} truncate`}>
                    Spot{' '}
                    <strong className={isPaper ? 'text-[#181A1E]' : 'text-[#E8EAEE]'}>
                      ${hoveredHeatCell.underlyingPrice.toFixed(2)}
                    </strong>{' '}
                    (
                    {hoveredHeatCell.pricePctOffset === 0
                      ? '0%'
                      : `${hoveredHeatCell.pricePctOffset > 0 ? '+' : ''}${Math.round(hoveredHeatCell.pricePctOffset * 100)}%`}
                    ) ·{' '}
                    <span className={isPaper ? 'text-[#181A1E]' : 'text-[#E8EAEE]'}>
                      {hoveredHeatCell.timeLabel}
                    </span>{' '}
                    · Opt ${hoveredHeatCell.theoOptionPrice.toFixed(2)}
                  </span>
                  <span
                    className={`font-bold shrink-0 ml-1 ${
                      hoveredHeatCell.pnlDollars >= 0
                        ? isPaper
                          ? 'text-[#1E8A7E]'
                          : 'text-[#26A69A]'
                        : isPaper
                          ? 'text-[#C44E43]'
                          : 'text-[#D1594D]'
                    }`}
                  >
                    {formatDollar(hoveredHeatCell.pnlDollars)}
                  </span>
                </div>
              ) : (
                <>
                  <span
                    className={`text-right pr-1 truncate ${
                      isPaper ? 'text-[#7C828D]' : 'text-[#646A75]'
                    }`}
                    title={`Black-Scholes IV ${(heatmap.usedIv * 100).toFixed(0)}%`}
                  >
                    IV{(heatmap.usedIv * 100).toFixed(0)}
                  </span>
                  {heatmap.colLabels.map((lbl) => (
                    <span
                      key={lbl}
                      className={`text-center font-semibold ${
                        isPaper ? 'text-[#5C626E]' : 'text-[#8F95A0]'
                      }`}
                    >
                      {lbl}
                    </span>
                  ))}
                </>
              )}
            </div>

            {/* 5 Underlying Price Rows (+4% down to -4%) */}
            <div className="flex-1 grid grid-rows-5 gap-1 min-h-0">
              {heatmap.rows.map((row) => (
                <div
                  key={row.pctLabel}
                  className="grid grid-cols-[42px_repeat(5,1fr)] items-stretch gap-1 min-h-0"
                >
                  <span
                    title={`Underlying $${row.underlyingPrice.toFixed(2)} (${row.pctLabel})`}
                    className={`flex items-center justify-end pr-1 text-2xs leading-none ${
                      row.isSpotRow
                        ? isPaper
                          ? 'text-[#181A1E] font-bold'
                          : 'text-[#E8EAEE] font-bold'
                        : isPaper
                          ? 'text-[#7C828D]'
                          : 'text-[#646A75]'
                    }`}
                  >
                    {row.pctLabel}
                  </span>
                  {row.cells.map((cell) => {
                    const intensity = clamp(Math.abs(cell.pnlDollars) / heatmap.maxAbsPnl, 0.14, 1);
                    const isProfit = cell.pnlDollars >= 0;
                    const alpha = (0.12 + intensity * 0.36).toFixed(2);
                    const bg = isPaper
                      ? isProfit
                        ? `rgba(30, 138, 126, ${alpha})`
                        : `rgba(196, 78, 67, ${alpha})`
                      : isProfit
                        ? `rgba(38, 166, 154, ${alpha})`
                        : `rgba(209, 89, 77, ${alpha})`;
                    const isHovered =
                      hoveredHeatCell?.pricePctOffset === cell.pricePctOffset &&
                      hoveredHeatCell?.timeLabel === cell.timeLabel;

                    return (
                      <div
                        key={`${row.pctLabel}-${cell.timeLabel}`}
                        onMouseEnter={() => setHoveredHeatCell(cell)}
                        style={{ backgroundColor: bg }}
                        className={`rounded-[4px] flex items-center justify-center text-2xs font-semibold leading-none cursor-crosshair transition-shadow ${
                          isPaper
                            ? isProfit
                              ? 'text-[#12453F]'
                              : 'text-[#63221C]'
                            : isProfit
                              ? 'text-[#E4F5F3]'
                              : 'text-[#FCEBE9]'
                        } ${
                          isHovered
                            ? isPaper
                              ? 'ring-1 ring-[#181A1E] z-10'
                              : 'ring-1 ring-[#E8EAEE] z-10'
                            : row.isSpotRow
                              ? isPaper
                                ? 'ring-1 ring-inset ring-[#181A1E]/25'
                                : 'ring-1 ring-inset ring-white/20'
                              : ''
                        }`}
                      >
                        {privacyMode
                          ? PRIVACY_MASK_COMPACT
                          : formatCompactCellPnl(cell.pnlDollars)}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        ) : (
          /* Interactive SVG Payoff Canvas */
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="w-full h-[90px] block cursor-crosshair touch-none overflow-visible"
            onPointerMove={handlePointerMove}
            onPointerDown={handlePointerDown}
            onPointerLeave={() => setHoverIdx(null)}
            onPointerCancel={() => setHoverIdx(null)}
            role="img"
            aria-label={`Payoff profile for ${action} ${optionType} at strike ${strikeDollars}`}
          >
            <defs>
              {/* Split clip paths above/below zero P&L horizon */}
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

              {/* Soft OpenMarket Teal-Jade & Terracotta-Coral Area Gradients */}
              <linearGradient id={`${uid}-grad-profit`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={bullFillBase} stopOpacity={0.26} />
                <stop offset="55%" stopColor={bullFillBase} stopOpacity={0.11} />
                <stop offset="100%" stopColor={bullFillBase} stopOpacity={0.01} />
              </linearGradient>
              <linearGradient id={`${uid}-grad-loss`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={bearFillBase} stopOpacity={0.01} />
                <stop offset="45%" stopColor={bearFillBase} stopOpacity={0.11} />
                <stop offset="100%" stopColor={bearFillBase} stopOpacity={0.26} />
              </linearGradient>
            </defs>

            {/* Zero P&L Horizon Line */}
            <line
              x1={padL}
              y1={geom.zeroY}
              x2={W - padR}
              y2={geom.zeroY}
              stroke={isPaper ? 'rgba(24, 26, 30, 0.18)' : 'rgba(255, 255, 255, 0.14)'}
              strokeWidth={1}
              strokeDasharray="3 3"
            />

            {/* Profit Fill & Crisp Teal-Jade Stroke (clipped above zero) */}
            <g clipPath={`url(#${uid}-clip-profit)`}>
              <path d={geom.areaPath} fill={`url(#${uid}-grad-profit)`} />
              <path
                d={geom.linePath}
                fill="none"
                stroke={bullStroke}
                strokeWidth={1.9}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>

            {/* Loss Fill & Crisp Terracotta-Coral Stroke (clipped below zero) */}
            <g clipPath={`url(#${uid}-clip-loss)`}>
              <path d={geom.areaPath} fill={`url(#${uid}-grad-loss)`} />
              <path
                d={geom.linePath}
                fill="none"
                stroke={bearStroke}
                strokeWidth={1.9}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>

            {/* Strike Vertical Line + Floating Strike Pill */}
            <line
              x1={geom.strikeX}
              y1={padT}
              x2={geom.strikeX}
              y2={H - padB}
              stroke={isPaper ? 'rgba(24, 26, 30, 0.14)' : 'rgba(255, 255, 255, 0.12)'}
              strokeWidth={1}
            />
            <g>
              <rect
                x={geom.strikePillX - geom.strikePillW / 2}
                y={H - 14}
                width={geom.strikePillW}
                height={13}
                rx={3}
                fill={pillBg}
                stroke={isPaper ? 'rgba(24, 26, 30, 0.14)' : 'rgba(255, 255, 255, 0.10)'}
                strokeWidth={0.8}
              />
              <text
                x={geom.strikePillX}
                y={H - 4.8}
                textAnchor="middle"
                fill={mutedInk}
                className="font-mono-num"
                fontSize={8}
                fontWeight={600}
              >
                {strikeText}
              </text>
            </g>

            {/* Breakeven Dashed Line + Overlap-Safe Floating BE Pill */}
            {geom.beInBounds && (
              <g>
                <line
                  x1={geom.beX}
                  y1={padT - 1}
                  x2={geom.beX}
                  y2={H - padB}
                  stroke={isPaper ? 'rgba(24, 26, 30, 0.50)' : 'rgba(232, 234, 238, 0.50)'}
                  strokeWidth={1.1}
                  strokeDasharray="3 3"
                  className="svg-dash-flow"
                  opacity={0.85}
                />
                <circle
                  cx={geom.beX}
                  cy={geom.zeroY}
                  r={3}
                  fill={canvasBg}
                  stroke={inkColor}
                  strokeWidth={1.4}
                />
                <rect
                  x={geom.bePillX - geom.bePillW / 2}
                  y={geom.bePillY}
                  width={geom.bePillW}
                  height={13}
                  rx={3}
                  fill={pillElevatedBg}
                  stroke={isPaper ? 'rgba(24, 26, 30, 0.24)' : 'rgba(232, 234, 238, 0.24)'}
                  strokeWidth={0.85}
                />
                <text
                  x={geom.bePillX}
                  y={geom.bePillY + 9.2}
                  textAnchor="middle"
                  fill={inkColor}
                  className="font-mono-num"
                  fontSize={8}
                  fontWeight={600}
                >
                  {beText}
                </text>
              </g>
            )}

            {/* Live Underlying Spot Marker with Subtle Editorial Pulse Ring */}
            <g
              style={{
                transform: `translate3d(${geom.spotX.toFixed(1)}px, ${geom.spotY.toFixed(1)}px, 0)`,
                transition: 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <circle r={6.4} fill={inkColor} opacity={0.14} className="animate-radar-ping" />
              <circle r={4.2} fill={inkColor} opacity={0.16} />
              <circle r={2.6} fill={inkColor} stroke={canvasBg} strokeWidth={1.1} />
            </g>

            {/* Top Spot Readout */}
            <text
              x={geom.spotPillX}
              y={10.5}
              textAnchor="middle"
              fill={inkColor}
              className="font-mono-num"
              fontSize={8.5}
              fontWeight={600}
            >
              {spotText}
            </text>

            {/* Interactive Hover Scrub Crosshair + Floating Editorial SVG Tooltip Pill */}
            {hoveredPoint && hoverTooltip && (
              <g className="pointer-events-none">
                <line
                  x1={hoveredPoint.x}
                  y1={padT}
                  x2={hoveredPoint.x}
                  y2={H - padB}
                  stroke={isPaper ? 'rgba(24, 26, 30, 0.30)' : 'rgba(232, 234, 238, 0.30)'}
                  strokeWidth={1}
                  strokeDasharray="2.5 2.5"
                />
                <line
                  x1={padL}
                  y1={hoveredPoint.y}
                  x2={W - padR}
                  y2={hoveredPoint.y}
                  stroke={isPaper ? 'rgba(24, 26, 30, 0.20)' : 'rgba(232, 234, 238, 0.20)'}
                  strokeWidth={0.9}
                  strokeDasharray="2.5 2.5"
                />
                <circle
                  cx={hoveredPoint.x}
                  cy={hoveredPoint.y}
                  r={6.2}
                  fill={
                    hoveredPoint.pnl >= 0
                      ? isPaper
                        ? 'rgba(30, 138, 126, 0.18)'
                        : 'rgba(38, 166, 154, 0.20)'
                      : isPaper
                        ? 'rgba(196, 78, 67, 0.18)'
                        : 'rgba(209, 89, 77, 0.20)'
                  }
                />
                <circle
                  cx={hoveredPoint.x}
                  cy={hoveredPoint.y}
                  r={3.4}
                  fill={hoveredPoint.pnl >= 0 ? bullStroke : bearStroke}
                  stroke={canvasBg}
                  strokeWidth={1.4}
                />
                <rect
                  x={hoverTooltip.pillX}
                  y={hoverTooltip.pillY}
                  width={hoverTooltip.pillW}
                  height={hoverTooltip.pillH}
                  rx={4}
                  fill={pillBg}
                  stroke={
                    hoveredPoint.pnl >= 0
                      ? isPaper
                        ? 'rgba(30, 138, 126, 0.55)'
                        : 'rgba(38, 166, 154, 0.55)'
                      : isPaper
                        ? 'rgba(196, 78, 67, 0.55)'
                        : 'rgba(209, 89, 77, 0.55)'
                  }
                  strokeWidth={1}
                />
                <text
                  x={hoverTooltip.pillX + hoverTooltip.pillW / 2}
                  y={hoverTooltip.pillY + 11}
                  textAnchor="middle"
                  className="font-mono-num"
                  fontSize={8.5}
                  fontWeight={600}
                >
                  <tspan fill={inkColor}>{hoverTooltip.priceStr}</tspan>
                  <tspan fill={mutedInk}>{' · '}</tspan>
                  <tspan fill={hoveredPoint.pnl >= 0 ? bullStroke : bearStroke}>
                    {hoverTooltip.pnlStr}
                  </tspan>
                </text>
              </g>
            )}
          </svg>
        )}
      </div>
    );
  },
);
PayoffChart.displayName = 'PayoffChart';
