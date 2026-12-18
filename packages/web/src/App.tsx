import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeSideFavorableMidSubCents,
  computeSpreadBps,
  CONTRACT_LOCKING_STATES,
  getEasternParts,
  isTightOneTickSpread,
  resolveIndexQuoteSymbol,
  roundToTick,
  SUBCENTS_PER_DOLLAR,
  TERMINAL_ORDER_STATES,
  WORKING_ORDER_STATE_SET,
  type BrokerOrder,
  type ChainSnapshot,
  type CockpitSnapshot,
  type CreatePriceTriggerRequest,
  type EntitlementStatus,
  type LocalOrderRecord,
  type OptionAction,
  type OptionContractQuote,
  type OptionPosition,
  type OrderExecutionType,
  type OrderState,
  type PriceTrigger,
  type RiskPolicy,
  type SingleLegOrderIntent,
} from '@better-robinhood/shared';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { BetterRobinhoodMark } from './components/BrandMark';
import { ApiError, cockpitApi } from './api/client';
import { ChainPanel, PINNED_WATCHLIST } from './components/ChainPanel';
import {
  HoldingsPanel,
  type ExitPeg,
  type RowFlashEntry,
  type RowFlashKind,
} from './components/HoldingsPanel';
import { ToastStack, type ToastItem } from './components/ToastStack';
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
import { TopBar, type ThemeMode, type WorkspaceView } from './components/TopBar';
import { useCockpitWebSocket } from './hooks/useCockpitWebSocket';
import type { ExecutionSafetyMode } from './hooks/useHoldAction';
import { useHotkeys } from './hooks/useHotkeys';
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
  redactSensitiveMessage,
} from './state/privacyMode';
import { formatActionableError } from './utils/errorCopy';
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
const ShortcutsModal = React.lazy(() =>
  import('./components/ModalsAndDrawers').then((m) => ({ default: m.ShortcutsModal })),
);
const PriceTriggerPopover = React.lazy(() =>
  import('./components/PriceTriggerPopover').then((m) => ({ default: m.PriceTriggerPopover })),
);
const loadTradeLadder = () =>
  import('./components/TradeLadder').then((m) => ({ default: m.TradeLadder }));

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
const EMPTY_PRICE_TRIGGERS: readonly PriceTrigger[] = [];
const EMPTY_BROKER_ORDERS: readonly BrokerOrder[] = [];

const WORKING_STATES = WORKING_ORDER_STATE_SET;

const FLATTEN_BLOCKING_STATES: ReadonlySet<OrderState> = new Set([
  'SUBMITTING',
  'RECONCILING',
  'NEEDS_MANUAL_INTERVENTION',
]);

function formatFlattenToastDetail(
  res: {
    cancelledOrdersCount?: number;
    cancelledTriggersCount?: number;
    qtyClosed?: number;
  },
  fallbackClosingText: string,
  privacyMode = false,
): string {
  const cancelledParts: string[] = [];
  const ordCount = res.cancelledOrdersCount ?? 0;
  const trigCount = res.cancelledTriggersCount ?? 0;
  if (ordCount > 0) {
    cancelledParts.push(`${ordCount} ${ordCount === 1 ? 'order' : 'orders'}`);
  }
  if (trigCount > 0) {
    cancelledParts.push(`${trigCount} ${trigCount === 1 ? 'trigger' : 'triggers'}`);
  }
  const closePart =
    typeof res.qtyClosed === 'number' && res.qtyClosed > 0
      ? `closing ${privacyMode ? PRIVACY_MASK_QTY : res.qtyClosed}×.`
      : fallbackClosingText;
  if (cancelledParts.length > 0) {
    return `Cancelled ${cancelledParts.join(' & ')} · ${closePart}`;
  }
  if (res.cancelledOrdersCount !== undefined || res.cancelledTriggersCount !== undefined) {
    return closePart.charAt(0).toUpperCase() + closePart.slice(1);
  }
  return `Cancelled working orders & triggers · ${closePart}`;
}

function getFlattenFailureReason(res: {
  ok?: boolean;
  alreadyFlat?: boolean;
  haltedForManual?: boolean;
  reason?: string;
  order?: LocalOrderRecord;
}): string | null {
  const orderState = res.order?.state;
  const failedState =
    orderState === 'REJECTED' ||
    orderState === 'GUARD_REJECTED' ||
    orderState === 'NOT_FOUND_EXPIRED' ||
    orderState === 'NEEDS_MANUAL_INTERVENTION' ||
    (orderState === 'CANCELLED' && (res.order?.filledQuantity ?? 0) === 0 && !res.alreadyFlat);
  if (res.ok === false || res.haltedForManual || failedState) {
    return (
      res.reason ||
      res.order?.rejectReason ||
      (res.haltedForManual
        ? 'Halted for manual intervention'
        : failedState && orderState
          ? `Flatten order ${orderState.toLowerCase().replace(/_/g, ' ')}`
          : 'Flatten did not complete')
    );
  }
  return null;
}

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
  const [entitlement, setEntitlement] = useState<EntitlementStatus | null>(null);
  const [entitlementBusy, setEntitlementBusy] = useState(false);
  const [entitlementError, setEntitlementError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<CockpitSnapshot | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isChainLoading, setIsChainLoading] = useState(false);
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
  const [TradeLadderLazy, setTradeLadderLazy] = useState(() => React.lazy(loadTradeLadder));
  const preloadTradeLadder = useCallback(() => {
    void loadTradeLadder().catch(() => {});
  }, []);
  const handleRetryTradeLadder = useCallback(() => {
    setTradeLadderLazy(() => React.lazy(loadTradeLadder));
  }, []);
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
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  // Refs for hot React.memo callbacks, SWR chain cache, and race guards
  const ticketRef = useRef<QuickTicketHandle | null>(null);
  const loadChainRef = useRef<((params: HydrateLoadChainParams) => Promise<void>) | null>(null);
  const chainCacheRef = useRef<Map<string, CachedChainEntry>>(new Map());
  const chainAbortRef = useRef<AbortController | null>(null);
  const chainReqSeqRef = useRef<number>(0);
  const snapshotSeqRef = useRef<number>(0);
  const pendingAccountOverrideRef = useRef<{ accountNumber: string; untilMs: number } | null>(null);
  const pendingModeOverrideRef = useRef<{ mode: 'READ_ONLY' | 'LIVE'; untilMs: number } | null>(null);
  const recentToastTsRef = useRef<Map<string, number>>(new Map());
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
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 5_000);
    },
    [],
  );

  const dismissToast = useCallback((id: string) => {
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
        opts.startSeq < snapshotSeqRef.current
      ) {
        return;
      }
      snapshotSeqRef.current += 1;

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
      if (inFlight && opts.source === 'ws') {
        const incChain = next.activeChain;
        const symMatches =
          Boolean(incChain) &&
          normalizeIndexSymbol(incChain!.symbol) === normalizeIndexSymbol(inFlight.symbol);
        const expMatches =
          !inFlight.expiration || incChain?.selectedExpiration === inFlight.expiration;
        const radiusSatisfied =
          inFlight.radius < 50
            ? (incChain?.strikes.length ?? 0) >= inFlight.radius * 2 + 1 ||
              (activeChainRadiusRef.current?.symbol === normalizeIndexSymbol(inFlight.symbol) &&
                activeChainRadiusRef.current?.expiration === incChain?.selectedExpiration &&
                activeChainRadiusRef.current.radius >= inFlight.radius)
            : activeChainRadiusRef.current?.symbol === normalizeIndexSymbol(inFlight.symbol) &&
              activeChainRadiusRef.current?.expiration === incChain?.selectedExpiration &&
              activeChainRadiusRef.current.radius === 50;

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
        if (preserveCurrentActiveChain && cur?.activeChain) {
          const heldMap = buildHeldQtyByOptionId(next.optionPositions, next.activeAccountNumber);
          return { ...next, activeChain: rehydrateChainHeldQty(cur.activeChain, heldMap) };
        }
        return next;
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
      setFocusedStrikeIndex(bestIdx);
      setSelectedOptionId(q.optionId);
      setSelectedQuoteFallback(q);
      setTicketAction('BTO');
      setTicketLimitSubCents(
        computeSideFavorableMidSubCents('buy', q.bidSubCents, q.askSubCents, q.minTicks),
      );
      setTicketQty(1);
    },
    [],
  );

  // Bootstrap session + WebSocket live telemetry
  const bootstrapSession = useCallback(async () => {
    setAuthState('loading');
    setAuthError(null);
    const startSeq = snapshotSeqRef.current;
    try {
      const res = await cockpitApi.initSession();
      if (!res.authenticated) {
        chainCacheRef.current.clear();
        setAuthState('unauthorized');
        return;
      }
      setAuthState('authenticated');
      void cockpitApi.getEntitlement().then((status) => {
        if (status) setEntitlement(status);
      });
      if (res.snapshot) {
        applyIncomingSnapshot(res.snapshot, { source: 'http', startSeq });
      } else {
        try {
          const snapStartSeq = snapshotSeqRef.current;
          const snap = await cockpitApi.getSnapshot();
          applyIncomingSnapshot(snap, { source: 'http', startSeq: snapStartSeq });
        } catch {
          // WS snapshot will hydrate immediately
        }
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        chainCacheRef.current.clear();
        setAuthState('unauthorized');
        setAuthError(err.message);
      } else {
        setAuthState('authenticated');
        pushToast(
          'warning',
          'Connecting to Local BFF…',
          err instanceof Error ? err.message : 'Waiting for local server.',
        );
      }
    }
  }, [applyIncomingSnapshot, pushToast]);

  useEffect(() => {
    void bootstrapSession();
  }, [bootstrapSession]);

  const handleWsAuthLost = useCallback((reason?: string) => {
    chainCacheRef.current.clear();
    setAuthState('unauthorized');
    setAuthError(reason ?? 'Session expired or invalidated — reopen using launch URL.');
  }, []);

  const handleOrderUpdateRefId = useCallback((refId: string) => {
    optimisticOrdersRef.current.delete(refId);
  }, []);

  const { wsStatus, watchdogAlert, dismissWatchdogAlert } = useCockpitWebSocket({
    authState,
    serverWatchdogGap: snapshot?.serverWatchdogGap,
    snapshotRef,
    snapshotSeqRef,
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

  const selectedPositionQuote: OptionContractQuote | null = useMemo(() => {
    const pos = selectedPosMatch;
    if (!pos) return null;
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
    };
  }, [selectedPosMatch]);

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
  const siblingQuote: OptionContractQuote | null = useMemo(() => {
    if (!liveSelectedQuote || !snapshot?.activeChain) return null;
    if (
      normalizeIndexSymbol(snapshot.activeChain.symbol) !==
      normalizeIndexSymbol(liveSelectedQuote.symbol)
    ) {
      return null;
    }
    if (snapshot.activeChain.selectedExpiration !== liveSelectedQuote.expirationDate) {
      return null;
    }
    const row = snapshot.activeChain.strikes.find(
      (s) => s.strikeSubCents === liveSelectedQuote.strikeSubCents,
    );
    if (!row) return null;
    return liveSelectedQuote.optionType === 'call' ? row.put : row.call;
  }, [liveSelectedQuote, snapshot?.activeChain]);

  const selectedPosition: OptionPosition | null = useMemo(() => {
    if (!selectedOptionId || !snapshot) return null;
    return snapshot.optionPositions.find((p) => p.optionId === selectedOptionId) ?? null;
  }, [selectedOptionId, snapshot]);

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
    snapshot?.lastPollSuccessMs ?? 0,
    snapshot?.policy.frozenQuoteBlockMs ?? 15_000,
  );
  const isRateLimited = useDeadlineActive(snapshot?.rateLimitedUntilMs);

  const workingOrderCount = useMemo(() => {
    const orders = snapshot?.brokerOrders;
    if (!orders) return 0;
    return orders.filter(
      (o) => WORKING_STATES.has(o.state.toLowerCase()) && o.remainingQuantity > 0,
    ).length;
  }, [snapshot?.brokerOrders]);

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
    }) => {
      const upper = params.symbol.trim().toUpperCase();
      const normUpper = normalizeIndexSymbol(upper);
      if (params.persistSymbol !== false) {
        userSelectedSymbolRef.current = true;
      }
      const radius = params.strikeRadius ?? strikeRadiusRef.current;
      const preferType = params.preferType ?? liveSelectedQuoteRef.current?.optionType ?? 'call';

      // Cancel any in-flight chain switch and bump monotonic sequence guard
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
        const switchingSym = Boolean(curLoadedSym && curLoadedSym !== normUpper);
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
        if (inFlightChainTargetRef.current?.seq === seq) {
          inFlightChainTargetRef.current = null;
        }
        if (seq === chainReqSeqRef.current) {
          setIsChainLoading(false);
          setPendingSymbol(null);
          setPendingExpiration(null);
        }
      }
    },
    [cacheChainSnapshot, getCachedChainSnapshot, persistPreferences, pushToast, selectAtmForChain],
  );
  loadChainRef.current = loadChain;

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
    const startSeq = snapshotSeqRef.current;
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
          const refetchSeq = snapshotSeqRef.current;
          void cockpitApi
            .getSnapshot()
            .then((fresh) => applyIncomingSnapshot(fresh, { source: 'http', startSeq: refetchSeq }))
            .catch(() => null);
        }
        pushToast('error', 'Account switch failed', err instanceof Error ? err.message : undefined);
      }
    },
    [applyIncomingSnapshot, pushToast],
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
        const refetchSeq = snapshotSeqRef.current;
        void cockpitApi
          .getSnapshot()
          .then((fresh) => applyIncomingSnapshot(fresh, { source: 'http', startSeq: refetchSeq }))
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
      handleSelectSymbol(upper);
    },
    [handleSelectSymbol],
  );

  const handleStartDeskSplitDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const container = deskCenterRef.current;
      if (!container) return;
      activeDragCleanupRef.current?.();
      setIsDraggingSplit(true);
      const rect = container.getBoundingClientRect();
      const updateFromClientY = (clientY: number) => {
        if (rect.height <= 0) return;
        const pct = Math.max(
          24,
          Math.min(76, Math.round(((clientY - rect.top) / rect.height) * 100)),
        );
        setDeskChartPct(pct);
        try {
          window.localStorage.setItem(DESK_CHART_SPLIT_STORAGE_KEY, String(pct));
        } catch {
          // ignore storage errors
        }
        persistPreferences({ deskChartPct: pct });
      };
      updateFromClientY(e.clientY);
      const onMove = (ev: PointerEvent) => updateFromClientY(ev.clientY);
      const cleanup = () => {
        setIsDraggingSplit(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        if (activeDragCleanupRef.current === cleanup) {
          activeDragCleanupRef.current = null;
        }
      };
      activeDragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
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
      const updateFromClientX = (clientX: number) => {
        if (rect.width <= 0) return;
        const raw = Math.round(clientX - rect.left - 8);
        const clamped = Math.max(452, Math.min(maxWidth, raw));
        setDeskChainWidthPx(clamped);
        try {
          window.localStorage.setItem(DESK_CHAIN_WIDTH_STORAGE_KEY, String(clamped));
        } catch {
          // ignore storage errors
        }
        persistPreferences({ deskChainWidthPx: clamped });
      };
      updateFromClientX(e.clientX);
      const onMove = (ev: PointerEvent) => updateFromClientX(ev.clientX);
      const cleanup = () => {
        setIsDraggingChainWidth(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        if (activeDragCleanupRef.current === cleanup) {
          activeDragCleanupRef.current = null;
        }
      };
      activeDragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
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
      const updateFromClientX = (clientX: number) => {
        if (rect.width <= 0) return;
        const raw = Math.round(rect.right - clientX - 5);
        const clamped = Math.max(280, Math.min(maxWidth, raw));
        setDeskTicketWidthPx(clamped);
        try {
          window.localStorage.setItem(DESK_TICKET_WIDTH_STORAGE_KEY, String(clamped));
        } catch {
          // ignore storage errors
        }
        persistPreferences({ deskTicketWidthPx: clamped });
      };
      const onMove = (ev: PointerEvent) => updateFromClientX(ev.clientX);
      const cleanup = () => {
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
        ),
      );
      setCompactTab('order');
      const curChain = snapshotRef.current?.activeChain;
      const targetSym = normalizeIndexSymbol(pos.symbol);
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
        setSelectedOptionId(chainMatch.optionId);
        setSelectedQuoteFallback(chainMatch);
      } else {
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
      ),
    );
  }, []);

  const handleSubmitOrder = useCallback(
    async (refId: string, intent: SingleLegOrderIntent): Promise<boolean> => {
      const nowMs = Date.now();
      const expShort =
        intent.expirationDate.length >= 10
          ? `${intent.expirationDate.slice(5, 7)}/${intent.expirationDate.slice(8, 10)}`
          : intent.expirationDate;
      const optimisticId = `opt-${refId}`;
      const optimisticOrder: LocalOrderRecord = {
        id: optimisticId,
        refId,
        payloadHash: refId,
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: intent.accountNumber,
        optionId: intent.optionId,
        contractLabel: `${intent.symbol} ${formatStrikeCompact(intent.strikeSubCents)}${
          intent.optionType === 'call' ? 'C' : 'P'
        } ${expShort}`,
        action: intent.action,
        orderType: intent.orderType,
        side: intent.action === 'BTO' || intent.action === 'BTC' ? 'buy' : 'sell',
        positionEffect: intent.action === 'BTO' || intent.action === 'STO' ? 'open' : 'close',
        quantity: intent.quantity,
        filledQuantity: 0,
        limitPriceSubCents: intent.limitPriceSubCents,
        multiplier: 100,
        state: 'SUBMITTING',
        rejectReason: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };

      // Instant t=0ms tactile feedback + optimistic SUBMITTING local order
      soundEngine.playSubmit();
      triggerRowFlash(intent.optionId, 'submit');
      optimisticOrdersRef.current.set(refId, optimisticOrder);
      setSnapshot((cur) => {
        if (!cur) return cur;
        if (cur.localOrders.some((o) => o.refId === refId)) return cur;
        return { ...cur, localOrders: [optimisticOrder, ...cur.localOrders] };
      });

      try {
        const res = await cockpitApi.submitOrder({ refId, intent });
        optimisticOrdersRef.current.delete(refId);
        const serverOrder = res?.order;
        if (serverOrder) {
          setSnapshot((cur) => {
            if (!cur) return cur;
            if (cur.activeAccountNumber && serverOrder.accountNumber !== cur.activeAccountNumber) {
              return {
                ...cur,
                localOrders: cur.localOrders.filter((o) => o.id !== optimisticId),
              };
            }
            const idx = cur.localOrders.findIndex(
              (o) => o.id === serverOrder.id || o.refId === refId || o.id === optimisticId,
            );
            if (idx >= 0) {
              const existing = cur.localOrders[idx]!;
              // Never overwrite a newer/terminal authoritative server order delivered earlier via WS
              if (
                !existing.id.startsWith('opt-') &&
                (TERMINAL_ORDER_STATES.has(existing.state) ||
                  existing.updatedAtMs > serverOrder.updatedAtMs ||
                  existing.filledQuantity > serverOrder.filledQuantity)
              ) {
                return cur;
              }
              return {
                ...cur,
                localOrders: cur.localOrders.map((o, i) => (i === idx ? serverOrder : o)),
              };
            }
            return { ...cur, localOrders: [serverOrder, ...cur.localOrders] };
          });
        } else if (res?.ok === false) {
          setSnapshot((cur) =>
            cur
              ? {
                  ...cur,
                  localOrders: cur.localOrders.filter(
                    (o) => o.id !== optimisticId && o.refId !== refId,
                  ),
                }
              : cur,
          );
          return false;
        }
        return true;
      } catch (err) {
        optimisticOrdersRef.current.delete(refId);
        setSnapshot((cur) =>
          cur
            ? {
                ...cur,
                localOrders: cur.localOrders.filter((o) => o.id !== optimisticId),
              }
            : cur,
        );
        triggerRowFlash(intent.optionId, 'reject');
        soundEngine.playReject();
        const rawErr = formatActionableError(
          err instanceof Error ? err.message : 'Unable to submit order.',
        );
        pushToast(
          'error',
          'Order Rejected',
          privacyModeRef.current ? redactSensitiveMessage(rawErr) : rawErr,
        );
        return false;
      }
    },
    [pushToast, triggerRowFlash],
  );

  const handleDirectLadderOrder = useCallback(
    async (quote: OptionContractQuote, action: OptionAction) => {
      const snap = snapshotRef.current;
      const activeAccountNumber = snap?.activeAccountNumber;
      if (!snap || !activeAccountNumber || snap.policy.mode !== 'LIVE') {
        pushToast('warning', 'Direct Fire Blocked', 'Enable LIVE mode with an active account first.');
        return;
      }
      const activeAcct = snap.accounts.find((a) => a.accountNumber === activeAccountNumber);
      if (activeAcct && !activeAcct.agenticAllowed) {
        pushToast('warning', 'Read-Only Account', 'Switch to Agentic account to route orders.');
        return;
      }
      if (isFrozenQuotes) {
        pushToast('warning', 'Quotes Frozen', 'Refresh telemetry before routing orders.');
        return;
      }

      const isClose = action === 'STC' || action === 'BTC';
      const isBuy = action === 'BTO' || action === 'BTC';
      const currentOrderType = orderTypeRef.current;
      const heldPos = snap.optionPositions.find(
        (p) => p.optionId === quote.optionId && p.accountNumber === activeAccountNumber,
      );
      const qty = isClose
        ? Math.max(1, Math.min(ticketQtyRef.current, heldPos?.availableQty ?? 1))
        : Math.max(1, ticketQtyRef.current);

      const rawPx =
        currentOrderType === 'smart_chase'
          ? computeSideFavorableMidSubCents(
              isBuy ? 'buy' : 'sell',
              quote.bidSubCents,
              quote.askSubCents,
              quote.minTicks,
            )
          : isBuy
            ? quote.askSubCents > 0
              ? quote.askSubCents
              : quote.markSubCents
            : quote.bidSubCents > 0
              ? quote.bidSubCents
              : quote.markSubCents;
      const limitPriceSubCents = roundToTick(
        rawPx > 0 ? rawPx : quote.markSubCents,
        quote.minTicks,
        'nearest',
      );

      let ack0dte = isClose;
      if (!ack0dte) {
        try {
          const today = getEasternParts(snap.serverNowMs || Date.now()).dateStr;
          ack0dte = window.sessionStorage.getItem(`rh_cockpit_0dte_ack_${today}`) === 'true';
        } catch {
          ack0dte = false;
        }
      }

      if (quote.overnightMarkOnly && (action === 'BTO' || action === 'STO')) {
        pushToast(
          'warning',
          'GTH Overnight Open Requires Confirmation',
          'NBBO bid/ask is paused outside RTH — confirm opening order in Quick Ticket or Trade Ladder.',
        );
        return;
      }

      const allowMktFallback =
        smartFallbackToMarketRef.current && (snap.policy.allowMarketOrders ?? true);

      const intent: SingleLegOrderIntent = {
        accountNumber: activeAccountNumber,
        optionId: quote.optionId,
        symbol: quote.symbol,
        strikeSubCents: quote.strikeSubCents,
        expirationDate: quote.expirationDate,
        optionType: quote.optionType,
        action,
        orderType: currentOrderType,
        quantity: qty,
        limitPriceSubCents,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ack0dte,
        ackWideSpread: action === 'STC' || action === 'BTC',
        ackCollarOverride: false,
        smartMaxSteps: smartFastPaceRef.current ? 2 : 3,
        smartFastPace: smartFastPaceRef.current,
        smartFallbackToMarket: allowMktFallback,
      };
      await handleSubmitOrder(generateUuidV4(), intent);
    },
    [handleSubmitOrder, isFrozenQuotes, pushToast],
  );

  const handleQuickBuy = useCallback(
    async (pos: OptionPosition, qty: number, peg: ExitPeg) => {
      const snap = snapshotRef.current;
      const activeAccountNumber = snap?.activeAccountNumber;
      if (!snap || !activeAccountNumber || snap.policy.mode !== 'LIVE') {
        pushToast('warning', 'Quick Buy Blocked', 'Enable LIVE mode with an active account first.');
        return;
      }
      const activeAcct = snap.accounts.find((a) => a.accountNumber === activeAccountNumber);
      if ((activeAcct && !activeAcct.agenticAllowed) || !pos.tradable) {
        pushToast('warning', 'Read-Only Account', 'Switch to Agentic account to route orders.');
        return;
      }
      if (isFrozenQuotes) {
        pushToast('warning', 'Quotes Frozen', 'Refresh telemetry before routing orders.');
        return;
      }
      if (pos.overnightMarkOnly) {
        handleAddToPosition(pos);
        pushToast(
          'warning',
          'GTH Overnight Open Requires Confirmation',
          'NBBO bid/ask is paused outside RTH — confirm opening order in the Order Blade.',
        );
        return;
      }
      let ack0dte = pos.dte > 0 || !snap.policy.require0dteAck;
      if (!ack0dte) {
        try {
          const today = getEasternParts(snap.serverNowMs || Date.now()).dateStr;
          ack0dte = window.sessionStorage.getItem(`rh_cockpit_0dte_ack_${today}`) === 'true';
        } catch {
          ack0dte = false;
        }
      }
      if (!ack0dte) {
        handleAddToPosition(pos);
        pushToast(
          'warning',
          'Acknowledge 0DTE Risk First',
          'Check the 0DTE risk confirmation once for today in the Order Blade before buying.',
        );
        return;
      }
      const spreadBps = computeSpreadBps(pos.bidSubCents, pos.askSubCents);
      if (spreadBps >= snap.policy.spreadWarningBps) {
        handleAddToPosition(pos);
        pushToast(
          'warning',
          `Wide Spread (${(spreadBps / 100).toFixed(1)}%)`,
          'Loaded in Order Blade — confirm wide-spread opening order there.',
        );
        return;
      }
      const buyOrderType: OrderExecutionType =
        peg === 'MKT' ? 'market' : peg === 'SMART' ? 'smart_chase' : 'limit';
      const rawPx =
        peg === 'BID'
          ? pos.bidSubCents
          : peg === 'ASK' || peg === 'MKT'
            ? pos.askSubCents
            : computeSideFavorableMidSubCents(
                'buy',
                pos.bidSubCents,
                pos.askSubCents,
                pos.minTicks,
              );
      const limitPriceSubCents = roundToTick(
        rawPx > 0 ? rawPx : pos.markSubCents,
        pos.minTicks,
        'nearest',
      );
      const intent: SingleLegOrderIntent = {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        symbol: pos.symbol,
        strikeSubCents: pos.strikeSubCents,
        expirationDate: pos.expirationDate,
        optionType: pos.optionType,
        action: 'BTO',
        orderType: buyOrderType,
        quantity: Math.max(1, Math.trunc(qty)),
        limitPriceSubCents,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ack0dte,
        ackWideSpread: false,
        ackCollarOverride: false,
        smartMaxSteps: smartFastPaceRef.current ? 2 : 3,
        smartFastPace: smartFastPaceRef.current,
        smartFallbackToMarket:
          smartFallbackToMarketRef.current && (snap.policy.allowMarketOrders ?? true),
      };
      await handleSubmitOrder(generateUuidV4(), intent);
    },
    [handleAddToPosition, handleSubmitOrder, isFrozenQuotes, pushToast],
  );

  const handleQuickExit = useCallback(
    async (pos: OptionPosition, qty: number, peg: ExitPeg) => {
      const action: OptionAction = pos.positionType === 'short' ? 'BTC' : 'STC';
      const isBuyExit = action === 'BTC';
      const exitOrderType: OrderExecutionType =
        peg === 'MKT' ? 'market' : peg === 'SMART' ? 'smart_chase' : 'limit';
      const rawPx =
        peg === 'BID'
          ? pos.bidSubCents
          : peg === 'ASK'
            ? pos.askSubCents
            : peg === 'MKT'
              ? isBuyExit
                ? pos.askSubCents
                : pos.bidSubCents
              : computeSideFavorableMidSubCents(
                  isBuyExit ? 'buy' : 'sell',
                  pos.bidSubCents,
                  pos.askSubCents,
                  pos.minTicks,
                );
      const limitPriceSubCents = roundToTick(
        rawPx > 0 ? rawPx : pos.markSubCents,
        pos.minTicks,
        'nearest',
      );
      const intent: SingleLegOrderIntent = {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        symbol: pos.symbol,
        strikeSubCents: pos.strikeSubCents,
        expirationDate: pos.expirationDate,
        optionType: pos.optionType,
        action,
        orderType: exitOrderType,
        quantity: qty,
        limitPriceSubCents,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ack0dte: true,
        ackWideSpread: true,
        ackCollarOverride: peg === 'BID' || peg === 'ASK',
        smartMaxSteps: smartFastPaceRef.current ? 2 : 3,
        smartFastPace: smartFastPaceRef.current,
        smartFallbackToMarket:
          smartFallbackToMarketRef.current && (snapshotRef.current?.policy.allowMarketOrders ?? true),
      };
      await handleSubmitOrder(generateUuidV4(), intent);
    },
    [handleSubmitOrder],
  );

  const handleFlattenPosition = useCallback(
    async (pos: OptionPosition) => {
      const snap = snapshotRef.current;
      if (!snap || snap.policy.mode !== 'LIVE') {
        pushToast('warning', 'Flatten Blocked', 'Enable LIVE mode before flattening.');
        return;
      }
      if (isFrozenQuotes) {
        pushToast('warning', 'Quotes Frozen', 'Refresh telemetry before flattening.');
        return;
      }
      if (!pos.tradable || (snap.activeAccountNumber && pos.accountNumber !== snap.activeAccountNumber)) {
        pushToast('warning', 'Read-Only Position', 'Switch to Agentic account to flatten.');
        return;
      }
      if (flatteningAllRef.current || flatteningOptionIdsRef.current.has(pos.optionId)) {
        return;
      }
      flatteningOptionIdsRef.current.add(pos.optionId);
      setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
      try {
        soundEngine.playSubmit();
        triggerRowFlash(pos.optionId, 'submit');
        const res = await cockpitApi.flattenPosition({
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          aggressionTicks: 1,
        });
        const failReason = getFlattenFailureReason(res);
        if (failReason) {
          triggerRowFlash(pos.optionId, 'reject');
          soundEngine.playReject();
          pushToast(
            'error',
            `Flatten ${pos.symbol} Failed`,
            privacyModeRef.current ? redactSensitiveMessage(failReason) : failReason,
          );
        } else if (res.alreadyFlat) {
          pushToast('info', `${pos.symbol} Already Flat`, res.reason ?? 'Position is already closed.');
        } else {
          pushToast(
            'warning',
            `Flattening ${pos.symbol}`,
            formatFlattenToastDetail(res, 'closing remaining qty.', privacyModeRef.current),
          );
        }
      } catch (err) {
        triggerRowFlash(pos.optionId, 'reject');
        soundEngine.playReject();
        const errMsg = err instanceof Error ? err.message : undefined;
        pushToast(
          'error',
          'Flatten Failed',
          errMsg && privacyModeRef.current ? redactSensitiveMessage(errMsg) : errMsg,
        );
      } finally {
        flatteningOptionIdsRef.current.delete(pos.optionId);
        setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
      }
    },
    [isFrozenQuotes, pushToast, triggerRowFlash],
  );

  const handleFlattenContract = useCallback(
    async (quote: OptionContractQuote, heldQty: number) => {
      const snap = snapshotRef.current;
      const activeAccountNumber = snap?.activeAccountNumber;
      if (!snap || !activeAccountNumber || snap.policy.mode !== 'LIVE') {
        pushToast('warning', 'Flatten Blocked', 'Enable LIVE mode with an active account first.');
        return;
      }
      if (isFrozenQuotes) {
        pushToast('warning', 'Quotes Frozen', 'Refresh telemetry before flattening.');
        return;
      }
      const matchedPos = snap.optionPositions.find(
        (p) => p.optionId === quote.optionId && p.accountNumber === activeAccountNumber,
      );
      if (!matchedPos || matchedPos.quantity <= 0) {
        pushToast('info', 'Position Already Flat', 'No open position found on active account.');
        return;
      }
      if (!matchedPos.tradable) {
        pushToast('warning', 'Read-Only Position', 'Switch to Agentic account to flatten.');
        return;
      }
      if (flatteningAllRef.current || flatteningOptionIdsRef.current.has(quote.optionId)) {
        return;
      }
      flatteningOptionIdsRef.current.add(quote.optionId);
      setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
      const cp = quote.optionType === 'call' ? 'C' : 'P';
      const label = `${quote.symbol} ${formatStrikeCompact(quote.strikeSubCents)}${cp}`;
      try {
        soundEngine.playSubmit();
        triggerRowFlash(quote.optionId, 'submit');
        const res = await cockpitApi.flattenPosition({
          accountNumber: matchedPos.accountNumber,
          optionId: quote.optionId,
          aggressionTicks: 1,
        });
        const failReason = getFlattenFailureReason(res);
        if (failReason) {
          triggerRowFlash(quote.optionId, 'reject');
          soundEngine.playReject();
          pushToast(
            'error',
            `Flatten ${label} Failed`,
            privacyModeRef.current ? redactSensitiveMessage(failReason) : failReason,
          );
        } else if (res.alreadyFlat) {
          pushToast('info', `${label} Already Flat`, res.reason ?? 'Position is already closed.');
        } else {
          pushToast(
            'warning',
            `Flattening ${privacyModeRef.current ? PRIVACY_MASK_QTY : Math.abs(heldQty)}× ${label}`,
            formatFlattenToastDetail(
              res,
              'closing full contract position.',
              privacyModeRef.current,
            ),
          );
        }
      } catch (err) {
        triggerRowFlash(quote.optionId, 'reject');
        soundEngine.playReject();
        const errMsg = err instanceof Error ? err.message : undefined;
        pushToast(
          'error',
          `Flatten ${label} Failed`,
          errMsg && privacyModeRef.current ? redactSensitiveMessage(errMsg) : errMsg,
        );
      } finally {
        flatteningOptionIdsRef.current.delete(quote.optionId);
        setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
      }
    },
    [isFrozenQuotes, pushToast, triggerRowFlash],
  );

  const handleFlattenAllPositions = useCallback(async () => {
    const snap = snapshotRef.current;
    const activeAccountNumber = snap?.activeAccountNumber;
    if (!snap || !activeAccountNumber || snap.policy.mode !== 'LIVE') {
      pushToast('warning', 'Flatten All Blocked', 'Enable LIVE mode with an active account first.');
      return;
    }
    if (isFrozenQuotes) {
      pushToast('warning', 'Quotes Frozen', 'Refresh telemetry before flattening.');
      return;
    }
    if (flatteningAllRef.current) return;
    const tradable = snap.optionPositions.filter(
      (p) => p.accountNumber === activeAccountNumber && p.tradable && p.quantity > 0,
    );
    if (tradable.length === 0) {
      pushToast('info', 'No Tradable Positions', 'Nothing open to flatten in active account.');
      return;
    }
    flatteningAllRef.current = true;
    setIsFlatteningAll(true);
    for (const pos of tradable) {
      flatteningOptionIdsRef.current.add(pos.optionId);
    }
    setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
    try {
      soundEngine.playSubmit();
      for (const pos of tradable) {
        triggerRowFlash(pos.optionId, 'submit');
      }
      const results = await Promise.allSettled(
        tradable.map((pos) =>
          cockpitApi.flattenPosition({
            accountNumber: pos.accountNumber,
            optionId: pos.optionId,
            aggressionTicks: 1,
          }),
        ),
      );
      const failedLabels: string[] = [];
      let firstErrorMsg: string | null = null;
      results.forEach((res, idx) => {
        const pos = tradable[idx]!;
        const cp = pos.optionType === 'call' ? 'C' : 'P';
        const contractLabel = `${pos.symbol} ${formatStrikeCompact(pos.strikeSubCents)}${cp}`;
        if (res.status === 'rejected') {
          triggerRowFlash(pos.optionId, 'reject');
          failedLabels.push(contractLabel);
          if (!firstErrorMsg && res.reason instanceof Error && res.reason.message) {
            firstErrorMsg = res.reason.message;
          }
          return;
        }
        const failReason = getFlattenFailureReason(res.value);
        if (failReason) {
          triggerRowFlash(pos.optionId, 'reject');
          failedLabels.push(contractLabel);
          if (!firstErrorMsg) {
            firstErrorMsg = failReason;
          }
        }
      });
      const failed = failedLabels.length;
      const succeeded = results.length - failed;
      if (failed === 0) {
        pushToast(
          'warning',
          `Flatten All Dispatched (${succeeded})`,
          'Cancelling working orders & closing all tradable positions.',
        );
      } else {
        soundEngine.playReject();
        const failedPreview = failedLabels.slice(0, 3).join(', ');
        const more = failedLabels.length > 3 ? ` +${failedLabels.length - 3} more` : '';
        const safeErrMsg =
          firstErrorMsg && privacyModeRef.current
            ? redactSensitiveMessage(firstErrorMsg)
            : firstErrorMsg;
        const detail = `${failedPreview}${more}${safeErrMsg ? ` — ${safeErrMsg}` : ''}`;
        pushToast(
          'error',
          succeeded === 0
            ? `Flatten All Failed (${failed})`
            : `Flatten All Partial (${succeeded}/${results.length})`,
          detail,
        );
      }
    } finally {
      flatteningAllRef.current = false;
      setIsFlatteningAll(false);
      for (const pos of tradable) {
        flatteningOptionIdsRef.current.delete(pos.optionId);
      }
      setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
    }
  }, [isFrozenQuotes, pushToast, triggerRowFlash]);

  const handleWalkOrder = useCallback(
    async (order: BrokerOrder, newLimitPriceSubCents: number, ackCollarOverride = false) => {
      if (pendingWalkInFlightRef.current.has(order.brokerOrderId)) return;
      pendingWalkInFlightRef.current.add(order.brokerOrderId);
      setPendingWalks((prev) => {
        const next = new Map(prev);
        next.set(order.brokerOrderId, newLimitPriceSubCents);
        return next;
      });
      try {
        soundEngine.playGlassyTick();
        const res = await cockpitApi.walkOrder({
          brokerOrderId: order.brokerOrderId,
          newLimitPriceSubCents,
          ackCollarOverride,
        });
        if (res.ok === false || res.aborted) {
          if (res.aborted && /already filled/i.test(res.reason ?? '')) {
            // Order filled cleanly during walk/chase — let the authoritative fill toast handle notification
            return;
          }
          const optId = res.order?.optionId ?? order.legs[0]?.optionId;
          if (optId) {
            triggerRowFlash(optId, 'reject');
          }
          soundEngine.playReject();
          const rawWalkReason = res.reason ?? 'Walk aborted';
          pushToast(
            'warning',
            `Walk ${order.chainSymbol} Aborted`,
            privacyModeRef.current ? redactSensitiveMessage(rawWalkReason) : rawWalkReason,
          );
        } else {
          pushToast(
            'info',
            `Walking ${order.chainSymbol}`,
            `New limit $${(newLimitPriceSubCents / 10_000).toFixed(2)}`,
          );
        }
      } catch (err) {
        const optId = order.legs[0]?.optionId;
        if (optId) {
          triggerRowFlash(optId, 'reject');
        }
        soundEngine.playReject();
        const walkErr = err instanceof Error ? err.message : undefined;
        pushToast(
          'error',
          'Walk Failed',
          walkErr && privacyModeRef.current ? redactSensitiveMessage(walkErr) : walkErr,
        );
      } finally {
        pendingWalkInFlightRef.current.delete(order.brokerOrderId);
        setPendingWalks((prev) => {
          if (!prev.has(order.brokerOrderId)) return prev;
          const next = new Map(prev);
          next.delete(order.brokerOrderId);
          return next;
        });
      }
    },
    [pushToast, triggerRowFlash],
  );

  const handleCancelOrder = useCallback(
    async (brokerOrderId: string) => {
      if (pendingCancelInFlightRef.current.has(brokerOrderId)) return;
      pendingCancelInFlightRef.current.add(brokerOrderId);
      setPendingCancels((prev) => {
        const next = new Set(prev);
        next.add(brokerOrderId);
        return next;
      });
      try {
        soundEngine.playCancel();
        const res = await cockpitApi.cancelOrder(brokerOrderId);
        const rawBrokerState = res?.brokerState?.toLowerCase() ?? null;
        const terminalState: 'CANCELLED' | 'FILLED' | 'REJECTED' | null =
          res?.order?.state === 'CANCELLED' || rawBrokerState === 'cancelled' || rawBrokerState === 'canceled'
            ? 'CANCELLED'
            : res?.order?.state === 'FILLED' || rawBrokerState === 'filled'
              ? 'FILLED'
              : res?.order?.state === 'REJECTED' || rawBrokerState === 'rejected' || rawBrokerState === 'failed'
                ? 'REJECTED'
                : null;
        setSnapshot((cur) => {
          if (!cur) return cur;
          return {
            ...cur,
            brokerOrders: cur.brokerOrders.map((o) => {
              if (o.brokerOrderId !== brokerOrderId) return o;
              if (terminalState === 'CANCELLED') {
                return { ...o, state: 'cancelled', remainingQuantity: 0 };
              }
              if (terminalState === 'FILLED') {
                return {
                  ...o,
                  state: 'filled',
                  processedQuantity: o.quantity,
                  remainingQuantity: 0,
                };
              }
              if (terminalState === 'REJECTED') {
                return { ...o, state: 'rejected', remainingQuantity: 0 };
              }
              // Never downgrade an already-terminal order (e.g. settled via WS before HTTP resolved) back to pending_cancel
              if (!WORKING_STATES.has(o.state.toLowerCase()) || o.remainingQuantity <= 0) {
                return o;
              }
              return { ...o, state: 'pending_cancel' };
            }),
          };
        });
        if (terminalState === 'CANCELLED') {
          pushToast('info', 'Order Cancelled', `Order ${brokerOrderId.slice(0, 8)}…`);
        } else if (terminalState === 'FILLED') {
          pushToast('info', 'Order Already Filled', `Order ${brokerOrderId.slice(0, 8)}…`);
        } else if (terminalState === 'REJECTED') {
          pushToast('info', 'Order Already Rejected', `Order ${brokerOrderId.slice(0, 8)}…`);
        } else {
          pushToast('info', 'Cancel Requested', `Order ${brokerOrderId.slice(0, 8)}… settling`);
        }
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Cancel Failed', err instanceof Error ? err.message : undefined);
      } finally {
        pendingCancelInFlightRef.current.delete(brokerOrderId);
        setPendingCancels((prev) => {
          if (!prev.has(brokerOrderId)) return prev;
          const next = new Set(prev);
          next.delete(brokerOrderId);
          return next;
        });
      }
    },
    [pushToast],
  );

  const handleCancelAll = useCallback(async () => {
    if (cancellingAllRef.current) return;
    cancellingAllRef.current = true;
    setIsCancellingAll(true);
    try {
      soundEngine.playCancel();
      const res = await cockpitApi.cancelAllOrders();
      const failedCount = res.failedCount ?? 0;
      if (res.ok === false || failedCount > 0) {
        soundEngine.playReject();
        pushToast(
          'error',
          'CANCEL ALL Incomplete',
          `Cancelled ${res.cancelledCount ?? 0} order(s), ${failedCount} failed — check Working tab.`,
        );
      } else {
        // Optimistically clear working order count in TopBar & Holdings immediately
        setSnapshot((cur) => {
          if (!cur) return cur;
          return {
            ...cur,
            brokerOrders: cur.brokerOrders.map((o) =>
              WORKING_STATES.has(o.state.toLowerCase()) && o.remainingQuantity > 0
                ? { ...o, state: 'cancelled', remainingQuantity: 0 }
                : o,
            ),
          };
        });
        setPendingCancels(new Set());
        pushToast(
          'warning',
          'CANCEL ALL Dispatched',
          res.cancelledCount !== undefined
            ? `Cancelled ${res.cancelledCount} working order(s).`
            : 'All working orders cancel requested.',
        );
      }
    } catch (err) {
      soundEngine.playReject();
      pushToast('error', 'Cancel All Failed', err instanceof Error ? err.message : undefined);
    } finally {
      cancellingAllRef.current = false;
      setIsCancellingAll(false);
    }
  }, [pushToast]);

  const handleUnlockReconciling = useCallback(
    async (optionId: string, orderId?: string) => {
      try {
        await cockpitApi.unlockReconciling(optionId, orderId);
        soundEngine.playGlassyTick();
        pushToast('success', 'Contract Unlocked', 'Manual verification recorded in audit ledger.');
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Unlock Failed', err instanceof Error ? err.message : undefined);
      }
    },
    [pushToast],
  );

  const handleCreatePriceTrigger = useCallback(
    async (req: CreatePriceTriggerRequest) => {
      try {
        const created = await cockpitApi.createPriceTrigger(req);
        soundEngine.playGlassyTick();
        if (created.length > 0) {
          setSnapshot((cur) => {
            if (!cur) return cur;
            const createdIds = new Set(created.map((t) => t.id));
            const merged = [
              ...created,
              ...cur.priceTriggers.filter((t) => !createdIds.has(t.id)),
            ];
            return { ...cur, priceTriggers: merged };
          });
        }
        // Note: server broadcasts authoritative "Armed OCO Bracket / Price Trigger" WS toast — avoid duplicate toast!
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Trigger Creation Failed', err instanceof Error ? err.message : undefined);
        throw err;
      }
    },
    [pushToast],
  );

  const handleChangeLeftPaneView = useCallback(
    (next: 'chain' | 'ladder') => {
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

  const handleMovePriceTrigger = useCallback(
    async (triggerId: string, newTargetSubCents: number) => {
      try {
        await cockpitApi.movePriceTrigger(triggerId, newTargetSubCents);
        soundEngine.playGlassyTick();
        setSnapshot((cur) => {
          if (!cur) return cur;
          return {
            ...cur,
            priceTriggers: cur.priceTriggers.map((t) =>
              t.id === triggerId
                ? { ...t, targetUnderlyingSubCents: newTargetSubCents, consecutiveHits: 0 }
                : t,
            ),
          };
        });
        pushToast('info', `Moved trigger to $${(newTargetSubCents / 10_000).toFixed(2)}`);
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Failed to Move Trigger', err instanceof Error ? err.message : undefined);
        throw err;
      }
    },
    [pushToast],
  );

  const handleCancelPriceTrigger = useCallback(
    async (triggerId: string, cancelGroup = false) => {
      try {
        await cockpitApi.cancelPriceTrigger(triggerId, cancelGroup);
        soundEngine.playCancel();
        setSnapshot((cur) => {
          if (!cur) return cur;
          const target = cur.priceTriggers.find((t) => t.id === triggerId);
          const groupId = cancelGroup ? target?.ocoGroupId : null;
          return {
            ...cur,
            priceTriggers: cur.priceTriggers.map((t) =>
              t.id === triggerId || (groupId && t.ocoGroupId === groupId)
                ? { ...t, status: 'CANCELLED' as const }
                : t,
            ),
          };
        });
        pushToast(
          'info',
          cancelGroup ? 'OCO Bracket Cancelled' : 'Price Trigger Cancelled',
        );
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Cancel Trigger Failed', err instanceof Error ? err.message : undefined);
      }
    },
    [pushToast],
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
    commandPaletteOpen ||
    activeChartTriggerPos !== null;

  useHotkeys({
    modalOpen: anyModalOpen,
    onOpenCommandPalette: () => {
      soundEngine.playGlassyTick();
      setCommandPaletteOpen((o) => !o);
    },
    onFocusTickerSearch: () => {
      soundEngine.playGlassyTick();
      setCommandPaletteOpen(true);
    },
    onSelectWatchlistIndex: (idx) => {
      const sym = PINNED_WATCHLIST[idx];
      if (sym) handleSelectSymbol(sym);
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
      const nextIdx = Math.max(0, Math.min(visible.length - 1, focusedStrikeIndexRef.current + delta));
      setFocusedStrikeIndex(nextIdx);
      const row = visible[nextIdx];
      const preferPut = liveSelectedQuoteRef.current?.optionType === 'put';
      const q = preferPut ? row?.put ?? row?.call : row?.call ?? row?.put;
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
    onTicketPrimarySubmit: () => ticketRef.current?.triggerPrimarySubmit(),
    onCancelAll: () => void handleCancelAll(),
    onRefresh: () => void handleRefresh(),
    onToggleHelpModal: () => setHelpModalOpen((o) => !o),
    onTogglePrivacyMode: handleTogglePrivacyMode,
    onEscape: () => {
      setCommandPaletteOpen(false);
      setOauthModalOpen(false);
      setAuditDrawerOpen(false);
      setHelpModalOpen(false);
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
  const handleOpenCommandPalette = useCallback(() => {
    soundEngine.playGlassyTick();
    setCommandPaletteOpen(true);
  }, []);
  const handleRefreshSync = useCallback(() => {
    void handleRefresh();
  }, [handleRefresh]);

  // Project currently selected contract Strike & Breakeven LIVE onto the Hero Chart!
  const selectedContractLevels = useMemo(() => {
    const q = liveSelectedQuote;
    const activeSym = normalizeIndexSymbol(snapshot?.activeChain?.symbol);
    if (!q || !activeSym || normalizeIndexSymbol(q.symbol) !== activeSym) return null;
    const strikePrice = q.strikeSubCents / SUBCENTS_PER_DOLLAR;
    if (!Number.isFinite(strikePrice) || strikePrice <= 0) return null;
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
    return {
      label: `${formatStrikeCompact(q.strikeSubCents)}${isCall ? 'C' : 'P'}`,
      strikePrice,
      breakevenPrice,
      isCall,
    };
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

  useEffect(() => {
    if (authState !== 'authenticated' || !entitlement?.required) return;
    const onFocus = () => {
      void cockpitApi.getEntitlement().then((status) => {
        if (status) setEntitlement(status);
      });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [authState, entitlement?.required]);

  const handleStartDiscordEntitlement = useCallback(async () => {
    setEntitlementBusy(true);
    setEntitlementError(null);
    try {
      const { authorizeUrl } = await cockpitApi.startEntitlementLogin();
      window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setEntitlementError(err instanceof Error ? err.message : 'Unable to start Discord sign-in');
    } finally {
      setEntitlementBusy(false);
    }
  }, []);

  const handleCheckEntitlement = useCallback(async (forceRefresh = false) => {
    setEntitlementBusy(true);
    setEntitlementError(null);
    try {
      const status = forceRefresh
        ? await cockpitApi.refreshEntitlement()
        : await cockpitApi.getEntitlement();
      if (status) {
        setEntitlement(status);
      }
    } catch (err) {
      setEntitlementError(err instanceof Error ? err.message : 'Unable to verify membership');
    } finally {
      setEntitlementBusy(false);
    }
  }, []);

  /* ==================== Unauthorized Local Bootstrap Gate ==================== */

  if (authState === 'unauthorized') {
    return (
      <div className="h-full w-full flex items-center justify-center bg-[#111214] p-6">
        <div className="max-w-md w-full rounded-xl cockpit-elevated border border-white/[0.08] p-6 text-center space-y-4">
          <div className="mx-auto flex items-center justify-center">
            <BetterRobinhoodMark size={44} tone="live" />
          </div>
          <div>
            <h1 className="font-display font-bold text-lg text-[#F4F5F7]">
              Local Session Required
            </h1>
            <p className="text-xs text-[#9BA1AE] mt-1.5 leading-relaxed">
              For execution security, open Better Robinhood using the one-time launch URL printed by the
              local CLI (<code className="font-mono-num text-[#26A69A]">#code=...</code>) so an
              HttpOnly session cookie and CSRF token can be established.
            </p>
            {authError && (
              <div className="mt-2.5 text-data font-mono-num text-[#E5C886] bg-[#D4A14B]/10 border border-[#D4A14B]/30 rounded-lg px-2.5 py-1.5">
                {authError}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => void bootstrapSession()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#26A69A] text-[#111214] hover:bg-[#33B8AB] text-xs font-display font-bold transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Retry Session Check
          </button>
        </div>
      </div>
    );
  }

  if (entitlement?.required && entitlement.mode === 'unauthenticated') {
    return (
      <div className="h-full w-full flex items-center justify-center bg-[#111214] p-6">
        <div className="max-w-md w-full rounded-xl cockpit-elevated border border-white/[0.08] p-6 text-center space-y-4">
          <div className="mx-auto flex items-center justify-center">
            <BetterRobinhoodMark size={44} tone="live" />
          </div>
          <div>
            <h1 className="font-display font-bold text-lg text-[#F4F5F7]">
              Sign In to Better Robinhood
            </h1>
            <p className="text-xs text-[#9BA1AE] mt-1.5 leading-relaxed">
              Official signed builds verify your Discord membership before unlocking live Robinhood MCP
              execution. Your Robinhood credentials stay strictly on this computer.
            </p>
            {entitlementError && (
              <div className="mt-2.5 text-data font-mono-num text-[#E5C886] bg-[#D4A14B]/10 border border-[#D4A14B]/30 rounded-lg px-2.5 py-1.5">
                {entitlementError}
              </div>
            )}
          </div>
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              disabled={entitlementBusy}
              onClick={() => void handleStartDiscordEntitlement()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#5865F2] text-white hover:bg-[#4752C4] disabled:opacity-50 text-xs font-display font-bold transition-colors"
            >
              Continue with Discord
            </button>
            <button
              type="button"
              disabled={entitlementBusy}
              onClick={() => void handleCheckEntitlement(false)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white/[0.08] text-[#E8EAEE] hover:bg-white/[0.14] disabled:opacity-50 text-xs font-display font-semibold transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Check Status
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <PrivacyModeProvider value={privacyMode}>
    <div className="relative h-full w-full flex flex-col overflow-hidden bg-[#111214]">
      {/* Compact SIM Telemetry Strip */}
      {isSim && (
        <div className="relative z-30 h-5 shrink-0 bg-[#141517] border-b border-[#D4A14B]/25 px-2.5 flex items-center justify-between text-compact font-mono-num">
          <span className="inline-flex items-center gap-1.5 font-semibold tracking-wider text-[#D4A14B]">
            <span className="w-1.5 h-1.5 rounded-full bg-[#D4A14B]" aria-hidden="true" />
            <span>SIMULATION MODE ACTIVE</span>
            <span className="text-[#5E6472]">·</span>
            <span className="text-[#9BA1AE] font-medium">
              FAKE ROBINHOOD MCP · NO REAL ORDERS ROUTED
            </span>
          </span>
          <span className="text-[#5E6472] hidden sm:inline">BETTER ROBINHOOD // SIM</span>
        </div>
      )}

      {/* Lapsed Membership Exit-Only Recovery Strip */}
      {entitlement?.required && entitlement.mode === 'exit_only' && (
        <div className="relative z-30 h-6 shrink-0 bg-[#2A1F12] border-b border-[#D4A14B]/40 px-2.5 flex items-center justify-between text-compact font-mono-num">
          <span className="inline-flex items-center gap-1.5 font-semibold tracking-wider text-[#F5C16C]">
            <AlertTriangle className="w-3 h-3 shrink-0" />
            <span>MEMBERSHIP EXPIRED · EXIT-ONLY MODE</span>
            <span className="text-[#9BA1AE] font-normal hidden md:inline">
              Opening orders disabled; closing, flattening, and cancelling remain enabled.
            </span>
          </span>
          <button
            type="button"
            disabled={entitlementBusy}
            onClick={() => void handleCheckEntitlement(true)}
            className="px-2 py-0.5 rounded bg-[#D4A14B]/20 hover:bg-[#D4A14B]/30 text-[#F5C16C] font-semibold transition-colors"
          >
            Refresh Membership
          </button>
        </div>
      )}

      {/* 46px Flat Matte Top Status & Safety Bar */}
      <TopBar
        snapshot={snapshot}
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
      />

      {/* Rate-Limit or Frozen Telemetry Warning Strip */}
      {(isFrozenQuotes && snapshot) || isRateLimited ? (
        <div className="relative z-20 shrink-0 px-2.5 py-1 bg-[#1D1516] border-b border-[#D1594D]/35 flex items-center justify-between gap-2 text-data text-[#EBC5C1]">
          <span className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="w-3.5 h-3.5 text-[#D1594D] shrink-0" />
            {isRateLimited
              ? 'Robinhood MCP rate limit backoff active. Cancels remain active.'
              : 'Quotes are FROZEN. New entries & exits are blocked until fresh telemetry resumes; CANCEL ALL stays active.'}
          </span>
          <button
            type="button"
            onClick={handleRefreshSync}
            className="px-2 py-0.5 rounded bg-[#D1594D]/18 border border-[#D1594D]/40 text-[#F4F5F7] hover:bg-[#D1594D]/28 font-mono-num text-data transition-colors"
          >
            Retry Now (R)
          </button>
        </div>
      ) : null}

      {/* Persistent Sleep / Disconnect Watchdog Banner for Armed Server-Side Triggers */}
      {watchdogAlert ? (
        <div
          data-testid="armed-trigger-watchdog-banner"
          className="relative z-20 shrink-0 px-2.5 py-1 bg-[#1C1812] border-b border-[#D4A14B]/35 flex items-center justify-between gap-2 text-data text-[#E9D7B2]"
        >
          <span className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="w-3.5 h-3.5 text-[#D4A14B] shrink-0" />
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
            className="px-2 py-0.5 rounded bg-[#D4A14B]/18 border border-[#D4A14B]/40 text-[#F4F5F7] hover:bg-[#D4A14B]/28 font-mono-num text-data transition-colors shrink-0"
          >
            Sync &amp; Dismiss
          </button>
        </div>
      ) : null}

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
            className="relative z-10 flex-1 min-h-0 p-1.5 flex overflow-hidden"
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
              {leftPaneView === 'ladder' ? (
                <LazyBladeErrorBoundary
                  onRetry={handleRetryTradeLadder}
                  onFallbackToChain={() => handleChangeLeftPaneView('chain')}
                >
                  <Suspense
                    fallback={
                      <div className="h-full w-full rounded-xl cockpit-panel flex items-center justify-center text-xs font-mono-num text-[#9BA1AE]">
                        Loading Price Ladder…
                      </div>
                    }
                  >
                    <TradeLadderLazy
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
              ) : (
                <ChainPanel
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
                  onFlattenAllPositions={handleFlattenAllPositions}
                  onFlattenContract={handleFlattenContract}
                  onSwitchToLadder={handleSwitchLeftPaneToLadder}
                  onPreloadLadder={preloadTradeLadder}
                />
              )}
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
              className="split-resize-handle hidden min-[1100px]:flex shrink-0 mx-0.5"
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
                        embeddedDeskMode
                        isAuthenticated={authState === 'authenticated'}
                        activeChainSymbol={snapshot?.activeChain?.symbol ?? 'SPY'}
                        underlyingQuotes={snapshot?.underlyingQuotes}
                        marketPulse={snapshot?.marketPulse}
                        optionPositions={snapshot?.optionPositions ?? EMPTY_OPTION_POSITIONS}
                        priceTriggers={snapshot?.priceTriggers ?? EMPTY_PRICE_TRIGGERS}
                        selectedContractLevels={selectedContractLevels}
                        selectedQuote={liveSelectedQuote}
                        workingOrders={snapshot?.brokerOrders ?? EMPTY_BROKER_ORDERS}
                        focusSymbolRequest={chartFocusRequest}
                        onConsumeFocusRequest={handleConsumeChartFocusRequest}
                        onLinkToChain={handleLinkChartToChain}
                        onPickChartTrigger={handlePickChartTrigger}
                        serverPreferences={serverPreferences}
                        onPersistPreference={persistPreferences}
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
                    onSelectOrderContract={handleSelectOrderContract}
                    onQuickBuy={handleQuickBuy}
                    onQuickExit={handleQuickExit}
                    onFlattenPosition={handleFlattenPosition}
                    onFlattenAllPositions={handleFlattenAllPositions}
                    onWalkOrder={handleWalkOrder}
                    onCancelOrder={handleCancelOrder}
                    onUnlockReconciling={handleUnlockReconciling}
                    onCreatePriceTrigger={handleCreatePriceTrigger}
                    onCancelPriceTrigger={handleCancelPriceTrigger}
                    onToggleTradingMode={handleToggleTradingMode}
                    onOpenChartForSymbol={handleOpenChartForSymbol}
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
                className="split-resize-handle hidden min-[1380px]:flex shrink-0 mx-0.5"
              />

              {/* Order Blade: full-width stacked below Charts+Holdings on 1100–1379px; resizable right column on >=1380px */}
              <div
                ref={deskTicketPaneRef}
                style={
                  deskTicketWidthPx !== null
                    ? ({ '--desk-ticket-w': `${deskTicketWidthPx}px` } as React.CSSProperties)
                    : undefined
                }
                className={`min-h-0 w-full shrink-0 min-[1100px]:h-[540px] min-[1380px]:h-full ${
                  deskTicketWidthPx !== null
                    ? 'min-[1380px]:w-[clamp(280px,var(--desk-ticket-w),calc(100%-420px))]'
                    : 'min-[1380px]:w-[312px] min-[1440px]:w-[328px]'
                } ${compactTab === 'order' ? 'block h-full' : 'hidden min-[1100px]:block'}`}
              >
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
                  onToggleTradingMode={handleToggleTradingMode}
                />
              </div>
            </div>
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
                snapshot={snapshot}
                isAuthenticated={authState === 'authenticated'}
                safetyMode={safetyMode}
                isLiveMode={isLiveMode}
                isFrozenQuotes={isFrozenQuotes}
                smartFastPace={smartFastPace}
                smartFallbackToMarket={smartFallbackToMarket}
                serverPreferences={serverPreferences}
                onPersistPreference={persistPreferences}
                onSelectSymbol={handleSelectSymbol}
                onSubmitOrder={handleSubmitOrder}
                onCancelOrder={handleCancelOrder}
                onFlattenPosition={handleFlattenPosition}
                onCreatePriceTrigger={handleCreatePriceTrigger}
                onVisibleOptionIdsChange={handleTosVisibleOptionIdsChange}
              />
            </Suspense>
          </LazyBladeErrorBoundary>
        </main>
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
                initialTargetSubCents={chartTriggerTarget.targetSubCents}
                onCreateTrigger={handleCreatePriceTrigger}
                onCancelTrigger={handleCancelPriceTrigger}
                onClose={() => setChartTriggerTarget(null)}
              />
            </Suspense>
          );
        })()}

      {/* Global Command Palette (⌘K or /) — mount only when open so hidden ticks incur 0 rebuilds */}
      {commandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={commandPaletteOpen}
            snapshot={snapshot}
            workspaceView={workspaceView}
            safetyMode={safetyMode}
            soundEnabled={soundEnabled}
            privacyMode={privacyMode}
            onClose={() => setCommandPaletteOpen(false)}
            onSelectSymbol={handleSelectSymbol}
            onChangeWorkspaceView={handleChangeWorkspaceView}
            onSetArmed={(mode) => handleSetArmed(mode)}
            onCancelAll={handleCancelAll}
            onRefresh={handleRefreshSync}
            onToggleSound={handleToggleSound}
            onTogglePrivacyMode={handleTogglePrivacyMode}
            onOpenAuditDrawer={handleOpenAuditDrawer}
            onOpenAuthModal={handleOpenAuthModal}
            onOpenHelpModal={handleOpenHelpModal}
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
          <ShortcutsModal open={helpModalOpen} onClose={() => setHelpModalOpen(false)} />
        </Suspense>
      )}
    </div>
    </PrivacyModeProvider>
  );
};
