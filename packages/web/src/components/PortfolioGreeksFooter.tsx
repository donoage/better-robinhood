import React, { useMemo } from 'react';
import {
  formatCentsDisplay,
  formatIntegerWithCommas,
  type EquityPosition,
  type OptionPosition,
} from '@better-robinhood/shared';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import { formatCompactDollars, formatPct } from '../utils/format';
import {
  PRIVACY_MASK_AMOUNT,
  PRIVACY_MASK_COMPACT,
  usePrivacyMode,
} from '../state/privacyMode';
import { HoldConfirmButton } from './HoldConfirmButton';

export interface PortfolioGreeksFooterProps {
  optionPositions: OptionPosition[];
  equityPositions?: EquityPosition[];
  activeAccountNumber?: string | null;
  safetyMode: ExecutionSafetyMode;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  isSwitchingAccount?: boolean;
  isFlatteningAll?: boolean;
  onFlattenAll: () => Promise<void>;
}

function formatSignedDelta(delta: number): string {
  const rounded = Math.round(delta);
  if (rounded > 0) return `+${rounded} Δ`;
  if (rounded < 0) return `${rounded} Δ`;
  return '0 Δ';
}

function formatSignedNumber(val: number, decimals = 1): string {
  const rounded = Number(val.toFixed(decimals));
  if (rounded > 0) return `+${rounded.toFixed(decimals)}`;
  if (rounded < 0) return rounded.toFixed(decimals);
  return (0).toFixed(decimals);
}

function formatThetaDay(thetaDay: number): string {
  const abs = Math.abs(thetaDay);
  if (abs < 0.05) return '$0/d';
  const sign = thetaDay > 0 ? '+' : '-';
  if (abs >= 1000) return `${sign}$${(abs / 1000).toFixed(1)}k/d`;
  if (abs >= 10) return `${sign}$${Math.round(abs)}/d`;
  return `${sign}$${abs.toFixed(1)}/d`;
}

function formatFooterPnl(cents: number): string {
  const abs = Math.abs(cents) / 100;
  const sign = cents < 0 ? '-' : cents > 0 ? '+' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  if (abs >= 1_000) return `${sign}$${formatIntegerWithCommas(Math.round(abs))}`;
  return formatCompactDollars(cents, true);
}

/**
 * Slim-rail & wide-ready Portfolio Greeks & Exposure Telemetry Footer docked beneath Options Holdings.
 * Designed for razor-sharp zero-clipping fit inside a 276px–300px Left Rail as well as wider viewports.
 * Collapses to a slim h-9 flat-book bar when no option positions are open.
 */
export const PortfolioGreeksFooter: React.FC<PortfolioGreeksFooterProps> = React.memo(
  ({
    optionPositions,
    equityPositions = [],
    activeAccountNumber = null,
    safetyMode,
    isLiveMode,
    isFrozenQuotes,
    isSwitchingAccount = false,
    isFlatteningAll = false,
    onFlattenAll,
  }) => {
    const privacyMode = usePrivacyMode();
    const activeOptionPositions = useMemo(
      () =>
        activeAccountNumber
          ? optionPositions.filter((p) => p.accountNumber === activeAccountNumber)
          : optionPositions,
      [optionPositions, activeAccountNumber],
    );
    const activeEquityPositions = useMemo(
      () =>
        activeAccountNumber
          ? equityPositions.filter((p) => p.accountNumber === activeAccountNumber)
          : equityPositions,
      [equityPositions, activeAccountNumber],
    );
    const tradableEquityCount = useMemo(
      () => activeEquityPositions.filter((p) => p.tradable && p.quantity > 0).length,
      [activeEquityPositions],
    );
    const metrics = useMemo(() => {
      let totalUnrealizedPnlCents = 0;
      let totalCostBasisCents = 0;
      let optionsDelta = 0;
      let sharesDelta = 0;
      let netThetaDay = 0;
      let netGamma = 0;
      let longExposureCents = 0;
      let shortExposureCents = 0;
      let winners = 0;
      let losers = 0;
      let tradableCount = 0;

      for (const pos of activeOptionPositions) {
        totalUnrealizedPnlCents += pos.unrealizedPnlCents;
        const costBasis = Math.round(
          (pos.averageCostPerShareSubCents * pos.quantity * pos.multiplier) / 100,
        );
        totalCostBasisCents += costBasis;

        const dir = pos.positionType === 'long' ? 1 : -1;
        const shares = pos.quantity * pos.multiplier;
        if (pos.delta != null && Number.isFinite(pos.delta)) {
          optionsDelta += dir * pos.delta * shares;
        }
        if (pos.theta != null && Number.isFinite(pos.theta)) {
          netThetaDay += dir * pos.theta * shares;
        }
        if (pos.gamma != null && Number.isFinite(pos.gamma)) {
          netGamma += dir * pos.gamma * shares;
        }

        const absMv = Math.abs(pos.marketValueCents);
        if (pos.positionType === 'long') longExposureCents += absMv;
        else shortExposureCents += absMv;

        if (pos.unrealizedPnlCents > 0) winners += 1;
        else if (pos.unrealizedPnlCents < 0) losers += 1;

        if (pos.tradable && pos.quantity > 0) {
          tradableCount += 1;
        }
      }

      for (const eq of activeEquityPositions) {
        if (Number.isFinite(eq.quantity) && eq.quantity !== 0) {
          sharesDelta += eq.quantity;
        }
      }

      const netDelta = optionsDelta + sharesDelta;
      const totalPnlPct =
        totalCostBasisCents > 0 ? (totalUnrealizedPnlCents / totalCostBasisCents) * 100 : 0;
      const netMarketValueCents = longExposureCents - shortExposureCents;

      return {
        totalUnrealizedPnlCents,
        totalCostBasisCents,
        netMarketValueCents,
        totalPnlPct,
        optionsDelta,
        sharesDelta,
        netDelta,
        netThetaDay,
        netGamma,
        winners,
        losers,
        tradableCount,
      };
    }, [activeOptionPositions, activeEquityPositions]);

    const totalTradableCount = metrics.tradableCount + tradableEquityCount;

    // Slim h-9 collapsed status bar when BOTH options and stocks books are flat
    if (activeOptionPositions.length === 0 && activeEquityPositions.length === 0) {
      return (
        <div className="h-9 shrink-0 border-t border-white/[0.075] bg-[#141517] px-3 flex items-center justify-between gap-2 text-compact font-mono-num text-[#646A75] select-none">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                isSwitchingAccount ? 'bg-[#D4A14B] animate-pulse' : 'bg-[#646A75]'
              }`}
            />
            <span className="uppercase tracking-wider font-semibold text-[#8F95A0] truncate">
              {isSwitchingAccount ? 'Switching account…' : 'No Open Positions'}
            </span>
          </div>
          {!isSwitchingAccount && (
            <div className="flex items-center gap-2 shrink-0 text-compact">
              <span>Δ 0</span>
              <span>Θ $0/d</span>
            </div>
          )}
        </div>
      );
    }

    if (activeOptionPositions.length === 0 && activeEquityPositions.length > 0) {
      const stockOnlyFlatDisabled =
        tradableEquityCount === 0 ||
        !isLiveMode ||
        safetyMode === 'SAFE' ||
        isFrozenQuotes ||
        isFlatteningAll;
      return (
        <div className="h-9 shrink-0 border-t border-white/[0.075] bg-[#141517] px-2.5 flex items-center justify-between gap-2 text-compact font-mono-num text-[#8F95A0] select-none">
          <span
            className="truncate font-semibold"
            title={
              privacyMode
                ? 'Privacy Mode active — share delta exposure hidden'
                : `Net Share-Equivalent Delta: ${formatSignedNumber(metrics.netDelta, 1)} Δ (Options 0.0 Δ + Shares ${formatSignedNumber(metrics.sharesDelta, 1)} Δ)`
            }
          >
            {activeEquityPositions.length} Stock Position{activeEquityPositions.length === 1 ? '' : 's'}
            {!privacyMode && metrics.sharesDelta !== 0 ? ` · ${formatSignedDelta(metrics.sharesDelta)}` : ''}
          </span>
          <HoldConfirmButton
            mode={safetyMode}
            tone="crimson"
            size="xs"
            holdDurationMs={300}
            requireHoldEvenWhenOneClick={true}
            disabled={stockOnlyFlatDisabled}
            disabledTitle={
              tradableEquityCount === 0
                ? 'Read-Only account — switch to Agentic account to close'
                : isFlatteningAll
                  ? 'Closing open stock positions…'
                  : !isLiveMode
                    ? 'Switch from READ-ONLY to LIVE to Close All'
                    : safetyMode === 'SAFE'
                      ? 'ARM execution in top bar to Close All (300ms hold)'
                      : 'Quotes FROZEN — refresh before closing'
            }
            holdHint={`Hold 300ms to review & close all ${tradableEquityCount} stock position${tradableEquityCount === 1 ? '' : 's'}`}
            label={
              <span className="font-display font-semibold tracking-tight text-compact">
                Close All ({tradableEquityCount})
              </span>
            }
            confirmLabel={`Close All (${tradableEquityCount})`}
            executingLabel="Closing…"
            onExecute={onFlattenAll}
            className="shrink-0"
            dataTestId="flatten-all-btn"
          />
        </div>
      );
    }

    const pnlPositive = metrics.totalUnrealizedPnlCents >= 0;
    const deltaBias: 'BULL' | 'BEAR' | 'NEUT' =
      metrics.netDelta > 5 ? 'BULL' : metrics.netDelta < -5 ? 'BEAR' : 'NEUT';
    const isThetaCarry = metrics.netThetaDay >= 0;

    const flattenDisabled =
      !isLiveMode ||
      safetyMode === 'SAFE' ||
      isFrozenQuotes ||
      isFlatteningAll ||
      totalTradableCount === 0;
    const flattenDisabledTitle = isFlatteningAll
      ? 'Closing open positions…'
      : !isLiveMode
        ? 'Switch from READ-ONLY to LIVE to close positions'
        : safetyMode === 'SAFE'
          ? 'ARM execution in top bar to Close All (300ms hold)'
          : isFrozenQuotes
            ? 'Quotes frozen — refresh before closing'
            : 'No tradable option or stock positions to close';

    return (
      <div className="shrink-0 border-t border-white/[0.075] bg-[#141517] px-2.5 py-1.5 select-none">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 flex-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            {/* Open P&L */}
            <div
              className="min-w-0"
              title={
                privacyMode
                  ? 'Privacy Mode active — open P&L and cost basis hidden'
                  : `Open P&L: ${formatCentsDisplay(
                      metrics.totalUnrealizedPnlCents,
                      true,
                    )} on ${formatCentsDisplay(metrics.totalCostBasisCents)} cost basis (${metrics.winners}W / ${metrics.losers}L)`
              }
            >
              <div className="text-2xs uppercase tracking-wider text-[#646A75] font-semibold whitespace-nowrap">
                Open P&amp;L
              </div>
              <div className="flex items-baseline gap-1 whitespace-nowrap">
                <span
                  className={`font-mono-num text-xs leading-tight font-bold tracking-tight ${
                    pnlPositive ? 'text-[#26A69A]' : 'text-[#D1594D]'
                  }`}
                >
                  {privacyMode
                    ? PRIVACY_MASK_AMOUNT
                    : formatFooterPnl(metrics.totalUnrealizedPnlCents)}
                </span>
                <span
                  className={`font-mono-num text-compact leading-tight font-semibold ${
                    pnlPositive ? 'text-[#2EB5A8]/85' : 'text-[#DE6E62]/90'
                  }`}
                >
                  {formatPct(metrics.totalPnlPct, true, 1)}
                </span>
              </div>
            </div>

            {/* Options Value */}
            <div
              className="min-w-0 border-l border-white/[0.075] pl-2.5"
              title={
                privacyMode
                  ? 'Privacy Mode active — options value hidden'
                  : `Net Options Market Value: ${formatCentsDisplay(metrics.netMarketValueCents)}`
              }
            >
              <div className="text-2xs uppercase tracking-wider text-[#646A75] font-semibold whitespace-nowrap">
                Options Value
              </div>
              <div className="font-mono-num text-xs leading-tight font-semibold text-[#E8EAEE] whitespace-nowrap">
                {privacyMode
                  ? PRIVACY_MASK_AMOUNT
                  : formatCentsDisplay(metrics.netMarketValueCents)}
              </div>
            </div>

            {/* Net Delta */}
            <div
              className="min-w-0 border-l border-white/[0.075] pl-2.5"
              title={
                privacyMode
                  ? 'Privacy Mode active — portfolio delta exposure hidden'
                  : `Net Share-Equivalent Delta: ${formatSignedNumber(metrics.netDelta, 1)} Δ (${deltaBias}) · Options ${formatSignedNumber(metrics.optionsDelta, 1)} Δ + Shares ${formatSignedNumber(metrics.sharesDelta, 1)} Δ · Net Gamma: ${metrics.netGamma >= 0 ? '+' : ''}${metrics.netGamma.toFixed(2)} Γ`
              }
            >
              <div className="text-2xs uppercase tracking-wider text-[#646A75] font-semibold whitespace-nowrap">
                Net Delta
              </div>
              <div
                className={`font-mono-num text-xs leading-tight font-bold whitespace-nowrap ${
                  deltaBias === 'BULL'
                    ? 'text-[#26A69A]'
                    : deltaBias === 'BEAR'
                      ? 'text-[#D1594D]'
                      : 'text-[#E8EAEE]'
                }`}
              >
                {privacyMode ? `${PRIVACY_MASK_COMPACT} Δ` : formatSignedDelta(metrics.netDelta)}
              </div>
            </div>

            {/* Theta / Day */}
            <div
              className="min-w-0 border-l border-white/[0.075] pl-2.5"
              title={
                privacyMode
                  ? 'Privacy Mode active — daily theta dollar exposure hidden'
                  : `Net Daily Time Decay: ${formatThetaDay(metrics.netThetaDay)} (${
                      isThetaCarry ? 'Positive carry from net short options' : 'Daily theta burn on long options'
                    })`
              }
            >
              <div className="text-2xs uppercase tracking-wider text-[#646A75] font-semibold whitespace-nowrap">
                Theta / Day
              </div>
              <div
                className={`font-mono-num text-xs leading-tight font-bold whitespace-nowrap ${
                  isThetaCarry ? 'text-[#26A69A]' : 'text-[#D1594D]'
                }`}
              >
                {privacyMode ? `${PRIVACY_MASK_COMPACT}/d` : formatThetaDay(metrics.netThetaDay)}
              </div>
            </div>
          </div>

          <HoldConfirmButton
            mode={safetyMode}
            tone="crimson"
            size="sm"
            holdDurationMs={300}
            requireHoldEvenWhenOneClick={true}
            disabled={flattenDisabled}
            disabledTitle={flattenDisabledTitle}
            holdHint={`Hold 300ms to review & close all ${metrics.tradableCount} option + ${tradableEquityCount} stock position${totalTradableCount === 1 ? '' : 's'}`}
            label={
              <span className="font-display font-semibold tracking-tight text-data">
                Close All
              </span>
            }
            confirmLabel="Close All"
            executingLabel="Closing…"
            onExecute={onFlattenAll}
            className="shrink-0"
            dataTestId="flatten-all-btn"
          />
        </div>
      </div>
    );
  },
);
PortfolioGreeksFooter.displayName = 'PortfolioGreeksFooter';
