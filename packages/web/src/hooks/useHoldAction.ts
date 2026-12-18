import { useCallback, useEffect, useRef, useState } from 'react';

export type ExecutionSafetyMode = 'SAFE' | 'ARMED_HOLD' | 'ARMED_ONE_CLICK';

export interface UseHoldActionOptions {
  mode: ExecutionSafetyMode;
  disabled?: boolean;
  /** Forces Hold 160ms (when ARMED) or 2-step Confirm (when SAFE) even if ARMED_ONE_CLICK is enabled */
  requireHoldEvenWhenOneClick?: boolean;
  holdDurationMs?: number;
  confirmTimeoutMs?: number;
  antiBounceMs?: number;
  onExecute: () => void | Promise<void>;
  onActiveChange?: (active: boolean) => void;
  /** Fired immediately on pointerDown or keyboard arm start to pre-warm quotes */
  onWarmStart?: () => void;
}

export interface UseHoldActionResult {
  effectiveMode: ExecutionSafetyMode;
  isHolding: boolean;
  isExecuting: boolean;
  holdDurationMs: number;
  isConfirming: boolean;
  confirmRemainingSec: number;
  confirmLocked: boolean; // true during anti-bounce window
  cancel: () => void;
  handlers: {
    onPointerDown: (e: React.PointerEvent) => void;
    onPointerUp: () => void;
    onPointerLeave: () => void;
    onPointerCancel: () => void;
    onBlur: () => void;
    onClick: (e: React.MouseEvent) => void;
    onKeyDown: (e: React.KeyboardEvent) => void;
    onKeyUp: (e: React.KeyboardEvent) => void;
  };
}

export function useHoldAction(options: UseHoldActionOptions): UseHoldActionResult {
  const {
    mode,
    disabled = false,
    requireHoldEvenWhenOneClick = false,
    holdDurationMs = 160,
    confirmTimeoutMs = 10_000,
    antiBounceMs = 180,
    onExecute,
    onActiveChange,
    onWarmStart,
  } = options;

  const effectiveMode: ExecutionSafetyMode =
    mode === 'ARMED_ONE_CLICK' && requireHoldEvenWhenOneClick ? 'ARMED_HOLD' : mode;

  const [isHolding, setIsHolding] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [confirmRemainingSec, setConfirmRemainingSec] = useState(Math.ceil(confirmTimeoutMs / 1000));
  const [confirmLocked, setConfirmLocked] = useState(false);

  const mountedRef = useRef(true);
  const isHoldingRef = useRef(false);
  const holdFiredRef = useRef(false);
  const inFlightRef = useRef(false);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmStartRef = useRef<number>(0);
  const confirmTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const antiBounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onExecuteRef = useRef(onExecute);
  onExecuteRef.current = onExecute;

  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;
  const onWarmStartRef = useRef(onWarmStart);
  onWarmStartRef.current = onWarmStart;
  const lastReportedActiveRef = useRef(false);

  const clearHold = useCallback(() => {
    if (holdTimerRef.current !== null) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    isHoldingRef.current = false;
    holdFiredRef.current = false;
    setIsHolding(false);
  }, []);

  const clearConfirm = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      clearInterval(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    if (antiBounceTimerRef.current !== null) {
      clearTimeout(antiBounceTimerRef.current);
      antiBounceTimerRef.current = null;
    }
    setIsConfirming(false);
    setConfirmLocked(false);
    setConfirmRemainingSec(Math.ceil(confirmTimeoutMs / 1000));
  }, [confirmTimeoutMs]);

  const cancel = useCallback(() => {
    clearHold();
    clearConfirm();
  }, [clearConfirm, clearHold]);

  const runExecute = useCallback(() => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setIsExecuting(true);
    Promise.resolve()
      .then(() => onExecuteRef.current())
      .catch(() => {
        // Callers handle/toast their own domain errors
      })
      .finally(() => {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setIsExecuting(false);
        }
      });
  }, []);

  // Edge-triggered onActiveChange: fires ONLY when active state transitions or on unmount cleanup
  const isActive = isHolding || isConfirming;
  useEffect(() => {
    if (lastReportedActiveRef.current !== isActive) {
      lastReportedActiveRef.current = isActive;
      onActiveChangeRef.current?.(isActive);
    }
  }, [isActive]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current);
      if (confirmTimerRef.current !== null) clearInterval(confirmTimerRef.current);
      if (antiBounceTimerRef.current !== null) clearTimeout(antiBounceTimerRef.current);
      if (lastReportedActiveRef.current) {
        lastReportedActiveRef.current = false;
        onActiveChangeRef.current?.(false);
      }
    };
  }, []);

  useEffect(() => {
    if (disabled) {
      cancel();
    }
  }, [disabled, cancel]);

  // Cancel active hold/confirmation when safety mode shifts
  useEffect(() => {
    cancel();
  }, [effectiveMode, cancel]);

  useEffect(() => {
    if (!isConfirming && !isHolding) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        cancel();
      }
    };
    const onModKeyUp = (e: KeyboardEvent) => {
      if (isHoldingRef.current && (e.key === 'Meta' || e.key === 'Control')) {
        clearHold();
      }
    };
    const onWindowBlur = () => {
      if (isHoldingRef.current) {
        clearHold();
      }
    };
    window.addEventListener('keydown', onEsc);
    window.addEventListener('keyup', onModKeyUp);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('keydown', onEsc);
      window.removeEventListener('keyup', onModKeyUp);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [isConfirming, isHolding, cancel, clearHold]);

  const startHold = useCallback(() => {
    if (disabled || inFlightRef.current || effectiveMode !== 'ARMED_HOLD') return;
    clearHold();
    isHoldingRef.current = true;
    holdFiredRef.current = false;
    setIsHolding(true);

    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      if (!isHoldingRef.current) return;
      isHoldingRef.current = false;
      holdFiredRef.current = true;
      setIsHolding(false);
      runExecute();
    }, holdDurationMs);
  }, [disabled, effectiveMode, clearHold, holdDurationMs, runExecute]);

  const enterConfirm = useCallback(() => {
    clearConfirm();
    confirmStartRef.current = Date.now();
    setIsConfirming(true);
    setConfirmLocked(true);
    setConfirmRemainingSec(Math.ceil(confirmTimeoutMs / 1000));

    antiBounceTimerRef.current = setTimeout(() => {
      setConfirmLocked(false);
    }, antiBounceMs);

    confirmTimerRef.current = setInterval(() => {
      const elapsed = Date.now() - confirmStartRef.current;
      const remMs = confirmTimeoutMs - elapsed;
      if (remMs <= 0) {
        clearConfirm();
      } else {
        setConfirmRemainingSec(Math.ceil(remMs / 1000));
      }
    }, 1_000);
  }, [antiBounceMs, clearConfirm, confirmTimeoutMs]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (disabled || inFlightRef.current || e.button !== 0) return;
      onWarmStartRef.current?.();
      if (effectiveMode === 'ARMED_HOLD') {
        e.preventDefault();
        startHold();
      }
    },
    [disabled, effectiveMode, startHold],
  );

  const onPointerUp = useCallback(() => {
    if (effectiveMode === 'ARMED_HOLD' && isHoldingRef.current && !holdFiredRef.current) {
      clearHold();
    }
  }, [effectiveMode, clearHold]);

  const onPointerLeave = useCallback(() => {
    if (effectiveMode === 'ARMED_HOLD' && isHoldingRef.current) {
      clearHold();
    }
  }, [effectiveMode, clearHold]);

  const onPointerCancel = useCallback(() => {
    if (effectiveMode === 'ARMED_HOLD' && isHoldingRef.current) {
      clearHold();
    }
  }, [effectiveMode, clearHold]);

  const onBlur = useCallback(() => {
    if (isHoldingRef.current) {
      clearHold();
    }
  }, [clearHold]);

  const onClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (disabled || inFlightRef.current) return;
      if (effectiveMode === 'ARMED_HOLD') {
        // Handled purely by pointer/key hold
        return;
      }
      if (effectiveMode === 'ARMED_ONE_CLICK') {
        runExecute();
        return;
      }
      // SAFE 2-step confirm with anti-bounce window
      if (!isConfirming) {
        enterConfirm();
        return;
      }
      if (confirmLocked || Date.now() - confirmStartRef.current < antiBounceMs) {
        return;
      }
      clearConfirm();
      runExecute();
    },
    [
      disabled,
      effectiveMode,
      isConfirming,
      confirmLocked,
      antiBounceMs,
      enterConfirm,
      clearConfirm,
      runExecute,
    ],
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (disabled || inFlightRef.current) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
        onWarmStartRef.current?.();
      }
      if (effectiveMode === 'ARMED_HOLD' && (e.key === ' ' || e.key === 'Enter')) {
        e.preventDefault();
        if (!e.repeat && !isHoldingRef.current) {
          startHold();
        }
      }
    },
    [disabled, effectiveMode, startHold],
  );

  const onKeyUp = useCallback(
    (e: React.KeyboardEvent) => {
      if (
        effectiveMode === 'ARMED_HOLD' &&
        (e.key === ' ' || e.key === 'Enter' || e.key === 'Meta' || e.key === 'Control')
      ) {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
        }
        if (isHoldingRef.current) {
          clearHold();
        }
      }
    },
    [effectiveMode, clearHold],
  );

  return {
    effectiveMode,
    isHolding,
    isExecuting,
    holdDurationMs,
    isConfirming,
    confirmRemainingSec,
    confirmLocked,
    cancel,
    handlers: {
      onPointerDown,
      onPointerUp,
      onPointerLeave,
      onPointerCancel,
      onBlur,
      onClick,
      onKeyDown,
      onKeyUp,
    },
  };
}
