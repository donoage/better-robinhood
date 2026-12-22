import type { ChainSnapshot, TransportState } from '@better-robinhood/shared';

export interface ActiveChainRadiusState {
  symbol: string;
  expiration: string;
  radius: number;
}

/**
 * Determines whether an incoming WS `ChainSnapshot` satisfies the radius requested by
 * an in-flight `loadChain` call without allowing an older smaller-radius WS broadcast
 * to poison an expanded SWR cache slot.
 */
export function isIncomingChainRadiusSatisfied(params: {
  incChain: Pick<ChainSnapshot, 'symbol' | 'selectedExpiration' | 'strikes' | 'strikeRadius'> | null;
  inFlightSymbol: string;
  inFlightRadius: number;
  activeChainRadius: ActiveChainRadiusState | null;
  normalizeSymbol: (sym: string | null | undefined) => string;
}): boolean {
  const { incChain, inFlightSymbol, inFlightRadius, activeChainRadius, normalizeSymbol } = params;
  if (!incChain) return false;
  if (typeof incChain.strikeRadius === 'number') {
    return incChain.strikeRadius >= inFlightRadius;
  }
  const normTarget = normalizeSymbol(inFlightSymbol);
  const matchesTrackedRadius =
    activeChainRadius?.symbol === normTarget &&
    activeChainRadius?.expiration === incChain.selectedExpiration;
  if (inFlightRadius < 50) {
    return (
      incChain.strikes.length >= inFlightRadius * 2 + 1 ||
      (matchesTrackedRadius && activeChainRadius.radius >= inFlightRadius)
    );
  }
  return Boolean(matchesTrackedRadius && activeChainRadius.radius === 50);
}

export type ChainLoadFailureAction =
  | { kind: 'wait_for_transport_ready' }
  | { kind: 'retry_after_delay'; delayMs: number; queueForTransportReady: boolean }
  | { kind: 'exhausted_silent_clear' }
  | { kind: 'fatal_error' };

/**
 * Pure retry/cleanup state machine for `loadChain` catch handling on 409/503 errors.
 * Guarantees exhausted retries NEVER leave `inFlightChainTargetRef` / `isChainLoading` stuck.
 */
export function decideChainLoadFailureAction(params: {
  status?: number;
  code?: string;
  transportState: TransportState | null | undefined;
  retryCount: number;
}): ChainLoadFailureAction {
  const { status, code, transportState, retryCount } = params;
  const isTransport503 = status === 503 || code === 'TRANSPORT_NOT_READY';
  if (isTransport503) {
    const isReadyNow = transportState === 'READY';
    if (!isReadyNow) {
      return { kind: 'wait_for_transport_ready' };
    }
    if (retryCount < 1) {
      return { kind: 'retry_after_delay', delayMs: 250, queueForTransportReady: true };
    }
    return { kind: 'exhausted_silent_clear' };
  }
  const isSuperseded409 = status === 409 || code === 'REQUEST_ABORTED';
  if (isSuperseded409) {
    if (retryCount < 1) {
      return { kind: 'retry_after_delay', delayMs: 150, queueForTransportReady: false };
    }
    return { kind: 'exhausted_silent_clear' };
  }
  return { kind: 'fatal_error' };
}

export type RateLimitRecoveryAction =
  | { kind: 'noop' }
  | { kind: 'trigger_now' }
  | { kind: 'schedule'; delayMs: number };

/**
 * Determines whether a `rateLimitedUntilMs` state transition should immediately trigger
 * recovery (including when the server clears `rateLimitedUntilMs` from `> 0` to `null`/`0`),
 * schedule a post-cooldown retry timer, or do nothing.
 */
export function decideRateLimitRecoveryAction(params: {
  prevUntilMs: number;
  nextUntilMs: number;
  nowMs: number;
  graceMs?: number;
}): RateLimitRecoveryAction {
  const { prevUntilMs, nextUntilMs, nowMs, graceMs = 150 } = params;
  if (nextUntilMs <= 0) {
    return prevUntilMs > 0 ? { kind: 'trigger_now' } : { kind: 'noop' };
  }
  const remainingMs = nextUntilMs - nowMs;
  if (remainingMs <= 0) {
    return { kind: 'trigger_now' };
  }
  return { kind: 'schedule', delayMs: remainingMs + graceMs };
}
