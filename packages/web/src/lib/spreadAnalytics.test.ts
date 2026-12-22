import { describe, expect, it } from 'vitest';
import {
  PENNY_MIN_TICKS,
  roundToTick,
  STANDARD_MIN_TICKS,
  stepPriceByTicks,
  SUBCENTS_PER_DOLLAR,
  type OptionContractQuote,
} from '@better-robinhood/shared';
import {
  bsOptionPrice,
  buildStrategyPresetLegs,
  computeComboGreeks,
  computeComboPayoff,
  computeComboQuotes,
  resolveSpreadMinTicks,
  type SpreadLegInput,
} from './spreadAnalytics';

function makeQuote(
  optionType: 'call' | 'put',
  strikeDollars: number,
  bidDollars: number,
  askDollars: number,
  expirationDate = '2026-12-25',
  delta = optionType === 'call' ? 0.5 : -0.5,
): OptionContractQuote {
  const bidSubCents = Math.round(bidDollars * SUBCENTS_PER_DOLLAR);
  const askSubCents = Math.round(askDollars * SUBCENTS_PER_DOLLAR);
  return {
    optionId: `opt-SPY-${expirationDate}-${strikeDollars}-${optionType}`,
    chainId: 'chain-SPY',
    symbol: 'SPY',
    expirationDate,
    strikeSubCents: Math.round(strikeDollars * SUBCENTS_PER_DOLLAR),
    optionType,
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents,
    askSubCents,
    markSubCents: Math.round((bidSubCents + askSubCents) / 2),
    lastTradeSubCents: Math.round((bidSubCents + askSubCents) / 2),
    priorCloseSubCents: Math.round((bidSubCents + askSubCents) / 2),
    delta,
    gamma: 0.04,
    theta: -0.08,
    vega: 0.12,
    impliedVolatility: 0.22,
    openInterest: 1000,
    volume: 250,
    quoteAsOfMs: Date.UTC(2026, 11, 18, 15, 0),
  };
}

describe('spreadAnalytics', () => {
  it('computes exact vertical bull call spread payoff, max profit/loss, and breakeven', () => {
    const legs: SpreadLegInput[] = [
      {
        id: 'l1',
        optionId: 'c580',
        symbol: 'SPY',
        optionType: 'call',
        action: 'BTO',
        strike: 580,
        expirationDate: '2026-12-25',
        ratio: 1,
        bid: 4.0,
        ask: 4.2,
        mark: 4.1,
        iv: 0.22,
        delta: 0.58,
        gamma: 0.04,
        theta: -0.09,
        vega: 0.14,
        dte: 7,
      },
      {
        id: 'l2',
        optionId: 'c585',
        symbol: 'SPY',
        optionType: 'call',
        action: 'STO',
        strike: 585,
        expirationDate: '2026-12-25',
        ratio: 1,
        bid: 1.9,
        ask: 2.1,
        mark: 2.0,
        iv: 0.21,
        delta: 0.34,
        gamma: 0.03,
        theta: -0.07,
        vega: 0.11,
        dte: 7,
      },
    ];

    const quotes = computeComboQuotes(legs);
    expect(quotes.direction).toBe('debit');
    expect(quotes.midDollars).toBeCloseTo(2.1, 4);
    expect(quotes.bidDollars).toBeCloseTo(1.9, 4); // 4.0 - 2.1
    expect(quotes.askDollars).toBeCloseTo(2.3, 4); // 4.2 - 1.9

    const payoff = computeComboPayoff(legs, {
      netPriceDollars: 2.0,
      direction: 'debit',
      underlyingPrice: 582,
      quantity: 2,
      multiplier: 100,
    });

    // Width = $5, debit = $2 => max profit = $3 * 200 = $600, max loss = -$2 * 200 = -$400
    expect(payoff.maxProfitDollars).toBeCloseTo(600, 1);
    expect(payoff.maxLossDollars).toBeCloseTo(-400, 1);
    expect(payoff.breakevens).toHaveLength(1);
    expect(payoff.breakevens[0]).toBeCloseTo(582, 1);
    expect(payoff.riskRewardRatio).toBeCloseTo(1.5, 2);

    const greeks = computeComboGreeks(legs, 2);
    expect(greeks.hasAllGreeks).toBe(true);
    expect(greeks.delta).toBeCloseTo((0.58 - 0.34) * 2, 4);
    expect(greeks.theta).toBeCloseTo((-0.09 - -0.07) * 2, 4);
  });

  it('computes 4-leg Iron Condor credit spread with 2 breakevens and defined max profit/loss', () => {
    const legs: SpreadLegInput[] = [
      {
        id: 'lp',
        optionId: 'p570',
        symbol: 'SPY',
        optionType: 'put',
        action: 'BTO',
        strike: 570,
        expirationDate: '2026-12-25',
        ratio: 1,
        bid: 0.8,
        ask: 0.9,
        mark: 0.85,
        dte: 7,
      },
      {
        id: 'sp',
        optionId: 'p575',
        symbol: 'SPY',
        optionType: 'put',
        action: 'STO',
        strike: 575,
        expirationDate: '2026-12-25',
        ratio: 1,
        bid: 1.8,
        ask: 1.9,
        mark: 1.85,
        dte: 7,
      },
      {
        id: 'sc',
        optionId: 'c590',
        symbol: 'SPY',
        optionType: 'call',
        action: 'STO',
        strike: 590,
        expirationDate: '2026-12-25',
        ratio: 1,
        bid: 1.7,
        ask: 1.8,
        mark: 1.75,
        dte: 7,
      },
      {
        id: 'lc',
        optionId: 'c595',
        symbol: 'SPY',
        optionType: 'call',
        action: 'BTO',
        strike: 595,
        expirationDate: '2026-12-25',
        ratio: 1,
        bid: 0.7,
        ask: 0.8,
        mark: 0.75,
        dte: 7,
      },
    ];

    const quotes = computeComboQuotes(legs);
    expect(quotes.direction).toBe('credit');
    expect(quotes.midDollars).toBeCloseTo(2.0, 4); // (1.85 - 0.85) + (1.75 - 0.75)

    const payoff = computeComboPayoff(legs, {
      netPriceDollars: 2.0,
      direction: 'credit',
      underlyingPrice: 582.5,
      quantity: 1,
    });

    // Max profit = $2.00 * 100 = $200; wing width = $5 => max loss = -($5 - $2) * 100 = -$300
    expect(payoff.maxProfitDollars).toBeCloseTo(200, 1);
    expect(payoff.maxLossDollars).toBeCloseTo(-300, 1);
    expect(payoff.breakevens).toHaveLength(2);
    expect(payoff.breakevens[0]).toBeCloseTo(573, 1);
    expect(payoff.breakevens[1]).toBeCloseTo(592, 1);
  });

  it('detects unlimited upside profit for a Long Straddle and 2 breakevens', () => {
    const legs: SpreadLegInput[] = [
      {
        id: 'c',
        optionId: 'c580',
        symbol: 'SPY',
        optionType: 'call',
        action: 'BTO',
        strike: 580,
        expirationDate: '2026-12-25',
        ratio: 1,
        bid: 4.0,
        ask: 4.0,
        mark: 4.0,
        dte: 7,
      },
      {
        id: 'p',
        optionId: 'p580',
        symbol: 'SPY',
        optionType: 'put',
        action: 'BTO',
        strike: 580,
        expirationDate: '2026-12-25',
        ratio: 1,
        bid: 4.0,
        ask: 4.0,
        mark: 4.0,
        dte: 7,
      },
    ];

    const payoff = computeComboPayoff(legs, {
      netPriceDollars: 8.0,
      direction: 'debit',
      underlyingPrice: 580,
      quantity: 1,
    });

    expect(payoff.maxProfitDollars).toBeNull(); // unbounded upside
    expect(payoff.maxLossDollars).toBeCloseTo(-800, 1);
    expect(payoff.breakevens).toHaveLength(2);
    expect(payoff.breakevens[0]).toBeCloseTo(572, 1);
    expect(payoff.breakevens[1]).toBeCloseTo(588, 1);
  });

  it('builds all strategy presets from live OptionContractQuote[] chains', () => {
    const exp1 = '2026-12-25';
    const exp2 = '2027-01-02';
    const strikes = [570, 575, 580, 585, 590];
    const quotes: OptionContractQuote[] = [];
    for (const exp of [exp1, exp2]) {
      for (const k of strikes) {
        quotes.push(makeQuote('call', k, Math.max(0.5, 582 - k + 2), Math.max(0.6, 582 - k + 2.2), exp));
        quotes.push(makeQuote('put', k, Math.max(0.5, k - 582 + 2), Math.max(0.6, k - 582 + 2.2), exp));
      }
    }

    expect(buildStrategyPresetLegs('bull_call_spread', quotes, 580, exp1)).toHaveLength(2);
    expect(buildStrategyPresetLegs('bear_put_spread', quotes, 580, exp1)).toHaveLength(2);
    expect(buildStrategyPresetLegs('bull_put_spread', quotes, 580, exp1)).toHaveLength(2);
    expect(buildStrategyPresetLegs('bear_call_spread', quotes, 580, exp1)).toHaveLength(2);
    expect(buildStrategyPresetLegs('iron_condor', quotes, 580, exp1)).toHaveLength(4);
    expect(buildStrategyPresetLegs('straddle', quotes, 580, exp1)).toHaveLength(2);
    expect(buildStrategyPresetLegs('strangle', quotes, 580, exp1)).toHaveLength(2);

    const fly = buildStrategyPresetLegs('butterfly', quotes, 580, exp1);
    expect(fly).toHaveLength(3);
    expect(fly.map((l) => l.ratio)).toEqual([1, 2, 1]);

    const cal = buildStrategyPresetLegs('calendar', quotes, 580, exp1);
    expect(cal).toHaveLength(2);
    expect(cal[0]?.expirationDate).toBe(exp1);
    expect(cal[1]?.expirationDate).toBe(exp2);
  });

  it('prices ATM options monotonically with time in Black-Scholes', () => {
    const pShort = bsOptionPrice('call', 100, 100, 7 / 365, 0.25);
    const pLong = bsOptionPrice('call', 100, 100, 30 / 365, 0.25);
    expect(pLong).toBeGreaterThan(pShort);
    expect(pShort).toBeGreaterThan(0);
  });

  it('Round-2 P1 #4: resolveSpreadMinTicks matches server resolveMultiLegMinTicks and rounds combo quotes on nickel/dime options', () => {
    expect(resolveSpreadMinTicks([])).toEqual(PENNY_MIN_TICKS);
    expect(resolveSpreadMinTicks([null, undefined])).toEqual(PENNY_MIN_TICKS);
    expect(resolveSpreadMinTicks([PENNY_MIN_TICKS, PENNY_MIN_TICKS])).toEqual(PENNY_MIN_TICKS);
    expect(resolveSpreadMinTicks([PENNY_MIN_TICKS, STANDARD_MIN_TICKS])).toEqual(
      STANDARD_MIN_TICKS,
    );
    expect(
      resolveSpreadMinTicks([
        { belowTickSubCents: 100, aboveTickSubCents: 500, cutoffPriceSubCents: 50_000 },
        { belowTickSubCents: 500, aboveTickSubCents: 1_000, cutoffPriceSubCents: 30_000 },
        { belowTickSubCents: 200, aboveTickSubCents: 500, cutoffPriceSubCents: 0 },
      ]),
    ).toEqual({
      belowTickSubCents: 500,
      aboveTickSubCents: 1_000,
      cutoffPriceSubCents: 30_000,
    });

    const spreadTicks = resolveSpreadMinTicks([PENNY_MIN_TICKS, STANDARD_MIN_TICKS]);
    // Below $3.00 -> $0.05 tick; at/above $3.00 -> $0.10 tick
    expect(roundToTick(12_300, spreadTicks, 'nearest')).toBe(12_500);
    expect(roundToTick(31_400, spreadTicks, 'nearest')).toBe(31_000);
    expect(stepPriceByTicks(30_000, 1, spreadTicks)).toBe(31_000);
    expect(stepPriceByTicks(30_000, -1, spreadTicks)).toBe(29_500);

    // computeComboQuotes respects spreadTicks instead of forcing penny rounding
    const spxLegs: SpreadLegInput[] = [
      {
        id: 'l1',
        optionId: 'spx-c1',
        symbol: 'SPX',
        optionType: 'call',
        action: 'BTO',
        strike: 5800,
        expirationDate: '2026-12-25',
        ratio: 1,
        bid: 4.13,
        ask: 4.33,
        mark: 4.23,
        dte: 7,
      },
      {
        id: 'l2',
        optionId: 'spx-c2',
        symbol: 'SPX',
        optionType: 'call',
        action: 'STO',
        strike: 5810,
        expirationDate: '2026-12-25',
        ratio: 1,
        bid: 1.0,
        ask: 1.2,
        mark: 1.1,
        dte: 7,
      },
    ];
    const combo = computeComboQuotes(spxLegs, spreadTicks);
    // Mid is $3.13 -> rounded to $0.10 tick = $3.10 (31_000 sub-cents), NOT $3.13!
    expect(combo.midSubCents).toBe(31_000);

    // Zero-quote fallback uses Math.max(1, minTicks.belowTickSubCents) (500 = $0.05 on STANDARD_MIN_TICKS, not 100!)
    const zeroCombo = computeComboQuotes([], STANDARD_MIN_TICKS);
    expect(zeroCombo.bidSubCents).toBe(500);
    expect(zeroCombo.midSubCents).toBe(500);
    expect(zeroCombo.askSubCents).toBe(500);
  });
});
