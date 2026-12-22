import { describe, expect, it } from 'vitest';
import type { OptionPosition } from '@better-robinhood/shared';
import {
  buildLadderPriceRows,
  computeLadderHoverBadges,
  computeTickOpenPnlDollars,
  computeViewportOffscreenActive,
  countRemainingTicksBelow,
  getPriceOffscreenDirection,
  getTriggerChipKind,
  getTriggerColumnSide,
  isPassiveLadderPrice,
  LADDER_EXPAND_STEP_TICKS,
  LADDER_HALF_TICKS,
  LADDER_MAX_EXTRA_TICKS,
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

    // Deep ladder span above and below anchor with exact tick cutoff transitions, floor clamping, and expansion
    expect(LADDER_HALF_TICKS).toBeGreaterThanOrEqual(100);
    expect(LADDER_EXPAND_STEP_TICKS).toBeGreaterThan(0);
    expect(LADDER_MAX_EXTRA_TICKS).toBeGreaterThanOrEqual(LADDER_EXPAND_STEP_TICKS);

    const pennyCutoffTicks = {
      belowTickSubCents: 100, // $0.01 below $3.00
      aboveTickSubCents: 500, // $0.05 at/above $3.00
      cutoffPriceSubCents: 30_000,
    };
    const defaultRows = buildLadderPriceRows(18_200, pennyCutoffTicks); // $1.82
    expect(defaultRows).toHaveLength(LADDER_HALF_TICKS * 2 + 1);
    expect(defaultRows[0]).toBe(28_200); // $2.82 (+100 ticks above)
    expect(defaultRows[defaultRows.length - 1]).toBe(8_200); // $0.82 (-100 ticks below)
    // Strictly descending & unique
    for (let i = 1; i < defaultRows.length; i++) {
      expect(defaultRows[i]!).toBeLessThan(defaultRows[i - 1]!);
    }

    // Crossing the $3.00 cutoff steps by $0.01 below $3.00 and $0.05 at/above $3.00
    const acrossCutoff = buildLadderPriceRows(30_000, pennyCutoffTicks, 3);
    expect(acrossCutoff).toEqual([31_500, 31_000, 30_500, 30_000, 29_900, 29_800, 29_700]);

    // Low-price anchor clamps at $0.01 floor and redistributes base shortfall upward (never extra downward shortfall)
    const lowPriceRows = buildLadderPriceRows(500, pennyCutoffTicks, 10, 0, 50); // $0.05 -> only 4 ticks below
    expect(lowPriceRows[lowPriceRows.length - 1]).toBe(100); // $0.01 floor
    expect(lowPriceRows).toHaveLength(21); // 4 below + anchor + (10 + 6 base shortfall) above
    expect(lowPriceRows[0]).toBe(2_100); // $0.21

    // Expansion adds exact ticks on top and bottom
    const expanded = buildLadderPriceRows(18_200, pennyCutoffTicks, 100, 50, 50);
    expect(expanded).toHaveLength(301);
    expect(expanded[expanded.length - 1]).toBe(3_200); // $0.32 (-150 ticks below)
    expect(expanded[0]).toBeGreaterThan(28_200); // crosses $3.00 cutoff into $0.05 steps

    // countRemainingTicksBelow clamps accurately near floor
    expect(countRemainingTicksBelow(2_000, pennyCutoffTicks, 50)).toBe(19); // $0.20 -> 19 pennies to $0.01
    expect(countRemainingTicksBelow(100, pennyCutoffTicks, 50)).toBe(0); // already at $0.01 floor
    const nickelTicks = { belowTickSubCents: 500, aboveTickSubCents: 1_000, cutoffPriceSubCents: 30_000 };
    expect(countRemainingTicksBelow(2_500, nickelTicks, 50)).toBe(4); // $0.25 -> $0.20, $0.15, $0.10, $0.05
  });

  it('tracks viewport-relative offscreen working orders/triggers and live mark direction when scrolled', () => {
    // Descending rows: index 0 = $2.00 down to index 10 = $1.90
    const pennyTicks = { belowTickSubCents: 100, aboveTickSubCents: 100, cutoffPriceSubCents: 0 };
    const rows = buildLadderPriceRows(19_500, pennyTicks, 5); // [20000, 19900, ..., 19000]
    expect(rows).toHaveLength(11);

    // Suppose visible viewport shows indices 3..6 ($1.97 down to $1.94)
    const activePrices = [
      22_000, // beyond rendered array above
      19_900, // inside array, scrolled above viewport
      19_500, // inside visible viewport
      19_200, // inside array, scrolled below viewport
      15_000, // beyond rendered array below
    ];
    expect(computeViewportOffscreenActive(activePrices, rows, 3, 6)).toEqual({
      aboveCount: 2,
      belowCount: 2,
      nearestAbovePrice: 19_900,
      nearestBelowPrice: 19_200,
    });

    // Live mark direction relative to scrolled viewport [3..6] ($1.97..$1.94)
    expect(getPriceOffscreenDirection(19_900, rows, 3, 6)).toBe('above');
    expect(getPriceOffscreenDirection(19_500, rows, 3, 6)).toBeNull();
    expect(getPriceOffscreenDirection(19_100, rows, 3, 6)).toBe('below');
    expect(getPriceOffscreenDirection(0, rows, 3, 6)).toBeNull();
  });
});
