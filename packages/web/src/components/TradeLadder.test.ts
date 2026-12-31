import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isSamePendingLadderConfirmation } from './TradeLadder.js';
import type { ResolvedLadderClick } from './tradeLadderLogic.js';

const dir = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(dir, 'TradeLadder.tsx'), 'utf8');

function makeOcoResolved(overrides: Partial<ResolvedLadderClick> = {}): ResolvedLadderClick {
  return {
    kind: 'OCO_EXIT',
    side: 'sell',
    priceSubCents: 22_000,
    quantity: 2,
    accountNumber: 'ACCT-1',
    optionId: 'opt-spy-600c',
    triggerRole: 'EXIT',
    tpSubCents: 22_000,
    tpCondition: 'GTE',
    slSubCents: 18_500,
    slCondition: 'LTE',
    shortTag: 'OCO',
    summary: 'OCO 2× · TP $2.20 / SL $1.85',
    tone: 'amber',
    ...overrides,
  };
}

function makeTrailResolved(overrides: Partial<ResolvedLadderClick> = {}): ResolvedLadderClick {
  return {
    kind: 'TRAIL',
    side: 'sell',
    priceSubCents: 18_500,
    quantity: 2,
    accountNumber: 'ACCT-1',
    optionId: 'opt-spy-600c',
    triggerRole: 'EXIT',
    condition: 'LTE',
    trailOffsetSubCents: 1_500,
    shortTag: 'TRL',
    summary: 'TRL Sell 2× @ $1.85 (-$0.15 trail)',
    tone: 'amber',
    ...overrides,
  };
}

describe('[P1-W3] TradeLadder SAFE 2-step confirmation parameter safety', () => {
  it('treats identical OCO and TRAIL trigger parameters as matching confirmation', () => {
    const oco = makeOcoResolved();
    expect(isSamePendingLadderConfirmation(oco, { ...oco })).toBe(true);

    const trail = makeTrailResolved();
    expect(isSamePendingLadderConfirmation(trail, { ...trail })).toBe(true);
  });

  it('rejects confirmation match whenever OCO TP/SL levels, conditions, or trigger role change', () => {
    const base = makeOcoResolved();
    expect(isSamePendingLadderConfirmation(base, makeOcoResolved({ slSubCents: 17_500 }))).toBe(false);
    expect(isSamePendingLadderConfirmation(base, makeOcoResolved({ tpSubCents: 23_000 }))).toBe(false);
    expect(isSamePendingLadderConfirmation(base, makeOcoResolved({ slCondition: 'GTE' }))).toBe(false);
    expect(isSamePendingLadderConfirmation(base, makeOcoResolved({ tpCondition: 'LTE' }))).toBe(false);
    expect(isSamePendingLadderConfirmation(base, makeOcoResolved({ triggerRole: 'ENTRY_SELL' }))).toBe(false);
  });

  it('rejects confirmation match whenever TRAIL offset, percent bps, or condition shifts between clicks', () => {
    const base = makeTrailResolved();
    expect(
      isSamePendingLadderConfirmation(base, makeTrailResolved({ trailOffsetSubCents: 2_500 })),
    ).toBe(false);
    expect(
      isSamePendingLadderConfirmation(base, makeTrailResolved({ trailPercentBps: 1_000 })),
    ).toBe(false);
    expect(
      isSamePendingLadderConfirmation(base, makeTrailResolved({ condition: 'GTE' })),
    ).toBe(false);
  });

  it('resets SAFE confirmation on OCO and trail parameter changes and executes current resolved on 2nd click', () => {
    const resetStart = source.indexOf('// Reset staged inline confirmation');
    const resetEnd = source.indexOf('// Inline 2-step confirmation anti-bounce', resetStart);
    expect(resetStart).toBeGreaterThan(-1);
    const resetBlock = source.slice(resetStart, resetEnd);
    expect(resetBlock).toContain('ocoTpOffsetSubCents');
    expect(resetBlock).toContain('ocoSlOffsetSubCents');
    expect(resetBlock).toContain('trailUnit');
    expect(resetBlock).toContain('trailDollarSubCents');
    expect(resetBlock).toContain('trailPercentBps');

    const dispatchStart = source.indexOf('const dispatchWithSafety = useCallback(');
    const dispatchEnd = source.indexOf('const handleConfirmPending = useCallback(', dispatchStart);
    const dispatchBlock = source.slice(dispatchStart, dispatchEnd);
    expect(dispatchBlock).toContain('isSamePendingLadderConfirmation(cur.resolved, resolved)');
    expect(dispatchBlock).toContain('void executeResolvedAction(resolved);');
    expect(dispatchBlock).not.toContain('void executeResolvedAction(cur.resolved);');
  });
});
