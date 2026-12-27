import type { CockpitSnapshot } from '@better-robinhood/shared';
import type { WsConnectionStatus } from '../hooks/useCockpitWebSocket';

export interface BootStage {
  num: string;
  label: string;
  done: boolean;
}

export interface BootReadiness {
  ready: boolean;
  needsBrokerAuth: boolean;
  progressPct: number;
  statusText: string;
  stages: readonly BootStage[];
}

export interface BootReadinessInput {
  authState: 'loading' | 'authenticated' | 'unauthorized';
  snapshot: CockpitSnapshot | null;
  wsStatus: WsConnectionStatus;
  workspaceView: string;
  initialChartReady: boolean;
}

/**
 * Pure boot-hydration state machine for BootSplash.
 * Keeps the initial loader and graphics visible until the local engine, Robinhood MCP,
 * accounts/portfolio, active option chain, live WebSocket stream, and initial Desk chart
 * have all finished hydrating in the background (while immediately yielding when broker
 * OAuth sign-in is required so the user is never blocked from authenticating).
 */
export function computeBootReadiness(input: BootReadinessInput): BootReadiness {
  const { authState, snapshot, wsStatus, workspaceView, initialChartReady } = input;

  const engineReady = authState === 'authenticated' && snapshot !== null;
  const needsBrokerAuth = engineReady && snapshot.transportState === 'AUTH_REQUIRED';
  const mcpReady = engineReady && (snapshot.transportState === 'READY' || needsBrokerAuth);

  const accountsReady =
    mcpReady && !needsBrokerAuth && snapshot.accounts.length > 0 && snapshot.portfolio !== null;
  const chainReady =
    mcpReady &&
    !needsBrokerAuth &&
    snapshot.activeChain !== null &&
    snapshot.activeChain.strikes.length > 0;
  const wsReady = wsStatus === 'open';
  const dataReady = accountsReady && chainReady && wsReady;

  const chartRequired = workspaceView === 'desk';
  const chartReady = needsBrokerAuth || !chartRequired || initialChartReady;

  const ready = needsBrokerAuth || (engineReady && mcpReady && dataReady && chartReady);

  let progressPct = 14;
  if (ready) {
    progressPct = 100;
  } else {
    if (engineReady) progressPct += 18;
    if (mcpReady) progressPct += 18;
    if (accountsReady) progressPct += 14;
    if (chainReady) progressPct += 14;
    if (wsReady) progressPct += 10;
    if (chartRequired && initialChartReady) progressPct += 8;
  }

  let statusText = 'Connecting to local engine…';
  if (needsBrokerAuth) {
    statusText = 'Robinhood sign-in required';
  } else if (ready) {
    statusText = 'Cockpit ready';
  } else if (!engineReady) {
    statusText = 'Connecting to local engine…';
  } else if (!mcpReady) {
    statusText = 'Connecting to Robinhood MCP…';
  } else if (!accountsReady) {
    statusText = 'Hydrating accounts & portfolio…';
  } else if (!chainReady) {
    statusText = 'Loading option chain & quotes…';
  } else if (!wsReady) {
    statusText = 'Establishing live telemetry stream…';
  } else if (!chartReady) {
    statusText = 'Loading live charts…';
  }

  return {
    ready,
    needsBrokerAuth,
    progressPct,
    statusText,
    stages: [
      { num: '01', label: 'LOCAL ENGINE', done: engineReady },
      { num: '02', label: 'ROBINHOOD MCP', done: mcpReady },
      { num: '03', label: 'CHAIN & ACCOUNTS', done: needsBrokerAuth || dataReady },
      { num: '04', label: 'LIVE CHARTS', done: ready || (dataReady && chartReady) },
    ],
  };
}
