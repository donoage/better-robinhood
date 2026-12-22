import { useCallback, useEffect, useRef, useState } from 'react';
import type { CockpitSnapshot, OrderExecutionType } from '@better-robinhood/shared';
import { cockpitApi } from '../api/client';
import {
  SMART_FALLBACK_MKT_STORAGE_KEY,
  SMART_FAST_PACE_STORAGE_KEY,
} from '../components/QuickTicket';
import type { StrikeRadius } from '../components/StrikeLadder';
import type { WorkspaceView } from '../components/TopBar';
import { PRIVACY_MODE_STORAGE_KEY } from '../state/privacyMode';
import { soundEngine } from '../utils/soundEngine';
import type { ExecutionSafetyMode } from './useHoldAction';

export const DESK_CHART_SPLIT_STORAGE_KEY = 'rh_cockpit_desk_chart_pct_v2';
export const DESK_CHAIN_WIDTH_STORAGE_KEY = 'rh_cockpit_desk_chain_width_px_v1';
export const DESK_TICKET_WIDTH_STORAGE_KEY = 'rh_cockpit_desk_ticket_width_px_v1';
export const LEFT_PANE_VIEW_STORAGE_KEY = 'rh_cockpit_left_pane_view_v1';
export const DEFAULT_DESK_CHART_PCT = 60;

const PREFERENCE_FLUSH_DEBOUNCE_MS = 150;

const CHILD_PREFERENCE_KEYS: ReadonlySet<string> = new Set([
  'watchlistSort',
  'watchlistExpanded',
  'holdingsSort',
  'holdingsSortDir',
  'exitPeg',
  'deskLayout',
  'deskSlots',
  'deskShowContractChart',
  'deskContractSplitPct',
  'wallLayout',
  'wallSlots',
  'chartInterval',
  'chartBounds',
  'chartSyncEnabled',
  'tosLeftRailOpen',
  'tosLeftRailWidthPx',
  'tosPodCount',
  'tosColPcts',
  'tosRowPcts',
  'tosShowStudies',
  'tosShowMovingAverages',
  'tosBounds',
]);

export function readBoolStorage(key: string): boolean {
  try {
    return window.localStorage.getItem(key)?.trim().toLowerCase() === 'true';
  } catch {
    return false;
  }
}

export function writeBoolStorage(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
}

function parseSafetyModePref(raw: unknown): ExecutionSafetyMode | null {
  if (raw === 'SAFE' || raw === 'ARMED_HOLD' || raw === 'ARMED_ONE_CLICK') {
    return raw;
  }
  return null;
}

function parseWorkspaceViewPref(raw: unknown): WorkspaceView | null {
  if (raw === 'desk' || raw === 'tos') {
    return raw;
  }
  // Gracefully map legacy 'charts' / 'chain' saved preferences to 'desk'
  if (raw === 'charts' || raw === 'chain') {
    return 'desk';
  }
  return null;
}

function parseOrderTypePref(raw: unknown): OrderExecutionType | null {
  if (raw === 'smart_chase' || raw === 'limit' || raw === 'market') {
    return raw;
  }
  return null;
}

function parseStrikeRadiusPref(raw: unknown): StrikeRadius | null {
  if (raw === 6 || raw === 12 || raw === 20 || raw === 50) {
    return raw;
  }
  if (raw === 60) {
    return 50;
  }
  return null;
}

function parseActiveSymbolPref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (!upper || !/^[A-Z0-9.\-^]{1,12}$/.test(upper)) return null;
  return upper;
}

export type PreferencesAuthState = 'loading' | 'authenticated' | 'unauthorized';

export interface HydrateLoadChainParams {
  symbol: string;
  expiration?: string;
  strikeRadius?: StrikeRadius;
  autoRetarget?: boolean;
  preferType?: 'call' | 'put';
  persistSymbol?: boolean;
}

export interface UsePreferencesSyncOptions {
  authState: PreferencesAuthState;
  activeChainSymbol: string | null | undefined;
  snapshotRef: React.RefObject<CockpitSnapshot | null>;
  safetyModeRef: React.RefObject<ExecutionSafetyMode>;
  armedExpiresAtMsRef: React.RefObject<number>;
  strikeRadiusRef: React.RefObject<StrikeRadius>;
  userSelectedSymbolRef: React.RefObject<boolean>;
  loadChainRef: React.RefObject<((params: HydrateLoadChainParams) => Promise<void>) | null>;
  normalizeSymbol: (symbol: string | null | undefined) => string;
  setSafetyMode: React.Dispatch<React.SetStateAction<ExecutionSafetyMode>>;
  setArmedExpiresAtMs: React.Dispatch<React.SetStateAction<number>>;
  setArmedTotalSec: React.Dispatch<React.SetStateAction<number>>;
  setDirectFireEnabled: React.Dispatch<React.SetStateAction<boolean>>;
  setWorkspaceView: React.Dispatch<React.SetStateAction<WorkspaceView>>;
  setLeftPaneView: React.Dispatch<React.SetStateAction<'chain' | 'ladder'>>;
  setDeskChartPct: React.Dispatch<React.SetStateAction<number>>;
  setDeskChainWidthPx: React.Dispatch<React.SetStateAction<number | null>>;
  setDeskTicketWidthPx: React.Dispatch<React.SetStateAction<number | null>>;
  setOrderType: React.Dispatch<React.SetStateAction<OrderExecutionType>>;
  setSmartFastPace: React.Dispatch<React.SetStateAction<boolean>>;
  setSmartFallbackToMarket: React.Dispatch<React.SetStateAction<boolean>>;
  setStrikeRadius: React.Dispatch<React.SetStateAction<StrikeRadius>>;
  setSoundEnabled: React.Dispatch<React.SetStateAction<boolean>>;
  setPrivacyMode: React.Dispatch<React.SetStateAction<boolean>>;
}

export interface UsePreferencesSyncResult {
  serverPreferences: Record<string, unknown> | null;
  persistPreferences: (patch: Record<string, unknown>) => void;
  flushSafetyDisarm: () => void;
  clearPendingHydratedSymbol: () => void;
}

/**
 * Manages server-backed cockpit preferences (PG/SQLite via `/api/v1/preferences`):
 * - One-shot session hydration with dirty-key protection so in-flight user edits are never clobbered
 * - Debounced PATCH batching (150ms), immediate keepalive SAFE-disarm flush, and best-effort unmount flush
 * - localStorage fallback mirroring for instant cold-boot layout/chase defaults
 */
export function usePreferencesSync(options: UsePreferencesSyncOptions): UsePreferencesSyncResult {
  const { authState, activeChainSymbol } = options;

  const [serverPreferences, setServerPreferences] = useState<Record<string, unknown> | null>(null);

  const optionsRef = useRef<UsePreferencesSyncOptions>(options);
  optionsRef.current = options;

  const authStateRef = useRef<PreferencesAuthState>(authState);
  authStateRef.current = authState;

  const preferencesHydratedRef = useRef<boolean>(false);
  const preferencesFetchedSessionRef = useRef<boolean>(false);
  const dirtyPrefKeysRef = useRef<Set<string>>(new Set());
  const pendingPrefPatchRef = useRef<Record<string, unknown>>({});
  const prefFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingHydratedSymbolRef = useRef<{ symbol: string; strikeRadius?: StrikeRadius } | null>(
    null,
  );
  const pendingHydratedRadiusRef = useRef<StrikeRadius | null>(null);

  const flushPendingPreferences = useCallback(() => {
    if (prefFlushTimerRef.current !== null) {
      clearTimeout(prefFlushTimerRef.current);
      prefFlushTimerRef.current = null;
    }
    if (authStateRef.current !== 'authenticated' || !preferencesHydratedRef.current) {
      return;
    }
    if (Object.keys(pendingPrefPatchRef.current).length === 0) {
      return;
    }
    const merged = pendingPrefPatchRef.current;
    pendingPrefPatchRef.current = {};
    void cockpitApi.patchPreferences(merged).catch(() => {
      // Re-merge any keys not overwritten by newer edits so transient errors don't silently lose edits
      if (authStateRef.current !== 'authenticated' || !preferencesHydratedRef.current) {
        return;
      }
      for (const [key, value] of Object.entries(merged)) {
        if (!Object.hasOwn(pendingPrefPatchRef.current, key)) {
          pendingPrefPatchRef.current[key] = value;
        }
      }
    });
  }, []);

  const schedulePreferenceFlush = useCallback(() => {
    if (authStateRef.current !== 'authenticated' || !preferencesHydratedRef.current) {
      return;
    }
    if (Object.keys(pendingPrefPatchRef.current).length === 0) {
      return;
    }
    if (prefFlushTimerRef.current !== null) {
      clearTimeout(prefFlushTimerRef.current);
    }
    prefFlushTimerRef.current = setTimeout(() => {
      prefFlushTimerRef.current = null;
      flushPendingPreferences();
    }, PREFERENCE_FLUSH_DEBOUNCE_MS);
  }, [flushPendingPreferences]);

  const flushSafetyDisarm = useCallback(() => {
    const patch: Record<string, unknown> = {
      safetyMode: 'SAFE',
      armedExpiresAtMs: null,
      directFireEnabled: false,
    };
    dirtyPrefKeysRef.current.add('safetyMode');
    dirtyPrefKeysRef.current.add('armedExpiresAtMs');
    dirtyPrefKeysRef.current.add('directFireEnabled');
    delete pendingPrefPatchRef.current.safetyMode;
    delete pendingPrefPatchRef.current.armedExpiresAtMs;
    delete pendingPrefPatchRef.current.directFireEnabled;
    if (
      prefFlushTimerRef.current !== null &&
      Object.keys(pendingPrefPatchRef.current).length === 0
    ) {
      clearTimeout(prefFlushTimerRef.current);
      prefFlushTimerRef.current = null;
    }
    if (authStateRef.current === 'authenticated') {
      void cockpitApi.patchPreferences(patch, { keepalive: true }).catch(() => {
        // Retry SAFE disarm unless the user explicitly re-armed since this call failed
        if (optionsRef.current.safetyModeRef.current === 'SAFE') {
          Object.assign(pendingPrefPatchRef.current, patch);
          schedulePreferenceFlush();
        }
      });
    } else {
      Object.assign(pendingPrefPatchRef.current, patch);
    }
  }, [schedulePreferenceFlush]);

  const persistPreferences = useCallback(
    (patch: Record<string, unknown>) => {
      const entries = Object.entries(patch);
      if (entries.length === 0) return;
      let hasKeys = false;
      let hasChildKeys = false;
      const childUpdates: Record<string, unknown> = {};
      for (const [key, value] of entries) {
        if (value === undefined) continue;
        hasKeys = true;
        dirtyPrefKeysRef.current.add(key);
        pendingPrefPatchRef.current[key] = value;
        if (CHILD_PREFERENCE_KEYS.has(key)) {
          hasChildKeys = true;
          childUpdates[key] = value;
        }
      }
      if (!hasKeys) return;
      if (hasChildKeys) {
        setServerPreferences((prev) => (prev ? { ...prev, ...childUpdates } : prev));
      }
      schedulePreferenceFlush();
    },
    [schedulePreferenceFlush],
  );

  const clearPendingHydratedSymbol = useCallback(() => {
    pendingHydratedSymbolRef.current = null;
  }, []);

  // Unload & unmount cleanup: flush any pending debounced preference patch via keepalive PATCH
  useEffect(() => {
    const flushKeepalive = () => {
      if (prefFlushTimerRef.current !== null) {
        clearTimeout(prefFlushTimerRef.current);
        prefFlushTimerRef.current = null;
      }
      if (
        authStateRef.current === 'authenticated' &&
        preferencesHydratedRef.current &&
        Object.keys(pendingPrefPatchRef.current).length > 0
      ) {
        const merged = pendingPrefPatchRef.current;
        pendingPrefPatchRef.current = {};
        cockpitApi.patchPreferencesKeepalive(merged);
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', flushKeepalive);
      window.addEventListener('beforeunload', flushKeepalive);
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', flushKeepalive);
        window.removeEventListener('beforeunload', flushKeepalive);
      }
      flushKeepalive();
    };
  }, []);

  // Reset preference hydration state on logout / unauthorized state
  useEffect(() => {
    if (authState === 'unauthorized') {
      preferencesHydratedRef.current = false;
      preferencesFetchedSessionRef.current = false;
      dirtyPrefKeysRef.current.clear();
      pendingPrefPatchRef.current = {};
      pendingHydratedSymbolRef.current = null;
      pendingHydratedRadiusRef.current = null;
      if (prefFlushTimerRef.current !== null) {
        clearTimeout(prefFlushTimerRef.current);
        prefFlushTimerRef.current = null;
      }
      setServerPreferences(null);
    }
  }, [authState]);

  // Hydrate all server-backed preferences once per authenticated session (PG/SQLite)
  useEffect(() => {
    if (authState !== 'authenticated' || preferencesFetchedSessionRef.current) return;
    preferencesFetchedSessionRef.current = true;
    let cancelled = false;

    void cockpitApi
      .getPreferences()
      .then((res) => {
        if (cancelled) return;
        const opts = optionsRef.current;
        const prefs = res.preferences ?? {};
        const dirty = dirtyPrefKeysRef.current;

        // Build child preferences snapshot with any already-mutated user keys overlaid on top
        const mergedForChildren: Record<string, unknown> = { ...prefs };
        for (const [k, v] of Object.entries(pendingPrefPatchRef.current)) {
          mergedForChildren[k] = v;
        }
        setServerPreferences(mergedForChildren);

        let effectiveSafetyMode: ExecutionSafetyMode = opts.safetyModeRef.current;
        const savedSafety = parseSafetyModePref(prefs.safetyMode);
        if (!dirty.has('safetyMode') && savedSafety) {
          const curPolicyMode = opts.snapshotRef.current?.policy.mode;
          const savedArmedExpiresAtMs =
            typeof prefs.armedExpiresAtMs === 'number' && Number.isFinite(prefs.armedExpiresAtMs)
              ? prefs.armedExpiresAtMs
              : 0;
          const now = Date.now();
          if (savedSafety === 'SAFE') {
            effectiveSafetyMode = 'SAFE';
            opts.setSafetyMode('SAFE');
            opts.armedExpiresAtMsRef.current = 0;
            opts.setArmedExpiresAtMs(0);
            opts.setDirectFireEnabled(false);
          } else if (curPolicyMode && curPolicyMode !== 'LIVE') {
            effectiveSafetyMode = 'SAFE';
            opts.setSafetyMode('SAFE');
            opts.armedExpiresAtMsRef.current = 0;
            opts.setArmedExpiresAtMs(0);
            opts.setDirectFireEnabled(false);
            flushSafetyDisarm();
          } else if (savedSafety === 'ARMED_ONE_CLICK') {
            // 1-Click stays armed indefinitely until explicitly disarmed or switched to READ-ONLY
            effectiveSafetyMode = 'ARMED_ONE_CLICK';
            opts.setSafetyMode('ARMED_ONE_CLICK');
            opts.armedExpiresAtMsRef.current = 0;
            opts.setArmedExpiresAtMs(0);
          } else if (savedArmedExpiresAtMs > now) {
            effectiveSafetyMode = savedSafety;
            const durationSec = opts.snapshotRef.current?.policy.armedAutoDisarmSec ?? 600;
            const remainingSec = Math.max(1, Math.ceil((savedArmedExpiresAtMs - now) / 1_000));
            opts.setSafetyMode(savedSafety);
            opts.setArmedTotalSec(Math.max(durationSec, remainingSec));
            opts.armedExpiresAtMsRef.current = savedArmedExpiresAtMs;
            opts.setArmedExpiresAtMs(savedArmedExpiresAtMs);
          } else {
            effectiveSafetyMode = 'SAFE';
            opts.setSafetyMode('SAFE');
            opts.armedExpiresAtMsRef.current = 0;
            opts.setArmedExpiresAtMs(0);
            opts.setDirectFireEnabled(false);
            flushSafetyDisarm();
          }
        }

        if (!dirty.has('directFireEnabled') && typeof prefs.directFireEnabled === 'boolean') {
          opts.setDirectFireEnabled(effectiveSafetyMode !== 'SAFE' ? prefs.directFireEnabled : false);
        }

        const savedWorkspace = parseWorkspaceViewPref(prefs.workspaceView);
        if (!dirty.has('workspaceView') && savedWorkspace) {
          opts.setWorkspaceView(savedWorkspace);
        }

        if (!dirty.has('leftPaneView')) {
          const savedLeftPane =
            prefs.leftPaneView === 'ladder' || prefs.leftPaneView === 'chain'
              ? prefs.leftPaneView
              : prefs.orderBladeView === 'ladder'
                ? 'ladder'
                : null;
          if (savedLeftPane) {
            opts.setLeftPaneView(savedLeftPane);
            try {
              window.localStorage.setItem(LEFT_PANE_VIEW_STORAGE_KEY, savedLeftPane);
            } catch {
              // ignore
            }
          }
        }

        if (
          !dirty.has('deskChartPct') &&
          typeof prefs.deskChartPct === 'number' &&
          Number.isFinite(prefs.deskChartPct)
        ) {
          const clampedPct = Math.max(24, Math.min(76, Math.round(prefs.deskChartPct)));
          opts.setDeskChartPct(clampedPct);
          try {
            window.localStorage.setItem(DESK_CHART_SPLIT_STORAGE_KEY, String(clampedPct));
          } catch {
            // ignore storage errors
          }
        }

        if (!dirty.has('deskChainWidthPx')) {
          if (prefs.deskChainWidthPx === null) {
            opts.setDeskChainWidthPx(null);
            try {
              window.localStorage.removeItem(DESK_CHAIN_WIDTH_STORAGE_KEY);
            } catch {
              // ignore storage errors
            }
          } else if (
            typeof prefs.deskChainWidthPx === 'number' &&
            Number.isFinite(prefs.deskChainWidthPx)
          ) {
            const clampedWidth = Math.max(452, Math.min(760, Math.round(prefs.deskChainWidthPx)));
            opts.setDeskChainWidthPx(clampedWidth);
            try {
              window.localStorage.setItem(DESK_CHAIN_WIDTH_STORAGE_KEY, String(clampedWidth));
            } catch {
              // ignore storage errors
            }
          }
        }

        if (!dirty.has('deskTicketWidthPx')) {
          if (prefs.deskTicketWidthPx === null) {
            opts.setDeskTicketWidthPx(null);
            try {
              window.localStorage.removeItem(DESK_TICKET_WIDTH_STORAGE_KEY);
            } catch {
              // ignore storage errors
            }
          } else if (
            typeof prefs.deskTicketWidthPx === 'number' &&
            Number.isFinite(prefs.deskTicketWidthPx)
          ) {
            const clampedTicketWidth = Math.max(
              280,
              Math.min(520, Math.round(prefs.deskTicketWidthPx)),
            );
            opts.setDeskTicketWidthPx(clampedTicketWidth);
            try {
              window.localStorage.setItem(
                DESK_TICKET_WIDTH_STORAGE_KEY,
                String(clampedTicketWidth),
              );
            } catch {
              // ignore storage errors
            }
          }
        }

        const savedOrderType = parseOrderTypePref(prefs.orderType);
        if (!dirty.has('orderType') && savedOrderType) {
          opts.setOrderType(savedOrderType);
        }

        if (!dirty.has('smartFastPace') && typeof prefs.smartFastPace === 'boolean') {
          opts.setSmartFastPace(prefs.smartFastPace);
          writeBoolStorage(SMART_FAST_PACE_STORAGE_KEY, prefs.smartFastPace);
        }

        if (
          !dirty.has('smartFallbackToMarket') &&
          typeof prefs.smartFallbackToMarket === 'boolean'
        ) {
          opts.setSmartFallbackToMarket(prefs.smartFallbackToMarket);
          writeBoolStorage(SMART_FALLBACK_MKT_STORAGE_KEY, prefs.smartFallbackToMarket);
        }

        let hydratedRadius: StrikeRadius | undefined;
        const savedRadius = parseStrikeRadiusPref(prefs.strikeRadius);
        if (!dirty.has('strikeRadius') && savedRadius) {
          hydratedRadius = savedRadius;
          opts.strikeRadiusRef.current = savedRadius;
          opts.setStrikeRadius(savedRadius);
        }

        if (!dirty.has('soundEnabled') && typeof prefs.soundEnabled === 'boolean') {
          soundEngine.setEnabled(prefs.soundEnabled);
          opts.setSoundEnabled(prefs.soundEnabled);
        }

        if (!dirty.has('privacyMode') && typeof prefs.privacyMode === 'boolean') {
          opts.setPrivacyMode(prefs.privacyMode);
          writeBoolStorage(PRIVACY_MODE_STORAGE_KEY, prefs.privacyMode);
        }

        const savedSymbol = parseActiveSymbolPref(prefs.activeSymbol);
        let triggeredChainLoad = false;
        if (!dirty.has('activeSymbol') && !opts.userSelectedSymbolRef.current && savedSymbol) {
          const curChain = opts.snapshotRef.current?.activeChain ?? null;
          if (curChain) {
            if (opts.normalizeSymbol(curChain.symbol) !== opts.normalizeSymbol(savedSymbol)) {
              triggeredChainLoad = true;
              void opts.loadChainRef.current?.({
                symbol: savedSymbol,
                strikeRadius: hydratedRadius ?? opts.strikeRadiusRef.current,
                autoRetarget: true,
                persistSymbol: false,
              });
            }
          } else {
            pendingHydratedSymbolRef.current = {
              symbol: savedSymbol,
              strikeRadius: hydratedRadius,
            };
          }
        }

        if (!triggeredChainLoad && hydratedRadius !== undefined) {
          const curChain = opts.snapshotRef.current?.activeChain ?? null;
          if (curChain) {
            if (hydratedRadius === 50 || curChain.strikes.length < hydratedRadius * 2 + 1) {
              void opts.loadChainRef.current?.({
                symbol: curChain.symbol,
                expiration: curChain.selectedExpiration,
                strikeRadius: hydratedRadius,
                autoRetarget: false,
                persistSymbol: false,
              });
            }
          } else {
            pendingHydratedRadiusRef.current = hydratedRadius;
          }
        }
      })
      .catch(() => {
        if (cancelled) return;
        setServerPreferences((prev) => prev ?? {});
      })
      .finally(() => {
        if (cancelled) return;
        preferencesHydratedRef.current = true;
        schedulePreferenceFlush();
      });

    return () => {
      cancelled = true;
      if (!preferencesHydratedRef.current) {
        preferencesFetchedSessionRef.current = false;
      }
    };
  }, [authState, flushSafetyDisarm, schedulePreferenceFlush]);

  // If saved activeSymbol or strikeRadius hydrated before initial snapshot.activeChain arrived, apply once when chain arrives
  useEffect(() => {
    const opts = optionsRef.current;
    const curChain = opts.snapshotRef.current?.activeChain;
    const pendingSymbol = pendingHydratedSymbolRef.current;
    const pendingRadius = pendingHydratedRadiusRef.current;
    if (!curChain || (!pendingSymbol && pendingRadius === null)) return;
    pendingHydratedSymbolRef.current = null;
    pendingHydratedRadiusRef.current = null;

    let triggeredSymbolLoad = false;
    if (
      pendingSymbol &&
      !dirtyPrefKeysRef.current.has('activeSymbol') &&
      !opts.userSelectedSymbolRef.current &&
      opts.normalizeSymbol(curChain.symbol) !== opts.normalizeSymbol(pendingSymbol.symbol)
    ) {
      triggeredSymbolLoad = true;
      void opts.loadChainRef.current?.({
        symbol: pendingSymbol.symbol,
        strikeRadius: pendingSymbol.strikeRadius ?? opts.strikeRadiusRef.current,
        autoRetarget: true,
        persistSymbol: false,
      });
    }

    if (
      !triggeredSymbolLoad &&
      pendingRadius !== null &&
      !dirtyPrefKeysRef.current.has('strikeRadius') &&
      (pendingRadius === 50 || curChain.strikes.length < pendingRadius * 2 + 1)
    ) {
      void opts.loadChainRef.current?.({
        symbol: curChain.symbol,
        expiration: curChain.selectedExpiration,
        strikeRadius: pendingRadius,
        autoRetarget: false,
        persistSymbol: false,
      });
    }
  }, [activeChainSymbol]);

  return {
    serverPreferences,
    persistPreferences,
    flushSafetyDisarm,
    clearPendingHydratedSymbol,
  };
}
