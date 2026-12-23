import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getDesktopUpdateBridge,
  parseDesktopUpdateState,
  parseRestartToUpdateResult,
  parseSystemUpdateStatus,
  sanitizeSafeReleaseUrl,
  shouldShowDesktopUpdateBanner,
  type DesktopUpdateState,
  type UnifiedUpdateState,
  type WebUpdateState,
} from '../lib/desktopUpdate';

const WEB_UPDATE_INITIAL_DELAY_MS = 10_000;
const WEB_UPDATE_POLL_INTERVAL_MS = 60 * 60_000;

export interface UseDesktopUpdateOptions {
  isSimServer?: boolean;
  enableWebCheck?: boolean;
}

export interface UseDesktopUpdateResult {
  state: DesktopUpdateState;
  webUpdate: WebUpdateState;
  visible: boolean;
  checking: boolean;
  checkForUpdates: () => Promise<void>;
  restartToUpdate: () => Promise<void>;
  reloadPage: () => void;
  dismiss: () => void;
  hasPendingUpdate: boolean;
}

export function useDesktopUpdate(
  options: UseDesktopUpdateOptions = {},
): UseDesktopUpdateResult {
  const { isSimServer = false, enableWebCheck } = options;
  const [state, setState] = useState<DesktopUpdateState>({ status: 'idle' });
  const [webUpdate, setWebUpdate] = useState<WebUpdateState>({ status: 'idle' });
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  const receivedPushRef = useRef(false);
  const restartInFlightRef = useRef(false);
  const checkInFlightRef = useRef(false);
  const initialServerVersionRef = useRef<string | null>(null);
  const prevDesktopStatusRef = useRef<DesktopUpdateState['status']>('idle');

  // Electron IPC subscription
  useEffect(() => {
    const bridge = getDesktopUpdateBridge();
    if (!bridge || !bridge.onUpdateState || !bridge.getUpdateState) return;

    let active = true;
    receivedPushRef.current = false;

    const applyDesktopState = (parsed: DesktopUpdateState) => {
      if (parsed.status !== 'downloaded' || !parsed.installing) {
        restartInFlightRef.current = false;
      }
      // Always re-surface the ready-to-install banner when transitioning from downloading -> downloaded
      if (prevDesktopStatusRef.current === 'downloading' && parsed.status === 'downloaded') {
        setDismissedVersion(null);
      }
      prevDesktopStatusRef.current = parsed.status;
      setState(parsed);
    };

    const unsubscribe = bridge.onUpdateState((rawState) => {
      if (!active) return;
      receivedPushRef.current = true;
      applyDesktopState(parseDesktopUpdateState(rawState));
    });

    void bridge
      .getUpdateState()
      .then((rawState) => {
        if (!active || receivedPushRef.current) return;
        applyDesktopState(parseDesktopUpdateState(rawState));
      })
      .catch(() => {
        // Non-fatal: updater state remains idle until pushed or next launch
      });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const fetchWebUpdateStatus = useCallback(
    async (force: boolean, signal?: AbortSignal): Promise<void> => {
      if (typeof fetch !== 'function') return;
      const url = force ? '/api/v1/system/update-status?force=1' : '/api/v1/system/update-status';
      try {
        const res = await fetch(url, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
          signal,
        });
        if (!res.ok) return;
        const json: unknown = await res.json();
        const status = parseSystemUpdateStatus(json);
        if (!status) return;

        if (initialServerVersionRef.current === null) {
          initialServerVersionRef.current = status.currentVersion;
        } else if (status.currentVersion !== initialServerVersionRef.current) {
          setWebUpdate({
            status: 'bundle-stale',
            previousVersion: initialServerVersionRef.current,
            version: status.currentVersion,
          });
          return;
        }

        if (status.updateAvailable && status.latestVersion) {
          setWebUpdate({
            status: 'web-available',
            currentVersion: status.currentVersion,
            version: status.latestVersion,
            releaseName: status.releaseName,
            releaseUrl: sanitizeSafeReleaseUrl(status.releaseUrl),
            releaseDate: status.releaseDate,
            releaseNotesSummary: status.releaseNotesSummary,
          });
        } else {
          setWebUpdate({ status: 'idle' });
        }
      } catch {
        // Non-fatal network / abort / offline error
      }
    },
    [],
  );

  // Browser / web periodic update check (10s after mount, then every 60m)
  const shouldRunWebCheck = enableWebCheck !== undefined ? enableWebCheck : !isSimServer;
  useEffect(() => {
    if (getDesktopUpdateBridge() !== null) return;
    if (!shouldRunWebCheck) return;

    let active = true;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    const abortController = new AbortController();

    const runCheck = () => {
      if (!active) return;
      void fetchWebUpdateStatus(false, abortController.signal);
    };

    const initialTimer = setTimeout(() => {
      runCheck();
      if (!active) return;
      pollInterval = setInterval(runCheck, WEB_UPDATE_POLL_INTERVAL_MS);
    }, WEB_UPDATE_INITIAL_DELAY_MS);

    return () => {
      active = false;
      clearTimeout(initialTimer);
      if (pollInterval !== null) {
        clearInterval(pollInterval);
      }
      abortController.abort();
    };
  }, [shouldRunWebCheck, fetchWebUpdateStatus]);

  const checkForUpdates = useCallback(async () => {
    if (checkInFlightRef.current) return;
    checkInFlightRef.current = true;
    setChecking(true);
    setDismissedVersion(null);
    try {
      const bridge = getDesktopUpdateBridge();
      if (bridge) {
        await bridge.checkForUpdates?.();
      } else {
        await fetchWebUpdateStatus(true);
      }
    } catch {
      // Non-fatal manual check failure
    } finally {
      checkInFlightRef.current = false;
      setChecking(false);
    }
  }, [fetchWebUpdateStatus]);

  const restartToUpdate = useCallback(async () => {
    if (restartInFlightRef.current) return;
    const bridge = getDesktopUpdateBridge();
    if (!bridge || !bridge.restartToUpdate) return;
    if (state.status !== 'downloaded' || state.installing) return;

    restartInFlightRef.current = true;
    setDismissedVersion(null);
    setState((cur) =>
      cur.status === 'downloaded' ? { ...cur, installing: true, error: null } : cur,
    );

    try {
      const rawResult = await bridge.restartToUpdate();
      const result = parseRestartToUpdateResult(rawResult);
      if (!result.ok) {
        restartInFlightRef.current = false;
        setState((cur) =>
          cur.status === 'downloaded'
            ? { ...cur, installing: false, error: result.error }
            : cur,
        );
      }
    } catch (err) {
      restartInFlightRef.current = false;
      const message =
        err instanceof Error && err.message.trim()
          ? err.message.trim().slice(0, 240)
          : 'Could not restart to apply the update.';
      setState((cur) =>
        cur.status === 'downloaded'
          ? { ...cur, installing: false, error: message }
          : cur,
      );
    }
  }, [state]);

  const reloadPage = useCallback(() => {
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  }, []);

  const activeState: UnifiedUpdateState = state.status !== 'idle' ? state : webUpdate;

  const dismiss = useCallback(() => {
    if (state.status === 'downloaded') {
      if (state.installing) return;
      setDismissedVersion(state.version);
      if (state.error !== null) {
        setState((cur) => (cur.status === 'downloaded' ? { ...cur, error: null } : cur));
      }
      return;
    }
    if (state.status === 'downloading') {
      setDismissedVersion(state.version);
      return;
    }
    if (webUpdate.status === 'web-available' || webUpdate.status === 'bundle-stale') {
      setDismissedVersion(webUpdate.version);
    }
  }, [state, webUpdate]);

  return {
    state,
    webUpdate,
    visible: shouldShowDesktopUpdateBanner(activeState, dismissedVersion),
    checking,
    checkForUpdates,
    restartToUpdate,
    reloadPage,
    dismiss,
    hasPendingUpdate: activeState.status !== 'idle',
  };
}
