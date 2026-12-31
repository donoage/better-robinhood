import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluateEquityWalkOutcome } from './useOrderActions.js';

const dir = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(dir, 'useOrderActions.ts'), 'utf8');

describe('[P1-W5] useOrderActions handleWalkEquityOrder abort handling', () => {
  it('returns aborted outcome (never replaced) when ok === false or aborted === true', () => {
    expect(
      evaluateEquityWalkOutcome(
        { ok: false, aborted: true, order: { state: 'cancelled' } },
        2_000_000,
      ),
    ).toEqual({
      kind: 'aborted',
      title: 'Equity Walk Aborted',
      detail: 'Order state: cancelled',
    });

    expect(
      evaluateEquityWalkOutcome(
        { ok: false, reason: 'Equity walk aborted by active flatten saga' },
        2_000_000,
      ),
    ).toEqual({
      kind: 'aborted',
      title: 'Equity Walk Aborted',
      detail: 'Equity walk aborted by active flatten saga',
    });

    expect(evaluateEquityWalkOutcome({ aborted: true }, 1_950_000)).toEqual({
      kind: 'aborted',
      title: 'Equity Walk Aborted',
      detail: 'Equity walk aborted before replacement',
    });
  });

  it('suppresses warning/reject when the equity order already filled during the walk', () => {
    expect(
      evaluateEquityWalkOutcome(
        { ok: false, aborted: true, order: { state: 'filled' } },
        2_000_000,
      ),
    ).toEqual({ kind: 'already_filled' });

    expect(
      evaluateEquityWalkOutcome(
        { ok: false, aborted: true, order: { state: 'FILLED' } },
        2_000_000,
      ),
    ).toEqual({ kind: 'already_filled' });

    expect(
      evaluateEquityWalkOutcome(
        { ok: false, aborted: true, reason: 'Order already filled before cancel' },
        2_000_000,
      ),
    ).toEqual({ kind: 'already_filled' });
  });

  it('returns replaced info title when walk succeeds', () => {
    expect(
      evaluateEquityWalkOutcome(
        { ok: true, aborted: false, order: { state: 'confirmed' } },
        2_002_500,
      ),
    ).toEqual({
      kind: 'replaced',
      title: 'Replaced Equity Limit @ $200.25',
    });
  });

  it('wires evaluateEquityWalkOutcome into handleWalkEquityOrder with reject sound and privacy redaction', () => {
    const start = source.indexOf('const handleWalkEquityOrder = useCallback(');
    const end = source.indexOf('const handleFlattenEquityPosition = useCallback(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(block).toContain('const res = await cockpitApi.walkEquityOrder({');
    expect(block).toContain('const outcome = evaluateEquityWalkOutcome(res, newLimitPriceSubCents);');
    expect(block).toContain("if (outcome.kind === 'already_filled')");
    expect(block).toContain("if (outcome.kind === 'aborted')");
    expect(block).toContain('soundEngine.playReject();');
    expect(block).toContain("pushToast(\n            'warning',");
    expect(block).toContain('redactSensitiveMessage(outcome.detail)');
  });
});

describe('useOrderActions cancel terminal-state handling', () => {
  it('handleCancelEquityOrder patches terminal broker state and zero remaining immediately', () => {
    const start = source.indexOf('const handleCancelEquityOrder = useCallback(');
    const end = source.indexOf('const handleWalkEquityOrder = useCallback(', start);
    const block = source.slice(start, end);
    expect(block).toContain('const res = await cockpitApi.cancelEquityOrder(brokerOrderId);');
    expect(block).toContain('res?.brokerOrder?.state');
    expect(block).toContain("'expired'");
    expect(block).toContain('remainingQuantity: 0');
    expect(block).toContain("state: 'pending_cancel'");
  });

  it('handleCancelPriceTrigger does not falsely mark cancelled when nothing was cancelled or already fired', () => {
    const start = source.indexOf('const handleCancelPriceTrigger = useCallback(');
    const end = source.indexOf('const handleSubmitEquityOrder = useCallback(', start);
    const block = source.slice(start, end);
    expect(block).toContain('const res = await cockpitApi.cancelPriceTrigger(');
    expect(block).toContain('nothingCancelled');
    expect(block).toContain("'TRIGGER_ALREADY_FIRED'");
    expect(block.indexOf('nothingCancelled')).toBeLessThan(block.indexOf("status: 'CANCELLED'"));
  });
});
