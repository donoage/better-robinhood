import React, { Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BetterRobinhoodMark } from './BrandMark';
import {
  DEFAULT_RISK_POLICY,
  formatCentsDisplay,
  formatIntegerWithCommas,
  SUBCENTS_PER_DOLLAR,
  type CockpitSnapshot,
  type RiskPolicy,
} from '@better-robinhood/shared';
import {
  AlertTriangle,
  Bell,
  BellOff,
  BookOpen,
  Bookmark,
  CandlestickChart,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Keyboard,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  Lock,
  Moon,
  RefreshCw,
  ScrollText,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Volume2,
  VolumeX,
  XCircle,
  Zap,
} from 'lucide-react';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import {
  computeFreshness,
  formatCompactDollars,
  formatCountdownSec,
  formatPct,
  maskAccountNumber,
} from '../utils/format';
import {
  PRIVACY_MASK_ACCOUNT,
  PRIVACY_MASK_AMOUNT,
  redactSensitiveMessage,
} from '../state/privacyMode';
import {
  isDesktopAlertsDenied,
  isDesktopAlertsEnabled,
  isDesktopAlertsSupported,
  toggleDesktopAlerts,
} from '../utils/desktopNotify';
import { TickerLogo } from './TickerLogo';
import type { HotkeyOverrides } from '../lib/hotkeyConfig';
import type { WorkspaceLayoutSnapshot, WorkspacePreset } from '../lib/workspacePresets';
import { COMPANION_TOOLS } from '../lib/companionTools';

const createLazyRiskSettingsPopover = () =>
  React.lazy(() =>
    import('./RiskSettingsPopover').then((m) => ({ default: m.RiskSettingsPopover })),
  );
const createLazyWorkspacePresetsPopover = () =>
  React.lazy(() =>
    import('./WorkspacePresetsPopover').then((m) => ({ default: m.WorkspacePresetsPopover })),
  );

class PopoverErrorBoundary extends React.Component<
  {
    label: string;
    onRetry: () => void;
    onClose: () => void;
    children: React.ReactNode;
  },
  { hasError: boolean }
> {
  override state = { hasError: false };
  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }
  override componentDidCatch(): void {
    // Prevent a failed lazy popover chunk from crashing the live trading cockpit
  }
  override render() {
    if (this.state.hasError) {
      return (
        <div
          role="dialog"
          aria-label={this.props.label}
          className="arc-popover absolute right-0 top-[38px] z-50 w-[260px] rounded-[8px] p-3 text-xs space-y-2"
        >
          <div className="text-[#FFA9A3] font-medium">{this.props.label} failed to load.</div>
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={this.props.onClose}
              className="px-2 py-1 rounded bg-white/[0.08] hover:bg-white/[0.14] text-[#C4C9D4]"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false });
                this.props.onRetry();
              }}
              className="px-2 py-1 rounded bg-[#26A69A] text-[#141517] font-semibold"
            >
              Retry
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export type WorkspaceView = 'desk' | 'tos' | 'chart';
export type ThemeMode = 'dark' | 'paper';

export interface FreshnessStore {
  getLastPollSuccessMs: () => number;
  subscribe: (listener: () => void) => () => void;
}

export interface TopBarEscapeContext {
  openMenu: 'account' | 'mode' | 'presets' | 'tools' | 'settings' | 'armed' | null;
  target: EventTarget | null;
  hasOpenCockpitSelectMenu: boolean;
  hasMountedPresetsPopover: boolean;
}

/**
 * Returns true when TopBar's capture-phase Escape listener should defer to an inner
 * control (open CockpitSelect listbox, native <select>, or WorkspacePresetsPopover's
 * own Escape handler for inline rename/import/close) rather than immediately closing
 * the parent popover.
 */
export function shouldDeferTopBarEscape(ctx: TopBarEscapeContext): boolean {
  if (ctx.hasOpenCockpitSelectMenu) return true;
  if (ctx.openMenu === 'presets' && ctx.hasMountedPresetsPopover) return true;
  type ClosestLike = { tagName?: string; closest: (selector: string) => unknown };
  const target = ctx.target as
    | { tagName?: string; closest?: (selector: string) => unknown; parentElement?: { tagName?: string; closest?: (selector: string) => unknown } | null }
    | null;
  const el: ClosestLike | null =
    target && typeof target.closest === 'function'
      ? (target as ClosestLike)
      : target?.parentElement && typeof target.parentElement.closest === 'function'
        ? (target.parentElement as ClosestLike)
        : null;
  if (!el) return false;
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'SELECT') return true;
  if (el.closest('select, [data-cockpit-select-menu="true"], [role="listbox"]') !== null) {
    return true;
  }
  if (
    (tag === 'INPUT' || tag === 'TEXTAREA') &&
    el.closest('[data-testid="workspace-presets-popover"]') !== null
  ) {
    return true;
  }
  return false;
}

export interface TopBarProps {
  snapshot: CockpitSnapshot | null;
  freshnessStore?: FreshnessStore;
  wsStatus: 'connecting' | 'open' | 'reconnecting' | 'closed';
  workspaceView: WorkspaceView;
  themeMode?: ThemeMode;
  privacyMode?: boolean;
  safetyMode: ExecutionSafetyMode;
  armedExpiresAtMs: number;
  armedTotalSec: number;
  workingOrderCount: number;
  armedTriggerCount: number;
  soundEnabled: boolean;
  isRefreshing: boolean;
  isCancellingAll: boolean;
  isSwitchingAccount?: boolean;
  onChangeWorkspaceView: (view: WorkspaceView) => void;
  onToggleTheme?: () => void;
  onTogglePrivacyMode?: () => void;
  onToggleSound: () => void;
  onRefresh: () => void;
  onSelectAccount: (accountNumber: string) => Promise<void>;
  onToggleTradingMode: (nextMode: 'READ_ONLY' | 'LIVE') => Promise<void>;
  onUpdatePolicy: (patch: Partial<RiskPolicy>) => Promise<void>;
  onSetArmed: (mode: ExecutionSafetyMode, extend?: boolean) => void;
  onCancelAll: () => Promise<void>;
  onOpenAuthModal: () => void;
  onOpenAuditDrawer: () => void;
  onOpenHelpModal: () => void;
  onOpenCommandPalette: () => void;
  onOpenSpreadBuilder?: () => void;
  onSelectSymbol?: (symbol: string) => void;
  activePresetId?: string | null;
  hotkeyOverrides?: HotkeyOverrides;
  getCurrentWorkspaceLayout?: () => WorkspaceLayoutSnapshot;
  onApplyWorkspacePreset?: (
    preset: WorkspacePreset,
    options: { applyHotkeys: boolean; preferencesPatch: Record<string, unknown> },
  ) => void;
  hasPendingUpdate?: boolean;
  isDownloadingUpdate?: boolean;
  downloadingVersionLabel?: string | null;
  downloadingPercent?: number | null;
  updateVersionLabel?: string | null;
  updateReleaseUrl?: string | null;
  isCheckingUpdates?: boolean;
  onCheckForUpdates?: () => void;
  onApplyUpdate?: () => void;
}

/* ==================== Isolated 1Hz Freshness Leaves ==================== */

const NOOP_SUBSCRIBE = () => () => {};

const FreshnessTicker: React.FC<{
  lastPollSuccessMs: number;
  freshnessStore?: FreshnessStore;
  staleMs: number;
  frozenMs: number;
  variant?: 'compact' | 'detail';
  className?: string;
}> = React.memo(({ lastPollSuccessMs, freshnessStore, staleMs, frozenMs, variant = 'compact', className = '' }) => {
  const subscribedPollMs = useSyncExternalStore(
    freshnessStore ? freshnessStore.subscribe : NOOP_SUBSCRIBE,
    freshnessStore ? freshnessStore.getLastPollSuccessMs : () => lastPollSuccessMs,
    freshnessStore ? freshnessStore.getLastPollSuccessMs : () => lastPollSuccessMs,
  );
  const effectiveLastPollSuccessMs = freshnessStore ? subscribedPollMs : lastPollSuccessMs;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const hasPoll = effectiveLastPollSuccessMs > 0;

  useEffect(() => {
    if (!hasPoll) return;
    setNowMs(Date.now());
    let id: ReturnType<typeof setInterval> | null = null;
    const tick = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setNowMs(Date.now());
    };
    const start = () => {
      if (id !== null) return;
      id = setInterval(tick, 1_000);
    };
    const stop = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        setNowMs(Date.now());
        start();
      } else {
        stop();
      }
    };
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      start();
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      stop();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [hasPoll]);

  const freshness = computeFreshness(effectiveLastPollSuccessMs, nowMs, staleMs, frozenMs);

  if (variant === 'detail') {
    return (
      <span
        className={`inline-flex items-center px-1.5 py-0.5 rounded font-mono-num text-data whitespace-nowrap ${
          freshness.level === 'FROZEN'
            ? 'bg-[#D1594D]/16 border border-[#D1594D]/45 text-[#E06D61] font-semibold'
            : freshness.level === 'STALE'
              ? 'bg-[#D4A14B]/14 border border-[#D4A14B]/40 text-[#D4A14B] font-medium'
              : 'bg-white/[0.05] border border-white/[0.08] text-[#9BA1AE]'
        } ${className}`}
      >
        {freshness.label}
      </span>
    );
  }

  const compactText = effectiveLastPollSuccessMs <= 0 ? '—' : `${freshness.ageSec}s`;

  return (
    <span
      className={`font-mono-num text-data whitespace-nowrap ${
        freshness.level === 'FROZEN'
          ? 'text-[#E06D61] font-semibold'
          : freshness.level === 'STALE'
            ? 'text-[#D4A14B] font-medium'
            : 'text-[#7A8190]'
      } ${className}`}
    >
      {compactText}
    </span>
  );
});
FreshnessTicker.displayName = 'FreshnessTicker';

/* ==================== Isolated 1Hz Armed Countdown Leaf ==================== */

const ArmedCountdown: React.FC<{
  expiresAtMs: number;
  totalSec: number;
  isOneClick: boolean;
}> = React.memo(({ expiresAtMs, totalSec, isOneClick }) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (isOneClick || expiresAtMs <= 0) return;
    setNowMs(Date.now());
    let id: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (id !== null) return;
      id = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        setNowMs(Date.now());
      }, 1_000);
    };
    const stop = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        setNowMs(Date.now());
        start();
      } else {
        stop();
      }
    };
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      start();
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      stop();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [expiresAtMs, isOneClick]);

  const hasTimer = expiresAtMs > 0 && !isOneClick;
  const remainingSec =
    hasTimer ? Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000)) : 0;
  const ringR = 8.5;
  const ringC = 2 * Math.PI * ringR;
  const progress = hasTimer
    ? totalSec > 0
      ? Math.max(0, Math.min(1, remainingSec / totalSec))
      : 0
    : 1;
  const ringDashOffset = ringC * (1 - progress);

  const ringBg = isOneClick ? 'rgba(209,89,77,0.24)' : 'rgba(212,161,75,0.24)';
  const ringStroke = isOneClick ? '#D1594D' : '#D4A14B';

  return (
    <>
      <span className="relative w-5 h-5 flex items-center justify-center shrink-0">
        <svg className="w-5 h-5 -rotate-90" viewBox="0 0 22 22" aria-hidden="true">
          <circle cx={11} cy={11} r={ringR} fill="none" stroke={ringBg} strokeWidth={2} />
          <circle
            cx={11}
            cy={11}
            r={ringR}
            fill="none"
            stroke={ringStroke}
            strokeWidth={2}
            strokeLinecap="round"
            strokeDasharray={ringC}
            strokeDashoffset={ringDashOffset}
            style={{ transition: 'stroke-dashoffset 250ms linear' }}
          />
        </svg>
        <Zap
          className={`w-2.5 h-2.5 absolute ${isOneClick ? 'text-[#E06D61]' : 'text-[#D4A14B]'}`}
        />
      </span>
      <span className="font-display tracking-wide whitespace-nowrap">
        {isOneClick ? '1-CLICK' : 'HOLD'}
      </span>
      {hasTimer && (
        <span
          className={`font-mono-num text-data min-w-[33px] ${
            isOneClick ? 'text-[#EBC5C1]' : 'text-[#E9D7B2]'
          }`}
        >
          {formatCountdownSec(remainingSec)}
        </span>
      )}
    </>
  );
});
ArmedCountdown.displayName = 'ArmedCountdown';

/* ==================== TopBar Component ==================== */

export const TopBar: React.FC<TopBarProps> = React.memo(
  ({
    snapshot,
    freshnessStore,
    wsStatus,
    workspaceView,
    themeMode = 'dark',
    privacyMode = false,
    safetyMode,
    armedExpiresAtMs,
    armedTotalSec,
    workingOrderCount,
    armedTriggerCount,
    soundEnabled,
    isRefreshing,
    isCancellingAll,
    isSwitchingAccount = false,
    onChangeWorkspaceView,
    onToggleTheme,
    onTogglePrivacyMode,
    onToggleSound,
    onRefresh,
    onSelectAccount,
    onToggleTradingMode,
    onUpdatePolicy,
    onSetArmed,
    onCancelAll,
    onOpenAuthModal,
    onOpenAuditDrawer,
    onOpenHelpModal,
    onOpenCommandPalette,
    onOpenSpreadBuilder,
    onSelectSymbol,
    activePresetId = null,
    hotkeyOverrides,
    getCurrentWorkspaceLayout,
    onApplyWorkspacePreset,
    hasPendingUpdate = false,
    isDownloadingUpdate = false,
    downloadingVersionLabel = null,
    downloadingPercent = null,
    updateVersionLabel = null,
    updateReleaseUrl = null,
    isCheckingUpdates = false,
    onCheckForUpdates,
    onApplyUpdate,
  }) => {
    const formatAcct = (acctNum: string | null | undefined) =>
      privacyMode ? PRIVACY_MASK_ACCOUNT : maskAccountNumber(acctNum);

    const [openMenu, setOpenMenu] = useState<'mode' | 'tools' | 'settings' | 'armed' | 'presets' | null>(null);
    const [popoverRetryNonce, setPopoverRetryNonce] = useState<number>(0);
    const LazyRiskSettingsPopover = useMemo(() => {
      void popoverRetryNonce;
      return createLazyRiskSettingsPopover();
    }, [popoverRetryNonce]);
    const LazyWorkspacePresetsPopover = useMemo(() => {
      void popoverRetryNonce;
      return createLazyWorkspacePresetsPopover();
    }, [popoverRetryNonce]);
    const [copiedDiag, setCopiedDiag] = useState(false);
    const [desktopAlertsOn, setDesktopAlertsOn] = useState<boolean>(() => isDesktopAlertsEnabled());
    const [desktopAlertsBlocked, setDesktopAlertsBlocked] = useState<boolean>(() =>
      isDesktopAlertsDenied(),
    );
    const copiedDiagTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => {
      return () => {
        if (copiedDiagTimerRef.current !== null) {
          clearTimeout(copiedDiagTimerRef.current);
        }
      };
    }, []);
    const [confirmLiveStep, setConfirmLiveStep] = useState(false);
    const [confirmCancelReadOnly, setConfirmCancelReadOnly] = useState(false);
    const [localCancelling, setLocalCancelling] = useState(false);
    const [isRateLimited, setIsRateLimited] = useState<boolean>(() =>
      Boolean(snapshot?.rateLimitedUntilMs && snapshot.rateLimitedUntilMs > Date.now()),
    );
    const menuContainerRef = useRef<HTMLDivElement>(null);

    const rateLimitedUntilMs = snapshot?.rateLimitedUntilMs;
    useEffect(() => {
      if (!rateLimitedUntilMs) {
        setIsRateLimited(false);
        return;
      }
      const remainingMs = rateLimitedUntilMs - Date.now();
      if (remainingMs <= 0) {
        setIsRateLimited(false);
        return;
      }
      setIsRateLimited(true);
      const timer = setTimeout(() => setIsRateLimited(false), remainingMs);
      return () => clearTimeout(timer);
    }, [rateLimitedUntilMs]);

    const confirmLiveStepRef = useRef<boolean>(confirmLiveStep);
    confirmLiveStepRef.current = confirmLiveStep;

    useEffect(() => {
      if (openMenu === null) return;
      const onDocClick = (e: MouseEvent) => {
        const targetEl =
          e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement ?? null;
        if (targetEl?.closest('[data-toast-stack], [data-cockpit-select-menu]')) {
          return;
        }
        if (menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
          setOpenMenu(null);
          setConfirmLiveStep(false);
          setConfirmCancelReadOnly(false);
        }
      };
      const onEsc = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && !e.defaultPrevented) {
          if (
            shouldDeferTopBarEscape({
              openMenu,
              target: e.target,
              hasOpenCockpitSelectMenu:
                document.querySelector('[data-cockpit-select-menu="true"]') !== null,
              hasMountedPresetsPopover:
                document.querySelector('[data-testid="workspace-presets-popover"]') !== null,
            })
          ) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          setConfirmCancelReadOnly(false);
          if (confirmLiveStepRef.current) {
            setConfirmLiveStep(false);
          } else {
            setOpenMenu(null);
          }
        }
      };
      document.addEventListener('mousedown', onDocClick);
      window.addEventListener('keydown', onEsc, true);
      return () => {
        document.removeEventListener('mousedown', onDocClick);
        window.removeEventListener('keydown', onEsc, true);
      };
    }, [openMenu]);

    const policy = snapshot?.policy;
    const portfolio = snapshot?.portfolio ?? null;
    const accounts = snapshot?.accounts ?? [];
    const activeAccount = snapshot?.activeAccountNumber
      ? (accounts.find((a) => a.accountNumber === snapshot.activeAccountNumber) ?? null)
      : null;
    const agenticAccount = accounts.find((a) => a.agenticAllowed) ?? null;

    const isSim = snapshot?.isSimServer ?? false;
    const isLivePolicy = policy?.mode === 'LIVE';
    const isAccountTradable = Boolean(activeAccount?.agenticAllowed);
    const canRouteLive = isLivePolicy && isAccountTradable;
    const isArmed = canRouteLive && safetyMode !== 'SAFE';
    const isOneClick = isArmed && safetyMode === 'ARMED_ONE_CLICK';
    const transportState = snapshot?.transportState ?? 'DISCONNECTED';
    const extendMinutes = Math.max(1, Math.round((policy?.armedAutoDisarmSec ?? 600) / 60));

    const cancelling = isCancellingAll || localCancelling;

    useEffect(() => {
      if (isLivePolicy || workingOrderCount === 0) {
        setConfirmCancelReadOnly(false);
      }
    }, [isLivePolicy, workingOrderCount]);

    useEffect(() => {
      if (!confirmCancelReadOnly) return;
      const timer = setTimeout(() => setConfirmCancelReadOnly(false), 4_000);
      return () => clearTimeout(timer);
    }, [confirmCancelReadOnly]);

    const handleCancelAllClick = async () => {
      if (cancelling || !isAccountTradable) return;
      // In READ-ONLY mode, require an explicit 2-click inline confirmation (4s window) so 1 accidental click
      // while browsing cannot dispatch live cancellations; in LIVE (SAFE/ARMED), keep 1-click instant Kill Switch!
      if (!isLivePolicy && !confirmCancelReadOnly) {
        if (workingOrderCount === 0) return;
        setConfirmCancelReadOnly(true);
        return;
      }
      setConfirmCancelReadOnly(false);
      setLocalCancelling(true);
      try {
        await onCancelAll();
      } finally {
        setLocalCancelling(false);
      }
    };

    const handleSplitArmedMainClick = () => {
      if (!canRouteLive) {
        setOpenMenu((m) => (m === 'armed' ? null : 'armed'));
        return;
      }
      setOpenMenu(null);
      if (isArmed) {
        onSetArmed('SAFE');
      } else {
        const defaultArmedMode: ExecutionSafetyMode =
          policy?.armedDefaultTrigger === 'ONE_CLICK' ? 'ARMED_ONE_CLICK' : 'ARMED_HOLD';
        onSetArmed(defaultArmedMode);
      }
    };

    const armedTriggers = useMemo(
      () => (snapshot?.priceTriggers ?? []).filter((t) => t.status === 'ARMED'),
      [snapshot?.priceTriggers],
    );

    const armedTriggersTooltip = useMemo(() => {
      if (armedTriggers.length === 0) {
        return `${armedTriggerCount} armed TP/SL auto-exit trigger${armedTriggerCount === 1 ? '' : 's'}`;
      }
      const lines = armedTriggers.map(
        (t) =>
          `• ${t.contractLabel}: ${t.underlyingSymbol} ${t.condition === 'GTE' ? '≥' : '≤'} $${(
            t.targetUnderlyingSubCents / SUBCENTS_PER_DOLLAR
          ).toFixed(2)} (${t.exitPercent}% ${t.exitStyle})`,
      );
      return `Armed TP/SL Auto-Exits (${armedTriggers.length}):\n${lines.join('\n')}`;
    }, [armedTriggers, armedTriggerCount]);

    const mcpStatusMeta = (() => {
      if (transportState === 'READY' && wsStatus === 'open') {
        return {
          label: 'MCP LIVE',
          dotClass: 'bg-[#26A69A] ring-2 ring-[#26A69A]/25',
          labelClass: 'text-[#F4F5F7]',
          pillClass: 'border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] hover:border-white/[0.15]',
        };
      }
      if (transportState === 'AUTH_REQUIRED') {
        return {
          label: 'AUTH',
          dotClass: 'bg-[#D4A14B] ring-2 ring-[#D4A14B]/25',
          labelClass: 'text-[#E9D7B2]',
          pillClass: 'border-[#D4A14B]/40 bg-[#D4A14B]/12 hover:bg-[#D4A14B]/18',
        };
      }
      if (
        transportState === 'CONNECTING' ||
        wsStatus === 'connecting' ||
        wsStatus === 'reconnecting'
      ) {
        return {
          label: 'RECONNECT',
          dotClass: 'bg-[#F4F5F7] ring-2 ring-white/20',
          labelClass: 'text-[#F4F5F7]',
          pillClass: 'border-white/[0.12] bg-[#1B1D21] hover:bg-white/[0.07]',
        };
      }
      if (transportState === 'DEGRADED' || transportState === 'SCHEMA_MISMATCH') {
        return {
          label: transportState === 'SCHEMA_MISMATCH' ? 'SCHEMA' : 'DEGRADED',
          dotClass: 'bg-[#D4A14B] ring-2 ring-[#D4A14B]/25',
          labelClass: 'text-[#D4A14B]',
          pillClass: 'border-[#D4A14B]/40 bg-[#D4A14B]/12 hover:bg-[#D4A14B]/18',
        };
      }
      return {
        label: 'OFFLINE',
        dotClass: 'bg-[#D1594D] ring-2 ring-[#D1594D]/25',
        labelClass: 'text-[#E06D61]',
        pillClass: 'border-[#D1594D]/45 bg-[#D1594D]/14 hover:bg-[#D1594D]/20',
      };
    })();

    const dayPnlPositive = (portfolio?.dayPnlCents ?? 0) >= 0;
    const effectiveCapCents = snapshot?.effectiveCaps.maxOrderNotionalCents ?? 0;

    const brandTone = isSim
      ? 'sim'
      : isOneClick
        ? 'oneclick'
        : isArmed
          ? 'hold'
          : isLivePolicy
            ? 'live'
            : 'readonly';

    return (
      <header
        ref={menuContainerRef}
        className={`relative z-40 h-[46px] shrink-0 px-2.5 flex items-center justify-between gap-2 bg-[#141517] border-b border-b-white/[0.075] transition-colors ${
          isOneClick
            ? 'border-t-2 border-t-[#D1594D]'
            : isArmed
              ? 'border-t-2 border-t-[#D4A14B]'
              : ''
        }`}
      >
        {/* Group 1 (Left): Better Robinhood Mark + Compact Account/Mode Pill + Instant-Snap Workspace Switcher */}
        <div className="flex items-center gap-1.5 min-[1200px]:gap-2 shrink-0">
          <div
            title="Better Robinhood"
            className="flex items-center gap-2 min-[1024px]:pr-2 min-[1024px]:border-r min-[1024px]:border-white/[0.075] shrink-0"
          >
            <BetterRobinhoodMark size={24} tone={brandTone} />
            <div className="hidden min-[1780px]:block leading-none">
              <div className="font-display font-semibold text-xs tracking-[0.015em] text-[#F4F5F7] whitespace-nowrap inline-flex items-center gap-1">
                <span className="text-[#26A69A]">Better</span>
                <span>Robinhood</span>
              </div>
              <div
                title={snapshot?.marketSessionLabel ?? 'TELEMETRY'}
                className="text-2xs font-mono-num text-[#7A8190] tracking-wider uppercase whitespace-nowrap mt-0.5 max-w-[140px] min-[2240px]:max-w-[240px] truncate"
              >
                {snapshot?.marketSessionLabel ?? 'TELEMETRY'}
              </div>
            </div>
          </div>

          {/* Compact Account / Execution Mode Pill */}
          <div className="relative shrink-0">
            <button
              type="button"
              title="Switch between READ-ONLY and LIVE execution mode or change connected Robinhood account"
              onClick={() => {
                setConfirmLiveStep(false);
                setOpenMenu((m) => (m === 'mode' ? null : 'mode'));
              }}
              className={`h-7 px-1.5 min-[1120px]:px-2 rounded-md border flex items-center gap-1.5 text-data font-medium tracking-tight arc-pressable whitespace-nowrap ${
                openMenu === 'mode'
                  ? 'border-white/[0.2] bg-white/[0.1] text-[#F4F5F7]'
                  : canRouteLive
                    ? 'border-[#26A69A]/35 bg-[#26A69A]/[0.1] hover:bg-[#26A69A]/[0.16] hover:border-[#26A69A]/50 text-[#F4F5F7]'
                    : 'border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] hover:border-white/[0.15] text-[#F4F5F7]'
              }`}
            >
              <span
                aria-hidden="true"
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  canRouteLive
                    ? 'bg-[#26A69A] ring-2 ring-[#26A69A]/25'
                    : isSim
                      ? 'bg-[#D4A14B] ring-2 ring-[#D4A14B]/25'
                      : 'bg-[#9BA1AE]'
                }`}
              />
              <span
                className={`font-display font-semibold uppercase tracking-wide ${
                  canRouteLive
                    ? 'text-[#33B8AB]'
                    : isSim
                      ? 'text-[#D4A14B]'
                      : 'text-[#9BA1AE]'
                }`}
              >
                {isSim
                  ? canRouteLive
                    ? 'SIM · LIVE'
                    : 'SIM · RO'
                  : !isAccountTradable
                    ? 'RO'
                    : isLivePolicy
                      ? 'LIVE'
                      : 'READ-ONLY'}
              </span>
              <span className="hidden min-[1120px]:inline text-[#7A8190] font-normal">·</span>
              <span className="hidden min-[1120px]:inline font-mono-num tabular-nums text-data text-[#9BA1AE]">
                {isSwitchingAccount ? (
                  <span className="text-[#D4A14B] animate-pulse">Switching…</span>
                ) : (
                  <>
                    <span className="hidden min-[1880px]:inline">
                      {activeAccount?.agenticAllowed ? 'Agentic ' : 'Primary '}
                    </span>
                    {formatAcct(activeAccount?.accountNumber)}
                  </>
                )}
              </span>
              <ChevronDown
                className={`w-3 h-3 text-[#7A8190] shrink-0 transition-transform duration-150 ${
                  openMenu === 'mode' ? 'rotate-180' : ''
                }`}
                aria-hidden="true"
              />
            </button>

            {openMenu === 'mode' && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Execution mode and connected accounts"
                className="arc-popover absolute left-0 top-[38px] z-50 w-[304px] rounded-[8px] p-3.5 text-xs"
              >
                <div className="text-compact uppercase tracking-wider text-[#7A8190] font-semibold mb-2">
                  Execution Mode
                </div>
                {isLivePolicy ? (
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      void onToggleTradingMode('READ_ONLY');
                    }}
                    className="w-full py-2 px-3 rounded-lg bg-white/[0.07] border border-white/[0.12] text-[#F4F5F7] hover:bg-white/[0.12] font-medium flex items-center justify-between transition-colors"
                  >
                    <span className="flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5 text-[#9BA1AE]" /> Switch to READ-ONLY
                    </span>
                    <span className="text-compact text-[#9BA1AE]">Instant</span>
                  </button>
                ) : !confirmLiveStep ? (
                  <button
                    type="button"
                    onClick={() => setConfirmLiveStep(true)}
                    className="w-full py-2 px-3 rounded-[6px] bg-[#26A69A]/14 border border-[#26A69A]/40 text-[#4DC4B8] hover:bg-[#26A69A]/22 font-semibold flex items-center justify-between transition-colors"
                  >
                    <span className="flex items-center gap-1.5">
                      <Zap className="w-3.5 h-3.5" /> Enable LIVE Order Routing
                    </span>
                    <span className="text-compact text-[#4DC4B8]">Confirm →</span>
                  </button>
                ) : (
                  <div className="p-2.5 rounded-[6px] bg-[#D4A14B]/[0.09] border border-[#D4A14B]/35 space-y-2.5">
                    <div className="flex items-start gap-2 text-data text-[#E9D7B2] leading-snug">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#D4A14B]" />
                      <span>
                        {isAccountTradable ? (
                          <>
                            LIVE mode allows submitting real option orders on{' '}
                            <strong className="text-white">
                              {formatAcct(activeAccount?.accountNumber)}
                            </strong>{' '}
                            (SAFE 2-step stays active by default).
                          </>
                        ) : (
                          <>
                            Enables LIVE policy (active Primary account{' '}
                            <strong className="text-white">
                              {formatAcct(activeAccount?.accountNumber)}
                            </strong>{' '}
                            stays read-only; switch to Agentic to route orders).
                          </>
                        )}
                      </span>
                    </div>
                    <div className="flex gap-1.5 justify-end">
                      <button
                        type="button"
                        onClick={() => setConfirmLiveStep(false)}
                        className="px-2.5 py-1 rounded-md border border-white/[0.1] text-[#9BA1AE] hover:bg-white/[0.06] hover:text-[#F4F5F7]"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmLiveStep(false);
                          setOpenMenu(null);
                          void onToggleTradingMode('LIVE');
                        }}
                        className="px-3 py-1 rounded-[6px] bg-[#26A69A] text-[#141517] font-display font-bold hover:bg-[#33B8AB]"
                      >
                        Confirm LIVE
                      </button>
                    </div>
                  </div>
                )}

                {accounts.length > 0 && (
                  <div className="mt-3 pt-2.5 border-t border-white/[0.07]">
                    <div className="text-compact uppercase tracking-wider text-[#7A8190] font-semibold mb-1.5">
                      Connected Accounts
                    </div>
                    <div className="space-y-1">
                      {accounts.map((acc) => {
                        const active = acc.accountNumber === activeAccount?.accountNumber;
                        const prettyType = acc.type.replace(/_/g, ' ');
                        const prettyLevel = acc.optionLevel
                          .replace(/^option_level_/i, 'Level ')
                          .replace(/_/g, ' ');
                        return (
                          <button
                            key={acc.accountNumber}
                            type="button"
                            onClick={() => {
                              setOpenMenu(null);
                              if (!active) {
                                void onSelectAccount(acc.accountNumber);
                              }
                            }}
                            className={`w-full px-2.5 py-1.5 rounded-[6px] border text-left flex items-center justify-between transition-colors ${
                              active
                                ? 'bg-white/[0.09] border-white/[0.22] text-[#F4F5F7]'
                                : 'bg-[#181A1E] border-white/[0.075] text-[#9BA1AE] hover:border-white/[0.16] hover:text-[#F4F5F7]'
                            }`}
                          >
                            <div>
                              <div className="font-medium text-xs flex items-center gap-1.5">
                                <span>
                                  {acc.agenticAllowed ? 'Agentic Account' : 'Primary Account'}{' '}
                                  <span className="font-mono-num text-[#9BA1AE]">
                                    {formatAcct(acc.accountNumber)}
                                  </span>
                                </span>
                                {active && (
                                  <span className="text-2xs px-1 py-px rounded bg-[#26A69A]/16 text-[#4DC4B8] font-mono-num font-bold">
                                    ACTIVE
                                  </span>
                                )}
                              </div>
                              <div className="text-compact text-[#7A8190] capitalize">
                                {prettyType} · {prettyLevel}
                              </div>
                            </div>
                            {!acc.agenticAllowed && (
                              <span className="text-compact px-1.5 py-0.5 rounded bg-white/[0.06] text-[#9BA1AE] border border-white/[0.08] shrink-0">
                                Read-Only
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                    {activeAccount && !activeAccount.agenticAllowed && (
                      <div className="mt-2 text-compact text-[#7A8190] leading-snug">
                        Primary is Read-Only over Robinhood MCP. Switch to Agentic Account to route orders.
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Crisp Flat OpenMarket Workspace Switcher (Desk | ToS Grid) */}
          <div
            role="group"
            aria-label="Workspace mode"
            className="h-7 p-0.5 rounded-md bg-[#1B1D21] border border-white/[0.075] inline-flex items-center gap-0.5 shrink-0 whitespace-nowrap"
          >
            {(
              [
                {
                  id: 'desk' as const,
                  label: 'Desk',
                  Icon: LayoutDashboard,
                  tip: 'Active Desk: Full-Height Option Chain + Hero Chart & Holdings + Order Blade (Alt+1)',
                },
                {
                  id: 'tos' as const,
                  label: 'ToS Grid',
                  Icon: LayoutGrid,
                  tip: 'ToS Grid: 2, 4, or 6 paired Chart + Active Trader pods (Alt+2)',
                },
                {
                  id: 'chart' as const,
                  label: 'Charts',
                  Icon: CandlestickChart,
                  tip: 'Dedicated Charts: Full-screen multi-pane chart, GEX profile, drawings, L2 & tape (Alt+3)',
                },
              ]
            ).map(({ id, label, Icon, tip }) => {
              const active = workspaceView === id;
              return (
                <button
                  key={id}
                  type="button"
                  title={tip}
                  aria-pressed={active}
                  data-testid={`workspace-btn-${id}`}
                  onClick={() => onChangeWorkspaceView(id)}
                  className={`h-[22px] px-1.5 min-[1360px]:px-2 rounded text-data font-display inline-flex items-center gap-1 shrink-0 whitespace-nowrap arc-pressable ${
                    active
                      ? 'bg-[#F4F5F7] text-[#141517] font-semibold'
                      : 'text-[#9BA1AE] font-medium hover:text-[#F4F5F7] hover:bg-white/[0.05]'
                  }`}
                >
                  <Icon className="w-3 h-3 shrink-0" strokeWidth={1.65} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>

          {/* Compact Multi-Leg Spread Builder Trigger */}
          {onOpenSpreadBuilder && (
            <button
              type="button"
              data-testid="spread-builder-btn"
              onClick={() => {
                setOpenMenu(null);
                onOpenSpreadBuilder();
              }}
              aria-label="Open Multi-Leg Spread Builder"
              title="Multi-Leg Spread Builder (Verticals, Iron Condors, Straddles & Payoff)"
              className="h-7 px-1.5 min-[1560px]:px-2 rounded-md border border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] hover:border-[#26A69A]/40 text-[#9BA1AE] hover:text-[#F4F5F7] flex items-center gap-1 text-data font-display font-medium arc-pressable shrink-0 whitespace-nowrap"
            >
              <Layers
                className="w-3 h-3 text-[#26A69A] shrink-0"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <span className="hidden min-[1560px]:inline">Spread</span>
            </button>
          )}

          {/* Quiet Account Type Caption (visible on >=2120px so it never squeezes OPT BP/VIX at 1720-1920px) */}
          {activeAccount && (
            <div className="hidden min-[2120px]:inline-flex items-center gap-1 text-data text-[#7A8190] font-mono-num pl-1 shrink-0 whitespace-nowrap">
              <span className="capitalize">{activeAccount.type.replace(/_/g, ' ')}</span>
              {activeAccount.type !== 'cash' && activeAccount.dayTradeCount != null && (
                <>
                  <span>·</span>
                  <span
                    title="Pattern Day Trades used in rolling 5-day window (3 max under $25k)"
                    className={
                      activeAccount.dayTradeCount >= 3
                        ? 'text-[#D4A14B] font-semibold'
                        : 'text-[#9BA1AE]'
                    }
                  >
                    PDT {activeAccount.dayTradeCount}/3
                  </span>
                </>
              )}
            </div>
          )}
        </div>

        {/* Group 2 (Center): Hero Portfolio Telemetry (NET LIQ + Day P&L | OPT BP | VIX / SPX | CASH)
            Uses a CSS @container so optional telemetry (VIX, SPX, CASH) only renders when Group 2
            actually has room — preventing mid-number clipping regardless of left/right pill widths. */}
        <div className="@container flex-1 min-w-0 overflow-hidden">
          <div className="flex items-center justify-center gap-1.5 min-[920px]:gap-2 min-[1360px]:gap-3 min-[1440px]:gap-3.5 min-w-0">
          {/* Open Hero NET LIQ + Glowing Sparkline + Day P&L */}
          <div
            className="flex items-center gap-1.5 min-[920px]:gap-2 min-[1360px]:gap-2.5 shrink-0"
            title={
              privacyMode
                ? 'Privacy Mode active — balances hidden (Shift+P)'
                : portfolio
                  ? `Cash: ${formatCentsDisplay(portfolio.cashCents)} | Options Value: ${formatCentsDisplay(
                      portfolio.optionsValueCents,
                    )} | Equity: ${formatCentsDisplay(portfolio.equityValueCents)}`
                  : 'Waiting for portfolio telemetry'
            }
          >
            <div className="leading-none">
              <div className="text-2xs uppercase tracking-[0.08em] text-[#7A8190] font-semibold mb-0.5">
                NET LIQ
              </div>
              <div
                data-testid="topbar-net-liq"
                className="font-mono-num text-xs min-[920px]:text-sm min-[1120px]:text-base font-bold tracking-tight text-[#F4F5F7] whitespace-nowrap"
              >
                {isSwitchingAccount && !portfolio ? (
                  <span className="text-data text-[#9BA1AE] font-medium animate-pulse">
                    Switching…
                  </span>
                ) : portfolio ? (
                  privacyMode ? (
                    <span>{PRIVACY_MASK_AMOUNT}</span>
                  ) : (
                    <>
                      <span className="min-[920px]:hidden">
                        {Math.abs(portfolio.totalValueCents) >= 10_000_000
                          ? formatCompactDollars(portfolio.totalValueCents)
                          : `${portfolio.totalValueCents < 0 ? '-' : ''}$${formatIntegerWithCommas(
                              Math.round(Math.abs(portfolio.totalValueCents) / 100),
                            )}`}
                      </span>
                      <span className="hidden min-[920px]:inline">
                        {formatCompactDollars(portfolio.totalValueCents)}
                      </span>
                    </>
                  )
                ) : (
                  '—'
                )}
              </div>
            </div>

            <div className="hidden @min-[215px]:block leading-tight text-right whitespace-nowrap">
              <div
                className={`font-mono-num tabular-nums text-xs font-semibold ${
                  dayPnlPositive ? 'text-[#26A69A]' : 'text-[#D1594D]'
                }`}
              >
                {portfolio
                  ? privacyMode
                    ? PRIVACY_MASK_AMOUNT
                    : formatCompactDollars(portfolio.dayPnlCents, true)
                  : '—'}
              </div>
              <div
                className={`font-mono-num tabular-nums text-compact ${
                  dayPnlPositive ? 'text-[#26A69A]' : 'text-[#D1594D]'
                }`}
              >
                {portfolio ? formatPct(portfolio.dayPnlPct, true, 2) : '0.00%'}
              </div>
            </div>
          </div>

          {/* Open Hero OPT BP (container-queried so it never clips mid-number on narrow strips) */}
          <div className="hidden @min-[325px]:flex items-center gap-1.5 min-[920px]:gap-2 min-[1360px]:gap-3 min-[1440px]:gap-3.5 shrink-0 whitespace-nowrap">
          <div className="w-px h-6 bg-white/[0.08] shrink-0" aria-hidden="true" />

          <div
            className="leading-none shrink-0 whitespace-nowrap"
            title={
              privacyMode
                ? 'Privacy Mode active — buying power hidden (Shift+P)'
                : portfolio
                  ? `Options Buying Power: ${formatCentsDisplay(
                      portfolio.optionsBuyingPowerCents,
                    )} | Cash: ${formatCentsDisplay(portfolio.cashCents)}`
                  : undefined
            }
          >
            <div className="text-2xs uppercase tracking-[0.08em] text-[#7A8190] font-semibold mb-0.5">
              OPT BP
            </div>
            <div
              data-testid="topbar-opt-bp"
              className="font-mono-num tabular-nums text-xs min-[920px]:text-sm min-[1120px]:text-sm font-bold tracking-tight text-[#F4F5F7]"
            >
              {isSwitchingAccount && !portfolio ? (
                <span className="text-data text-[#9BA1AE] font-medium animate-pulse">
                  Switching…
                </span>
              ) : portfolio ? (
                privacyMode ? (
                  <span>{PRIVACY_MASK_AMOUNT}</span>
                ) : (
                  <>
                    <span className="min-[920px]:hidden">
                      {Math.abs(portfolio.optionsBuyingPowerCents) >= 10_000_000
                        ? formatCompactDollars(portfolio.optionsBuyingPowerCents)
                        : `${portfolio.optionsBuyingPowerCents < 0 ? '-' : ''}$${formatIntegerWithCommas(
                            Math.round(Math.abs(portfolio.optionsBuyingPowerCents) / 100),
                          )}`}
                    </span>
                    <span className="hidden min-[920px]:inline">
                      {formatCompactDollars(portfolio.optionsBuyingPowerCents)}
                    </span>
                  </>
                )
              ) : (
                '—'
              )}
            </div>
          </div>
          </div>

          {/* Live VIX / SPX Index Pulse from Robinhood MCP (container-queried so it never clips mid-number) */}
          {snapshot?.marketPulse && snapshot.marketPulse.length > 0 && (() => {
            const vix = snapshot.marketPulse.find((p) => p.symbol === 'VIX');
            const spx = snapshot.marketPulse.find((p) => p.symbol === 'SPX');
            if (!vix && !spx) return null;
            return (
              <div className="hidden @min-[445px]:flex items-center gap-3 shrink-0 whitespace-nowrap">
                <div className="w-px h-6 bg-white/[0.08] shrink-0" aria-hidden="true" />
                {vix && (
                  <button
                    type="button"
                    data-testid="topbar-pulse-vix"
                    onClick={() => onSelectSymbol?.('VIX')}
                    className="leading-none text-left rounded px-1.5 py-0.5 -mx-1.5 hover:bg-white/[0.06] transition-colors cursor-pointer"
                    title={`CBOE VIX Volatility Index: ${(vix.priceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} (${formatPct(vix.changePct, true, 2)}) — click to load VIX`}
                  >
                    <div className="flex items-center gap-1 text-2xs uppercase tracking-[0.08em] text-[#7A8190] font-semibold mb-0.5">
                      <TickerLogo symbol={vix.symbol} size={13} />
                      <span>VIX</span>
                    </div>
                    <div className="font-mono-num tabular-nums text-xs font-bold flex items-baseline gap-1">
                      <span className="text-[#F4F5F7]">
                        {(vix.priceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
                      </span>
                      <span
                        className={`text-compact font-semibold ${
                          vix.changePct > 0 ? 'text-[#D1594D]' : 'text-[#26A69A]'
                        }`}
                      >
                        {formatPct(vix.changePct, true, 1)}
                      </span>
                    </div>
                  </button>
                )}
                {spx && (
                  <button
                    type="button"
                    data-testid="topbar-pulse-spx"
                    onClick={() => onSelectSymbol?.('SPX')}
                    className="hidden @min-[565px]:block leading-none text-left rounded px-1.5 py-0.5 -mx-1.5 hover:bg-white/[0.06] transition-colors cursor-pointer"
                    title={`S&P 500 Index: ${(spx.priceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} (${formatPct(spx.changePct, true, 2)}) — click to load SPX`}
                  >
                    <div className="flex items-center gap-1 text-2xs uppercase tracking-[0.08em] text-[#7A8190] font-semibold mb-0.5">
                      <TickerLogo symbol={spx.symbol} size={13} />
                      <span>SPX</span>
                    </div>
                    <div className="font-mono-num tabular-nums text-xs font-bold flex items-baseline gap-1">
                      <span className="text-[#F4F5F7]">
                        {formatIntegerWithCommas(Math.round(spx.priceSubCents / SUBCENTS_PER_DOLLAR))}
                      </span>
                      <span
                        className={`text-compact font-semibold ${
                          spx.changePct >= 0 ? 'text-[#26A69A]' : 'text-[#D1594D]'
                        }`}
                      >
                        {formatPct(spx.changePct, true, 1)}
                      </span>
                    </div>
                  </button>
                )}
              </div>
            );
          })()}

          {/* Open CASH (container-queried so it only renders when there is room) */}
          <div className="hidden @min-[680px]:flex items-center gap-3.5 shrink-0 whitespace-nowrap">
            <div className="w-px h-6 bg-white/[0.08] shrink-0" aria-hidden="true" />
            <div className="leading-none">
              <div className="text-2xs uppercase tracking-[0.08em] text-[#7A8190] font-semibold mb-0.5">
                CASH
              </div>
              <div className="font-mono-num tabular-nums text-sm font-semibold text-[#9BA1AE]">
                {portfolio
                  ? privacyMode
                    ? PRIVACY_MASK_AMOUNT
                    : formatCompactDollars(portfolio.cashCents)
                  : '—'}
              </div>
            </div>
          </div>
          </div>
        </div>

        {/* Group 3 (Right): Flat Matte Action Strip (Presets + Privacy + Theme + Search ⌘K + MCP/Tools + SAFE/ARMED + CANCEL ALL) */}
        <div className="flex items-center gap-1 min-[1180px]:gap-1.5 shrink-0">
          {/* Workspace Layout Presets Popover Trigger */}
          {getCurrentWorkspaceLayout && onApplyWorkspacePreset && (
            <div className="relative shrink-0">
              <button
                type="button"
                data-testid="workspace-presets-btn"
                onClick={() => setOpenMenu((m) => (m === 'presets' ? null : 'presets'))}
                aria-expanded={openMenu === 'presets'}
                aria-label="Workspace layout presets"
                title="Workspace Layout Presets (Save, switch & export layouts)"
                className={`h-7 px-1.5 min-[1960px]:px-2 rounded-md border flex items-center justify-center gap-1 text-data font-display font-medium arc-pressable shrink-0 whitespace-nowrap ${
                  openMenu === 'presets'
                    ? 'border-[#26A69A]/45 bg-[#26A69A]/14 text-[#4DC4B8]'
                    : 'border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] hover:border-white/[0.15] text-[#9BA1AE] hover:text-[#F4F5F7]'
                }`}
              >
                <Bookmark className="w-3 h-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span className="hidden min-[1960px]:inline">Presets</span>
              </button>
              {openMenu === 'presets' && (
                <PopoverErrorBoundary
                  key={`presets-${popoverRetryNonce}`}
                  label="Workspace Presets"
                  onRetry={() => setPopoverRetryNonce((n) => n + 1)}
                  onClose={() => setOpenMenu(null)}
                >
                  <Suspense fallback={null}>
                    <LazyWorkspacePresetsPopover
                      currentLayout={getCurrentWorkspaceLayout()}
                      activePresetId={activePresetId}
                      currentHotkeyOverrides={hotkeyOverrides}
                      onApplyPreset={onApplyWorkspacePreset}
                      onClose={() => setOpenMenu(null)}
                    />
                  </Suspense>
                </PopoverErrorBoundary>
              )}
            </div>
          )}

          {/* Streamer / Screenshot Privacy Mode Toggle (Shift+P) */}
          {onTogglePrivacyMode && (
            <button
              type="button"
              data-testid="privacy-toggle-btn"
              onClick={onTogglePrivacyMode}
              aria-pressed={privacyMode}
              aria-label={privacyMode ? 'Disable Privacy Mode' : 'Enable Privacy Mode'}
              title={
                privacyMode
                  ? 'Privacy Mode ON — click or press Shift+P to reveal balances, P&L & sizes'
                  : 'Privacy Mode — hide balances, P&L, account IDs & position sizes (Shift+P)'
              }
              className={`h-7 w-7 rounded-md border flex items-center justify-center arc-pressable shrink-0 ${
                privacyMode
                  ? 'border-[#26A69A]/45 bg-[#26A69A]/14 text-[#4DC4B8] hover:bg-[#26A69A]/22'
                  : 'border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] hover:border-white/[0.15] text-[#9BA1AE] hover:text-[#F4F5F7]'
              }`}
            >
              {privacyMode ? (
                <EyeOff className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Eye className="w-3.5 h-3.5 shrink-0" strokeWidth={1.65} aria-hidden="true" />
              )}
            </button>
          )}

          {/* Dark / Light Color Theme Toggle (T) — fixed width prevents horizontal shift */}
          {onToggleTheme && (
            <button
              type="button"
              data-testid="theme-toggle-btn"
              onClick={onToggleTheme}
              aria-label={themeMode === 'dark' ? 'Switch to Light theme' : 'Switch to Dark theme'}
              title="Switch between Dark and Light color theme (T)"
              className="h-7 w-7 min-[1660px]:w-[64px] min-[1660px]:px-1.5 rounded-md border border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] hover:border-white/[0.15] text-[#9BA1AE] hover:text-[#F4F5F7] flex items-center justify-center gap-1 text-data font-display font-medium arc-pressable shrink-0 whitespace-nowrap"
            >
              {themeMode === 'dark' ? (
                <Sun className="w-3 h-3 shrink-0" strokeWidth={1.65} aria-hidden="true" />
              ) : (
                <Moon className="w-3 h-3 shrink-0" strokeWidth={1.65} aria-hidden="true" />
              )}
              <span className="hidden min-[1660px]:inline">{themeMode === 'dark' ? 'Light' : 'Dark'}</span>
            </button>
          )}

          {/* Direct Keyboard Shortcuts Guide Trigger (?) */}
          <button
            type="button"
            data-testid="shortcuts-help-btn"
            onClick={() => {
              setOpenMenu(null);
              onOpenHelpModal();
            }}
            aria-label="Open keyboard shortcuts guide"
            title="Keyboard Shortcuts Guide (Press ?)"
            className="hidden min-[1240px]:flex h-7 w-7 rounded-md border border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] hover:border-white/[0.15] text-[#9BA1AE] hover:text-[#F4F5F7] items-center justify-center font-mono-num text-data font-bold arc-pressable shrink-0"
          >
            ?
          </button>

          {/* Clearly Labeled Command Palette Trigger (Search ⌘K) */}
          <button
            type="button"
            onClick={() => {
              setOpenMenu(null);
              onOpenCommandPalette();
            }}
            aria-label="Open command palette"
            title="Search tickers or run commands (⌘K or /)"
            className="h-7 px-1.5 lg:px-2 rounded-md border border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] hover:border-white/[0.15] text-[#9BA1AE] hover:text-[#F4F5F7] flex items-center justify-center gap-1.5 text-data font-display font-medium arc-pressable shrink-0 whitespace-nowrap"
          >
            <Search className="w-3 h-3 shrink-0" strokeWidth={1.65} aria-hidden="true" />
            <span className="hidden min-[1500px]:inline">Search</span>
            <kbd className="hidden lg:inline-flex items-center justify-center font-mono-num text-2xs font-semibold leading-none px-1.5 py-[3px] rounded-[4px] bg-[#141517] border border-white/[0.11] text-[#8F95A0] shadow-[inset_0_-1px_0_rgba(255,255,255,0.06)]">
              ⌘K
            </kbd>
          </button>

          <div className="hidden min-[1360px]:block w-px h-4 bg-white/[0.08] shrink-0" aria-hidden="true" />

          {/* Unified Live Status & Utilities Pill + Popover */}
          <div className="relative shrink-0">
            <button
              type="button"
              data-testid="status-tools-btn"
              aria-label="System status and tools"
              aria-expanded={openMenu === 'tools' || openMenu === 'settings'}
              title={
                armedTriggerCount > 0
                  ? armedTriggersTooltip
                  : (snapshot?.transportMessage ?? 'System status, telemetry refresh & workspace tools')
              }
              onClick={() =>
                setOpenMenu((m) => (m === 'tools' || m === 'settings' ? null : 'tools'))
              }
              className={`h-7 px-2 rounded-md border flex items-center gap-1.5 text-data font-medium tracking-wide arc-pressable whitespace-nowrap shrink-0 ${
                openMenu === 'tools' || openMenu === 'settings'
                  ? 'border-white/[0.2] bg-white/[0.09]'
                  : mcpStatusMeta.pillClass
              }`}
            >
              <span
                aria-hidden="true"
                className={`inline-flex rounded-full h-2 w-2 shrink-0 ${mcpStatusMeta.dotClass}`}
              />
              <span className={`font-mono-num font-semibold ${mcpStatusMeta.labelClass}`}>
                {mcpStatusMeta.label}
              </span>
              <FreshnessTicker
                lastPollSuccessMs={snapshot?.lastQuotePollSuccessMs ?? snapshot?.lastPollSuccessMs ?? 0}
                freshnessStore={freshnessStore}
                staleMs={policy?.staleQuoteWarningMs ?? DEFAULT_RISK_POLICY.staleQuoteWarningMs}
                frozenMs={policy?.frozenQuoteBlockMs ?? DEFAULT_RISK_POLICY.frozenQuoteBlockMs}
                variant="compact"
                className="hidden min-[1024px]:inline-block min-w-[3ch] text-right"
              />
              {isRateLimited && (
                <span
                  title="Robinhood MCP rate-limit cooldown active — background polling paused, cancels remain active"
                  className="inline-flex items-center px-1 py-0.5 rounded bg-[#D4A14B]/20 border border-[#D4A14B]/45 text-[#D4A14B] text-compact font-mono-num font-bold leading-none shrink-0"
                >
                  <span className="hidden xl:inline">Cooldown</span>
                  <span className="xl:hidden">RL</span>
                </span>
              )}
              {armedTriggerCount > 0 && (
                <span
                  title={armedTriggersTooltip}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#D4A14B]/14 border border-[#D4A14B]/35 text-[#D4A14B] text-compact font-mono-num font-bold leading-none shrink-0"
                >
                  <span>TRIG</span>
                  <span>{armedTriggerCount}</span>
                </span>
              )}
              {(snapshot?.pendingApprovalsCount ?? 0) > 0 && (
                <span
                  title="Pending Robinhood manual trade approvals — confirm in your Robinhood app"
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#D4A14B]/20 border border-[#D4A14B]/45 text-[#D4A14B] text-compact font-mono-num font-bold leading-none shrink-0"
                >
                  <span className="hidden xl:inline">Approve</span>
                  <span className="xl:hidden">APP</span>
                  <span>{snapshot?.pendingApprovalsCount}</span>
                </span>
              )}
              <span className="hidden min-[1620px]:inline text-[#7A8190]">·</span>
              <span className="hidden min-[1620px]:inline font-display text-data text-[#9BA1AE]">
                Tools
              </span>
              {hasPendingUpdate && (
                <span
                  data-testid="topbar-update-dot"
                  aria-label="Update available"
                  title={updateVersionLabel ? `Update ${updateVersionLabel} available` : 'Update available'}
                  className="w-1.5 h-1.5 rounded-full bg-[#26A69A] ring-2 ring-[#26A69A]/30 shrink-0"
                />
              )}
              <ChevronDown
                className={`w-3 h-3 text-[#7A8190] shrink-0 transition-transform duration-150 ${
                  openMenu === 'tools' || openMenu === 'settings' ? 'rotate-180' : ''
                }`}
                aria-hidden="true"
              />
            </button>

            {openMenu === 'tools' && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="System status and tools"
                className="arc-popover cockpit-scroll absolute right-0 top-[38px] z-50 w-[356px] max-w-[calc(100vw-1.5rem)] max-h-[calc(100vh-56px)] overflow-y-auto rounded-[8px] p-3 text-xs space-y-2.5"
              >
                {/* Transport & Telemetry Header */}
                <div className="rounded-[6px] bg-[#181A1E] border border-white/[0.075] p-2.5 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        aria-hidden="true"
                        className={`w-2 h-2 rounded-full shrink-0 ${mcpStatusMeta.dotClass}`}
                      />
                      <div className="min-w-0">
                        <div className="font-mono-num text-data font-semibold text-[#F4F5F7] whitespace-nowrap">
                          {mcpStatusMeta.label}
                        </div>
                        <div className="text-compact text-[#7A8190] uppercase tracking-wider whitespace-nowrap">
                          {snapshot?.marketSessionLabel ?? 'TELEMETRY'}
                        </div>
                      </div>
                    </div>
                    <FreshnessTicker
                      lastPollSuccessMs={snapshot?.lastQuotePollSuccessMs ?? snapshot?.lastPollSuccessMs ?? 0}
                      freshnessStore={freshnessStore}
                      staleMs={policy?.staleQuoteWarningMs ?? DEFAULT_RISK_POLICY.staleQuoteWarningMs}
                      frozenMs={policy?.frozenQuoteBlockMs ?? DEFAULT_RISK_POLICY.frozenQuoteBlockMs}
                      variant="detail"
                      className="shrink-0"
                    />
                  </div>

                  {snapshot?.transportMessage && (
                    <div className="text-data font-mono-num text-[#9BA1AE] leading-snug break-words">
                      {privacyMode
                        ? redactSensitiveMessage(snapshot.transportMessage)
                        : snapshot.transportMessage}
                    </div>
                  )}

                  {isRateLimited && (
                    <div className="text-data font-mono-num text-[#E9D7B2] bg-[#D4A14B]/12 border border-[#D4A14B]/35 rounded-[6px] px-2 py-1 leading-snug">
                      Rate-limit backoff active — background polling paused; urgent cancels stay active.
                    </div>
                  )}

                  <div className="flex items-center gap-1.5 pt-0.5">
                    <button
                      type="button"
                      onClick={onRefresh}
                      aria-label="Refresh telemetry"
                      className="flex-1 h-7 px-2.5 rounded-[6px] bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.08] text-[#F4F5F7] font-medium flex items-center justify-between transition-colors"
                    >
                      <span className="inline-flex items-center gap-1.5 text-data">
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${
                            isRefreshing ? 'motion-safe:animate-spin text-[#26A69A]' : 'text-[#9BA1AE]'
                          }`}
                        />
                        Refresh Now
                      </span>
                      <kbd className="kbd-cap">R</kbd>
                    </button>

                    {transportState === 'READY' && (
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenu(null);
                          onOpenAuthModal();
                        }}
                        title="Inspect Robinhood MCP OAuth connection"
                        className="h-7 px-2 rounded-md border border-white/[0.08] text-data text-[#9BA1AE] hover:text-[#F4F5F7] hover:bg-white/[0.06] transition-colors shrink-0"
                      >
                        OAuth
                      </button>
                    )}
                  </div>
                </div>

                {/* Connect Robinhood Row (shown prominently whenever not READY) */}
                {transportState !== 'READY' && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      onOpenAuthModal();
                    }}
                    className="w-full px-2.5 py-2 rounded-[6px] bg-[#26A69A]/14 border border-[#26A69A]/40 text-[#4DC4B8] hover:bg-[#26A69A]/22 font-display font-semibold flex items-center justify-between transition-colors"
                  >
                    <span className="inline-flex items-center gap-2">
                      <ExternalLink className="w-3.5 h-3.5" />
                      Connect Robinhood
                    </span>
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                )}

                {/* Armed Underlying Triggers Summary (when active) */}
                {armedTriggerCount > 0 && (
                  <div className="rounded-[6px] bg-[#D4A14B]/[0.08] border border-[#D4A14B]/30 px-2.5 py-2 space-y-1">
                    <div className="flex items-center justify-between text-data font-semibold text-[#E9D7B2]">
                      <span className="inline-flex items-center gap-1">
                        <Zap className="w-3 h-3 text-[#D4A14B]" />
                        <span>Armed TP/SL Auto-Exits</span>
                      </span>
                      <span className="font-mono-num text-[#D4A14B]">{armedTriggerCount}</span>
                    </div>
                    {armedTriggers.slice(0, 3).map((t) => (
                      <div
                        key={t.id}
                        className="font-mono-num text-compact text-[#9BA1AE] flex items-center justify-between gap-2 truncate"
                      >
                        <span className="truncate text-[#F4F5F7]">{t.contractLabel}</span>
                        <span className="shrink-0 text-[#D4A14B]">
                          {t.underlyingSymbol} {t.condition === 'GTE' ? '≥' : '≤'} $
                          {(t.targetUnderlyingSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Workspace Utilities List */}
                <div className="space-y-1 pt-0.5 border-t border-white/[0.075]">
                  {onTogglePrivacyMode && (
                    <button
                      type="button"
                      onClick={onTogglePrivacyMode}
                      aria-label="Toggle privacy mode"
                      className="w-full px-2.5 py-2 rounded-[6px] hover:bg-white/[0.06] text-[#F4F5F7] flex items-center justify-between transition-colors"
                    >
                      <span className="inline-flex items-center gap-2">
                        {privacyMode ? (
                          <EyeOff className="w-3.5 h-3.5 text-[#26A69A]" />
                        ) : (
                          <Eye className="w-3.5 h-3.5 text-[#7A8190]" />
                        )}
                        <span>Privacy Mode</span>
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <kbd className="kbd-cap">⇧P</kbd>
                        <span
                          className={`font-mono-num text-compact px-1.5 py-0.5 rounded border ${
                            privacyMode
                              ? 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#4DC4B8]'
                              : 'bg-white/[0.05] border-white/[0.08] text-[#9BA1AE]'
                          }`}
                        >
                          {privacyMode ? 'On' : 'Off'}
                        </span>
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={onToggleSound}
                    aria-label="Toggle audio cues"
                    className="w-full px-2.5 py-2 rounded-[6px] hover:bg-white/[0.06] text-[#F4F5F7] flex items-center justify-between transition-colors"
                  >
                    <span className="inline-flex items-center gap-2">
                      {soundEnabled ? (
                        <Volume2 className="w-3.5 h-3.5 text-[#26A69A]" />
                      ) : (
                        <VolumeX className="w-3.5 h-3.5 text-[#7A8190]" />
                      )}
                      <span>Sound Cues</span>
                    </span>
                    <span
                      className={`font-mono-num text-compact px-1.5 py-0.5 rounded border ${
                        soundEnabled
                          ? 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#4DC4B8]'
                          : 'bg-white/[0.05] border-white/[0.08] text-[#9BA1AE]'
                      }`}
                    >
                      {soundEnabled ? 'On' : 'Off'}
                    </span>
                  </button>

                  {isDesktopAlertsSupported() && (
                    <button
                      type="button"
                      onClick={() => {
                        void toggleDesktopAlerts().then((res) => {
                          setDesktopAlertsOn(res.enabled);
                          setDesktopAlertsBlocked(res.permission === 'denied');
                        });
                      }}
                      title="Show native OS notifications for fills, rejections, and triggers while window is unfocused"
                      aria-label="Toggle desktop notifications"
                      className="w-full px-2.5 py-2 rounded-[6px] hover:bg-white/[0.06] text-[#F4F5F7] flex items-center justify-between transition-colors"
                    >
                      <span className="inline-flex items-center gap-2">
                        {desktopAlertsOn ? (
                          <Bell className="w-3.5 h-3.5 text-[#26A69A]" />
                        ) : (
                          <BellOff className="w-3.5 h-3.5 text-[#7A8190]" />
                        )}
                        <span>Desktop Alerts</span>
                      </span>
                      <span
                        className={`font-mono-num text-compact px-1.5 py-0.5 rounded border ${
                          desktopAlertsBlocked
                            ? 'bg-[#D1594D]/14 border-[#D1594D]/35 text-[#EDA199]'
                            : desktopAlertsOn
                              ? 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#4DC4B8]'
                              : 'bg-white/[0.05] border-white/[0.08] text-[#9BA1AE]'
                        }`}
                      >
                        {desktopAlertsBlocked ? 'Blocked' : desktopAlertsOn ? 'On' : 'Off'}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={!policy}
                    onClick={() => setOpenMenu('settings')}
                    aria-label="Risk settings"
                    className="w-full px-2.5 py-2 rounded-[6px] hover:bg-white/[0.06] text-[#F4F5F7] flex items-center justify-between transition-colors disabled:opacity-50"
                  >
                    <span className="inline-flex items-center gap-2">
                      <SlidersHorizontal className="w-3.5 h-3.5 text-[#9BA1AE]" />
                      <span>Risk Policy &amp; Caps</span>
                    </span>
                    <span className="inline-flex items-center gap-1 text-data font-mono-num tabular-nums text-[#9BA1AE]">
                      {effectiveCapCents > 0 &&
                        `≤ ${privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(effectiveCapCents)}`}
                      <ChevronRight className="w-3.5 h-3.5 text-[#7A8190]" />
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      onOpenAuditDrawer();
                    }}
                    aria-label="Audit log"
                    className="w-full px-2.5 py-2 rounded-[6px] hover:bg-white/[0.06] text-[#F4F5F7] flex items-center justify-between transition-colors"
                  >
                    <span className="inline-flex items-center gap-2">
                      <ScrollText className="w-3.5 h-3.5 text-[#9BA1AE]" />
                      <span>Execution Audit Ledger</span>
                    </span>
                    <ChevronRight className="w-3.5 h-3.5 text-[#7A8190]" />
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      onOpenAuthModal();
                    }}
                    aria-label="Setup guide and connection"
                    className="w-full px-2.5 py-2 rounded-[6px] hover:bg-white/[0.06] text-[#F4F5F7] flex items-center justify-between transition-colors"
                  >
                    <span className="inline-flex items-center gap-2">
                      <BookOpen className="w-3.5 h-3.5 text-[#26A69A]" />
                      <span>Setup Guide &amp; Connection</span>
                    </span>
                    <ChevronRight className="w-3.5 h-3.5 text-[#7A8190]" />
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      onOpenHelpModal();
                    }}
                    aria-label="Keyboard shortcuts"
                    className="w-full px-2.5 py-2 rounded-[6px] hover:bg-white/[0.06] text-[#F4F5F7] flex items-center justify-between transition-colors"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Keyboard className="w-3.5 h-3.5 text-[#9BA1AE]" />
                      <span>Keyboard Shortcuts</span>
                    </span>
                    <kbd className="kbd-cap">?</kbd>
                  </button>

                  {(onCheckForUpdates || hasPendingUpdate || isDownloadingUpdate) && (
                    <div className="pt-0.5">
                      {isDownloadingUpdate ? (
                        <div
                          data-testid="tools-downloading-update-row"
                          className="w-full px-2.5 py-2 rounded-[6px] bg-[#26A69A]/10 border border-[#26A69A]/25 text-[#4DC4B8] font-medium flex items-center justify-between"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Download className="w-3.5 h-3.5 animate-pulse" />
                            <span>
                              Downloading {downloadingVersionLabel ?? 'Update'}
                              {downloadingPercent != null ? ` (${downloadingPercent}%)` : '…'}
                            </span>
                          </span>
                        </div>
                      ) : hasPendingUpdate && onApplyUpdate ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            data-testid="tools-apply-update-btn"
                            onClick={() => {
                              setOpenMenu(null);
                              onApplyUpdate();
                            }}
                            className="flex-1 px-2.5 py-2 rounded-[6px] bg-[#26A69A]/14 border border-[#26A69A]/35 text-[#4DC4B8] hover:bg-[#26A69A]/22 font-semibold flex items-center justify-between transition-colors"
                          >
                            <span className="inline-flex items-center gap-2">
                              <Download className="w-3.5 h-3.5" />
                              <span>
                                Update {updateVersionLabel ?? ''} Ready
                              </span>
                            </span>
                            <ChevronRight className="w-3.5 h-3.5" />
                          </button>
                          {updateReleaseUrl && (
                            <a
                              href={updateReleaseUrl}
                              target="_blank"
                              rel="noreferrer"
                              title="View release notes on GitHub"
                              className="h-8 px-2 rounded-[6px] border border-white/[0.1] text-compact text-[#9BA1AE] hover:text-[#F4F5F7] hover:bg-white/[0.06] inline-flex items-center"
                            >
                              Notes
                            </a>
                          )}
                        </div>
                      ) : (
                        <button
                          type="button"
                          data-testid="tools-check-updates-btn"
                          disabled={isCheckingUpdates}
                          onClick={() => {
                            onCheckForUpdates?.();
                          }}
                          className="w-full px-2.5 py-2 rounded-[6px] hover:bg-white/[0.06] text-[#F4F5F7] flex items-center justify-between transition-colors disabled:opacity-55"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Download className="w-3.5 h-3.5 text-[#9BA1AE]" />
                            <span>
                              {isCheckingUpdates ? 'Checking for Updates…' : 'Check for Updates'}
                            </span>
                          </span>
                          <ChevronRight className="w-3.5 h-3.5 text-[#7A8190]" />
                        </button>
                      )}
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      const diag = {
                        app: 'Better Robinhood',
                        capturedAtIso: new Date().toISOString(),
                        workspaceView,
                        themeMode,
                        privacyMode: Boolean(privacyMode),
                        isSimServer: isSim,
                        transportState,
                        wsStatus,
                        marketSession: snapshot?.marketSessionLabel ?? null,
                        policyMode: policy?.mode ?? null,
                        safetyMode,
                        accountCount: accounts.length,
                        hasAgenticAccount: Boolean(agenticAccount),
                        activeAccountTradable: activeAccount
                          ? Boolean(activeAccount.agenticAllowed)
                          : null,
                        workingOrderCount,
                        armedTriggerCount,
                        viewport:
                          typeof window !== 'undefined'
                            ? `${window.innerWidth}x${window.innerHeight}`
                            : null,
                      };
                      void navigator.clipboard
                        ?.writeText(JSON.stringify(diag, null, 2))
                        .then(() => {
                          setCopiedDiag(true);
                          if (copiedDiagTimerRef.current !== null) {
                            clearTimeout(copiedDiagTimerRef.current);
                          }
                          copiedDiagTimerRef.current = setTimeout(() => {
                            copiedDiagTimerRef.current = null;
                            setCopiedDiag(false);
                          }, 2_000);
                        })
                        .catch(() => {});
                    }}
                    aria-label="Copy redacted diagnostics"
                    className="w-full px-2.5 py-2 rounded-[6px] hover:bg-white/[0.06] text-[#F4F5F7] flex items-center justify-between transition-colors"
                  >
                    <span className="inline-flex items-center gap-2">
                      <ClipboardCopy className="w-3.5 h-3.5 text-[#9BA1AE]" />
                      <span>Copy Redacted Diagnostics</span>
                    </span>
                    <span className="font-mono-num text-compact text-[#26A69A]">
                      {copiedDiag ? 'Copied!' : 'JSON'}
                    </span>
                  </button>

                  {/* Companion Trading Tools */}
                  <div className="pt-2 mt-1.5 border-t border-white/[0.075] space-y-1">
                    <div className="px-2.5 pb-0.5 text-2xs uppercase tracking-wider font-semibold text-[#7A8190]">
                      Companion Tools
                    </div>
                    {COMPANION_TOOLS.map((tool) => (
                      <a
                        key={tool.id}
                        href={tool.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid={`companion-tool-${tool.id}`}
                        onClick={() => setOpenMenu(null)}
                        className="w-full px-2.5 py-2 rounded-[6px] hover:bg-white/[0.06] text-[#F4F5F7] flex items-center justify-between gap-2 transition-colors"
                      >
                        <span className="min-w-0">
                          <span className="flex items-center gap-1.5">
                            <span className="font-semibold text-[#F4F5F7]">{tool.name}</span>
                            <span className="font-mono-num text-2xs text-[#26A69A]">
                              {tool.domain}
                            </span>
                          </span>
                          <span className="block text-compact text-[#7A8190] truncate">
                            {tool.tagline}
                          </span>
                        </span>
                        <ExternalLink className="w-3.5 h-3.5 text-[#7A8190] shrink-0" />
                      </a>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {openMenu === 'settings' && policy && (
              <PopoverErrorBoundary
                key={`settings-${popoverRetryNonce}`}
                label="Risk Settings"
                onRetry={() => setPopoverRetryNonce((n) => n + 1)}
                onClose={() => setOpenMenu(null)}
              >
                <Suspense fallback={null}>
                  <LazyRiskSettingsPopover
                    policy={policy}
                    portfolio={portfolio}
                    onSave={onUpdatePolicy}
                    onClose={() => setOpenMenu(null)}
                  />
                </Suspense>
              </PopoverErrorBoundary>
            )}
          </div>

          {/* Flat Matte SAFE / ARMED Split Pill */}
          <div className="relative shrink-0">
            <div
              className={`h-7 rounded-md border inline-flex items-stretch overflow-hidden transition-colors ${
                !canRouteLive
                  ? 'bg-[#1B1D21] border-white/[0.08] text-[#9BA1AE]'
                  : isOneClick
                    ? 'bg-[#D1594D]/16 border-[#D1594D]/55 text-[#F4D5D1]'
                    : isArmed
                      ? 'bg-[#D4A14B]/16 border-[#D4A14B]/50 text-[#E9D7B2]'
                      : 'bg-[#1B1D21] border-white/[0.1] text-[#F4F5F7] hover:border-white/[0.18]'
              }`}
            >
              <button
                type="button"
                onClick={handleSplitArmedMainClick}
                title={
                  !isAccountTradable
                    ? 'Primary account is READ-ONLY — switch to Agentic account to arm execution'
                    : !isLivePolicy
                      ? 'READ-ONLY active — click to enable LIVE order routing'
                      : isArmed
                        ? `Armed (${isOneClick ? '1-Click' : 'Hold 160ms'}) · Cap ≤${
                            privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(effectiveCapCents)
                          } — click to return to SAFE`
                        : 'SAFE 2-step active — click to arm immediately'
                }
                className="px-2 flex items-center gap-1.5 text-data font-semibold whitespace-nowrap hover:bg-white/[0.05] transition-colors"
              >
                {isArmed ? (
                  <ArmedCountdown
                    expiresAtMs={armedExpiresAtMs}
                    totalSec={armedTotalSec}
                    isOneClick={isOneClick}
                  />
                ) : (
                  <>
                    <ShieldCheck
                      aria-hidden="true"
                      strokeWidth={1.65}
                      className={`w-3.5 h-3.5 shrink-0 ${
                        canRouteLive ? 'text-[#26A69A]' : 'text-[#9BA1AE]'
                      }`}
                    />
                    <span className="font-display tracking-wide">SAFE</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'armed' ? null : 'armed'))}
                aria-label="Configure execution safety mode"
                aria-expanded={openMenu === 'armed'}
                title="Choose SAFE, Hold 160ms, 1-Click, or extend ARMED timer"
                className={`px-1.5 flex items-center justify-center gap-0.5 text-compact font-display font-medium border-l transition-colors hover:bg-white/[0.07] ${
                  isOneClick
                    ? 'border-[#D1594D]/35'
                    : isArmed
                      ? 'border-[#D4A14B]/35'
                      : 'border-white/[0.08]'
                }`}
              >
                <span className="hidden lg:inline opacity-85">Mode</span>
                <ChevronDown
                  className={`w-3 h-3 shrink-0 opacity-80 transition-transform duration-150 ${
                    openMenu === 'armed' ? 'rotate-180' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>
            </div>

            {openMenu === 'armed' && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Execution safety mode"
                className="arc-popover absolute right-0 top-[38px] z-50 w-[308px] rounded-[8px] p-3.5 text-xs space-y-2.5"
              >
                {!isAccountTradable ? (
                  <div className="space-y-2.5">
                    <div className="flex items-center gap-2 font-display font-semibold text-sm text-[#E9D7B2]">
                      <Lock className="w-4 h-4 text-[#D4A14B] shrink-0" />
                      <span>Primary Account is Read-Only</span>
                    </div>
                    <p className="text-data text-[#9BA1AE] leading-relaxed">
                      Account{' '}
                      <strong className="text-white">
                        {formatAcct(activeAccount?.accountNumber)}
                      </strong>{' '}
                      is read-only over Robinhood MCP. Switch to an Agentic account to route or arm
                      live orders.
                    </p>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setOpenMenu(null)}
                        className="px-2.5 py-1.5 rounded-[6px] border border-white/[0.08] text-[#9BA1AE] hover:bg-white/[0.06] hover:text-[#F4F5F7]"
                      >
                        Close
                      </button>
                      {agenticAccount && (
                        <button
                          type="button"
                          onClick={async () => {
                            setOpenMenu(null);
                            try {
                              await onSelectAccount(agenticAccount.accountNumber);
                            } catch {
                              // Caller handles toast notification
                            }
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[6px] bg-[#26A69A] text-[#141517] font-display font-bold hover:bg-[#33B8AB]"
                        >
                          Switch to Agentic {formatAcct(agenticAccount.accountNumber)}
                        </button>
                      )}
                    </div>
                  </div>
                ) : !isLivePolicy ? (
                  <div className="space-y-2.5">
                    <div className="flex items-center gap-2 font-display font-semibold text-sm text-[#E9D7B2]">
                      <AlertTriangle className="w-4 h-4 text-[#D4A14B] shrink-0" />
                      <span>Enable LIVE to Arm Execution</span>
                    </div>
                    <p className="text-data text-[#9BA1AE] leading-relaxed">
                      Better Robinhood is currently in <strong className="text-[#F4F5F7]">READ-ONLY</strong>{' '}
                      mode. Enable LIVE order routing on{' '}
                      <strong className="text-white">
                        {formatAcct(activeAccount?.accountNumber)}
                      </strong>{' '}
                      to unlock Hold 160ms and 1-Click execution.
                    </p>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setOpenMenu(null)}
                        className="px-2.5 py-1.5 rounded-[6px] border border-white/[0.08] text-[#9BA1AE] hover:bg-white/[0.06] hover:text-[#F4F5F7]"
                      >
                        Stay Read-Only
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await onToggleTradingMode('LIVE');
                            setOpenMenu(null);
                          } catch {
                            // Keep popover open; caller displays error toast
                          }
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[6px] bg-[#26A69A] text-[#141517] font-display font-bold hover:bg-[#33B8AB]"
                      >
                        <Zap className="w-3.5 h-3.5" />
                        Enable LIVE
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between">
                      <span className="font-display font-semibold text-sm text-[#F4F5F7]">
                        Execution Trigger Mode
                      </span>
                      <span className="font-mono-num text-data px-1.5 py-0.5 rounded bg-[#181A1E] text-[#9BA1AE] border border-white/[0.08]">
                        Cap ≤ {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(effectiveCapCents)}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        onSetArmed('SAFE');
                        setOpenMenu(null);
                      }}
                      className={`w-full p-2.5 rounded-[6px] border text-left transition-colors ${
                        !isArmed
                          ? 'bg-white/[0.09] border-white/[0.2] text-[#F4F5F7]'
                          : 'bg-[#181A1E] border-white/[0.075] text-[#9BA1AE] hover:border-white/[0.15]'
                      }`}
                    >
                      <div className="font-semibold flex items-center gap-1.5 text-[#F4F5F7]">
                        <ShieldCheck className="w-3.5 h-3.5 text-[#26A69A]" /> SAFE (Default 2-Step)
                      </div>
                      <div className="text-data text-[#9BA1AE] mt-0.5">
                        Click once to arm inline confirmation (180ms anti-bounce, 10s timeout).
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        onSetArmed('ARMED_HOLD');
                        setOpenMenu(null);
                      }}
                      className={`w-full p-2.5 rounded-[6px] border text-left transition-colors ${
                        safetyMode === 'ARMED_HOLD'
                          ? 'bg-[#D4A14B]/16 border-[#D4A14B]/50 text-[#E9D7B2]'
                          : 'bg-[#181A1E] border-white/[0.075] text-[#9BA1AE] hover:border-[#D4A14B]/35'
                      }`}
                    >
                      <div className="font-semibold flex items-center justify-between text-[#F4F5F7]">
                        <span className="flex items-center gap-1.5">
                          <Zap className="w-3.5 h-3.5 text-[#D4A14B]" /> ARMED · Hold 160ms
                        </span>
                        <span className="text-compact px-1.5 py-0.5 rounded bg-[#D4A14B]/18 text-[#D4A14B]">
                          Recommended
                        </span>
                      </div>
                      <div className="text-data text-[#9BA1AE] mt-0.5">
                        Press &amp; hold 160ms to fire; releasing early cancels cleanly with zero
                        network call.
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        onSetArmed('ARMED_ONE_CLICK');
                        setOpenMenu(null);
                      }}
                      className={`w-full p-2.5 rounded-[6px] border text-left transition-colors ${
                        safetyMode === 'ARMED_ONE_CLICK'
                          ? 'bg-[#D1594D]/16 border-[#D1594D]/55 text-[#F4D5D1]'
                          : 'bg-[#181A1E] border-white/[0.075] text-[#9BA1AE] hover:border-[#D1594D]/40'
                      }`}
                    >
                      <div className="font-semibold flex items-center justify-between text-[#F4F5F7]">
                        <span className="flex items-center gap-1.5">
                          <Zap className="w-3.5 h-3.5 text-[#E06D61]" /> ARMED · 1-Click Direct
                        </span>
                        <span className="text-compact text-[#E06D61]">Opt-In</span>
                      </div>
                      <div className="text-data text-[#9BA1AE] mt-0.5">
                        Instant single-click dispatch (Snap BID/ASK 220ms &amp; Close All 300ms
                        still require Hold).
                      </div>
                    </button>

                    {isArmed && (
                      <div className="pt-2 border-t border-white/[0.075] flex items-center justify-between gap-2">
                        <span className="text-data text-[#9BA1AE]">Reset auto-disarm clock</span>
                        <button
                          type="button"
                          onClick={() => {
                            onSetArmed(safetyMode, true);
                            setOpenMenu(null);
                          }}
                          className="px-2.5 py-1 rounded-[6px] bg-[#D4A14B]/16 border border-[#D4A14B]/45 text-[#D4A14B] hover:bg-[#D4A14B]/24 font-mono-num text-data font-semibold"
                        >
                          +{extendMinutes}m Extend
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {/* Crisp CANCEL ALL (N) — 1-click Kill Switch in LIVE; 2-click inline confirm in READ-ONLY */}
          <button
            type="button"
            disabled={cancelling}
            onClick={() => void handleCancelAllClick()}
            aria-label={
              confirmCancelReadOnly && !isLivePolicy
                ? 'Confirm cancel all working orders'
                : 'Cancel all working orders'
            }
            title={
              !isLivePolicy
                ? confirmCancelReadOnly
                  ? 'Click again to confirm cancelling all working orders'
                  : 'READ-ONLY mode: click twice to confirm cancelling all working orders'
                : 'Cancel ALL working orders immediately (Shift+X) — always 1-click, works even in SAFE or FROZEN quotes'
            }
            className={`arc-pressable h-7 px-1.5 lg:px-2 min-[1180px]:px-2.5 rounded-md border flex items-center gap-1.5 text-data font-semibold tracking-tight whitespace-nowrap shrink-0 disabled:opacity-70 ${
              confirmCancelReadOnly && !isLivePolicy
                ? 'bg-[#D4A14B]/20 border-[#D4A14B]/65 text-[#E9D7B2] hover:bg-[#D4A14B]/28'
                : workingOrderCount > 0 || cancelling
                  ? 'bg-[#D1594D]/16 border-[#D1594D]/45 text-[#E06D61] hover:bg-[#D1594D]/24 hover:text-white'
                  : 'bg-[#D1594D]/12 border-[#D1594D]/28 text-[#E06D61] hover:bg-[#D1594D]/22 hover:text-white'
            }`}
          >
            <XCircle
              aria-hidden="true"
              strokeWidth={1.65}
              className={`hidden min-[1024px]:block w-3.5 h-3.5 shrink-0 ${
                confirmCancelReadOnly && !isLivePolicy ? 'text-[#D4A14B]' : 'text-[#E06D61]'
              } ${cancelling ? 'motion-safe:animate-pulse' : ''}`}
            />
            <span className="font-display">
              {cancelling ? (
                'CANCELLING…'
              ) : confirmCancelReadOnly && !isLivePolicy ? (
                'CONFIRM CANCEL'
              ) : (
                <>
                  <span className="hidden lg:inline">CANCEL ALL</span>
                  <span className="lg:hidden">CXL ALL</span>
                </>
              )}
            </span>
            {!cancelling && (
              <span className="min-w-[18px] text-center font-mono-num tabular-nums text-compact font-bold px-1 py-[1px] rounded-[4px] bg-black/45 text-[#F4F5F7]">
                {workingOrderCount}
              </span>
            )}
          </button>
        </div>
      </header>
    );
  },
  (prev, next) => {
    for (const k of Object.keys(prev) as Array<keyof TopBarProps>) {
      if (k === 'snapshot') continue;
      if (!Object.is(prev[k], next[k])) return false;
    }
    for (const k of Object.keys(next) as Array<keyof TopBarProps>) {
      if (k === 'snapshot' || k in prev) continue;
      if (!Object.is(prev[k], next[k])) return false;
    }
    if (prev.snapshot === next.snapshot) return true;
    if (!prev.snapshot || !next.snapshot) return false;
    const ps = prev.snapshot;
    const ns = next.snapshot;
    const hasFreshnessStore = Boolean(next.freshnessStore);
    return (
      ps.accounts === ns.accounts &&
      ps.activeAccountNumber === ns.activeAccountNumber &&
      ps.effectiveCaps === ns.effectiveCaps &&
      ps.isSimServer === ns.isSimServer &&
      (hasFreshnessStore ||
        (Math.floor((ps.lastPollSuccessMs ?? 0) / 1_000) ===
          Math.floor((ns.lastPollSuccessMs ?? 0) / 1_000) &&
          Math.floor((ps.lastQuotePollSuccessMs ?? 0) / 1_000) ===
            Math.floor((ns.lastQuotePollSuccessMs ?? 0) / 1_000))) &&
      ps.marketPulse === ns.marketPulse &&
      ps.marketSessionLabel === ns.marketSessionLabel &&
      ps.pendingApprovalsCount === ns.pendingApprovalsCount &&
      ps.policy === ns.policy &&
      ps.portfolio === ns.portfolio &&
      ps.priceTriggers === ns.priceTriggers &&
      ps.rateLimitedUntilMs === ns.rateLimitedUntilMs &&
      ps.transportMessage === ns.transportMessage &&
      ps.transportState === ns.transportState
    );
  },
);
TopBar.displayName = 'TopBar';
