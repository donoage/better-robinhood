import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_RISK_POLICY,
  resolveIndexQuoteSymbol,
  WORKING_ORDER_STATE_SET,
  type CockpitSnapshot,
  type EquityPosition,
  type OptionContractQuote,
  type OptionPosition,
  type ServerWatchdogGap,
  type WsServerMessage,
} from '@better-robinhood/shared';
import { cockpitApi, WS_HEARTBEAT_STALE_MS } from '../api/client';
import type { RowFlashKind } from '../components/HoldingsPanel';
import type { ToastItem } from '../components/ModalsAndDrawers';
import {
  applyOrderStateDeltaToSnapshot,
  applyQuoteDeltaToFallback,
  applyQuoteDeltaToSnapshot,
} from '../state/quoteDelta';
import { PRIVACY_MASK_QTY, redactSensitiveMessage } from '../state/privacyMode';
import { sendDesktopAlert } from '../utils/desktopNotify';
import { soundEngine } from '../utils/soundEngine';

// Exceeds 2x the server's 15s HEARTBEAT cadence (shared with WS_HEARTBEAT_STALE_MS in client.ts)
export const ARMED_TRIGGER_WATCHDOG_GAP_MS = WS_HEARTBEAT_STALE_MS;

const WORKING_STATES = WORKING_ORDER_STATE_SET;

export type WsConnectionStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface WatchdogAlert {
  count: number;
  reason: string;
  gapSec?: number;
  source?: 'client' | 'server';
  createdAtMs?: number;
}

/**
 * Determines whether any pinned Armed Triggers Watchdog banner can safely auto-clear
 * once a fresh live snapshot confirms the local BFF is healthy and freshly synced:
 * - Always clears if no triggers remain ARMED.
 * - Clears once transportState === 'READY' with a fresh Robinhood poll (<= 15s old) and
 *   no unresolved serverWatchdogGap.
 */
export function shouldAutoClearWatchdogAlert(
  _alert: WatchdogAlert,
  snap: CockpitSnapshot,
): boolean {
  const armedCount = (snap.priceTriggers ?? []).filter((t) => t.status === 'ARMED').length;
  if (armedCount === 0) return true;
  if (snap.transportState !== 'READY') return false;
  if (snap.serverWatchdogGap) return false;
  const frozenBlockMs =
    snap.policy?.frozenQuoteBlockMs ?? DEFAULT_RISK_POLICY.frozenQuoteBlockMs;
  return snap.lastPollSuccessMs > 0 && snap.serverNowMs - snap.lastPollSuccessMs <= frozenBlockMs;
}

export interface UseCockpitWebSocketOptions {
  authState: 'loading' | 'authenticated' | 'unauthorized';
  serverWatchdogGap?: ServerWatchdogGap | null;
  snapshotRef: React.RefObject<CockpitSnapshot | null>;
  fullSnapshotSeqRef: React.RefObject<number>;
  selectedOptionIdRef: React.RefObject<string | null>;
  focusedOptionIdsRef: React.RefObject<string[]>;
  applyIncomingSnapshot: (
    incoming: CockpitSnapshot,
    opts?: { source: 'ws' | 'http'; startSeq?: number },
  ) => void;
  setSnapshot: React.Dispatch<React.SetStateAction<CockpitSnapshot | null>>;
  setSelectedQuoteFallback: React.Dispatch<React.SetStateAction<OptionContractQuote | null>>;
  setPendingCancels: React.Dispatch<React.SetStateAction<Set<string>>>;
  triggerRowFlash: (optionId: string, kind: RowFlashKind) => void;
  pushToast: (level: ToastItem['level'], title: string, detail?: string) => void;
  privacyModeRef?: React.RefObject<boolean>;
  onOrderUpdateRefId?: (refId: string) => void;
  onAuthLost: (reason?: string) => void;
}

export interface UseCockpitWebSocketResult {
  wsStatus: WsConnectionStatus;
  watchdogAlert: WatchdogAlert | null;
  dismissWatchdogAlert: () => void;
}

const MAX_FILL_SOUND_KEYS = 64;
const FILL_SOUND_KEY_TTL_MS = 5_000;

export function recordBoundedFillSoundKey(
  map: Map<string, number>,
  key: string,
  nowMs: number,
  maxEntries = MAX_FILL_SOUND_KEYS,
  ttlMs = FILL_SOUND_KEY_TTL_MS,
): void {
  for (const [k, ts] of map.entries()) {
    if (nowMs - ts >= ttlMs) map.delete(k);
  }
  map.delete(key);
  map.set(key, nowMs);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Merges an incoming full HTTP snapshot against current client state without regressing
 * fresher per-contract or per-equity quotes that arrived via WS QUOTE_DELTA while the HTTP
 * request was in flight.
 */
export function mergeFresherQuotesIntoIncomingSnapshot(
  cur: CockpitSnapshot | null,
  incoming: CockpitSnapshot,
): CockpitSnapshot {
  if (!cur) return incoming;

  let nextActiveChain = incoming.activeChain;
  if (
    cur.activeChain &&
    incoming.activeChain &&
    resolveIndexQuoteSymbol(cur.activeChain.symbol.trim().toUpperCase()) ===
      resolveIndexQuoteSymbol(incoming.activeChain.symbol.trim().toUpperCase()) &&
    cur.activeChain.selectedExpiration === incoming.activeChain.selectedExpiration
  ) {
    const curQuotes = new Map<string, OptionContractQuote>();
    for (const row of cur.activeChain.strikes) {
      if (row.call) curQuotes.set(row.call.optionId, row.call);
      if (row.put) curQuotes.set(row.put.optionId, row.put);
    }
    let chainChanged = false;
    let maxAsOfMs = incoming.activeChain.asOfMs;
    const mergedStrikes = incoming.activeChain.strikes.map((row) => {
      const curCall = row.call ? curQuotes.get(row.call.optionId) : undefined;
      const curPut = row.put ? curQuotes.get(row.put.optionId) : undefined;
      const keepCall =
        Boolean(curCall && row.call && curCall.quoteAsOfMs > row.call.quoteAsOfMs);
      const keepPut =
        Boolean(curPut && row.put && curPut.quoteAsOfMs > row.put.quoteAsOfMs);
      if (!keepCall && !keepPut) return row;
      chainChanged = true;
      if (keepCall && curCall) maxAsOfMs = Math.max(maxAsOfMs, curCall.quoteAsOfMs);
      if (keepPut && curPut) maxAsOfMs = Math.max(maxAsOfMs, curPut.quoteAsOfMs);
      return {
        ...row,
        call: keepCall && curCall ? curCall : row.call,
        put: keepPut && curPut ? curPut : row.put,
      };
    });
    if (chainChanged) {
      nextActiveChain = {
        ...incoming.activeChain,
        strikes: mergedStrikes,
        asOfMs: maxAsOfMs,
      };
    }
  }

  let nextOptionPositions = incoming.optionPositions;
  if (
    cur.activeAccountNumber === incoming.activeAccountNumber &&
    cur.optionPositions.length > 0 &&
    incoming.optionPositions.length > 0
  ) {
    const curOptMap = new Map<string, OptionPosition>();
    for (const p of cur.optionPositions) {
      curOptMap.set(`${p.accountNumber}:${p.optionId}`, p);
    }
    let optChanged = false;
    const mergedOpt = incoming.optionPositions.map((pos) => {
      const curPos = curOptMap.get(`${pos.accountNumber}:${pos.optionId}`);
      if (
        !curPos ||
        curPos.quoteAsOfMs <= pos.quoteAsOfMs ||
        curPos.quantity !== pos.quantity ||
        curPos.positionType !== pos.positionType ||
        curPos.averageCostPerShareSubCents !== pos.averageCostPerShareSubCents
      ) {
        return pos;
      }
      optChanged = true;
      return {
        ...pos,
        bidSubCents: curPos.bidSubCents,
        askSubCents: curPos.askSubCents,
        markSubCents: curPos.markSubCents,
        lastTradeSubCents: curPos.lastTradeSubCents,
        marketValueCents: curPos.marketValueCents,
        unrealizedPnlCents: curPos.unrealizedPnlCents,
        unrealizedPnlPct: curPos.unrealizedPnlPct,
        delta: curPos.delta,
        gamma: curPos.gamma,
        theta: curPos.theta,
        vega: curPos.vega,
        impliedVolatility: curPos.impliedVolatility,
        quoteAsOfMs: curPos.quoteAsOfMs,
        overnightMarkOnly: curPos.overnightMarkOnly,
        overnightStaleRth: curPos.overnightStaleRth,
      };
    });
    if (optChanged) nextOptionPositions = mergedOpt;
  }

  let nextEquityPositions = incoming.equityPositions;
  if (
    cur.activeAccountNumber === incoming.activeAccountNumber &&
    cur.equityPositions.length > 0 &&
    incoming.equityPositions.length > 0
  ) {
    const curEqMap = new Map<string, EquityPosition>();
    for (const eq of cur.equityPositions) {
      curEqMap.set(`${eq.accountNumber}:${eq.symbol.trim().toUpperCase()}`, eq);
    }
    let eqChanged = false;
    const mergedEq = incoming.equityPositions.map((eq) => {
      const curEq = curEqMap.get(`${eq.accountNumber}:${eq.symbol.trim().toUpperCase()}`);
      if (
        !curEq ||
        (curEq.quoteAsOfMs ?? 0) <= (eq.quoteAsOfMs ?? 0) ||
        curEq.quantity !== eq.quantity ||
        curEq.averageCostSubCents !== eq.averageCostSubCents
      ) {
        return eq;
      }
      eqChanged = true;
      return {
        ...eq,
        lastPriceSubCents: curEq.lastPriceSubCents,
        bidSubCents: curEq.bidSubCents,
        askSubCents: curEq.askSubCents,
        marketValueCents: curEq.marketValueCents,
        totalPnlCents: curEq.totalPnlCents,
        totalPnlPct: curEq.totalPnlPct,
        dayPnlCents: curEq.dayPnlCents,
        quoteAsOfMs: curEq.quoteAsOfMs,
      };
    });
    if (eqChanged) nextEquityPositions = mergedEq;
  }

  const curQuotesFresher =
    (cur.lastQuotePollSuccessMs ?? 0) > (incoming.lastQuotePollSuccessMs ?? 0);
  const nextLastQuotePollMs = curQuotesFresher
    ? cur.lastQuotePollSuccessMs
    : incoming.lastQuotePollSuccessMs;
  const nextUnderlyingQuotes =
    curQuotesFresher && cur.underlyingQuotes && Object.keys(cur.underlyingQuotes).length > 0
      ? { ...incoming.underlyingQuotes, ...cur.underlyingQuotes }
      : incoming.underlyingQuotes;
  const nextUnderlyingQuoteDetails =
    curQuotesFresher &&
    cur.underlyingQuoteDetails &&
    Object.keys(cur.underlyingQuoteDetails).length > 0
      ? { ...(incoming.underlyingQuoteDetails ?? {}), ...cur.underlyingQuoteDetails }
      : incoming.underlyingQuoteDetails;
  const nextMarketPulse =
    curQuotesFresher && cur.marketPulse && cur.marketPulse.length > 0
      ? cur.marketPulse
      : incoming.marketPulse;

  if (
    nextActiveChain === incoming.activeChain &&
    nextOptionPositions === incoming.optionPositions &&
    nextEquityPositions === incoming.equityPositions &&
    nextUnderlyingQuotes === incoming.underlyingQuotes &&
    nextUnderlyingQuoteDetails === incoming.underlyingQuoteDetails &&
    nextMarketPulse === incoming.marketPulse &&
    nextLastQuotePollMs === incoming.lastQuotePollSuccessMs
  ) {
    return incoming;
  }

  return {
    ...incoming,
    activeChain: nextActiveChain,
    optionPositions: nextOptionPositions,
    equityPositions: nextEquityPositions,
    underlyingQuotes: nextUnderlyingQuotes,
    ...(nextUnderlyingQuoteDetails !== undefined
      ? { underlyingQuoteDetails: nextUnderlyingQuoteDetails }
      : {}),
    marketPulse: nextMarketPulse,
    lastQuotePollSuccessMs: nextLastQuotePollMs,
  };
}

/**
 * Owns the live WebSocket subscription (`SNAPSHOT`, `QUOTE_DELTA`, `ORDER_UPDATE`, `TOAST`, `HEARTBEAT`,
 * reconnect & auth-lost hooks) and the 35s sleep/disconnect armed-trigger watchdog (both client-side
 * feed/timer stall detection and server-reported `snapshot.serverWatchdogGap` surfacing).
 */
export function useCockpitWebSocket(
  options: UseCockpitWebSocketOptions,
): UseCockpitWebSocketResult {
  const {
    authState,
    serverWatchdogGap,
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
    onOrderUpdateRefId,
    onAuthLost,
  } = options;

  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>('connecting');
  const [watchdogAlert, setWatchdogAlert] = useState<WatchdogAlert | null>(null);

  const prevOrderStateRef = useRef<Map<string, string>>(new Map());
  const lastHeartbeatMsRef = useRef<number>(Date.now());
  const lastWsWallMsRef = useRef<number>(0);
  const lastWatchdogAlertMsRef = useRef<number>(0);
  const pendingHiddenWatchdogAlertRef = useRef<WatchdogAlert | null>(null);
  const lastSeenServerWatchdogMsRef = useRef<number>(0);
  const autoSyncInFlightRef = useRef<Promise<void> | null>(null);
  const inFlightForceRefreshRef = useRef<boolean>(false);
  const pendingForceSyncRef = useRef<{
    reason: string;
    gapSec?: number;
    source: 'client' | 'server';
  } | null>(null);
  const lastFillToastMsByKeyRef = useRef<Map<string, number>>(new Map());
  const lastFillSoundMsByKeyRef = useRef<Map<string, number>>(new Map());
  const recentServerFillToastsRef = useRef<Array<{ tsMs: number; textLower: string }>>([]);
  const pendingFillToastTimersRef = useRef<
    Map<string, { timer: ReturnType<typeof setTimeout>; labelNorm: string; key: string }>
  >(new Map());

  const dismissWatchdogAlert = useCallback(() => {
    pendingHiddenWatchdogAlertRef.current = null;
    setWatchdogAlert(null);
  }, []);

  const reconcileWatchdogAlertWithSnapshot = useCallback((snap: CockpitSnapshot) => {
    setWatchdogAlert((cur) => {
      if (!cur) return cur;
      if (shouldAutoClearWatchdogAlert(cur, snap)) {
        pendingHiddenWatchdogAlertRef.current = null;
        return null;
      }
      const nextArmedCount = (snap.priceTriggers ?? []).filter((t) => t.status === 'ARMED').length;
      if (nextArmedCount !== cur.count && nextArmedCount > 0) {
        return { ...cur, count: nextArmedCount };
      }
      return cur;
    });
  }, []);

  const alertArmedTriggersAfterGap = useCallback(
    (reason: string, gapSec?: number, source: 'client' | 'server' = 'client') => {
      const armedTriggers = (snapshotRef.current?.priceTriggers ?? []).filter(
        (t) => t.status === 'ARMED',
      );
      if (armedTriggers.length === 0) return;
      const count = armedTriggers.length;
      const payload: WatchdogAlert = {
        count,
        reason,
        source,
        createdAtMs: Date.now(),
        ...(gapSec !== undefined ? { gapSec } : {}),
      };
      setWatchdogAlert((cur) => (cur?.source === 'server' && source !== 'server' ? cur : payload));
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        if (pendingHiddenWatchdogAlertRef.current?.source !== 'server' || source === 'server') {
          pendingHiddenWatchdogAlertRef.current = payload;
        }
        return;
      }
      const now = Date.now();
      if (now - lastWatchdogAlertMsRef.current < ARMED_TRIGGER_WATCHDOG_GAP_MS) return;
      lastWatchdogAlertMsRef.current = now;
      pendingHiddenWatchdogAlertRef.current = null;
      pushToast(
        'warning',
        `Armed Triggers Watchdog (${count})`,
        `${reason}${gapSec !== undefined ? ` (${gapSec}s gap)` : ''} — auto-sync failed; verify ${count} armed ${count === 1 ? 'trigger' : 'triggers'} against live Robinhood positions.`,
      );
    },
    [pushToast, snapshotRef],
  );

  /**
   * Silent bulletproof auto-sync: reconciles live positions, orders, quotes, and armed triggers
   * without showing a banner unless auto-sync actually fails or Robinhood poll remains stale/degraded.
   */
  const autoSyncCockpitSilently = useCallback(
    (
      reason: string,
      opts?: { forceRefresh?: boolean; gapSec?: number; source?: 'client' | 'server' },
    ): Promise<void> => {
      if (autoSyncInFlightRef.current) {
        // Never drop a forceRefresh behind a lightweight snapshot fetch, but coalesce duplicate forceRefresh calls
        if (opts?.forceRefresh && !inFlightForceRefreshRef.current) {
          pendingForceSyncRef.current = {
            reason,
            gapSec: opts.gapSec,
            source: opts.source ?? 'client',
          };
        }
        return autoSyncInFlightRef.current;
      }
      const startSeq = fullSnapshotSeqRef.current;
      const forceRefresh = Boolean(opts?.forceRefresh);
      inFlightForceRefreshRef.current = forceRefresh;
      const task = (async () => {
        try {
          let fresh: CockpitSnapshot | null = null;
          let refreshFailed = false;
          if (forceRefresh) {
            fresh = await cockpitApi.refreshNow().catch(() => {
              refreshFailed = true;
              return null;
            });
          }
          if (!fresh) {
            fresh = await cockpitApi.getSnapshot();
          }
          applyIncomingSnapshot(fresh, { source: 'http', startSeq });
          reconcileWatchdogAlertWithSnapshot(fresh);
          const freshFrozenBlockMs =
            fresh.policy?.frozenQuoteBlockMs ?? DEFAULT_RISK_POLICY.frozenQuoteBlockMs;
          const isHealthyFreshSync =
            !refreshFailed &&
            fresh.transportState === 'READY' &&
            !fresh.serverWatchdogGap &&
            fresh.lastPollSuccessMs > 0 &&
            fresh.serverNowMs - fresh.lastPollSuccessMs <= freshFrozenBlockMs;
          if (isHealthyFreshSync) {
            pendingHiddenWatchdogAlertRef.current = null;
            setWatchdogAlert(null);
          } else {
            alertArmedTriggersAfterGap(reason, opts?.gapSec, opts?.source ?? 'client');
          }
          const pinnedIds = focusedOptionIdsRef.current;
          if (pinnedIds.length > 0) {
            void cockpitApi.focusQuotes(pinnedIds);
          } else if (selectedOptionIdRef.current) {
            void cockpitApi.focusQuote(selectedOptionIdRef.current);
          }
        } catch {
          alertArmedTriggersAfterGap(reason, opts?.gapSec, opts?.source ?? 'client');
        } finally {
          autoSyncInFlightRef.current = null;
          inFlightForceRefreshRef.current = false;
          const queued = pendingForceSyncRef.current;
          if (queued) {
            pendingForceSyncRef.current = null;
            void autoSyncCockpitSilently(queued.reason, {
              forceRefresh: true,
              gapSec: queued.gapSec,
              source: queued.source,
            });
          }
        }
      })();
      autoSyncInFlightRef.current = task;
      return task;
    },
    [
      applyIncomingSnapshot,
      reconcileWatchdogAlertWithSnapshot,
      alertArmedTriggersAfterGap,
      fullSnapshotSeqRef,
      focusedOptionIdsRef,
      selectedOptionIdRef,
    ],
  );

  // Reset session-scoped watchdog & order-transition tracking on logout / unauthorized state
  useEffect(() => {
    if (authState === 'unauthorized') {
      prevOrderStateRef.current.clear();
      pendingHiddenWatchdogAlertRef.current = null;
      lastSeenServerWatchdogMsRef.current = 0;
      lastFillToastMsByKeyRef.current.clear();
      lastFillSoundMsByKeyRef.current.clear();
      recentServerFillToastsRef.current = [];
      for (const entry of pendingFillToastTimersRef.current.values()) clearTimeout(entry.timer);
      pendingFillToastTimersRef.current.clear();
      setWatchdogAlert(null);
    }
  }, [authState]);

  // Surface server-detected macOS sleep/stall gap (even if the browser tab was closed & reopened!)
  const serverGapDetectedAtMs = serverWatchdogGap?.detectedAtMs ?? null;
  const serverGapSec = serverWatchdogGap?.gapSec;
  const serverGapArmedCount = serverWatchdogGap?.armedCount;

  useEffect(() => {
    if (
      authState !== 'authenticated' ||
      serverGapDetectedAtMs === null ||
      serverGapSec === undefined ||
      serverGapArmedCount === undefined
    ) {
      return;
    }
    if (serverGapDetectedAtMs <= lastSeenServerWatchdogMsRef.current) return;
    lastSeenServerWatchdogMsRef.current = serverGapDetectedAtMs;

    // Auto-sync live Robinhood state immediately on server sleep/stall gap (clears silently on success)
    void autoSyncCockpitSilently('Server sleep / stall detected', {
      forceRefresh: true,
      gapSec: serverGapSec,
      source: 'server',
    });
  }, [authState, serverGapDetectedAtMs, serverGapSec, serverGapArmedCount, autoSyncCockpitSilently]);

  // WebSocket live subscription
  useEffect(() => {
    if (authState !== 'authenticated') return;
    lastWsWallMsRef.current = Date.now();

    const recordFillToastKey = (key: string, nowMs: number) => {
      const map = lastFillToastMsByKeyRef.current;
      map.delete(key);
      map.set(key, nowMs);
      if (map.size > 64) {
        for (const [k, ts] of map.entries()) {
          if (nowMs - ts >= 60_000) map.delete(k);
        }
        while (map.size > 64) {
          const oldest = map.keys().next().value;
          if (oldest === undefined) break;
          map.delete(oldest);
        }
      }
    };

    const prunePendingCancels = (
      brokerOrders: ReadonlyArray<{ brokerOrderId: string; state: string; remainingQuantity: number }>,
      equityOrders?: ReadonlyArray<{ brokerOrderId: string; state: string; remainingQuantity: number }>,
    ) => {
      const activeIds = new Set<string>();
      for (const o of brokerOrders) {
        if (WORKING_STATES.has(o.state.toLowerCase()) && o.remainingQuantity > 0) {
          activeIds.add(o.brokerOrderId);
        }
      }
      if (equityOrders) {
        for (const o of equityOrders) {
          if (WORKING_STATES.has(o.state.toLowerCase()) && o.remainingQuantity > 0) {
            activeIds.add(o.brokerOrderId);
          }
        }
      }
      setPendingCancels((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Set<string>();
        for (const id of prev) {
          if (activeIds.has(id)) next.add(id);
          else changed = true;
        }
        return changed ? next : prev;
      });
    };

    const handleWsMessage = (msg: WsServerMessage) => {
      const wallNow = Date.now();
      const wsGapMs = lastWsWallMsRef.current > 0 ? wallNow - lastWsWallMsRef.current : 0;
      lastWsWallMsRef.current = wallNow;
      if (wsGapMs > ARMED_TRIGGER_WATCHDOG_GAP_MS) {
        void autoSyncCockpitSilently('Live feed gap recovered', {
          forceRefresh: true,
          gapSec: Math.round(wsGapMs / 1000),
          source: 'client',
        });
      }

      if (msg.type === 'SNAPSHOT') {
        // Clean up any optimistic cancels whose brokerOrderId is no longer working
        prunePendingCancels(msg.data.brokerOrders, msg.data.equityOrders);
        applyIncomingSnapshot(msg.data, { source: 'ws' });
        reconcileWatchdogAlertWithSnapshot(msg.data);
        return;
      }
      if (msg.type === 'QUOTE_DELTA') {
        const delta = msg.data;
        lastHeartbeatMsRef.current = delta.serverNowMs;
        setSnapshot((cur) => applyQuoteDeltaToSnapshot(cur, delta));
        if (delta.optionQuotes.length > 0 && selectedOptionIdRef.current) {
          const targetId = selectedOptionIdRef.current;
          setSelectedQuoteFallback((cur) => applyQuoteDeltaToFallback(cur, targetId, delta));
        }
        return;
      }
      if (msg.type === 'ORDER_STATE_DELTA') {
        const delta = msg.data;
        lastHeartbeatMsRef.current = delta.serverNowMs;
        fullSnapshotSeqRef.current += 1;
        const curAcct = snapshotRef.current?.activeAccountNumber ?? null;
        if (delta.activeAccountNumber === curAcct) {
          prunePendingCancels(
            delta.brokerOrders,
            delta.equityOrders ?? snapshotRef.current?.equityOrders,
          );
        }
        setSnapshot((cur) => applyOrderStateDeltaToSnapshot(cur, delta));
        return;
      }
      if (msg.type === 'ORDER_UPDATE') {
        const rec = msg.data;
        if (rec.refId) {
          onOrderUpdateRefId?.(rec.refId);
        }
        const prev = prevOrderStateRef.current.get(rec.id);
        prevOrderStateRef.current.delete(rec.id);
        prevOrderStateRef.current.set(rec.id, rec.state);
        if (prevOrderStateRef.current.size > 500) {
          const oldestKey = prevOrderStateRef.current.keys().next().value;
          if (oldestKey !== undefined) prevOrderStateRef.current.delete(oldestKey);
        }

        if (prev !== rec.state) {
          if (rec.state === 'FILLED' || rec.state === 'PARTIALLY_FILLED') {
            triggerRowFlash(rec.optionId, 'fill');
            if (rec.state === 'FILLED') {
              const labelNorm = rec.contractLabel.trim().toLowerCase();
              const contractKey = labelNorm || rec.optionId;
              const lastSoundMs = lastFillSoundMsByKeyRef.current.get(contractKey) ?? 0;
              if (wallNow - lastSoundMs >= 1_500) {
                recordBoundedFillSoundKey(lastFillSoundMsByKeyRef.current, contractKey, wallNow);
                soundEngine.playFill();
              }
              // Defer generic ORDER_UPDATE fill toast briefly so a richer server TOAST
              // for this same contract cancels it instead of double-toasting, without
              // suppressing fills on other contracts.
              const alreadyToastedByServer =
                labelNorm.length > 0 &&
                recentServerFillToastsRef.current.some(
                  (e) => wallNow - e.tsMs < 3_500 && e.textLower.includes(labelNorm),
                );
              const lastToastMs = lastFillToastMsByKeyRef.current.get(contractKey) ?? 0;
              if (!alreadyToastedByServer && wallNow - lastToastMs >= 3_500) {
                const existingPending = pendingFillToastTimersRef.current.get(rec.id);
                if (existingPending) clearTimeout(existingPending.timer);
                const timer = setTimeout(() => {
                  pendingFillToastTimersRef.current.delete(rec.id);
                  const nowMs = Date.now();
                  const serverMatched =
                    labelNorm.length > 0 &&
                    recentServerFillToastsRef.current.some(
                      (e) => nowMs - e.tsMs < 3_500 && e.textLower.includes(labelNorm),
                    );
                  const prevToastMs = lastFillToastMsByKeyRef.current.get(contractKey) ?? 0;
                  if (serverMatched || nowMs - prevToastMs < 3_500) return;
                  recordFillToastKey(contractKey, nowMs);
                  const isPrivate = Boolean(privacyModeRef?.current);
                  const isEquity =
                    rec.assetClass === 'equity' || rec.optionId.startsWith('eq:');
                  const qtyText = isPrivate ? PRIVACY_MASK_QTY : String(rec.quantity);
                  const safeLabel = isPrivate
                    ? redactSensitiveMessage(rec.contractLabel)
                    : rec.contractLabel;
                  const fillHeadline = isEquity
                    ? `Filled: ${rec.side.toUpperCase()} ${safeLabel}`
                    : `Filled: ${rec.action} ${qtyText}× ${safeLabel}`;
                  pushToast('success', fillHeadline);
                  sendDesktopAlert(fillHeadline, undefined, {
                    privacyMode: isPrivate,
                    tag: `fill-${rec.id}`,
                  });
                }, 100);
                pendingFillToastTimersRef.current.set(rec.id, {
                  timer,
                  labelNorm,
                  key: contractKey,
                });
              }
            }
          } else if (rec.state === 'REJECTED' || rec.state === 'GUARD_REJECTED') {
            triggerRowFlash(rec.optionId, 'reject');
            soundEngine.playReject();
            const isPrivate = Boolean(privacyModeRef?.current);
            const rawReason = rec.rejectReason ?? 'Rejected by broker or risk guard.';
            const displayReason = isPrivate ? redactSensitiveMessage(rawReason) : rawReason;
            const safeLabel = isPrivate
              ? redactSensitiveMessage(rec.contractLabel)
              : rec.contractLabel;
            pushToast('error', `Order Rejected: ${safeLabel}`, displayReason);
            sendDesktopAlert(`Order Rejected: ${safeLabel}`, displayReason, {
              privacyMode: isPrivate,
              tag: `rej-${rec.id}`,
            });
          } else if (rec.state === 'CANCELLED') {
            soundEngine.playCancel();
          }
        }

        setSnapshot((cur) => {
          if (!cur) return cur;
          if (
            cur.activeAccountNumber &&
            rec.accountNumber &&
            rec.accountNumber !== cur.activeAccountNumber
          ) {
            const hasStaleOptimistic =
              Boolean(rec.refId) &&
              cur.localOrders.some((o) => o.id.startsWith('opt-') && o.refId === rec.refId);
            if (!hasStaleOptimistic) return cur;
            return {
              ...cur,
              localOrders: cur.localOrders.filter(
                (o) => !(o.id.startsWith('opt-') && o.refId === rec.refId),
              ),
            };
          }
          const idx = cur.localOrders.findIndex(
            (o) => o.id === rec.id || (Boolean(rec.refId) && o.refId === rec.refId),
          );
          const nextOrders =
            idx >= 0
              ? cur.localOrders.map((o, i) => (i === idx ? rec : o))
              : [rec, ...cur.localOrders];
          return { ...cur, localOrders: nextOrders };
        });
        return;
      }
      if (msg.type === 'TOAST') {
        const t = msg.data;
        const textLower = `${t.title} ${t.detail ?? ''}`.toLowerCase();
        const isFillToast = t.level === 'success' && /fill/i.test(textLower);
        if (isFillToast) {
          recentServerFillToastsRef.current = [
            ...recentServerFillToastsRef.current.filter((e) => wallNow - e.tsMs < 5_000),
            { tsMs: wallNow, textLower },
          ];
          // Cancel ONLY pending ORDER_UPDATE fill toasts for the matching contract
          let soundAlreadyPlayedForContract = false;
          for (const [orderId, entry] of pendingFillToastTimersRef.current.entries()) {
            if (entry.labelNorm && textLower.includes(entry.labelNorm)) {
              clearTimeout(entry.timer);
              pendingFillToastTimersRef.current.delete(orderId);
              recordFillToastKey(entry.key, wallNow);
              const prevSoundMs = lastFillSoundMsByKeyRef.current.get(entry.key) ?? 0;
              if (wallNow - prevSoundMs < 1_500) {
                soundAlreadyPlayedForContract = true;
              }
            }
          }
          // Also check if ORDER_UPDATE already fired sound for this contract slightly earlier
          if (!soundAlreadyPlayedForContract) {
            for (const [key, soundMs] of lastFillSoundMsByKeyRef.current.entries()) {
              if (wallNow - soundMs >= 5_000) {
                lastFillSoundMsByKeyRef.current.delete(key);
              } else if (key && textLower.includes(key) && wallNow - soundMs < 1_500) {
                soundAlreadyPlayedForContract = true;
              }
            }
          }
          if (!soundAlreadyPlayedForContract) {
            soundEngine.playFill();
          }
        } else if (t.level === 'error') {
          soundEngine.playReject();
        } else if (t.level === 'success') {
          soundEngine.playFill();
        }
        const isPrivate = Boolean(privacyModeRef?.current);
        const safeTitle = isPrivate ? redactSensitiveMessage(t.title) : t.title;
        const safeDetail = t.detail
          ? isPrivate
            ? redactSensitiveMessage(t.detail)
            : t.detail
          : undefined;
        pushToast(t.level, safeTitle, safeDetail);
        if (isFillToast || t.level === 'error' || /trigger|flatten|bracket/i.test(textLower)) {
          sendDesktopAlert(safeTitle, safeDetail, { privacyMode: isPrivate });
        }
        return;
      }
      if (msg.type === 'HEARTBEAT') {
        // Store in ref ONLY — zero snapshot clone, zero React re-render!
        lastHeartbeatMsRef.current = msg.serverNowMs;
      }
    };

    const disconnect = cockpitApi.connectWebSocket({
      onMessage: handleWsMessage,
      onStatusChange: setWsStatus,
      onReconnect: () => {
        const now = Date.now();
        const reconnectGapMs =
          lastWsWallMsRef.current > 0 ? Math.max(0, now - lastWsWallMsRef.current) : 0;
        lastWsWallMsRef.current = now;
        const isLongGap = reconnectGapMs >= ARMED_TRIGGER_WATCHDOG_GAP_MS;
        // Silently & automatically re-sync live positions, orders, quotes & triggers without nagging
        void autoSyncCockpitSilently('WebSocket reconnected', {
          forceRefresh: isLongGap,
          gapSec: Math.max(1, Math.round(reconnectGapMs / 1000)),
          source: 'client',
        });
      },
      onAuthLost,
    });
    return () => {
      disconnect();
      for (const entry of pendingFillToastTimersRef.current.values()) clearTimeout(entry.timer);
      pendingFillToastTimersRef.current.clear();
    };
  }, [
    authState,
    applyIncomingSnapshot,
    autoSyncCockpitSilently,
    reconcileWatchdogAlertWithSnapshot,
    pushToast,
    triggerRowFlash,
    onOrderUpdateRefId,
    onAuthLost,
    setSnapshot,
    setSelectedQuoteFallback,
    setPendingCancels,
    fullSnapshotSeqRef,
    selectedOptionIdRef,
    focusedOptionIdsRef,
    privacyModeRef,
  ]);

  // Immediately re-sync live option chain quotes when tab returns from background sleep + detect sleep/stall gaps
  useEffect(() => {
    if (authState !== 'authenticated' || typeof document === 'undefined') return;
    let lastWatchdogTickMs = Date.now();

    const checkGapAndResync = (reason: string) => {
      const now = Date.now();
      const wsGapMs = lastWsWallMsRef.current > 0 ? now - lastWsWallMsRef.current : 0;
      const lastSuccess = snapshotRef.current?.lastPollSuccessMs ?? 0;
      const isWatchdogGap = wsGapMs > ARMED_TRIGGER_WATCHDOG_GAP_MS;
      if (now - lastSuccess > 4_000 || isWatchdogGap) {
        void autoSyncCockpitSilently(reason, {
          forceRefresh: isWatchdogGap,
          gapSec: isWatchdogGap ? Math.round(wsGapMs / 1000) : undefined,
          source: 'client',
        });
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      lastWatchdogTickMs = Date.now();
      const pending = pendingHiddenWatchdogAlertRef.current;
      if (pending) {
        pendingHiddenWatchdogAlertRef.current = null;
        lastWatchdogAlertMsRef.current = Date.now();
        setWatchdogAlert(pending);
        pushToast(
          'warning',
          `Armed Triggers Watchdog (${pending.count})`,
          `${pending.reason}${pending.gapSec !== undefined ? ` (${pending.gapSec}s gap)` : ''} — verify ${pending.count} armed ${pending.count === 1 ? 'trigger' : 'triggers'} against live Robinhood positions.`,
        );
      }
      checkGapAndResync('System wake / tab resume after feed gap');
    };

    const watchdogTimer = window.setInterval(() => {
      const now = Date.now();
      const elapsed = now - lastWatchdogTickMs;
      lastWatchdogTickMs = now;
      if (elapsed > ARMED_TRIGGER_WATCHDOG_GAP_MS) {
        checkGapAndResync('System sleep / clock stall detected');
      }
    }, 5_000);

    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(watchdogTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [
    authState,
    autoSyncCockpitSilently,
    pushToast,
    snapshotRef,
  ]);

  return {
    wsStatus,
    watchdogAlert,
    dismissWatchdogAlert,
  };
}
