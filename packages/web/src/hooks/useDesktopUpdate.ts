import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getDesktopUpdateBridge,
  parseDesktopUpdateState,
  parseRestartToUpdateResult,
  shouldShowDesktopUpdateBanner,
  type DesktopUpdateState,
} from '../lib/desktopUpdate';

export interface UseDesktopUpdateResult {
  state: DesktopUpdateState;
  visible: boolean;
  restartToUpdate: () => Promise<void>;
  dismiss: () => void;
}

export function useDesktopUpdate(): UseDesktopUpdateResult {
  const [state, setState] = useState<DesktopUpdateState>({ status: 'idle' });
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const receivedPushRef = useRef(false);
  const restartInFlightRef = useRef(false);

  useEffect(() => {
    const bridge = getDesktopUpdateBridge();
    if (!bridge || !bridge.onUpdateState || !bridge.getUpdateState) return;

    let active = true;
    receivedPushRef.current = false;

    const unsubscribe = bridge.onUpdateState((rawState) => {
      if (!active) return;
      receivedPushRef.current = true;
      const parsed = parseDesktopUpdateState(rawState);
      if (parsed.status === 'idle' || !parsed.installing) {
        restartInFlightRef.current = false;
      }
      setState(parsed);
    });

    void bridge
      .getUpdateState()
      .then((rawState) => {
        if (!active || receivedPushRef.current) return;
        setState(parseDesktopUpdateState(rawState));
      })
      .catch(() => {
        // Non-fatal: updater state remains idle until pushed or next launch
      });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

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

  const dismiss = useCallback(() => {
    if (state.status !== 'downloaded' || state.installing) return;
    setDismissedVersion(state.version);
    if (state.error !== null) {
      setState((cur) => (cur.status === 'downloaded' ? { ...cur, error: null } : cur));
    }
  }, [state]);

  return {
    state,
    visible: shouldShowDesktopUpdateBanner(state, dismissedVersion),
    restartToUpdate,
    dismiss,
  };
}
