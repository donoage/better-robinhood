import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildTosFlattenButtonKey,
  isOvernightStaleStopTriggerBlocked,
} from './TosActiveTraderCell.js';

const dir = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(dir, 'TosActiveTraderCell.tsx'), 'utf8');

describe('TosActiveTraderCell P0/P1 safety regressions', () => {
  describe('[P0-4] buildTosFlattenButtonKey composite target identity', () => {
    const baseOption = {
      mode: 'option' as const,
      accountNumber: 'ACCT-1',
      optionId: 'opt-spy-600c',
      equitySymbol: 'SPY',
      positionType: 'long' as const,
      quantity: 5,
      safetyMode: 'SAFE' as const,
    };

    it('changes key across option contract, equity symbol, mode, account, positionType, quantity, and safetyMode transitions', () => {
      const k0 = buildTosFlattenButtonKey(baseOption);
      expect(k0).not.toBe(buildTosFlattenButtonKey({ ...baseOption, optionId: 'opt-spy-605p' }));
      expect(k0).not.toBe(buildTosFlattenButtonKey({ ...baseOption, accountNumber: 'ACCT-2' }));
      expect(k0).not.toBe(buildTosFlattenButtonKey({ ...baseOption, positionType: 'short' }));
      expect(k0).not.toBe(buildTosFlattenButtonKey({ ...baseOption, quantity: 10 }));
      expect(k0).not.toBe(buildTosFlattenButtonKey({ ...baseOption, safetyMode: 'ARMED_HOLD' }));
      expect(k0).not.toBe(buildTosFlattenButtonKey({ ...baseOption, mode: 'equity' }));

      const eqA = buildTosFlattenButtonKey({
        ...baseOption,
        mode: 'equity',
        equitySymbol: 'SPY',
        quantity: 100,
      });
      const eqB = buildTosFlattenButtonKey({
        ...baseOption,
        mode: 'equity',
        equitySymbol: 'NVDA',
        quantity: 100,
      });
      expect(eqA).not.toBe(eqB);
      expect(eqA).toBe(
        buildTosFlattenButtonKey({
          ...baseOption,
          mode: 'equity',
          equitySymbol: ' spy ',
          quantity: 100,
        }),
      );
    });

    it('wires buildTosFlattenButtonKey into the Flatten HoldConfirmButton key prop', () => {
      const flattenIdx = source.indexOf('dataTestId={`tos-cell-flatten-${slotId}`}');
      expect(flattenIdx).toBeGreaterThan(-1);
      const startIdx = source.lastIndexOf('<HoldConfirmButton', flattenIdx);
      expect(startIdx).toBeGreaterThan(-1);
      const block = source.slice(startIdx, flattenIdx + 80);
      expect(block).toContain('<HoldConfirmButton');
      expect(block).toContain('key={buildTosFlattenButtonKey({');
      expect(block).toContain('mode,');
      expect(block).toContain('accountNumber: activeAccountNumber,');
      expect(block).toContain('safetyMode,');
    });
  });

  describe('[P1-W2] handleMarketButtonClick equity touch closure dependencies', () => {
    it('includes equityBestAsk and equityBestBid in handleMarketButtonClick useCallback deps', () => {
      const start = source.indexOf('const handleMarketButtonClick = useCallback(');
      const end = source.indexOf('const handleCancelAllClick = useCallback(', start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const fnBlock = source.slice(start, end);
      const depsStart = fnBlock.lastIndexOf('[');
      const depsBlock = fnBlock.slice(depsStart);
      expect(depsBlock).toContain('equityBestAsk');
      expect(depsBlock).toContain('equityBestBid');
    });
  });

  describe('[P1-W4] overnightStaleRth stop trigger guard & optional onCancelPriceTrigger prop', () => {
    it('blocks option-mark stop triggers when quote or position carries overnightStaleRth', () => {
      expect(isOvernightStaleStopTriggerBlocked({ overnightStaleRth: true }, { overnightStaleRth: false })).toBe(true);
      expect(isOvernightStaleStopTriggerBlocked({ overnightStaleRth: false }, { overnightStaleRth: true })).toBe(true);
      expect(isOvernightStaleStopTriggerBlocked({ overnightStaleRth: true }, null)).toBe(true);
      expect(isOvernightStaleStopTriggerBlocked(null, { overnightStaleRth: true })).toBe(true);
      expect(isOvernightStaleStopTriggerBlocked({ overnightStaleRth: false }, { overnightStaleRth: false })).toBe(false);
      expect(isOvernightStaleStopTriggerBlocked(null, null)).toBe(false);
    });

    it('enforces stale-RTH guard in Shift+Click staging, confirm execution, and pendingConfirm reset effect', () => {
      const domStart = source.indexOf('const handleDomCellClick = useCallback(');
      const confirmStart = source.indexOf('const handleConfirmPending = useCallback(', domStart);
      const confirmEnd = source.indexOf('const applyQty = useCallback(', confirmStart);
      expect(domStart).toBeGreaterThan(-1);
      expect(confirmStart).toBeGreaterThan(domStart);
      expect(confirmEnd).toBeGreaterThan(confirmStart);

      expect(source.slice(domStart, confirmStart)).toContain(
        'if (isOvernightStaleStopTriggerBlocked(quote, position))',
      );
      expect(source.slice(confirmStart, confirmEnd)).toContain(
        'if (isOvernightStaleStopTriggerBlocked(quote, position))',
      );

      const resetStart = source.indexOf('// Clear staged confirmation if contract');
      const resetEnd = source.indexOf('// Inline 2-step confirmation anti-bounce', resetStart);
      const resetEffect = source.slice(resetStart, resetEnd);
      expect(resetEffect).toContain('quote?.overnightStaleRth');
      expect(resetEffect).toContain('position?.overnightStaleRth');
    });

    it('accepts optional onCancelPriceTrigger prop and routes both cancel paths through it when provided', () => {
      expect(source).toContain(
        'onCancelPriceTrigger?: (triggerId: string, cancelGroup?: boolean) => Promise<void>;',
      );
      const cancelAllStart = source.indexOf('const handleCancelAllClick = useCallback(');
      const cancelAllEnd = source.indexOf('const handleCancelSingleOrder = useCallback(', cancelAllStart);
      const cancelAllBlock = source.slice(cancelAllStart, cancelAllEnd);
      expect(cancelAllBlock).toContain('onCancelPriceTrigger ??');

      const cancelSingleStart = source.indexOf('const handleCancelSingleTrigger = useCallback(');
      const cancelSingleEnd = source.indexOf('const executeFlattenNow = useCallback(', cancelSingleStart);
      const cancelSingleBlock = source.slice(cancelSingleStart, cancelSingleEnd);
      expect(cancelSingleBlock).toContain('if (onCancelPriceTrigger)');
      expect(cancelSingleBlock).toContain('await onCancelPriceTrigger(triggerId, false)');
      expect(source).toContain('prev.onCancelPriceTrigger !== next.onCancelPriceTrigger');
    });
  });
});
