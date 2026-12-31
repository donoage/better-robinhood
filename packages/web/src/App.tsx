import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeSideFavorableMidSubCents,
  CONTRACT_LOCKING_STATES,
  DEFAULT_RISK_POLICY,
  EQUITY_MIN_TICKS,
  isTightOneTickSpread,
  resolveIndexQuoteSymbol,
  roundToTick,
  SUBCENTS_PER_DOLLAR,
  WORKING_ORDER_STATE_SET,
  type BrokerOrder,
  type ChainSnapshot,
  type CockpitSnapshot,
  type EquityBrokerOrder,
  type EquityOrderIntentInput,
  type EquityPosition,
  type LocalOrderRecord,
  type OptionAction,
  type OptionContractQuote,
  type OptionPosition,
  type OrderExecutionType,
  type OrderState,
  type PriceTrigger,
  type RiskPolicy,
} from '@better-robinhood/shared';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { BetterRobinhoodMark } from './components/BrandMark';
import { BootSplash } from './components/BootSplash';
import { computeBootReadiness } from './lib/bootReadiness';
import { ApiError, cockpitApi } from './api/client';
import {
  decideChainLoadFailureAction,
  isIncomingChainRadiusSatisfied,
} from './lib/chainSyncHelpers';
import { ChainPanel } from './components/ChainPanel';
import type { EquityTicketHandle } from './components/EquityTicket';
import {
  HoldingsPanel,
  type HoldingsTab,
  type RowFlashEntry,
  type RowFlashKind,
} from './components/HoldingsPanel';
import { ToastStack, type ToastItem } from './components/ToastStack';
import { DesktopUpdateBanner } from './components/DesktopUpdateBanner';
import { useDesktopUpdate } from './hooks/useDesktopUpdate';
import {
  QuickTicket,
  SMART_FALLBACK_MKT_STORAGE_KEY,
  SMART_FAST_PACE_STORAGE_KEY,
  type QuickTicketHandle,
} from './components/QuickTicket';
import {
  getVisibleStrikes,
  type LoadedTicketSelection,
  type StrikeRadius,
} from './components/StrikeLadder';
import { TopBar, type FreshnessStore, type ThemeMode, type WorkspaceView } from './components/TopBar';
import {
  mergeFresherQuotesIntoIncomingSnapshot,
  useCockpitWebSocket,
} from './hooks/useCockpitWebSocket';
import { useOrderActions } from './hooks/useOrderActions';
import type { ExecutionSafetyMode } from './hooks/useHoldAction';
import { useHotkeys } from './hooks/useHotkeys';
import type { NormalizedTimeframeId } from './lib/chartTimeframes';
import { loadHotkeyOverrides, type HotkeyOverrides } from './lib/hotkeyConfig';
import {
  captureCurrentWorkspaceLayout,
  type WorkspacePreset,
} from './lib/workspacePresets';
import {
  DEFAULT_DESK_CHART_PCT,
  DESK_CHAIN_WIDTH_STORAGE_KEY,
  DESK_CHART_SPLIT_STORAGE_KEY,
  DESK_TICKET_WIDTH_STORAGE_KEY,
  LEFT_PANE_VIEW_STORAGE_KEY,
  readBoolStorage,
  usePreferencesSync,
  writeBoolStorage,
  type HydrateLoadChainParams,
} from './hooks/usePreferencesSync';
import { buildHeldQtyByOptionId, rehydrateChainHeldQty } from './state/quoteDelta';
import {
  PRIVACY_MASK_QTY,
  PRIVACY_MODE_STORAGE_KEY,
  PrivacyModeProvider,
} from './state/privacyMode';
import { formatStrikeCompact, generateUuidV4 } from './utils/format';
import { soundEngine } from './utils/soundEngine';

const MultiChartGrid = React.lazy(() => import('./components/MultiChartGrid'));
const TosWorkspace = React.lazy(() =>
  import('./components/TosWorkspace').then((m) => ({ default: m.TosWorkspace })),
);
const CommandPalette = React.lazy(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })),
);
const OAuthModal = React.lazy(() =>
  import('./components/ModalsAndDrawers').then((m) => ({ default: m.OAuthModal })),
);
const AuditLogDrawer = React.lazy(() =>
  import('./components/ModalsAndDrawers').then((m) => ({ default: m.AuditLogDrawer })),
);
const HotkeyManagerModal = React.lazy(() =>
  import('./components/HotkeyManagerModal').then((m) => ({ default: m.HotkeyManagerModal })),
);
const SpreadBuilderModal = React.lazy(() =>
  import('./components/SpreadBuilderModal').then((m) => ({ default: m.SpreadBuilderModal })),
);
const PriceTriggerPopover = React.lazy(() =>
  import('./components/PriceTriggerPopover').then((m) => ({ default: m.PriceTriggerPopover })),
);
const RollPositionModal = React.lazy(() =>
  import('./components/RollPositionModal').then((m) => ({ default: m.RollPositionModal })),
);
const loadTradeLadder = () => import('./components/TradeLadder');
const preloadTradeLadder = () => {
  void loadTradeLadder().catch(() => {});
};
const createLazyTradeLadder = () =>
  React.lazy(() => loadTradeLadder().then((m) => ({ default: m.TradeLadder })));
const EquityTicket = React.lazy(() =>
  import('./components/EquityTicket').then((m) => ({ default: m.EquityTicket })),
);

export function formatStagedEquityLimitPrice(limitPriceDollars: number): string | null {
  if (!Number.isFinite(limitPriceDollars) || limitPriceDollars <= 0) return null;
  const rawSubCents = Math.round(limitPriceDollars * SUBCENTS_PER_DOLLAR);
  if (rawSubCents <= 0) return null;
  const roundedSub = roundToTick(rawSubCents, EQUITY_MIN_TICKS, 'nearest');
  if (roundedSub <= 0) return null;
  return (roundedSub / SUBCENTS_PER_DOLLAR).toFixed(
    roundedSub < SUBCENTS_PER_DOLLAR ? 4 : 2,
  );
}

export function resolvePrimarySubmitTicketHandle<
  T extends { triggerPrimarySubmit: () => void },
>(params: {
  deskTicketMode: 'option' | 'equity';
  optionTicket: T | null;
  equityTicket: T | null;
}): T | null {
  if (params.deskTicketMode === 'equity') {
    return params.equityTicket ?? params.optionTicket;
  }
  return params.optionTicket ?? params.equityTicket;
}

export interface StagedEquityTicketProgress {
  sideAndSizingTriggered: boolean;
  limitClicked: boolean;
}

export function applyStagedLimitToEquityTicketHost(
  host: ParentNode,
  opts: {
    symbol: string;
    limitPriceDollars: number;
    side?: 'buy' | 'sell';
    progress?: StagedEquityTicketProgress;
  },
): boolean {
  const ticketRoot = host.querySelector<HTMLElement>('[data-equity-ticket="true"]');
  if (!ticketRoot) return false;

  const targetPriceText = formatStagedEquityLimitPrice(opts.limitPriceDollars);
  if (!targetPriceText) return true;

  const progress = opts.progress ?? { sideAndSizingTriggered: false, limitClicked: false };
  const buttons = Array.from(ticketRoot.querySelectorAll<HTMLButtonElement>('button'));
  const findButton = (label: string) =>
    buttons.find((btn) => btn.textContent?.trim() === label);

  if (!progress.sideAndSizingTriggered) {
    const symUpper = opts.symbol.trim().toUpperCase();
    if (opts.side) {
      const sideLabel = opts.side === 'buy' ? `Buy ${symUpper}` : `Sell ${symUpper}`;
      findButton(sideLabel)?.click();
    }
    findButton('Shares')?.click();
    progress.sideAndSizingTriggered = true;
  }

  if (!progress.limitClicked) {
    const limitBtn = findButton('Limit');
    if (!limitBtn || limitBtn.disabled) {
      // Wait for React to commit sizingMode='shares' and enable the Limit button
      return false;
    }
    limitBtn.click();
    progress.limitClicked = true;
  }

  const limitInput = ticketRoot.querySelector<HTMLInputElement>(
    'input[aria-label="Equity limit price"]',
  );
  if (!limitInput) return false;

  if (limitInput.value !== targetPriceText) {
    const nativeSetter =
      typeof HTMLInputElement !== 'undefined'
        ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        : undefined;
    if (nativeSetter) {
      nativeSetter.call(limitInput, targetPriceText);
    } else {
      limitInput.value = targetPriceText;
    }
    limitInput.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return true;
}

interface ChartDrawerEquityTicketProps {
  ticketRef: React.RefObject<EquityTicketHandle | null>;
  snapshot: CockpitSnapshot | null;
  symbol: string;
  spotSubCents: number;
  position: EquityPosition | null;
  safetyMode: ExecutionSafetyMode;
  isFrozenQuotes: boolean;
  isLiveMode: boolean;
  limitPriceDollars?: number;
  side?: 'buy' | 'sell';
  requestSeq?: number;
  onSubmitEquityOrder: (refId: string, intent: EquityOrderIntentInput) => Promise<boolean>;
  onToggleTradingMode: (nextMode: 'READ_ONLY' | 'LIVE') => Promise<void>;
}

const ChartDrawerEquityTicket: React.FC<ChartDrawerEquityTicketProps> = ({
  ticketRef,
  snapshot,
  symbol,
  spotSubCents,
  position,
  safetyMode,
  isFrozenQuotes,
  isLiveMode,
  limitPriceDollars,
  side,
  requestSeq,
  onSubmitEquityOrder,
  onToggleTradingMode,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const lastAppliedRef = useRef<{ seqKey: string; appliedWithSpot: boolean } | null>(null);
  const hasSpot = spotSubCents > 0;

  useEffect(() => {
    if (limitPriceDollars == null || !Number.isFinite(limitPriceDollars) || limitPriceDollars <= 0) {
      return;
    }
    const host = hostRef.current;
    if (!host) return;
    const seqKey = `${symbol.trim().toUpperCase()}:${requestSeq ?? 0}:${limitPriceDollars}:${side ?? ''}`;
    if (
      lastAppliedRef.current?.seqKey === seqKey &&
      (lastAppliedRef.current.appliedWithSpot || !hasSpot)
    ) {
      return;
    }

    const isLateSpotReseed =
      lastAppliedRef.current?.seqKey === seqKey &&
      !lastAppliedRef.current.appliedWithSpot &&
      hasSpot;

    const progress: StagedEquityTicketProgress = {
      sideAndSizingTriggered: false,
      limitClicked: false,
    };
    let observer: MutationObserver | null = null;
    let rafId: number | null = null;
    let disposed = false;

    const tryApply = () => {
      if (disposed) return true;
      const done = applyStagedLimitToEquityTicketHost(host, {
        symbol,
        limitPriceDollars,
        side,
        progress,
      });
      if (done) {
        lastAppliedRef.current = { seqKey, appliedWithSpot: hasSpot };
      }
      return done;
    };

    const startApply = () => {
      if (disposed || tryApply()) return;
      if (typeof MutationObserver === 'undefined') return;
      observer = new MutationObserver(() => {
        if (tryApply()) {
          observer?.disconnect();
          observer = null;
        }
      });
      observer.observe(host, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled'],
      });
    };

    if (isLateSpotReseed && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      // Child EquityTicket's spot-seed useEffect queues setState in this flush; wait until after React commits it
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        startApply();
      });
    } else {
      startApply();
    }

    return () => {
      disposed = true;
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      observer?.disconnect();
    };
  }, [symbol, limitPriceDollars, side, requestSeq, hasSpot]);

  return (
    <div ref={hostRef} className="h-full">
      <Suspense
        fallback={
          <div className="h-full flex items-center justify-center text-xs font-mono-num text-[#9BA1AE]">
            Loading Shares Ticket…
          </div>
        }
      >
        <EquityTicket
          ref={ticketRef}
          snapshot={snapshot}
          symbol={symbol}
          spotSubCents={spotSubCents}
          position={position}
          safetyMode={safetyMode}
          isFrozenQuotes={isFrozenQuotes}
          isLiveMode={isLiveMode}
          onSubmitEquityOrder={onSubmitEquityOrder}
          onToggleTradingMode={onToggleTradingMode}
        />
      </Suspense>
    </div>
  );
};
const FlattenAllModal = React.lazy(() =>
  import('./components/FlattenAllModal').then((m) => ({ default: m.FlattenAllModal })),
);
const ChartWorkspace = React.lazy(() =>
  import('./components/ChartWorkspace').then((m) => ({ default: m.ChartWorkspace })),
);

class LazyBladeErrorBoundary extends React.Component<
  {
    onFallbackToChain: () => void;
    onRetry: () => void;
    title?: string;
    fallbackLabel?: string;
    children: React.ReactNode;
  },
  { hasError: boolean }
> {
  override state = { hasError: false };
  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }
  override componentDidCatch(): void {
    // Keep live cockpit mounted if a lazy chunk fails to load
  }
  override render() {
    if (this.state.hasError) {
      return (
        <div className="h-full w-full rounded-xl cockpit-panel flex flex-col items-center justify-center gap-2 p-4 text-center">
          <span className="text-xs font-medium text-[#FFA9A3]">
            {this.props.title ?? 'Price Ladder failed to load.'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false });
                this.props.onRetry();
              }}
              className="px-2.5 py-1 rounded bg-white/[0.12] hover:bg-white/[0.2] text-xs font-semibold text-[#F4F5F7] transition-colors"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false });
                this.props.onFallbackToChain();
              }}
              className="px-2.5 py-1 rounded bg-white/[0.08] hover:bg-white/[0.16] text-xs font-semibold text-[#D2D6DF] transition-colors"
            >
              {this.props.fallbackLabel ?? 'Switch to Chain'}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const THEME_STORAGE_KEY = 'rh_cockpit_theme_v1';
const EMPTY_OPTION_POSITIONS: readonly OptionPosition[] = [];
const EMPTY_EQUITY_POSITIONS: readonly EquityPosition[] = [];
const EMPTY_EQUITY_ORDERS: readonly EquityBrokerOrder[] = [];
const EMPTY_PRICE_TRIGGERS: readonly PriceTrigger[] = [];
const EMPTY_BROKER_ORDERS: readonly BrokerOrder[] = [];

const WORKING_STATES = WORKING_ORDER_STATE_SET;

const FLATTEN_BLOCKING_STATES: ReadonlySet<OrderState> = new Set([
  'SUBMITTING',
  'RECONCILING',
  'NEEDS_MANUAL_INTERVENTION',
]);

function normalizeIndexSymbol(symbol: string | null | undefined): string {
  if (!symbol) return '';
  return resolveIndexQuoteSymbol(symbol);
}

function isEditableElement(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

const CHAIN_CACHE_MAX_ENTRIES = 24;
const CHAIN_CACHE_TTL_MS = 60_000;

interface CachedChainEntry {
  chain: ChainSnapshot;
  cachedAtMs: number;
  radius: StrikeRadius;
}

function chainCacheKey(symbol: string, expiration: string | undefined, radius: StrikeRadius): string {
  return `${normalizeIndexSymbol(symbol)}|${expiration ?? 'DEFAULT'}|${radius}`;
}

const STRIKE_RADIUS_TIERS: readonly StrikeRadius[] = [6, 12, 20, 50];

function isChainExpirationConsistent(c: ChainSnapshot): boolean {
  if (!c.selectedExpiration) return false;
  for (const row of c.strikes) {
    if (row.call?.expirationDate && row.call.expirationDate !== c.selectedExpiration) {
      return false;
    }
    if (row.put?.expirationDate && row.put.expirationDate !== c.selectedExpiration) {
      return false;
    }
  }
  return true;
}

/**
 * Exact deadline hook for FROZEN quotes — zero 1Hz polling / re-render storm!
 * Sets a single setTimeout for the exact millisecond quotes become frozen.
 */
function useFrozenDeadline(lastPollSuccessMs: number, frozenMs: number): boolean {
  const [isFrozen, setIsFrozen] = useState<boolean>(() => {
    if (lastPollSuccessMs <= 0) return false;
    return Date.now() - lastPollSuccessMs >= frozenMs;
  });

  useEffect(() => {
    if (lastPollSuccessMs <= 0) {
      setIsFrozen(false);
      return;
    }
    const remainingMs = lastPollSuccessMs + frozenMs - Date.now();
    if (remainingMs <= 0) {
      setIsFrozen(true);
      return;
    }
    setIsFrozen(false);
    const timer = setTimeout(() => setIsFrozen(true), remainingMs);
    return () => clearTimeout(timer);
  }, [lastPollSuccessMs, frozenMs]);

  return isFrozen;
}

/**
 * Exact deadline hook for rate-limit backoff banner — zero 1Hz polling!
 */
function useDeadlineActive(untilMs: number | null | undefined): boolean {
  const [active, setActive] = useState<boolean>(() => Boolean(untilMs && untilMs > Date.now()));

  useEffect(() => {
    if (!untilMs) {
      setActive(false);
      return;
    }
    const remainingMs = untilMs - Date.now();
    if (remainingMs <= 0) {
      setActive(false);
      return;
    }
    setActive(true);
    const timer = setTimeout(() => setActive(false), remainingMs);
    return () => clearTimeout(timer);
  }, [untilMs]);

  return active;
}

export const App: React.FC = () => {
  const [authState, setAuthState] = useState<'loading' | 'authenticated' | 'unauthorized'>('loading');
  const [authError, setAuthError] = useState<string | null>(null);
  const [accessTokenEnabled, setAccessTokenEnabled] = useState<boolean>(false);
  const [accessTokenDraft, setAccessTokenDraft] = useState<string>('');
  const [unlockingToken, setUnlockingToken] = useState<boolean>(false);
  const [snapshot, setSnapshot] = useState<CockpitSnapshot | null>(null);
  const [initialChartReady, setInitialChartReady] = useState(false);
  const handleInitialChartReady = useCallback(() => setInitialChartReady(true), []);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isChainLoading, setIsChainLoading] = useState(false);
  const isChainLoadingRef = useRef<boolean>(isChainLoading);
  isChainLoadingRef.current = isChainLoading;
  const [pendingSymbol, setPendingSymbol] = useState<string | null>(null);
  const [pendingExpiration, setPendingExpiration] = useState<string | null>(null);
  const [switchingAccountNumber, setSwitchingAccountNumber] = useState<string | null>(null);
  const [isCancellingAll, setIsCancellingAll] = useState(false);
  const [isFlatteningAll, setIsFlatteningAll] = useState(false);
  const [flatteningOptionIds, setFlatteningOptionIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // Safety & ARMED state (always starts in SAFE!)
  const [safetyMode, setSafetyMode] = useState<ExecutionSafetyMode>('SAFE');
  const [armedExpiresAtMs, setArmedExpiresAtMs] = useState<number>(0);
  const [armedTotalSec, setArmedTotalSec] = useState<number>(600);
  const [directFireEnabled, setDirectFireEnabled] = useState<boolean>(false);

  // Audio cue toggle
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => soundEngine.isEnabled());

  // Streamer / screenshot Privacy Mode (masks balances, P&L dollars, account IDs & position sizes)
  const [privacyMode, setPrivacyMode] = useState<boolean>(() =>
    readBoolStorage(PRIVACY_MODE_STORAGE_KEY),
  );
  const privacyModeRef = useRef<boolean>(privacyMode);
  privacyModeRef.current = privacyMode;

  // OpenMarket theme mode ('dark' charcoal #141517 vs 'paper' warm light #F6F3EB)
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'paper' || saved === 'dark') return saved;
    } catch {
      // ignore storage errors
    }
    return 'dark';
  });
  const themeModeRef = useRef<ThemeMode>(themeMode);
  themeModeRef.current = themeMode;

  useEffect(() => {
    document.documentElement.dataset.theme = themeMode;
    const themeColor = themeMode === 'paper' ? '#F6F3EB' : '#141517';
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.content = themeColor;
  }, [themeMode]);

  const handleToggleTheme = useCallback(() => {
    const next: ThemeMode = themeModeRef.current === 'dark' ? 'paper' : 'dark';
    setThemeMode(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  // Workspace view mode (3-column Active Desk is default!)
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>('desk');
  const workspaceViewRef = useRef<WorkspaceView>(workspaceView);
  workspaceViewRef.current = workspaceView;
  const [leftPaneView, setLeftPaneView] = useState<'chain' | 'ladder'>(() => {
    try {
      const saved = window.localStorage.getItem(LEFT_PANE_VIEW_STORAGE_KEY);
      if (saved === 'ladder' || saved === 'chain') return saved;
      // Migrate previous orderBladeView='ladder' preference directly into the Left Pane
      if (window.localStorage.getItem('rh_cockpit_order_blade_view_v1') === 'ladder') {
        return 'ladder';
      }
    } catch {
      // ignore storage errors
    }
    return 'chain';
  });
  const [hasMountedLadder, setHasMountedLadder] = useState<boolean>(
    () => leftPaneView === 'ladder',
  );
  const [ladderRetryNonce, setLadderRetryNonce] = useState<number>(0);
  const LazyTradeLadder = useMemo(() => {
    void ladderRetryNonce;
    return createLazyTradeLadder();
  }, [ladderRetryNonce]);
  useEffect(() => {
    if (leftPaneView === 'ladder') {
      setHasMountedLadder(true);
    }
  }, [leftPaneView]);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState<boolean>(false);
  const [deskChartPct, setDeskChartPct] = useState<number>(() => {
    try {
      const raw = Number(window.localStorage.getItem(DESK_CHART_SPLIT_STORAGE_KEY));
      if (Number.isFinite(raw) && raw >= 24 && raw <= 76) return raw;
    } catch {
      // ignore storage errors
    }
    return DEFAULT_DESK_CHART_PCT;
  });
  const [deskChainWidthPx, setDeskChainWidthPx] = useState<number | null>(() => {
    try {
      const raw = window.localStorage.getItem(DESK_CHAIN_WIDTH_STORAGE_KEY);
      if (!raw) return null;
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 452 && n <= 760) return Math.round(n);
    } catch {
      // ignore storage errors
    }
    return null;
  });
  const [deskTicketWidthPx, setDeskTicketWidthPx] = useState<number | null>(() => {
    try {
      const raw = window.localStorage.getItem(DESK_TICKET_WIDTH_STORAGE_KEY);
      if (!raw) return null;
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 280 && n <= 520) return Math.round(n);
    } catch {
      // ignore storage errors
    }
    return null;
  });
  const [isDraggingSplit, setIsDraggingSplit] = useState<boolean>(false);
  const [isDraggingChainWidth, setIsDraggingChainWidth] = useState<boolean>(false);
  const [isDraggingTicketWidth, setIsDraggingTicketWidth] = useState<boolean>(false);
  const [chartFocusRequest, setChartFocusRequest] = useState<{ symbol: string; seq: number } | null>(
    null,
  );
  const [chartTriggerTarget, setChartTriggerTarget] = useState<{
    optionId: string;
    targetSubCents: number | null;
  } | null>(null);
  const chartFocusSeqRef = useRef<number>(0);
  const deskMainRef = useRef<HTMLElement | null>(null);
  const deskLeftPaneRef = useRef<HTMLDivElement | null>(null);
  const deskRightWorkAreaRef = useRef<HTMLDivElement | null>(null);
  const deskCenterRef = useRef<HTMLDivElement | null>(null);
  const deskTicketPaneRef = useRef<HTMLDivElement | null>(null);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const [previewRefreshNonce, setPreviewRefreshNonce] = useState<number>(0);

  // Persisted SMART chase preferences (shared across QuickTicket, Direct Ladder Fire & Quick Exit)
  const [smartFastPace, setSmartFastPace] = useState<boolean>(() =>
    readBoolStorage(SMART_FAST_PACE_STORAGE_KEY),
  );
  const [smartFallbackToMarket, setSmartFallbackToMarket] = useState<boolean>(() =>
    readBoolStorage(SMART_FALLBACK_MKT_STORAGE_KEY),
  );

  // Responsive <1100px half-screen tab
  const [compactTab, setCompactTab] = useState<'holdings' | 'chain' | 'order'>('holdings');

  // Chain & Quick Ticket state (default ±12 = 25 strikes around ATM!)
  const [strikeRadius, setStrikeRadius] = useState<StrikeRadius>(12);
  const [focusedStrikeIndex, setFocusedStrikeIndex] = useState<number>(0);
  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null);
  const [selectedQuoteFallback, setSelectedQuoteFallback] = useState<OptionContractQuote | null>(null);
  const [ticketAction, setTicketAction] = useState<OptionAction>('BTO');
  const [orderType, setOrderType] = useState<OrderExecutionType>('smart_chase');
  const [ticketLimitSubCents, setTicketLimitSubCents] = useState<number>(10_000);
  const [ticketQty, setTicketQty] = useState<number>(1);

  // Optimistic mutation & row shockwave states
  const [rowFlashByOptionId, setRowFlashByOptionId] = useState<Record<string, RowFlashEntry>>({});
  const [pendingCancels, setPendingCancels] = useState<Set<string>>(() => new Set());
  const [pendingWalks, setPendingWalks] = useState<Map<string, number>>(() => new Map());
  const optimisticOrdersRef = useRef<Map<string, LocalOrderRecord>>(new Map());
  const pendingCancelInFlightRef = useRef<Set<string>>(new Set());
  const pendingWalkInFlightRef = useRef<Set<string>>(new Set());

  // Modals, drawers, toasts
  const [oauthModalOpen, setOauthModalOpen] = useState(false);
  const [oauthDismissedOnce, setOauthDismissedOnce] = useState(false);
  const [auditDrawerOpen, setAuditDrawerOpen] = useState(false);
  const [helpModalOpen, setHelpModalOpen] = useState(false);
  const [spreadBuilderOpen, setSpreadBuilderOpen] = useState(false);
  const [flattenAllModalOpen, setFlattenAllModalOpen] = useState(false);
  const [hotkeyOverrides, setHotkeyOverrides] = useState<HotkeyOverrides>(() =>
    loadHotkeyOverrides(),
  );
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [workspacePresetNonce, setWorkspacePresetNonce] = useState<number>(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const desktopUpdate = useDesktopUpdate({ isSimServer: snapshot?.isSimServer });

  // Refs for hot React.memo callbacks, SWR chain cache, and race guards
  const ticketRef = useRef<QuickTicketHandle | null>(null);
  const equityTicketRef = useRef<EquityTicketHandle | null>(null);
  const preferredStrikeOptionTypeRef = useRef<'call' | 'put'>('call');
  const loadChainRef = useRef<((params: HydrateLoadChainParams) => Promise<void>) | null>(null);
  const chainCacheRef = useRef<Map<string, CachedChainEntry>>(new Map());
  const chainAbortRef = useRef<AbortController | null>(null);
  const chainReqSeqRef = useRef<number>(0);
  const chainRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingTransportChainLoadRef = useRef<{
    symbol: string;
    expiration?: string;
    strikeRadius?: StrikeRadius;
    autoRetarget?: boolean;
    preferType?: 'call' | 'put';
    persistSymbol?: boolean;
  } | null>(null);
  const bootGenRef = useRef<number>(0);
  const bootRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fullSnapshotSeqRef = useRef<number>(0);
  const pendingAccountOverrideRef = useRef<{ accountNumber: string; untilMs: number } | null>(null);
  const pendingModeOverrideRef = useRef<{ mode: 'READ_ONLY' | 'LIVE'; untilMs: number } | null>(null);
  const recentToastTsRef = useRef<Map<string, number>>(new Map());
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingChainRetargetRef = useRef<{
    symbol: string;
    expiration?: string;
    preferType?: 'call' | 'put';
  } | null>(null);
  const flashSeqRef = useRef<number>(0);
  const flashTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const cancellingAllRef = useRef<boolean>(false);
  const flatteningAllRef = useRef<boolean>(false);
  const flatteningOptionIdsRef = useRef<Set<string>>(new Set());
  const inFlightChainTargetRef = useRef<{
    symbol: string;
    expiration?: string;
    radius: StrikeRadius;
    seq: number;
  } | null>(null);
  const activeChainRadiusRef = useRef<{
    symbol: string;
    expiration: string;
    radius: StrikeRadius;
  } | null>(null);

  const snapshotRef = useRef<CockpitSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const safetyModeRef = useRef<ExecutionSafetyMode>(safetyMode);
  safetyModeRef.current = safetyMode;
  const armedExpiresAtMsRef = useRef<number>(armedExpiresAtMs);
  armedExpiresAtMsRef.current = armedExpiresAtMs;
  const directFireEnabledRef = useRef<boolean>(directFireEnabled);
  directFireEnabledRef.current = directFireEnabled;
  const soundEnabledRef = useRef<boolean>(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const deskChartPctRef = useRef<number>(deskChartPct);
  deskChartPctRef.current = deskChartPct;
  const deskChainWidthPxRef = useRef<number | null>(deskChainWidthPx);
  deskChainWidthPxRef.current = deskChainWidthPx;
  const deskTicketWidthPxRef = useRef<number | null>(deskTicketWidthPx);
  deskTicketWidthPxRef.current = deskTicketWidthPx;
  const strikeRadiusRef = useRef<StrikeRadius>(strikeRadius);
  strikeRadiusRef.current = strikeRadius;
  const focusedStrikeIndexRef = useRef<number>(focusedStrikeIndex);
  focusedStrikeIndexRef.current = focusedStrikeIndex;
  const orderTypeRef = useRef<OrderExecutionType>(orderType);
  orderTypeRef.current = orderType;
  const ticketActionRef = useRef<OptionAction>(ticketAction);
  ticketActionRef.current = ticketAction;
  const ticketQtyRef = useRef<number>(ticketQty);
  ticketQtyRef.current = ticketQty;
  const smartFastPaceRef = useRef<boolean>(smartFastPace);
  smartFastPaceRef.current = smartFastPace;
  const smartFallbackToMarketRef = useRef<boolean>(smartFallbackToMarket);
  smartFallbackToMarketRef.current = smartFallbackToMarket;
  const selectedOptionIdRef = useRef<string | null>(selectedOptionId);
  selectedOptionIdRef.current = selectedOptionId;
  const userSelectedSymbolRef = useRef<boolean>(false);
  const lastFocusedKeyRef = useRef<string>('');
  const [tosVisibleOptionIds, setTosVisibleOptionIds] = useState<string[]>([]);
  const activeFocusedOptionIds = useMemo(
    () =>
      workspaceView === 'tos'
        ? tosVisibleOptionIds
        : selectedOptionId
          ? [selectedOptionId]
          : [],
    [workspaceView, tosVisibleOptionIds, selectedOptionId],
  );
  const focusedOptionIdsRef = useRef<string[]>(activeFocusedOptionIds);
  focusedOptionIdsRef.current = activeFocusedOptionIds;
  const handleTosVisibleOptionIdsChange = useCallback((ids: string[]) => {
    setTosVisibleOptionIds((prev) => {
      if (prev.length === ids.length && prev.every((v, i) => v === ids[i])) {
        return prev;
      }
      return ids;
    });
  }, []);

  const {
    serverPreferences,
    persistPreferences,
    flushSafetyDisarm,
    clearPendingHydratedSymbol,
  } = usePreferencesSync({
    authState,
    activeChainSymbol: snapshot?.activeChain?.symbol,
    snapshotRef,
    safetyModeRef,
    armedExpiresAtMsRef,
    strikeRadiusRef,
    userSelectedSymbolRef,
    loadChainRef,
    normalizeSymbol: normalizeIndexSymbol,
    setSafetyMode,
    setArmedExpiresAtMs,
    setArmedTotalSec,
    setDirectFireEnabled,
    setWorkspaceView,
    setLeftPaneView,
    setDeskChartPct,
    setDeskChainWidthPx,
    setDeskTicketWidthPx,
    setOrderType,
    setSmartFastPace,
    setSmartFallbackToMarket,
    setStrikeRadius,
    setSoundEnabled,
    setPrivacyMode,
  });

  const handleTogglePrivacyMode = useCallback(() => {
    const next = !privacyModeRef.current;
    privacyModeRef.current = next;
    setPrivacyMode(next);
    writeBoolStorage(PRIVACY_MODE_STORAGE_KEY, next);
    persistPreferences({ privacyMode: next });
  }, [persistPreferences]);

  const pushToast = useCallback(
    (level: ToastItem['level'], title: string, detail?: string) => {
      const now = Date.now();
      const dedupeKey = `${level}|${title.trim().toLowerCase()}`;
      const lastTs = recentToastTsRef.current.get(dedupeKey);
      if (lastTs !== undefined && now - lastTs < 3_000) {
        return;
      }
      recentToastTsRef.current.set(dedupeKey, now);
      if (recentToastTsRef.current.size > 32) {
        for (const [k, ts] of recentToastTsRef.current.entries()) {
          if (now - ts >= 3_000) recentToastTsRef.current.delete(k);
        }
      }
      const id = generateUuidV4();
      const item: ToastItem = { id, level, title, detail, tsMs: now };
      setToasts((prev) => [item, ...prev].slice(0, 5));
      const timer = setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 5_000);
      toastTimersRef.current.set(id, timer);
    },
    [],
  );

  const dismissToast = useCallback((id: string) => {
    const existing = toastTimersRef.current.get(id);
    if (existing !== undefined) {
      clearTimeout(existing);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const triggerRowFlash = useCallback((optionId: string, kind: RowFlashKind) => {
    if (!optionId) return;
    const key = ++flashSeqRef.current;
    setRowFlashByOptionId((prev) => ({ ...prev, [optionId]: { kind, key } }));
    const existing = flashTimersRef.current.get(optionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      flashTimersRef.current.delete(optionId);
      setRowFlashByOptionId((prev) => {
        if (prev[optionId]?.key !== key) return prev;
        const next = { ...prev };
        delete next[optionId];
        return next;
      });
    }, 900);
    flashTimersRef.current.set(optionId, timer);
  }, []);

  useEffect(() => {
    return () => {
      chainAbortRef.current?.abort();
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
      for (const t of flashTimersRef.current.values()) clearTimeout(t);
      flashTimersRef.current.clear();
      for (const t of toastTimersRef.current.values()) clearTimeout(t);
      toastTimersRef.current.clear();
    };
  }, []);

  // Exact setTimeout for ARMED auto-disarm (zero 1Hz re-render loop!)
  const policyMode = snapshot?.policy.mode;
  useEffect(() => {
    if (safetyMode === 'SAFE') {
      setDirectFireEnabled(false);
      return;
    }
    if (policyMode && policyMode !== 'LIVE') {
      setSafetyMode('SAFE');
      armedExpiresAtMsRef.current = 0;
      setArmedExpiresAtMs(0);
      setDirectFireEnabled(false);
      flushSafetyDisarm();
      return;
    }
    if (armedExpiresAtMs <= 0) return;

    const disarmNow = () => {
      setSafetyMode('SAFE');
      armedExpiresAtMsRef.current = 0;
      setArmedExpiresAtMs(0);
      setDirectFireEnabled(false);
      flushSafetyDisarm();
      soundEngine.playDisarm();
      pushToast('info', 'Execution Auto-Disarmed', 'Timer expired — returned to SAFE 2-step mode.');
    };

    const remainingMs = armedExpiresAtMs - Date.now();
    if (remainingMs <= 0) {
      disarmNow();
      return;
    }
    const timer = setTimeout(disarmNow, remainingMs);
    return () => clearTimeout(timer);
  }, [safetyMode, armedExpiresAtMs, policyMode, pushToast, flushSafetyDisarm]);

  // Auto-open OAuth modal once when AUTH_REQUIRED is first observed, and auto-close once READY
  const prevTransportRef = useRef<string | null>(null);
  useEffect(() => {
    const cur = snapshot?.transportState ?? null;
    const prev = prevTransportRef.current;
    prevTransportRef.current = cur;
    if (cur === 'AUTH_REQUIRED' && !oauthDismissedOnce) {
      setOauthModalOpen(true);
    } else if (cur === 'READY' && prev && prev !== 'READY') {
      setOauthModalOpen(false);
    }
  }, [snapshot?.transportState, oauthDismissedOnce]);

  // Clear chain cache on logout / unauthorized state
  useEffect(() => {
    if (authState === 'unauthorized') {
      chainCacheRef.current.clear();
      setPendingSymbol(null);
      setPendingExpiration(null);
    }
  }, [authState]);

  // Cache any consistent activeChain with LRU cap (24), 60s TTL, and radius/expiration-safe keys
  const cacheChainSnapshot = useCallback(
    (
      c: ChainSnapshot | null | undefined,
      opts?: { radius?: StrikeRadius; isDefaultExpiration?: boolean },
    ) => {
      if (!c || !isChainExpirationConsistent(c)) return;
      const normSym = normalizeIndexSymbol(c.symbol);
      let radius: StrikeRadius;
      if (opts?.radius !== undefined) {
        radius = opts.radius;
      } else {
        const activeMeta = activeChainRadiusRef.current;
        if (
          activeMeta &&
          activeMeta.symbol === normSym &&
          activeMeta.expiration === c.selectedExpiration
        ) {
          radius = activeMeta.radius;
        } else {
          const desired = strikeRadiusRef.current;
          if (desired < 50 && c.strikes.length >= desired * 2 + 1) {
            radius = desired;
          } else if (c.strikes.length >= 41) {
            radius = 20;
          } else if (c.strikes.length >= 25) {
            radius = 12;
          } else {
            radius = 6;
          }
        }
      }

      const now = Date.now();
      const cache = chainCacheRef.current;
      const exactKey = chainCacheKey(normSym, c.selectedExpiration, radius);
      const existingExact = cache.get(exactKey);
      if (
        existingExact &&
        existingExact.chain.asOfMs > c.asOfMs &&
        existingExact.chain.strikes.length >= c.strikes.length &&
        opts?.radius === undefined
      ) {
        return;
      }

      const entry: CachedChainEntry = { chain: c, cachedAtMs: now, radius };
      cache.delete(exactKey);
      cache.set(exactKey, entry);

      // Only write the DEFAULT expiration key for the true default expiration (never let LEAPS pollute DEFAULT!)
      const isDefaultExp =
        opts?.isDefaultExpiration === true ||
        (c.expirations.length > 0 && c.expirations[0] === c.selectedExpiration);
      if (isDefaultExp) {
        const defaultKey = chainCacheKey(normSym, undefined, radius);
        const existingDef = cache.get(defaultKey);
        if (
          !existingDef ||
          existingDef.chain.selectedExpiration !== c.selectedExpiration ||
          c.asOfMs >= existingDef.chain.asOfMs ||
          c.strikes.length > existingDef.chain.strikes.length
        ) {
          cache.delete(defaultKey);
          cache.set(defaultKey, entry);
        }
      }

      while (cache.size > CHAIN_CACHE_MAX_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cache.delete(oldestKey);
      }
    },
    [],
  );

  const getCachedChainSnapshot = useCallback(
    (symbol: string, expiration: string | undefined, radius: StrikeRadius): ChainSnapshot | null => {
      const cache = chainCacheRef.current;
      const normSym = normalizeIndexSymbol(symbol);
      const now = Date.now();
      const candidateRadii: readonly StrikeRadius[] =
        radius === 50 ? [50] : STRIKE_RADIUS_TIERS.filter((r) => r >= radius);

      let bestKey: string | null = null;
      let bestEntry: CachedChainEntry | null = null;

      for (const candidateRadius of candidateRadii) {
        const key = chainCacheKey(normSym, expiration, candidateRadius);
        const entry = cache.get(key);
        if (!entry) continue;
        const staleByCache = now - entry.cachedAtMs > CHAIN_CACHE_TTL_MS;
        const staleByQuote = entry.chain.asOfMs > 0 && now - entry.chain.asOfMs > CHAIN_CACHE_TTL_MS;
        if (
          staleByCache ||
          staleByQuote ||
          entry.radius < radius ||
          (radius === 50 && entry.radius !== 50) ||
          normalizeIndexSymbol(entry.chain.symbol) !== normSym ||
          (expiration !== undefined && entry.chain.selectedExpiration !== expiration) ||
          !isChainExpirationConsistent(entry.chain)
        ) {
          cache.delete(key);
          continue;
        }
        if (
          !bestEntry ||
          entry.chain.asOfMs > bestEntry.chain.asOfMs ||
          (entry.chain.asOfMs === bestEntry.chain.asOfMs && entry.cachedAtMs > bestEntry.cachedAtMs)
        ) {
          bestKey = key;
          bestEntry = entry;
        }
      }

      if (!bestEntry || !bestKey) return null;
      // Refresh LRU recency without mutating cachedAtMs
      cache.delete(bestKey);
      cache.set(bestKey, bestEntry);
      // Always re-hydrate heldCallQty / heldPutQty from live active-account optionPositions
      const curSnap = snapshotRef.current;
      if (curSnap) {
        const heldMap = buildHeldQtyByOptionId(
          curSnap.optionPositions,
          curSnap.activeAccountNumber,
        );
        return rehydrateChainHeldQty(bestEntry.chain, heldMap);
      }
      return bestEntry.chain;
    },
    [],
  );

  // Monotonic snapshot applier: rejects stale out-of-order HTTP snapshots, protects pending overrides,
  // and keeps live activeChain prices updating continuously on every WS tick!
  const applyIncomingSnapshot = useCallback(
    (
      incoming: CockpitSnapshot,
      opts: { source: 'ws' | 'http'; startSeq?: number } = { source: 'ws' },
    ) => {
      if (
        opts.source === 'http' &&
        opts.startSeq !== undefined &&
        opts.startSeq < fullSnapshotSeqRef.current
      ) {
        return;
      }
      fullSnapshotSeqRef.current += 1;

      const now = Date.now();
      let next: CockpitSnapshot = incoming;

      const pendingAcct = pendingAccountOverrideRef.current;
      if (pendingAcct) {
        if (now >= pendingAcct.untilMs) {
          pendingAccountOverrideRef.current = null;
          setSwitchingAccountNumber(null);
        } else if (next.activeAccountNumber === pendingAcct.accountNumber) {
          if (next.portfolio !== null || opts.source === 'http') {
            pendingAccountOverrideRef.current = null;
            setSwitchingAccountNumber(null);
          }
        } else {
          // Pre-switch snapshot still arriving while account switch is in flight — preserve pending account header
          next = {
            ...next,
            activeAccountNumber: pendingAcct.accountNumber,
            portfolio: null,
            optionPositions: [],
            equityPositions: [],
            brokerOrders: [],
            equityOrders: [],
            localOrders: [],
            priceTriggers: [],
            realizedPnl: undefined,
          };
        }
      }

      const pendingMode = pendingModeOverrideRef.current;
      if (pendingMode) {
        if (now >= pendingMode.untilMs) {
          pendingModeOverrideRef.current = null;
        } else if (next.policy.mode === pendingMode.mode) {
          pendingModeOverrideRef.current = null;
        } else {
          next = { ...next, policy: { ...next.policy, mode: pendingMode.mode } };
        }
      }

      const inFlight = inFlightChainTargetRef.current;
      let preserveCurrentActiveChain = false;
      if (inFlight && (opts.source === 'ws' || opts.source === 'http')) {
        const incChain = next.activeChain;
        const symMatches =
          Boolean(incChain) &&
          normalizeIndexSymbol(incChain!.symbol) === normalizeIndexSymbol(inFlight.symbol);
        const expMatches =
          !inFlight.expiration || incChain?.selectedExpiration === inFlight.expiration;
        const radiusSatisfied = isIncomingChainRadiusSatisfied({
          incChain,
          inFlightSymbol: inFlight.symbol,
          inFlightRadius: inFlight.radius,
          activeChainRadius: activeChainRadiusRef.current,
          normalizeSymbol: normalizeIndexSymbol,
        });

        if (incChain && symMatches && expMatches && radiusSatisfied) {
          // Target chain arrived via WS! Accept live quotes & update cache under target radius
          inFlightChainTargetRef.current = null;
          activeChainRadiusRef.current = {
            symbol: normalizeIndexSymbol(incChain.symbol),
            expiration: incChain.selectedExpiration,
            radius: inFlight.radius,
          };
          cacheChainSnapshot(incChain, {
            radius: inFlight.radius,
            isDefaultExpiration: inFlight.expiration === undefined,
          });
        } else {
          // Pre-switch WS snapshot for old symbol/exp/smaller radius — keep current displayed chain while updating positions/orders
          preserveCurrentActiveChain = true;
          if (incChain) {
            cacheChainSnapshot(incChain);
          }
        }
      } else if (next.activeChain) {
        cacheChainSnapshot(next.activeChain);
      }

      if (!preserveCurrentActiveChain) {
        setPendingSymbol((curPending) =>
          curPending &&
          next.activeChain &&
          normalizeIndexSymbol(next.activeChain.symbol) === normalizeIndexSymbol(curPending)
            ? null
            : curPending,
        );
        setPendingExpiration((curPending) =>
          curPending && next.activeChain?.selectedExpiration === curPending ? null : curPending,
        );
      }

      if (optimisticOrdersRef.current.size > 0) {
        const incomingRefIds = new Set(next.localOrders.map((o) => o.refId));
        const stillPending: LocalOrderRecord[] = [];
        const targetAcct = next.activeAccountNumber;
        for (const [refId, rec] of optimisticOrdersRef.current.entries()) {
          const isExpired = now - rec.createdAtMs > 30_000;
          const isOtherAccount = Boolean(targetAcct && rec.accountNumber !== targetAcct);
          if (incomingRefIds.has(refId) || isExpired || isOtherAccount) {
            optimisticOrdersRef.current.delete(refId);
          } else {
            stillPending.push(rec);
          }
        }
        if (stillPending.length > 0) {
          next = {
            ...next,
            localOrders: [...stillPending, ...next.localOrders],
          };
        }
      }

      setSnapshot((cur) => {
        const merged =
          opts.source === 'http' ? mergeFresherQuotesIntoIncomingSnapshot(cur, next) : next;
        if (preserveCurrentActiveChain && cur?.activeChain) {
          const heldMap = buildHeldQtyByOptionId(merged.optionPositions, merged.activeAccountNumber);
          return { ...merged, activeChain: rehydrateChainHeldQty(cur.activeChain, heldMap) };
        }
        return merged;
      });
    },
    [cacheChainSnapshot],
  );

  // Select ATM contract inside a chain (eliminates stale cross-ticker QuickTicket hazard!)
  const selectAtmForChain = useCallback(
    (chain: ChainSnapshot, preferType: 'call' | 'put' = 'call') => {
      const visible = getVisibleStrikes(chain, strikeRadiusRef.current);
      const strikes = visible.length > 0 ? visible : chain.strikes;
      if (strikes.length === 0) return;
      const spot = chain.underlyingPriceSubCents;
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < strikes.length; i++) {
        const d = Math.abs(strikes[i]!.strikeSubCents - spot);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      const best = strikes[bestIdx]!;
      const q = preferType === 'put' ? best.put ?? best.call : best.call ?? best.put;
      if (!q) return;
      preferredStrikeOptionTypeRef.current = preferType;
      setFocusedStrikeIndex(bestIdx);
      setSelectedOptionId(q.optionId);
      setSelectedQuoteFallback(q);
      setTicketAction('BTO');
      setTicketLimitSubCents(
        computeSideFavorableMidSubCents(
          'buy',
          q.bidSubCents,
          q.askSubCents,
          q.minTicks,
          q.markSubCents,
        ),
      );
      setTicketQty(1);
    },
    [],
  );

  // Bootstrap session + WebSocket live telemetry (StrictMode-safe with bounded transient boot retries)
  const bootstrapSession = useCallback(
    async (isCancelled?: () => boolean) => {
      if (bootRetryTimerRef.current !== null) {
        clearTimeout(bootRetryTimerRef.current);
        bootRetryTimerRef.current = null;
      }
      const myGen = ++bootGenRef.current;
      const aborted = () => Boolean(isCancelled?.()) || myGen !== bootGenRef.current;

      const runAttempt = async (attemptIdx: number): Promise<void> => {
        if (aborted()) return;
        if (attemptIdx === 0) {
          setAuthState('loading');
          setAuthError(null);
        }
        const startSeq = fullSnapshotSeqRef.current;
        try {
          const res = await cockpitApi.initSession();
          if (aborted()) return;
          setAccessTokenEnabled(Boolean(res.accessTokenEnabled));
          if (!res.authenticated) {
            chainCacheRef.current.clear();
            setAuthState('unauthorized');
            return;
          }
          setAuthState('authenticated');
          if (res.snapshot) {
            applyIncomingSnapshot(res.snapshot, { source: 'http', startSeq });
          } else {
            try {
              const snapStartSeq = fullSnapshotSeqRef.current;
              const snap = await cockpitApi.getSnapshot();
              if (!aborted()) {
                applyIncomingSnapshot(snap, { source: 'http', startSeq: snapStartSeq });
              }
            } catch {
              // WS snapshot will hydrate immediately
            }
          }
        } catch (err) {
          if (aborted()) return;
          if (err instanceof ApiError && err.status === 401) {
            chainCacheRef.current.clear();
            setAuthState('unauthorized');
            setAuthError(err.message);
            return;
          }
          const retryDelaysMs = [500, 1_000, 2_000] as const;
          if (attemptIdx < retryDelaysMs.length) {
            const delayMs = retryDelaysMs[attemptIdx]!;
            bootRetryTimerRef.current = setTimeout(() => {
              bootRetryTimerRef.current = null;
              void runAttempt(attemptIdx + 1);
            }, delayMs);
            return;
          }
          setAuthState('authenticated');
          pushToast(
            'warning',
            'Connecting to Local BFF…',
            err instanceof Error ? err.message : 'Waiting for local server.',
          );
        }
      };

      await runAttempt(0);
    },
    [applyIncomingSnapshot, pushToast],
  );

  useEffect(() => {
    let cancelled = false;
    void bootstrapSession(() => cancelled);
    return () => {
      cancelled = true;
      bootGenRef.current += 1;
      if (bootRetryTimerRef.current !== null) {
        clearTimeout(bootRetryTimerRef.current);
        bootRetryTimerRef.current = null;
      }
    };
  }, [bootstrapSession]);

  const handleWsAuthLost = useCallback((reason?: string) => {
    chainCacheRef.current.clear();
    setAuthState('unauthorized');
    setAuthError(reason ?? 'Session expired or invalidated.');
  }, []);

  const handleOrderUpdateRefId = useCallback((refId: string) => {
    optimisticOrdersRef.current.delete(refId);
  }, []);

  const { wsStatus, watchdogAlert, dismissWatchdogAlert } = useCockpitWebSocket({
    authState,
    serverWatchdogGap: snapshot?.serverWatchdogGap,
    snapshotRef,
    fullSnapshotSeqRef,
    selectedOptionIdRef,
    focusedOptionIdsRef,
    applyIncomingSnapshot,
    setSnapshot,
    setSelectedQuoteFallback,
    setPendingCancels,
    triggerRowFlash,
    pushToast,
    privacyModeRef,
    onOrderUpdateRefId: handleOrderUpdateRefId,
    onAuthLost: handleWsAuthLost,
  });

  // Split chain lookup vs position-to-quote conversion so unrelated chain ticks don't allocate new objects
  const selectedChainQuote: OptionContractQuote | null = useMemo(() => {
    if (!selectedOptionId) return null;
    const strikes = snapshot?.activeChain?.strikes ?? [];
    for (const row of strikes) {
      if (row.call?.optionId === selectedOptionId) return row.call;
      if (row.put?.optionId === selectedOptionId) return row.put;
    }
    return null;
  }, [selectedOptionId, snapshot?.activeChain?.strikes]);

  const selectedPosMatch = useMemo(
    () =>
      selectedOptionId
        ? snapshot?.optionPositions.find((p) => p.optionId === selectedOptionId) ?? null
        : null,
    [selectedOptionId, snapshot?.optionPositions],
  );

  const hasSelectedChainQuote = selectedChainQuote !== null;
  const selectedPositionQuote: OptionContractQuote | null = useMemo(() => {
    if (hasSelectedChainQuote || !selectedPosMatch) return null;
    const pos = selectedPosMatch;
    return {
      optionId: pos.optionId,
      chainId: pos.chainId,
      symbol: pos.symbol,
      expirationDate: pos.expirationDate,
      strikeSubCents: pos.strikeSubCents,
      optionType: pos.optionType,
      multiplier: pos.multiplier,
      minTicks: pos.minTicks,
      bidSubCents: pos.bidSubCents,
      askSubCents: pos.askSubCents,
      markSubCents: pos.markSubCents,
      lastTradeSubCents: pos.lastTradeSubCents,
      priorCloseSubCents: pos.priorCloseSubCents,
      delta: pos.delta,
      gamma: pos.gamma,
      theta: pos.theta,
      vega: pos.vega,
      impliedVolatility: pos.impliedVolatility,
      openInterest: pos.openInterest,
      volume: pos.volume,
      quoteAsOfMs: pos.quoteAsOfMs,
      ...(pos.overnightMarkOnly ? { overnightMarkOnly: true } : {}),
      ...(pos.overnightStaleRth ? { overnightStaleRth: true } : {}),
    };
  }, [hasSelectedChainQuote, selectedPosMatch]);

  const liveSelectedQuote: OptionContractQuote | null =
    selectedChainQuote ??
    selectedPositionQuote ??
    (selectedQuoteFallback && selectedQuoteFallback.optionId === selectedOptionId
      ? selectedQuoteFallback
      : null);

  const liveSelectedQuoteRef = useRef<OptionContractQuote | null>(liveSelectedQuote);
  liveSelectedQuoteRef.current = liveSelectedQuote;

  // Notify server of active focused option contract(s) for high-frequency quote prioritization
  // Desk mode pins the selected contract; ToS mode pins all visible pod contracts.
  useEffect(() => {
    if (authState !== 'authenticated') {
      if (lastFocusedKeyRef.current !== '') {
        lastFocusedKeyRef.current = '';
      }
      return;
    }
    const nextKey = activeFocusedOptionIds.join(',');
    if (lastFocusedKeyRef.current === nextKey) return;
    lastFocusedKeyRef.current = nextKey;
    void cockpitApi.focusQuotes(activeFocusedOptionIds);
  }, [authState, activeFocusedOptionIds]);

  // Clear server quote focus cleanly on unmount
  useEffect(() => {
    return () => {
      if (lastFocusedKeyRef.current !== '') {
        lastFocusedKeyRef.current = '';
        void cockpitApi.focusQuotes([]);
      }
    };
  }, []);

  const handleChangeSmartFastPace = useCallback(
    (next: boolean) => {
      setSmartFastPace(next);
      writeBoolStorage(SMART_FAST_PACE_STORAGE_KEY, next);
      persistPreferences({ smartFastPace: next });
    },
    [persistPreferences],
  );

  const handleChangeSmartFallbackToMarket = useCallback(
    (next: boolean) => {
      setSmartFallbackToMarket(next);
      writeBoolStorage(SMART_FALLBACK_MKT_STORAGE_KEY, next);
      persistPreferences({ smartFallbackToMarket: next });
    },
    [persistPreferences],
  );

  const handleChangeWorkspaceView = useCallback(
    (view: WorkspaceView) => {
      setWorkspaceView(view);
      persistPreferences({ workspaceView: view });
    },
    [persistPreferences],
  );

  const handleChangeOrderType = useCallback(
    (next: OrderExecutionType) => {
      setOrderType(next);
      persistPreferences({ orderType: next });
    },
    [persistPreferences],
  );

  // Opposite Call/Put quote at same strike for 1-click C ↔ P flip pill (handles SPXW→SPX index aliases)
  const activeChainSymbolForSibling = snapshot?.activeChain?.symbol ?? null;
  const activeChainExpForSibling = snapshot?.activeChain?.selectedExpiration ?? null;
  const activeChainStrikesForSibling = snapshot?.activeChain?.strikes ?? null;
  const siblingQuote: OptionContractQuote | null = useMemo(() => {
    if (!liveSelectedQuote || !activeChainSymbolForSibling || !activeChainStrikesForSibling) {
      return null;
    }
    if (
      normalizeIndexSymbol(activeChainSymbolForSibling) !==
      normalizeIndexSymbol(liveSelectedQuote.symbol)
    ) {
      return null;
    }
    if (activeChainExpForSibling !== liveSelectedQuote.expirationDate) {
      return null;
    }
    const row = activeChainStrikesForSibling.find(
      (s) => s.strikeSubCents === liveSelectedQuote.strikeSubCents,
    );
    if (!row) return null;
    return liveSelectedQuote.optionType === 'call' ? row.put : row.call;
  }, [
    liveSelectedQuote,
    activeChainSymbolForSibling,
    activeChainExpForSibling,
    activeChainStrikesForSibling,
  ]);

  const selectedPosition: OptionPosition | null = useMemo(() => {
    if (!selectedOptionId || !snapshot?.optionPositions) return null;
    return snapshot.optionPositions.find((p) => p.optionId === selectedOptionId) ?? null;
  }, [selectedOptionId, snapshot?.optionPositions]);

  // Fulfill initial ATM selection or pending chain auto-retarget when WS pushes activeChain
  useEffect(() => {
    const activeChain = snapshot?.activeChain;
    if (!activeChain) return;

    const pending = pendingChainRetargetRef.current;
    if (pending) {
      const symMatches =
        normalizeIndexSymbol(activeChain.symbol) === normalizeIndexSymbol(pending.symbol);
      const expMatches = !pending.expiration || activeChain.selectedExpiration === pending.expiration;
      if (symMatches && expMatches) {
        pendingChainRetargetRef.current = null;
        selectAtmForChain(activeChain, pending.preferType ?? 'call');
        return;
      }
    }

    if (!selectedOptionId) {
      selectAtmForChain(activeChain, 'call');
    }
  }, [selectedOptionId, snapshot?.activeChain, selectAtmForChain]);

  // Derived safety / telemetry flags (zero 1Hz nowMs polling!)
  const isLiveMode = snapshot?.policy.mode === 'LIVE';
  const isSim = snapshot?.isSimServer ?? false;
  const isFrozenQuotes = useFrozenDeadline(
    snapshot?.lastQuotePollSuccessMs ?? snapshot?.lastPollSuccessMs ?? 0,
    snapshot?.policy.frozenQuoteBlockMs ?? DEFAULT_RISK_POLICY.frozenQuoteBlockMs,
  );
  const isRateLimited = useDeadlineActive(snapshot?.rateLimitedUntilMs);

  const workingOrderCount = useMemo(() => {
    const acct = snapshot?.activeAccountNumber;
    const optCount = (snapshot?.brokerOrders ?? []).filter(
      (o) =>
        (!acct || o.accountNumber === acct) &&
        WORKING_STATES.has(o.state.toLowerCase()) &&
        o.remainingQuantity > 0,
    ).length;
    const eqCount = (snapshot?.equityOrders ?? []).filter(
      (o) =>
        (!acct || o.accountNumber === acct) &&
        WORKING_STATES.has(o.state.toLowerCase()) &&
        o.remainingQuantity > 0,
    ).length;
    return optCount + eqCount;
  }, [snapshot?.brokerOrders, snapshot?.equityOrders, snapshot?.activeAccountNumber]);

  const armedTriggerCount = useMemo(() => {
    if (!snapshot?.priceTriggers) return 0;
    return snapshot.priceTriggers.filter((t) => t.status === 'ARMED').length;
  }, [snapshot?.priceTriggers]);

  const heldQtyByOptionId = useMemo(
    () =>
      buildHeldQtyByOptionId(
        snapshot?.optionPositions ?? EMPTY_OPTION_POSITIONS,
        snapshot?.activeAccountNumber,
      ),
    [snapshot?.optionPositions, snapshot?.activeAccountNumber],
  );

  const activeAccountOptionPositions = useMemo(() => {
    const list = snapshot?.optionPositions;
    if (!list || list.length === 0) return EMPTY_OPTION_POSITIONS;
    const acct = snapshot?.activeAccountNumber;
    if (!acct) return list;
    const filtered = list.filter((p) => p.accountNumber === acct);
    return filtered.length === 0 ? EMPTY_OPTION_POSITIONS : filtered;
  }, [snapshot?.optionPositions, snapshot?.activeAccountNumber]);

  const activeAccountEquityPositions = useMemo(() => {
    const list = snapshot?.equityPositions;
    if (!list || list.length === 0) return EMPTY_EQUITY_POSITIONS;
    const acct = snapshot?.activeAccountNumber;
    if (!acct) return list;
    const filtered = list.filter((p) => p.accountNumber === acct);
    return filtered.length === 0 ? EMPTY_EQUITY_POSITIONS : filtered;
  }, [snapshot?.equityPositions, snapshot?.activeAccountNumber]);

  const activeAccountBrokerOrders = useMemo(() => {
    const list = snapshot?.brokerOrders;
    if (!list || list.length === 0) return EMPTY_BROKER_ORDERS;
    const acct = snapshot?.activeAccountNumber;
    if (!acct) return list;
    const filtered = list.filter((o) => o.accountNumber === acct);
    return filtered.length === 0 ? EMPTY_BROKER_ORDERS : filtered;
  }, [snapshot?.brokerOrders, snapshot?.activeAccountNumber]);

  const activeAccountEquityOrders = useMemo(() => {
    const list = snapshot?.equityOrders;
    if (!list || list.length === 0) return EMPTY_EQUITY_ORDERS;
    const acct = snapshot?.activeAccountNumber;
    if (!acct) return list;
    const filtered = list.filter((o) => o.accountNumber === acct);
    return filtered.length === 0 ? EMPTY_EQUITY_ORDERS : filtered;
  }, [snapshot?.equityOrders, snapshot?.activeAccountNumber]);

  const activeAccountPriceTriggers = useMemo(() => {
    const list = snapshot?.priceTriggers;
    if (!list || list.length === 0) return EMPTY_PRICE_TRIGGERS;
    const acct = snapshot?.activeAccountNumber;
    if (!acct) return list;
    const filtered = list.filter((t) => t.accountNumber === acct);
    return filtered.length === 0 ? EMPTY_PRICE_TRIGGERS : filtered;
  }, [snapshot?.priceTriggers, snapshot?.activeAccountNumber]);

  const liveActiveChain = useMemo(() => {
    if (!snapshot?.activeChain) return null;
    return rehydrateChainHeldQty(snapshot.activeChain, heldQtyByOptionId);
  }, [snapshot?.activeChain, heldQtyByOptionId]);

  const lockedOptionIds = useMemo(() => {
    const ids = new Set<string>();
    const acct = snapshot?.activeAccountNumber;
    for (const lo of snapshot?.localOrders ?? []) {
      if (acct && lo.accountNumber !== acct) continue;
      if (CONTRACT_LOCKING_STATES.has(lo.state)) {
        ids.add(lo.optionId);
      }
    }
    return ids;
  }, [snapshot?.localOrders, snapshot?.activeAccountNumber]);

  const flattenLockedOptionIds = useMemo(() => {
    const ids = new Set<string>();
    const acct = snapshot?.activeAccountNumber;
    for (const lo of snapshot?.localOrders ?? []) {
      if (acct && lo.accountNumber !== acct) continue;
      if (FLATTEN_BLOCKING_STATES.has(lo.state)) {
        ids.add(lo.optionId);
      }
    }
    return ids;
  }, [snapshot?.localOrders, snapshot?.activeAccountNumber]);

  /* ==================== SWR Chain Loader with AbortController & Race Guard ==================== */

  const loadChain = useCallback(
    async (params: {
      symbol: string;
      expiration?: string;
      strikeRadius?: StrikeRadius;
      autoRetarget?: boolean;
      preferType?: 'call' | 'put';
      persistSymbol?: boolean;
      retryCount?: number;
    }) => {
      const upper = params.symbol.trim().toUpperCase();
      const normUpper = normalizeIndexSymbol(upper);
      if (params.persistSymbol !== false) {
        userSelectedSymbolRef.current = true;
      }
      const radius = params.strikeRadius ?? strikeRadiusRef.current;
      const preferType = params.preferType ?? liveSelectedQuoteRef.current?.optionType ?? 'call';
      const retryCount = params.retryCount ?? 0;

      // Cancel any in-flight chain switch and bump monotonic sequence guard
      if (chainRetryTimerRef.current !== null) {
        clearTimeout(chainRetryTimerRef.current);
        chainRetryTimerRef.current = null;
      }
      pendingTransportChainLoadRef.current = null;
      chainAbortRef.current?.abort();
      const controller = new AbortController();
      chainAbortRef.current = controller;
      const seq = ++chainReqSeqRef.current;
      inFlightChainTargetRef.current = {
        symbol: normUpper,
        expiration: params.expiration,
        radius,
        seq,
      };

      // Instant 0ms SWR swap from client LRU+TTL+radius-aware cache if available
      const cached = getCachedChainSnapshot(normUpper, params.expiration, radius);
      const curLoadedChain = snapshotRef.current?.activeChain ?? null;
      const curLoadedSym = curLoadedChain ? normalizeIndexSymbol(curLoadedChain.symbol) : null;
      const curLoadedExp = curLoadedChain?.selectedExpiration ?? null;
      const switchingSym = Boolean(curLoadedSym && curLoadedSym !== normUpper);
      if (upper) setSelectedEquitySymbol(upper);

      if (cached) {
        setPendingSymbol(null);
        setPendingExpiration(null);
        setSnapshot((cur) => (cur ? { ...cur, activeChain: cached } : cur));
        if (params.autoRetarget) {
          pendingChainRetargetRef.current = null;
          selectAtmForChain(cached, preferType);
        } else {
          pendingChainRetargetRef.current = null;
        }
      } else {
        setPendingSymbol(switchingSym ? upper : null);
        setPendingExpiration(
          !switchingSym && params.expiration && params.expiration !== curLoadedExp
            ? params.expiration
            : null,
        );
        if (params.autoRetarget) {
          pendingChainRetargetRef.current = {
            symbol: normUpper,
            expiration: params.expiration,
            preferType,
          };
        } else {
          pendingChainRetargetRef.current = null;
        }
      }

      setIsChainLoading(true);
      let keepPendingForRetry = false;
      try {
        const fresh = await cockpitApi.selectChain(
          { symbol: upper, expiration: params.expiration, strikeRadius: radius },
          controller.signal,
        );
        if (seq !== chainReqSeqRef.current) return;
        if (
          fresh &&
          normalizeIndexSymbol(fresh.symbol) === normUpper &&
          isChainExpirationConsistent(fresh)
        ) {
          if (inFlightChainTargetRef.current?.seq === seq) {
            inFlightChainTargetRef.current = null;
          }
          activeChainRadiusRef.current = {
            symbol: normalizeIndexSymbol(fresh.symbol),
            expiration: fresh.selectedExpiration,
            radius,
          };
          cacheChainSnapshot(fresh, {
            radius,
            isDefaultExpiration: params.expiration === undefined,
          });
          setPendingSymbol(null);
          setPendingExpiration(null);
          setSnapshot((cur) => {
            if (!cur) return cur;
            const prev = cur.activeChain;
            if (
              prev &&
              normalizeIndexSymbol(prev.symbol) === normalizeIndexSymbol(fresh.symbol) &&
              prev.selectedExpiration === fresh.selectedExpiration &&
              prev.asOfMs > fresh.asOfMs &&
              prev.strikes.length >= fresh.strikes.length
            ) {
              return cur;
            }
            return { ...cur, activeChain: fresh };
          });
          const cachedExpChanged =
            Boolean(cached) &&
            (cached!.selectedExpiration !== fresh.selectedExpiration ||
              normalizeIndexSymbol(cached!.symbol) !== normalizeIndexSymbol(fresh.symbol));
          if (pendingChainRetargetRef.current || (params.autoRetarget && cachedExpChanged)) {
            pendingChainRetargetRef.current = null;
            selectAtmForChain(fresh, preferType);
          }
          if (params.persistSymbol !== false) {
            const resolvedSym = normalizeIndexSymbol(fresh.symbol) || fresh.symbol.trim().toUpperCase();
            if (resolvedSym) {
              persistPreferences({ activeSymbol: resolvedSym });
            }
          }
        } else {
          pendingChainRetargetRef.current = null;
          setPendingSymbol(null);
          setPendingExpiration(null);
          pushToast('error', `No option chain for ${upper}`, 'Active ticket unchanged.');
        }
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        if (seq === chainReqSeqRef.current) {
          const action = decideChainLoadFailureAction({
            status: err instanceof ApiError ? err.status : undefined,
            code: err instanceof ApiError ? err.code : undefined,
            transportState: snapshotRef.current?.transportState,
            retryCount,
          });
          if (action.kind === 'wait_for_transport_ready') {
            keepPendingForRetry = true;
            pendingTransportChainLoadRef.current = {
              symbol: upper,
              expiration: params.expiration,
              strikeRadius: radius,
              autoRetarget: params.autoRetarget,
              preferType,
              persistSymbol: params.persistSymbol,
            };
            return;
          }
          if (action.kind === 'retry_after_delay') {
            keepPendingForRetry = true;
            if (action.queueForTransportReady) {
              pendingTransportChainLoadRef.current = {
                symbol: upper,
                expiration: params.expiration,
                strikeRadius: radius,
                autoRetarget: params.autoRetarget,
                preferType,
                persistSymbol: params.persistSymbol,
              };
            }
            const nextParams = { ...params, strikeRadius: radius, preferType, retryCount: retryCount + 1 };
            chainRetryTimerRef.current = setTimeout(() => {
              chainRetryTimerRef.current = null;
              if (seq === chainReqSeqRef.current) {
                void loadChainRef.current?.(nextParams);
              }
            }, action.delayMs);
            return;
          }
          if (action.kind === 'exhausted_silent_clear') {
            pendingChainRetargetRef.current = null;
            return;
          }
          pendingChainRetargetRef.current = null;
          setPendingSymbol(null);
          setPendingExpiration(null);
          pushToast(
            'error',
            `Failed to load ${upper}`,
            err instanceof Error ? err.message : undefined,
          );
        }
      } finally {
        if (!keepPendingForRetry) {
          if (inFlightChainTargetRef.current?.seq === seq) {
            inFlightChainTargetRef.current = null;
          }
          if (seq === chainReqSeqRef.current) {
            setIsChainLoading(false);
            setPendingSymbol(null);
            setPendingExpiration(null);
          }
        } else if (seq === chainReqSeqRef.current && pendingTransportChainLoadRef.current && !chainRetryTimerRef.current) {
          setIsChainLoading(false);
        }
      }
    },
    [cacheChainSnapshot, getCachedChainSnapshot, persistPreferences, pushToast, selectAtmForChain],
  );
  loadChainRef.current = loadChain;

  useEffect(() => {
    if (snapshot?.transportState !== 'READY') return;
    const pending = pendingTransportChainLoadRef.current;
    if (!pending) return;
    pendingTransportChainLoadRef.current = null;
    void loadChainRef.current?.(pending);
  }, [snapshot?.transportState]);

  useEffect(() => {
    return () => {
      if (chainRetryTimerRef.current !== null) {
        clearTimeout(chainRetryTimerRef.current);
        chainRetryTimerRef.current = null;
      }
    };
  }, []);

  /* ==================== Stabilized Handlers ==================== */

  const handleToggleSound = useCallback(() => {
    const next = !soundEnabledRef.current;
    soundEngine.setEnabled(next);
    setSoundEnabled(next);
    persistPreferences({ soundEnabled: next });
  }, [persistPreferences]);

  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true);
    setPreviewRefreshNonce((n) => n + 1);
    const startSeq = fullSnapshotSeqRef.current;
    try {
      const updated = await cockpitApi.refreshNow();
      if (updated) {
        applyIncomingSnapshot(updated, { source: 'http', startSeq });
      }
    } catch (err) {
      pushToast('error', 'Refresh failed', err instanceof Error ? err.message : undefined);
    } finally {
      setIsRefreshing(false);
    }
  }, [applyIncomingSnapshot, pushToast]);

  const accountSelectSeqRef = useRef<number>(0);

  const handleSelectAccount = useCallback(
    async (accountNumber: string) => {
      const prevAccount = snapshotRef.current?.activeAccountNumber ?? null;
      if (prevAccount === accountNumber) return;
      const reqSeq = ++accountSelectSeqRef.current;
      soundEngine.playGlassyTick();
      safetyModeRef.current = 'SAFE';
      setSafetyMode('SAFE');
      armedExpiresAtMsRef.current = 0;
      setArmedExpiresAtMs(0);
      directFireEnabledRef.current = false;
      setDirectFireEnabled(false);
      flushSafetyDisarm();
      setFlattenAllModalOpen(false);
      setSpreadBuilderOpen(false);
      setChartTriggerTarget(null);
      pendingAccountOverrideRef.current = { accountNumber, untilMs: Date.now() + 8_000 };
      setSwitchingAccountNumber(accountNumber);
      // Optimistically update account header while showing "Switching account…" instead of stale positions
      setSnapshot((cur) =>
        cur
          ? {
              ...cur,
              activeAccountNumber: accountNumber,
              portfolio: null,
              optionPositions: [],
              equityPositions: [],
              brokerOrders: [],
              equityOrders: [],
              localOrders: [],
              priceTriggers: [],
              realizedPnl: undefined,
            }
          : cur,
      );
      try {
        const hydrated = await cockpitApi.selectAccount(accountNumber);
        if (reqSeq !== accountSelectSeqRef.current) return;
        pendingAccountOverrideRef.current = null;
        setSwitchingAccountNumber(null);
        if (hydrated) {
          applyIncomingSnapshot(hydrated, { source: 'http' });
        }
      } catch (err) {
        if (reqSeq === accountSelectSeqRef.current) {
          pendingAccountOverrideRef.current = null;
          setSwitchingAccountNumber(null);
          if (prevAccount) {
            setSnapshot((cur) => (cur ? { ...cur, activeAccountNumber: prevAccount } : cur));
          }
          // Refetch authoritative server snapshot cleanly after failed account switch
          // (omit startSeq so a partial QUOTE_DELTA arriving mid-RTT cannot drop full portfolio/position recovery)
          void cockpitApi
            .getSnapshot()
            .then((fresh) => applyIncomingSnapshot(fresh, { source: 'http' }))
            .catch(() => null);
        }
        pushToast('error', 'Account switch failed', err instanceof Error ? err.message : undefined);
      }
    },
    [applyIncomingSnapshot, flushSafetyDisarm, pushToast],
  );

  const handleToggleTradingMode = useCallback(
    async (nextMode: 'READ_ONLY' | 'LIVE') => {
      const prevMode = snapshotRef.current?.policy.mode;
      pendingModeOverrideRef.current = { mode: nextMode, untilMs: Date.now() + 8_000 };
      // 0ms optimistic mode update
      setSnapshot((cur) =>
        cur ? { ...cur, policy: { ...cur.policy, mode: nextMode } } : cur,
      );
      if (nextMode === 'READ_ONLY') {
        setSafetyMode('SAFE');
        armedExpiresAtMsRef.current = 0;
        setArmedExpiresAtMs(0);
        setDirectFireEnabled(false);
        flushSafetyDisarm();
        soundEngine.playDisarm();
      } else {
        soundEngine.playGlassyTick();
      }
      try {
        await cockpitApi.updatePolicy({ mode: nextMode });
        if (nextMode === 'READ_ONLY') {
          pushToast('info', 'Switched to READ-ONLY', 'Order routing locked.');
        } else {
          pushToast('success', 'LIVE Routing Enabled', 'SAFE 2-step confirmation active by default.');
        }
      } catch (err) {
        pendingModeOverrideRef.current = null;
        if (prevMode) {
          setSnapshot((cur) =>
            cur ? { ...cur, policy: { ...cur.policy, mode: prevMode } } : cur,
          );
        }
        void cockpitApi
          .getSnapshot()
          .then((fresh) => applyIncomingSnapshot(fresh, { source: 'http' }))
          .catch(() => null);
        pushToast('error', 'Mode change failed', err instanceof Error ? err.message : undefined);
      }
    },
    [applyIncomingSnapshot, flushSafetyDisarm, pushToast],
  );

  const handleUpdatePolicy = useCallback(
    async (patch: Partial<RiskPolicy>) => {
      try {
        await cockpitApi.updatePolicy(patch);
        soundEngine.playGlassyTick();
        pushToast('success', 'Risk Policy Saved', 'Updated caps & execution parameters.');
      } catch (err) {
        pushToast('error', 'Policy save failed', err instanceof Error ? err.message : undefined);
        throw err;
      }
    },
    [pushToast],
  );

  const handleSetArmed = useCallback(
    (nextMode: ExecutionSafetyMode, extend = false) => {
      if (nextMode === 'SAFE') {
        setSafetyMode('SAFE');
        armedExpiresAtMsRef.current = 0;
        setArmedExpiresAtMs(0);
        setDirectFireEnabled(false);
        flushSafetyDisarm();
        soundEngine.playDisarm();
        return;
      }
      const durationSec = snapshotRef.current?.policy.armedAutoDisarmSec ?? 600;
      const now = Date.now();
      setSafetyMode(nextMode);
      if (nextMode === 'ARMED_ONE_CLICK') {
        // 1-Click stays armed until explicitly disarmed (no 10-minute auto-disarm timer)
        armedExpiresAtMsRef.current = 0;
        setArmedExpiresAtMs(0);
        persistPreferences({ safetyMode: 'ARMED_ONE_CLICK', armedExpiresAtMs: null });
        soundEngine.playArmed();
        pushToast(
          'warning',
          'ARMED (1-Click)',
          'Instant 1-Click execution active until you switch back to SAFE.',
        );
        return;
      }
      if (extend) {
        const extendMs = durationSec * 1_000;
        const nextExp = Math.max(now, armedExpiresAtMsRef.current) + extendMs;
        const total = Math.max(durationSec, Math.ceil((nextExp - now) / 1_000));
        armedExpiresAtMsRef.current = nextExp;
        setArmedTotalSec(total);
        setArmedExpiresAtMs(nextExp);
        persistPreferences({ safetyMode: nextMode, armedExpiresAtMs: nextExp });
        soundEngine.playGlassyTick();
        pushToast(
          'info',
          'ARMED Timer Extended',
          `+${Math.round(durationSec / 60)} min added to active execution window.`,
        );
      } else {
        const nextExp = now + durationSec * 1_000;
        armedExpiresAtMsRef.current = nextExp;
        setArmedTotalSec(durationSec);
        setArmedExpiresAtMs(nextExp);
        persistPreferences({ safetyMode: nextMode, armedExpiresAtMs: nextExp });
        soundEngine.playArmed();
        pushToast(
          'warning',
          'ARMED (Hold 160ms)',
          `Auto-disarms in ${Math.round(durationSec / 60)} min.`,
        );
      }
    },
    [flushSafetyDisarm, persistPreferences, pushToast],
  );

  const handleToggleDirectFire = useCallback(() => {
    const next = !directFireEnabledRef.current;
    setDirectFireEnabled(next);
    persistPreferences({ directFireEnabled: next });
    if (next) {
      soundEngine.playGlassyTick();
      pushToast(
        'warning',
        'Direct Ladder Fire Enabled',
        'Bid/Ask cells fire directly (STO still requires Hold 220ms).',
      );
    }
  }, [pushToast, persistPreferences]);

  const handleStartOAuth = useCallback(async () => {
    try {
      const res = await cockpitApi.startOAuth();
      if (res.authUrl) {
        window.open(res.authUrl, '_blank', 'noopener,noreferrer');
        pushToast('info', 'Robinhood OAuth Opened', 'Complete sign-in in the browser tab.');
      }
    } catch (err) {
      pushToast('error', 'OAuth Start Failed', err instanceof Error ? err.message : undefined);
    }
  }, [pushToast]);

  const handleSelectSymbol = useCallback(
    (symbol: string) => {
      const upper = symbol.trim().toUpperCase();
      if (!upper) return;
      setSelectedEquitySymbol(upper);
      clearPendingHydratedSymbol();
      soundEngine.playGlassyTick();
      setPendingExpiration(null);
      chartFocusSeqRef.current += 1;
      setChartFocusRequest({
        symbol: normalizeIndexSymbol(upper) || upper,
        seq: chartFocusSeqRef.current,
      });
      void loadChain({
        symbol: upper,
        strikeRadius: strikeRadiusRef.current,
        autoRetarget: true,
        preferType: liveSelectedQuoteRef.current?.optionType ?? 'call',
      });
    },
    [clearPendingHydratedSymbol, loadChain],
  );

  const handleAddWatchlistSymbol = useCallback(
    async (symbol: string): Promise<boolean> => {
      const upper = symbol.trim().toUpperCase();
      if (!upper) return false;
      try {
        const res = await cockpitApi.addWatchlistSymbol(upper);
        setSnapshot((prev) =>
          prev ? { ...prev, watchlistSymbols: res.watchlistSymbols } : prev,
        );
        soundEngine.playGlassyTick();
        pushToast('success', `Added ${upper} to Watchlist`);
        return true;
      } catch (err) {
        pushToast('error', `Failed to add ${upper}`, err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [pushToast],
  );

  const handleRemoveWatchlistSymbol = useCallback(
    async (symbol: string): Promise<boolean> => {
      const upper = symbol.trim().toUpperCase();
      if (!upper) return false;
      try {
        const res = await cockpitApi.removeWatchlistSymbol(upper);
        setSnapshot((prev) =>
          prev ? { ...prev, watchlistSymbols: res.watchlistSymbols } : prev,
        );
        soundEngine.playGlassyTick();
        pushToast('info', `Removed ${upper} from Watchlist`);
        return true;
      } catch (err) {
        pushToast('error', `Failed to remove ${upper}`, err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [pushToast],
  );

  const handleLinkChartToChain = useCallback(
    (symbol: string, openBlade = true) => {
      handleSelectSymbol(symbol);
      if (openBlade) {
        setCompactTab('chain');
      }
    },
    [handleSelectSymbol],
  );

  const handleOpenChartForSymbol = useCallback(
    (symbol: string) => {
      const upper = symbol.trim().toUpperCase();
      if (!upper) return;
      chartFocusSeqRef.current += 1;
      setChartFocusRequest({
        symbol: normalizeIndexSymbol(upper) || upper,
        seq: chartFocusSeqRef.current,
      });
      if (workspaceViewRef.current !== 'desk') {
        handleChangeWorkspaceView('desk');
      }
      setCompactTab('holdings');
    },
    [handleChangeWorkspaceView],
  );

  const handleStartDeskSplitDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const container = deskCenterRef.current;
      if (!container) return;
      activeDragCleanupRef.current?.();
      setIsDraggingSplit(true);
      const rect = container.getBoundingClientRect();
      let latestPct: number | null = null;
      let dragRafId: number | null = null;
      const updateFromClientY = (clientY: number) => {
        if (rect.height <= 0) return;
        latestPct = Math.max(
          24,
          Math.min(76, Math.round(((clientY - rect.top) / rect.height) * 100)),
        );
        if (dragRafId === null) {
          dragRafId = window.requestAnimationFrame(() => {
            dragRafId = null;
            if (latestPct !== null) setDeskChartPct(latestPct);
          });
        }
      };
      updateFromClientY(e.clientY);
      const onMove = (ev: PointerEvent) => updateFromClientY(ev.clientY);
      const cleanup = () => {
        if (dragRafId !== null) {
          window.cancelAnimationFrame(dragRafId);
          dragRafId = null;
        }
        if (latestPct !== null) {
          setDeskChartPct(latestPct);
          try {
            window.localStorage.setItem(DESK_CHART_SPLIT_STORAGE_KEY, String(latestPct));
          } catch {
            // ignore storage errors
          }
          persistPreferences({ deskChartPct: latestPct });
        }
        setIsDraggingSplit(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        window.removeEventListener('blur', cleanup);
        if (activeDragCleanupRef.current === cleanup) {
          activeDragCleanupRef.current = null;
        }
      };
      activeDragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
      window.addEventListener('blur', cleanup);
    },
    [persistPreferences],
  );

  const handleResetDeskSplit = useCallback(() => {
    setDeskChartPct(DEFAULT_DESK_CHART_PCT);
    try {
      window.localStorage.setItem(DESK_CHART_SPLIT_STORAGE_KEY, String(DEFAULT_DESK_CHART_PCT));
    } catch {
      // ignore storage errors
    }
    persistPreferences({ deskChartPct: DEFAULT_DESK_CHART_PCT });
  }, [persistPreferences]);

  const handleDeskSplitKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        const delta = e.key === 'ArrowUp' ? -4 : 4;
        const next = Math.max(24, Math.min(76, deskChartPctRef.current + delta));
        setDeskChartPct(next);
        try {
          window.localStorage.setItem(DESK_CHART_SPLIT_STORAGE_KEY, String(next));
        } catch {
          // ignore storage errors
        }
        persistPreferences({ deskChartPct: next });
      } else if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        handleResetDeskSplit();
      }
    },
    [handleResetDeskSplit, persistPreferences],
  );

  const handleResetDeskChainWidth = useCallback(() => {
    setDeskChainWidthPx(null);
    try {
      window.localStorage.removeItem(DESK_CHAIN_WIDTH_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    persistPreferences({ deskChainWidthPx: null });
  }, [persistPreferences]);

  const handleStartDeskChainWidthDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const container = deskMainRef.current;
      if (!container) return;
      activeDragCleanupRef.current?.();
      setIsDraggingChainWidth(true);
      const rect = container.getBoundingClientRect();
      const maxWidth = Math.max(452, Math.min(760, Math.round(rect.width - 640)));
      let latestWidth: number | null = null;
      let dragRafId: number | null = null;
      const updateFromClientX = (clientX: number) => {
        if (rect.width <= 0) return;
        const raw = Math.round(clientX - rect.left - 8);
        latestWidth = Math.max(452, Math.min(maxWidth, raw));
        if (dragRafId === null) {
          dragRafId = window.requestAnimationFrame(() => {
            dragRafId = null;
            if (latestWidth !== null) setDeskChainWidthPx(latestWidth);
          });
        }
      };
      updateFromClientX(e.clientX);
      const onMove = (ev: PointerEvent) => updateFromClientX(ev.clientX);
      const cleanup = () => {
        if (dragRafId !== null) {
          window.cancelAnimationFrame(dragRafId);
          dragRafId = null;
        }
        if (latestWidth !== null) {
          setDeskChainWidthPx(latestWidth);
          try {
            window.localStorage.setItem(DESK_CHAIN_WIDTH_STORAGE_KEY, String(latestWidth));
          } catch {
            // ignore storage errors
          }
          persistPreferences({ deskChainWidthPx: latestWidth });
        }
        setIsDraggingChainWidth(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        window.removeEventListener('blur', cleanup);
        if (activeDragCleanupRef.current === cleanup) {
          activeDragCleanupRef.current = null;
        }
      };
      activeDragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
      window.addEventListener('blur', cleanup);
    },
    [persistPreferences],
  );

  const handleDeskChainWidthKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        const delta = e.key === 'ArrowLeft' ? -16 : 16;
        const containerW = deskMainRef.current?.getBoundingClientRect().width ?? 1440;
        const maxWidth = Math.max(452, Math.min(760, Math.round(containerW - 640)));
        const renderedW = Math.round(deskLeftPaneRef.current?.getBoundingClientRect().width ?? 0);
        const base =
          renderedW >= 452 ? renderedW : Math.min(maxWidth, deskChainWidthPxRef.current ?? 496);
        const next = Math.max(452, Math.min(maxWidth, base + delta));
        setDeskChainWidthPx(next);
        try {
          window.localStorage.setItem(DESK_CHAIN_WIDTH_STORAGE_KEY, String(next));
        } catch {
          // ignore storage errors
        }
        persistPreferences({ deskChainWidthPx: next });
      } else if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        handleResetDeskChainWidth();
      }
    },
    [handleResetDeskChainWidth, persistPreferences],
  );

  const handleResetDeskTicketWidth = useCallback(() => {
    setDeskTicketWidthPx(null);
    try {
      window.localStorage.removeItem(DESK_TICKET_WIDTH_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    persistPreferences({ deskTicketWidthPx: null });
  }, [persistPreferences]);

  const handleStartDeskTicketWidthDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const container = deskRightWorkAreaRef.current;
      if (!container) return;
      activeDragCleanupRef.current?.();
      setIsDraggingTicketWidth(true);
      const rect = container.getBoundingClientRect();
      const maxWidth = Math.max(280, Math.min(520, Math.round(rect.width - 420)));
      let latestWidth: number | null = null;
      let dragRafId: number | null = null;
      const updateFromClientX = (clientX: number) => {
        if (rect.width <= 0) return;
        const raw = Math.round(rect.right - clientX - 5);
        latestWidth = Math.max(280, Math.min(maxWidth, raw));
        if (dragRafId === null) {
          dragRafId = window.requestAnimationFrame(() => {
            dragRafId = null;
            if (latestWidth !== null) setDeskTicketWidthPx(latestWidth);
          });
        }
      };
      const onMove = (ev: PointerEvent) => updateFromClientX(ev.clientX);
      const cleanup = () => {
        if (dragRafId !== null) {
          window.cancelAnimationFrame(dragRafId);
          dragRafId = null;
        }
        if (latestWidth !== null) {
          setDeskTicketWidthPx(latestWidth);
          try {
            window.localStorage.setItem(DESK_TICKET_WIDTH_STORAGE_KEY, String(latestWidth));
          } catch {
            // ignore storage errors
          }
          persistPreferences({ deskTicketWidthPx: latestWidth });
        }
        setIsDraggingTicketWidth(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        window.removeEventListener('blur', cleanup);
        if (activeDragCleanupRef.current === cleanup) {
          activeDragCleanupRef.current = null;
        }
      };
      activeDragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
      window.addEventListener('blur', cleanup);
    },
    [persistPreferences],
  );

  const handleDeskTicketWidthKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        // Moving separator left widens the right Order Blade; moving right narrows it
        const delta = e.key === 'ArrowLeft' ? 16 : -16;
        const containerW = deskRightWorkAreaRef.current?.getBoundingClientRect().width ?? 940;
        const maxWidth = Math.max(280, Math.min(520, Math.round(containerW - 420)));
        const renderedW = Math.round(deskTicketPaneRef.current?.getBoundingClientRect().width ?? 0);
        const base =
          renderedW >= 280 ? renderedW : Math.min(maxWidth, deskTicketWidthPxRef.current ?? 328);
        const next = Math.max(280, Math.min(maxWidth, base + delta));
        setDeskTicketWidthPx(next);
        try {
          window.localStorage.setItem(DESK_TICKET_WIDTH_STORAGE_KEY, String(next));
        } catch {
          // ignore storage errors
        }
        persistPreferences({ deskTicketWidthPx: next });
      } else if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        handleResetDeskTicketWidth();
      }
    },
    [handleResetDeskTicketWidth, persistPreferences],
  );

  const handlePickChartTrigger = useCallback(
    (symbol: string, targetSubCents: number) => {
      const snap = snapshotRef.current;
      if (!snap) return;
      const normTarget = normalizeIndexSymbol(symbol);
      const activeAcct = snap.activeAccountNumber;
      const matching = snap.optionPositions.filter(
        (p) =>
          normalizeIndexSymbol(p.symbol) === normTarget &&
          p.tradable &&
          p.quantity > 0 &&
          (!activeAcct || p.accountNumber === activeAcct),
      );
      if (matching.length === 0) {
        pushToast(
          'info',
          `No Tradable ${normTarget || symbol.toUpperCase()} Position`,
          'Hold an open tradable option position on this symbol to arm an underlying trigger.',
        );
        return;
      }
      const preferred =
        matching.find((p) => p.optionId === liveSelectedQuoteRef.current?.optionId) ?? matching[0]!;
      soundEngine.playGlassyTick();
      setChartTriggerTarget({ optionId: preferred.optionId, targetSubCents });
    },
    [pushToast],
  );

  const handleSelectExpiration = useCallback(
    (expiration: string) => {
      const sym = snapshotRef.current?.activeChain?.symbol ?? 'SPY';
      soundEngine.playGlassyTick();
      // Instant 0ms active pill highlight via separate pendingExpiration state (NEVER mutate activeChain!)
      setPendingExpiration(expiration);
      void loadChain({
        symbol: sym,
        expiration,
        strikeRadius: strikeRadiusRef.current,
        autoRetarget: true,
        preferType: liveSelectedQuoteRef.current?.optionType ?? 'call',
      });
    },
    [loadChain],
  );

  const handleChangeStrikeRadius = useCallback(
    (radius: StrikeRadius) => {
      soundEngine.playGlassyTick();
      setStrikeRadius(radius);
      persistPreferences({ strikeRadius: radius });
      const chain = snapshotRef.current?.activeChain;
      if (!chain) return;
      // When shrinking radius and current strikes already cover it, slice locally in 0ms!
      if (radius < 50 && chain.strikes.length >= radius * 2 + 1) {
        return;
      }
      void loadChain({
        symbol: chain.symbol,
        expiration: chain.selectedExpiration,
        strikeRadius: radius,
        autoRetarget: false,
      });
    },
    [loadChain, persistPreferences],
  );

  const handleSelectContractFromLadder = useCallback((sel: LoadedTicketSelection) => {
    soundEngine.playGlassyTick();
    pendingChainRetargetRef.current = null;
    preferredStrikeOptionTypeRef.current = sel.quote.optionType;
    setDeskTicketMode('option');
    setSelectedOptionId(sel.quote.optionId);
    setSelectedQuoteFallback(sel.quote);
    setTicketAction(sel.action);
    setTicketLimitSubCents(roundToTick(sel.limitPriceSubCents, sel.quote.minTicks, 'nearest'));
    if (sel.action === 'STC' || sel.action === 'BTC') {
      // Always default to 1 contract for existing positions to prevent accidental full-size exits
      setTicketQty(1);
    }
  }, []);

  const loadPositionIntoTicket = useCallback(
    (pos: OptionPosition, mode: 'close' | 'add') => {
      soundEngine.playGlassyTick();
      pendingChainRetargetRef.current = null;
      preferredStrikeOptionTypeRef.current = pos.optionType;
      setDeskTicketMode('option');
      const q: OptionContractQuote = {
        optionId: pos.optionId,
        chainId: pos.chainId,
        symbol: pos.symbol,
        expirationDate: pos.expirationDate,
        strikeSubCents: pos.strikeSubCents,
        optionType: pos.optionType,
        multiplier: pos.multiplier,
        minTicks: pos.minTicks,
        bidSubCents: pos.bidSubCents,
        askSubCents: pos.askSubCents,
        markSubCents: pos.markSubCents,
        lastTradeSubCents: pos.lastTradeSubCents,
        priorCloseSubCents: pos.priorCloseSubCents,
        delta: pos.delta,
        gamma: pos.gamma,
        theta: pos.theta,
        vega: pos.vega,
        impliedVolatility: pos.impliedVolatility,
        openInterest: pos.openInterest,
        volume: pos.volume,
        quoteAsOfMs: pos.quoteAsOfMs,
        ...(pos.overnightMarkOnly ? { overnightMarkOnly: true } : {}),
        ...(pos.overnightStaleRth ? { overnightStaleRth: true } : {}),
      };
      setSelectedOptionId(pos.optionId);
      setSelectedQuoteFallback(q);
      const nextAction: OptionAction =
        mode === 'add'
          ? pos.positionType === 'short'
            ? 'STO'
            : 'BTO'
          : pos.positionType === 'short'
            ? 'BTC'
            : 'STC';
      setTicketAction(nextAction);
      setTicketQty(1);
      setTicketLimitSubCents(
        computeSideFavorableMidSubCents(
          nextAction === 'BTO' || nextAction === 'BTC' ? 'buy' : 'sell',
          pos.bidSubCents,
          pos.askSubCents,
          pos.minTicks,
          pos.markSubCents,
        ),
      );
      setCompactTab('order');
      const curChain = snapshotRef.current?.activeChain;
      const targetSym = normalizeIndexSymbol(pos.symbol);
      if (targetSym) setSelectedEquitySymbol(targetSym);
      if (
        normalizeIndexSymbol(curChain?.symbol) !== targetSym ||
        curChain?.selectedExpiration !== pos.expirationDate
      ) {
        if (normalizeIndexSymbol(curChain?.symbol) !== targetSym && targetSym) {
          chartFocusSeqRef.current += 1;
          setChartFocusRequest({ symbol: targetSym, seq: chartFocusSeqRef.current });
        }
        void loadChain({
          symbol: targetSym || pos.symbol,
          expiration: pos.expirationDate,
          strikeRadius: strikeRadiusRef.current,
          autoRetarget: false,
        });
      }
    },
    [loadChain],
  );

  const handleSelectContractFromPosition = useCallback(
    (pos: OptionPosition) => loadPositionIntoTicket(pos, 'close'),
    [loadPositionIntoTicket],
  );

  const handleAddToPosition = useCallback(
    (pos: OptionPosition) => loadPositionIntoTicket(pos, 'add'),
    [loadPositionIntoTicket],
  );

  const handleSelectOrderContract = useCallback(
    (order: BrokerOrder) => {
      const leg = order.legs[0];
      if (!leg) return;
      soundEngine.playGlassyTick();
      pendingChainRetargetRef.current = null;
      setDeskTicketMode('option');
      const curSnap = snapshotRef.current;
      const existingPos = curSnap?.optionPositions.find((p) => p.optionId === leg.optionId);
      if (existingPos) {
        loadPositionIntoTicket(existingPos, leg.positionEffect === 'open' ? 'add' : 'close');
        return;
      }

      const chainMatch = (() => {
        for (const row of curSnap?.activeChain?.strikes ?? []) {
          if (row.call?.optionId === leg.optionId) return row.call;
          if (row.put?.optionId === leg.optionId) return row.put;
        }
        return null;
      })();

      if (chainMatch) {
        preferredStrikeOptionTypeRef.current = chainMatch.optionType;
        setSelectedOptionId(chainMatch.optionId);
        setSelectedQuoteFallback(chainMatch);
      } else {
        if (leg.optionType === 'call' || leg.optionType === 'put') {
          preferredStrikeOptionTypeRef.current = leg.optionType;
        }
        setSelectedOptionId(leg.optionId);
        setSelectedQuoteFallback(null);
      }

      const action: OptionAction =
        leg.side === 'buy'
          ? leg.positionEffect === 'open'
            ? 'BTO'
            : 'BTC'
          : leg.positionEffect === 'open'
            ? 'STO'
            : 'STC';
      setTicketAction(action);
      if (order.limitPriceSubCents > 0) {
        setTicketLimitSubCents(order.limitPriceSubCents);
      }
      setTicketQty(privacyModeRef.current ? 1 : Math.max(1, order.remainingQuantity));
      setCompactTab('order');

      const sym = normalizeIndexSymbol(leg.symbol ?? order.chainSymbol);
      if (sym) setSelectedEquitySymbol(sym);
      const exp = leg.expirationDate;
      if (
        normalizeIndexSymbol(curSnap?.activeChain?.symbol) !== sym ||
        (exp && curSnap?.activeChain?.selectedExpiration !== exp)
      ) {
        if (normalizeIndexSymbol(curSnap?.activeChain?.symbol) !== sym && sym) {
          chartFocusSeqRef.current += 1;
          setChartFocusRequest({ symbol: sym, seq: chartFocusSeqRef.current });
        }
        void loadChain({
          symbol: sym,
          expiration: exp,
          strikeRadius: strikeRadiusRef.current,
          autoRetarget: false,
        });
      }
    },
    [loadChain, loadPositionIntoTicket],
  );

  const handleFlipCallPut = useCallback((target: 'call' | 'put') => {
    const curQuote = liveSelectedQuoteRef.current;
    const activeChain = snapshotRef.current?.activeChain;
    if (!curQuote || !activeChain) return;
    if (curQuote.optionType === target) return;
    if (normalizeIndexSymbol(activeChain.symbol) !== normalizeIndexSymbol(curQuote.symbol)) return;
    if (activeChain.selectedExpiration !== curQuote.expirationDate) return;
    const row = activeChain.strikes.find((s) => s.strikeSubCents === curQuote.strikeSubCents);
    const nextQuote = target === 'call' ? row?.call : row?.put;
    if (!nextQuote || nextQuote.expirationDate !== curQuote.expirationDate) return;

    soundEngine.playGlassyTick();
    preferredStrikeOptionTypeRef.current = target;
    setDeskTicketMode('option');
    setSelectedOptionId(nextQuote.optionId);
    setSelectedQuoteFallback(nextQuote);
    const heldPos = snapshotRef.current?.optionPositions.find(
      (p) => p.optionId === nextQuote.optionId,
    );
    let nextIsBuy: boolean;
    if (heldPos && heldPos.availableQty > 0) {
      const nextAct: OptionAction = heldPos.positionType === 'short' ? 'BTC' : 'STC';
      nextIsBuy = nextAct === 'BTC';
      setTicketAction(nextAct);
      setTicketQty(1);
    } else {
      const prevAct = ticketActionRef.current;
      const nextAct: OptionAction = prevAct === 'STO' ? 'STO' : 'BTO';
      nextIsBuy = nextAct === 'BTO';
      setTicketAction(nextAct);
      if (prevAct === 'STC' || prevAct === 'BTC') {
        setTicketQty(1);
      }
    }
    setTicketLimitSubCents(
      computeSideFavorableMidSubCents(
        nextIsBuy ? 'buy' : 'sell',
        nextQuote.bidSubCents,
        nextQuote.askSubCents,
        nextQuote.minTicks,
        nextQuote.markSubCents,
      ),
    );
  }, []);

  const {
    handleSubmitOrder,
    handleDirectLadderOrder,
    handleQuickBuy,
    handleQuickExit,
    handleFlattenPosition,
    handleFlattenContract,
    handleFlattenAllPositions,
    handleWalkOrder,
    handleCancelOrder,
    handleCancelAll,
    handleUnlockReconciling,
    handleCreatePriceTrigger,
    handleMovePriceTrigger,
    handleCancelPriceTrigger,
    handleSubmitEquityOrder,
    handleCancelEquityOrder,
    handleWalkEquityOrder,
    handleFlattenEquityPosition,
  } = useOrderActions({
    isFrozenQuotes,
    isChainLoadingRef,
    snapshotRef,
    orderTypeRef,
    ticketQtyRef,
    smartFastPaceRef,
    smartFallbackToMarketRef,
    privacyModeRef,
    optimisticOrdersRef,
    flatteningAllRef,
    flatteningOptionIdsRef,
    cancellingAllRef,
    pendingWalkInFlightRef,
    pendingCancelInFlightRef,
    setSnapshot,
    setIsCancellingAll,
    setIsFlatteningAll,
    setFlatteningOptionIds,
    setPendingCancels,
    setPendingWalks,
    triggerRowFlash,
    pushToast,
  });

  const [rollTargetKey, setRollTargetKey] = useState<{
    optionId: string;
    accountNumber: string;
  } | null>(null);

  const rollTargetPosition = useMemo(() => {
    if (!rollTargetKey || !snapshot) return null;
    if (
      snapshot.activeAccountNumber &&
      rollTargetKey.accountNumber !== snapshot.activeAccountNumber
    ) {
      return null;
    }
    return (
      snapshot.optionPositions.find(
        (p) =>
          p.optionId === rollTargetKey.optionId &&
          p.accountNumber === rollTargetKey.accountNumber &&
          p.quantity > 0,
      ) ?? null
    );
  }, [rollTargetKey, snapshot]);

  useEffect(() => {
    if (rollTargetKey && !rollTargetPosition) {
      setRollTargetKey(null);
    }
  }, [rollTargetKey, rollTargetPosition]);

  const [deskTicketMode, setDeskTicketMode] = useState<'option' | 'equity'>('option');
  const deskTicketModeRef = useRef<'option' | 'equity'>(deskTicketMode);
  deskTicketModeRef.current = deskTicketMode;
  const [requestedHoldingsTab, setRequestedHoldingsTab] = useState<{
    tab: HoldingsTab;
    nonce: number;
  } | null>(null);

  const handleRequestFlattenAll = useCallback(async () => {
    const snap = snapshotRef.current;
    const activeAcct = snap?.activeAccountNumber;
    if (!snap || !activeAcct || snap.policy.mode !== 'LIVE') {
      pushToast('warning', 'Flatten All Blocked', 'Enable LIVE mode with an active account first.');
      return;
    }
    const hasOpt = snap.optionPositions.some(
      (p) => p.accountNumber === activeAcct && p.tradable && p.quantity > 0,
    );
    const hasEq = snap.equityPositions.some(
      (p) => p.accountNumber === activeAcct && p.tradable && p.quantity > 0,
    );
    if (!hasOpt && !hasEq) {
      pushToast('info', 'No Tradable Positions', 'Nothing open to flatten in active account.');
      return;
    }
    setFlattenAllModalOpen(true);
  }, [pushToast]);

  const handleConfirmFlattenAll = useCallback(async () => {
    try {
      await handleFlattenAllPositions();
    } finally {
      setFlattenAllModalOpen(false);
    }
  }, [handleFlattenAllPositions]);

  const [selectedEquitySymbol, setSelectedEquitySymbol] = useState<string | null>(null);

  const handleTradeSharesForSymbol = useCallback(
    (sym: string) => {
      const norm = sym.trim().toUpperCase();
      if (norm) setSelectedEquitySymbol(norm);
      handleSelectSymbol(sym);
      setDeskTicketMode('equity');
      setCompactTab('order');
    },
    [handleSelectSymbol],
  );

  const handleOpenRollPosition = useCallback((pos: OptionPosition) => {
    setRollTargetKey({ optionId: pos.optionId, accountNumber: pos.accountNumber });
  }, []);

  const handleStageRollTarget = useCallback(
    (target: OptionContractQuote, sourcePos: OptionPosition) => {
      const nextAction: OptionAction = sourcePos.positionType === 'short' ? 'STO' : 'BTO';
      const isBuySide = nextAction === 'BTO';
      preferredStrikeOptionTypeRef.current = target.optionType;
      setDeskTicketMode('option');
      setSelectedOptionId(target.optionId);
      setSelectedQuoteFallback(target);
      setTicketAction(nextAction);
      setTicketQty(privacyModeRef.current ? 1 : Math.max(1, sourcePos.quantity));
      const mid = computeSideFavorableMidSubCents(
        isBuySide ? 'buy' : 'sell',
        target.bidSubCents,
        target.askSubCents,
        target.minTicks,
        target.markSubCents,
      );
      setTicketLimitSubCents(mid > 0 ? mid : target.markSubCents);
      setCompactTab('order');
      const normSym = normalizeIndexSymbol(target.symbol);
      if (normSym) setSelectedEquitySymbol(normSym);
      if (
        normalizeIndexSymbol(snapshotRef.current?.activeChain?.symbol) !== normSym ||
        snapshotRef.current?.activeChain?.selectedExpiration !== target.expirationDate
      ) {
        void loadChain({
          symbol: normSym,
          expiration: target.expirationDate,
          strikeRadius: strikeRadiusRef.current,
          autoRetarget: false,
        });
      }
      pushToast(
        'info',
        `Roll Target Staged (${nextAction})`,
        `${target.symbol} ${formatStrikeCompact(target.strikeSubCents)}${target.optionType === 'call' ? 'C' : 'P'} ${target.expirationDate} loaded in Quick Ticket.`,
      );
    },
    [loadChain, pushToast],
  );

  const handleFlattenAndStageRoll = useCallback(
    async (sourcePos: OptionPosition, target: OptionContractQuote): Promise<boolean> => {
      const flattened = await handleFlattenPosition(sourcePos);
      if (!flattened) return false;
      handleStageRollTarget(target, sourcePos);
      return true;
    },
    [handleFlattenPosition, handleStageRollTarget],
  );

  const handleChangeLeftPaneView = useCallback(
    (next: 'chain' | 'ladder') => {
      if (next === 'ladder') {
        setHasMountedLadder(true);
      }
      setLeftPaneView(next);
      try {
        window.localStorage.setItem(LEFT_PANE_VIEW_STORAGE_KEY, next);
      } catch {
        // ignore
      }
      persistPreferences({ leftPaneView: next });
    },
    [persistPreferences],
  );

  const handleSwitchLeftPaneToChain = useCallback(
    () => handleChangeLeftPaneView('chain'),
    [handleChangeLeftPaneView],
  );
  const handleSwitchLeftPaneToLadder = useCallback(
    () => handleChangeLeftPaneView('ladder'),
    [handleChangeLeftPaneView],
  );

  const handleOpenLadderForPosition = useCallback(
    (pos: OptionPosition) => {
      loadPositionIntoTicket(pos, 'close');
      if (workspaceViewRef.current !== 'desk') {
        handleChangeWorkspaceView('desk');
      }
      handleChangeLeftPaneView('ladder');
      setCompactTab('chain');
    },
    [loadPositionIntoTicket, handleChangeWorkspaceView, handleChangeLeftPaneView],
  );

  const handleToggleLeftPaneView = useCallback(() => {
    soundEngine.playGlassyTick();
    if (workspaceViewRef.current !== 'desk') handleChangeWorkspaceView('desk');
    handleChangeLeftPaneView(leftPaneView === 'chain' ? 'ladder' : 'chain');
    setCompactTab('chain');
  }, [handleChangeWorkspaceView, handleChangeLeftPaneView, leftPaneView]);

  const handleToggleTicketAssetClass = useCallback(() => {
    soundEngine.playGlassyTick();
    if (workspaceViewRef.current !== 'desk') handleChangeWorkspaceView('desk');
    setDeskTicketMode((m) => (m === 'option' ? 'equity' : 'option'));
    setCompactTab('order');
  }, [handleChangeWorkspaceView]);

  const handleSelectHoldingsTab = useCallback(
    (tab: HoldingsTab) => {
      soundEngine.playGlassyTick();
      if (workspaceViewRef.current !== 'desk') handleChangeWorkspaceView('desk');
      setRequestedHoldingsTab((prev) => ({ tab, nonce: (prev?.nonce ?? 0) + 1 }));
      setCompactTab('holdings');
    },
    [handleChangeWorkspaceView],
  );

  /* ==================== Global Keyboard Shortcuts ==================== */

  const activeChartTriggerPos = useMemo(
    () =>
      chartTriggerTarget
        ? (snapshot?.optionPositions.find((p) => p.optionId === chartTriggerTarget.optionId) ?? null)
        : null,
    [chartTriggerTarget, snapshot?.optionPositions],
  );

  useEffect(() => {
    if (chartTriggerTarget && !activeChartTriggerPos) {
      setChartTriggerTarget(null);
    }
  }, [chartTriggerTarget, activeChartTriggerPos]);

  const handleConsumeChartFocusRequest = useCallback(() => {
    setChartFocusRequest(null);
  }, []);

  const anyModalOpen =
    oauthModalOpen ||
    auditDrawerOpen ||
    helpModalOpen ||
    spreadBuilderOpen ||
    commandPaletteOpen ||
    flattenAllModalOpen ||
    activeChartTriggerPos !== null ||
    rollTargetPosition !== null;

  const timeframeSeqRef = useRef<number>(0);
  const [timeframeHotkeyRequest, setTimeframeHotkeyRequest] = useState<{
    timeframeId: NormalizedTimeframeId;
    targetView: WorkspaceView;
    seq: number;
  } | null>(null);
  const handleConsumeTimeframeRequest = useCallback(() => {
    setTimeframeHotkeyRequest(null);
  }, []);

  useHotkeys({
    modalOpen: anyModalOpen,
    customBindings: hotkeyOverrides,
    onOpenCommandPalette: () => {
      soundEngine.playGlassyTick();
      setCommandPaletteOpen((o) => !o);
    },
    onFocusTickerSearch: () => {
      soundEngine.playGlassyTick();
      setCommandPaletteOpen(true);
    },
    onSelectTimeframe: (timeframeId) => {
      soundEngine.playGlassyTick();
      timeframeSeqRef.current += 1;
      setTimeframeHotkeyRequest({
        timeframeId,
        targetView: workspaceViewRef.current,
        seq: timeframeSeqRef.current,
      });
    },
    onSelect0Dte: () => {
      const firstExp = snapshotRef.current?.activeChain?.expirations[0];
      if (firstExp) handleSelectExpiration(firstExp);
    },
    onMoveStrike: (delta) => {
      const visible = getVisibleStrikes(
        snapshotRef.current?.activeChain ?? null,
        strikeRadiusRef.current,
      );
      if (visible.length === 0) return;
      const curOptId = selectedOptionIdRef.current;
      let curIdx = -1;
      if (curOptId) {
        curIdx = visible.findIndex(
          (r) => r.call?.optionId === curOptId || r.put?.optionId === curOptId,
        );
      }
      if (curIdx < 0) {
        curIdx = Math.max(0, Math.min(visible.length - 1, focusedStrikeIndexRef.current));
      }
      const nextIdx = Math.max(0, Math.min(visible.length - 1, curIdx + delta));
      setFocusedStrikeIndex(nextIdx);
      const row = visible[nextIdx];
      const preferPut = preferredStrikeOptionTypeRef.current === 'put';
      const q = preferPut ? (row?.put ?? row?.call) : (row?.call ?? row?.put);
      if (q) {
        setSelectedOptionId(q.optionId);
        setSelectedQuoteFallback(q);
        const curAction = ticketActionRef.current;
        let nextAction: OptionAction = curAction;
        if (curAction === 'STC' || curAction === 'BTC') {
          const heldPos = snapshotRef.current?.optionPositions.find(
            (p) => p.optionId === q.optionId && p.availableQty > 0,
          );
          if (heldPos) {
            nextAction = heldPos.positionType === 'short' ? 'BTC' : 'STC';
            setTicketAction(nextAction);
            setTicketQty(1);
          } else {
            nextAction = 'BTO';
            setTicketAction('BTO');
            setTicketQty(1);
          }
        }
        const isBuy = nextAction === 'BTO' || nextAction === 'BTC';
        setTicketLimitSubCents(
          computeSideFavorableMidSubCents(
            isBuy ? 'buy' : 'sell',
            q.bidSubCents,
            q.askSubCents,
            q.minTicks,
            q.markSubCents,
          ),
        );
      }
    },
    onSwitchExpiration: (delta) => {
      const exps = snapshotRef.current?.activeChain?.expirations ?? [];
      const cur = snapshotRef.current?.activeChain?.selectedExpiration;
      if (exps.length === 0 || !cur) return;
      const idx = exps.indexOf(cur);
      if (idx < 0) return;
      const nextExp = exps[Math.max(0, Math.min(exps.length - 1, idx + delta))];
      if (nextExp && nextExp !== cur) handleSelectExpiration(nextExp);
    },
    onFlipCallPut: handleFlipCallPut,
    onSetOrderType: handleChangeOrderType,
    onPegBid: () => ticketRef.current?.pegBid(),
    onPegMid: () => ticketRef.current?.pegMid(),
    onPegAsk: () => ticketRef.current?.pegAsk(),
    onStepTick: (delta) => ticketRef.current?.stepTick(delta),
    onAdjustQty: (delta) => ticketRef.current?.adjustQty(delta),
    onTicketPrimarySubmit: () => {
      resolvePrimarySubmitTicketHandle({
        deskTicketMode: deskTicketModeRef.current,
        optionTicket: ticketRef.current,
        equityTicket: equityTicketRef.current,
      })?.triggerPrimarySubmit();
    },
    onCancelAll: () => void handleCancelAll(),
    onRefresh: () => void handleRefresh(),
    onToggleHelpModal: () => setHelpModalOpen((o) => !o),
    onTogglePrivacyMode: handleTogglePrivacyMode,
    onToggleLeftPaneView: handleToggleLeftPaneView,
    onToggleTicketAssetClass: handleToggleTicketAssetClass,
    onSelectHoldingsTab: handleSelectHoldingsTab,
    onToggleAuditDrawer: () => {
      soundEngine.playGlassyTick();
      setAuditDrawerOpen((o) => !o);
    },
    onToggleTheme: handleToggleTheme,
    onEscape: () => {
      if (ticketRef.current?.cancelPendingConfirm()) {
        return;
      }
      if (equityTicketRef.current?.cancelPendingConfirm()) {
        return;
      }
      setCommandPaletteOpen(false);
      setOauthModalOpen(false);
      setAuditDrawerOpen(false);
      setHelpModalOpen(false);
      setSpreadBuilderOpen(false);
      setFlattenAllModalOpen(false);
      setRollTargetKey(null);
      setChartTriggerTarget(null);
      // Only blur activeElement when focus is inside an editable input/textarea/select!
      if (isEditableElement(document.activeElement)) {
        document.activeElement.blur();
      }
    },
    onMobileTabSwitch: (tab) => setCompactTab(tab),
    onWorkspaceViewSwitch: (view) => {
      soundEngine.playGlassyTick();
      handleChangeWorkspaceView(view);
    },
  });

  const handleOpenAuthModal = useCallback(() => setOauthModalOpen(true), []);
  const handleOpenAuditDrawer = useCallback(() => setAuditDrawerOpen(true), []);
  const handleOpenHelpModal = useCallback(() => setHelpModalOpen(true), []);
  const handleOpenSpreadBuilder = useCallback(() => {
    soundEngine.playGlassyTick();
    setSpreadBuilderOpen(true);
  }, []);
  const handleOpenCommandPalette = useCallback(() => {
    soundEngine.playGlassyTick();
    setCommandPaletteOpen(true);
  }, []);
  const handleRefreshSync = useCallback(() => {
    void handleRefresh();
  }, [handleRefresh]);

  const activeChainQuotes = useMemo(() => {
    if (!spreadBuilderOpen || !liveActiveChain) return [];
    const quotes: OptionContractQuote[] = [];
    for (const row of liveActiveChain.strikes) {
      if (row.call) quotes.push(row.call);
      if (row.put) quotes.push(row.put);
    }
    return quotes;
  }, [spreadBuilderOpen, liveActiveChain]);

  const getCurrentWorkspaceLayout = useCallback(
    () =>
      captureCurrentWorkspaceLayout({
        workspaceView,
        leftPaneView,
        deskChartPct,
        deskChainWidthPx,
        deskTicketWidthPx,
        strikeRadius,
        orderType,
        smartFastPace,
        smartFallbackToMarket,
        themeMode,
      }),
    [
      workspaceView,
      leftPaneView,
      deskChartPct,
      deskChainWidthPx,
      deskTicketWidthPx,
      strikeRadius,
      orderType,
      smartFastPace,
      smartFallbackToMarket,
      themeMode,
    ],
  );

  const handleApplyWorkspacePreset = useCallback(
    (
      preset: WorkspacePreset,
      options: { applyHotkeys: boolean; preferencesPatch: Record<string, unknown> },
    ) => {
      const { layout } = preset;
      setWorkspaceView(layout.workspaceView);
      setLeftPaneView(layout.desk.leftPaneView);
      setDeskChartPct(layout.desk.deskChartPct);
      setDeskChainWidthPx(layout.desk.deskChainWidthPx);
      setDeskTicketWidthPx(layout.desk.deskTicketWidthPx);
      setStrikeRadius(layout.preferences.strikeRadius);
      setOrderType(layout.preferences.orderType);
      setSmartFastPace(layout.preferences.smartFastPace);
      setSmartFallbackToMarket(layout.preferences.smartFallbackToMarket);
      if (layout.preferences.themeMode) {
        setThemeMode(layout.preferences.themeMode);
      }
      if (options.applyHotkeys && preset.hotkeyOverrides) {
        setHotkeyOverrides(loadHotkeyOverrides());
      }
      persistPreferences(options.preferencesPatch);
      setActivePresetId(preset.id);
      setWorkspacePresetNonce((n) => n + 1);
      soundEngine.playGlassyTick();
      pushToast('info', 'Workspace Preset Applied', preset.name);
    },
    [persistPreferences, pushToast],
  );

  const freshnessListenersRef = useRef<Set<() => void>>(new Set());
  const freshnessLastPollMsRef = useRef<number>(0);
  const freshnessStore = useMemo<FreshnessStore>(
    () => ({
      getLastPollSuccessMs: () => freshnessLastPollMsRef.current,
      subscribe: (listener) => {
        freshnessListenersRef.current.add(listener);
        return () => {
          freshnessListenersRef.current.delete(listener);
        };
      },
    }),
    [],
  );
  const latestFreshnessPollMs =
    snapshot?.lastQuotePollSuccessMs ?? snapshot?.lastPollSuccessMs ?? 0;
  freshnessLastPollMsRef.current = latestFreshnessPollMs;
  useEffect(() => {
    for (const listener of freshnessListenersRef.current) {
      listener();
    }
  }, [latestFreshnessPollMs]);

  const selectedContractLevelsRef = useRef<{
    label: string;
    strikePrice: number;
    breakevenPrice: number | null;
    isCall: boolean;
  } | null>(null);

  // Project currently selected contract Strike & Breakeven LIVE onto the Hero Chart!
  const selectedContractLevels = useMemo(() => {
    const q = liveSelectedQuote;
    const activeSym = normalizeIndexSymbol(snapshot?.activeChain?.symbol);
    if (!q || !activeSym || normalizeIndexSymbol(q.symbol) !== activeSym) {
      selectedContractLevelsRef.current = null;
      return null;
    }
    const strikePrice = q.strikeSubCents / SUBCENTS_PER_DOLLAR;
    if (!Number.isFinite(strikePrice) || strikePrice <= 0) {
      selectedContractLevelsRef.current = null;
      return null;
    }
    const isBuySide = ticketAction === 'BTO' || ticketAction === 'BTC';
    const safeBid = q.bidSubCents > 0 ? roundToTick(q.bidSubCents, q.minTicks, 'down') : 0;
    const safeAsk = q.askSubCents > 0 ? roundToTick(q.askSubCents, q.minTicks, 'up') : 0;
    const liveTouch = isBuySide
      ? safeAsk > 0
        ? safeAsk
        : q.markSubCents
      : safeBid > 0
        ? safeBid
        : q.markSubCents;
    const isTightSpread =
      safeBid <= 0 ||
      safeAsk <= 0 ||
      isTightOneTickSpread(q.bidSubCents, q.askSubCents, q.minTicks);
    const smartStart = isTightSpread
      ? liveTouch
      : computeSideFavorableMidSubCents(
          isBuySide ? 'buy' : 'sell',
          q.bidSubCents,
          q.askSubCents,
          q.minTicks,
          q.markSubCents,
        );
    const premSubCents =
      orderType === 'market'
        ? liveTouch
        : orderType === 'smart_chase'
          ? smartStart
          : ticketLimitSubCents > 0
            ? ticketLimitSubCents
            : q.markSubCents;
    const premDollars = premSubCents > 0 ? premSubCents / SUBCENTS_PER_DOLLAR : 0;
    const isCall = q.optionType === 'call';
    const rawBe = isCall ? strikePrice + premDollars : strikePrice - premDollars;
    const breakevenPrice = premDollars > 0 && rawBe > 0 ? rawBe : null;
    const label = `${formatStrikeCompact(q.strikeSubCents)}${isCall ? 'C' : 'P'}`;
    const prev = selectedContractLevelsRef.current;
    if (
      prev &&
      prev.label === label &&
      prev.strikePrice === strikePrice &&
      prev.breakevenPrice === breakevenPrice &&
      prev.isCall === isCall
    ) {
      return prev;
    }
    const next = { label, strikePrice, breakevenPrice, isCall };
    selectedContractLevelsRef.current = next;
    return next;
  }, [liveSelectedQuote, snapshot?.activeChain?.symbol, orderType, ticketAction, ticketLimitSubCents]);

  const ticketUnderlyingPriceSubCents = useMemo(() => {
    if (!liveSelectedQuote) {
      return snapshot?.activeChain?.underlyingPriceSubCents ?? 0;
    }
    const selectedSym = normalizeIndexSymbol(liveSelectedQuote.symbol);
    if (
      snapshot?.activeChain &&
      normalizeIndexSymbol(snapshot.activeChain.symbol) === selectedSym &&
      snapshot.activeChain.underlyingPriceSubCents > 0
    ) {
      return snapshot.activeChain.underlyingPriceSubCents;
    }
    const fromQuotes =
      snapshot?.underlyingQuotes?.[selectedSym] ??
      snapshot?.underlyingQuotes?.[liveSelectedQuote.symbol.toUpperCase()];
    if (fromQuotes && fromQuotes > 0) return fromQuotes;
    const fromPulse = snapshot?.marketPulse?.find(
      (m) => normalizeIndexSymbol(m.symbol) === selectedSym && m.priceSubCents > 0,
    )?.priceSubCents;
    return fromPulse ?? 0;
  }, [liveSelectedQuote, snapshot?.activeChain, snapshot?.underlyingQuotes, snapshot?.marketPulse]);

  const activeChainSymbolUpper = snapshot?.activeChain?.symbol?.trim().toUpperCase() ?? null;
  const equityTicketSymbol = (selectedEquitySymbol ?? activeChainSymbolUpper ?? 'SPY').trim().toUpperCase();
  const equityTicketPosition = useMemo(
    () =>
      snapshot?.equityPositions.find(
        (p) =>
          p.symbol.toUpperCase() === equityTicketSymbol &&
          (!snapshot.activeAccountNumber || p.accountNumber === snapshot.activeAccountNumber),
      ) ?? null,
    [snapshot?.equityPositions, snapshot?.activeAccountNumber, equityTicketSymbol],
  );
  const equityTicketSpotSubCents = useMemo(() => {
    if (
      snapshot?.activeChain &&
      snapshot.activeChain.symbol.trim().toUpperCase() === equityTicketSymbol &&
      snapshot.activeChain.underlyingPriceSubCents > 0
    ) {
      return snapshot.activeChain.underlyingPriceSubCents;
    }
    const fromQuotes = snapshot?.underlyingQuotes?.[equityTicketSymbol];
    if (fromQuotes && fromQuotes > 0) return fromQuotes;
    if (equityTicketPosition && equityTicketPosition.lastPriceSubCents > 0) {
      return equityTicketPosition.lastPriceSubCents;
    }
    const fromPulse = snapshot?.marketPulse?.find(
      (m) => m.symbol.trim().toUpperCase() === equityTicketSymbol && m.priceSubCents > 0,
    )?.priceSubCents;
    return fromPulse ?? 0;
  }, [snapshot?.activeChain, snapshot?.underlyingQuotes, snapshot?.marketPulse, equityTicketSymbol, equityTicketPosition]);

  const bootReadiness = useMemo(
    () =>
      computeBootReadiness({
        authState,
        snapshot,
        wsStatus,
        workspaceView,
        initialChartReady,
      }),
    [authState, snapshot, wsStatus, workspaceView, initialChartReady],
  );

  /* ==================== Unauthorized Local Bootstrap Gate ==================== */

  if (authState === 'unauthorized') {
    const isLoopbackHost =
      typeof window === 'undefined' ||
      window.location.hostname === '127.0.0.1' ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '::1' ||
      window.location.hostname === '[::1]' ||
      window.location.hostname.endsWith('.localhost');

    const showAccessTokenForm = accessTokenEnabled || !isLoopbackHost;

    return (
      <div className="h-full w-full flex items-center justify-center bg-[var(--bg-void)] p-6">
        <div className="max-w-md w-full rounded-xl arc-modal p-6 text-center space-y-4">
          <div className="mx-auto flex items-center justify-center">
            <BetterRobinhoodMark size={44} tone="live" />
          </div>
          <div>
            <h1 className="font-display font-bold text-lg text-[var(--text-primary)]">
              {showAccessTokenForm ? 'Access Token Required' : 'Local Session Required'}
            </h1>
            {!showAccessTokenForm ? (
              <p className="text-xs text-[var(--text-secondary)] mt-1.5 leading-relaxed">
                For execution security, open Better Robinhood using the one-time launch URL printed by the
                local CLI (<code className="font-mono-num text-[var(--tone-bull-text)]">#code=...</code>) so an
                HttpOnly session cookie and CSRF token can be established.
              </p>
            ) : (
              <p className="text-xs text-[var(--text-secondary)] mt-1.5 leading-relaxed">
                Enter your self-hosted <code className="font-mono-num text-[var(--tone-bull-text)]">RH_ACCESS_TOKEN</code>{' '}
                to unlock this dashboard, or reload / retry the session check.
              </p>
            )}
            {showAccessTokenForm && (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const trimmed = accessTokenDraft.trim();
                  if (!trimmed || unlockingToken) return;
                  setUnlockingToken(true);
                  setAuthError(null);
                  try {
                    const res = await cockpitApi.unlockWithAccessToken(trimmed);
                    setAccessTokenEnabled(true);
                    setAccessTokenDraft('');
                    if (res.snapshot) {
                      setSnapshot(res.snapshot);
                      setAuthState('authenticated');
                    } else {
                      void bootstrapSession();
                    }
                  } catch (err) {
                    setAuthError(
                      err instanceof Error ? err.message : 'Invalid access token',
                    );
                  } finally {
                    setUnlockingToken(false);
                  }
                }}
                className="mt-3 flex items-center gap-1.5"
              >
                <input
                  type="password"
                  value={accessTokenDraft}
                  onChange={(e) => setAccessTokenDraft(e.target.value)}
                  placeholder="Enter RH_ACCESS_TOKEN…"
                  aria-label="Self-hosted access token"
                  className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-[var(--bg-void)] border border-[var(--border-elevated)] font-mono-num text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--om-bull)]"
                />
                <button
                  type="submit"
                  disabled={unlockingToken || accessTokenDraft.trim().length === 0}
                  className="arc-pressable h-8 px-3.5 rounded-lg bg-[var(--cta-bull-bg)] text-[var(--accent-foreground)] hover:bg-[var(--cta-bull-hover)] text-xs font-display font-bold shrink-0 disabled:opacity-50"
                >
                  {unlockingToken ? 'Unlocking…' : 'Unlock'}
                </button>
              </form>
            )}
            {authError && (
              <div className="mt-2.5 text-data font-mono-num text-[var(--tone-warn-text)] bg-[var(--tone-warn-bg)] border border-[var(--tone-warn-border)] rounded-lg px-2.5 py-1.5">
                {authError}
              </div>
            )}
          </div>
          <div className="flex items-center justify-center gap-2">
            {isLoopbackHost ? (
              <>
                <button
                  type="button"
                  onClick={() => void bootstrapSession()}
                  className="arc-pressable inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[var(--cta-bull-bg)] text-[var(--accent-foreground)] hover:bg-[var(--cta-bull-hover)] text-xs font-display font-bold"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> Retry Session Check
                </button>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="arc-pressable inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[var(--border-elevated)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] text-xs font-display font-medium"
                >
                  Reload Page
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="arc-pressable inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[var(--cta-bull-bg)] text-[var(--accent-foreground)] hover:bg-[var(--cta-bull-hover)] text-xs font-display font-bold"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> Reload Page
                </button>
                <button
                  type="button"
                  onClick={() => void bootstrapSession()}
                  className="arc-pressable inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[var(--border-elevated)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] text-xs font-display font-medium"
                >
                  Retry Session Check
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <PrivacyModeProvider value={privacyMode}>
    <BootSplash readiness={bootReadiness} />
    <div className="relative h-full w-full flex flex-col overflow-hidden bg-[var(--bg-void)]">
      {/* Compact SIM Telemetry Strip */}
      {isSim && (
        <div className="relative z-30 h-5 shrink-0 bg-[var(--bg-panel)] border-b border-[var(--tone-warn-border)] px-2.5 flex items-center justify-between text-compact font-mono-num">
          <span className="inline-flex items-center gap-1.5 font-semibold tracking-wider text-[var(--tone-warn-text)]">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--om-warn)]" aria-hidden="true" />
            <span>SIMULATION MODE ACTIVE</span>
            <span className="text-[var(--text-muted)]">·</span>
            <span className="text-[var(--text-secondary)] font-medium">
              FAKE ROBINHOOD MCP · NO REAL ORDERS ROUTED
            </span>
          </span>
          <span className="text-[var(--text-muted)] hidden sm:inline">BETTER ROBINHOOD // SIM</span>
        </div>
      )}

      {/* 46px Flat Matte Top Status & Safety Bar */}
      <TopBar
        snapshot={snapshot}
        freshnessStore={freshnessStore}
        wsStatus={wsStatus}
        workspaceView={workspaceView}
        themeMode={themeMode}
        privacyMode={privacyMode}
        safetyMode={safetyMode}
        armedExpiresAtMs={armedExpiresAtMs}
        armedTotalSec={armedTotalSec}
        armedTriggerCount={armedTriggerCount}
        workingOrderCount={workingOrderCount}
        soundEnabled={soundEnabled}
        isRefreshing={isRefreshing}
        isCancellingAll={isCancellingAll}
        isSwitchingAccount={switchingAccountNumber !== null}
        onChangeWorkspaceView={handleChangeWorkspaceView}
        onToggleTheme={handleToggleTheme}
        onTogglePrivacyMode={handleTogglePrivacyMode}
        onToggleSound={handleToggleSound}
        onRefresh={handleRefreshSync}
        onSelectAccount={handleSelectAccount}
        onToggleTradingMode={handleToggleTradingMode}
        onUpdatePolicy={handleUpdatePolicy}
        onSetArmed={handleSetArmed}
        onCancelAll={handleCancelAll}
        onOpenCommandPalette={handleOpenCommandPalette}
        onOpenAuthModal={handleOpenAuthModal}
        onOpenAuditDrawer={handleOpenAuditDrawer}
        onOpenHelpModal={handleOpenHelpModal}
        onOpenSpreadBuilder={handleOpenSpreadBuilder}
        onSelectSymbol={handleSelectSymbol}
        activePresetId={activePresetId}
        hotkeyOverrides={hotkeyOverrides}
        getCurrentWorkspaceLayout={getCurrentWorkspaceLayout}
        onApplyWorkspacePreset={handleApplyWorkspacePreset}
        hasPendingUpdate={
          desktopUpdate.state.status === 'downloaded' ||
          desktopUpdate.webUpdate.status === 'web-available' ||
          desktopUpdate.webUpdate.status === 'bundle-stale'
        }
        isDownloadingUpdate={desktopUpdate.state.status === 'downloading'}
        downloadingVersionLabel={
          desktopUpdate.state.status === 'downloading' ? desktopUpdate.state.version : null
        }
        downloadingPercent={
          desktopUpdate.state.status === 'downloading' ? desktopUpdate.state.percent : null
        }
        updateVersionLabel={
          desktopUpdate.state.status === 'downloaded'
            ? desktopUpdate.state.version
            : desktopUpdate.webUpdate.status === 'web-available' ||
                desktopUpdate.webUpdate.status === 'bundle-stale'
              ? desktopUpdate.webUpdate.version
              : null
        }
        updateReleaseUrl={
          desktopUpdate.state.status === 'downloaded'
            ? (desktopUpdate.state.releaseUrl ?? null)
            : desktopUpdate.webUpdate.status === 'web-available'
              ? desktopUpdate.webUpdate.releaseUrl
              : null
        }
        isCheckingUpdates={desktopUpdate.checking}
        onCheckForUpdates={() => {
          void desktopUpdate.checkForUpdates();
        }}
        onApplyUpdate={() => {
          if (desktopUpdate.state.status === 'downloaded') {
            void desktopUpdate.restartToUpdate();
          } else if (desktopUpdate.webUpdate.status === 'bundle-stale') {
            desktopUpdate.reloadPage();
          } else if (
            desktopUpdate.webUpdate.status === 'web-available' &&
            desktopUpdate.webUpdate.releaseUrl
          ) {
            window.open(desktopUpdate.webUpdate.releaseUrl, '_blank', 'noopener,noreferrer');
          }
        }}
      />

      {/* Rate-Limit or Frozen Telemetry Warning Strip */}
      {(isFrozenQuotes && snapshot) || isRateLimited ? (
        <div className="relative z-20 shrink-0 px-2.5 py-1 bg-[var(--banner-danger-bg)] border-b border-[var(--banner-danger-border)] flex items-center justify-between gap-2 text-data text-[var(--banner-danger-text)]">
          <span className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="w-3.5 h-3.5 text-[var(--om-bear)] shrink-0" />
            {isRateLimited
              ? 'Robinhood MCP rate limit backoff active. Cancels remain active.'
              : 'Quotes are FROZEN. New entries & exits are blocked until fresh telemetry resumes; CANCEL ALL stays active.'}
          </span>
          <button
            type="button"
            onClick={handleRefreshSync}
            className="arc-pressable px-2 py-0.5 rounded bg-[var(--tone-bear-bg)] border border-[var(--tone-bear-border)] text-[var(--banner-danger-text)] hover:brightness-110 font-mono-num text-data font-semibold"
          >
            Retry Now (R)
          </button>
        </div>
      ) : null}

      {/* Persistent Sleep / Disconnect Watchdog Banner for Armed Server-Side Triggers */}
      {watchdogAlert ? (
        <div
          data-testid="armed-trigger-watchdog-banner"
          className="relative z-20 shrink-0 px-2.5 py-1 bg-[var(--banner-warn-bg)] border-b border-[var(--banner-warn-border)] flex items-center justify-between gap-2 text-data text-[var(--banner-warn-text)]"
        >
          <span className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="w-3.5 h-3.5 text-[var(--om-warn)] shrink-0" />
            {watchdogAlert.reason}
            {watchdogAlert.gapSec !== undefined ? ` (${watchdogAlert.gapSec}s gap)` : ''} — verify{' '}
            {watchdogAlert.count} armed {watchdogAlert.count === 1 ? 'trigger' : 'triggers'} against live
            Robinhood positions.
          </span>
          <button
            type="button"
            onClick={() => {
              dismissWatchdogAlert();
              void handleRefreshSync();
            }}
            className="arc-pressable px-2 py-0.5 rounded bg-[var(--tone-warn-bg)] border border-[var(--tone-warn-border)] text-[var(--banner-warn-text)] hover:brightness-110 font-mono-num text-data font-semibold shrink-0"
          >
            Sync &amp; Dismiss
          </button>
        </div>
      ) : null}

      {/* Unified Desktop + Web Auto-Update Banner */}
      {desktopUpdate.visible && (
        <DesktopUpdateBanner
          state={desktopUpdate.state}
          webUpdate={desktopUpdate.webUpdate}
          visible={desktopUpdate.visible}
          armedTriggerCount={armedTriggerCount}
          onRestartToUpdate={() => {
            void desktopUpdate.restartToUpdate();
          }}
          onReloadPage={desktopUpdate.reloadPage}
          onDismiss={desktopUpdate.dismiss}
        />
      )}

      {/* Compact <1100px 3-Tab Switcher (Desk only — sits above workspace & toast stack) */}
      {workspaceView === 'desk' && (
        <div className="relative z-10 min-[1100px]:hidden shrink-0 px-1.5 pt-1.5">
          <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg bg-[#141517] border border-white/[0.075] text-xs">
            <button
              type="button"
              onClick={() => setCompactTab('chain')}
              className={`py-1.5 rounded-md font-display font-semibold flex items-center justify-center gap-1 transition-colors ${
                compactTab === 'chain'
                  ? 'bg-[#F4F5F7] text-[#141517]'
                  : 'text-[#9BA1AE] hover:text-[#F4F5F7]'
              }`}
            >
              <span>
                {leftPaneView === 'ladder'
                  ? 'TOS Ladder'
                  : `Chain (${snapshot?.activeChain?.symbol ?? 'SPY'})`}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setCompactTab('holdings')}
              className={`py-1.5 rounded-md font-display font-semibold flex items-center justify-center gap-1 transition-colors ${
                compactTab === 'holdings'
                  ? 'bg-[#F4F5F7] text-[#141517]'
                  : 'text-[#9BA1AE] hover:text-[#F4F5F7]'
              }`}
            >
              <span>Chart &amp; Holdings ({snapshot?.optionPositions.length ?? 0})</span>
            </button>
            <button
              type="button"
              onClick={() => setCompactTab('order')}
              className={`py-1.5 rounded-md font-display font-semibold flex items-center justify-center gap-1 transition-colors ${
                compactTab === 'order'
                  ? 'bg-[#F4F5F7] text-[#141517]'
                  : 'text-[#9BA1AE] hover:text-[#F4F5F7]'
              }`}
            >
              <span>Order Blade</span>
            </button>
          </div>
        </div>
      )}

      {/* Workspace Views + Top-Right Notifications (anchored below all top banners & tabs):
          - Desk (default 3-Col): Full-Height Left Option Chain | Resizable Center (Hero Chart 60% + Holdings/Watchlist 40%) | Right Order Blade
          - ToS Grid: ThinkOrSwim Flexible Grid (9 Timeframes + 3 Active Traders + Collapsible Watchlist & Tape Rail) */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        {workspaceView === 'desk' ? (
          /* 3-Column Active Desk Workstation: Left Full-Height Chain | Center Chart + Holdings | Right Order Blade */
          <main
            ref={deskMainRef}
            className="relative z-10 flex-1 min-h-0 p-0 flex overflow-hidden"
          >
            {/* Column 1 (Left Full Height): Option Chain OR TOS Active Trader Price Ladder with Smooth Draggable Resize */}
            <div
              ref={deskLeftPaneRef}
              style={
                deskChainWidthPx !== null
                  ? ({ '--desk-chain-w': `${deskChainWidthPx}px` } as React.CSSProperties)
                  : undefined
              }
              className={`min-h-0 h-full w-full shrink-0 overflow-hidden ${
                deskChainWidthPx !== null
                  ? 'min-[1100px]:w-[clamp(452px,var(--desk-chain-w),calc(100%-640px))]'
                  : 'min-[1100px]:w-[456px] min-[1280px]:w-[480px] min-[1440px]:w-[508px] min-[1800px]:w-[544px]'
              } ${compactTab === 'chain' ? 'block' : 'hidden min-[1100px]:block'}`}
            >
              {/* Lazily mount TradeLadder on first switch to Ladder (preloaded on hover/focus), then keep mounted for instant Chain <-> Ladder toggling */}
              {(hasMountedLadder || leftPaneView === 'ladder') && (
                <div
                  className={leftPaneView === 'ladder' ? 'h-full w-full' : 'hidden'}
                  aria-hidden={leftPaneView !== 'ladder'}
                >
                  <LazyBladeErrorBoundary
                    key={ladderRetryNonce}
                    onFallbackToChain={handleSwitchLeftPaneToChain}
                    onRetry={() => setLadderRetryNonce((n) => n + 1)}
                  >
                    <Suspense
                      fallback={
                        <div className="h-full w-full rounded-xl cockpit-panel flex items-center justify-center text-xs text-[#9BA1AE]">
                          Loading Price Ladder…
                        </div>
                      }
                    >
                      <LazyTradeLadder
                        isActive={leftPaneView === 'ladder'}
                        snapshot={snapshot}
                        quote={liveSelectedQuote}
                        siblingQuote={siblingQuote}
                        position={selectedPosition}
                        quantity={ticketQty}
                        safetyMode={safetyMode}
                        isFrozenQuotes={isFrozenQuotes}
                        isLiveMode={isLiveMode}
                        smartFastPace={smartFastPace}
                        smartFallbackToMarket={smartFallbackToMarket}
                        onChangeQuantity={setTicketQty}
                        onFlipCallPut={handleFlipCallPut}
                        onSubmitOrder={handleSubmitOrder}
                        onWalkOrder={handleWalkOrder}
                        onCancelOrder={handleCancelOrder}
                        onFlattenPosition={handleFlattenPosition}
                        onCreatePriceTrigger={handleCreatePriceTrigger}
                        onCancelPriceTrigger={handleCancelPriceTrigger}
                        onMovePriceTrigger={handleMovePriceTrigger}
                        onToggleTradingMode={handleToggleTradingMode}
                        onSwitchToChain={handleSwitchLeftPaneToChain}
                      />
                    </Suspense>
                  </LazyBladeErrorBoundary>
                </div>
              )}
              <div
                className={leftPaneView === 'chain' ? 'h-full w-full' : 'hidden'}
                aria-hidden={leftPaneView !== 'chain'}
              >
                <ChainPanel
                  isActive={leftPaneView === 'chain'}
                  snapshot={snapshot}
                  activeChain={liveActiveChain}
                  heldQtyByOptionId={heldQtyByOptionId}
                  safetyMode={safetyMode}
                  isFrozenQuotes={isFrozenQuotes}
                  isLiveMode={isLiveMode}
                  isChainLoading={isChainLoading}
                  directFireEnabled={directFireEnabled}
                  selectedQuote={liveSelectedQuote}
                  pendingSymbol={pendingSymbol}
                  pendingExpiration={pendingExpiration}
                  focusedStrikeIndex={focusedStrikeIndex}
                  strikeRadius={strikeRadius}
                  ticketQty={ticketQty}
                  orderType={orderType}
                  isFlatteningAll={isFlatteningAll}
                  flatteningOptionIds={flatteningOptionIds}
                  lockedOptionIds={lockedOptionIds}
                  flattenLockedOptionIds={flattenLockedOptionIds}
                  onSelectExpiration={handleSelectExpiration}
                  onChangeStrikeRadius={handleChangeStrikeRadius}
                  onToggleDirectFire={handleToggleDirectFire}
                  onFocusStrikeIndex={setFocusedStrikeIndex}
                  onSelectContract={handleSelectContractFromLadder}
                  onDirectLadderOrder={handleDirectLadderOrder}
                  onFlattenAllPositions={handleRequestFlattenAll}
                  onFlattenContract={handleFlattenContract}
                  onSwitchToLadder={handleSwitchLeftPaneToLadder}
                  onPreloadLadder={preloadTradeLadder}
                />
              </div>
            </div>

            {/* Draggable Vertical Resize Handle between Left Option Chain and Center Stage */}
            <div
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              data-orientation="vertical"
              aria-label="Resize option chain pane width"
              aria-valuenow={deskChainWidthPx ?? 496}
              aria-valuemin={452}
              aria-valuemax={760}
              data-dragging={isDraggingChainWidth ? 'true' : undefined}
              onPointerDown={handleStartDeskChainWidthDrag}
              onDoubleClick={handleResetDeskChainWidth}
              onKeyDown={handleDeskChainWidthKeyDown}
              title="Drag to resize option chain width · Double-click to reset"
              className="split-resize-handle hidden min-[1100px]:flex shrink-0"
            />

            {/* Column 2 & 3 Right Work Area: Stacked vertically (Charts+Holdings above Order Blade) on 1100–1379px; side-by-side on >=1380px */}
            <div
              ref={deskRightWorkAreaRef}
              className={`min-h-0 min-w-0 h-full flex-1 gap-2 min-[1380px]:gap-0 min-[1100px]:flex min-[1100px]:flex-col min-[1100px]:overflow-y-auto cockpit-scroll min-[1380px]:flex-row min-[1380px]:overflow-hidden ${
                compactTab === 'holdings' || compactTab === 'order' ? 'flex flex-col' : 'hidden'
              }`}
            >
              {/* Center Stage: Hero Live Chart (Top ~60%) + Draggable Split + Holdings & Watchlist (Bottom ~40%) */}
              <div
                ref={deskCenterRef}
                className={`min-h-0 min-w-0 flex-1 flex-col overflow-hidden min-[1100px]:min-h-[600px] min-[1100px]:shrink-0 min-[1380px]:min-h-0 min-[1380px]:h-full min-[1380px]:shrink ${
                  compactTab === 'holdings' ? 'flex h-full' : 'hidden min-[1100px]:flex'
                }`}
              >
                <div
                  style={{ height: `clamp(140px, ${deskChartPct}%, calc(100% - 174px))` }}
                  className="min-h-[140px] min-[1100px]:max-h-[290px] min-[1380px]:max-h-none shrink-0 w-full min-w-0 overflow-hidden"
                >
                  <LazyBladeErrorBoundary
                    title="Live Chart failed to load."
                    fallbackLabel="Reload"
                    onRetry={() => window.location.reload()}
                    onFallbackToChain={() => window.location.reload()}
                  >
                    <Suspense
                      fallback={
                        <div className="h-full w-full rounded-xl cockpit-panel flex items-center justify-center text-xs font-mono-num text-[#9BA1AE]">
                          Loading Live Chart…
                        </div>
                      }
                    >
                      <MultiChartGrid
                        key={workspacePresetNonce}
                        embeddedDeskMode
                        isAuthenticated={authState === 'authenticated'}
                        transportState={snapshot?.transportState}
                        rateLimitedUntilMs={snapshot?.rateLimitedUntilMs}
                        activeChainSymbol={snapshot?.activeChain?.symbol ?? 'SPY'}
                        underlyingQuotes={snapshot?.underlyingQuotes}
                        marketPulse={snapshot?.marketPulse}
                        optionPositions={activeAccountOptionPositions}
                        priceTriggers={activeAccountPriceTriggers}
                        selectedContractLevels={selectedContractLevels}
                        selectedQuote={liveSelectedQuote}
                        workingOrders={activeAccountBrokerOrders}
                        focusSymbolRequest={chartFocusRequest}
                        onConsumeFocusRequest={handleConsumeChartFocusRequest}
                        timeframeRequest={
                          workspaceView === 'desk' &&
                          timeframeHotkeyRequest?.targetView === 'desk'
                            ? timeframeHotkeyRequest
                            : null
                        }
                        onConsumeTimeframeRequest={handleConsumeTimeframeRequest}
                        onLinkToChain={handleLinkChartToChain}
                        onPickChartTrigger={handlePickChartTrigger}
                        serverPreferences={serverPreferences}
                        onPersistPreference={persistPreferences}
                        onInitialReady={handleInitialChartReady}
                        accountNumber={snapshot?.activeAccountNumber ?? null}
                        isAccountTradable={Boolean(
                          snapshot?.accounts.find(
                            (a) => a.accountNumber === snapshot.activeAccountNumber,
                          )?.agenticAllowed,
                        )}
                        safetyMode={safetyMode}
                        isLiveMode={isLiveMode}
                        isFrozenQuotes={isFrozenQuotes}
                        equityMarketSession={snapshot?.equityMarketSession ?? null}
                        equityPositions={activeAccountEquityPositions}
                        equityOrders={activeAccountEquityOrders}
                        onSubmitOrder={handleSubmitOrder}
                        onWalkOrder={handleWalkOrder}
                        onCancelOrder={handleCancelOrder}
                        onSubmitEquityOrder={handleSubmitEquityOrder}
                        onWalkEquityOrder={handleWalkEquityOrder}
                        onCancelEquityOrder={handleCancelEquityOrder}
                        onCreatePriceTrigger={handleCreatePriceTrigger}
                        onMovePriceTrigger={handleMovePriceTrigger}
                        onCancelPriceTrigger={handleCancelPriceTrigger}
                        onToggleTradingMode={handleToggleTradingMode}
                      />
                    </Suspense>
                  </LazyBladeErrorBoundary>
                </div>

                {/* Draggable Horizontal Split Handle between Chart and Holdings/Watchlist */}
                <div
                  role="separator"
                  tabIndex={0}
                  aria-orientation="horizontal"
                  aria-label="Resize chart and holdings panel"
                  aria-valuenow={deskChartPct}
                  aria-valuemin={24}
                  aria-valuemax={76}
                  data-dragging={isDraggingSplit ? 'true' : undefined}
                  onPointerDown={handleStartDeskSplitDrag}
                  onDoubleClick={handleResetDeskSplit}
                  onKeyDown={handleDeskSplitKeyDown}
                  title="Drag to resize chart vs. holdings · Double-click to reset"
                  className="split-resize-handle shrink-0"
                />

                <div className="flex-1 min-h-[168px] min-[1100px]:min-h-[280px] min-[1380px]:min-h-[168px] w-full min-w-0 overflow-hidden">
                  <HoldingsPanel
                    snapshot={snapshot}
                    safetyMode={safetyMode}
                    isFrozenQuotes={isFrozenQuotes}
                    isLiveMode={isLiveMode}
                    isSwitchingAccount={switchingAccountNumber !== null}
                    activeAccountNumber={snapshot?.activeAccountNumber ?? null}
                    isFlatteningAll={isFlatteningAll}
                    flatteningOptionIds={flatteningOptionIds}
                    requestedTab={requestedHoldingsTab}
                    selectedOptionId={selectedOptionId}
                    activeSymbol={snapshot?.activeChain?.symbol ?? 'SPY'}
                    rowFlashByOptionId={rowFlashByOptionId}
                    pendingCancels={pendingCancels}
                    pendingWalks={pendingWalks}
                    onSelectSymbol={handleSelectSymbol}
                    onAddWatchlistSymbol={handleAddWatchlistSymbol}
                    onRemoveWatchlistSymbol={handleRemoveWatchlistSymbol}
                    onSelectContractFromPosition={handleSelectContractFromPosition}
                    onAddToPosition={handleAddToPosition}
                    onRollPosition={handleOpenRollPosition}
                    onSelectOrderContract={handleSelectOrderContract}
                    onQuickBuy={handleQuickBuy}
                    onQuickExit={handleQuickExit}
                    onFlattenPosition={handleFlattenPosition}
                    onFlattenEquityPosition={handleFlattenEquityPosition}
                    onCancelEquityOrder={handleCancelEquityOrder}
                    onWalkEquityOrder={handleWalkEquityOrder}
                    onTradeShares={handleTradeSharesForSymbol}
                    onFlattenAllPositions={handleRequestFlattenAll}
                    onWalkOrder={handleWalkOrder}
                    onCancelOrder={handleCancelOrder}
                    onUnlockReconciling={handleUnlockReconciling}
                    onCreatePriceTrigger={handleCreatePriceTrigger}
                    onCancelPriceTrigger={handleCancelPriceTrigger}
                    onToggleTradingMode={handleToggleTradingMode}
                    onOpenChartForSymbol={handleOpenChartForSymbol}
                    onOpenLadderForPosition={handleOpenLadderForPosition}
                    serverPreferences={serverPreferences}
                    onPersistPreference={persistPreferences}
                  />
                </div>
              </div>

              {/* Draggable Vertical Resize Handle between Center Stage and Right Order Blade */}
              <div
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                data-orientation="vertical"
                aria-label="Resize order ticket pane width"
                aria-valuenow={deskTicketWidthPx ?? 328}
                aria-valuemin={280}
                aria-valuemax={520}
                data-dragging={isDraggingTicketWidth ? 'true' : undefined}
                onPointerDown={handleStartDeskTicketWidthDrag}
                onDoubleClick={handleResetDeskTicketWidth}
                onKeyDown={handleDeskTicketWidthKeyDown}
                title="Drag to resize order ticket width · Double-click to reset"
                className="split-resize-handle hidden min-[1380px]:flex shrink-0"
              />

              {/* Order Blade: full-width stacked below Charts+Holdings on 1100–1379px; resizable right column on >=1380px */}
              <div
                ref={deskTicketPaneRef}
                style={
                  deskTicketWidthPx !== null
                    ? ({ '--desk-ticket-w': `${deskTicketWidthPx}px` } as React.CSSProperties)
                    : undefined
                }
                className={`min-h-0 w-full shrink-0 overflow-hidden min-[1100px]:h-[540px] min-[1380px]:h-full flex flex-col ${
                  deskTicketWidthPx !== null
                    ? 'min-[1380px]:w-[clamp(280px,var(--desk-ticket-w),calc(100%-420px))]'
                    : 'min-[1380px]:w-[312px] min-[1440px]:w-[328px]'
                } ${compactTab === 'order' ? 'flex h-full' : 'hidden min-[1100px]:flex'}`}
              >
                {/* Options | Shares Mode Switcher (fixed h-[36px] + constant border prevents 2px shift) */}
                <div className="shrink-0 h-[36px] px-2 border-b border-white/[0.075] bg-[#141517] flex items-center justify-between gap-1.5">
                  <div
                    role="group"
                    aria-label="Order ticket asset class"
                    title="Switch Order Blade between Options and Shares (Press E)"
                    className="grid grid-cols-2 flex-1 rounded bg-[#111214] p-0.5 border border-white/[0.08]"
                  >
                    <button
                      type="button"
                      data-testid="ticket-mode-options"
                      aria-pressed={deskTicketMode === 'option'}
                      onClick={() => setDeskTicketMode('option')}
                      className={`h-6 rounded text-2xs font-display font-semibold tracking-wide border transition-colors ${
                        deskTicketMode === 'option'
                          ? 'bg-[#202328] text-[#E8EAEE] border-white/[0.12] shadow-xs'
                          : 'text-[#8F95A0] border-transparent hover:text-[#E8EAEE]'
                      }`}
                    >
                      Options
                    </button>
                    <button
                      type="button"
                      data-testid="ticket-mode-shares"
                      aria-pressed={deskTicketMode === 'equity'}
                      onClick={() => setDeskTicketMode('equity')}
                      className={`h-6 rounded text-2xs font-display font-semibold tracking-wide border transition-colors ${
                        deskTicketMode === 'equity'
                          ? 'bg-[#26A69A]/20 text-[#33B8AB] border-[#26A69A]/35 shadow-xs'
                          : 'text-[#8F95A0] border-transparent hover:text-[#E8EAEE]'
                      }`}
                    >
                      Shares
                    </button>
                  </div>
                  <kbd
                    aria-hidden="true"
                    title="Press E to toggle Options / Shares"
                    className="px-1.5 h-5 inline-flex items-center justify-center rounded bg-[#181A1E] border border-white/[0.08] font-mono-num text-[10px] text-[#7D8492] shrink-0"
                  >
                    E
                  </kbd>
                </div>
                <div
                  className={
                    deskTicketMode === 'option'
                      ? 'flex-1 min-h-0 overflow-hidden'
                      : 'flex-1 min-h-0 overflow-y-auto cockpit-scroll'
                  }
                >
                  {deskTicketMode === 'option' ? (
                    <QuickTicket
                      ref={ticketRef}
                      snapshot={snapshot}
                      quote={liveSelectedQuote}
                      siblingQuote={siblingQuote}
                      underlyingPriceSubCents={ticketUnderlyingPriceSubCents}
                      position={selectedPosition}
                      action={ticketAction}
                      orderType={orderType}
                      limitPriceSubCents={ticketLimitSubCents}
                      quantity={ticketQty}
                      safetyMode={safetyMode}
                      isFrozenQuotes={isFrozenQuotes}
                      isLiveMode={isLiveMode}
                      smartFastPace={smartFastPace}
                      smartFallbackToMarket={smartFallbackToMarket}
                      previewRefreshNonce={previewRefreshNonce}
                      onChangeAction={setTicketAction}
                      onChangeOrderType={handleChangeOrderType}
                      onChangeLimitPrice={setTicketLimitSubCents}
                      onChangeQuantity={setTicketQty}
                      onChangeSmartFastPace={handleChangeSmartFastPace}
                      onChangeSmartFallbackToMarket={handleChangeSmartFallbackToMarket}
                      onFlipCallPut={handleFlipCallPut}
                      onSubmitOrder={handleSubmitOrder}
                      onWalkOrder={handleWalkOrder}
                      onCancelOrder={handleCancelOrder}
                      onToggleTradingMode={handleToggleTradingMode}
                    />
                  ) : (
                    <Suspense
                      fallback={
                        <div className="h-full w-full flex items-center justify-center text-xs font-mono-num text-[#9BA1AE]">
                          Loading Shares Ticket…
                        </div>
                      }
                    >
                      <EquityTicket
                        ref={equityTicketRef}
                        snapshot={snapshot}
                        symbol={equityTicketSymbol}
                        spotSubCents={equityTicketSpotSubCents}
                        position={equityTicketPosition}
                        safetyMode={safetyMode}
                        isFrozenQuotes={isFrozenQuotes}
                        isLiveMode={isLiveMode}
                        onSubmitEquityOrder={handleSubmitEquityOrder}
                        onToggleTradingMode={handleToggleTradingMode}
                      />
                    </Suspense>
                  )}
                </div>
              </div>
            </div>
          </main>
        ) : workspaceView === 'chart' ? (
        /* Dedicated OpenMarket-Style Full-Screen Charts Workspace (Alt+3) */
        <main className="relative z-10 flex-1 min-h-0 min-w-0 flex overflow-hidden">
          <LazyBladeErrorBoundary
            title="Charts workspace failed to load."
            fallbackLabel="Switch to Desk"
            onRetry={() => window.location.reload()}
            onFallbackToChain={() => handleChangeWorkspaceView('desk')}
          >
            <Suspense
              fallback={
                <div className="h-full w-full flex items-center justify-center bg-[#111214] text-xs font-mono-num text-[#9BA1AE]">
                  Loading Dedicated Charts Workspace…
                </div>
              }
            >
              <ChartWorkspace
                snapshot={snapshot}
                activeSymbol={liveActiveChain?.symbol ?? selectedEquitySymbol ?? 'SPY'}
                activeChain={liveActiveChain}
                watchlistSymbols={snapshot?.watchlistSymbols ?? []}
                safetyMode={safetyMode}
                isLiveMode={isLiveMode}
                isFrozenQuotes={isFrozenQuotes}
                isFlatteningAll={isFlatteningAll}
                flatteningOptionIds={flatteningOptionIds}
                flattenLockedOptionIds={flattenLockedOptionIds}
                onSelectSymbol={handleSelectSymbol}
                onSelectContractFromChart={(quote, side) => {
                  const heldPos = snapshot?.optionPositions.find(
                    (p) =>
                      p.optionId === quote.optionId &&
                      (!snapshot.activeAccountNumber ||
                        p.accountNumber === snapshot.activeAccountNumber),
                  );
                  const action: OptionAction =
                    side === 'buy'
                      ? heldPos?.positionType === 'short'
                        ? 'BTC'
                        : 'BTO'
                      : heldPos?.positionType === 'long'
                        ? 'STC'
                        : 'STO';
                  const limit =
                    side === 'buy'
                      ? quote.askSubCents > 0
                        ? quote.askSubCents
                        : quote.markSubCents
                      : quote.bidSubCents > 0
                        ? quote.bidSubCents
                        : quote.markSubCents;
                  handleSelectContractFromLadder({
                    quote,
                    action,
                    limitPriceSubCents: limit,
                    pegSource: side === 'buy' ? 'ASK' : 'BID',
                  });
                }}
                onSelectContractById={(optionId) => {
                  const pos = snapshot?.optionPositions.find((p) => p.optionId === optionId);
                  if (pos) loadPositionIntoTicket(pos, 'close');
                }}
                onCancelOptionOrder={handleCancelOrder}
                onCancelEquityOrder={handleCancelEquityOrder}
                onCancelTrigger={handleCancelPriceTrigger}
                onSubmitOrder={handleSubmitOrder}
                onWalkOrder={handleWalkOrder}
                onSubmitEquityOrder={handleSubmitEquityOrder}
                onWalkEquityOrder={handleWalkEquityOrder}
                onCreatePriceTrigger={handleCreatePriceTrigger}
                onMovePriceTrigger={handleMovePriceTrigger}
                onToggleTradingMode={handleToggleTradingMode}
                onFlattenOption={async (pos) => {
                  await handleFlattenPosition(pos);
                }}
                onArmTriggerAtPrice={(sym, priceDollars) => {
                  const pos = snapshot?.optionPositions.find(
                    (p) =>
                      p.quantity > 0 &&
                      (!snapshot.activeAccountNumber ||
                        p.accountNumber === snapshot.activeAccountNumber) &&
                      (p.symbol.toUpperCase() === sym.toUpperCase() ||
                        normalizeIndexSymbol(p.symbol) === normalizeIndexSymbol(sym)),
                  );
                  if (pos) {
                    setChartTriggerTarget({
                      optionId: pos.optionId,
                      targetSubCents: Math.round(priceDollars * SUBCENTS_PER_DOLLAR),
                    });
                  } else {
                    pushToast(
                      'info',
                      `No Open ${sym} Option Position`,
                      `Open a ${sym} option position to arm an auto-exit trigger at $${priceDollars.toFixed(2)}.`,
                    );
                  }
                }}
                renderTradeDrawer={({
                  symbol: drawerSym,
                  assetClass,
                  limitPriceDollars,
                  side: drawerSide,
                  requestSeq,
                  onClose,
                }) => {
                  const drawerUpper = drawerSym.toUpperCase();
                  const drawerNorm = normalizeIndexSymbol(drawerUpper);
                  const drawerSpot =
                    snapshot?.underlyingQuotes[drawerUpper] ??
                    snapshot?.underlyingQuotes[drawerNorm] ??
                    0;
                  const quoteMatchesDrawer = Boolean(
                    liveSelectedQuote &&
                      (liveSelectedQuote.symbol.toUpperCase() === drawerUpper ||
                        normalizeIndexSymbol(liveSelectedQuote.symbol) === drawerNorm),
                  );
                  const drawerQuote = quoteMatchesDrawer ? liveSelectedQuote : null;
                  const drawerSiblingQuote = quoteMatchesDrawer ? siblingQuote : null;
                  const drawerOptPosition = quoteMatchesDrawer ? selectedPosition : null;
                  const drawerEqPos =
                    snapshot?.equityPositions.find(
                      (p) =>
                        p.symbol.toUpperCase() === drawerUpper &&
                        (!snapshot.activeAccountNumber ||
                          p.accountNumber === snapshot.activeAccountNumber),
                    ) ?? null;
                  return (
                    <div className="h-full flex flex-col">
                      <div className="shrink-0 h-8 px-2.5 bg-[#181A1E] border-b border-white/[0.08] flex items-center justify-between">
                        <span className="font-display text-xs font-bold text-[#F4F5F7]">
                          Quick Trade · {drawerSym} ({assetClass === 'option' ? 'Options' : 'Shares'})
                        </span>
                        <button
                          type="button"
                          onClick={onClose}
                          aria-label="Close trade drawer"
                          className="h-6 w-6 rounded text-[#9BA1AE] hover:text-[#F4F5F7] hover:bg-white/[0.08] inline-flex items-center justify-center"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <div className="flex-1 min-h-0 overflow-hidden">
                        {assetClass === 'option' ? (
                          <QuickTicket
                            ref={ticketRef}
                            snapshot={snapshot}
                            quote={drawerQuote}
                            siblingQuote={drawerSiblingQuote}
                            position={drawerOptPosition}
                            underlyingPriceSubCents={
                              drawerSpot > 0
                                ? drawerSpot
                                : quoteMatchesDrawer
                                  ? ticketUnderlyingPriceSubCents
                                  : 0
                            }
                            action={ticketAction}
                            orderType={orderType}
                            limitPriceSubCents={ticketLimitSubCents}
                            quantity={ticketQty}
                            safetyMode={safetyMode}
                            isFrozenQuotes={isFrozenQuotes}
                            isLiveMode={isLiveMode}
                            smartFastPace={smartFastPace}
                            smartFallbackToMarket={smartFallbackToMarket}
                            previewRefreshNonce={previewRefreshNonce}
                            onChangeAction={setTicketAction}
                            onChangeOrderType={handleChangeOrderType}
                            onChangeLimitPrice={setTicketLimitSubCents}
                            onChangeQuantity={setTicketQty}
                            onChangeSmartFastPace={handleChangeSmartFastPace}
                            onChangeSmartFallbackToMarket={handleChangeSmartFallbackToMarket}
                            onFlipCallPut={handleFlipCallPut}
                            onSubmitOrder={handleSubmitOrder}
                            onWalkOrder={handleWalkOrder}
                            onCancelOrder={handleCancelOrder}
                            onToggleTradingMode={handleToggleTradingMode}
                          />
                        ) : (
                          <ChartDrawerEquityTicket
                            ticketRef={equityTicketRef}
                            snapshot={snapshot}
                            symbol={drawerSym}
                            spotSubCents={drawerSpot}
                            position={drawerEqPos}
                            safetyMode={safetyMode}
                            isFrozenQuotes={isFrozenQuotes}
                            isLiveMode={isLiveMode}
                            limitPriceDollars={limitPriceDollars}
                            side={drawerSide}
                            requestSeq={requestSeq}
                            onSubmitEquityOrder={handleSubmitEquityOrder}
                            onToggleTradingMode={handleToggleTradingMode}
                          />
                        )}
                      </div>
                    </div>
                  );
                }}
              />
            </Suspense>
          </LazyBladeErrorBoundary>
        </main>
        ) : (
        /* ThinkOrSwim Flexible Grid: 2/4/6 Paired Pods + Collapsible Watchlist & Tape Rail */
        <main className="relative z-10 flex-1 min-h-0 min-w-0 flex overflow-hidden">
          <LazyBladeErrorBoundary
            title="ToS Flexible Grid failed to load."
            fallbackLabel="Switch to Desk"
            onRetry={() => window.location.reload()}
            onFallbackToChain={() => handleChangeWorkspaceView('desk')}
          >
            <Suspense
              fallback={
                <div className="h-full w-full flex items-center justify-center bg-[#111214] text-xs font-mono-num text-[#9BA1AE]">
                  Loading ToS Flexible Grid…
                </div>
              }
            >
              <TosWorkspace
                key={workspacePresetNonce}
                snapshot={snapshot}
                isAuthenticated={authState === 'authenticated'}
                safetyMode={safetyMode}
                isLiveMode={isLiveMode}
                isFrozenQuotes={isFrozenQuotes}
                isFlatteningAll={isFlatteningAll}
                flatteningOptionIds={flatteningOptionIds}
                flattenLockedOptionIds={flattenLockedOptionIds}
                smartFastPace={smartFastPace}
                smartFallbackToMarket={smartFallbackToMarket}
                serverPreferences={serverPreferences}
                onPersistPreference={persistPreferences}
                onSelectSymbol={handleSelectSymbol}
                onSubmitOrder={handleSubmitOrder}
                onWalkOrder={handleWalkOrder}
                onCancelOrder={handleCancelOrder}
                onFlattenPosition={handleFlattenPosition}
                onSubmitEquityOrder={handleSubmitEquityOrder}
                onWalkEquityOrder={handleWalkEquityOrder}
                onCancelEquityOrder={handleCancelEquityOrder}
                onFlattenEquityPosition={handleFlattenEquityPosition}
                onCreatePriceTrigger={handleCreatePriceTrigger}
                onMovePriceTrigger={handleMovePriceTrigger}
                onCancelPriceTrigger={handleCancelPriceTrigger}
                onToggleTradingMode={handleToggleTradingMode}
                onVisibleOptionIdsChange={handleTosVisibleOptionIdsChange}
                timeframeRequest={
                  workspaceView === 'tos' && timeframeHotkeyRequest?.targetView === 'tos'
                    ? timeframeHotkeyRequest
                    : null
                }
                onConsumeTimeframeRequest={handleConsumeTimeframeRequest}
              />
            </Suspense>
          </LazyBladeErrorBoundary>
        </main>
        )}
        {flattenAllModalOpen && (
          <Suspense fallback={null}>
            <FlattenAllModal
              open={flattenAllModalOpen}
              optionPositions={
                snapshot?.optionPositions.filter(
                  (p) => !snapshot.activeAccountNumber || p.accountNumber === snapshot.activeAccountNumber,
                ) ?? []
              }
              equityPositions={
                snapshot?.equityPositions.filter(
                  (p) => !snapshot.activeAccountNumber || p.accountNumber === snapshot.activeAccountNumber,
                ) ?? []
              }
              isFlattening={isFlatteningAll}
              isLiveMode={isLiveMode}
              isFrozenQuotes={isFrozenQuotes}
              serverNowMs={snapshot?.serverNowMs}
              onCancel={() => setFlattenAllModalOpen(false)}
              onConfirm={handleConfirmFlattenAll}
            />
          </Suspense>
        )}
        <ToastStack toasts={toasts} onDismiss={dismissToast} />
      </div>

      {/* Chart-Picked / Dock Price Trigger Popover */}
      {chartTriggerTarget &&
        activeChartTriggerPos &&
        (() => {
          const pos = activeChartTriggerPos;
          const upper = pos.symbol.toUpperCase();
          const normSym = normalizeIndexSymbol(upper);
          const fromQuotes =
            snapshot?.underlyingQuotes?.[normSym] ?? snapshot?.underlyingQuotes?.[upper] ?? 0;
          const fromActiveChain =
            snapshot?.activeChain &&
            normalizeIndexSymbol(snapshot.activeChain.symbol) === normSym &&
            snapshot.activeChain.underlyingPriceSubCents > 0
              ? snapshot.activeChain.underlyingPriceSubCents
              : 0;
          const fromPulse =
            snapshot?.marketPulse?.find(
              (m) => normalizeIndexSymbol(m.symbol) === normSym && m.priceSubCents > 0,
            )?.priceSubCents ?? 0;
          const spot = fromQuotes > 0 ? fromQuotes : fromActiveChain > 0 ? fromActiveChain : fromPulse;
          const existing = (snapshot?.priceTriggers ?? []).filter(
            (t) =>
              t.accountNumber === pos.accountNumber &&
              t.optionId === pos.optionId &&
              (t.status === 'ARMED' || t.status === 'TRIGGERED'),
          );
          return (
            <Suspense fallback={null}>
              <PriceTriggerPopover
                key={`${pos.optionId}:${chartTriggerTarget.targetSubCents ?? 'default'}`}
                position={pos}
                underlyingPriceSubCents={spot > 0 ? spot : null}
                existingTriggers={existing}
                isLiveMode={isLiveMode}
                isFrozenQuotes={isFrozenQuotes}
                initialTargetSubCents={chartTriggerTarget.targetSubCents}
                onCreateTrigger={handleCreatePriceTrigger}
                onCancelTrigger={handleCancelPriceTrigger}
                onClose={() => setChartTriggerTarget(null)}
              />
            </Suspense>
          );
        })()}

      {/* 1-Click Roll Position Modal */}
      {rollTargetPosition && (
        <Suspense fallback={null}>
          <RollPositionModal
            key={`${rollTargetPosition.accountNumber}:${rollTargetPosition.optionId}`}
            position={rollTargetPosition}
            safetyMode={safetyMode}
            isLiveMode={isLiveMode}
            isFrozenQuotes={isFrozenQuotes}
            isAccountTradable={Boolean(
              snapshot?.accounts.find((a) => a.accountNumber === snapshot.activeAccountNumber)
                ?.agenticAllowed,
            )}
            isContractLocked={
              lockedOptionIds.has(rollTargetPosition.optionId) ||
              flattenLockedOptionIds.has(rollTargetPosition.optionId) ||
              flatteningOptionIds.has(rollTargetPosition.optionId)
            }
            onStageTargetInTicket={handleStageRollTarget}
            onFlattenAndStageRoll={handleFlattenAndStageRoll}
            onClose={() => setRollTargetKey(null)}
          />
        </Suspense>
      )}

      {/* Multi-Leg Spread Builder Modal */}
      {spreadBuilderOpen && (
        <Suspense fallback={null}>
          <SpreadBuilderModal
            key={`${liveActiveChain?.symbol ?? 'SPY'}:${snapshot?.activeAccountNumber ?? ''}`}
            symbol={liveActiveChain?.symbol ?? 'SPY'}
            underlyingPriceSubCents={liveActiveChain?.underlyingPriceSubCents ?? 0}
            quotes={activeChainQuotes}
            selectedExpiration={liveActiveChain?.selectedExpiration}
            accountNumber={snapshot?.activeAccountNumber ?? ''}
            safetyMode={safetyMode}
            serverNowMs={snapshot?.serverNowMs}
            isFrozenQuotes={isFrozenQuotes}
            isLiveMode={isLiveMode}
            isAccountTradable={Boolean(
              snapshot?.accounts.find((a) => a.accountNumber === snapshot.activeAccountNumber)
                ?.agenticAllowed,
            )}
            onOrderSubmitted={(res) => {
              if (res.order.state === 'FILLED') {
                soundEngine.playFill();
              } else {
                soundEngine.playSubmit();
              }
              pushToast(
                'success',
                'Multi-Leg Spread Submitted',
                `${res.order.symbol} ${privacyModeRef.current ? PRIVACY_MASK_QTY : res.order.quantity}× (${res.order.state})`,
              );
              void handleRefresh();
            }}
            onClose={() => setSpreadBuilderOpen(false)}
          />
        </Suspense>
      )}

      {/* Global Command Palette (⌘K or /) — mount only when open so hidden ticks incur 0 rebuilds */}
      {commandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={commandPaletteOpen}
            snapshot={snapshot}
            workspaceView={workspaceView}
            leftPaneView={leftPaneView}
            deskTicketMode={deskTicketMode}
            themeMode={themeMode}
            safetyMode={safetyMode}
            soundEnabled={soundEnabled}
            privacyMode={privacyMode}
            onClose={() => setCommandPaletteOpen(false)}
            onSelectSymbol={handleSelectSymbol}
            onSelectOptionPosition={handleSelectContractFromPosition}
            onTradeShares={handleTradeSharesForSymbol}
            onChangeWorkspaceView={handleChangeWorkspaceView}
            onToggleLeftPaneView={handleToggleLeftPaneView}
            onToggleTicketAssetClass={handleToggleTicketAssetClass}
            onToggleTheme={handleToggleTheme}
            onSelectHoldingsTab={handleSelectHoldingsTab}
            onRequestFlattenAll={handleRequestFlattenAll}
            onSetArmed={(mode) => handleSetArmed(mode)}
            onCancelAll={handleCancelAll}
            onRefresh={handleRefreshSync}
            onToggleSound={handleToggleSound}
            onTogglePrivacyMode={handleTogglePrivacyMode}
            onOpenAuditDrawer={handleOpenAuditDrawer}
            onOpenAuthModal={handleOpenAuthModal}
            onOpenHelpModal={handleOpenHelpModal}
            onOpenSpreadBuilder={handleOpenSpreadBuilder}
          />
        </Suspense>
      )}

      {/* Modals, Drawers & Kinetic Toast Notifications */}
      {oauthModalOpen && (
        <Suspense fallback={null}>
          <OAuthModal
            open={oauthModalOpen}
            transportState={snapshot?.transportState ?? 'DISCONNECTED'}
            transportMessage={snapshot?.transportMessage ?? null}
            isSimServer={isSim}
            accounts={snapshot?.accounts}
            activeAccountNumber={snapshot?.activeAccountNumber}
            policyMode={snapshot?.policy.mode}
            optBpCents={snapshot?.portfolio?.optionsBuyingPowerCents ?? null}
            onSelectAccount={handleSelectAccount}
            onToggleTradingMode={handleToggleTradingMode}
            onClose={() => {
              setOauthModalOpen(false);
              setOauthDismissedOnce(true);
            }}
            onStartOAuth={handleStartOAuth}
          />
        </Suspense>
      )}

      {auditDrawerOpen && (
        <Suspense fallback={null}>
          <AuditLogDrawer
            open={auditDrawerOpen}
            onClose={() => setAuditDrawerOpen(false)}
            executionScorecard={snapshot?.executionScorecard}
          />
        </Suspense>
      )}
      {helpModalOpen && (
        <Suspense fallback={null}>
          <HotkeyManagerModal
            open={helpModalOpen}
            onClose={() => setHelpModalOpen(false)}
            overrides={hotkeyOverrides}
            onChangeOverrides={setHotkeyOverrides}
          />
        </Suspense>
      )}
    </div>
    </PrivacyModeProvider>
  );
};
