import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  resolveIndexQuoteSymbol,
  SUBCENTS_PER_DOLLAR,
  WORKING_ORDER_STATE_SET,
  type CockpitSnapshot,
} from '@better-robinhood/shared';
import {
  ArrowRight,
  BookOpen,
  CornerDownLeft,
  Eye,
  EyeOff,
  Keyboard,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  RefreshCw,
  ScrollText,
  Search,
  ShieldCheck,
  Volume2,
  VolumeX,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type { ExecutionSafetyMode } from '../hooks/useHoldAction';
import { TickerLogo } from './TickerLogo';
import type { WorkspaceView } from './TopBar';

export interface CommandPaletteProps {
  open: boolean;
  snapshot: CockpitSnapshot | null;
  workspaceView: WorkspaceView;
  safetyMode: ExecutionSafetyMode;
  soundEnabled: boolean;
  privacyMode?: boolean;
  onClose: () => void;
  onSelectSymbol: (symbol: string) => void;
  onChangeWorkspaceView: (view: WorkspaceView) => void;
  onSetArmed: (mode: ExecutionSafetyMode) => void;
  onCancelAll: () => Promise<void>;
  onRefresh: () => void;
  onToggleSound: () => void;
  onTogglePrivacyMode?: () => void;
  onOpenAuditDrawer: () => void;
  onOpenAuthModal?: () => void;
  onOpenHelpModal: () => void;
  onOpenSpreadBuilder?: () => void;
}

const WATCHLIST_SYMBOLS = ['SPY', 'QQQ', 'NVDA', 'TSLA', 'AAPL', 'IWM'] as const;

const COMMAND_WORDS = new Set([
  'DESK',
  'TOS',
  'GRID',
  'AUDIT',
  'SOUND',
  'MUTE',
  'SAFE',
  'HELP',
  'KEYS',
  'HOTKEY',
  'SPREAD',
  'COMBO',
  'REFRESH',
  'CANCEL',
  'DISARM',
  'PRIVACY',
  'HIDE',
  'SETUP',
  'GUIDE',
  'OAUTH',
  'MASK',
  'STREAMER',
]);

const WORKING_ORDER_STATES = WORKING_ORDER_STATE_SET;

type PaletteSection = 'Tickers' | 'Workspaces' | 'Actions';

interface PaletteItem {
  id: string;
  section: PaletteSection;
  label: string;
  sublabel?: string;
  badge?: {
    text: string;
    tone: 'neutral' | 'green' | 'gold' | 'coral' | 'white';
  };
  priceText?: string;
  shortcut?: string[];
  icon: React.ReactNode;
  keywords: string;
  exactSymbol?: string;
  run: () => void;
}

function getSpotSubCents(snapshot: CockpitSnapshot | null, symbol: string): number | null {
  if (!snapshot) return null;
  const upper = symbol.trim().toUpperCase();
  const canon = resolveIndexQuoteSymbol(upper);
  const fromQuotes = snapshot.underlyingQuotes?.[upper] ?? snapshot.underlyingQuotes?.[canon];
  if (typeof fromQuotes === 'number' && fromQuotes > 0) return fromQuotes;
  if (
    snapshot.activeChain &&
    resolveIndexQuoteSymbol(snapshot.activeChain.symbol) === canon &&
    snapshot.activeChain.underlyingPriceSubCents > 0
  ) {
    return snapshot.activeChain.underlyingPriceSubCents;
  }
  const pulse = snapshot.marketPulse?.find(
    (p) => resolveIndexQuoteSymbol(p.symbol) === canon && p.priceSubCents > 0,
  );
  if (pulse) return pulse.priceSubCents;
  const eq = snapshot.equityPositions.find((p) => p.symbol.toUpperCase() === upper);
  if (eq && eq.lastPriceSubCents > 0) return eq.lastPriceSubCents;
  return null;
}

function formatSpotPrice(subCents: number | null): string | undefined {
  if (subCents === null || subCents <= 0) return undefined;
  return `$${(subCents / SUBCENTS_PER_DOLLAR).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  snapshot,
  workspaceView,
  safetyMode,
  soundEnabled,
  privacyMode = false,
  onClose,
  onSelectSymbol,
  onChangeWorkspaceView,
  onSetArmed,
  onCancelAll,
  onRefresh,
  onToggleSound,
  onTogglePrivacyMode,
  onOpenAuditDrawer,
  onOpenAuthModal,
  onOpenHelpModal,
  onOpenSpreadBuilder,
}) => {
  const [query, setQuery] = useState('');
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery('');
    setActiveItemId(null);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onGlobalKeyDown);
      const prev = prevFocusRef.current;
      if (prev && document.contains(prev)) {
        prev.focus();
      }
      prevFocusRef.current = null;
    };
  }, [open]);

  const activeAccount = useMemo(() => {
    const accounts = snapshot?.accounts ?? [];
    return snapshot?.activeAccountNumber
      ? (accounts.find((a) => a.accountNumber === snapshot.activeAccountNumber) ?? null)
      : null;
  }, [snapshot?.accounts, snapshot?.activeAccountNumber]);
  const isLivePolicy = snapshot?.policy.mode === 'LIVE';
  const isAccountTradable = Boolean(activeAccount?.agenticAllowed);
  const canTradeActiveAccount = isLivePolicy && isAccountTradable;
  const isArmed = canTradeActiveAccount && safetyMode !== 'SAFE';
  const activeSymbol = snapshot?.activeChain?.symbol
    ? resolveIndexQuoteSymbol(snapshot.activeChain.symbol)
    : null;

  const workingOrderCount = useMemo(() => {
    if (!snapshot) return 0;
    const acct = snapshot.activeAccountNumber;
    const optCount = snapshot.brokerOrders.filter(
      (o) =>
        (!acct || o.accountNumber === acct) &&
        WORKING_ORDER_STATES.has(o.state.toLowerCase()) &&
        o.remainingQuantity > 0,
    ).length;
    const eqCount = (snapshot.equityOrders ?? []).filter(
      (o) =>
        (!acct || o.accountNumber === acct) &&
        WORKING_ORDER_STATES.has(o.state.toLowerCase()) &&
        o.remainingQuantity > 0,
    ).length;
    return optCount + eqCount;
  }, [snapshot]);

  const { groupedSections, flatItems } = useMemo(() => {
    const trimmed = query.trim();
    const lower = trimmed.toLowerCase();
    const upper = trimmed.toUpperCase();
    const canonUpper = resolveIndexQuoteSymbol(upper);
    const isTickerQuery = /^[A-Za-z]{1,5}(?:\.[A-Za-z])?$/.test(trimmed);

    // Aggregate held counts per normalized underlying symbol (e.g. SPXW -> SPX)
    const heldCountBySymbol = new Map<string, number>();
    for (const pos of snapshot?.optionPositions ?? []) {
      const sym = resolveIndexQuoteSymbol(pos.symbol);
      if (sym) {
        heldCountBySymbol.set(sym, (heldCountBySymbol.get(sym) ?? 0) + 1);
      }
    }
    for (const eq of snapshot?.equityPositions ?? []) {
      const sym = resolveIndexQuoteSymbol(eq.symbol);
      if (sym) {
        heldCountBySymbol.set(sym, (heldCountBySymbol.get(sym) ?? 0) + 1);
      }
    }

    // Build deduplicated ticker list: pinned watchlist + held symbols + synced Robinhood watchlist
    const tickerSymbols: string[] = [...WATCHLIST_SYMBOLS];
    const knownSet = new Set<string>(WATCHLIST_SYMBOLS);
    for (const sym of heldCountBySymbol.keys()) {
      if (!knownSet.has(sym)) {
        knownSet.add(sym);
        tickerSymbols.push(sym);
      }
    }
    for (const rawSym of snapshot?.watchlistSymbols ?? []) {
      const sym = resolveIndexQuoteSymbol(rawSym);
      if (sym && !knownSet.has(sym)) {
        knownSet.add(sym);
        tickerSymbols.push(sym);
      }
    }

    const tickerItems: PaletteItem[] = [];

    // Custom live ticker entry when query is a valid ticker not already in known list
    if (isTickerQuery && !knownSet.has(canonUpper)) {
      const customSpot = formatSpotPrice(getSpotSubCents(snapshot, canonUpper));
      tickerItems.push({
        id: `ticker-custom-${canonUpper}`,
        section: 'Tickers',
        label: `Load ${canonUpper} Option Chain & Chart`,
        sublabel: 'Jump directly to symbol chain, ATM strikes & hero chart',
        badge: { text: 'CUSTOM', tone: 'white' },
        priceText: customSpot,
        shortcut: ['↵'],
        icon: <TickerLogo symbol={canonUpper} size={15} />,
        keywords: `${canonUpper} ${upper} ticker load chain chart option`,
        exactSymbol: canonUpper,
        run: () => {
          onSelectSymbol(canonUpper);
          onClose();
        },
      });
    }

    for (const sym of tickerSymbols) {
      const heldCount = heldCountBySymbol.get(sym) ?? 0;
      const isCurrent = activeSymbol === sym;
      const spotText = formatSpotPrice(getSpotSubCents(snapshot, sym));
      const watchlistIdx = WATCHLIST_SYMBOLS.indexOf(sym as (typeof WATCHLIST_SYMBOLS)[number]);

      const badge = isCurrent
        ? { text: 'ACTIVE', tone: 'white' as const }
        : heldCount > 0
          ? { text: `HELD · ${heldCount}`, tone: 'green' as const }
          : undefined;

      const sublabel =
        heldCount > 0
          ? `Held position · Load ${sym} option chain & hero chart`
          : `Watchlist · Load ${sym} option chain & hero chart`;

      tickerItems.push({
        id: `ticker-${sym}`,
        section: 'Tickers',
        label: sym,
        sublabel,
        badge,
        priceText: spotText,
        shortcut: watchlistIdx >= 0 ? [String(watchlistIdx + 1)] : undefined,
        icon: <TickerLogo symbol={sym} size={15} />,
        keywords: `${sym} ticker option chain chart ${heldCount > 0 ? 'held position' : 'watchlist'}`,
        exactSymbol: sym,
        run: () => {
          onSelectSymbol(sym);
          onClose();
        },
      });
    }

    const workspaceItems: PaletteItem[] = [
      {
        id: 'ws-desk',
        section: 'Workspaces',
        label: 'Switch to Active Desk',
        sublabel: '3-column workstation: Full-Height Chain + Hero Chart & Holdings + Order Blade',
        badge: workspaceView === 'desk' ? { text: 'CURRENT', tone: 'white' } : undefined,
        shortcut: ['Alt', '1'],
        icon: <LayoutDashboard className="w-4 h-4 text-[#F4F5F7]" />,
        keywords: 'workspace view active desk trade default layout alt+1',
        run: () => {
          onChangeWorkspaceView('desk');
          onClose();
        },
      },
      {
        id: 'ws-tos',
        section: 'Workspaces',
        label: 'Switch to ToS Flexible Grid',
        sublabel: 'ThinkOrSwim Flexible Grid: 9 Timeframes + 3 Active Traders + Tape',
        badge: workspaceView === 'tos' ? { text: 'CURRENT', tone: 'white' } : undefined,
        shortcut: ['Alt', '2'],
        icon: <LayoutGrid className="w-4 h-4 text-[#F4F5F7]" />,
        keywords: 'tos thinkorswim flexible grid active trader ladder charts alt+2',
        run: () => {
          onChangeWorkspaceView('tos');
          onClose();
        },
      },
    ];

    const actionItems: PaletteItem[] = [
      {
        id: 'act-refresh',
        section: 'Actions',
        label: 'Refresh Telemetry',
        sublabel: 'Force immediate portfolio, quotes & chain snapshot sync',
        shortcut: ['R'],
        icon: <RefreshCw className="w-4 h-4 text-[#9BA1AE]" />,
        keywords: 'refresh reload sync telemetry snapshot quotes',
        run: () => {
          onRefresh();
          onClose();
        },
      },
    ];

    if (canTradeActiveAccount) {
      if (isArmed) {
        actionItems.push({
          id: 'act-disarm',
          section: 'Actions',
          label: 'Disarm to SAFE',
          sublabel: 'Return immediately to SAFE 2-step confirmation mode',
          badge: { text: 'SAFE', tone: 'green' },
          icon: <ShieldCheck className="w-4 h-4 text-[#26A69A]" />,
          keywords: 'disarm safe lock 2-step execution safety mode',
          run: () => {
            onSetArmed('SAFE');
            onClose();
          },
        });
      } else {
        actionItems.push(
          {
            id: 'act-arm-hold',
            section: 'Actions',
            label: 'Arm Hold Execution',
            sublabel: 'Enable Hold 160ms tactile dispatch (auto-disarms)',
            badge: { text: 'HOLD 160MS', tone: 'gold' },
            icon: <Zap className="w-4 h-4 text-[#D4A14B]" />,
            keywords: 'arm hold 160ms execution fast trade live trigger',
            run: () => {
              onSetArmed('ARMED_HOLD');
              onClose();
            },
          },
          {
            id: 'act-arm-oneclick',
            section: 'Actions',
            label: 'Arm 1-Click Direct Execution',
            sublabel: 'Enable instant single-click dispatch for active scalping',
            badge: { text: '1-CLICK', tone: 'coral' },
            icon: <Zap className="w-4 h-4 text-[#E06D61]" />,
            keywords: 'arm 1-click one click direct instant execution scalp',
            run: () => {
              onSetArmed('ARMED_ONE_CLICK');
              onClose();
            },
          },
        );
      }
    }

    actionItems.push(
      ...(onTogglePrivacyMode
        ? [
            {
              id: 'act-privacy',
              section: 'Actions' as const,
              label: 'Toggle Privacy Mode',
              sublabel: privacyMode
                ? 'Currently ON — reveal balances, P&L, account IDs & position sizes'
                : 'Currently OFF — mask balances, P&L, account IDs & position sizes for screen sharing',
              badge: {
                text: privacyMode ? 'ON' : 'OFF',
                tone: (privacyMode ? 'green' : 'neutral') as 'green' | 'neutral',
              },
              shortcut: ['Shift', 'P'],
              icon: privacyMode ? (
                <EyeOff className="w-4 h-4 text-[#26A69A]" />
              ) : (
                <Eye className="w-4 h-4 text-[#9BA1AE]" />
              ),
              keywords: 'privacy hide mask streamer incognito blur balances pnl account sizes',
              run: () => {
                onTogglePrivacyMode();
                onClose();
              },
            },
          ]
        : []),
      {
        id: 'act-cancel-all',
        section: 'Actions',
        label: 'Cancel All Working Orders',
        sublabel:
          workingOrderCount > 0
            ? `Immediately cancel ${workingOrderCount} active working order${workingOrderCount === 1 ? '' : 's'}`
            : 'Immediate 1-click safety sweep (0 working orders right now)',
        badge:
          workingOrderCount > 0
            ? { text: `${workingOrderCount} WORKING`, tone: 'coral' }
            : undefined,
        shortcut: ['Shift', 'X'],
        icon: <XCircle className="w-4 h-4 text-[#E06D61]" />,
        keywords: 'cancel all working orders flatten panic emergency kill stop',
        run: () => {
          onClose();
          void onCancelAll().catch(() => {});
        },
      },
      {
        id: 'act-sound',
        section: 'Actions',
        label: 'Toggle Sound Cues',
        sublabel: soundEnabled
          ? 'Currently ON — mute Web Audio fill, disarm & alert cues'
          : 'Currently OFF — enable Web Audio fill, disarm & alert cues',
        badge: { text: soundEnabled ? 'ON' : 'OFF', tone: soundEnabled ? 'green' : 'neutral' },
        icon: soundEnabled ? (
          <Volume2 className="w-4 h-4 text-[#F4F5F7]" />
        ) : (
          <VolumeX className="w-4 h-4 text-[#9BA1AE]" />
        ),
        keywords: 'sound audio cues mute unmute chime volume',
        run: () => {
          onToggleSound();
          onClose();
        },
      },
      {
        id: 'act-audit',
        section: 'Actions',
        label: 'Open Execution Audit Ledger',
        sublabel: 'Inspect broker submissions, fills, cancels & risk guard events',
        icon: <ScrollText className="w-4 h-4 text-[#9BA1AE]" />,
        keywords: 'audit log ledger history fills orders events',
        run: () => {
          onClose();
          onOpenAuditDrawer();
        },
      },
      ...(onOpenAuthModal
        ? [
            {
              id: 'act-setup-guide',
              section: 'Actions' as const,
              label: 'Open Setup Guide & Robinhood Connection',
              sublabel: 'Check local OAuth PKCE status, Agentic account & Day-1 troubleshooting',
              icon: <BookOpen className="w-4 h-4 text-[#26A69A]" />,
              keywords: 'setup guide onboarding connect robinhood oauth mcp agentic troubleshoot',
              run: () => {
                onClose();
                onOpenAuthModal();
              },
            },
          ]
        : []),
      ...(onOpenSpreadBuilder
        ? [
            {
              id: 'act-spread-builder',
              section: 'Actions' as const,
              label: 'Open Multi-Leg Spread Builder',
              sublabel: 'Build verticals, iron condors, straddles & strangles with combo payoff analytics',
              icon: <Layers className="w-4 h-4 text-[#26A69A]" />,
              keywords: 'multi-leg spread builder vertical iron condor straddle strangle butterfly combo payoff',
              run: () => {
                onClose();
                onOpenSpreadBuilder();
              },
            },
          ]
        : []),
      {
        id: 'act-help',
        section: 'Actions',
        label: 'Customize Hotkeys / Keybindings',
        sublabel: 'View, remap, reset, and export/import keyboard shortcuts',
        shortcut: ['?'],
        icon: <Keyboard className="w-4 h-4 text-[#9BA1AE]" />,
        keywords: 'keyboard shortcuts hotkeys keybindings remap customize help cheatsheet keys',
        run: () => {
          onClose();
          onOpenHelpModal();
        },
      },
    );

    const matchesQuery = (item: PaletteItem): boolean => {
      if (!lower) return true;
      if (item.id.startsWith('ticker-custom-')) return true;
      const haystack = `${item.label} ${item.sublabel ?? ''} ${item.keywords}`.toLowerCase();
      return haystack.includes(lower);
    };

    const filteredTickers = tickerItems.filter(matchesQuery).sort((a, b) => {
      if (!lower) return 0;
      const aRank = a.exactSymbol === canonUpper ? 2 : a.exactSymbol?.startsWith(canonUpper) ? 1 : 0;
      const bRank = b.exactSymbol === canonUpper ? 2 : b.exactSymbol?.startsWith(canonUpper) ? 1 : 0;
      return bRank - aRank;
    });
    const filteredWorkspaces = workspaceItems.filter(matchesQuery);
    const filteredActions = actionItems.filter(matchesQuery);

    // Rank any matching command/workspace prefix or keyword ABOVE custom fallback ticker
    // unless the user typed an exact known watchlist/held ticker symbol!
    const hasExactKnownTicker = knownSet.has(canonUpper);
    const hasOnlyFallbackTicker =
      filteredTickers.length === 0 ||
      filteredTickers.every((t) => t.id.startsWith('ticker-custom-'));
    const preferCommandsFirst =
      Boolean(lower) &&
      !hasExactKnownTicker &&
      (hasOnlyFallbackTicker || COMMAND_WORDS.has(upper)) &&
      (filteredWorkspaces.length > 0 || filteredActions.length > 0);

    const sectionOrder: Array<{ section: PaletteSection; list: PaletteItem[] }> = preferCommandsFirst
      ? [
          { section: 'Workspaces', list: filteredWorkspaces },
          { section: 'Actions', list: filteredActions },
          { section: 'Tickers', list: filteredTickers },
        ]
      : [
          { section: 'Tickers', list: filteredTickers },
          { section: 'Workspaces', list: filteredWorkspaces },
          { section: 'Actions', list: filteredActions },
        ];

    const sections: Array<{
      section: PaletteSection;
      entries: Array<{ item: PaletteItem; flatIdx: number }>;
    }> = [];
    const flattened: PaletteItem[] = [];

    for (const { section, list } of sectionOrder) {
      if (list.length === 0) continue;
      const entries = list.map((item) => {
        const flatIdx = flattened.length;
        flattened.push(item);
        return { item, flatIdx };
      });
      sections.push({ section, entries });
    }

    return { groupedSections: sections, flatItems: flattened };
  }, [
    query,
    snapshot,
    activeSymbol,
    workspaceView,
    canTradeActiveAccount,
    isArmed,
    workingOrderCount,
    soundEnabled,
    privacyMode,
    onSelectSymbol,
    onChangeWorkspaceView,
    onSetArmed,
    onCancelAll,
    onRefresh,
    onToggleSound,
    onTogglePrivacyMode,
    onOpenAuditDrawer,
    onOpenAuthModal,
    onOpenHelpModal,
    onOpenSpreadBuilder,
    onClose,
  ]);

  // Reset highlight to first result whenever query changes
  useEffect(() => {
    setActiveItemId(null);
  }, [query]);

  // Track highlight by stable item ID so background state updates (e.g. auto-disarm) never shift selection!
  const resolvedIndex = useMemo(() => {
    if (flatItems.length === 0) return -1;
    if (activeItemId) {
      const idx = flatItems.findIndex((i) => i.id === activeItemId);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [flatItems, activeItemId]);
  const activeItem = resolvedIndex >= 0 ? (flatItems[resolvedIndex] ?? null) : null;

  // Keep highlighted row visible during keyboard traversal
  useEffect(() => {
    if (!open || !activeItem) return;
    const el = itemRefs.current.get(activeItem.id);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [open, activeItem]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (flatItems.length > 0) {
        const nextIdx = (resolvedIndex + 1) % flatItems.length;
        setActiveItemId(flatItems[nextIdx]?.id ?? null);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (flatItems.length > 0) {
        const nextIdx = (resolvedIndex - 1 + flatItems.length) % flatItems.length;
        setActiveItemId(flatItems[nextIdx]?.id ?? null);
      }
      return;
    }
    if (e.key === 'Home' && (query.length === 0 || e.target !== inputRef.current)) {
      e.preventDefault();
      setActiveItemId(flatItems[0]?.id ?? null);
      return;
    }
    if (e.key === 'End' && (query.length === 0 || e.target !== inputRef.current)) {
      e.preventDefault();
      if (flatItems.length > 0) setActiveItemId(flatItems[flatItems.length - 1]?.id ?? null);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (activeItem) {
        activeItem.run();
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-start justify-center pt-[11vh] px-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        data-testid="command-palette"
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
        className="palette-enter w-full max-w-[560px] rounded-[6px] cockpit-elevated border border-white/[0.08] shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Search Input Header */}
        <div className="px-4 py-3 border-b border-white/[0.075] bg-[#181A1E] flex items-center gap-2.5">
          <Search className="w-4 h-4 text-[#9BA1AE] shrink-0" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-listbox"
            aria-activedescendant={activeItem ? `palette-opt-${activeItem.id}` : undefined}
            aria-label="Search tickers or commands"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to ticker (e.g. SPY, QQQ, PLTR) or run command…"
            className="flex-1 min-w-0 bg-transparent text-sm text-[#F4F5F7] placeholder:text-[#7A8190] focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              aria-label="Clear search"
              className="p-1 rounded-md text-[#9BA1AE] hover:text-[#F4F5F7] hover:bg-white/[0.07]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          <kbd className="kbd-cap shrink-0">ESC</kbd>
        </div>

        {/* Filtered Results List */}
        <div
          id="command-palette-listbox"
          role="listbox"
          aria-label="Command palette results"
          className="max-h-[420px] overflow-y-auto cockpit-scroll py-2 bg-[#141517]"
        >
          {flatItems.length === 0 ? (
            <div className="px-5 py-10 text-center">
              <div className="text-xs font-medium text-[#9BA1AE]">
                No matching commands or tickers for &ldquo;{query.trim()}&rdquo;
              </div>
              <div className="text-data text-[#7A8190] mt-1">
                Try a ticker symbol like SPY, NVDA, PLTR or an action like Refresh, Arm, or Audit.
              </div>
            </div>
          ) : (
            groupedSections.map(({ section, entries }) => (
              <div key={section} className="mb-1.5 last:mb-0">
                <div className="px-4 py-1 text-compact font-display font-semibold uppercase tracking-[0.08em] text-[#7A8190]">
                  {section}
                </div>
                <div className="px-2 space-y-0.5">
                  {entries.map(({ item }) => {
                    const selected = activeItem?.id === item.id;
                    const badgeClass =
                      item.badge?.tone === 'green'
                        ? 'bg-[#26A69A]/14 text-[#4DC4B8] border-[#26A69A]/35'
                        : item.badge?.tone === 'gold'
                          ? 'bg-[#D4A14B]/14 text-[#D4A14B] border-[#D4A14B]/35'
                          : item.badge?.tone === 'coral'
                            ? 'bg-[#D1594D]/15 text-[#E06D61] border-[#D1594D]/40'
                            : item.badge?.tone === 'white'
                              ? 'bg-[#F4F5F7] text-[#141517] border-[#F4F5F7] font-semibold'
                              : 'bg-white/[0.06] text-[#9BA1AE] border-white/[0.08]';

                    return (
                      <button
                        key={item.id}
                        id={`palette-opt-${item.id}`}
                        ref={(node) => {
                          if (node) itemRefs.current.set(item.id, node);
                          else itemRefs.current.delete(item.id);
                        }}
                        type="button"
                        tabIndex={-1}
                        role="option"
                        aria-selected={selected}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setActiveItemId(item.id)}
                        onClick={() => item.run()}
                        className={`w-full px-2.5 py-2 rounded-[6px] flex items-center justify-between gap-3 text-left ${
                          selected
                            ? 'bg-white/[0.09] text-[#F4F5F7] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.12)]'
                            : 'text-[#9BA1AE] hover:bg-white/[0.04]'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="w-6 h-6 flex items-center justify-center shrink-0">
                            {item.icon}
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className={`text-xs font-display truncate ${
                                  selected ? 'font-semibold text-[#F4F5F7]' : 'font-medium text-[#F4F5F7]'
                                }`}
                              >
                                {item.label}
                              </span>
                              {item.badge && (
                                <span
                                  className={`text-compact font-mono-num px-1.5 py-px rounded border leading-tight shrink-0 ${badgeClass}`}
                                >
                                  {item.badge.text}
                                </span>
                              )}
                            </div>
                            {item.sublabel && (
                              <div className="text-data text-[#7A8190] truncate mt-0.5">
                                {item.sublabel}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {item.priceText && (
                            <span className="font-mono-num text-xs font-semibold text-[#F4F5F7]">
                              {item.priceText}
                            </span>
                          )}
                          {item.shortcut && item.shortcut.length > 0 && (
                            <span className="flex items-center gap-1">
                              {item.shortcut.map((keyLabel) => (
                                <kbd key={keyLabel} className="kbd-cap">
                                  {keyLabel}
                                </kbd>
                              ))}
                            </span>
                          )}
                          {selected && (
                            <ArrowRight
                              className="w-3.5 h-3.5 text-[#F4F5F7] shrink-0"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Flat Matte Footer Hints */}
        <div className="px-4 py-2 border-t border-white/[0.075] bg-[#181A1E] flex items-center justify-between text-data text-[#7A8190]">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd-cap">↑</kbd>
              <kbd className="kbd-cap">↓</kbd>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd-cap inline-flex items-center">
                <CornerDownLeft className="w-2.5 h-2.5" />
              </kbd>
              <span>Run</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd-cap">⌘K</kbd>
              <span>Toggle</span>
            </span>
          </div>
          <span className="font-mono-num text-[#7A8190]">
            {flatItems.length} {flatItems.length === 1 ? 'result' : 'results'}
          </span>
        </div>
      </div>
    </div>
  );
};
