import { describe, it, expect } from 'vitest';
import {
  PENNY_MIN_TICKS,
  STANDARD_MIN_TICKS,
  parseDecimalToSubCents,
  formatSubCentsDisplay,
  formatSubCentsToBrokerPrice,
  formatIntegerWithCommas,
  formatCentsDisplay,
  isValidTickPrice,
  roundToTick,
  stepPriceByTicks,
  computeMidSubCents,
  computeSideFavorableMidSubCents,
  isTightOneTickSpread,
  computeNotionalCents,
  computeOptionPayoffCurve,
  computeExpectedMoveSubCents,
  estimateOptionPopPct,
  computeOptionHeatmapGrid,
  resolveEffectiveRiskCaps,
  DEFAULT_RISK_POLICY,
  getMarketSessionStatus,
  getUsEquityRegularSessionWindowMs,
  getInterdayBarDateStr,
  getInterdayPeriodKey,
  getInterdayPeriodStartUtcSec,
  isUsEquityTradingDay,
  GTH_CURB_INDEX_SYMBOLS,
  isGthCurbEligibleSymbol,
  isAllHoursIndexOrderEligible,
  resolveOptionSessionRouting,
  GUARD_CHECK_CODES,
  getEquityMarketSessionStatus,
  is24HourMarketOpen,
  computeDte,
} from './index.js';

describe('money & 3-field min_ticks math', () => {
  it('parses decimal prices into exact integer SubCents without float drift', () => {
    expect(parseDecimalToSubCents('2.60')).toBe(26_000);
    expect(parseDecimalToSubCents('0.05')).toBe(500);
    expect(parseDecimalToSubCents('$3.15')).toBe(31_500);
    expect(parseDecimalToSubCents('1.2345')).toBe(12_345);
    expect(Object.is(parseDecimalToSubCents('-0.00'), 0)).toBe(true);
    expect(formatSubCentsToBrokerPrice(26_000, PENNY_MIN_TICKS)).toBe('2.60');
  });

  it('enforces 3-field min_ticks around the $3.00 cutoff', () => {
    expect(isValidTickPrice(29_500, STANDARD_MIN_TICKS)).toBe(true); // $2.95
    expect(isValidTickPrice(29_600, STANDARD_MIN_TICKS)).toBe(false); // $2.96 invalid
    expect(isValidTickPrice(30_000, STANDARD_MIN_TICKS)).toBe(true); // $3.00
    expect(isValidTickPrice(30_500, STANDARD_MIN_TICKS)).toBe(false); // $3.05 invalid >= $3
    expect(isValidTickPrice(31_000, STANDARD_MIN_TICKS)).toBe(true); // $3.10

    // Stepping up across $3.00: $2.95 -> $3.00 -> $3.10
    expect(stepPriceByTicks(29_500, 1, STANDARD_MIN_TICKS)).toBe(30_000);
    expect(stepPriceByTicks(29_500, 2, STANDARD_MIN_TICKS)).toBe(31_000);
    // Stepping down across $3.00: $3.10 -> $3.00 -> $2.95
    expect(stepPriceByTicks(31_000, -1, STANDARD_MIN_TICKS)).toBe(30_000);
    expect(stepPriceByTicks(31_000, -2, STANDARD_MIN_TICKS)).toBe(29_500);
    // Never drops below minFloor ($0.05 on standard)
    expect(stepPriceByTicks(500, -3, STANDARD_MIN_TICKS)).toBe(500);
    expect(roundToTick(100, STANDARD_MIN_TICKS, 'down')).toBe(500);
  });

  it('computes midpoint rounded to valid ticks and notional using real multiplier', () => {
    expect(computeMidSubCents(26_000, 26_400, PENNY_MIN_TICKS)).toBe(26_200);
    expect(computeMidSubCents(29_500, 31_000, STANDARD_MIN_TICKS)).toBe(30_000);
    expect(computeNotionalCents(26_000, 5, 100)).toBe(130_000); // $1,300.00
    expect(computeNotionalCents(26_000, 2, 50)).toBe(26_000);   // adjusted 50-share contract
  });

  it('computes payoff curves for BTO/STO calls and puts', () => {
    const longCall = computeOptionPayoffCurve({
      optionType: 'call',
      action: 'BTO',
      strikeDollars: 600,
      premiumDollars: 2.5,
      underlyingDollars: 598,
      quantity: 2,
      multiplier: 100,
    });
    expect(longCall.breakeven).toBe(602.5);
    expect(longCall.maxLossDollars).toBe(-500);
    expect(longCall.maxProfitDollars).toBeNull();

    const shortPut = computeOptionPayoffCurve({
      optionType: 'put',
      action: 'STO',
      strikeDollars: 590,
      premiumDollars: 2.0,
      underlyingDollars: 598,
      quantity: 1,
      multiplier: 100,
    });
    expect(shortPut.breakeven).toBe(588);
    expect(shortPut.maxProfitDollars).toBe(200);
    expect(shortPut.maxLossDollars).toBe(-58_800);
    expect(shortPut.isCredit).toBe(true);
  });

  it('resolves account-size-proportional risk caps dynamically', () => {
    const smallAcct = resolveEffectiveRiskCaps(DEFAULT_RISK_POLICY, {
      totalValueCents: 200_000, // $2,000
      optionsBuyingPowerCents: 120_000, // $1,200
    });
    // min(25% of $2000 = $500, 50% of $1200 = $600) = $500 (50_000 cents)
    expect(smallAcct.maxOrderNotionalCents).toBe(50_000);
    expect(smallAcct.source).toBe('ACCOUNT_PCT');

    const largeAcct = resolveEffectiveRiskCaps(DEFAULT_RISK_POLICY, {
      totalValueCents: 10_000_000, // $100,000
      optionsBuyingPowerCents: 6_000_000, // $60,000
    });
    // min(25% of $100k = $25k, 50% of $60k = $30k) = $25,000
    expect(largeAcct.maxOrderNotionalCents).toBe(2_500_000);

    const fixed = resolveEffectiveRiskCaps(
      { ...DEFAULT_RISK_POLICY, capSizingMode: 'FIXED', maxNotionalPerOrderCents: 150_000, maxContractsPerOrder: 5 },
      { totalValueCents: 10_000_000, optionsBuyingPowerCents: 6_000_000 },
    );
    expect(fixed.maxOrderNotionalCents).toBe(150_000);
    expect(fixed.maxContractsPerOrder).toBe(5);
    expect(fixed.source).toBe('FIXED');
  });

  it('handles US market holidays, early closes, and DTE accurately', () => {
    // 2026-12-14 12:30 ET (Monday regular open) -> 17:30 UTC
    const monOpen = Date.UTC(2026, 11, 14, 17, 30);
    expect(getMarketSessionStatus(monOpen, 'SPY').state).toBe('REGULAR_OPEN');
    expect(computeDte('2026-12-14', monOpen)).toBe(0);
    expect(computeDte('2026-12-18', monOpen)).toBe(4);
    // Christmas 2026-12-25 holiday
    expect(getMarketSessionStatus(Date.UTC(2026, 11, 25, 16, 0), 'SPY').state).toBe('CLOSED');
    // Christmas Eve 2026-12-24 12:30 ET (early close soon)
    expect(getMarketSessionStatus(Date.UTC(2026, 11, 24, 17, 30), 'NVDA').state).toBe('EARLY_CLOSE_SOON');
  });

  it('computes 1-SD expected move from ATM straddle midpoints', () => {
    // 0.85 * ($3.00 + $3.00) = $5.10 -> 51_000 SubCents
    expect(computeExpectedMoveSubCents(30_000, 30_000)).toBe(51_000);
    // Clamps negative inputs cleanly
    expect(computeExpectedMoveSubCents(-5_000, 20_000)).toBe(17_000);
    expect(computeExpectedMoveSubCents(0, 0)).toBe(0);
  });

  it('estimates option POP% for BTO/STO with live delta, moneyness fallback, and returns null for closing actions', () => {
    // Closing orders return null
    expect(
      estimateOptionPopPct({
        action: 'STC',
        optionType: 'call',
        delta: 0.5,
        strikeSubCents: 6_000_000,
        spotSubCents: 6_000_000,
        limitPriceSubCents: 30_000,
      }),
    ).toBeNull();
    expect(
      estimateOptionPopPct({
        action: 'BTC',
        optionType: 'put',
        delta: -0.3,
        strikeSubCents: 5_900_000,
        spotSubCents: 6_000_000,
        limitPriceSubCents: 15_000,
      }),
    ).toBeNull();

    // BTO vs STO complementarity and extrinsic downward adjustment
    const btoAtm = estimateOptionPopPct({
      action: 'BTO',
      optionType: 'call',
      delta: 0.5,
      strikeSubCents: 6_000_000,
      spotSubCents: 6_000_000,
      limitPriceSubCents: 40_000, // $4.00 extrinsic
    });
    const stoAtm = estimateOptionPopPct({
      action: 'STO',
      optionType: 'call',
      delta: 0.5,
      strikeSubCents: 6_000_000,
      spotSubCents: 6_000_000,
      limitPriceSubCents: 40_000,
    });
    expect(btoAtm).not.toBeNull();
    expect(stoAtm).not.toBeNull();
    expect(btoAtm!).toBeLessThan(50);
    expect(btoAtm!).toBeGreaterThanOrEqual(35);
    expect(btoAtm! + stoAtm!).toBe(100);

    // Higher extrinsic premium reduces BTO POP further
    const btoExpensive = estimateOptionPopPct({
      action: 'BTO',
      optionType: 'call',
      delta: 0.5,
      strikeSubCents: 6_000_000,
      spotSubCents: 6_000_000,
      limitPriceSubCents: 200_000, // $20.00 extrinsic
    });
    expect(btoExpensive!).toBeLessThan(btoAtm!);

    // OTM short put with negative delta uses |delta| -> high seller POP
    const stoOtmPut = estimateOptionPopPct({
      action: 'STO',
      optionType: 'put',
      delta: -0.25,
      strikeSubCents: 5_850_000,
      spotSubCents: 6_000_000,
      limitPriceSubCents: 18_000,
    });
    expect(stoOtmPut!).toBeGreaterThan(75);
    expect(stoOtmPut!).toBeLessThanOrEqual(99);

    // Fallback when delta is null: ITM call > ATM call > OTM call
    const fallbackItm = estimateOptionPopPct({
      action: 'BTO',
      optionType: 'call',
      delta: null,
      strikeSubCents: 5_700_000,
      spotSubCents: 6_000_000,
      limitPriceSubCents: 310_000,
    });
    const fallbackOtm = estimateOptionPopPct({
      action: 'BTO',
      optionType: 'call',
      delta: null,
      strikeSubCents: 6_300_000,
      spotSubCents: 6_000_000,
      limitPriceSubCents: 10_000,
    });
    expect(fallbackItm!).toBeGreaterThan(fallbackOtm!);

    // Null delta and non-positive spot -> null
    expect(
      estimateOptionPopPct({
        action: 'BTO',
        optionType: 'call',
        delta: null,
        strikeSubCents: 6_000_000,
        spotSubCents: 0,
        limitPriceSubCents: 20_000,
      }),
    ).toBeNull();
  });

  it('computes Black-Scholes option P&L heatmap grid (0DTE, long call, short put, exact intrinsic at Exp)', () => {
    // 1. Long Call (7 DTE, normal IV -> [-4, -2, 0, 2, 4] sorted highest -> lowest)
    const longCallGrid = computeOptionHeatmapGrid({
      action: 'BTO',
      optionType: 'call',
      strikeDollars: 600,
      spotDollars: 600,
      entryPriceDollars: 5.0,
      quantity: 2,
      multiplier: 100,
      iv: 0.25,
      dte: 7,
    });
    expect(longCallGrid.pctOffsets).toEqual([4, 2, 0, -2, -4]);
    expect(longCallGrid.priceLevels).toEqual([624, 612, 600, 588, 576]);
    expect(longCallGrid.timeLabels).toHaveLength(5);
    expect(longCallGrid.timeLabels[0]).toBe('Now');
    expect(longCallGrid.timeLabels[4]).toBe('Exp');
    expect(longCallGrid.cells).toHaveLength(5);

    // Expiration column (index 4) MUST match exact intrinsic value!
    // Row 0: S=624, K=600 -> intrinsic=$24, pnl = (24 - 5) * 2 * 100 = +$3,800 (+380%)
    expect(longCallGrid.cells[0]![4]!.pnlDollars).toBe(3800);
    expect(longCallGrid.cells[0]![4]!.pnlPct).toBe(380);
    // Row 1: S=612, K=600 -> intrinsic=$12, pnl = (12 - 5) * 2 * 100 = +$1,400
    expect(longCallGrid.cells[1]![4]!.pnlDollars).toBe(1400);
    // Row 2: S=600, K=600 -> intrinsic=$0, pnl = -5 * 2 * 100 = -$1,000 (-100%)
    expect(longCallGrid.cells[2]![4]!.pnlDollars).toBe(-1000);
    expect(longCallGrid.cells[2]![4]!.pnlPct).toBe(-100);
    // Row 4: S=576, K=600 -> intrinsic=$0, pnl = -$1,000 (-100%)
    expect(longCallGrid.cells[4]![4]!.pnlDollars).toBe(-1000);

    // Theta decay along ATM row (row 2): theoretical value decreases monotonically toward Exp
    for (let col = 0; col < 4; col++) {
      expect(longCallGrid.cells[2]![col]!.pnlDollars).toBeGreaterThan(
        longCallGrid.cells[2]![col + 1]!.pnlDollars,
      );
    }

    // 2. Short Put (high IV > 0.65 -> wider +/-6% offsets, 14 DTE)
    const shortPutGrid = computeOptionHeatmapGrid({
      action: 'STO',
      optionType: 'put',
      strikeDollars: 350,
      spotDollars: 350,
      entryPriceDollars: 10.0,
      quantity: 1,
      multiplier: 100,
      iv: 0.85,
      dte: 14,
    });
    expect(shortPutGrid.pctOffsets).toEqual([6, 3, 0, -3, -6]);
    expect(shortPutGrid.priceLevels).toEqual([371, 360.5, 350, 339.5, 329]);
    // At Exp, S=371 (above strike 350): put expires worthless -> max profit +$1,000 (+100%)
    expect(shortPutGrid.cells[0]![4]!.pnlDollars).toBe(1000);
    expect(shortPutGrid.cells[0]![4]!.pnlPct).toBe(100);
    // At Exp, S=329 (below strike 350): intrinsic=$21 -> short pnl = (10 - 21) * 100 = -$1,100 (-110%)
    expect(shortPutGrid.cells[4]![4]!.pnlDollars).toBe(-1100);
    expect(shortPutGrid.cells[4]![4]!.pnlPct).toBe(-110);
    // Short option benefits from theta along ATM row (row 2)
    for (let col = 0; col < 4; col++) {
      expect(shortPutGrid.cells[2]![col + 1]!.pnlDollars).toBeGreaterThan(
        shortPutGrid.cells[2]![col]!.pnlDollars,
      );
    }

    // 3. 0DTE intraday columns & iv<=0 fallback (0.35)
    const zeroDteGrid = computeOptionHeatmapGrid({
      action: 'BTO',
      optionType: 'put',
      strikeDollars: 500,
      spotDollars: 500,
      entryPriceDollars: 2.0,
      quantity: 1,
      multiplier: 100,
      iv: 0,
      dte: 0,
    });
    expect(zeroDteGrid.timeLabels).toEqual(['Now', '+1h', '+2h', '+4h', 'Exp']);
    // S=480 (-4%), K=500 -> intrinsic=$20, pnl = (20 - 2) * 100 = +$1,800
    expect(zeroDteGrid.cells[4]![4]!.pnlDollars).toBe(1800);
    // ATM Now has positive extrinsic value (> -$200) decaying to -$200 at Exp
    expect(zeroDteGrid.cells[2]![0]!.pnlDollars).toBeGreaterThan(-200);
    expect(zeroDteGrid.cells[2]![4]!.pnlDollars).toBe(-200);
  });

  it('finds interior $3.00 tick midpoint across cutoff for SELL/BUY and shares isTightOneTickSpread', () => {
    const pennyNickelCutoff = {
      belowTickSubCents: 100,
      aboveTickSubCents: 500,
      cutoffPriceSubCents: 30_000,
    };
    // $2.98 / $3.05 crossing $3.00 cutoff -> interior $3.00 exists strictly inside (safeBid, safeAsk)
    expect(computeSideFavorableMidSubCents('sell', 29_800, 30_500, pennyNickelCutoff)).toBe(30_000);
    expect(computeSideFavorableMidSubCents('buy', 29_800, 30_500, pennyNickelCutoff)).toBe(30_000);
    expect(isTightOneTickSpread(29_800, 30_500, pennyNickelCutoff)).toBe(false);

    // $2.95 / $3.10 with STANDARD_MIN_TICKS ($0.05 below / $0.10 at/above $3.00) -> interior $3.00
    expect(computeSideFavorableMidSubCents('sell', 29_500, 31_000, STANDARD_MIN_TICKS)).toBe(30_000);
    expect(computeSideFavorableMidSubCents('buy', 29_500, 31_000, STANDARD_MIN_TICKS)).toBe(30_000);
    expect(isTightOneTickSpread(29_500, 31_000, STANDARD_MIN_TICKS)).toBe(false);

    // Genuine 1-tick spreads stay at passive side and report tight
    expect(computeSideFavorableMidSubCents('buy', 20_000, 20_100, PENNY_MIN_TICKS)).toBe(20_000);
    expect(computeSideFavorableMidSubCents('sell', 20_000, 20_100, PENNY_MIN_TICKS)).toBe(20_100);
    expect(isTightOneTickSpread(20_000, 20_100, PENNY_MIN_TICKS)).toBe(true);
    expect(isTightOneTickSpread(29_500, 30_000, STANDARD_MIN_TICKS)).toBe(true);
    expect(isTightOneTickSpread(30_000, 31_000, STANDARD_MIN_TICKS)).toBe(true);
    expect(isTightOneTickSpread(0, 20_100, PENNY_MIN_TICKS)).toBe(false);
  });

  it('uses fallbackMarkSubCents when NBBO bid and ask are both zero (e.g. GTH overnightMarkOnly)', () => {
    // Without fallback, zero NBBO preserves min tick floor
    expect(computeMidSubCents(0, 0, STANDARD_MIN_TICKS)).toBe(500);
    expect(computeSideFavorableMidSubCents('sell', 0, 0, STANDARD_MIN_TICKS)).toBe(500);

    // With live mark fallback, resolves tick-rounded mark instead of $0.05/$0.01 floor
    expect(computeMidSubCents(0, 0, STANDARD_MIN_TICKS, undefined, 125_300)).toBe(125_000);
    expect(computeMidSubCents(0, 0, PENNY_MIN_TICKS, 'buy', 18_500)).toBe(18_500);
    expect(computeSideFavorableMidSubCents('sell', 0, 0, STANDARD_MIN_TICKS, 125_700)).toBe(126_000);
    expect(computeSideFavorableMidSubCents('buy', 0, 0, PENNY_MIN_TICKS, 4_200)).toBe(4_200);

    // Non-zero NBBO still takes precedence over fallbackMarkSubCents
    expect(computeMidSubCents(20_000, 20_400, PENNY_MIN_TICKS, undefined, 99_000)).toBe(20_200);
    expect(computeSideFavorableMidSubCents('sell', 20_000, 20_300, PENNY_MIN_TICKS, 99_000)).toBe(20_200);
  });

  it('respects US market holidays in is24HourMarketOpen (Mon-Thu reopen 20:00 ET, Friday holidays stay closed)', () => {
    // Monday holiday: Memorial Day 2026-05-25 (EDT = UTC-4)
    expect(is24HourMarketOpen(Date.UTC(2026, 4, 25, 15, 0, 0))).toBe(false); // 11:00 ET -> closed
    expect(is24HourMarketOpen(Date.UTC(2026, 4, 25, 23, 59, 0))).toBe(false); // 19:59 ET -> closed
    expect(is24HourMarketOpen(Date.UTC(2026, 4, 26, 0, 0, 0))).toBe(true); // 20:00 ET Mon -> open

    // Friday holiday: Good Friday 2026-04-03 (EDT = UTC-4) stays closed all day through weekend until Sun 20:00 ET
    expect(is24HourMarketOpen(Date.UTC(2026, 3, 3, 15, 0, 0))).toBe(false); // Fri 11:00 ET
    expect(is24HourMarketOpen(Date.UTC(2026, 3, 4, 0, 30, 0))).toBe(false); // Fri 20:30 ET
    expect(is24HourMarketOpen(Date.UTC(2026, 3, 5, 23, 0, 0))).toBe(false); // Sun 19:00 ET
    expect(is24HourMarketOpen(Date.UTC(2026, 3, 6, 0, 0, 0))).toBe(true); // Sun 20:00 ET -> open

    // Sunday night before Monday Memorial Day holiday (2026-05-24 21:00 ET = 2026-05-25 01:00 UTC) stays closed
    expect(is24HourMarketOpen(Date.UTC(2026, 4, 25, 1, 0, 0))).toBe(false);
  });

  it('guards roundToTick against non-finite inputs and handles 0DTE index/ETF cutoffs, early closes, ISO expirations, and DST', () => {
    expect(roundToTick(Number.NaN, STANDARD_MIN_TICKS)).toBe(500);
    expect(roundToTick(Number.POSITIVE_INFINITY, PENNY_MIN_TICKS)).toBe(100);

    // 2026-12-17 16:05 ET (EST = UTC-5 -> 21:05 UTC): 0DTE index options CLOSED (4:00 PM), non-0DTE index & 0DTE ETF OPEN (4:15 PM)
    const after4pmNormal = Date.UTC(2026, 11, 17, 21, 5, 0);
    for (const idxSym of ['SPX', 'SPXW', 'XSP', 'NDX', 'NDXP', 'RUT', 'RUTW', 'VIX', 'VIXW', 'DJX', 'OEX', 'XEO', 'MRUT']) {
      expect(getMarketSessionStatus(after4pmNormal, idxSym, '2026-12-17').state).toBe('CLOSED');
      expect(getMarketSessionStatus(after4pmNormal, idxSym, '2026-12-17T00:00:00Z').state).toBe('CLOSED');
      expect(getMarketSessionStatus(after4pmNormal, idxSym, '2026-12-18').state).toBe('REGULAR_OPEN');
    }
    for (const etfSym of ['SPY', 'QQQ', 'IWM']) {
      expect(getMarketSessionStatus(after4pmNormal, etfSym, '2026-12-17').state).toBe('REGULAR_OPEN');
    }

    // Early close day: Black Friday 2026-11-27 13:05 ET (18:05 UTC): 0DTE SPX CLOSED (1:00 PM), non-0DTE SPX & SPY OPEN (1:15 PM)
    const after1pmEarly = Date.UTC(2026, 10, 27, 18, 5, 0);
    expect(getMarketSessionStatus(after1pmEarly, 'SPX', '2026-11-27').state).toBe('CLOSED');
    expect(getMarketSessionStatus(after1pmEarly, 'SPX', '2026-11-30').state).toBe('EARLY_CLOSE_SOON');
    expect(getMarketSessionStatus(after1pmEarly, 'SPY', '2026-11-27').state).toBe('EARLY_CLOSE_SOON');
    expect(getMarketSessionStatus(after1pmEarly, 'AAPL', '2026-11-27').state).toBe('CLOSED');

    // DST transitions: Mon 2026-03-09 (EDT = UTC-4 -> 9:30 ET = 13:30 UTC) & Mon 2026-11-02 (EST = UTC-5 -> 9:30 ET = 14:30 UTC)
    expect(getMarketSessionStatus(Date.UTC(2026, 2, 9, 13, 29, 0), 'SPY').state).toBe('CLOSED');
    expect(getMarketSessionStatus(Date.UTC(2026, 2, 9, 13, 30, 0), 'SPY').state).toBe('REGULAR_OPEN');
    expect(getMarketSessionStatus(Date.UTC(2026, 10, 2, 14, 29, 0), 'SPY').state).toBe('CLOSED');
    expect(getMarketSessionStatus(Date.UTC(2026, 10, 2, 14, 30, 0), 'SPY').state).toBe('REGULAR_OPEN');

    // ISO timestamp expirationDate normalizes cleanly in computeDte
    expect(computeDte('2026-12-18T00:00:00Z', after4pmNormal)).toBe(1);
    expect(computeDte('2026-12-16T23:59:59Z', after4pmNormal)).toBe(-1);

    // AM-settled 3rd-Friday index contract (settleOnOpen=true) is CLOSED on expiration Friday morning,
    // while still OPEN on Thursday 4:10 PM ET and PM-settled 0DTE SPXW is OPEN on Friday morning
    const friMorning = Date.UTC(2026, 11, 18, 15, 0, 0); // Fri 2026-12-18 10:00 ET
    expect(getMarketSessionStatus(friMorning, 'SPX', '2026-12-18', true).state).toBe('CLOSED');
    expect(getMarketSessionStatus(friMorning, 'SPX', '2026-12-18', false).state).toBe('REGULAR_OPEN');
    expect(getMarketSessionStatus(after4pmNormal, 'SPX', '2026-12-18', true).state).toBe('REGULAR_OPEN');

    // 2028 US holiday & early close coverage
    expect(getMarketSessionStatus(Date.UTC(2028, 6, 4, 15, 0, 0), 'SPY').state).toBe('CLOSED'); // Jul 4 2028
    expect(getMarketSessionStatus(Date.UTC(2028, 6, 3, 16, 30, 0), 'SPY').state).toBe('EARLY_CLOSE_SOON'); // Jul 3 2028 12:30 ET
  });

  it('scopes extended-hours GTH & Curb strictly to official Robinhood Cboe index symbols (SPX/SPXW/XSP/VIX/VIXW/RUT/RUTW)', () => {
    // 1. Symbol eligibility registry
    expect(Array.from(GTH_CURB_INDEX_SYMBOLS).sort()).toEqual([
      'RUT', 'RUTW', 'SPX', 'SPXW', 'VIX', 'VIXW', 'XSP',
    ]);
    for (const sym of ['SPX', 'spxw', 'XSP', 'VIX', 'VIXW', 'RUT', 'RUTW']) {
      expect(isGthCurbEligibleSymbol(sym)).toBe(true);
    }
    for (const sym of ['SPY', 'QQQ', 'NVDA', 'TSLA', 'NDX', 'NDXP', 'MRUT', 'DJX', '']) {
      expect(isGthCurbEligibleSymbol(sym)).toBe(false);
    }
    expect(GUARD_CHECK_CODES.EXTENDED_HOURS_MARKET_ORDER_BLOCKED).toBe(
      'EXTENDED_HOURS_MARKET_ORDER_BLOCKED',
    );

    // 2. Morning GTH (Thu 2026-12-17, EST = UTC-5)
    const thu0850Et = Date.UTC(2026, 11, 17, 13, 50, 0); // 08:50 ET
    const thu0924Et = Date.UTC(2026, 11, 17, 14, 24, 0); // 09:24 ET
    const thu0925Et = Date.UTC(2026, 11, 17, 14, 25, 0); // 09:25 ET (gap)
    const thu0926Et = Date.UTC(2026, 11, 17, 14, 26, 0); // 09:26 ET (gap)

    for (const sym of ['SPX', 'SPXW', 'XSP', 'VIX', 'VIXW', 'RUT', 'RUTW']) {
      const s0850 = getMarketSessionStatus(thu0850Et, sym, '2026-12-17');
      expect(s0850.state).toBe('EXTENDED_CURB');
      expect(s0850.label).toBe('GTH Live · Cboe Extended (until 9:25 ET)');
      expect(s0850.minutesToClose).toBe(35);
      expect(s0850.isExtendedHoursSession).toBe(true);
      expect(s0850.canSubmitPreMarket).toBe(false);

      const s0924 = getMarketSessionStatus(thu0924Et, sym, '2026-12-18');
      expect(s0924.state).toBe('EXTENDED_CURB');
      expect(s0924.minutesToClose).toBe(1);
      expect(s0924.isExtendedHoursSession).toBe(true);

      // 09:25-09:29 ET pre-open gap is CLOSED
      expect(getMarketSessionStatus(thu0925Et, sym, '2026-12-18').state).toBe('CLOSED');
      const s0926 = getMarketSessionStatus(thu0926Et, sym, '2026-12-18');
      expect(s0926.state).toBe('CLOSED');
      expect(s0926.minutesToClose).toBeNull();
      expect(s0926.isExtendedHoursSession).toBe(false);
    }

    // AM-settled expiring-today SPX is CLOSED even during morning GTH, while PM-settled 0DTE SPXW is live
    const fri0850Et = Date.UTC(2026, 11, 18, 13, 50, 0); // Fri 2026-12-18 08:50 ET
    expect(getMarketSessionStatus(fri0850Et, 'SPX', '2026-12-18', true).state).toBe('CLOSED');
    expect(getMarketSessionStatus(fri0850Et, 'SPXW', '2026-12-18', false).state).toBe('EXTENDED_CURB');

    // Non-GTH symbols (SPY, QQQ, NVDA, NDX, MRUT) are CLOSED at 08:50 ET with clear label
    for (const sym of ['SPY', 'QQQ', 'NVDA', 'NDX', 'MRUT']) {
      const st = getMarketSessionStatus(thu0850Et, sym, '2026-12-17');
      expect(st.state).toBe('CLOSED');
      expect(st.label).toBe('Pre-Market · Opens 9:30 ET (SPX/XSP/VIX/RUT live in GTH)');
      expect(st.canSubmitPreMarket).toBe(false);
      expect(st.isExtendedHoursSession).toBe(false);
    }

    // 3. Evening GTH: Sun 20:20 ET open, Sun 20:14 ET closed, Fri 20:20 ET closed, holiday handling
    const sun2014Et = Date.UTC(2026, 11, 14, 1, 14, 0); // Sun 2026-12-13 20:14 ET
    const sun2020Et = Date.UTC(2026, 11, 14, 1, 20, 0); // Sun 2026-12-13 20:20 ET
    const fri2020Et = Date.UTC(2026, 11, 19, 1, 20, 0); // Fri 2026-12-18 20:20 ET
    const mon2020Et = Date.UTC(2026, 11, 15, 1, 20, 0); // Mon 2026-12-14 20:20 ET

    expect(getMarketSessionStatus(sun2014Et, 'SPX', '2026-12-14').state).toBe('CLOSED');
    const sunGth = getMarketSessionStatus(sun2020Et, 'SPX', '2026-12-14');
    expect(sunGth.state).toBe('EXTENDED_CURB');
    expect(sunGth.label).toBe('GTH Live · Cboe Extended (until 9:25 ET)');
    expect(sunGth.minutesToClose).toBeNull();
    expect(sunGth.isExtendedHoursSession).toBe(true);
    expect(getMarketSessionStatus(sun2020Et, 'SPY', '2026-12-14').state).toBe('CLOSED');
    expect(getMarketSessionStatus(fri2020Et, 'SPX', '2026-12-21').state).toBe('CLOSED');

    // Mon 20:20 ET: next-day expiration open, today's already-expired 0DTE closed
    expect(getMarketSessionStatus(mon2020Et, 'SPX', '2026-12-15').state).toBe('EXTENDED_CURB');
    expect(getMarketSessionStatus(mon2020Et, 'SPX', '2026-12-14').state).toBe('CLOSED');

    // Holiday checks: Sun night before Monday Memorial Day (2026-05-25) stays CLOSED;
    // Mon Memorial Day 20:20 ET reopens for Tue; Thu night before Good Friday (2026-04-03) stays CLOSED
    const sunBeforeMemorialDay2020Et = Date.UTC(2026, 4, 25, 0, 20, 0); // Sun 2026-05-24 20:20 EDT
    const monMemorialDay2020Et = Date.UTC(2026, 4, 26, 0, 20, 0);       // Mon 2026-05-25 20:20 EDT
    const thuBeforeGoodFriday2020Et = Date.UTC(2026, 3, 3, 0, 20, 0);   // Thu 2026-04-02 20:20 EDT
    expect(getMarketSessionStatus(sunBeforeMemorialDay2020Et, 'SPX', '2026-05-26').state).toBe('CLOSED');
    expect(getMarketSessionStatus(monMemorialDay2020Et, 'SPX', '2026-05-26').state).toBe('EXTENDED_CURB');
    expect(getMarketSessionStatus(thuBeforeGoodFriday2020Et, 'SPX', '2026-04-06').state).toBe('CLOSED');

    // 4. Cboe Curb After-Hours (16:15-17:00 ET on non-early-close weekdays for non-expiring contracts)
    const thu1620Et = Date.UTC(2026, 11, 17, 21, 20, 0); // Thu 2026-12-17 16:20 ET
    const thu1700Et = Date.UTC(2026, 11, 17, 22, 0, 0);  // Thu 2026-12-17 17:00 ET
    const thu1701Et = Date.UTC(2026, 11, 17, 22, 1, 0);  // Thu 2026-12-17 17:01 ET

    const curbNonExp = getMarketSessionStatus(thu1620Et, 'SPX', '2026-12-18');
    expect(curbNonExp.state).toBe('EXTENDED_CURB');
    expect(curbNonExp.label).toBe('Curb Live · Cboe Extended (until 17:00 ET)');
    expect(curbNonExp.minutesToClose).toBe(40);
    expect(curbNonExp.isExtendedHoursSession).toBe(true);
    expect(curbNonExp.canSubmitPreMarket).toBe(false);

    // No expirationDate passed -> general Curb session is EXTENDED_CURB
    expect(getMarketSessionStatus(thu1620Et, 'XSP').state).toBe('EXTENDED_CURB');
    // 0DTE at 16:20 ET -> CLOSED; AM-settled expiring next trading day (Fri 12/18) -> CLOSED in Thu Curb
    expect(getMarketSessionStatus(thu1620Et, 'SPX', '2026-12-17').state).toBe('CLOSED');
    expect(getMarketSessionStatus(thu1620Et, 'SPXW', '2026-12-17').state).toBe('CLOSED');
    expect(getMarketSessionStatus(thu1620Et, 'SPX', '2026-12-18', true).state).toBe('CLOSED');
    expect(getMarketSessionStatus(thu1620Et, 'SPX', '2026-12-18', false).state).toBe('EXTENDED_CURB');
    // 17:00 / 17:01 ET -> CLOSED
    expect(getMarketSessionStatus(thu1700Et, 'SPX', '2026-12-18').state).toBe('CLOSED');
    expect(getMarketSessionStatus(thu1701Et, 'SPX', '2026-12-18').state).toBe('CLOSED');
    // Non-GTH symbols at 16:20 ET -> CLOSED
    for (const sym of ['SPY', 'NDX', 'MRUT']) {
      const st = getMarketSessionStatus(thu1620Et, sym, '2026-12-18');
      expect(st.state).toBe('CLOSED');
      expect(st.label).toBe('After-Hours · Opens 9:30 ET');
    }
    // Early-close day (Black Friday 2026-11-27) has no Curb session at 16:20 ET
    const earlyClose1620Et = Date.UTC(2026, 10, 27, 21, 20, 0);
    expect(getMarketSessionStatus(earlyClose1620Et, 'SPX', '2026-11-30').state).toBe('CLOSED');
  });

  it('isAllHoursIndexOrderEligible allows SPX/SPXW/XSP/VIX/RUT across maintenance gaps and weekends while blocking expired/AM-dead contracts and non-GTH symbols', () => {
    const thu2006Et = Date.UTC(2026, 11, 18, 1, 6, 0);   // Thu 2026-12-17 20:06 ET (between Curb and GTH)
    const thu0927Et = Date.UTC(2026, 11, 17, 14, 27, 0); // Thu 2026-12-17 09:27 ET (between GTH and RTH)
    const sat1400Et = Date.UTC(2026, 11, 19, 19, 0, 0);  // Sat 2026-12-19 14:00 ET (Weekend)

    for (const sym of ['SPX', 'SPXW', 'XSP', 'VIX', 'VIXW', 'RUT', 'RUTW']) {
      expect(isAllHoursIndexOrderEligible(thu2006Et, sym, '2026-12-18')).toBe(true);
      expect(isAllHoursIndexOrderEligible(thu0927Et, sym, '2026-12-17')).toBe(true);
      expect(isAllHoursIndexOrderEligible(sat1400Et, sym, '2026-12-21')).toBe(true);
    }

    // Non-GTH symbols stay false
    for (const sym of ['SPY', 'QQQ', 'NVDA', 'NDX', 'MRUT']) {
      expect(isAllHoursIndexOrderEligible(thu2006Et, sym, '2026-12-18')).toBe(false);
    }

    // Expired 0DTE after 16:00 ET and past expirations stay false
    expect(isAllHoursIndexOrderEligible(thu2006Et, 'SPX', '2026-12-17')).toBe(false);
    expect(isAllHoursIndexOrderEligible(thu2006Et, 'XSP', '2026-12-16')).toBe(false);

    // AM-settled contract expiring Fri 2026-12-18 stops trading Thu 16:15 ET -> false at Thu 20:06 ET, true for Mon 12/21
    expect(isAllHoursIndexOrderEligible(thu2006Et, 'SPX', '2026-12-18', true)).toBe(false);
    expect(isAllHoursIndexOrderEligible(thu2006Et, 'SPX', '2026-12-21', true)).toBe(true);
  });

  it('formatIntegerWithCommas and formatCentsDisplay match exact en-US formatting without Intl overhead', () => {
    expect(formatIntegerWithCommas(0)).toBe('0');
    expect(formatIntegerWithCommas(999)).toBe('999');
    expect(formatIntegerWithCommas(1000)).toBe('1,000');
    expect(formatIntegerWithCommas(1234567)).toBe('1,234,567');
    expect(formatIntegerWithCommas(-42500)).toBe('-42,500');
    expect(formatIntegerWithCommas(Number.NaN)).toBe('0');

    expect(formatCentsDisplay(0)).toBe('$0.00');
    expect(formatCentsDisplay(0, true)).toBe('$0.00');
    expect(formatCentsDisplay(5)).toBe('$0.05');
    expect(formatCentsDisplay(123456)).toBe('$1,234.56');
    expect(formatCentsDisplay(123456, true)).toBe('+$1,234.56');
    expect(formatCentsDisplay(-123456)).toBe('-$1,234.56');
    expect(formatCentsDisplay(-123456, true)).toBe('-$1,234.56');
    expect(formatCentsDisplay(123456789)).toBe('$1,234,567.89');
    expect(formatCentsDisplay(Number.POSITIVE_INFINITY)).toBe('$0.00');
  });

  it('formatSubCentsDisplay guards non-finite inputs, preserves 4 decimals below $1, and uses integer cent rounding', () => {
    expect(formatSubCentsDisplay(Number.NaN)).toBe('$0.00');
    expect(formatSubCentsDisplay(Number.POSITIVE_INFINITY)).toBe('$0.00');
    expect(formatSubCentsDisplay(Number.NEGATIVE_INFINITY)).toBe('$0.00');
    expect(formatSubCentsDisplay(0)).toBe('$0.00');
    expect(formatSubCentsDisplay(-0)).toBe('$0.00');
    // Sub-$1.00 with sub-penny digits preserves 4 decimals
    expect(formatSubCentsDisplay(4_525)).toBe('$0.4525');
    expect(formatSubCentsDisplay(-4_525)).toBe('-$0.4525');
    expect(formatSubCentsDisplay(5)).toBe('$0.0005');
    expect(formatSubCentsDisplay(9_999)).toBe('$0.9999');
    // Sub-$1.00 exact cents stays 2 decimals
    expect(formatSubCentsDisplay(4_500)).toBe('$0.45');
    // >= $1.00 uses integer cent rounding (avoids IEEE-754 (1.005).toFixed(2) === '1.00')
    expect(formatSubCentsDisplay(10_000)).toBe('$1.00');
    expect(formatSubCentsDisplay(10_050)).toBe('$1.01');
    expect(formatSubCentsDisplay(-10_050)).toBe('-$1.01');
    expect(formatSubCentsDisplay(26_000)).toBe('$2.60');
  });

  it('resolveOptionSessionRouting respects the 09:30 ET RTH boundary against stale overnightMarkOnly flags and routes GTH/All-Hours cleanly', () => {
    // 1. At 09:30 ET (REGULAR_OPEN) with stale cached overnightMarkOnly=true: must stay regular_hours & allow Market orders
    const rthOpenMs = Date.UTC(2026, 11, 21, 14, 30, 0); // Mon 2026-12-21 09:30 EST
    const rthRouting = resolveOptionSessionRouting({
      nowMs: rthOpenMs,
      symbol: 'XSP',
      expirationDate: '2026-12-23',
      overnightMarkOnly: true,
      overnightStaleRth: false,
      markSubCents: 13_300,
    });
    expect(rthRouting.isRthSession).toBe(true);
    expect(rthRouting.isLiveGth).toBe(false);
    expect(rthRouting.isExtendedOrAllHours).toBe(false);
    expect(rthRouting.marketHours).toBe('regular_hours');
    expect(rthRouting.marketOrdersBlocked).toBe(false);

    // 2. During live GTH overnight (21:15 ET) with live 24/5 mark: routes regular_curb_hours & blocks Market orders
    const gthEveningMs = Date.UTC(2026, 11, 22, 2, 15, 0); // Mon 2026-12-21 21:15 EST
    const gthRouting = resolveOptionSessionRouting({
      nowMs: gthEveningMs,
      symbol: 'XSP',
      expirationDate: '2026-12-23',
      overnightMarkOnly: true,
      overnightStaleRth: false,
      markSubCents: 13_300,
    });
    expect(gthRouting.isRthSession).toBe(false);
    expect(gthRouting.hasGthLiveMark).toBe(true);
    expect(gthRouting.isLiveGth).toBe(true);
    expect(gthRouting.marketHours).toBe('regular_curb_hours');
    expect(gthRouting.marketOrdersBlocked).toBe(true);

    // 3. During between-session gap (19:00 ET) for SPX: queues as isAllHoursQueued with regular_curb_hours
    const gapMs = Date.UTC(2026, 11, 22, 0, 0, 0); // Mon 2026-12-21 19:00 EST
    const gapRouting = resolveOptionSessionRouting({
      nowMs: gapMs,
      symbol: 'SPXW',
      expirationDate: '2026-12-23',
    });
    expect(gapRouting.isLiveGth).toBe(false);
    expect(gapRouting.isAllHoursQueued).toBe(true);
    expect(gapRouting.marketHours).toBe('regular_curb_hours');
    expect(gapRouting.marketOrdersBlocked).toBe(true);
  });

  it('resolves US equity trading days, RTH session windows, and UTC-midnight interday bar dates accurately', () => {
    expect(isUsEquityTradingDay('2026-12-22')).toBe(true);  // Tue
    expect(isUsEquityTradingDay('2026-12-25')).toBe(false); // Christmas holiday
    expect(isUsEquityTradingDay('2026-12-26')).toBe(false); // Saturday

    // EST regular trading day: Tue Dec 22, 2026 (09:30–16:00 EST = 14:30–21:00 UTC)
    const tueWin = getUsEquityRegularSessionWindowMs(Date.UTC(2026, 11, 22, 18, 48, 0));
    expect(tueWin).toEqual({
      dateStr: '2026-12-22',
      openMs: Date.UTC(2026, 11, 22, 14, 30, 0),
      closeMs: Date.UTC(2026, 11, 22, 21, 0, 0),
    });

    // EDT regular trading day: Mon Jun 8, 2026 (09:30–16:00 EDT = 13:30–20:00 UTC)
    const edtWin = getUsEquityRegularSessionWindowMs(Date.UTC(2026, 5, 8, 16, 0, 0));
    expect(edtWin).toEqual({
      dateStr: '2026-06-08',
      openMs: Date.UTC(2026, 5, 8, 13, 30, 0),
      closeMs: Date.UTC(2026, 5, 8, 20, 0, 0),
    });

    // Early close day: Black Friday Nov 27, 2026 (09:30–13:00 EST = 14:30–18:00 UTC)
    const earlyWin = getUsEquityRegularSessionWindowMs(Date.UTC(2026, 10, 27, 16, 0, 0));
    expect(earlyWin).toEqual({
      dateStr: '2026-11-27',
      openMs: Date.UTC(2026, 10, 27, 14, 30, 0),
      closeMs: Date.UTC(2026, 10, 27, 18, 0, 0),
    });

    // Weekend & holiday return null
    expect(getUsEquityRegularSessionWindowMs(Date.UTC(2026, 11, 25, 16, 0, 0))).toBeNull();
    expect(getUsEquityRegularSessionWindowMs(Date.UTC(2026, 11, 26, 16, 0, 0))).toBeNull();

    // UTC-midnight Robinhood daily bar must keep its UTC calendar date (NOT shift back 1 day to ET!)
    expect(getInterdayBarDateStr(Date.UTC(2026, 11, 22, 0, 0, 0) / 1000)).toBe('2026-12-22');
    // Non-midnight timestamps (sim 13:30Z or EST midnight 05:00Z) resolve in ET
    expect(getInterdayBarDateStr(Date.UTC(2026, 11, 22, 13, 30, 0) / 1000)).toBe('2026-12-22');
    expect(getInterdayBarDateStr(Date.UTC(2026, 11, 22, 5, 0, 0) / 1000)).toBe('2026-12-22');

    // Week period key anchors to ISO Monday even on holiday-shortened weeks (MLK Mon 2026-01-19 -> Tue 2026-01-20)
    expect(getInterdayPeriodKey('2026-01-20', 'week')).toBe('2026-01-19');
    expect(getInterdayPeriodKey('2026-01-22', 'week')).toBe('2026-01-19');
    expect(getInterdayPeriodKey('2026-12-22', 'month')).toBe('2026-12');
    expect(getInterdayPeriodStartUtcSec('2026-12-22', 'day')).toBe(Date.UTC(2026, 11, 22) / 1000);
    expect(getInterdayPeriodStartUtcSec('2026-12-22', 'week')).toBe(Date.UTC(2026, 11, 21) / 1000);
    expect(getInterdayPeriodStartUtcSec('2026-12-22', 'month')).toBe(Date.UTC(2026, 11, 1) / 1000);
  });

  it('P1-S3: is24HourMarketOpen closes 20:00–23:59 ET on eves of Tue–Fri and Mon US market holidays while keeping After-Hours and post-holiday reopens accurate', () => {
    // Wed 2026-11-25 19:59 EST (After-Hours before Thanksgiving) -> open
    expect(is24HourMarketOpen(Date.UTC(2026, 10, 26, 0, 59, 0))).toBe(true);
    // Wed 2026-11-25 20:00 EST (eve of Thu Thanksgiving 2026-11-26) -> closed
    const thanksgivingEveMs = Date.UTC(2026, 10, 26, 1, 0, 0);
    expect(is24HourMarketOpen(thanksgivingEveMs)).toBe(false);
    expect(getEquityMarketSessionStatus(thanksgivingEveMs).state).toBe('CLOSED');

    // Thu 2026-11-26 20:00 EST (Thanksgiving night before Black Friday 2026-11-27 trading day) -> open
    const thanksgivingNightMs = Date.UTC(2026, 10, 27, 1, 0, 0);
    expect(is24HourMarketOpen(thanksgivingNightMs)).toBe(true);
    expect(getEquityMarketSessionStatus(thanksgivingNightMs).state).toBe('OVERNIGHT_24H');

    // Thu 2026-04-02 20:30 EDT (eve of Good Friday 2026-04-03) -> closed
    const goodFridayEveMs = Date.UTC(2026, 3, 3, 0, 30, 0);
    expect(is24HourMarketOpen(goodFridayEveMs)).toBe(false);
    expect(getEquityMarketSessionStatus(goodFridayEveMs).state).toBe('CLOSED');

    // Thu 2026-06-18 20:00 EDT (eve of Fri Juneteenth 2026-06-19) -> closed
    expect(is24HourMarketOpen(Date.UTC(2026, 5, 19, 0, 0, 0))).toBe(false);

    // Thu 2026-12-24 20:00 EST (Christmas Eve before Fri 2026-12-25) -> closed
    const christmasEveMs = Date.UTC(2026, 11, 25, 1, 0, 0);
    expect(is24HourMarketOpen(christmasEveMs)).toBe(false);
    expect(getEquityMarketSessionStatus(christmasEveMs).state).toBe('CLOSED');

    // Sun 2026-01-18 20:00 EST (Sun eve of Mon MLK Day 2026-01-19) -> closed
    expect(is24HourMarketOpen(Date.UTC(2026, 0, 19, 1, 0, 0))).toBe(false);
    // Mon 2026-01-19 20:00 EST (MLK Day night before Tue 2026-01-20) -> open
    expect(is24HourMarketOpen(Date.UTC(2026, 0, 20, 1, 0, 0))).toBe(true);

    // Mon 2028-07-03 20:00 EDT (eve of Tue Jul 4 2028 holiday) -> closed
    expect(is24HourMarketOpen(Date.UTC(2028, 6, 4, 0, 0, 0))).toBe(false);
  });
});
