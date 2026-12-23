import {
  GexProfileResponseSchema,
  PENNY_MIN_TICKS,
  SUBCENTS_PER_DOLLAR,
  type OptionContractQuote,
} from '@better-robinhood/shared';
import { describe, expect, it } from 'vitest';
import { computeGexProfile } from './gexProfile.js';

function makeQuote(overrides: Partial<OptionContractQuote> & {
  optionId: string;
  strikeSubCents: number;
  optionType: 'call' | 'put';
}): OptionContractQuote {
  return {
    chainId: 'chain-1',
    symbol: 'SPY',
    expirationDate: '2026-12-24',
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents: 10_000,
    askSubCents: 10_500,
    markSubCents: 10_250,
    lastTradeSubCents: 10_250,
    priorCloseSubCents: 10_000,
    delta: overrides.optionType === 'call' ? 0.5 : -0.5,
    gamma: 0.02,
    theta: -0.05,
    vega: 0.1,
    impliedVolatility: 0.2,
    openInterest: 1000,
    volume: 250,
    quoteAsOfMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe('computeGexProfile', () => {
  const spotSubCents = 500 * SUBCENTS_PER_DOLLAR; // $500.00
  const asOfMs = 1_700_000_000_000;

  it('computes Call Wall, Put Wall, Top OI, Max Pain, and Gamma Flip with linear interpolation', () => {
    // spot = $500 -> mult * spot^2 * 0.01 = 100 * 250_000 * 0.01 = 250_000
    // Strike 490: put gamma 0.02, OI 4000 => putGex = -0.02 * 4000 * 250_000 = -20_000_000; call OI 200, gamma 0.01 => +500_000 => net = -19_500_000
    // Strike 495: put gamma 0.02, OI 1000 => putGex = -5_000_000; call OI 500, gamma 0.01 => +1_250_000 => net = -3_750_000
    // Strike 500: put gamma 0.01, OI 1000 => putGex = -2_500_000; call OI 2000, gamma 0.02 => +10_000_000 => net = +7_500_000
    // Strike 505: put gamma 0.01, OI 300 => putGex = -750_000; call OI 5000, gamma 0.02 => +25_000_000 => net = +24_250_000
    const quotes: OptionContractQuote[] = [
      makeQuote({ optionId: 'c505', strikeSubCents: 505 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.02, openInterest: 5000, volume: 400 }),
      makeQuote({ optionId: 'p505', strikeSubCents: 505 * SUBCENTS_PER_DOLLAR, optionType: 'put', gamma: 0.01, openInterest: 300, volume: 50 }),
      makeQuote({ optionId: 'c490', strikeSubCents: 490 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.01, openInterest: 200, volume: 30 }),
      makeQuote({ optionId: 'p490', strikeSubCents: 490 * SUBCENTS_PER_DOLLAR, optionType: 'put', gamma: 0.02, openInterest: 4000, volume: 350 }),
      makeQuote({ optionId: 'c495', strikeSubCents: 495 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.01, openInterest: 500, volume: 80 }),
      makeQuote({ optionId: 'p495', strikeSubCents: 495 * SUBCENTS_PER_DOLLAR, optionType: 'put', gamma: 0.02, openInterest: 1000, volume: 120 }),
      makeQuote({ optionId: 'c500', strikeSubCents: 500 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.02, openInterest: 2000, volume: 600 }),
      makeQuote({ optionId: 'p500', strikeSubCents: 500 * SUBCENTS_PER_DOLLAR, optionType: 'put', gamma: 0.01, openInterest: 1000, volume: 200 }),
    ];

    const res = computeGexProfile({
      symbol: ' spy ',
      spotSubCents,
      quotes,
      expirationsIncluded: ['2026-12-24'],
      availableExpirations: ['2026-12-24', '2026-12-31'],
      asOfMs,
    });

    expect(() => GexProfileResponseSchema.parse(res)).not.toThrow();
    expect(res.ok).toBe(true);
    expect(res.symbol).toBe('SPY');
    expect(res.strikes.map((s) => s.strikeSubCents)).toEqual([
      490 * SUBCENTS_PER_DOLLAR,
      495 * SUBCENTS_PER_DOLLAR,
      500 * SUBCENTS_PER_DOLLAR,
      505 * SUBCENTS_PER_DOLLAR,
    ]);

    expect(res.callWallStrikeSubCents).toBe(505 * SUBCENTS_PER_DOLLAR);
    expect(res.putWallStrikeSubCents).toBe(490 * SUBCENTS_PER_DOLLAR);
    expect(res.topOiStrikeSubCents).toBe(505 * SUBCENTS_PER_DOLLAR); // 5300 total OI

    // Net GEX sum: -19.5M - 3.75M + 7.5M + 24.25M = +8.5M
    expect(res.netGexDollars).toBeCloseTo(8_500_000, 4);

    // Gamma flip between 495 (-3.75M) and 500 (+7.5M):
    // 495 + (3.75 / 11.25) * 5 = 495 + 1.666666... = 496.6667 => 4_966_667 sub-cents
    expect(res.gammaFlipStrikeSubCents).toBe(
      Math.round((495 + (3.75 / 11.25) * 5) * SUBCENTS_PER_DOLLAR),
    );

    // Max Pain verification:
    // S=490: puts above => 1000*5 + 1000*10 + 300*15 = 19,500
    // S=495: calls below 200*5=1000; puts above 1000*5 + 300*10 = 8000 => 9,000
    // S=500: calls below 200*10 + 500*5 = 4500; puts above 300*5 = 1500 => 6,000 (minimum)
    // S=505: calls below 200*15 + 500*10 + 2000*5 = 18,000
    expect(res.maxPainStrikeSubCents).toBe(500 * SUBCENTS_PER_DOLLAR);
  });

  it('picks the gamma flip closest to spot when multiple sign crossings exist', () => {
    const quotes: OptionContractQuote[] = [
      // Flip #1 between 480 (-1M) and 485 (+1M) => 482.5
      makeQuote({ optionId: 'p480', strikeSubCents: 480 * SUBCENTS_PER_DOLLAR, optionType: 'put', gamma: 0.02, openInterest: 200 }),
      makeQuote({ optionId: 'c485', strikeSubCents: 485 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.02, openInterest: 200 }),
      // Flip #2 between 495 (+1M) and 500 (-1M) => 497.5 (closest to spot 500)
      makeQuote({ optionId: 'c495', strikeSubCents: 495 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.02, openInterest: 200 }),
      makeQuote({ optionId: 'p500', strikeSubCents: 500 * SUBCENTS_PER_DOLLAR, optionType: 'put', gamma: 0.02, openInterest: 200 }),
    ];

    const res = computeGexProfile({
      symbol: 'SPY',
      spotSubCents: 499 * SUBCENTS_PER_DOLLAR,
      quotes,
      expirationsIncluded: ['2026-12-24'],
      availableExpirations: ['2026-12-24'],
      asOfMs,
    });

    expect(res.gammaFlipStrikeSubCents).toBe(Math.round(497.5 * SUBCENTS_PER_DOLLAR));
  });

  it('handles exact zero-net-GEX strike flanked by opposite signs', () => {
    const quotes: OptionContractQuote[] = [
      makeQuote({ optionId: 'p490', strikeSubCents: 490 * SUBCENTS_PER_DOLLAR, optionType: 'put', gamma: 0.02, openInterest: 500 }),
      makeQuote({ optionId: 'c500', strikeSubCents: 500 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.02, openInterest: 500 }),
      makeQuote({ optionId: 'p500', strikeSubCents: 500 * SUBCENTS_PER_DOLLAR, optionType: 'put', gamma: 0.02, openInterest: 500 }),
      makeQuote({ optionId: 'c510', strikeSubCents: 510 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.02, openInterest: 1000 }),
    ];

    const res = computeGexProfile({
      symbol: 'SPY',
      spotSubCents,
      quotes,
      expirationsIncluded: ['2026-12-24'],
      availableExpirations: ['2026-12-24'],
      asOfMs,
    });

    expect(res.gammaFlipStrikeSubCents).toBe(500 * SUBCENTS_PER_DOLLAR);
  });

  it('returns null gamma flip when all strikes have the same sign or fewer than 2 strikes', () => {
    const allPositive = computeGexProfile({
      symbol: 'SPY',
      spotSubCents,
      quotes: [
        makeQuote({ optionId: 'c495', strikeSubCents: 495 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.02, openInterest: 500 }),
        makeQuote({ optionId: 'c505', strikeSubCents: 505 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.02, openInterest: 800 }),
      ],
      expirationsIncluded: ['2026-12-24'],
      availableExpirations: ['2026-12-24'],
      asOfMs,
    });
    expect(allPositive.gammaFlipStrikeSubCents).toBeNull();

    const singleStrike = computeGexProfile({
      symbol: 'SPY',
      spotSubCents,
      quotes: [
        makeQuote({ optionId: 'c500', strikeSubCents: 500 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0.02, openInterest: 500 }),
      ],
      expirationsIncluded: ['2026-12-24'],
      availableExpirations: ['2026-12-24'],
      asOfMs,
    });
    expect(singleStrike.gammaFlipStrikeSubCents).toBeNull();
  });

  it('falls back to largest call/put open interest for walls when all gammas are zero or null', () => {
    const quotes: OptionContractQuote[] = [
      makeQuote({ optionId: 'c495', strikeSubCents: 495 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: 0, openInterest: 1500 }),
      makeQuote({ optionId: 'c505', strikeSubCents: 505 * SUBCENTS_PER_DOLLAR, optionType: 'call', gamma: null, openInterest: 4200 }),
      makeQuote({ optionId: 'p490', strikeSubCents: 490 * SUBCENTS_PER_DOLLAR, optionType: 'put', gamma: 0, openInterest: 3100 }),
      makeQuote({ optionId: 'p500', strikeSubCents: 500 * SUBCENTS_PER_DOLLAR, optionType: 'put', gamma: null, openInterest: 900 }),
    ];

    const res = computeGexProfile({
      symbol: 'QQQ',
      spotSubCents,
      quotes,
      expirationsIncluded: ['2026-12-24'],
      availableExpirations: ['2026-12-24'],
      asOfMs,
    });

    expect(() => GexProfileResponseSchema.parse(res)).not.toThrow();
    expect(res.netGexDollars).toBe(0);
    expect(res.callWallStrikeSubCents).toBe(505 * SUBCENTS_PER_DOLLAR);
    expect(res.putWallStrikeSubCents).toBe(490 * SUBCENTS_PER_DOLLAR);
    expect(res.gammaFlipStrikeSubCents).toBeNull();
    expect(res.topOiStrikeSubCents).toBe(505 * SUBCENTS_PER_DOLLAR);
    expect(res.maxPainStrikeSubCents).not.toBeNull();
  });

  it('aggregates multiple expirations at the same strike and respects multiplier', () => {
    const strike500 = 500 * SUBCENTS_PER_DOLLAR;
    const quotes: OptionContractQuote[] = [
      makeQuote({
        optionId: 'c500-e1',
        expirationDate: '2026-12-24',
        strikeSubCents: strike500,
        optionType: 'call',
        gamma: 0.03,
        openInterest: 1000,
        volume: 120,
        multiplier: 100,
      }),
      makeQuote({
        optionId: 'c500-e2',
        expirationDate: '2026-12-31',
        strikeSubCents: strike500,
        optionType: 'call',
        gamma: 0.01,
        openInterest: 2000,
        volume: 300,
        multiplier: 100,
      }),
      makeQuote({
        optionId: 'p500-e1',
        expirationDate: '2026-12-24',
        strikeSubCents: strike500,
        optionType: 'put',
        gamma: 0.02,
        openInterest: 500,
        volume: 90,
        multiplier: 100,
      }),
      makeQuote({
        optionId: 'p500-e2',
        expirationDate: '2026-12-31',
        strikeSubCents: strike500,
        optionType: 'put',
        gamma: 0.01,
        openInterest: 1000,
        volume: 110,
        multiplier: 100,
      }),
    ];

    const res = computeGexProfile({
      symbol: 'SPY',
      spotSubCents,
      quotes,
      expirationsIncluded: ['2026-12-24', '2026-12-31'],
      availableExpirations: ['2026-12-24', '2026-12-31', '2027-01-15'],
      asOfMs,
    });

    expect(res.strikes).toHaveLength(1);
    const level = res.strikes[0]!;
    // call: (0.03*1000 + 0.01*2000) * 100 * 500^2 * 0.01 = 50 * 250_000 = 12_500_000
    // put: -(0.02*500 + 0.01*1000) * 250_000 = -20 * 250_000 = -5_000_000
    expect(level.callGexDollars).toBeCloseTo(12_500_000, 4);
    expect(level.putGexDollars).toBeCloseTo(-5_000_000, 4);
    expect(level.netGexDollars).toBeCloseTo(7_500_000, 4);
    expect(level.callOpenInterest).toBe(3000);
    expect(level.putOpenInterest).toBe(1500);
    expect(level.callVolume).toBe(420);
    expect(level.putVolume).toBe(200);
  });

  it('tie-breaks Max Pain closest to spot and handles empty quotes & zero OI', () => {
    // Symmetric call OI at 490 and put OI at 510: both 490, 500, 510 have identical payout (1000 * 20 = 20000)
    // Tie-break must pick 500 (closest to spot 500).
    const tieRes = computeGexProfile({
      symbol: 'SPY',
      spotSubCents: 500 * SUBCENTS_PER_DOLLAR,
      quotes: [
        makeQuote({ optionId: 'c490', strikeSubCents: 490 * SUBCENTS_PER_DOLLAR, optionType: 'call', openInterest: 1000 }),
        makeQuote({ optionId: 'c500', strikeSubCents: 500 * SUBCENTS_PER_DOLLAR, optionType: 'call', openInterest: 0 }),
        makeQuote({ optionId: 'p510', strikeSubCents: 510 * SUBCENTS_PER_DOLLAR, optionType: 'put', openInterest: 1000 }),
      ],
      expirationsIncluded: ['2026-12-24'],
      availableExpirations: ['2026-12-24'],
      asOfMs,
    });
    expect(tieRes.maxPainStrikeSubCents).toBe(500 * SUBCENTS_PER_DOLLAR);

    // Empty quotes and invalid strikeSubCents <= 0
    const emptyRes = computeGexProfile({
      symbol: 'SPY',
      spotSubCents,
      quotes: [
        makeQuote({ optionId: 'bad', strikeSubCents: 0, optionType: 'call', openInterest: 100 }),
      ],
      expirationsIncluded: [],
      availableExpirations: [],
      asOfMs,
    });
    expect(() => GexProfileResponseSchema.parse(emptyRes)).not.toThrow();
    expect(emptyRes.strikes).toEqual([]);
    expect(emptyRes.netGexDollars).toBe(0);
    expect(emptyRes.callWallStrikeSubCents).toBeNull();
    expect(emptyRes.putWallStrikeSubCents).toBeNull();
    expect(emptyRes.gammaFlipStrikeSubCents).toBeNull();
    expect(emptyRes.maxPainStrikeSubCents).toBeNull();
    expect(emptyRes.topOiStrikeSubCents).toBeNull();

    // Zero OI across all strikes -> maxPain and topOi must be null
    const zeroOiRes = computeGexProfile({
      symbol: 'SPY',
      spotSubCents,
      quotes: [
        makeQuote({ optionId: 'c500', strikeSubCents: 500 * SUBCENTS_PER_DOLLAR, optionType: 'call', openInterest: 0, volume: 0 }),
      ],
      expirationsIncluded: ['2026-12-24'],
      availableExpirations: ['2026-12-24'],
      asOfMs,
    });
    expect(zeroOiRes.maxPainStrikeSubCents).toBeNull();
    expect(zeroOiRes.topOiStrikeSubCents).toBeNull();
    expect(zeroOiRes.callWallStrikeSubCents).toBeNull();
    expect(zeroOiRes.putWallStrikeSubCents).toBeNull();
  });
});
