import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  resolveIndexQuoteSymbol,
  type CockpitSnapshot,
  type LocalOrderRecord,
  type OrderState,
} from '@better-robinhood/shared';
import { Plus } from 'lucide-react';
import { redactSensitiveMessage, usePrivacyMode } from '../state/privacyMode';
import { formatActionableError } from '../utils/errorCopy';
import {
  formatClockTime,
  formatPct,
  formatStrikeCompact,
  formatSubCentsPlain,
} from '../utils/format';
import { formatCompactSize } from './tradeLadderLogic';
import { TickerLogo } from './TickerLogo';
import { CockpitSelect } from './CockpitSelect';
import { type TosTapePrint } from './TosActiveTraderCell';
import { resolveUnderlyingSpotSubCents } from './WatchlistPane';

export interface TosLeftRailProps {
  snapshot: CockpitSnapshot | null;
  activeSymbol: string;
  tapeBySymbol: Readonly<Record<string, readonly TosTapePrint[]>>;
  tapeSymbols: readonly string[];
  onSelectSymbol: (symbol: string) => void;
  onChangeTapeSymbols?: (symbols: string[]) => void;
  onCollapse?: () => void;
}

const RAIL_SECTIONS_STORAGE_KEY = 'rh_cockpit_tos_rail_sections_v1';
const DEFAULT_RAIL_SECTIONS: readonly [number, number, number] = [26, 26, 48];
const MIN_SECTION_PCT = 14;
const EMPTY_TAPE: readonly TosTapePrint[] = [];

function extractSymbolFromLabel(label: string): string {
  const token = label.trim().split(/\s+/)[0] ?? '';
  return /^[A-Z][A-Z0-9.-]{0,6}$/.test(token) ? token : '';
}

const TAPE_THRESHOLD_OPTIONS = [
  { value: 0, label: 'All' },
  { value: 100, label: '≥100' },
  { value: 1_000, label: '≥1k' },
  { value: 10_000, label: '≥10k' },
  { value: 30_000, label: '≥30k' },
  { value: 100_000, label: '≥100k' },
] as const;

interface WatchlistIndexRow {
  symbol: string;
  priceSubCents: number;
  changePct: number | null;
  isPulse: boolean;
}

function readPersistedRailSections(): [number, number, number] {
  try {
    const raw = window.localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_RAIL_SECTIONS] as [number, number, number];
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed.every((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= MIN_SECTION_PCT)
    ) {
      const sum = parsed[0]! + parsed[1]! + parsed[2]!;
      if (sum >= 95 && sum <= 105) {
        const scale = 100 / sum;
        return [
          Number((parsed[0]! * scale).toFixed(2)),
          Number((parsed[1]! * scale).toFixed(2)),
          Number((parsed[2]! * scale).toFixed(2)),
        ];
      }
    }
  } catch {
    // ignore storage errors
  }
  return [...DEFAULT_RAIL_SECTIONS] as [number, number, number];
}

function writePersistedRailSections(sections: readonly [number, number, number]): void {
  try {
    window.localStorage.setItem(RAIL_SECTIONS_STORAGE_KEY, JSON.stringify(sections));
  } catch {
    // ignore storage errors
  }
}

function getOrderStateTone(state: OrderState): { label: string; title: string; cls: string } {
  switch (state) {
    case 'FILLED':
      return {
        label: 'FILLED',
        title: 'Order filled',
        cls: 'text-[#64CFC4] bg-[#26A69A]/14 border-[#26A69A]/35',
      };
    case 'ACCEPTED_WORKING':
    case 'PARTIALLY_FILLED':
    case 'SUBMITTING':
    case 'RECONCILING':
    case 'REPLACING':
      return {
        label: 'WORKING',
        title: `Order working (${state.replace(/_/g, ' ')})`,
        cls: 'text-[#CFD4DC] bg-white/[0.07] border-white/[0.14]',
      };
    case 'AWAITING_BROKER_APPROVAL':
      return {
        label: 'APPR',
        title: 'Awaiting manual trade approval in Robinhood app',
        cls: 'text-[#E6C27D] bg-[#D4A14B]/14 border-[#D4A14B]/35',
      };
    case 'CANCELLED':
    case 'CANCEL_REQUESTED':
    case 'NOT_FOUND_EXPIRED':
      return {
        label: 'CXL',
        title: `Cancelled / expired (${state.replace(/_/g, ' ')})`,
        cls: 'text-[#858C98] bg-white/[0.05] border-white/[0.1]',
      };
    case 'REJECTED':
    case 'GUARD_REJECTED':
    case 'NEEDS_MANUAL_INTERVENTION':
      return {
        label: 'REJ',
        title: `Order rejected (${state.replace(/_/g, ' ')})`,
        cls: 'text-[#EDA199] bg-[#D1594D]/14 border-[#D1594D]/35',
      };
    case 'PREVIEWED':
      return {
        label: 'PREV',
        title: 'Order previewed (not yet submitted)',
        cls: 'text-[#858C98] bg-white/[0.04] border-white/[0.09]',
      };
  }
}

function getActionToneCls(action: LocalOrderRecord['action']): string {
  switch (action) {
    case 'BTO':
      return 'text-[#33B8AB]';
    case 'STC':
      return 'text-[#DE6E62]';
    case 'STO':
      return 'text-[#D4A14B]';
    case 'BTC':
      return 'text-[#64CFC4]';
  }
}

function getSessionPillCls(snapshot: CockpitSnapshot | null): string {
  switch (snapshot?.marketSession) {
    case 'REGULAR_OPEN':
      return 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#64CFC4]';
    case 'EXTENDED_CURB':
      return 'bg-white/[0.07] border-white/[0.14] text-[#CFD4DC]';
    case 'EARLY_CLOSE_SOON':
      return 'bg-[#D4A14B]/14 border-[#D4A14B]/35 text-[#E6C27D]';
    default:
      return 'bg-white/[0.05] border-white/[0.1] text-[#858C98]';
  }
}

function formatShortSessionLabel(snapshot: CockpitSnapshot | null): string {
  if (!snapshot) return 'Connecting';
  const raw = (snapshot.marketSessionLabel ?? '').toLowerCase();
  if (snapshot.marketSession === 'REGULAR_OPEN') return 'Market Open';
  if (snapshot.marketSession === 'EARLY_CLOSE_SOON') return 'Early Close';
  if (raw.includes('pre-market') || raw.includes('premarket')) return 'Pre-Market';
  if (raw.includes('after-hours') || raw.includes('after hours') || raw.includes('post-market')) {
    return 'After-Hours';
  }
  if (snapshot.marketSession === 'EXTENDED_CURB') return 'Extended';
  return 'Closed';
}

function formatThresholdLabel(value: number): string {
  const found = TAPE_THRESHOLD_OPTIONS.find((opt) => opt.value === value);
  return found ? found.label : String(value);
}

interface MiniTapeMonitorProps {
  symbol: string;
  prints: readonly TosTapePrint[];
  fallbackPriceSubCents: number;
  fallbackChangePct: number | null;
  collapsed: boolean;
  minSize: number;
  canRemove: boolean;
  onToggleCollapse: (sym: string) => void;
  onChangeMinSize: (sym: string, nextMin: number) => void;
  onSelectSymbol: (sym: string) => void;
  onRemoveSymbol?: (sym: string) => void;
}

const MiniTapeMonitor: React.FC<MiniTapeMonitorProps> = React.memo(
  ({
    symbol,
    prints,
    fallbackPriceSubCents,
    fallbackChangePct,
    collapsed,
    minSize,
    canRemove,
    onToggleCollapse,
    onChangeMinSize,
    onSelectSymbol,
    onRemoveSymbol,
  }) => {
    const newestPrints = useMemo(() => {
      if (prints.length <= 1) return prints;
      const first = prints[0];
      const last = prints[prints.length - 1];
      if (first && last && first.tsMs < last.tsMs) {
        return [...prints].reverse();
      }
      return prints;
    }, [prints]);

    const filteredPrints = useMemo(() => {
      const list = minSize > 0 ? newestPrints.filter((p) => p.size >= minSize) : newestPrints;
      return list.slice(0, 6);
    }, [newestPrints, minSize]);

    const latestPrint = newestPrints[0] ?? null;
    const livePriceSubCents =
      latestPrint && latestPrint.priceSubCents > 0
        ? latestPrint.priceSubCents
        : fallbackPriceSubCents;

    const priceColorCls = latestPrint
      ? latestPrint.side === 'up'
        ? 'text-[#33B8AB]'
        : latestPrint.side === 'down'
          ? 'text-[#DE6E62]'
          : 'text-[#D8DDE6]'
      : fallbackChangePct != null && fallbackChangePct > 0
        ? 'text-[#33B8AB]'
        : fallbackChangePct != null && fallbackChangePct < 0
          ? 'text-[#DE6E62]'
          : 'text-[#D8DDE6]';

    return (
      <div className="border-b border-white/[0.075] bg-[#141517] min-w-0">
        {/* Mini-widget Header */}
        <div className="h-[24px] px-2 flex items-center justify-between gap-1 bg-[#181A1E] border-b border-white/[0.065] overflow-hidden">
          <div className="flex items-center gap-1 min-w-0 flex-1 overflow-hidden">
            <button
              type="button"
              title={`Link workspace to ${symbol}`}
              onClick={() => onSelectSymbol(symbol)}
              className="inline-flex items-center gap-1 min-w-0 font-mono-num text-compact font-semibold text-[#CFD4DC] hover:text-[#E8EAEE] whitespace-nowrap text-left"
            >
              <TickerLogo symbol={symbol} size={13} />
              <span className="truncate">{symbol}</span>
            </button>
            <span className={`font-mono-num text-2xs font-semibold tabular-nums shrink-0 whitespace-nowrap ${priceColorCls}`}>
              {livePriceSubCents > 0 ? formatSubCentsPlain(livePriceSubCents) : '—'}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <CockpitSelect
              aria-label={`Minimum print size for ${symbol}`}
              title={`Filter ${symbol} tape by minimum share size`}
              value={String(minSize)}
              options={TAPE_THRESHOLD_OPTIONS.map((opt) => ({
                value: String(opt.value),
                label: opt.label,
              }))}
              onChange={(next) => onChangeMinSize(symbol, Number(next))}
              size="2xs"
              mono
              align="right"
              minMenuWidth={84}
              triggerClassName="font-medium"
            />
            <button
              type="button"
              aria-expanded={!collapsed}
              aria-label={collapsed ? `Show ${symbol} tape` : `Hide ${symbol} tape`}
              onClick={() => onToggleCollapse(symbol)}
              className="h-[18px] px-1 rounded-[4px] border border-white/[0.08] text-2xs font-mono-num font-medium text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.06] whitespace-nowrap"
            >
              {collapsed ? 'Show' : 'Hide'}
            </button>
            {canRemove && onRemoveSymbol && (
              <button
                type="button"
                aria-label={`Remove ${symbol} tape monitor`}
                title={`Remove ${symbol} tape monitor`}
                onClick={() => onRemoveSymbol(symbol)}
                className="h-[18px] px-1 rounded-[4px] border border-white/[0.08] text-2xs font-mono-num font-medium text-[#858C98] hover:text-[#EDA199] hover:border-[#D1594D]/35 whitespace-nowrap"
              >
                Del
              </button>
            )}
          </div>
        </div>

        {/* Mini-widget Body */}
        {!collapsed && (
          <div className="min-w-0">
            <div className="grid grid-cols-[54px_minmax(0,1fr)_48px] h-[18px] px-2.5 items-center bg-[#141517] border-b border-white/[0.05] font-mono-num text-2xs font-semibold uppercase text-[#686F7B]">
              <span className="whitespace-nowrap">Time</span>
              <span className="text-right whitespace-nowrap">Price</span>
              <span className="text-right whitespace-nowrap">Size</span>
            </div>
            {filteredPrints.length === 0 ? (
              <div className="px-2.5 py-1.5 text-center font-mono-num text-2xs text-[#686F7B]">
                {newestPrints.length > 0 && minSize > 0
                  ? `No prints ${formatThresholdLabel(minSize)}`
                  : 'Waiting for ticks…'}
              </div>
            ) : (
              <div className="divide-y divide-white/[0.035]">
                {filteredPrints.map((print) => (
                  <div
                    key={print.id}
                    className={`grid grid-cols-[54px_minmax(0,1fr)_48px] h-[18px] px-2.5 items-center font-mono-num text-2xs tabular-nums ${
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
                    <span className="text-right font-medium whitespace-nowrap">
                      {formatSubCentsPlain(print.priceSubCents)}
                    </span>
                    <span className="text-right whitespace-nowrap">
                      {formatCompactSize(print.size) || '0'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  },
);
MiniTapeMonitor.displayName = 'MiniTapeMonitor';

export const TosLeftRail: React.FC<TosLeftRailProps> = React.memo(
  ({
    snapshot,
    activeSymbol,
    tapeBySymbol,
    tapeSymbols,
    onSelectSymbol,
    onChangeTapeSymbols,
    onCollapse,
  }) => {
    const privacyMode = usePrivacyMode();
    const [symbolDraft, setSymbolDraft] = useState<string>('');
    const [expandedFeedOrderId, setExpandedFeedOrderId] = useState<string | null>(null);
    const [section3Tab, setSection3Tab] = useState<'positions' | 'tape'>('positions');
    const [addingTape, setAddingTape] = useState<boolean>(false);
    const [tapeDraft, setTapeDraft] = useState<string>('');
    const [collapsedTapeMap, setCollapsedTapeMap] = useState<Readonly<Record<string, boolean>>>({});
    const [minSizeBySym, setMinSizeBySym] = useState<Readonly<Record<string, number>>>({});
    const [sectionPcts, setSectionPcts] = useState<[number, number, number]>(readPersistedRailSections);
    const [activeSplitDrag, setActiveSplitDrag] = useState<0 | 1 | null>(null);

    const railBodyRef = useRef<HTMLDivElement | null>(null);
    const sectionPctsRef = useRef<[number, number, number]>(sectionPcts);
    sectionPctsRef.current = sectionPcts;
    const dragCleanupRef = useRef<(() => void) | null>(null);

    useEffect(() => {
      return () => {
        dragCleanupRef.current?.();
      };
    }, []);

    const normalizedActiveSymbol = useMemo(
      () => resolveIndexQuoteSymbol(activeSymbol || ''),
      [activeSymbol],
    );

    const handleResetSections = useCallback(() => {
      const next: [number, number, number] = [...DEFAULT_RAIL_SECTIONS];
      setSectionPcts(next);
      writePersistedRailSections(next);
    }, []);

    const handleNudgeSplit = useCallback((splitIndex: 0 | 1, deltaPct: number) => {
      setSectionPcts((prev) => {
        const aIdx = splitIndex;
        const bIdx = (splitIndex + 1) as 1 | 2;
        const pairSum = prev[aIdx] + prev[bIdx];
        const nextA = Math.max(
          MIN_SECTION_PCT,
          Math.min(pairSum - MIN_SECTION_PCT, prev[aIdx] + deltaPct),
        );
        const nextB = pairSum - nextA;
        const next: [number, number, number] = [prev[0], prev[1], prev[2]];
        next[aIdx] = Number(nextA.toFixed(2));
        next[bIdx] = Number(nextB.toFixed(2));
        writePersistedRailSections(next);
        return next;
      });
    }, []);

    const handleStartSectionDrag = useCallback(
      (splitIndex: 0 | 1) => (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const container = railBodyRef.current;
        if (!container) return;

        dragCleanupRef.current?.();
        setActiveSplitDrag(splitIndex);

        const startY = e.clientY;
        const startPcts: [number, number, number] = [...sectionPctsRef.current];
        const containerHeight = Math.max(120, container.getBoundingClientRect().height);
        const aIdx = splitIndex;
        const bIdx = (splitIndex + 1) as 1 | 2;
        const pairSum = startPcts[aIdx] + startPcts[bIdx];
        let latestPcts: [number, number, number] = [...startPcts];

        const onPointerMove = (moveEvent: PointerEvent) => {
          const deltaPx = moveEvent.clientY - startY;
          const deltaPct = (deltaPx / containerHeight) * 100;
          const nextA = Math.max(
            MIN_SECTION_PCT,
            Math.min(pairSum - MIN_SECTION_PCT, startPcts[aIdx] + deltaPct),
          );
          const nextB = pairSum - nextA;
          const next: [number, number, number] = [startPcts[0], startPcts[1], startPcts[2]];
          next[aIdx] = Number(nextA.toFixed(2));
          next[bIdx] = Number(nextB.toFixed(2));
          latestPcts = next;
          setSectionPcts(next);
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
          setActiveSplitDrag(null);
          writePersistedRailSections(latestPcts);
        };

        const onPointerUp = () => {
          cleanup();
        };

        document.body.style.cursor = 'row-resize';
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerUp);
        window.addEventListener('blur', onPointerUp);
        dragCleanupRef.current = cleanup;
      },
      [],
    );

    const handleSymbolSearchSubmit = useCallback(
      (e: React.FormEvent) => {
        e.preventDefault();
        const cleaned = symbolDraft.trim().toUpperCase().replace(/[^A-Z0-9.\-^/]/g, '');
        if (!cleaned) return;
        onSelectSymbol(cleaned);
        setSymbolDraft('');
      },
      [symbolDraft, onSelectSymbol],
    );

    const handleToggleTapeCollapse = useCallback((sym: string) => {
      setCollapsedTapeMap((prev) => ({ ...prev, [sym]: !prev[sym] }));
    }, []);

    const handleChangeTapeMinSize = useCallback((sym: string, nextMin: number) => {
      setMinSizeBySym((prev) => ({ ...prev, [sym]: nextMin }));
    }, []);

    const handleAddTapeSymbol = useCallback(
      (e: React.FormEvent) => {
        e.preventDefault();
        if (!onChangeTapeSymbols) return;
        const cleaned = tapeDraft.trim().toUpperCase().replace(/[^A-Z0-9.\-^/]/g, '');
        if (!cleaned) return;
        const existing = tapeSymbols.map((s) => s.trim().toUpperCase());
        if (!existing.includes(cleaned)) {
          onChangeTapeSymbols([...existing, cleaned]);
        }
        setTapeDraft('');
        setAddingTape(false);
      },
      [tapeDraft, tapeSymbols, onChangeTapeSymbols],
    );

    const handleRemoveTapeSymbol = useCallback(
      (sym: string) => {
        if (!onChangeTapeSymbols) return;
        const target = sym.trim().toUpperCase();
        const next = tapeSymbols.filter((s) => s.trim().toUpperCase() !== target);
        if (next.length > 0) {
          onChangeTapeSymbols(next);
        }
      },
      [tapeSymbols, onChangeTapeSymbols],
    );

    // 1. Live Desk Feed Data (100% real from snapshot)
    const activeEarnings = snapshot?.activeEarnings ?? null;
    const hasEarningsAlert = Boolean(activeEarnings && activeEarnings.nextReportDate);

    const activeAccountNumber = snapshot?.activeAccountNumber ?? null;

    const armedTriggers = useMemo(() => {
      if (!snapshot?.priceTriggers) return [];
      return snapshot.priceTriggers.filter(
        (t) =>
          t.status === 'ARMED' &&
          (!activeAccountNumber || !t.accountNumber || t.accountNumber === activeAccountNumber),
      );
    }, [snapshot?.priceTriggers, activeAccountNumber]);

    const recentLocalOrders = useMemo(() => {
      if (!snapshot?.localOrders || snapshot.localOrders.length === 0) return [];
      const filtered = activeAccountNumber
        ? snapshot.localOrders.filter(
            (o) => !o.accountNumber || o.accountNumber === activeAccountNumber,
          )
        : snapshot.localOrders;
      return [...filtered]
        .sort((a, b) => (b.updatedAtMs || b.createdAtMs) - (a.updatedAtMs || a.createdAtMs))
        .slice(0, 6);
    }, [snapshot?.localOrders, activeAccountNumber]);

    // 2. Market Index & Watchlist Rows
    const pulseByNormSym = useMemo(() => {
      const map = new Map<string, { priceSubCents: number; changePct: number }>();
      for (const item of snapshot?.marketPulse ?? []) {
        const norm = resolveIndexQuoteSymbol(item.symbol);
        map.set(norm, { priceSubCents: item.priceSubCents, changePct: item.changePct });
      }
      return map;
    }, [snapshot?.marketPulse]);

    const marketAndWatchlistRows = useMemo((): WatchlistIndexRow[] => {
      const seen = new Set<string>();
      const rows: WatchlistIndexRow[] = [];

      for (const item of snapshot?.marketPulse ?? []) {
        const upper = item.symbol.trim().toUpperCase();
        if (!upper || seen.has(upper)) continue;
        seen.add(upper);
        rows.push({
          symbol: upper,
          priceSubCents: item.priceSubCents,
          changePct: Number.isFinite(item.changePct) ? item.changePct : null,
          isPulse: true,
        });
      }

      const activeChainSym = snapshot?.activeChain?.symbol ?? null;
      const activeChainPx = snapshot?.activeChain?.underlyingPriceSubCents ?? 0;
      const activeChainChg = snapshot?.activeChain?.underlyingChangePct ?? null;

      for (const rawSym of snapshot?.watchlistSymbols ?? []) {
        const upper = rawSym.trim().toUpperCase();
        if (!upper || seen.has(upper)) continue;
        seen.add(upper);
        const norm = resolveIndexQuoteSymbol(upper);
        const pulse = pulseByNormSym.get(norm);
        const priceSubCents = resolveUnderlyingSpotSubCents(
          upper,
          snapshot?.underlyingQuotes,
          activeChainSym,
          activeChainPx,
          snapshot?.marketPulse,
        );
        const changePct =
          pulse?.changePct ??
          (activeChainSym && resolveIndexQuoteSymbol(activeChainSym) === norm
            ? activeChainChg
            : null);

        rows.push({
          symbol: upper,
          priceSubCents,
          changePct: changePct != null && Number.isFinite(changePct) ? changePct : null,
          isPulse: false,
        });
      }

      return rows;
    }, [
      snapshot?.marketPulse,
      snapshot?.watchlistSymbols,
      snapshot?.underlyingQuotes,
      snapshot?.activeChain,
      pulseByNormSym,
    ]);

    const normalizedTapeSymbols = useMemo(() => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const raw of tapeSymbols) {
        const upper = raw.trim().toUpperCase();
        if (upper && !seen.has(upper)) {
          seen.add(upper);
          out.push(upper);
        }
      }
      return out;
    }, [tapeSymbols]);

    const activeChainSymbol = snapshot?.activeChain?.symbol ?? null;
    const activeChainPrice = snapshot?.activeChain?.underlyingPriceSubCents ?? 0;

    return (
      <aside
        data-testid="tos-left-rail"
        className="h-full w-full min-w-0 flex flex-col overflow-hidden bg-[#141517] border-r border-white/[0.075] text-[#D8DDE6] select-none"
      >
        {/* Top Symbol Search Bar — aligned h-[28px] px-2.5 with workspace headers */}
        <div className="shrink-0 h-[28px] px-2.5 bg-[#181A1E] border-b border-white/[0.075] flex items-center gap-1.5 min-w-0">
          <form
            onSubmit={handleSymbolSearchSubmit}
            className="flex-1 min-w-0 flex items-center h-[20px] px-2 rounded-[4px] bg-[#141517] border border-white/[0.09] focus-within:border-[#26A69A]/50"
          >
            <input
              type="text"
              value={symbolDraft}
              onChange={(e) => setSymbolDraft(e.target.value.toUpperCase())}
              placeholder="Load symbol into focused pod"
              aria-label="Enter symbol"
              maxLength={12}
              className="flex-1 min-w-0 bg-transparent font-mono-num text-compact font-semibold text-[#E8EAEE] placeholder:text-[#686F7B] uppercase focus:outline-none"
            />
          </form>
        </div>

        {/* Resizable 3-Section Stack */}
        <div ref={railBodyRef} className="flex-1 min-h-0 flex flex-col overflow-hidden min-w-0">
          {/* Section 1: Live Desk Feed */}
          <section
            style={{ flex: `${sectionPcts[0]} 1 0%` }}
            className="min-h-0 flex flex-col overflow-hidden min-w-0"
          >
            <div className="shrink-0 h-[22px] px-2.5 bg-[#181A1E] border-b border-white/[0.065] flex items-center justify-between gap-1.5 min-w-0">
              <span className="font-mono-num text-2xs font-semibold uppercase tracking-wider text-[#858C98] whitespace-nowrap">
                Live Desk Feed
              </span>
              <span
                title={snapshot?.marketSessionLabel ?? 'Connecting to market feed'}
                className={`px-1.5 py-px rounded-[4px] border font-mono-num text-2xs font-semibold whitespace-nowrap shrink-0 ${getSessionPillCls(
                  snapshot,
                )}`}
              >
                {formatShortSessionLabel(snapshot)}
              </span>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll divide-y divide-white/[0.04] bg-[#111214]">
              {/* Upcoming Earnings Alert */}
              {hasEarningsAlert && activeEarnings && (
                <div className="px-2.5 py-1 flex items-center justify-between gap-1.5 bg-[#D4A14B]/[0.09] min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <TickerLogo symbol={activeEarnings.symbol} size={12} />
                    <span
                      title={`Upcoming earnings report for ${activeEarnings.symbol}: ${activeEarnings.nextReportDate ?? 'Soon'}${activeEarnings.timing ? ` (${activeEarnings.timing.toUpperCase()})` : ''}`}
                      className="font-mono-num text-2xs font-medium text-[#E6C27D] truncate"
                    >
                      {activeEarnings.symbol} ER {activeEarnings.nextReportDate}
                      {activeEarnings.timing ? ` ${activeEarnings.timing}` : ''}
                    </span>
                  </div>
                  <span className="font-mono-num text-2xs text-[#C6CCD5] shrink-0 whitespace-nowrap">
                    {activeEarnings.daysUntil != null ? `${activeEarnings.daysUntil}d` : ''}
                    {activeEarnings.epsEstimate != null
                      ? ` · $${activeEarnings.epsEstimate.toFixed(2)}`
                      : ''}
                  </span>
                </div>
              )}

              {/* Armed Triggers */}
              {armedTriggers.map((trig) => (
                <div
                  key={trig.id}
                  className="px-2.5 py-1 flex items-center justify-between gap-1.5 min-w-0 hover:bg-white/[0.025]"
                >
                  <span className="font-mono-num text-2xs text-[#D8DDE6] truncate">
                    {privacyMode ? redactSensitiveMessage(trig.contractLabel) : trig.contractLabel}
                  </span>
                  <span className="px-1.5 py-px rounded-[4px] border border-[#D4A14B]/30 bg-[#D4A14B]/14 font-mono-num text-2xs font-semibold text-[#E6C27D] shrink-0 whitespace-nowrap tabular-nums">
                    ARMED {trig.condition === 'GTE' ? '≥' : '≤'}$
                    {formatSubCentsPlain(trig.targetUnderlyingSubCents)}
                  </span>
                </div>
              ))}

              {/* Recent Local Orders (up to 6) */}
              {recentLocalOrders.map((ord) => {
                const st = getOrderStateTone(ord.state);
                const orderSym = extractSymbolFromLabel(ord.contractLabel);
                const displayReason = ord.rejectReason
                  ? (() => {
                      const friendly = formatActionableError(ord.rejectReason);
                      return privacyMode ? redactSensitiveMessage(friendly) : friendly;
                    })()
                  : null;
                const isExpanded = Boolean(displayReason) && expandedFeedOrderId === ord.id;
                return (
                  <div key={ord.id} className="min-w-0 font-mono-num text-2xs">
                    <div
                      role={displayReason ? 'button' : undefined}
                      tabIndex={displayReason ? 0 : undefined}
                      aria-expanded={displayReason ? isExpanded : undefined}
                      title={displayReason ? `${st.title}: ${displayReason} (click to inspect)` : st.title}
                      onClick={
                        displayReason
                          ? () => setExpandedFeedOrderId((cur) => (cur === ord.id ? null : ord.id))
                          : undefined
                      }
                      onKeyDown={
                        displayReason
                          ? (e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                setExpandedFeedOrderId((cur) => (cur === ord.id ? null : ord.id));
                              }
                            }
                          : undefined
                      }
                      className={`px-2.5 py-1 flex items-center justify-between gap-1.5 min-w-0 hover:bg-white/[0.025] ${
                        displayReason ? 'cursor-pointer' : ''
                      }`}
                    >
                      <div className="flex items-center gap-1 min-w-0">
                        <span className="text-2xs text-[#686F7B] shrink-0 whitespace-nowrap tabular-nums">
                          {formatClockTime(ord.updatedAtMs || ord.createdAtMs)}
                        </span>
                        <span className={`font-semibold shrink-0 whitespace-nowrap ${getActionToneCls(ord.action)}`}>
                          {ord.action}
                        </span>
                        {orderSym && <TickerLogo symbol={orderSym} size={12} />}
                        <span className="text-[#C6CCD5] truncate">
                          {privacyMode ? redactSensitiveMessage(ord.contractLabel) : ord.contractLabel}
                        </span>
                      </div>
                      <span
                        className={`px-1 py-px rounded-[4px] border text-2xs font-semibold shrink-0 whitespace-nowrap ${st.cls}`}
                      >
                        {st.label}
                      </span>
                    </div>
                    {isExpanded && displayReason && (
                      <div className="px-2.5 pb-1.5 pt-0.5 text-2xs text-[#EDA199] bg-[#3B1E1C]/35 border-t border-[#D1594D]/20 leading-snug break-words">
                        {displayReason}
                      </div>
                    )}
                  </div>
                );
              })}

              {!hasEarningsAlert && armedTriggers.length === 0 && recentLocalOrders.length === 0 && (
                <div className="px-2.5 py-2.5 text-center font-mono-num text-2xs text-[#686F7B]">
                  No armed triggers or recent orders
                </div>
              )}
            </div>
          </section>

          {/* Horizontal Resize Handle 0: Live Desk Feed <-> Watchlist */}
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize Live Desk Feed and Watchlist"
            aria-valuenow={Math.round(sectionPcts[0])}
            aria-valuemin={MIN_SECTION_PCT}
            aria-valuemax={100 - MIN_SECTION_PCT * 2}
            tabIndex={0}
            data-testid="tos-rail-split-0"
            title="Drag to resize · Double-click to reset"
            onPointerDown={handleStartSectionDrag(0)}
            onDoubleClick={handleResetSections}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                handleNudgeSplit(0, -4);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                handleNudgeSplit(0, 4);
              }
            }}
            className="h-[5px] shrink-0 cursor-row-resize group flex items-center justify-center bg-[#141517] touch-none focus:outline-none"
          >
            <div
              className={`w-full transition-all ${
                activeSplitDrag === 0
                  ? 'h-[2px] bg-[#26A69A]/70'
                  : 'h-[1px] bg-white/[0.075] group-hover:h-[2px] group-hover:bg-[#26A69A]/50 group-focus-visible:h-[2px] group-focus-visible:bg-[#26A69A]/65'
              }`}
            />
          </div>

          {/* Section 2: Market Index & Watchlist Table */}
          <section
            style={{ flex: `${sectionPcts[1]} 1 0%` }}
            className="min-h-0 flex flex-col overflow-hidden min-w-0"
          >
            <div className="shrink-0 h-[22px] px-2.5 bg-[#181A1E] border-b border-white/[0.065] flex items-center justify-between gap-1.5 min-w-0">
              <span className="font-mono-num text-2xs font-semibold uppercase tracking-wider text-[#858C98] whitespace-nowrap">
                Watchlist · Market Index
              </span>
            </div>

            <div className="shrink-0 grid grid-cols-[minmax(0,1fr)_64px_54px] h-[18px] px-2.5 items-center bg-[#141517] border-b border-white/[0.05] font-mono-num text-2xs font-semibold uppercase text-[#686F7B]">
              <span className="whitespace-nowrap">Symbol</span>
              <span className="text-right whitespace-nowrap">Last</span>
              <span className="text-right whitespace-nowrap">%Chg</span>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll divide-y divide-white/[0.04] bg-[#141517]">
              {marketAndWatchlistRows.length === 0 ? (
                <div className="px-2.5 py-2.5 text-center font-mono-num text-2xs text-[#686F7B]">
                  Waiting for market quotes…
                </div>
              ) : (
                marketAndWatchlistRows.map((row) => {
                  const isActive =
                    row.symbol === activeSymbol.trim().toUpperCase() ||
                    resolveIndexQuoteSymbol(row.symbol) === normalizedActiveSymbol;
                  const chgCls =
                    row.changePct == null || row.changePct === 0
                      ? 'text-[#7A818E]'
                      : row.changePct > 0
                        ? 'text-[#33B8AB]'
                        : 'text-[#DE6E62]';

                  return (
                    <button
                      key={row.symbol}
                      type="button"
                      onClick={() => onSelectSymbol(row.symbol)}
                      className={`relative w-full grid grid-cols-[minmax(0,1fr)_64px_54px] h-[21px] px-2.5 items-center text-left font-mono-num text-compact tabular-nums transition-colors ${
                        isActive
                          ? 'bg-white/[0.08] text-[#E8EAEE]'
                          : 'text-[#B8BFC9] hover:bg-white/[0.035] hover:text-[#E8EAEE]'
                      }`}
                    >
                      {isActive && (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-y-0.5 left-0 w-[2px] bg-[#26A69A]"
                        />
                      )}
                      <span className="flex items-center gap-1.5 min-w-0">
                        <TickerLogo symbol={row.symbol} size={13} />
                        <span
                          className={`truncate ${isActive ? 'font-bold text-[#E8EAEE]' : 'font-semibold'}`}
                        >
                          {row.symbol}
                        </span>
                      </span>
                      <span className="text-right font-medium whitespace-nowrap">
                        {row.priceSubCents > 0 ? formatSubCentsPlain(row.priceSubCents) : '—'}
                      </span>
                      <span className={`text-right font-medium whitespace-nowrap ${chgCls}`}>
                        {row.changePct != null ? formatPct(row.changePct, true, 2) : '—'}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </section>

          {/* Horizontal Resize Handle 1: Watchlist <-> Time & Sales Monitors */}
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize Watchlist and Time & Sales Monitors"
            aria-valuenow={Math.round(sectionPcts[1])}
            aria-valuemin={MIN_SECTION_PCT}
            aria-valuemax={100 - MIN_SECTION_PCT * 2}
            tabIndex={0}
            data-testid="tos-rail-split-1"
            title="Drag to resize · Double-click to reset"
            onPointerDown={handleStartSectionDrag(1)}
            onDoubleClick={handleResetSections}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                handleNudgeSplit(1, -4);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                handleNudgeSplit(1, 4);
              }
            }}
            className="h-[5px] shrink-0 cursor-row-resize group flex items-center justify-center bg-[#141517] touch-none focus:outline-none"
          >
            <div
              className={`w-full transition-all ${
                activeSplitDrag === 1
                  ? 'h-[2px] bg-[#26A69A]/70'
                  : 'h-[1px] bg-white/[0.075] group-hover:h-[2px] group-hover:bg-[#26A69A]/50 group-focus-visible:h-[2px] group-focus-visible:bg-[#26A69A]/65'
              }`}
            />
          </div>

          {/* Section 3: Live Positions (default) | Opt-in Time & Sales Monitors */}
          <section
            style={{ flex: `${sectionPcts[2]} 1 0%` }}
            className="min-h-0 flex flex-col overflow-hidden min-w-0"
          >
            <div className="shrink-0 h-[22px] px-2 bg-[#181A1E] border-b border-white/[0.065] flex items-center justify-between gap-1.5 min-w-0">
              <div className="inline-flex items-center gap-1 min-w-0">
                <button
                  type="button"
                  onClick={() => setSection3Tab('positions')}
                  className={`h-[16px] px-1.5 rounded-[3px] font-mono-num text-2xs font-semibold uppercase tracking-wider transition-colors ${
                    section3Tab === 'positions'
                      ? 'bg-white/[0.11] text-[#E8EAEE]'
                      : 'text-[#7E8591] hover:text-[#CFD4DC]'
                  }`}
                >
                  Positions
                </button>
                <button
                  type="button"
                  onClick={() => setSection3Tab('tape')}
                  className={`h-[16px] px-1.5 rounded-[3px] font-mono-num text-2xs font-semibold uppercase tracking-wider transition-colors ${
                    section3Tab === 'tape'
                      ? 'bg-white/[0.11] text-[#E8EAEE]'
                      : 'text-[#7E8591] hover:text-[#CFD4DC]'
                  }`}
                >
                  Tape
                </button>
              </div>
              {section3Tab === 'tape' && onChangeTapeSymbols && (
                <button
                  type="button"
                  title="Add Time & Sales symbol"
                  onClick={() => setAddingTape((v) => !v)}
                  className="h-[18px] px-1.5 shrink-0 rounded-[4px] border border-white/[0.09] bg-[#1E2025] hover:bg-[#262930] font-mono-num text-2xs font-medium text-[#CFD4DC] inline-flex items-center gap-0.5 whitespace-nowrap transition-colors"
                >
                  <Plus className="w-3 h-3 shrink-0" strokeWidth={1.6} />
                  <span>Add</span>
                </button>
              )}
            </div>

            {section3Tab === 'positions' ? (
              <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll divide-y divide-white/[0.04] bg-[#111214]">
                {(() => {
                  const acct = snapshot?.activeAccountNumber ?? null;
                  const netLiqCents = snapshot?.portfolio?.totalValueCents ?? 0;
                  const optPos = (snapshot?.optionPositions ?? []).filter(
                    (p) => p.quantity > 0 && (!acct || p.accountNumber === acct),
                  );
                  const eqPos = (snapshot?.equityPositions ?? []).filter(
                    (p) => p.quantity > 0 && (!acct || p.accountNumber === acct),
                  );
                  if (optPos.length === 0 && eqPos.length === 0) {
                    return (
                      <div className="px-2.5 py-4 text-center font-mono-num text-2xs text-[#686F7B]">
                        No open positions
                      </div>
                    );
                  }
                  return (
                    <>
                      {optPos.map((pos) => {
                        const pnl = pos.unrealizedPnlCents ?? 0;
                        const pnlCls = pnl >= 0 ? 'text-[#26A69A]' : 'text-[#D1594D]';
                        const valCents =
                          pos.marketValueCents !== 0
                            ? Math.abs(pos.marketValueCents)
                            : Math.round((pos.markSubCents * pos.quantity * pos.multiplier) / 100);
                        const allocPct = netLiqCents > 0 ? (valCents / netLiqCents) * 100 : null;
                        return (
                          <button
                            key={pos.optionId}
                            type="button"
                            onClick={() => onSelectSymbol(pos.symbol)}
                            title={`Load ${pos.symbol} into focused pod`}
                            className="w-full px-2.5 py-1.5 text-left hover:bg-white/[0.04] transition-colors flex items-center justify-between gap-1.5 min-w-0"
                          >
                            <div className="min-w-0">
                              <div className="font-mono-num text-2xs font-semibold text-[#E8EAEE] truncate">
                                {pos.symbol} {formatStrikeCompact(pos.strikeSubCents)}
                                {pos.optionType === 'call' ? 'C' : 'P'}{' '}
                                <span className="text-[#858C98] font-normal">
                                  {privacyMode ? '··' : `${pos.positionType === 'short' ? '-' : ''}${pos.quantity}x`}
                                </span>
                              </div>
                              <div className="font-mono-num text-[10px] text-[#7A818E]">
                                {pos.expirationDate.slice(5)} · Mk ${formatSubCentsPlain(pos.markSubCents)}
                                {allocPct != null && (
                                  <span
                                    className={
                                      privacyMode
                                        ? ' text-[#7A818E]'
                                        : allocPct >= 40
                                          ? ' text-[#EDA199] font-semibold'
                                          : allocPct >= 25
                                            ? ' text-[#E6C27D] font-semibold'
                                            : ' text-[#9BA1AE]'
                                    }
                                  >
                                    {' '}
                                    · {privacyMode ? '••%' : `${allocPct.toFixed(1)}%`}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="text-right shrink-0 font-mono-num text-2xs">
                              <div className={`font-semibold ${pnlCls}`}>
                                {privacyMode
                                  ? '···'
                                  : `${pnl >= 0 ? '+' : '-'}$${(Math.abs(pnl) / 100).toFixed(0)}`}
                              </div>
                              <div className={`text-[10px] ${pnlCls}`}>
                                {formatPct(pos.unrealizedPnlPct ?? 0, true, 1)}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                      {eqPos.map((pos) => {
                        const pnl = pos.totalPnlCents ?? 0;
                        const pnlCls = pnl >= 0 ? 'text-[#26A69A]' : 'text-[#D1594D]';
                        const allocPct =
                          netLiqCents > 0
                            ? (Math.abs(pos.marketValueCents) / netLiqCents) * 100
                            : null;
                        return (
                          <button
                            key={pos.symbol}
                            type="button"
                            onClick={() => onSelectSymbol(pos.symbol)}
                            title={`Load ${pos.symbol} into focused pod`}
                            className="w-full px-2.5 py-1.5 text-left hover:bg-white/[0.04] transition-colors flex items-center justify-between gap-1.5 min-w-0"
                          >
                            <div className="min-w-0">
                              <div className="font-mono-num text-2xs font-semibold text-[#E8EAEE] truncate">
                                {pos.symbol}{' '}
                                <span className="text-[#858C98] font-normal">
                                  {privacyMode ? '··' : `${pos.quantity} sh`}
                                </span>
                              </div>
                              <div className="font-mono-num text-[10px] text-[#7A818E]">
                                Last ${formatSubCentsPlain(pos.lastPriceSubCents)}
                                {allocPct != null && (
                                  <span
                                    className={
                                      privacyMode
                                        ? ' text-[#7A818E]'
                                        : allocPct >= 40
                                          ? ' text-[#EDA199] font-semibold'
                                          : allocPct >= 25
                                            ? ' text-[#E6C27D] font-semibold'
                                            : ' text-[#9BA1AE]'
                                    }
                                  >
                                    {' '}
                                    · {privacyMode ? '••%' : `${allocPct.toFixed(1)}%`}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="text-right shrink-0 font-mono-num text-2xs">
                              <div className={`font-semibold ${pnlCls}`}>
                                {privacyMode
                                  ? '···'
                                  : `${pnl >= 0 ? '+' : '-'}$${(Math.abs(pnl) / 100).toFixed(0)}`}
                              </div>
                              <div className={`text-[10px] ${pnlCls}`}>
                                {formatPct(pos.totalPnlPct ?? 0, true, 1)}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </>
                  );
                })()}
              </div>
            ) : (
              <>
            {addingTape && onChangeTapeSymbols && (
              <form
                onSubmit={handleAddTapeSymbol}
                className="shrink-0 px-2.5 py-1.5 bg-[#181A1E] border-b border-white/[0.075] flex items-center gap-1.5"
              >
                <input
                  type="text"
                  value={tapeDraft}
                  onChange={(e) => setTapeDraft(e.target.value.toUpperCase())}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setAddingTape(false);
                      setTapeDraft('');
                    }
                  }}
                  placeholder="Add symbol"
                  aria-label="Add Time and Sales symbol"
                  maxLength={12}
                  className="flex-1 min-w-0 h-[20px] px-2 rounded-[4px] bg-[#141517] border border-white/[0.09] font-mono-num text-compact font-semibold text-[#E8EAEE] uppercase focus:outline-none focus:border-[#26A69A]/50"
                />
                <button
                  type="submit"
                  disabled={!tapeDraft.trim()}
                  className="h-[20px] px-2 rounded-[4px] bg-[#163834] hover:bg-[#1D4943] border border-[#26A69A]/45 text-[#A7E6DF] font-display text-2xs font-semibold disabled:opacity-40 whitespace-nowrap"
                >
                  Add
                </button>
              </form>
            )}

            <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll">
              {normalizedTapeSymbols.length === 0 ? (
                <div className="px-2 py-4 text-center font-mono-num text-2xs text-[#686F7B]">
                  No tape symbols configured
                </div>
              ) : (
                normalizedTapeSymbols.map((sym) => {
                  const norm = resolveIndexQuoteSymbol(sym);
                  const prints = tapeBySymbol[sym] ?? tapeBySymbol[norm] ?? EMPTY_TAPE;
                  const fallbackPriceSubCents = resolveUnderlyingSpotSubCents(
                    sym,
                    snapshot?.underlyingQuotes,
                    activeChainSymbol,
                    activeChainPrice,
                    snapshot?.marketPulse,
                  );
                  const fallbackChangePct = pulseByNormSym.get(norm)?.changePct ?? null;

                  return (
                    <MiniTapeMonitor
                      key={sym}
                      symbol={sym}
                      prints={prints}
                      fallbackPriceSubCents={fallbackPriceSubCents}
                      fallbackChangePct={fallbackChangePct}
                      collapsed={Boolean(collapsedTapeMap[sym])}
                      minSize={minSizeBySym[sym] ?? 0}
                      canRemove={Boolean(onChangeTapeSymbols && normalizedTapeSymbols.length > 1)}
                      onToggleCollapse={handleToggleTapeCollapse}
                      onChangeMinSize={handleChangeTapeMinSize}
                      onSelectSymbol={onSelectSymbol}
                      onRemoveSymbol={onChangeTapeSymbols ? handleRemoveTapeSymbol : undefined}
                    />
                  );
                })
              )}
            </div>
              </>
            )}
          </section>
        </div>
      </aside>
    );
  },
);

TosLeftRail.displayName = 'TosLeftRail';
