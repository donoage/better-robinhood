import {
  PENNY_MIN_TICKS,
  SUBCENTS_PER_DOLLAR,
  type OptionPosition,
  type PriceTrigger,
} from '@better-robinhood/shared';
import { describe, expect, it } from 'vitest';
import {
  applyLiveSpotTickToBar,
  classifyTriggerPriceLine,
  computeActiveHudReadout,
  computeBarCountdownLabel,
  resolveEffectiveBarStepSec,
} from './ChartCanvas';
import type { CandleBar } from '../lib/chartsAndAnalytics';

function makeOptionPosition(overrides: Partial<OptionPosition> = {}): OptionPosition {
  return {
    optionId: 'opt-1',
    chainId: 'chain-spx',
    accountNumber: 'ACCT-1',
    symbol: 'SPXW',
    expirationDate: '2026-12-18',
    dte: 1,
    strikeSubCents: 58_000_000,
    optionType: 'put',
    positionType: 'long',
    quantity: 2,
    availableQty: 2,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingExerciseQty: 0,
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    averageCostPerShareSubCents: 120_000,
    bidSubCents: 119_000,
    askSubCents: 121_000,
    markSubCents: 120_000,
    lastTradeSubCents: 120_000,
    priorCloseSubCents: 115_000,
    marketValueCents: 240_000,
    unrealizedPnlCents: 0,
    unrealizedPnlPct: 0,
    delta: -0.45,
    gamma: 0.01,
    theta: -0.1,
    vega: 0.2,
    impliedVolatility: 0.18,
    openInterest: 1_000,
    volume: 500,
    quoteAsOfMs: 1_000,
    tradable: true,
    ...overrides,
  };
}

function makeTrigger(overrides: Partial<PriceTrigger> = {}): PriceTrigger {
  return {
    id: 'tr-1',
    ocoGroupId: null,
    accountNumber: 'ACCT-1',
    assetClass: 'option',
    optionId: 'opt-1',
    underlyingSymbol: 'SPXW',
    contractLabel: 'SPXW 5800P 12/18',
    positionType: 'long',
    priceBasis: 'UNDERLYING',
    triggerRole: 'EXIT',
    quantity: null,
    condition: 'GTE',
    targetUnderlyingSubCents: 58_200_000,
    trailOffsetSubCents: null,
    trailPercentBps: null,
    trailWatermarkSubCents: null,
    exitPercent: 100,
    exitStyle: 'SMART',
    confirmTicks: 1,
    consecutiveHits: 0,
    lastObservedUnderlyingSubCents: null,
    status: 'ARMED',
    firedOrderId: null,
    statusReason: null,
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    ...overrides,
  };
}

describe('P1-W10: ChartCanvas trigger price line classification', () => {
  it('classifies TP/SL using bullishExposure = (long && call) || (short && put)', () => {
    // Long Put (bearish exposure): GTE = SL, LTE = TP
    const longPut = makeOptionPosition({ positionType: 'long', optionType: 'put' });
    const putStop = classifyTriggerPriceLine({
      trigger: makeTrigger({ condition: 'GTE', targetUnderlyingSubCents: 58_200_000 }),
      matchedPosition: longPut,
      isPaper: false,
    });
    expect(putStop).toMatchObject({
      price: 5820,
      tag: 'SL',
      title: 'SL ≥ SPXW 5800P 12/18',
      color: '#D1594D',
    });

    const putTp = classifyTriggerPriceLine({
      trigger: makeTrigger({ condition: 'LTE', targetUnderlyingSubCents: 57_500_000 }),
      matchedPosition: longPut,
      isPaper: false,
    });
    expect(putTp).toMatchObject({
      price: 5750,
      tag: 'TP',
      title: 'TP ≤ SPXW 5800P 12/18',
      color: '#26A69A',
    });

    // Short Call (bearish exposure): GTE = SL, LTE = TP
    const shortCall = makeOptionPosition({ positionType: 'short', optionType: 'call' });
    expect(
      classifyTriggerPriceLine({
        trigger: makeTrigger({ condition: 'GTE' }),
        matchedPosition: shortCall,
        isPaper: false,
      })?.tag,
    ).toBe('SL');
    expect(
      classifyTriggerPriceLine({
        trigger: makeTrigger({ condition: 'LTE' }),
        matchedPosition: shortCall,
        isPaper: false,
      })?.tag,
    ).toBe('TP');

    // Long Call (bullish exposure): GTE = TP, LTE = SL
    const longCall = makeOptionPosition({ positionType: 'long', optionType: 'call' });
    expect(
      classifyTriggerPriceLine({
        trigger: makeTrigger({ condition: 'GTE' }),
        matchedPosition: longCall,
        isPaper: false,
      })?.tag,
    ).toBe('TP');
    expect(
      classifyTriggerPriceLine({
        trigger: makeTrigger({ condition: 'LTE' }),
        matchedPosition: longCall,
        isPaper: false,
      })?.tag,
    ).toBe('SL');

    // Short Put (bullish exposure): GTE = TP, LTE = SL
    const shortPut = makeOptionPosition({ positionType: 'short', optionType: 'put' });
    expect(
      classifyTriggerPriceLine({
        trigger: makeTrigger({ condition: 'GTE' }),
        matchedPosition: shortPut,
        isPaper: false,
      })?.tag,
    ).toBe('TP');
    expect(
      classifyTriggerPriceLine({
        trigger: makeTrigger({ condition: 'LTE' }),
        matchedPosition: shortPut,
        isPaper: false,
      })?.tag,
    ).toBe('SL');
  });

  it('classifies ENTRY_BUY, ENTRY_SELL, and trailing triggers distinctly and skips OPTION_MARK', () => {
    const longPut = makeOptionPosition({ positionType: 'long', optionType: 'put' });

    const entryBuy = classifyTriggerPriceLine({
      trigger: makeTrigger({
        triggerRole: 'ENTRY_BUY',
        condition: 'LTE',
        contractLabel: 'SPY 600C',
      }),
      matchedPosition: undefined,
      isPaper: false,
    });
    expect(entryBuy).toMatchObject({
      tag: 'ENTRY BUY',
      title: 'ENTRY BUY ≤ SPY 600C',
      color: '#D4A14B',
    });

    const entrySell = classifyTriggerPriceLine({
      trigger: makeTrigger({
        triggerRole: 'ENTRY_SELL',
        condition: 'GTE',
        contractLabel: 'SPY 600C',
      }),
      matchedPosition: undefined,
      isPaper: true,
    });
    expect(entrySell).toMatchObject({
      tag: 'ENTRY SELL',
      title: 'ENTRY SELL ≥ SPY 600C',
      color: '#A88132',
    });

    const trailingOffset = classifyTriggerPriceLine({
      trigger: makeTrigger({ trailOffsetSubCents: 25_000, condition: 'LTE' }),
      matchedPosition: longPut,
      isPaper: false,
    });
    expect(trailingOffset).toMatchObject({
      tag: 'TRL',
      title: 'TRL ≤ SPXW 5800P 12/18',
      color: '#D4A14B',
    });

    const trailingPct = classifyTriggerPriceLine({
      trigger: makeTrigger({ trailPercentBps: 150, condition: 'GTE' }),
      matchedPosition: longPut,
      isPaper: false,
    });
    expect(trailingPct?.tag).toBe('TRL');

    // Option-mark triggers do not plot on the underlying chart
    expect(
      classifyTriggerPriceLine({
        trigger: makeTrigger({ priceBasis: 'OPTION_MARK' }),
        matchedPosition: longPut,
        isPaper: false,
      }),
    ).toBeNull();
  });
});

describe('P1-W10: ChartCanvas 12h timeframe bucket duration (43,200s vs 4hour 14,400s)', () => {
  const bar12zSec = Math.floor(Date.parse('2026-06-08T12:00:00Z') / 1000);
  const at17zMs = Date.parse('2026-06-08T17:00:00Z'); // 5h into 12h bar (past 4h!)
  const atNext0005zMs = Date.parse('2026-06-09T00:05:00Z'); // 12h 5m after 12:00Z

  it('uses 43,200s for 12h step calculation, countdown timer, and measure bar count', () => {
    expect(resolveEffectiveBarStepSec('4hour', 43_200)).toBe(43_200);
    expect(resolveEffectiveBarStepSec('4hour')).toBe(14_400);

    // At 17:00Z inside 12:00Z..24:00Z 12h bar: 7 hours remaining (07:00:00), NOT 3h from 4hour!
    expect(
      computeBarCountdownLabel({
        interval: '4hour',
        barDurationSec: 43_200,
        lastBarTimeSec: bar12zSec,
        nowSec: Math.floor(at17zMs / 1000),
      }),
    ).toBe('07:00:00');

    // Compare with true 4hour: 17:00Z falls in 16:00Z..20:00Z bucket -> 03:00:00 remaining
    expect(
      computeBarCountdownLabel({
        interval: '4hour',
        lastBarTimeSec: bar12zSec,
        nowSec: Math.floor(at17zMs / 1000),
      }),
    ).toBe('03:00:00');

    // Measure span across 24 hours: 2 bars on 12h vs 6 bars on 4h
    const spanSec = 86_400;
    expect(Math.round(spanSec / resolveEffectiveBarStepSec('4hour', 43_200))).toBe(2);
    expect(Math.round(spanSec / resolveEffectiveBarStepSec('4hour'))).toBe(6);
  });

  it('keeps 12h live ticks in-bucket at +5h and rolls over cleanly at +12h', () => {
    const bar12h: CandleBar = {
      timeSec: bar12zSec,
      open: 580,
      high: 582,
      low: 579,
      close: 581,
      volume: 10_000,
    };

    // At 17:00Z (+5h): still inside 12h bucket -> mutates active bar in place
    const midBarTick = applyLiveSpotTickToBar({
      prevBar: bar12h,
      spot: 583.5,
      interval: '4hour',
      barDurationSec: 43_200,
      nowMs: at17zMs,
    });
    expect(midBarTick).toEqual({
      rolledOver: false,
      bar: {
        ...bar12h,
        high: 583.5,
        low: 579,
        close: 583.5,
      },
    });

    // At 00:05Z next day (+12h 5m): rolls over to 00:00Z (bar12zSec + 43_200)
    const rolloverTick = applyLiveSpotTickToBar({
      prevBar: midBarTick!.bar,
      spot: 584.25,
      interval: '4hour',
      barDurationSec: 43_200,
      nowMs: atNext0005zMs,
    });
    expect(rolloverTick).toEqual({
      rolledOver: true,
      bar: {
        timeSec: bar12zSec + 43_200,
        open: 584.25,
        high: 584.25,
        low: 584.25,
        close: 584.25,
        volume: 0,
      },
    });
  });
});

describe('P1-W10: ChartCanvas live spot tick wick preservation & HUD OHLC invariants', () => {
  const barSec = Math.floor(Date.parse('2026-06-08T14:00:00Z') / 1000);
  const tickMs = Date.parse('2026-06-08T14:02:00Z');

  it('preserves intraday high and low wicks across rally -> pullback -> flush -> bounce sequences', () => {
    const initial: CandleBar = {
      timeSec: barSec,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 500,
    };

    // 1. Rally to $103 extends high wick to 103
    const t1 = applyLiveSpotTickToBar({
      prevBar: initial,
      spot: 103,
      interval: '5minute',
      nowMs: tickMs,
    })!;
    expect(t1.rolledOver).toBe(false);
    expect(t1.bar).toMatchObject({ open: 100, high: 103, low: 99, close: 103 });

    // 2. Pullback to $100.80 MUST preserve high === 103
    const t2 = applyLiveSpotTickToBar({
      prevBar: t1.bar,
      spot: 100.8,
      interval: '5minute',
      nowMs: tickMs + 1_000,
    })!;
    expect(t2.bar).toMatchObject({ open: 100, high: 103, low: 99, close: 100.8 });

    // 3. Flush to $97.50 extends low wick to 97.5 while preserving high === 103
    const t3 = applyLiveSpotTickToBar({
      prevBar: t2.bar,
      spot: 97.5,
      interval: '5minute',
      nowMs: tickMs + 2_000,
    })!;
    expect(t3.bar).toMatchObject({ open: 100, high: 103, low: 97.5, close: 97.5 });

    // 4. Bounce to $99.20 preserves BOTH high === 103 and low === 97.5
    const t4 = applyLiveSpotTickToBar({
      prevBar: t3.bar,
      spot: 99.2,
      interval: '5minute',
      nowMs: tickMs + 3_000,
    })!;
    expect(t4.bar).toMatchObject({ open: 100, high: 103, low: 97.5, close: 99.2 });

    // Non-finite or non-positive spot ticks are rejected safely
    expect(
      applyLiveSpotTickToBar({
        prevBar: t4.bar,
        spot: Number.NaN,
        interval: '5minute',
        nowMs: tickMs + 4_000,
      }),
    ).toBeNull();
    expect(
      applyLiveSpotTickToBar({
        prevBar: t4.bar,
        spot: 0,
        interval: '5minute',
        nowMs: tickMs + 4_000,
      }),
    ).toBeNull();
  });

  it('never displays H < C or L > C in HUD readout and avoids stale cross-symbol readout when bars are empty', () => {
    const latestBar: CandleBar = {
      timeSec: barSec,
      open: 580,
      high: 580.2,
      low: 579.8,
      close: 580.1,
      volume: 12_000,
    };

    // Even before liveLastBar state updates, spot spike to 581.50 keeps H >= C
    const spikeHud = computeActiveHudReadout({
      hoverReadout: null,
      latestBar,
      liveLastBar: null,
      liveSpotSubCents: Math.round(581.5 * SUBCENTS_PER_DOLLAR),
      changePct: 0.25,
    })!;
    expect(spikeHud.high).toBe(581.5);
    expect(spikeHud.close).toBe(581.5);
    expect(spikeHud.high).toBeGreaterThanOrEqual(spikeHud.close);
    expect(spikeHud.low).toBeLessThanOrEqual(spikeHud.close);

    // After pullback to 580.30, liveLastBar preserves 581.50 high wick in HUD
    const liveMerged: CandleBar = { ...latestBar, high: 581.5, close: 580.3 };
    const pullbackHud = computeActiveHudReadout({
      hoverReadout: null,
      latestBar,
      liveLastBar: liveMerged,
      liveSpotSubCents: Math.round(580.3 * SUBCENTS_PER_DOLLAR),
      changePct: 0.05,
    })!;
    expect(pullbackHud.high).toBe(581.5);
    expect(pullbackHud.low).toBe(579.8);
    expect(pullbackHud.close).toBe(580.3);

    // Spot drop below bar low keeps L <= C
    const flushHud = computeActiveHudReadout({
      hoverReadout: null,
      latestBar,
      liveLastBar: null,
      liveSpotSubCents: Math.round(578.4 * SUBCENTS_PER_DOLLAR),
      changePct: -0.3,
    })!;
    expect(flushHud.low).toBe(578.4);
    expect(flushHud.close).toBe(578.4);
    expect(flushHud.low).toBeLessThanOrEqual(flushHud.close);

    // Empty latestBar (during symbol switch) returns null instead of stale liveLastBar
    expect(
      computeActiveHudReadout({
        hoverReadout: null,
        latestBar: null,
        liveLastBar: liveMerged,
        liveSpotSubCents: Math.round(580.3 * SUBCENTS_PER_DOLLAR),
        changePct: null,
      }),
    ).toBeNull();
  });
});
