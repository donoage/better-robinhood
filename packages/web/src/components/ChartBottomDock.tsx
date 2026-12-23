import React, { useCallback, useMemo, useState } from 'react';
import {
  WORKING_ORDER_STATE_SET,
  formatCentsDisplay,
  formatSubCentsDisplay,
  type BrokerOrder,
  type CockpitSnapshot,
  type EquityBrokerOrder,
  type EquityPosition,
  type LocalOrderRecord,
  type OptionPosition,
  type PriceTrigger,
} from '@better-robinhood/shared';
import { ChevronDown, LineChart, X } from 'lucide-react';
import { cockpitApi } from '../api/client';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import {
  PRIVACY_MASK_AMOUNT,
  PRIVACY_MASK_COMPACT,
  PRIVACY_MASK_QTY,
  redactSensitiveMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import {
  formatClockTime,
  formatCompactDollars,
  formatDteBadge,
  formatExpNumeric,
  formatMax4EnUs,
  formatPct,
  formatStrikeCompact,
} from '../utils/format';
import { HoldConfirmButton } from './HoldConfirmButton';
import { FLATTEN_BLOCKING_STATES } from './HoldingsSubRows';
import { TickerLogo } from './TickerLogo';

export interface ChartDockFlattenGuard {
  disabled: boolean;
  disabledTitle?: string;
}

export function getChartDockFlattenGuard(params: {
  isLiveMode: boolean;
  tradable: boolean;
  isFrozenQuotes: boolean;
  isStaleOvernightRth: boolean;
  isFlattening: boolean;
  lockedState?: string | null;
}): ChartDockFlattenGuard {
  if (params.isFlattening) {
    return { disabled: true, disabledTitle: 'Flatten already in progress…' };
  }
  if (!params.tradable) {
    return { disabled: true, disabledTitle: 'Position held in read-only Primary account' };
  }
  if (!params.isLiveMode) {
    return { disabled: true, disabledTitle: 'Switch to LIVE mode to place exits' };
  }
  if (params.isFrozenQuotes) {
    return { disabled: true, disabledTitle: 'Quotes FROZEN — refresh before exiting' };
  }
  if (params.isStaleOvernightRth) {
    return {
      disabled: true,
      disabledTitle: 'Overnight GTH quote stale (awaiting live 24/5 mark)',
    };
  }
  if (params.lockedState) {
    return {
      disabled: true,
      disabledTitle: `Position locked (${params.lockedState.replace(/_/g, ' ')})`,
    };
  }
  return { disabled: false };
}

export interface ChartBottomDockProps {
  snapshot: CockpitSnapshot | null;
  safetyMode?: ExecutionSafetyMode;
  isLiveMode?: boolean;
  isFrozenQuotes?: boolean;
  isFlatteningAll?: boolean;
  flatteningOptionIds?: ReadonlySet<string>;
  flattenLockedOptionIds?: ReadonlySet<string>;
  onSelectSymbol: (symbol: string) => void;
  onSelectContract?: (optionId: string, symbol: string) => void;
  onCancelOptionOrder?: (brokerOrderId: string) => Promise<void> | void;
  onCancelEquityOrder?: (brokerOrderId: string) => Promise<void> | void;
  onCancelTrigger?: (triggerId: string) => Promise<void> | void;
  onFlattenOption?: (pos: OptionPosition) => Promise<void> | void;
  onCollapse?: () => void;
}

type BottomDockTab =
  | 'balances'
  | 'positions'
  | 'open_orders'
  | 'triggers'
  | 'activity'
  | 'portfolio';

function formatSignedDelta(delta: number): string {
  const rounded = Math.round(delta);
  if (rounded > 0) return `+${rounded} Δ`;
  if (rounded < 0) return `${rounded} Δ`;
  return '0 Δ';
}

function getAllocationMeta(
  marketValueCents: number,
  totalValueCents: number,
): { pct: number | null; label: string; colorClass: string } {
  if (!Number.isFinite(totalValueCents) || totalValueCents <= 0) {
    return { pct: null, label: '—', colorClass: 'text-[#646A75]' };
  }
  const pct = (Math.abs(marketValueCents) / totalValueCents) * 100;
  if (!Number.isFinite(pct)) {
    return { pct: null, label: '—', colorClass: 'text-[#646A75]' };
  }
  const colorClass =
    pct >= 40
      ? 'text-[#D1594D] font-semibold'
      : pct >= 25
        ? 'text-[#D4A14B] font-semibold'
        : 'text-[#8F95A0]';
  return {
    pct,
    label: formatPct(pct, false, 1),
    colorClass,
  };
}

function formatThetaPerDay(thetaDay: number): string {
  const abs = Math.abs(thetaDay);
  if (abs < 0.05) return '$0.00/d';
  const sign = thetaDay > 0 ? '+' : '-';
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(2)}k/d`;
  return `${sign}$${abs.toFixed(2)}/d`;
}

function getOrderStateBadgeClass(state: string): string {
  const upper = state.toUpperCase();
  if (upper === 'FILLED') {
    return 'bg-[#163834] text-[#A7E6DF] border-[#26A69A]/40';
  }
  if (upper === 'REJECTED' || upper === 'GUARD_REJECTED' || upper === 'NEEDS_MANUAL_INTERVENTION') {
    return 'bg-[#3B1E1C] text-[#F2BCB6] border-[#D1594D]/40';
  }
  if (upper === 'CANCELLED' || upper === 'NOT_FOUND_EXPIRED') {
    return 'bg-white/[0.06] text-[#8F95A0] border-white/[0.10]';
  }
  return 'bg-[#352814] text-[#E8C684] border-[#D4A14B]/40';
}

function formatOptionOrderLabel(order: BrokerOrder): string {
  const firstLeg = order.legs[0];
  if (!firstLeg) return order.chainSymbol;
  if (order.isMultiLeg || order.legs.length > 1) {
    return `${order.chainSymbol} ${order.legs.length}-Leg ${order.direction === 'credit' ? 'Credit' : 'Debit'}`;
  }
  const strike =
    firstLeg.strikeSubCents && firstLeg.strikeSubCents > 0
      ? formatStrikeCompact(firstLeg.strikeSubCents)
      : '';
  const cp = firstLeg.optionType === 'call' ? 'C' : firstLeg.optionType === 'put' ? 'P' : '';
  const exp = firstLeg.expirationDate ? ` ${formatExpNumeric(firstLeg.expirationDate)}` : '';
  return `${order.chainSymbol} ${strike}${cp}${exp}`.trim();
}

export const ChartBottomDock: React.FC<ChartBottomDockProps> = React.memo(
  ({
    snapshot,
    safetyMode = 'SAFE',
    isLiveMode,
    isFrozenQuotes = false,
    isFlatteningAll = false,
    flatteningOptionIds,
    flattenLockedOptionIds,
    onSelectSymbol,
    onSelectContract,
    onCancelOptionOrder,
    onCancelEquityOrder,
    onCancelTrigger,
    onFlattenOption,
    onCollapse,
  }) => {
    const privacyMode = usePrivacyMode();
    const [activeTab, setActiveTab] = useState<BottomDockTab>('positions');
    const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

    const runRowAction = useCallback(async (key: string, fn: () => Promise<void> | void) => {
      setBusyKeys((prev) => {
        if (prev.has(key)) return prev;
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      try {
        await fn();
      } finally {
        setBusyKeys((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    }, []);

    const activeAccountNumber = snapshot?.activeAccountNumber ?? null;

    // Scoped to active account when selected
    const optionPositions: OptionPosition[] = useMemo(() => {
      const list = snapshot?.optionPositions ?? [];
      return activeAccountNumber
        ? list.filter((p) => p.accountNumber === activeAccountNumber)
        : list;
    }, [snapshot?.optionPositions, activeAccountNumber]);

    const equityPositions: EquityPosition[] = useMemo(() => {
      const list = snapshot?.equityPositions ?? [];
      return activeAccountNumber
        ? list.filter((p) => p.accountNumber === activeAccountNumber)
        : list;
    }, [snapshot?.equityPositions, activeAccountNumber]);

    const workingOptionOrders: BrokerOrder[] = useMemo(() => {
      const list = snapshot?.brokerOrders ?? [];
      return list.filter(
        (o) =>
          (!activeAccountNumber || o.accountNumber === activeAccountNumber) &&
          WORKING_ORDER_STATE_SET.has(o.state.toLowerCase()),
      );
    }, [snapshot?.brokerOrders, activeAccountNumber]);

    const workingEquityOrders: EquityBrokerOrder[] = useMemo(() => {
      const list = snapshot?.equityOrders ?? [];
      return list.filter(
        (o) =>
          (!activeAccountNumber || o.accountNumber === activeAccountNumber) &&
          WORKING_ORDER_STATE_SET.has(o.state.toLowerCase()),
      );
    }, [snapshot?.equityOrders, activeAccountNumber]);

    const armedTriggers: PriceTrigger[] = useMemo(() => {
      const list = snapshot?.priceTriggers ?? [];
      return list.filter(
        (t) =>
          (!activeAccountNumber || t.accountNumber === activeAccountNumber) &&
          t.status === 'ARMED',
      );
    }, [snapshot?.priceTriggers, activeAccountNumber]);

    const recentActivity: LocalOrderRecord[] = useMemo(() => {
      const list = snapshot?.localOrders ?? [];
      const scoped = activeAccountNumber
        ? list.filter((o) => o.accountNumber === activeAccountNumber)
        : list;
      return [...scoped].sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, 60);
    }, [snapshot?.localOrders, activeAccountNumber]);

    const flattenLockedLocalByOptionId = useMemo(() => {
      const map = new Map<string, LocalOrderRecord>();
      for (const lo of snapshot?.localOrders ?? []) {
        if (activeAccountNumber && lo.accountNumber !== activeAccountNumber) continue;
        if (!FLATTEN_BLOCKING_STATES.has(lo.state)) continue;
        const prev = map.get(lo.optionId);
        if (!prev || lo.updatedAtMs > prev.updatedAtMs) {
          map.set(lo.optionId, lo);
        }
      }
      return map;
    }, [snapshot?.localOrders, activeAccountNumber]);

    const effectiveIsLiveMode = isLiveMode ?? snapshot?.policy.mode === 'LIVE';

    const portfolio = snapshot?.portfolio ?? null;

    // Portfolio Greeks & Balances calculations
    const portfolioMetrics = useMemo(() => {
      let optionsDelta = 0;
      let sharesDelta = 0;
      let netThetaDay = 0;
      let totalOptionUnrealizedCents = 0;
      let totalEquityUnrealizedCents = 0;

      for (const pos of optionPositions) {
        totalOptionUnrealizedCents += pos.unrealizedPnlCents;
        const dir = pos.positionType === 'long' ? 1 : -1;
        const shares = pos.quantity * pos.multiplier;
        if (pos.delta != null && Number.isFinite(pos.delta)) {
          optionsDelta += dir * pos.delta * shares;
        }
        if (pos.theta != null && Number.isFinite(pos.theta)) {
          netThetaDay += dir * pos.theta * shares;
        }
      }

      for (const eq of equityPositions) {
        totalEquityUnrealizedCents += eq.totalPnlCents;
        if (Number.isFinite(eq.quantity)) {
          sharesDelta += eq.quantity;
        }
      }

      const netDelta = optionsDelta + sharesDelta;
      const totalValueCents = portfolio?.totalValueCents ?? 0;
      const buyingPowerCents = portfolio?.buyingPowerCents ?? 0;
      const optionsBuyingPowerCents = portfolio?.optionsBuyingPowerCents ?? 0;
      const bpUsedCents = Math.max(0, totalValueCents - buyingPowerCents);
      const bpUsagePct =
        totalValueCents > 0
          ? Math.max(0, Math.min(100, (bpUsedCents / totalValueCents) * 100))
          : 0;

      return {
        optionsDelta,
        sharesDelta,
        netDelta,
        netThetaDay,
        totalOptionUnrealizedCents,
        totalEquityUnrealizedCents,
        bpUsedCents,
        bpUsagePct,
        buyingPowerCents,
        optionsBuyingPowerCents,
      };
    }, [optionPositions, equityPositions, portfolio]);

    const balanceRows = useMemo(() => {
      if (!portfolio) return [];
      const rows = [
        {
          id: 'usd-cash',
          asset: 'USD Cash',
          detail: 'Settled & liquid cash',
          totalCents: portfolio.cashCents,
          availableCents: portfolio.buyingPowerCents,
          sharePct:
            portfolio.totalValueCents > 0
              ? (portfolio.cashCents / portfolio.totalValueCents) * 100
              : 0,
        },
        {
          id: 'equities',
          asset: 'Equities',
          detail: `${equityPositions.length} stock position${equityPositions.length === 1 ? '' : 's'}`,
          totalCents: portfolio.equityValueCents,
          availableCents: portfolio.buyingPowerCents,
          sharePct:
            portfolio.totalValueCents > 0
              ? (portfolio.equityValueCents / portfolio.totalValueCents) * 100
              : 0,
        },
        {
          id: 'options',
          asset: 'Options',
          detail: `${optionPositions.length} option contract${optionPositions.length === 1 ? '' : 's'}`,
          totalCents: portfolio.optionsValueCents,
          availableCents: portfolio.optionsBuyingPowerCents,
          sharePct:
            portfolio.totalValueCents > 0
              ? (portfolio.optionsValueCents / portfolio.totalValueCents) * 100
              : 0,
        },
      ];
      return rows;
    }, [portfolio, equityPositions.length, optionPositions.length]);

    const activeBalancesCount = useMemo(() => {
      if (!portfolio) return 0;
      const nonZero = balanceRows.filter((r) => r.totalCents !== 0).length;
      return Math.max(1, nonZero);
    }, [portfolio, balanceRows]);

    const positionsCount = optionPositions.length + equityPositions.length;
    const openOrdersCount = workingOptionOrders.length + workingEquityOrders.length;
    const triggersCount = armedTriggers.length;

    const isSim = snapshot?.isSimServer ?? false;
    const isLive = !isSim && snapshot?.policy.mode === 'LIVE';
    const statusPillLabel = isSim ? 'SIM' : isLive ? 'LIVE' : 'RO';
    const statusPillClass = isSim
      ? 'bg-[#352814] text-[#E8C684] border-[#D4A14B]/45'
      : isLive
        ? 'bg-[#163834] text-[#A7E6DF] border-[#26A69A]/45'
        : 'bg-white/[0.06] text-[#8F95A0] border-white/[0.11]';

    const tabs: ReadonlyArray<{
      id: BottomDockTab;
      label: string;
      badge?: number;
    }> = [
      { id: 'balances', label: 'Balances', badge: activeBalancesCount },
      { id: 'positions', label: 'Positions', badge: positionsCount },
      { id: 'open_orders', label: 'Open orders', badge: openOrdersCount },
      { id: 'triggers', label: 'Triggers', badge: triggersCount },
      { id: 'activity', label: 'Activity' },
      { id: 'portfolio', label: 'Portfolio' },
    ];

    return (
      <section
        data-testid="chart-bottom-dock"
        aria-label="Account positions, orders, and portfolio dock"
        className="flex flex-col h-full min-h-0 w-full bg-[#141517] border-t border-white/[0.075] text-[#E8EAEE] select-none overflow-hidden"
      >
        {/* Tab Bar Header */}
        <div className="h-8 shrink-0 px-2.5 bg-[#181A1E] border-b border-white/[0.075] flex items-center justify-between gap-2">
          <div
            role="tablist"
            aria-label="Bottom dock views"
            className="flex items-center gap-0.5 overflow-x-auto no-scrollbar min-w-0"
          >
            {tabs.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative h-8 px-2.5 inline-flex items-center gap-1.5 text-[11px] font-medium whitespace-nowrap transition-colors ${
                    active
                      ? 'text-[#E8EAEE] font-semibold'
                      : 'text-[#8F95A0] hover:text-[#E8EAEE]'
                  }`}
                >
                  <span>{tab.label}</span>
                  {tab.badge !== undefined && (
                    <span
                      className={`px-1.5 py-[1px] rounded-full text-[9px] font-mono-num font-semibold ${
                        active
                          ? 'bg-white/[0.12] text-[#E8EAEE]'
                          : 'bg-white/[0.06] text-[#8F95A0]'
                      }`}
                    >
                      {tab.badge}
                    </span>
                  )}
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute bottom-0 inset-x-1.5 h-[2px] rounded-t-full bg-[#26A69A]"
                    />
                  )}
                </button>
              );
            })}
          </div>

          {/* Right Status Pill + Collapse Button */}
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              title={
                isSim
                  ? 'Connected to Simulation Server'
                  : isLive
                    ? 'Live Trading Enabled'
                    : 'Read-Only Mode'
              }
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] border text-[9px] font-mono-num font-bold tracking-wider ${statusPillClass}`}
            >
              <span
                aria-hidden="true"
                className={`w-1.5 h-1.5 rounded-full ${
                  isSim ? 'bg-[#D4A14B]' : isLive ? 'bg-[#26A69A]' : 'bg-[#8F95A0]'
                }`}
              />
              {statusPillLabel}
            </span>

            {onCollapse && (
              <button
                type="button"
                onClick={onCollapse}
                aria-label="Collapse bottom dock"
                title="Collapse bottom dock"
                className="p-1 rounded text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.06] transition-colors"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Tab Body */}
        <div className="flex-1 min-h-0 overflow-auto cockpit-scroll">
          {/* BALANCES TAB */}
          {activeTab === 'balances' && (
            <div className="min-w-full">
              {!portfolio ? (
                <div className="h-full min-h-[110px] flex items-center justify-center text-[11px] text-[#8F95A0]">
                  Portfolio balances unavailable
                </div>
              ) : (
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-10 bg-[#141517] border-b border-white/[0.06]">
                    <tr className="text-[9px] font-semibold uppercase tracking-wider text-[#646A75]">
                      <th className="py-1.5 px-3">Asset</th>
                      <th className="py-1.5 px-3 text-right">Total Value</th>
                      <th className="py-1.5 px-3 text-right">Buying Power</th>
                      <th className="py-1.5 px-3 text-right">Allocation</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.04] text-[11px] font-mono-num">
                    {balanceRows.map((row) => (
                      <tr key={row.id} className="hover:bg-white/[0.03] transition-colors">
                        <td className="py-1.5 px-3 font-sans">
                          <div className="font-semibold text-[#E8EAEE]">{row.asset}</div>
                          <div className="text-[10px] text-[#646A75]">{row.detail}</div>
                        </td>
                        <td className="py-1.5 px-3 text-right font-semibold text-[#E8EAEE]">
                          {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(row.totalCents)}
                        </td>
                        <td className="py-1.5 px-3 text-right text-[#8F95A0]">
                          {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(row.availableCents)}
                        </td>
                        <td className="py-1.5 px-3 text-right text-[#8F95A0]">
                          {privacyMode ? PRIVACY_MASK_COMPACT : formatPct(row.sharePct, false, 1)}
                        </td>
                      </tr>
                    ))}
                    <tr className="bg-[#181A1E]/60">
                      <td className="py-1.5 px-3 font-sans font-semibold text-[#E8EAEE]">
                        Total Account Value
                      </td>
                      <td className="py-1.5 px-3 text-right font-bold text-[#E8EAEE]">
                        {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(portfolio.totalValueCents)}
                      </td>
                      <td className="py-1.5 px-3 text-right font-semibold">
                        <span className={portfolio.dayPnlCents >= 0 ? 'text-[#26A69A]' : 'text-[#D1594D]'}>
                          Day:{' '}
                          {privacyMode
                            ? PRIVACY_MASK_AMOUNT
                            : formatCentsDisplay(portfolio.dayPnlCents, true)}
                        </span>
                      </td>
                      <td className="py-1.5 px-3 text-right font-semibold">
                        <span className={portfolio.dayPnlPct >= 0 ? 'text-[#26A69A]' : 'text-[#D1594D]'}>
                          {formatPct(portfolio.dayPnlPct, true, 2)}
                        </span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* POSITIONS TAB */}
          {activeTab === 'positions' && (
            <div className="min-w-full">
              {positionsCount === 0 ? (
                <div className="h-full min-h-[110px] flex items-center justify-center text-[11px] text-[#8F95A0]">
                  No open option or equity positions
                </div>
              ) : (
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-10 bg-[#141517] border-b border-white/[0.06]">
                    <tr className="text-[9px] font-semibold uppercase tracking-wider text-[#646A75]">
                      <th className="py-1.5 px-3">Instrument</th>
                      <th className="py-1.5 px-2 text-right">Qty</th>
                      <th className="py-1.5 px-2 text-right">Avg Cost</th>
                      <th className="py-1.5 px-2 text-right">Mark / Last</th>
                      <th className="py-1.5 px-2 text-right">Mkt Value</th>
                      <th className="py-1.5 px-2 text-right" title="Position capital allocation as % of Net Liq">
                        Alloc
                      </th>
                      <th className="py-1.5 px-2 text-right">Unrealized P&amp;L</th>
                      <th className="py-1.5 px-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.04] text-[11px] font-mono-num">
                    {optionPositions.map((pos) => {
                      const isPositive = pos.unrealizedPnlCents >= 0;
                      const isShort = pos.positionType === 'short';
                      const flattenKey = `flatten-${pos.optionId}`;
                      const isFlattening = busyKeys.has(flattenKey);
                      const flattenLockedLocal = flattenLockedLocalByOptionId.get(pos.optionId);
                      const lockedState =
                        flattenLockedLocal?.state ??
                        (flattenLockedOptionIds?.has(pos.optionId) ? 'LOCKED' : null);
                      const isPosFlattening =
                        isFlattening ||
                        isFlatteningAll ||
                        Boolean(flatteningOptionIds?.has(pos.optionId));
                      const flattenGuard = getChartDockFlattenGuard({
                        isLiveMode: effectiveIsLiveMode,
                        tradable: pos.tradable,
                        isFrozenQuotes,
                        isStaleOvernightRth: Boolean(pos.overnightStaleRth),
                        isFlattening: isPosFlattening,
                        lockedState,
                      });
                      const cp = pos.optionType === 'call' ? 'C' : 'P';
                      const contractDetail = `${formatStrikeCompact(pos.strikeSubCents)}${cp} ${formatExpNumeric(pos.expirationDate)} · ${formatDteBadge(pos.dte)}`;
                      const alloc = getAllocationMeta(
                        pos.marketValueCents,
                        portfolio?.totalValueCents ?? 0,
                      );

                      return (
                        <tr
                          key={`opt-${pos.optionId}-${pos.positionType}`}
                          className="hover:bg-white/[0.03] transition-colors"
                        >
                          <td className="py-1.5 px-3 font-sans">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <TickerLogo symbol={pos.symbol} size={15} />
                              <button
                                type="button"
                                onClick={() => onSelectSymbol(pos.symbol)}
                                className="font-bold text-[#E8EAEE] hover:text-[#26A69A] transition-colors"
                              >
                                {pos.symbol}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  onSelectContract
                                    ? onSelectContract(pos.optionId, pos.symbol)
                                    : onSelectSymbol(pos.symbol)
                                }
                                className="text-[10px] font-mono-num text-[#8F95A0] hover:text-[#E8EAEE] truncate transition-colors"
                              >
                                {contractDetail}
                              </button>
                            </div>
                          </td>
                          <td className="py-1.5 px-2 text-right whitespace-nowrap">
                            <span
                              className={`px-1 py-0.5 rounded text-[9px] font-semibold mr-1 ${
                                isShort
                                  ? 'bg-[#3B1E1C] text-[#F2BCB6]'
                                  : 'bg-[#163834] text-[#A7E6DF]'
                              }`}
                            >
                              {isShort ? 'SHORT' : 'LONG'}
                            </span>
                            <span className="text-[#E8EAEE]">
                              {privacyMode ? PRIVACY_MASK_QTY : pos.quantity}
                            </span>
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#8F95A0]">
                            {formatSubCentsDisplay(pos.averageCostPerShareSubCents)}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE]">
                            {formatSubCentsDisplay(pos.markSubCents)}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE]">
                            {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(pos.marketValueCents)}
                          </td>
                          <td
                            className={`py-1.5 px-2 text-right whitespace-nowrap ${
                              privacyMode ? 'text-[#646A75]' : alloc.colorClass
                            }`}
                            title={
                              privacyMode
                                ? 'Privacy Mode active — allocation hidden'
                                : alloc.pct !== null
                                  ? `${alloc.label} of Net Liq`
                                  : 'Net Liq unavailable'
                            }
                          >
                            {privacyMode ? PRIVACY_MASK_COMPACT : alloc.label}
                          </td>
                          <td
                            className={`py-1.5 px-2 text-right font-semibold whitespace-nowrap ${
                              isPositive ? 'text-[#26A69A]' : 'text-[#D1594D]'
                            }`}
                          >
                            <span>
                              {privacyMode
                                ? PRIVACY_MASK_AMOUNT
                                : formatCentsDisplay(pos.unrealizedPnlCents, true)}
                            </span>
                            <span className="ml-1 text-[10px] opacity-85">
                              ({formatPct(pos.unrealizedPnlPct, true, 1)})
                            </span>
                          </td>
                          <td className="py-1.5 px-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => onSelectSymbol(pos.symbol)}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] bg-[#181A1E] border border-white/[0.10] text-[10px] font-sans font-medium text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-[#202328] transition-colors"
                              >
                                <LineChart className="w-2.5 h-2.5" />
                                Chart
                              </button>
                              {onFlattenOption && pos.tradable && pos.quantity > 0 && (
                                <HoldConfirmButton
                                  key={`chart-dock-flatten:${pos.accountNumber}:${pos.optionId}:${pos.positionType}:${pos.quantity}:${safetyMode}`}
                                  mode={safetyMode}
                                  tone="crimson"
                                  size="xs"
                                  className="!h-[20px] !px-1.5 font-mono-num !text-[10px] font-semibold"
                                  disabled={flattenGuard.disabled}
                                  disabledTitle={flattenGuard.disabledTitle}
                                  idleTitle={
                                    privacyMode
                                      ? 'Cancel working orders & armed TP/SL triggers, then close entire position (1 tick past touch)'
                                      : `Cancel working orders & armed TP/SL triggers, then close all ${pos.quantity} contracts (1 tick past touch)`
                                  }
                                  holdDurationMs={220}
                                  requireHoldEvenWhenOneClick={true}
                                  label="Flatten"
                                  confirmLabel={`FLATTEN ${privacyMode ? PRIVACY_MASK_QTY : pos.quantity}`}
                                  executingLabel="Closing…"
                                  onWarmStart={() =>
                                    void cockpitApi.warmQuote(pos.optionId, { source: 'intent' })
                                  }
                                  onExecute={async () => {
                                    await runRowAction(flattenKey, () => onFlattenOption(pos));
                                  }}
                                  dataTestId={`chart-dock-flatten-${pos.optionId}`}
                                />
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}

                    {equityPositions.map((eq) => {
                      const isPositive = eq.totalPnlCents >= 0;
                      const alloc = getAllocationMeta(
                        eq.marketValueCents,
                        portfolio?.totalValueCents ?? 0,
                      );
                      return (
                        <tr
                          key={`eq-${eq.symbol}`}
                          className="hover:bg-white/[0.03] transition-colors"
                        >
                          <td className="py-1.5 px-3 font-sans">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <TickerLogo symbol={eq.symbol} size={15} />
                              <button
                                type="button"
                                onClick={() => onSelectSymbol(eq.symbol)}
                                className="font-bold text-[#E8EAEE] hover:text-[#26A69A] transition-colors"
                              >
                                {eq.symbol}
                              </button>
                              <span className="px-1 py-[1px] rounded bg-white/[0.06] text-[9px] font-semibold text-[#8F95A0]">
                                SHARES
                              </span>
                            </div>
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE] whitespace-nowrap">
                            {privacyMode ? `${PRIVACY_MASK_QTY} sh` : `${formatMax4EnUs(eq.quantity)} sh`}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#8F95A0]">
                            {formatSubCentsDisplay(eq.averageCostSubCents)}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE]">
                            {formatSubCentsDisplay(eq.lastPriceSubCents)}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE]">
                            {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(eq.marketValueCents)}
                          </td>
                          <td
                            className={`py-1.5 px-2 text-right whitespace-nowrap ${
                              privacyMode ? 'text-[#646A75]' : alloc.colorClass
                            }`}
                            title={
                              privacyMode
                                ? 'Privacy Mode active — allocation hidden'
                                : alloc.pct !== null
                                  ? `${alloc.label} of Net Liq`
                                  : 'Net Liq unavailable'
                            }
                          >
                            {privacyMode ? PRIVACY_MASK_COMPACT : alloc.label}
                          </td>
                          <td
                            className={`py-1.5 px-2 text-right font-semibold whitespace-nowrap ${
                              isPositive ? 'text-[#26A69A]' : 'text-[#D1594D]'
                            }`}
                          >
                            <span>
                              {privacyMode
                                ? PRIVACY_MASK_AMOUNT
                                : formatCentsDisplay(eq.totalPnlCents, true)}
                            </span>
                            <span className="ml-1 text-[10px] opacity-85">
                              ({formatPct(eq.totalPnlPct, true, 1)})
                            </span>
                          </td>
                          <td className="py-1.5 px-3 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => onSelectSymbol(eq.symbol)}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] bg-[#181A1E] border border-white/[0.10] text-[10px] font-sans font-medium text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-[#202328] transition-colors"
                            >
                              <LineChart className="w-2.5 h-2.5" />
                              Chart
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* OPEN ORDERS TAB */}
          {activeTab === 'open_orders' && (
            <div className="min-w-full">
              {openOrdersCount === 0 ? (
                <div className="h-full min-h-[110px] flex items-center justify-center text-[11px] text-[#8F95A0]">
                  No working option or equity orders
                </div>
              ) : (
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-10 bg-[#141517] border-b border-white/[0.06]">
                    <tr className="text-[9px] font-semibold uppercase tracking-wider text-[#646A75]">
                      <th className="py-1.5 px-3">Instrument</th>
                      <th className="py-1.5 px-2">Side / Type</th>
                      <th className="py-1.5 px-2 text-right">Qty</th>
                      <th className="py-1.5 px-2 text-right">Limit / Stop</th>
                      <th className="py-1.5 px-2">Status</th>
                      <th className="py-1.5 px-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.04] text-[11px] font-mono-num">
                    {workingOptionOrders.map((order) => {
                      const firstLeg = order.legs[0];
                      const sideLabel = firstLeg ? firstLeg.side.toUpperCase() : 'OPT';
                      const isBuy = firstLeg?.side === 'buy';
                      const cancelKey = `cancel-opt-${order.brokerOrderId}`;
                      const isCancelling = busyKeys.has(cancelKey);

                      return (
                        <tr
                          key={`wo-${order.brokerOrderId}`}
                          className="hover:bg-white/[0.03] transition-colors"
                        >
                          <td className="py-1.5 px-3 font-sans">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <TickerLogo symbol={order.chainSymbol} size={15} />
                              <button
                                type="button"
                                onClick={() => onSelectSymbol(order.chainSymbol)}
                                className="font-semibold text-[#E8EAEE] hover:text-[#26A69A] transition-colors truncate"
                              >
                                {formatOptionOrderLabel(order)}
                              </button>
                            </div>
                          </td>
                          <td className="py-1.5 px-2 whitespace-nowrap">
                            <span
                              className={`font-semibold ${
                                isBuy ? 'text-[#26A69A]' : 'text-[#D1594D]'
                              }`}
                            >
                              {sideLabel}
                            </span>
                            <span className="ml-1.5 text-[10px] text-[#8F95A0] uppercase">
                              {order.orderType} · {order.timeInForce}
                            </span>
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE] whitespace-nowrap">
                            {privacyMode
                              ? `${PRIVACY_MASK_QTY}/${PRIVACY_MASK_QTY}`
                              : `${order.processedQuantity}/${order.quantity}`}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE]">
                            {order.limitPriceSubCents > 0
                              ? formatSubCentsDisplay(order.limitPriceSubCents)
                              : 'MKT'}
                          </td>
                          <td className="py-1.5 px-2">
                            <span
                              className={`inline-block px-1.5 py-0.5 rounded-[4px] border text-[9px] font-semibold uppercase ${getOrderStateBadgeClass(order.state)}`}
                            >
                              {order.state.replace(/_/g, ' ')}
                            </span>
                          </td>
                          <td className="py-1.5 px-3 text-right">
                            {onCancelOptionOrder && (
                              <button
                                type="button"
                                disabled={isCancelling}
                                onClick={() =>
                                  void runRowAction(cancelKey, () =>
                                    onCancelOptionOrder(order.brokerOrderId),
                                  )
                                }
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/45 text-[10px] font-sans font-semibold text-[#F2BCB6] hover:bg-[#D1594D]/30 disabled:opacity-50 transition-colors"
                              >
                                <X className="w-2.5 h-2.5" />
                                {isCancelling ? 'Cancelling…' : 'Cancel'}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}

                    {workingEquityOrders.map((order) => {
                      const isBuy = order.side === 'buy';
                      const cancelKey = `cancel-eq-${order.brokerOrderId}`;
                      const isCancelling = busyKeys.has(cancelKey);
                      const priceText =
                        order.limitPriceSubCents && order.limitPriceSubCents > 0
                          ? formatSubCentsDisplay(order.limitPriceSubCents)
                          : order.stopPriceSubCents && order.stopPriceSubCents > 0
                            ? `STP ${formatSubCentsDisplay(order.stopPriceSubCents)}`
                            : 'MKT';

                      return (
                        <tr
                          key={`weq-${order.brokerOrderId}`}
                          className="hover:bg-white/[0.03] transition-colors"
                        >
                          <td className="py-1.5 px-3 font-sans">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <TickerLogo symbol={order.symbol} size={15} />
                              <button
                                type="button"
                                onClick={() => onSelectSymbol(order.symbol)}
                                className="font-bold text-[#E8EAEE] hover:text-[#26A69A] transition-colors"
                              >
                                {order.symbol}
                              </button>
                              <span className="px-1 py-[1px] rounded bg-white/[0.06] text-[9px] font-semibold text-[#8F95A0]">
                                EQUITY
                              </span>
                            </div>
                          </td>
                          <td className="py-1.5 px-2 whitespace-nowrap">
                            <span
                              className={`font-semibold ${
                                isBuy ? 'text-[#26A69A]' : 'text-[#D1594D]'
                              }`}
                            >
                              {order.side.toUpperCase()}
                            </span>
                            <span className="ml-1.5 text-[10px] text-[#8F95A0] uppercase">
                              {order.orderType} · {order.timeInForce}
                            </span>
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE] whitespace-nowrap">
                            {privacyMode
                              ? `${PRIVACY_MASK_QTY}/${PRIVACY_MASK_QTY}`
                              : `${formatMax4EnUs(order.processedQuantity)}/${formatMax4EnUs(order.quantity)}`}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE]">{priceText}</td>
                          <td className="py-1.5 px-2">
                            <span
                              className={`inline-block px-1.5 py-0.5 rounded-[4px] border text-[9px] font-semibold uppercase ${getOrderStateBadgeClass(order.state)}`}
                            >
                              {order.state.replace(/_/g, ' ')}
                            </span>
                          </td>
                          <td className="py-1.5 px-3 text-right">
                            {onCancelEquityOrder && (
                              <button
                                type="button"
                                disabled={isCancelling}
                                onClick={() =>
                                  void runRowAction(cancelKey, () =>
                                    onCancelEquityOrder(order.brokerOrderId),
                                  )
                                }
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/45 text-[10px] font-sans font-semibold text-[#F2BCB6] hover:bg-[#D1594D]/30 disabled:opacity-50 transition-colors"
                              >
                                <X className="w-2.5 h-2.5" />
                                {isCancelling ? 'Cancelling…' : 'Cancel'}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* TRIGGERS TAB */}
          {activeTab === 'triggers' && (
            <div className="min-w-full">
              {armedTriggers.length === 0 ? (
                <div className="h-full min-h-[110px] flex items-center justify-center text-[11px] text-[#8F95A0]">
                  No armed price triggers
                </div>
              ) : (
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-10 bg-[#141517] border-b border-white/[0.06]">
                    <tr className="text-[9px] font-semibold uppercase tracking-wider text-[#646A75]">
                      <th className="py-1.5 px-3">Instrument</th>
                      <th className="py-1.5 px-2">Condition &amp; Target</th>
                      <th className="py-1.5 px-2">Basis / Role</th>
                      <th className="py-1.5 px-2 text-right">Size / Style</th>
                      <th className="py-1.5 px-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.04] text-[11px] font-mono-num">
                    {armedTriggers.map((trig) => {
                      const cancelKey = `cancel-trig-${trig.id}`;
                      const isCancelling = busyKeys.has(cancelKey);
                      const condOp = trig.condition === 'GTE' ? '≥' : '≤';
                      const isTrail =
                        trig.trailOffsetSubCents !== null || trig.trailPercentBps !== null;
                      const roleLabel =
                        trig.triggerRole === 'ENTRY_BUY'
                          ? 'ENTRY BUY'
                          : trig.triggerRole === 'ENTRY_SELL'
                            ? 'ENTRY SELL'
                            : 'EXIT';

                      return (
                        <tr key={trig.id} className="hover:bg-white/[0.03] transition-colors">
                          <td className="py-1.5 px-3 font-sans">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <TickerLogo symbol={trig.underlyingSymbol} size={15} />
                              <button
                                type="button"
                                onClick={() => onSelectSymbol(trig.underlyingSymbol)}
                                className="font-bold text-[#E8EAEE] hover:text-[#26A69A] transition-colors"
                              >
                                {trig.underlyingSymbol}
                              </button>
                              <span className="text-[10px] font-mono-num text-[#8F95A0] truncate">
                                {trig.contractLabel}
                              </span>
                              {trig.ocoGroupId && (
                                <span className="px-1 py-[1px] rounded bg-[#352814] text-[#E8C684] text-[8px] font-bold">
                                  OCO
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-1.5 px-2 whitespace-nowrap">
                            <span
                              className={`font-semibold ${
                                trig.condition === 'GTE' ? 'text-[#26A69A]' : 'text-[#D1594D]'
                              }`}
                            >
                              {condOp} {formatSubCentsDisplay(trig.targetUnderlyingSubCents)}
                            </span>
                            {isTrail && (
                              <span className="ml-1.5 text-[9px] text-[#D4A14B]">
                                {trig.trailPercentBps !== null
                                  ? `Trail ${(trig.trailPercentBps / 100).toFixed(1)}%`
                                  : trig.trailOffsetSubCents !== null
                                    ? `Trail ${formatSubCentsDisplay(trig.trailOffsetSubCents)}`
                                    : ''}
                              </span>
                            )}
                          </td>
                          <td className="py-1.5 px-2 text-[10px] text-[#8F95A0] whitespace-nowrap">
                            <span>{roleLabel}</span>
                            <span className="mx-1 text-[#646A75]">·</span>
                            <span>{trig.priceBasis === 'OPTION_MARK' ? 'Mark' : 'Spot'}</span>
                            {trig.confirmTicks > 1 && (
                              <span className="ml-1 text-[#646A75]">
                                ({trig.consecutiveHits}/{trig.confirmTicks} ticks)
                              </span>
                            )}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE] whitespace-nowrap">
                            {trig.quantity !== null
                              ? privacyMode
                                ? PRIVACY_MASK_QTY
                                : formatMax4EnUs(trig.quantity)
                              : `${trig.exitPercent}%`}{' '}
                            <span className="text-[10px] text-[#8F95A0]">{trig.exitStyle}</span>
                          </td>
                          <td className="py-1.5 px-3 text-right">
                            {onCancelTrigger && (
                              <button
                                type="button"
                                disabled={isCancelling}
                                onClick={() =>
                                  void runRowAction(cancelKey, () => onCancelTrigger(trig.id))
                                }
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/45 text-[10px] font-sans font-semibold text-[#F2BCB6] hover:bg-[#D1594D]/30 disabled:opacity-50 transition-colors"
                              >
                                <X className="w-2.5 h-2.5" />
                                {isCancelling ? 'Cancelling…' : 'Cancel'}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* ACTIVITY TAB */}
          {activeTab === 'activity' && (
            <div className="min-w-full">
              {recentActivity.length === 0 ? (
                <div className="h-full min-h-[110px] flex items-center justify-center text-[11px] text-[#8F95A0]">
                  No recent session order activity
                </div>
              ) : (
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-10 bg-[#141517] border-b border-white/[0.06]">
                    <tr className="text-[9px] font-semibold uppercase tracking-wider text-[#646A75]">
                      <th className="py-1.5 px-3">Time</th>
                      <th className="py-1.5 px-2">Instrument</th>
                      <th className="py-1.5 px-2">Action</th>
                      <th className="py-1.5 px-2 text-right">Qty</th>
                      <th className="py-1.5 px-2 text-right">Price</th>
                      <th className="py-1.5 px-3">Status / Detail</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.04] text-[11px] font-mono-num">
                    {recentActivity.map((order) => {
                      const sym =
                        order.symbol ??
                        (order.optionId.startsWith('eq:')
                          ? order.optionId.slice(3)
                          : order.contractLabel.split(' ')[0] ?? '');
                      const isBuy = order.side === 'buy';
                      const reasonText = order.rejectReason
                        ? privacyMode
                          ? redactSensitiveMessage(order.rejectReason)
                          : order.rejectReason
                        : null;

                      return (
                        <tr key={order.id} className="hover:bg-white/[0.03] transition-colors">
                          <td className="py-1.5 px-3 text-[10px] text-[#646A75] whitespace-nowrap">
                            {formatClockTime(order.updatedAtMs)}
                          </td>
                          <td className="py-1.5 px-2 font-sans">
                            <div className="flex items-center gap-1.5 min-w-0">
                              {sym && <TickerLogo symbol={sym} size={14} />}
                              <button
                                type="button"
                                onClick={() => sym && onSelectSymbol(sym)}
                                className="font-medium text-[#E8EAEE] hover:text-[#26A69A] truncate transition-colors"
                              >
                                {order.contractLabel}
                              </button>
                            </div>
                          </td>
                          <td className="py-1.5 px-2 whitespace-nowrap">
                            <span
                              className={`font-semibold ${
                                isBuy ? 'text-[#26A69A]' : 'text-[#D1594D]'
                              }`}
                            >
                              {order.assetClass === 'equity'
                                ? order.side.toUpperCase()
                                : order.action}
                            </span>
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE] whitespace-nowrap">
                            {privacyMode
                              ? `${PRIVACY_MASK_QTY}/${PRIVACY_MASK_QTY}`
                              : `${formatMax4EnUs(order.filledQuantity)}/${formatMax4EnUs(order.quantity)}`}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#E8EAEE]">
                            {order.limitPriceSubCents > 0
                              ? formatSubCentsDisplay(order.limitPriceSubCents)
                              : 'MKT'}
                          </td>
                          <td className="py-1.5 px-3">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                className={`inline-block shrink-0 px-1.5 py-0.5 rounded-[4px] border text-[9px] font-semibold uppercase ${getOrderStateBadgeClass(order.state)}`}
                              >
                                {order.state.replace(/_/g, ' ')}
                              </span>
                              {reasonText && (
                                <span
                                  title={reasonText}
                                  className="text-[10px] font-sans text-[#D1594D] truncate max-w-[260px]"
                                >
                                  {reasonText}
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* PORTFOLIO TAB */}
          {activeTab === 'portfolio' && (
            <div className="p-3 flex flex-col gap-3">
              {!portfolio ? (
                <div className="min-h-[90px] flex items-center justify-center text-[11px] text-[#8F95A0]">
                  Portfolio telemetry unavailable
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                    <div className="rounded-[5px] bg-[#181A1E] border border-white/[0.075] px-2.5 py-2">
                      <div className="text-[9px] uppercase tracking-wider text-[#646A75] font-semibold">
                        Options Value
                      </div>
                      <div className="font-mono-num text-[13px] font-bold text-[#E8EAEE] mt-0.5">
                        {privacyMode
                          ? PRIVACY_MASK_AMOUNT
                          : formatCompactDollars(portfolio.optionsValueCents)}
                      </div>
                    </div>

                    <div className="rounded-[5px] bg-[#181A1E] border border-white/[0.075] px-2.5 py-2">
                      <div className="text-[9px] uppercase tracking-wider text-[#646A75] font-semibold">
                        Equity Value
                      </div>
                      <div className="font-mono-num text-[13px] font-bold text-[#E8EAEE] mt-0.5">
                        {privacyMode
                          ? PRIVACY_MASK_AMOUNT
                          : formatCompactDollars(portfolio.equityValueCents)}
                      </div>
                    </div>

                    <div className="rounded-[5px] bg-[#181A1E] border border-white/[0.075] px-2.5 py-2">
                      <div className="text-[9px] uppercase tracking-wider text-[#646A75] font-semibold">
                        Cash
                      </div>
                      <div className="font-mono-num text-[13px] font-bold text-[#E8EAEE] mt-0.5">
                        {privacyMode
                          ? PRIVACY_MASK_AMOUNT
                          : formatCompactDollars(portfolio.cashCents)}
                      </div>
                    </div>

                    <div className="rounded-[5px] bg-[#181A1E] border border-white/[0.075] px-2.5 py-2">
                      <div className="text-[9px] uppercase tracking-wider text-[#646A75] font-semibold">
                        Net Delta
                      </div>
                      <div
                        className={`font-mono-num text-[13px] font-bold mt-0.5 ${
                          portfolioMetrics.netDelta > 0
                            ? 'text-[#26A69A]'
                            : portfolioMetrics.netDelta < 0
                              ? 'text-[#D1594D]'
                              : 'text-[#8F95A0]'
                        }`}
                      >
                        {privacyMode
                          ? PRIVACY_MASK_COMPACT
                          : formatSignedDelta(portfolioMetrics.netDelta)}
                      </div>
                    </div>

                    <div className="rounded-[5px] bg-[#181A1E] border border-white/[0.075] px-2.5 py-2">
                      <div className="text-[9px] uppercase tracking-wider text-[#646A75] font-semibold">
                        Theta / Day
                      </div>
                      <div
                        className={`font-mono-num text-[13px] font-bold mt-0.5 ${
                          portfolioMetrics.netThetaDay >= 0 ? 'text-[#26A69A]' : 'text-[#D1594D]'
                        }`}
                      >
                        {privacyMode
                          ? PRIVACY_MASK_AMOUNT
                          : formatThetaPerDay(portfolioMetrics.netThetaDay)}
                      </div>
                    </div>

                    <div className="rounded-[5px] bg-[#181A1E] border border-white/[0.075] px-2.5 py-2">
                      <div className="text-[9px] uppercase tracking-wider text-[#646A75] font-semibold">
                        Day P&amp;L
                      </div>
                      <div
                        className={`font-mono-num text-[13px] font-bold mt-0.5 ${
                          portfolio.dayPnlCents >= 0 ? 'text-[#26A69A]' : 'text-[#D1594D]'
                        }`}
                      >
                        {privacyMode
                          ? PRIVACY_MASK_AMOUNT
                          : formatCompactDollars(portfolio.dayPnlCents, true)}{' '}
                        <span className="text-[10px] font-semibold opacity-85">
                          {formatPct(portfolio.dayPnlPct, true, 2)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Buying Power Usage Bar */}
                  <div className="rounded-[5px] bg-[#181A1E] border border-white/[0.075] px-3 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] mb-1.5">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold uppercase tracking-wider text-[#8F95A0]">
                          Buying Power Usage
                        </span>
                        <span className="font-mono-num font-bold text-[#E8EAEE]">
                          {portfolioMetrics.bpUsagePct.toFixed(1)}%
                        </span>
                      </div>
                      <div className="flex items-center gap-3 font-mono-num text-[#8F95A0]">
                        <span>
                          Equity BP:{' '}
                          <strong className="text-[#E8EAEE]">
                            {privacyMode
                              ? PRIVACY_MASK_AMOUNT
                              : formatCentsDisplay(portfolioMetrics.buyingPowerCents)}
                          </strong>
                        </span>
                        <span>
                          Options BP:{' '}
                          <strong className="text-[#E8EAEE]">
                            {privacyMode
                              ? PRIVACY_MASK_AMOUNT
                              : formatCentsDisplay(portfolioMetrics.optionsBuyingPowerCents)}
                          </strong>
                        </span>
                      </div>
                    </div>

                    <div
                      role="progressbar"
                      aria-label="Buying power utilization"
                      aria-valuenow={Math.round(portfolioMetrics.bpUsagePct)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      className="h-2 w-full rounded-full bg-white/[0.07] overflow-hidden"
                    >
                      <div
                        style={{ width: `${portfolioMetrics.bpUsagePct.toFixed(1)}%` }}
                        className={`h-full rounded-full transition-all duration-300 ${
                          portfolioMetrics.bpUsagePct >= 85
                            ? 'bg-[#D1594D]'
                            : portfolioMetrics.bpUsagePct >= 65
                              ? 'bg-[#D4A14B]'
                              : 'bg-[#26A69A]'
                        }`}
                      />
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </section>
    );
  },
);

ChartBottomDock.displayName = 'ChartBottomDock';
