import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CockpitSnapshot, OptionContractQuote, OptionPosition } from '@better-robinhood/shared';
import { describe, expect, it } from 'vitest';
import { safeFormatAuditTime } from '../components/ModalsAndDrawers.js';
import { getFlattenFailureReason } from '../hooks/useOrderActions.js';
import {
  formatClockTime,
  GTH_MARK_BADGE_LABEL,
  GTH_MARK_TOOLTIP_LABEL,
} from '../utils/format.js';
import {
  getEquityTicketFooterGate,
  getExecutionBoundaryBlock,
  getOptionFlattenGuard,
  isOptionOvernightStaleRth,
  partitionFlattenAllOptions,
} from './executionGuards.js';

const here = dirname(fileURLToPath(import.meta.url));
const componentsDir = resolve(here, '../components');

function makeLiveSnapshot(overrides: Partial<CockpitSnapshot> = {}): CockpitSnapshot {
  return {
    activeAccountNumber: 'ACCT-AGENTIC',
    accounts: [
      { accountNumber: 'ACCT-PRIMARY', agenticAllowed: false },
      { accountNumber: 'ACCT-AGENTIC', agenticAllowed: true },
    ],
    policy: { mode: 'LIVE' },
    optionPositions: [],
    activeChain: null,
    ...overrides,
  } as unknown as CockpitSnapshot;
}

describe('getOptionFlattenGuard', () => {
  const clean = {
    isLiveMode: true,
    tradable: true,
    isFrozenQuotes: false,
    isStaleOvernightRth: false,
    isFlattening: false,
    isStaleTransition: false,
    lockedState: null,
    hasPosition: true,
  };

  it('allows flatten when all safety gates pass', () => {
    expect(getOptionFlattenGuard(clean)).toEqual({ disabled: false });
  });

  it('blocks each individual condition with actionable copy', () => {
    expect(getOptionFlattenGuard({ ...clean, isFlattening: true })).toEqual({
      disabled: true,
      disabledTitle: 'Flatten already in progress…',
    });
    expect(getOptionFlattenGuard({ ...clean, hasPosition: false })).toEqual({
      disabled: true,
      disabledTitle: 'No open position',
    });
    expect(getOptionFlattenGuard({ ...clean, isStaleTransition: true })).toEqual({
      disabled: true,
      disabledTitle: 'Chain switching — wait for fresh quotes',
    });
    expect(getOptionFlattenGuard({ ...clean, tradable: false })).toEqual({
      disabled: true,
      disabledTitle: 'Position held in read-only Primary account',
    });
    expect(getOptionFlattenGuard({ ...clean, isLiveMode: false })).toEqual({
      disabled: true,
      disabledTitle: 'Switch to LIVE mode to place exits',
    });
    expect(getOptionFlattenGuard({ ...clean, isFrozenQuotes: true })).toEqual({
      disabled: true,
      disabledTitle: 'Quotes FROZEN — refresh before exiting',
    });
    expect(getOptionFlattenGuard({ ...clean, isStaleOvernightRth: true })).toEqual({
      disabled: true,
      disabledTitle: 'Overnight GTH quote stale (awaiting live 24/5 mark)',
    });
    expect(
      getOptionFlattenGuard({
        ...clean,
        unsupportedReason: 'Equity orders not supported on this MCP server',
      }),
    ).toEqual({
      disabled: true,
      disabledTitle: 'Equity orders not supported on this MCP server',
    });
    expect(getOptionFlattenGuard({ ...clean, lockedState: 'PENDING_REPLACE' })).toEqual({
      disabled: true,
      disabledTitle: 'Position locked (PENDING REPLACE)',
    });
  });

  it('enforces strict priority order when multiple blockers are active simultaneously', () => {
    expect(
      getOptionFlattenGuard({
        isLiveMode: false,
        tradable: false,
        isFrozenQuotes: true,
        isStaleOvernightRth: true,
        isFlattening: true,
        isStaleTransition: true,
        lockedState: 'SUBMITTING',
        hasPosition: false,
      }).disabledTitle,
    ).toBe('Flatten already in progress…');

    expect(
      getOptionFlattenGuard({
        isLiveMode: false,
        tradable: false,
        isFrozenQuotes: true,
        isStaleOvernightRth: true,
        isFlattening: false,
        isStaleTransition: true,
        lockedState: 'SUBMITTING',
        hasPosition: false,
      }).disabledTitle,
    ).toBe('No open position');

    expect(
      getOptionFlattenGuard({
        isLiveMode: false,
        tradable: false,
        isFrozenQuotes: true,
        isStaleOvernightRth: true,
        isFlattening: false,
        isStaleTransition: true,
        lockedState: 'SUBMITTING',
      }).disabledTitle,
    ).toBe('Chain switching — wait for fresh quotes');

    expect(
      getOptionFlattenGuard({
        isLiveMode: false,
        tradable: false,
        isFrozenQuotes: true,
        isStaleOvernightRth: true,
        isFlattening: false,
        lockedState: 'SUBMITTING',
      }).disabledTitle,
    ).toBe('Position held in read-only Primary account');

    expect(
      getOptionFlattenGuard({
        isLiveMode: false,
        tradable: true,
        isFrozenQuotes: true,
        isStaleOvernightRth: true,
        isFlattening: false,
        lockedState: 'SUBMITTING',
      }).disabledTitle,
    ).toBe('Switch to LIVE mode to place exits');

    expect(
      getOptionFlattenGuard({
        isLiveMode: true,
        tradable: true,
        isFrozenQuotes: true,
        isStaleOvernightRth: true,
        isFlattening: false,
        lockedState: 'SUBMITTING',
      }).disabledTitle,
    ).toBe('Quotes FROZEN — refresh before exiting');

    expect(
      getOptionFlattenGuard({
        isLiveMode: true,
        tradable: true,
        isFrozenQuotes: false,
        isStaleOvernightRth: true,
        isFlattening: false,
        lockedState: 'SUBMITTING',
      }).disabledTitle,
    ).toBe('Overnight GTH quote stale (awaiting live 24/5 mark)');
  });
});

describe('getExecutionBoundaryBlock', () => {
  it('returns null when LIVE, Agentic account, fresh quotes, and non-stale GTH', () => {
    expect(
      getExecutionBoundaryBlock({
        snapshot: makeLiveSnapshot(),
        isFrozenQuotes: false,
        actionLabel: 'Order',
        targetAccountNumber: 'ACCT-AGENTIC',
        tradable: true,
        overnightStaleRth: false,
      }),
    ).toBeNull();
  });

  it('fails closed on null snapshot, unset activeAccountNumber, or READ_ONLY mode', () => {
    expect(
      getExecutionBoundaryBlock({
        snapshot: null,
        isFrozenQuotes: false,
        actionLabel: 'Flatten',
      }),
    ).toEqual({
      code: 'READ_ONLY_MODE',
      title: 'Flatten Blocked',
      detail: 'Enable LIVE mode with an active account first.',
    });

    expect(
      getExecutionBoundaryBlock({
        snapshot: makeLiveSnapshot({ activeAccountNumber: null }),
        isFrozenQuotes: false,
      })?.code,
    ).toBe('READ_ONLY_MODE');

    expect(
      getExecutionBoundaryBlock({
        snapshot: makeLiveSnapshot({ policy: { mode: 'READ_ONLY' } as CockpitSnapshot['policy'] }),
        isFrozenQuotes: false,
      })?.code,
    ).toBe('READ_ONLY_MODE');
  });

  it('fails closed on read-only account, account mismatch, or non-tradable position', () => {
    expect(
      getExecutionBoundaryBlock({
        snapshot: makeLiveSnapshot({ activeAccountNumber: 'ACCT-PRIMARY' }),
        isFrozenQuotes: false,
      })?.code,
    ).toBe('READ_ONLY_ACCOUNT');

    // Equity flatten on a read-only active account must fail closed even when pos.tradable === true
    expect(
      getExecutionBoundaryBlock({
        snapshot: makeLiveSnapshot({ activeAccountNumber: 'ACCT-PRIMARY' }),
        isFrozenQuotes: false,
        actionLabel: 'Flatten',
        targetAccountNumber: 'ACCT-PRIMARY',
        tradable: true,
      }),
    ).toEqual({
      code: 'READ_ONLY_ACCOUNT',
      title: 'Read-Only Account',
      detail: 'Switch to Agentic account to route orders.',
    });

    expect(
      getExecutionBoundaryBlock({
        snapshot: makeLiveSnapshot(),
        isFrozenQuotes: false,
        targetAccountNumber: 'ACCT-PRIMARY',
      })?.code,
    ).toBe('READ_ONLY_ACCOUNT');

    expect(
      getExecutionBoundaryBlock({
        snapshot: makeLiveSnapshot(),
        isFrozenQuotes: false,
        tradable: false,
      }),
    ).toEqual({
      code: 'READ_ONLY_ACCOUNT',
      title: 'Read-Only Position',
      detail: 'Switch to Agentic account to route orders.',
    });
  });

  it('fails closed on FROZEN quotes and stale overnight RTH quotes in priority order', () => {
    expect(
      getExecutionBoundaryBlock({
        snapshot: makeLiveSnapshot(),
        isFrozenQuotes: true,
        overnightStaleRth: true,
      })?.code,
    ).toBe('FROZEN_QUOTES');

    expect(
      getExecutionBoundaryBlock({
        snapshot: makeLiveSnapshot(),
        isFrozenQuotes: false,
        overnightStaleRth: true,
      })?.code,
    ).toBe('STALE_OVERNIGHT_RTH');
  });

  it('treats alreadyFlat flatten responses as non-failure in getFlattenFailureReason', () => {
    expect(
      getFlattenFailureReason({
        ok: true,
        alreadyFlat: true,
        reason: 'Position already closed',
      }),
    ).toBeNull();

    expect(
      getFlattenFailureReason({
        ok: true,
        alreadyFlat: true,
        order: { state: 'CANCELLED', filledQuantity: 0 } as never,
      }),
    ).toBeNull();
  });
});

describe('isOptionOvernightStaleRth', () => {
  it('detects overnightStaleRth from active account optionPositions or activeChain strikes', () => {
    const stalePos = {
      accountNumber: 'ACCT-AGENTIC',
      optionId: 'opt-pos-stale',
      overnightStaleRth: true,
    } as OptionPosition;
    const otherAcctPos = {
      accountNumber: 'ACCT-PRIMARY',
      optionId: 'opt-other-acct',
      overnightStaleRth: true,
    } as OptionPosition;
    const staleCall = { optionId: 'opt-call-stale', overnightStaleRth: true } as OptionContractQuote;
    const stalePut = { optionId: 'opt-put-stale', overnightStaleRth: true } as OptionContractQuote;

    const snap = makeLiveSnapshot({
      optionPositions: [stalePos, otherAcctPos],
      activeChain: {
        strikes: [{ call: staleCall, put: stalePut }],
      } as unknown as CockpitSnapshot['activeChain'],
    });

    expect(isOptionOvernightStaleRth(snap, 'opt-pos-stale')).toBe(true);
    expect(isOptionOvernightStaleRth(snap, 'opt-other-acct')).toBe(false);
    expect(isOptionOvernightStaleRth(snap, 'opt-call-stale')).toBe(true);
    expect(isOptionOvernightStaleRth(snap, 'opt-put-stale')).toBe(true);
    expect(isOptionOvernightStaleRth(snap, 'opt-live')).toBe(false);
    expect(isOptionOvernightStaleRth(null, 'opt-pos-stale')).toBe(false);
  });
});

describe('getEquityTicketFooterGate', () => {
  it('evaluates all 5 states in strict priority order', () => {
    expect(
      getEquityTicketFooterGate({
        isAccountTradable: false,
        isLiveMode: false,
        isFrozenQuotes: true,
        hasPlaceEquityCap: false,
      }),
    ).toEqual({
      state: 'PRIMARY_ACCOUNT',
      bannerMessage: 'Primary account is read-only — switch to Agentic account',
      disabledTitle: 'Switch to an Agentic account to route equity orders',
      showEnableLiveAction: false,
    });

    expect(
      getEquityTicketFooterGate({
        isAccountTradable: true,
        isLiveMode: false,
        isFrozenQuotes: true,
        hasPlaceEquityCap: false,
      }),
    ).toEqual({
      state: 'READ_ONLY',
      bannerMessage: 'READ-ONLY mode active',
      disabledTitle: 'Enable LIVE mode to route orders',
      showEnableLiveAction: true,
    });

    expect(
      getEquityTicketFooterGate({
        isAccountTradable: true,
        isLiveMode: true,
        isFrozenQuotes: true,
        hasPlaceEquityCap: false,
      }),
    ).toEqual({
      state: 'FROZEN',
      bannerMessage: 'Quotes FROZEN — refresh telemetry before submitting',
      disabledTitle: 'Quotes FROZEN — refresh telemetry before submitting',
      showEnableLiveAction: false,
    });

    expect(
      getEquityTicketFooterGate({
        isAccountTradable: true,
        isLiveMode: true,
        isFrozenQuotes: false,
        hasPlaceEquityCap: false,
      }),
    ).toEqual({
      state: 'UNSUPPORTED',
      bannerMessage: 'Equity orders not supported on this MCP server',
      disabledTitle: 'Equity orders not supported on this MCP server',
      showEnableLiveAction: false,
    });

    expect(
      getEquityTicketFooterGate({
        isAccountTradable: true,
        isLiveMode: true,
        isFrozenQuotes: false,
        hasPlaceEquityCap: true,
      }),
    ).toEqual({
      state: 'READY',
      bannerMessage: null,
      showEnableLiveAction: false,
    });
  });
});

describe('GTH 1.5s labels & ET 12-hour clock formatting hygiene', () => {
  it('exports GTH 1.5s badge and tooltip labels', () => {
    expect(GTH_MARK_BADGE_LABEL).toBe('GTH 1.5s');
    expect(GTH_MARK_TOOLTIP_LABEL).toContain('1.5s');
  });

  it('formatClockTime and safeFormatAuditTime always emit 12-hour AM/PM Eastern Time', () => {
    // 2026-06-08T13:30:45Z === 9:30:45 AM EDT
    const summerMs = Date.parse('2026-06-08T13:30:45Z');
    // 2026-12-24T21:05:09Z === 4:05:09 PM EST
    const winterMs = Date.parse('2026-12-24T21:05:09Z');

    expect(formatClockTime(summerMs)).toBe('9:30:45 AM');
    expect(formatClockTime(winterMs)).toBe('4:05:09 PM');
    expect(safeFormatAuditTime(summerMs)).toBe('9:30:45 AM');
    expect(safeFormatAuditTime(winterMs)).toBe('4:05:09 PM');
    expect(safeFormatAuditTime(0)).toBe('—');
    expect(safeFormatAuditTime(Number.NaN)).toBe('—');
  });

  it('leaves zero stale GTH 15s labels or .toLocaleTimeString calls in packages/web/src/components/', () => {
    const files = readdirSync(componentsDir).filter(
      (f) => f.endsWith('.ts') || f.endsWith('.tsx'),
    );
    const staleGthHits: string[] = [];
    const localTzHits: string[] = [];

    for (const file of files) {
      const content = readFileSync(resolve(componentsDir, file), 'utf8');
      if (/GTH 15s|Live 15s overnight mark|live 15s/i.test(content)) {
        staleGthHits.push(file);
      }
      if (/\.toLocaleTimeString\b/.test(content)) {
        localTzHits.push(file);
      }
    }

    expect(staleGthHits).toEqual([]);
    expect(localTzHits).toEqual([]);
  });
});

describe('partitionFlattenAllOptions', () => {
  it('separates stale overnight options, seeds skippedShortCallSymbols for short calls, and reports skipped labels', () => {
    const positions: OptionPosition[] = [
      {
        optionId: 'opt-short-call-stale',
        accountNumber: 'ACCT-AGENTIC',
        symbol: 'aapl',
        optionType: 'call',
        positionType: 'short',
        strikeSubCents: 2_000_000,
        quantity: 1,
        tradable: true,
        overnightStaleRth: true,
      } as unknown as OptionPosition,
      {
        optionId: 'opt-long-put-stale',
        accountNumber: 'ACCT-AGENTIC',
        symbol: 'SPY',
        optionType: 'put',
        positionType: 'long',
        strikeSubCents: 5_000_000,
        quantity: 2,
        tradable: true,
        overnightStaleRth: true,
      } as unknown as OptionPosition,
      {
        optionId: 'opt-long-call-fresh',
        accountNumber: 'ACCT-AGENTIC',
        symbol: 'NVDA',
        optionType: 'call',
        positionType: 'long',
        strikeSubCents: 1_300_000,
        quantity: 3,
        tradable: true,
        overnightStaleRth: false,
      } as unknown as OptionPosition,
    ];

    const res = partitionFlattenAllOptions(positions, (s) => String(s / 10_000));
    expect(res.tradableOptions.map((p) => p.optionId)).toEqual(['opt-long-call-fresh']);
    expect(res.skippedStaleOptions.map((p) => p.optionId)).toEqual([
      'opt-short-call-stale',
      'opt-long-put-stale',
    ]);
    expect(Array.from(res.skippedShortCallSymbols)).toEqual(['AAPL']);
    expect(res.skippedStaleLabels).toEqual([
      'aapl 200C (stale overnight quote)',
      'SPY 500P (stale overnight quote)',
    ]);
  });
});
