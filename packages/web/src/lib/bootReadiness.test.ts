import type { CockpitSnapshot } from '@better-robinhood/shared';
import { describe, expect, it } from 'vitest';
import { computeBootReadiness } from './bootReadiness';

function makeSnapshot(overrides: Partial<CockpitSnapshot> = {}): CockpitSnapshot {
  return {
    snapshotSeq: 1,
    serverNowMs: 1_700_000_000_000,
    lastPollSuccessMs: 1_700_000_000_000,
    isSimServer: true,
    transportState: 'READY',
    transportMessage: null,
    rateLimitedUntilMs: null,
    marketSession: 'REGULAR',
    marketSessionLabel: 'Regular Hours',
    policy: {
      mode: 'READ_ONLY',
      maxOrderNotionalCents: 500_000,
      maxDailyOpenNotionalCents: 2_000_000,
      maxContractsPerOrder: 10,
      maxSpreadBps: 1500,
      staleQuoteWarningMs: 5_000,
      frozenQuoteBlockMs: 30_000,
      collarPct: 5,
      allowShortOptions: false,
      allowExtendedHoursEquities: true,
      allowOvernight24hEquities: true,
      capMode: 'FIXED',
      accountPctCap: 10,
    },
    effectiveCaps: {
      maxOrderNotionalCents: 500_000,
      maxDailyOpenNotionalCents: 2_000_000,
      maxContractsPerOrder: 10,
      source: 'FIXED',
      basisNetLiqCents: 10_000_000,
      basisOptionsBpCents: 5_000_000,
    },
    accounts: [
      {
        accountNumber: 'ACCT-1',
        accountType: 'margin',
        nickname: 'Main',
        agenticAllowed: true,
      },
    ],
    activeAccountNumber: 'ACCT-1',
    portfolio: {
      equityCents: 10_000_000,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
    },
    portfolioSparkline: [],
    optionPositions: [],
    equityPositions: [],
    brokerOrders: [],
    equityOrders: [],
    localOrders: [],
    activeChain: {
      symbol: 'SPY',
      underlyingPriceSubCents: 500_0000,
      underlyingChangeSubCents: 0,
      underlyingChangePct: 0,
      expirations: ['2026-12-31'],
      selectedExpiration: '2026-12-31',
      strikes: [
        {
          strikeSubCents: 500_0000,
          call: null,
          put: null,
        },
      ],
      updatedAtMs: 1_700_000_000_000,
    },
    dailyOpenNotionalUsedCents: 0,
    priceTriggers: [],
    underlyingQuotes: {},
    ...overrides,
  } as CockpitSnapshot;
}

describe('computeBootReadiness', () => {
  it('stays not ready while local auth or snapshot is still loading', () => {
    const r = computeBootReadiness({
      authState: 'loading',
      snapshot: null,
      wsStatus: 'connecting',
      workspaceView: 'desk',
      initialChartReady: false,
    });
    expect(r.ready).toBe(false);
    expect(r.progressPct).toBe(14);
    expect(r.stages.every((s) => !s.done)).toBe(true);
  });

  it('yields immediately when Robinhood MCP reports AUTH_REQUIRED so OAuth is never blocked', () => {
    const r = computeBootReadiness({
      authState: 'authenticated',
      snapshot: makeSnapshot({
        transportState: 'AUTH_REQUIRED',
        accounts: [],
        portfolio: null,
        activeChain: null,
      }),
      wsStatus: 'connecting',
      workspaceView: 'desk',
      initialChartReady: false,
    });
    expect(r.needsBrokerAuth).toBe(true);
    expect(r.ready).toBe(true);
    expect(r.progressPct).toBe(100);
  });

  it('waits until accounts, active option chain, WebSocket, and Desk chart are all loaded', () => {
    const noAccounts = computeBootReadiness({
      authState: 'authenticated',
      snapshot: makeSnapshot({ accounts: [], portfolio: null, activeChain: null }),
      wsStatus: 'connecting',
      workspaceView: 'desk',
      initialChartReady: false,
    });
    expect(noAccounts.ready).toBe(false);
    expect(noAccounts.statusText).toContain('accounts');

    const noChain = computeBootReadiness({
      authState: 'authenticated',
      snapshot: makeSnapshot({ activeChain: null }),
      wsStatus: 'open',
      workspaceView: 'desk',
      initialChartReady: false,
    });
    expect(noChain.ready).toBe(false);
    expect(noChain.statusText).toContain('option chain');

    const wsStillConnecting = computeBootReadiness({
      authState: 'authenticated',
      snapshot: makeSnapshot(),
      wsStatus: 'connecting',
      workspaceView: 'desk',
      initialChartReady: true,
    });
    expect(wsStillConnecting.ready).toBe(false);
    expect(wsStillConnecting.statusText).toContain('telemetry');

    const chartStillLoading = computeBootReadiness({
      authState: 'authenticated',
      snapshot: makeSnapshot(),
      wsStatus: 'open',
      workspaceView: 'desk',
      initialChartReady: false,
    });
    expect(chartStillLoading.ready).toBe(false);
    expect(chartStillLoading.statusText).toContain('charts');

    const allReady = computeBootReadiness({
      authState: 'authenticated',
      snapshot: makeSnapshot(),
      wsStatus: 'open',
      workspaceView: 'desk',
      initialChartReady: true,
    });
    expect(allReady.ready).toBe(true);
    expect(allReady.progressPct).toBe(100);
    expect(allReady.stages.every((s) => s.done)).toBe(true);
  });

  it('does not block non-Desk workspaces on embedded Desk chart hydration', () => {
    const r = computeBootReadiness({
      authState: 'authenticated',
      snapshot: makeSnapshot(),
      wsStatus: 'open',
      workspaceView: 'tos',
      initialChartReady: false,
    });
    expect(r.ready).toBe(true);
    expect(r.progressPct).toBe(100);
  });
});
