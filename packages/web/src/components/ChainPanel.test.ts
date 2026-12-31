import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_RISK_POLICY,
  type CockpitSnapshot,
} from '@better-robinhood/shared';
import { describe, expect, it, vi } from 'vitest';
import { ChainPanel, computeChainDirectFireState } from './ChainPanel.js';

const dir = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(dir, 'ChainPanel.tsx'), 'utf8');

type SnapshotAccount = CockpitSnapshot['accounts'][number];

const PRIMARY_RO: SnapshotAccount = {
  accountNumber: 'ACCT-PRIMARY',
  type: 'margin',
  brokerageAccountType: 'individual',
  agenticAllowed: false,
  optionLevel: 'level_3',
  state: 'active',
  dayTradeCount: 0,
};

const AGENTIC_ACCT: SnapshotAccount = {
  accountNumber: 'ACCT-AGENTIC',
  type: 'margin',
  brokerageAccountType: 'individual',
  agenticAllowed: true,
  optionLevel: 'level_3',
  state: 'active',
  dayTradeCount: 0,
};

function makeSnapshot(activeAccountNumber: string): CockpitSnapshot {
  return {
    snapshotSeq: 1,
    serverNowMs: 2_000,
    isSimServer: true,
    transportState: 'READY',
    transportMessage: null,
    rateLimitedUntilMs: null,
    marketSession: 'REGULAR_OPEN',
    marketSessionLabel: 'Regular',
    lastPollSuccessMs: 2_000,
    lastQuotePollSuccessMs: 2_000,
    policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
    effectiveCaps: {
      maxOrderNotionalCents: 250_000,
      maxDailyOpenNotionalCents: 1_000_000,
      maxContractsPerOrder: 25,
      source: 'ACCOUNT_PCT',
      basisNetLiqCents: 1_000_000,
      basisOptionsBpCents: 500_000,
    },
    accounts: [PRIMARY_RO, AGENTIC_ACCT],
    activeAccountNumber,
    portfolio: null,
    portfolioSparkline: [],
    optionPositions: [],
    equityPositions: [],
    brokerOrders: [],
    equityOrders: [],
    localOrders: [],
    dailyOpenNotionalUsedCents: 0,
    priceTriggers: [],
    activeChain: {
      symbol: 'SPY',
      chainId: 'chain-spy',
      underlyingPriceSubCents: 6_000_000,
      underlyingChangePct: 0.25,
      underlyingSparkline: [],
      expirations: ['2026-12-18'],
      selectedExpiration: '2026-12-18',
      strikes: [],
      asOfMs: 2_000,
    },
    underlyingQuotes: { SPY: 6_000_000 },
    marketPulse: [],
  };
}

describe('[P1-W1 ChainPanel] Direct Fire gating on tradable Agentic account', () => {
  it('blocks Direct Fire on Read-Only Primary account even when LIVE + ARMED_ONE_CLICK + directFireEnabled', () => {
    const roState = computeChainDirectFireState({
      snapshot: makeSnapshot('ACCT-PRIMARY'),
      isLiveMode: true,
      safetyMode: 'ARMED_ONE_CLICK',
      directFireEnabled: true,
    });
    expect(roState).toEqual({
      isAccountTradable: false,
      canArmDirectFire: false,
      effectiveDirectFire: false,
    });

    const agenticState = computeChainDirectFireState({
      snapshot: makeSnapshot('ACCT-AGENTIC'),
      isLiveMode: true,
      safetyMode: 'ARMED_ONE_CLICK',
      directFireEnabled: true,
    });
    expect(agenticState).toEqual({
      isAccountTradable: true,
      canArmDirectFire: true,
      effectiveDirectFire: true,
    });

    const safeState = computeChainDirectFireState({
      snapshot: makeSnapshot('ACCT-AGENTIC'),
      isLiveMode: true,
      safetyMode: 'SAFE',
      directFireEnabled: true,
    });
    expect(safeState.canArmDirectFire).toBe(false);
    expect(safeState.effectiveDirectFire).toBe(false);

    const nullSnapState = computeChainDirectFireState({
      snapshot: null,
      isLiveMode: true,
      safetyMode: 'ARMED_HOLD',
      directFireEnabled: true,
    });
    expect(nullSnapState.canArmDirectFire).toBe(false);
    expect(nullSnapState.effectiveDirectFire).toBe(false);
  });

  it('renders Direct Fire disabled with read-only tooltip on Primary account and enabled on Agentic account', () => {
    const commonProps = {
      safetyMode: 'ARMED_ONE_CLICK' as const,
      isFrozenQuotes: false,
      isLiveMode: true,
      isChainLoading: false,
      directFireEnabled: true,
      selectedQuote: null,
      focusedStrikeIndex: 0,
      strikeRadius: 12 as const,
      onSelectExpiration: vi.fn(),
      onChangeStrikeRadius: vi.fn(),
      onToggleDirectFire: vi.fn(),
      onFocusStrikeIndex: vi.fn(),
      onSelectContract: vi.fn(),
      onDirectLadderOrder: vi.fn(),
    };

    const roHtml = renderToStaticMarkup(
      React.createElement(ChainPanel, {
        ...commonProps,
        snapshot: makeSnapshot('ACCT-PRIMARY'),
      }),
    );
    expect(roHtml).toContain(
      'Active account is read-only — switch to an Agentic account to enable Direct Fire',
    );
    expect(roHtml).not.toContain('Direct Fire ACTIVE');

    const agenticHtml = renderToStaticMarkup(
      React.createElement(ChainPanel, {
        ...commonProps,
        snapshot: makeSnapshot('ACCT-AGENTIC'),
      }),
    );
    expect(agenticHtml).toContain('Direct Fire ACTIVE');
  });

  it('compares ps.accounts === ns.accounts in React.memo comparator', () => {
    expect(source).toContain('ps.accounts === ns.accounts &&');
  });
});
