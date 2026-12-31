import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_RISK_POLICY,
  PENNY_MIN_TICKS,
  type CockpitSnapshot,
  type OptionContractQuote,
  type OptionPosition,
} from '@better-robinhood/shared';
import { describe, expect, it, vi } from 'vitest';
import { PRIVACY_MASK_QTY, PrivacyModeProvider } from '../state/privacyMode.js';
import { QuickTicket } from './QuickTicket.js';

function makeQuote(): OptionContractQuote {
  return {
    optionId: 'opt-spy-600c',
    chainId: 'chain-spy',
    symbol: 'SPY',
    expirationDate: '2026-12-18',
    strikeSubCents: 6_000_000,
    optionType: 'call',
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents: 24_900,
    askSubCents: 25_100,
    markSubCents: 25_000,
    lastTradeSubCents: 25_000,
    priorCloseSubCents: 24_000,
    bidSize: 50,
    askSize: 50,
    volume: 1_000,
    openInterest: 5_000,
    delta: 0.5,
    gamma: 0.02,
    theta: -0.05,
    vega: 0.1,
    impliedVolatility: 0.2,
    quoteAsOfMs: 2_000,
  };
}

function makePosition(qty = 120): OptionPosition {
  return {
    optionId: 'opt-spy-600c',
    chainId: 'chain-spy',
    accountNumber: 'ACCT-1',
    symbol: 'SPY',
    expirationDate: '2026-12-18',
    dte: 1,
    strikeSubCents: 6_000_000,
    optionType: 'call',
    positionType: 'long',
    quantity: qty,
    availableQty: qty,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingExerciseQty: 0,
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    averageCostPerShareSubCents: 20_000,
    bidSubCents: 24_900,
    askSubCents: 25_100,
    markSubCents: 25_000,
    lastTradeSubCents: 25_000,
    priorCloseSubCents: 24_000,
    marketValueCents: qty * 25_000,
    unrealizedPnlCents: qty * 5_000,
    unrealizedPnlPct: 25,
    delta: 0.5,
    gamma: 0.02,
    theta: -0.05,
    vega: 0.1,
    impliedVolatility: 0.2,
    openInterest: 5_000,
    volume: 1_000,
    quoteAsOfMs: 2_000,
    tradable: true,
  };
}

function makeSnapshot(maxContractsPerOrder = 25): CockpitSnapshot {
  return {
    snapshotSeq: 1,
    serverNowMs: Date.UTC(2026, 6, 15, 15, 0, 0), // 11:00 EDT (RTH)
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
      maxOrderNotionalCents: 50_000_000,
      maxDailyOpenNotionalCents: 100_000_000,
      maxContractsPerOrder,
      source: 'FIXED',
      basisNetLiqCents: 100_000_000,
      basisOptionsBpCents: 50_000_000,
    },
    accounts: [
      {
        accountNumber: 'ACCT-1',
        type: 'margin',
        brokerageAccountType: 'individual',
        agenticAllowed: true,
        optionLevel: 'level_3',
        state: 'active',
        dayTradeCount: 0,
      },
    ],
    activeAccountNumber: 'ACCT-1',
    portfolio: {
      accountNumber: 'ACCT-1',
      totalValueCents: 100_000_000,
      cashCents: 50_000_000,
      optionsBuyingPowerCents: 50_000_000,
      buyingPowerCents: 50_000_000,
      optionsValueCents: 3_000_000,
      equityValueCents: 0,
      dayPnlCents: 50_000,
      dayPnlPct: 0.5,
      asOfMs: 2_000,
    },
    portfolioSparkline: [],
    optionPositions: [makePosition(120)],
    equityPositions: [],
    brokerOrders: [],
    equityOrders: [],
    localOrders: [],
    dailyOpenNotionalUsedCents: 0,
    priceTriggers: [],
    activeChain: null,
    underlyingQuotes: { SPY: 6_000_000 },
    marketPulse: [],
  };
}

function renderQuickTicket(opts: {
  privacyMode: boolean;
  action: 'BTO' | 'STC';
  orderType: 'smart_chase' | 'limit' | 'market';
  quantity: number;
  maxContractsPerOrder?: number;
}): string {
  const ticketEl = React.createElement(QuickTicket, {
    snapshot: makeSnapshot(opts.maxContractsPerOrder ?? 25),
    quote: makeQuote(),
    siblingQuote: null,
    underlyingPriceSubCents: 6_000_000,
    position: makePosition(120),
    action: opts.action,
    orderType: opts.orderType,
    limitPriceSubCents: 25_000,
    quantity: opts.quantity,
    safetyMode: 'SAFE',
    isFrozenQuotes: false,
    isLiveMode: true,
    onChangeAction: vi.fn(),
    onChangeOrderType: vi.fn(),
    onChangeLimitPrice: vi.fn(),
    onChangeQuantity: vi.fn(),
    onFlipCallPut: vi.fn(),
    onSubmitOrder: vi.fn(),
    onWalkOrder: vi.fn(),
    onCancelOrder: vi.fn(),
    onToggleTradingMode: vi.fn(),
  });
  return renderToStaticMarkup(
    React.createElement(PrivacyModeProvider, { value: opts.privacyMode, children: ticketEl }),
  );
}

describe('[P1-W9] QuickTicket Privacy Mode masking', () => {
  it('masks Contracts input, primary CTA, and secondary MKT tooltip for STC close quantity when privacyMode is on', () => {
    const html = renderQuickTicket({
      privacyMode: true,
      action: 'STC',
      orderType: 'smart_chase',
      quantity: 120,
    });

    expect(html).toContain(`value="${PRIVACY_MASK_QTY}"`);
    expect(html).toContain(`SMART SELL ${PRIVACY_MASK_QTY}× SPY`);
    expect(html).toContain(`Override with an immediate Market sell order for ${PRIVACY_MASK_QTY}× SPY`);
    expect(html).not.toContain('120×');
    expect(html).not.toContain('value="120"');
    expect(html).not.toContain('for 120');
  });

  it('masks maxContractsPerOrder guardrail copy and secondary SMART tooltip in privacyMode', () => {
    const html = renderQuickTicket({
      privacyMode: true,
      action: 'BTO',
      orderType: 'market',
      quantity: 120,
      maxContractsPerOrder: 37,
    });

    expect(html).toContain(`Exceeds max contracts per order (${PRIVACY_MASK_QTY})`);
    expect(html).toContain(`MKT BUY ${PRIVACY_MASK_QTY}× SPY`);
    expect(html).not.toContain('Exceeds max contracts per order (37)');
    expect(html).not.toContain('120×');
    expect(html).not.toContain('value="120"');

    // When within cap, secondary SMART override tooltip also masks quantity
    const withinCapHtml = renderQuickTicket({
      privacyMode: true,
      action: 'BTO',
      orderType: 'market',
      quantity: 19,
      maxContractsPerOrder: 37,
    });
    expect(withinCapHtml).toContain(
      `Override with a SMART Auto-Walk buy order for ${PRIVACY_MASK_QTY}× SPY`,
    );
    expect(withinCapHtml).not.toContain('19×');
    expect(withinCapHtml).not.toContain('value="19"');
  });

  it('renders unmasked quantities and caps when privacyMode is off', () => {
    const html = renderQuickTicket({
      privacyMode: false,
      action: 'BTO',
      orderType: 'smart_chase',
      quantity: 120,
      maxContractsPerOrder: 37,
    });

    expect(html).toContain('value="120"');
    expect(html).toContain('SMART BUY 120× SPY');
    expect(html).toContain('Exceeds max contracts per order (37)');
  });
});
