import { describe, expect, it } from 'vitest';
import type { OptionPosition } from '@better-robinhood/shared';
import {
  computeLadderHoverBadges,
  computeTickOpenPnlDollars,
  getTriggerChipKind,
  getTriggerColumnSide,
  isPassiveLadderPrice,
  type ExtendedPriceTrigger,
} from '../../packages/web/src/components/tradeLadderLogic';

describe('tradeLadderLogic', () => {
  it('marks only passive resting prices as eligible for collar override (blocks aggressive through-market misclicks)', () => {
    // Bid $1.50, Ask $1.60
    expect(isPassiveLadderPrice('buy', 15_000, 15_000, 16_000)).toBe(true);
    expect(isPassiveLadderPrice('buy', 10_000, 15_000, 16_000)).toBe(true);
    expect(isPassiveLadderPrice('buy', 15_100, 15_000, 16_000)).toBe(false);
    expect(isPassiveLadderPrice('buy', 25_000, 15_000, 16_000)).toBe(false);

    expect(isPassiveLadderPrice('sell', 16_000, 15_000, 16_000)).toBe(true);
    expect(isPassiveLadderPrice('sell', 30_000, 15_000, 16_000)).toBe(true);
    expect(isPassiveLadderPrice('sell', 15_900, 15_000, 16_000)).toBe(false);
    expect(isPassiveLadderPrice('sell', 5_000, 15_000, 16_000)).toBe(false);

    // Zero bid/ask never silently overrides collar
    expect(isPassiveLadderPrice('buy', 5_000, 0, 16_000)).toBe(false);
    expect(isPassiveLadderPrice('sell', 20_000, 15_000, 0)).toBe(false);
  });

  it('uses shared refBid/refAsk fallback (mark when bid=0) consistently in AUTO hover badges and respects totalLongQty for stops', () => {
    // Long 2 with all 2 contracts locked in a working TP (heldLongQty=0, totalLongQty=2), bid=0 -> refBid=mark=$0.05
    const belowMark = computeLadderHoverBadges({
      rowPrice: 300,
      clickMode: 'AUTO',
      isMoving: false,
      positionType: 'long',
      quantity: 1,
      heldLongQty: 0,
      heldShortQty: 0,
      totalLongQty: 2,
      totalShortQty: 0,
      allowShortOptions: true,
      roundedMarkSubCents: 500,
      refAskSubCents: 500,
      refBidSubCents: 500,
    });
    expect(belowMark.askHoverPreview).toBe('STP');
    expect(belowMark.bidHoverPreview).toBe('LMT');

    // Above mark on Sell side while all longs are locked -> no LMT badge (locked by working orders)
    const aboveMark = computeLadderHoverBadges({
      rowPrice: 800,
      clickMode: 'AUTO',
      isMoving: false,
      positionType: 'long',
      quantity: 1,
      heldLongQty: 0,
      heldShortQty: 0,
      totalLongQty: 2,
      totalShortQty: 0,
      allowShortOptions: true,
      roundedMarkSubCents: 500,
      refAskSubCents: 500,
      refBidSubCents: 500,
    });
    expect(aboveMark.askHoverPreview).toBeNull();
    expect(aboveMark.bidHoverPreview).toBe('STP');

    // OCO mode requires open position
    const flatOco = computeLadderHoverBadges({
      rowPrice: 15_000,
      clickMode: 'OCO',
      isMoving: false,
      positionType: null,
      quantity: 1,
      heldLongQty: 0,
      heldShortQty: 0,
      totalLongQty: 0,
      totalShortQty: 0,
      allowShortOptions: true,
      roundedMarkSubCents: 15_000,
      refAskSubCents: 15_100,
      refBidSubCents: 14_900,
    });
    expect(flatOco).toEqual({ bidHoverPreview: null, askHoverPreview: null });
  });

  it('classifies trailing, take-profit, stop-loss, and entry triggers accurately and computes tick P&L', () => {
    const baseTrigger = {
      id: 't1',
      accountNumber: 'ACCT-1',
      optionId: 'opt-1',
      underlyingSymbol: 'SPY',
      contractLabel: 'SPY 600C',
      positionType: 'long' as const,
      priceBasis: 'OPTION_MARK' as const,
      triggerRole: 'EXIT' as const,
      quantity: 2,
      exitPercent: 100,
      exitStyle: 'SMART' as const,
      condition: 'LTE' as const,
      targetUnderlyingSubCents: 15_000,
      confirmTicks: 1,
      consecutiveHits: 0,
      lastObservedUnderlyingSubCents: 18_000,
      ocoGroupId: null,
      status: 'ARMED' as const,
      firedOrderId: null,
      statusReason: null,
      createdAtMs: 1,
      updatedAtMs: 1,
    } satisfies ExtendedPriceTrigger;

    expect(getTriggerChipKind({ ...baseTrigger, trailOffsetSubCents: 2_000 })).toBe('TRL');
    expect(getTriggerChipKind({ ...baseTrigger, condition: 'GTE' })).toBe('TP');
    expect(getTriggerChipKind(baseTrigger)).toBe('STP');
    expect(getTriggerColumnSide(baseTrigger)).toBe('sell');
    expect(getTriggerColumnSide({ ...baseTrigger, triggerRole: 'ENTRY_BUY' })).toBe('buy');

    const pos = {
      positionType: 'long',
      quantity: 3,
      multiplier: 100,
      averageCostPerShareSubCents: 15_000, // $1.50
    } as OptionPosition;
    expect(computeTickOpenPnlDollars(20_000, pos)).toBe(150); // +$0.50 * 3 * 100 = +$150
    expect(computeTickOpenPnlDollars(10_000, pos)).toBe(-150);
  });
});
