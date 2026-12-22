import {
  computeDte,
  PENNY_MIN_TICKS,
  roundToTick,
  SUBCENTS_PER_DOLLAR,
  type MinTicks,
  type OptionAction,
  type OptionContractQuote,
  type OptionType,
  type SpreadStrategyTemplateId,
} from '@better-robinhood/shared';

/**
 * Combines per-leg `MinTicks` into the coarsest multi-leg spread tick schedule,
 * matching server `ExecutionEngine.resolveMultiLegMinTicks` exactly:
 * - `max(belowTickSubCents)` and `max(aboveTickSubCents)` across all legs
 * - `min(cutoffPriceSubCents)` across legs with a positive cutoff (`> 0`)
 * Falls back to `PENNY_MIN_TICKS` when no leg provides a valid `MinTicks`.
 */
export function resolveSpreadMinTicks(
  minTicksList: ReadonlyArray<MinTicks | null | undefined>,
): MinTicks {
  let first: MinTicks | null = null;
  let belowTickSubCents = 0;
  let aboveTickSubCents = 0;
  let cutoffPriceSubCents = 0;

  for (const mt of minTicksList) {
    if (!mt) continue;
    if (first === null) {
      first = mt;
      belowTickSubCents = mt.belowTickSubCents;
      aboveTickSubCents = mt.aboveTickSubCents;
      cutoffPriceSubCents = mt.cutoffPriceSubCents;
      continue;
    }
    belowTickSubCents = Math.max(belowTickSubCents, mt.belowTickSubCents);
    aboveTickSubCents = Math.max(aboveTickSubCents, mt.aboveTickSubCents);
    if (mt.cutoffPriceSubCents > 0) {
      cutoffPriceSubCents =
        cutoffPriceSubCents > 0
          ? Math.min(cutoffPriceSubCents, mt.cutoffPriceSubCents)
          : mt.cutoffPriceSubCents;
    }
  }

  return first === null
    ? PENNY_MIN_TICKS
    : { belowTickSubCents, aboveTickSubCents, cutoffPriceSubCents };
}

export interface SpreadLegInput {
  id: string;
  optionId: string;
  symbol: string;
  optionType: OptionType;
  action: OptionAction;
  strike: number; // dollars
  expirationDate: string; // YYYY-MM-DD
  ratio: number; // positive integer >= 1
  bid: number; // dollars per share
  ask: number; // dollars per share
  mark: number; // dollars per share
  iv?: number | null;
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  vega?: number | null;
  dte?: number | null;
  multiplier?: number;
}

export interface ComboQuoteSummary {
  /** Signed natural bid (positive = net debit, negative = net credit) in dollars/share */
  signedBidDollars: number;
  /** Signed mid (positive = net debit, negative = net credit) in dollars/share */
  signedMidDollars: number;
  /** Signed natural ask (positive = net debit, negative = net credit) in dollars/share */
  signedAskDollars: number;
  /** Magnitude of net bid/mid/ask in dollars/share (non-negative) */
  bidDollars: number;
  midDollars: number;
  askDollars: number;
  bidSubCents: number;
  midSubCents: number;
  askSubCents: number;
  direction: 'debit' | 'credit';
  isDebit: boolean;
}

export interface ComboGreeksSummary {
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  hasAllGreeks: boolean;
}

export interface ComboPayoffPoint {
  underlyingPrice: number;
  expiryPnl: number;
  t0Pnl: number;
}

export interface ComboPayoffResult {
  points: ComboPayoffPoint[];
  minPrice: number;
  maxPrice: number;
  /** Null indicates unbounded profit (∞) */
  maxProfitDollars: number | null;
  /** Null indicates unbounded loss (∞) */
  maxLossDollars: number | null;
  breakevens: number[];
  /** Positive = net debit paid; Negative = net credit received (total dollars across quantity) */
  netCostDollars: number;
  riskRewardRatio: number | null;
  spotExpiryPnl: number;
  spotT0Pnl: number;
}

export interface ComputeComboPayoffOptions {
  netPriceDollars: number; // positive limit price magnitude per share
  direction: 'debit' | 'credit';
  underlyingPrice: number;
  quantity: number;
  multiplier?: number;
  steps?: number;
  riskFreeRate?: number;
}

function isLongAction(action: OptionAction): boolean {
  return action === 'BTO' || action === 'BTC';
}

function legSign(action: OptionAction): 1 | -1 {
  return isLongAction(action) ? 1 : -1;
}

/**
 * Standard normal cumulative distribution function (Abramowitz & Stegun 7.1.26).
 */
export function normCdf(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * absX);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t) *
      Math.exp(-absX * absX);
  return 0.5 * (1 + sign * y);
}

/**
 * Black-Scholes European option price for T+0 theoretical combo valuation.
 */
export function bsOptionPrice(
  optionType: OptionType,
  spot: number,
  strike: number,
  timeYears: number,
  vol: number,
  riskFreeRate = 0.045,
): number {
  const intrinsic =
    optionType === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  if (spot <= 0 || strike <= 0 || timeYears <= 1e-6 || vol <= 1e-4) {
    return intrinsic;
  }
  const sqrtT = Math.sqrt(timeYears);
  const d1 =
    (Math.log(spot / strike) + (riskFreeRate + 0.5 * vol * vol) * timeYears) / (vol * sqrtT);
  const d2 = d1 - vol * sqrtT;
  const df = Math.exp(-riskFreeRate * timeYears);
  if (optionType === 'call') {
    return Math.max(0, spot * normCdf(d1) - strike * df * normCdf(d2));
  }
  return Math.max(0, strike * df * normCdf(-d2) - spot * normCdf(-d1));
}

/**
 * Converts an OptionContractQuote into a SpreadLegInput.
 */
export function quoteToSpreadLeg(
  quote: OptionContractQuote,
  action: OptionAction,
  ratio = 1,
  id?: string,
  nowMs = Date.now(),
): SpreadLegInput {
  const bid = quote.bidSubCents / SUBCENTS_PER_DOLLAR;
  const ask = quote.askSubCents / SUBCENTS_PER_DOLLAR;
  const mark =
    quote.markSubCents > 0
      ? quote.markSubCents / SUBCENTS_PER_DOLLAR
      : bid > 0 && ask > 0
        ? (bid + ask) / 2
        : Math.max(bid, ask);
  return {
    id: id ?? `${quote.optionId}-${action}`,
    optionId: quote.optionId,
    symbol: quote.symbol,
    optionType: quote.optionType,
    action,
    strike: quote.strikeSubCents / SUBCENTS_PER_DOLLAR,
    expirationDate: quote.expirationDate,
    ratio: Math.max(1, Math.trunc(ratio)),
    bid,
    ask,
    mark,
    iv: quote.impliedVolatility ?? null,
    delta: quote.delta ?? null,
    gamma: quote.gamma ?? null,
    theta: quote.theta ?? null,
    vega: quote.vega ?? null,
    dte: computeDte(quote.expirationDate, nowMs),
    multiplier: quote.multiplier,
  };
}

/**
 * Computes live net bid / mid / ask and debit vs credit direction for a multi-leg combo.
 * Signed convention: positive = net debit (you pay), negative = net credit (you receive).
 */
export function computeComboQuotes(
  legs: readonly SpreadLegInput[],
  minTicks: MinTicks = PENNY_MIN_TICKS,
): ComboQuoteSummary {
  let signedBid = 0;
  let signedAsk = 0;
  let signedMid = 0;

  for (const leg of legs) {
    const r = Math.max(1, Math.trunc(leg.ratio));
    const bid = Number.isFinite(leg.bid) && leg.bid >= 0 ? leg.bid : 0;
    const ask = Number.isFinite(leg.ask) && leg.ask >= 0 ? leg.ask : bid;
    const mid =
      Number.isFinite(leg.mark) && leg.mark > 0
        ? leg.mark
        : bid > 0 && ask > 0
          ? (bid + ask) / 2
          : Math.max(bid, ask);

    if (isLongAction(leg.action)) {
      // Buying leg: passive at bid, aggressive at ask
      signedBid += bid * r;
      signedAsk += ask * r;
      signedMid += mid * r;
    } else {
      // Selling leg: passive at ask (more credit / less debit), aggressive at bid (less credit / more debit)
      signedBid -= ask * r;
      signedAsk -= bid * r;
      signedMid -= mid * r;
    }
  }

  const isDebit = signedMid >= 0;
  const direction: 'debit' | 'credit' = isDebit ? 'debit' : 'credit';

  const toSub = (dollars: number): number => {
    const raw = Math.round(Math.max(0.01, Math.abs(dollars)) * SUBCENTS_PER_DOLLAR);
    return roundToTick(raw, minTicks, 'nearest') as number;
  };

  // For a credit spread, passive is higher credit (abs(signedBid)), aggressive is lower credit (abs(signedAsk)).
  const bidDollars = isDebit ? Math.max(0, signedBid) : Math.max(0, -signedAsk);
  const askDollars = isDebit ? Math.max(0, signedAsk) : Math.max(0, -signedBid);
  const midDollars = Math.abs(signedMid);

  const minFloorSubCents = Math.max(1, minTicks.belowTickSubCents);

  return {
    signedBidDollars: signedBid,
    signedMidDollars: signedMid,
    signedAskDollars: signedAsk,
    bidDollars,
    midDollars,
    askDollars,
    bidSubCents: bidDollars > 0 ? toSub(bidDollars) : minFloorSubCents,
    midSubCents: midDollars > 0 ? toSub(midDollars) : minFloorSubCents,
    askSubCents: askDollars > 0 ? toSub(askDollars) : minFloorSubCents,
    direction,
    isDebit,
  };
}

/**
 * Computes net position Greeks across all legs scaled by order quantity.
 */
export function computeComboGreeks(
  legs: readonly SpreadLegInput[],
  quantity = 1,
): ComboGreeksSummary {
  const safeQty = Math.max(1, Math.trunc(quantity));
  let delta = 0;
  let gamma = 0;
  let theta = 0;
  let vega = 0;
  let hasAllGreeks = legs.length > 0;

  for (const leg of legs) {
    const mult = legSign(leg.action) * Math.max(1, Math.trunc(leg.ratio)) * safeQty;
    if (leg.delta == null || !Number.isFinite(leg.delta)) {
      hasAllGreeks = false;
    } else {
      delta += leg.delta * mult;
    }
    if (leg.gamma == null || !Number.isFinite(leg.gamma)) {
      hasAllGreeks = false;
    } else {
      gamma += leg.gamma * mult;
    }
    if (leg.theta == null || !Number.isFinite(leg.theta)) {
      hasAllGreeks = false;
    } else {
      theta += leg.theta * mult;
    }
    if (leg.vega == null || !Number.isFinite(leg.vega)) {
      hasAllGreeks = false;
    } else {
      vega += leg.vega * mult;
    }
  }

  return { delta, gamma, theta, vega, hasAllGreeks };
}

/**
 * Computes expiration intrinsic payoff and T+0 Black-Scholes payoff across an underlying price grid,
 * exact breakeven(s), and exact max profit / max loss (null = unlimited).
 */
export function computeComboPayoff(
  legs: readonly SpreadLegInput[],
  opts: ComputeComboPayoffOptions,
): ComboPayoffResult {
  const safeQty = Math.max(1, Math.trunc(opts.quantity));
  const mult = opts.multiplier ?? legs[0]?.multiplier ?? 100;
  const steps = Math.max(25, Math.min(201, Math.trunc(opts.steps ?? 81)));
  const rfr = opts.riskFreeRate ?? 0.045;
  const spot = Number.isFinite(opts.underlyingPrice) && opts.underlyingPrice > 0 ? opts.underlyingPrice : 100;

  // Signed entry cash flow per share: positive = debit paid, negative = credit received
  const signedEntryPerShare =
    opts.direction === 'debit'
      ? Math.abs(opts.netPriceDollars)
      : -Math.abs(opts.netPriceDollars);
  const netCostDollars = signedEntryPerShare * safeQty * mult;

  if (legs.length === 0) {
    return {
      points: [],
      minPrice: spot * 0.85,
      maxPrice: spot * 1.15,
      maxProfitDollars: 0,
      maxLossDollars: 0,
      breakevens: [],
      netCostDollars: 0,
      riskRewardRatio: null,
      spotExpiryPnl: 0,
      spotT0Pnl: 0,
    };
  }

  const strikes = legs.map((l) => l.strike).filter((k) => Number.isFinite(k) && k > 0);
  const minStrike = Math.min(...strikes, spot);
  const maxStrike = Math.max(...strikes, spot);
  const strikeSpan = Math.max(maxStrike - minStrike, spot * 0.08);
  const pad = Math.max(strikeSpan * 0.65, spot * 0.1);
  const minPrice = Math.max(0.01, minStrike - pad);
  const maxPrice = maxStrike + pad;

  // Earliest expiration determines "at expiration" horizon for multi-expiration combos (e.g., calendars)
  const minDte = Math.min(
    ...legs.map((l) => (l.dte != null && Number.isFinite(l.dte) ? Math.max(0, l.dte) : 7)),
  );

  const evalExpiryPnl = (s: number): number => {
    let comboVal = 0;
    for (const leg of legs) {
      const sign = legSign(leg.action);
      const ratio = Math.max(1, Math.trunc(leg.ratio));
      const legDte = leg.dte != null && Number.isFinite(leg.dte) ? Math.max(0, leg.dte) : minDte;
      const remainingDays = Math.max(0, legDte - minDte);
      let legVal: number;
      if (remainingDays > 0) {
        const iv = leg.iv != null && Number.isFinite(leg.iv) && leg.iv > 0.01 ? leg.iv : 0.3;
        legVal = bsOptionPrice(leg.optionType, s, leg.strike, remainingDays / 365, iv, rfr);
      } else {
        legVal =
          leg.optionType === 'call'
            ? Math.max(0, s - leg.strike)
            : Math.max(0, leg.strike - s);
      }
      comboVal += sign * ratio * legVal;
    }
    return (comboVal - signedEntryPerShare) * safeQty * mult;
  };

  const evalT0Pnl = (s: number): number => {
    let comboVal = 0;
    for (const leg of legs) {
      const sign = legSign(leg.action);
      const ratio = Math.max(1, Math.trunc(leg.ratio));
      const legDte = leg.dte != null && Number.isFinite(leg.dte) ? Math.max(0, leg.dte) : 7;
      const timeYears = Math.max(legDte, 0.25) / 365;
      const iv = leg.iv != null && Number.isFinite(leg.iv) && leg.iv > 0.01 ? leg.iv : 0.3;
      const theo = bsOptionPrice(leg.optionType, s, leg.strike, timeYears, iv, rfr);
      comboVal += sign * ratio * theo;
    }
    return (comboVal - signedEntryPerShare) * safeQty * mult;
  };

  // Build grid ensuring all strike kinks are sampled for crisp piecewise-linear vertices
  const rawPrices = new Set<number>();
  for (let i = 0; i < steps; i++) {
    rawPrices.add(minPrice + ((maxPrice - minPrice) * i) / (steps - 1));
  }
  for (const k of strikes) {
    if (k >= minPrice && k <= maxPrice) rawPrices.add(k);
  }
  const sortedPrices = Array.from(rawPrices).sort((a, b) => a - b);

  const points: ComboPayoffPoint[] = sortedPrices.map((p) => ({
    underlyingPrice: p,
    expiryPnl: evalExpiryPnl(p),
    t0Pnl: evalT0Pnl(p),
  }));

  // Exact breakeven detection via sign changes on expiration curve
  const breakevens: number[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (Math.abs(a.expiryPnl) < 1e-6) {
      if (
        breakevens.length === 0 ||
        Math.abs(breakevens[breakevens.length - 1]! - a.underlyingPrice) > 1e-3
      ) {
        breakevens.push(a.underlyingPrice);
      }
      continue;
    }
    if ((a.expiryPnl < 0 && b.expiryPnl > 0) || (a.expiryPnl > 0 && b.expiryPnl < 0)) {
      const t = Math.abs(a.expiryPnl) / (Math.abs(a.expiryPnl) + Math.abs(b.expiryPnl));
      const be = a.underlyingPrice + t * (b.underlyingPrice - a.underlyingPrice);
      if (
        breakevens.length === 0 ||
        Math.abs(breakevens[breakevens.length - 1]! - be) > 1e-3
      ) {
        breakevens.push(be);
      }
    }
  }

  // Exact max profit & max loss:
  // Check right-tail slope (S -> +infinity): net signed call ratio determines unbounded upside/downside!
  const netCallSlope = legs
    .filter((l) => l.optionType === 'call')
    .reduce((acc, l) => acc + legSign(l.action) * Math.max(1, Math.trunc(l.ratio)), 0);

  // Critical points for bounded payoff: S = 0, every strike, and grid endpoints
  const criticalPrices = [0, ...strikes, minPrice, maxPrice];
  const criticalPnls = criticalPrices.map((p) => evalExpiryPnl(p));
  const observedMax = Math.max(...criticalPnls, ...points.map((pt) => pt.expiryPnl));
  const observedMin = Math.min(...criticalPnls, ...points.map((pt) => pt.expiryPnl));

  const maxProfitDollars = netCallSlope > 0 ? null : observedMax;
  const maxLossDollars = netCallSlope < 0 ? null : observedMin;

  const riskRewardRatio =
    maxProfitDollars !== null &&
    maxLossDollars !== null &&
    maxProfitDollars > 0 &&
    maxLossDollars < 0
      ? maxProfitDollars / Math.abs(maxLossDollars)
      : null;

  return {
    points,
    minPrice,
    maxPrice,
    maxProfitDollars,
    maxLossDollars,
    breakevens,
    netCostDollars,
    riskRewardRatio,
    spotExpiryPnl: evalExpiryPnl(spot),
    spotT0Pnl: evalT0Pnl(spot),
  };
}

/**
 * Finds the contract index closest to targetStrike in a sorted quote list.
 */
function findClosestStrikeIndex(quotes: readonly OptionContractQuote[], targetDollars: number): number {
  if (quotes.length === 0) return -1;
  let bestIdx = 0;
  let bestDist = Math.abs(quotes[0]!.strikeSubCents / SUBCENTS_PER_DOLLAR - targetDollars);
  for (let i = 1; i < quotes.length; i++) {
    const dist = Math.abs(quotes[i]!.strikeSubCents / SUBCENTS_PER_DOLLAR - targetDollars);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Auto-populates multi-leg spread legs for a strategy template from the live option chain.
 */
export function buildStrategyPresetLegs(
  templateId: SpreadStrategyTemplateId,
  quotes: readonly OptionContractQuote[],
  underlyingPriceDollars: number,
  selectedExpiration?: string,
  nowMs = Date.now(),
): SpreadLegInput[] {
  if (quotes.length === 0) return [];

  const allExps = Array.from(new Set(quotes.map((q) => q.expirationDate))).sort();
  const primaryExp =
    selectedExpiration && allExps.includes(selectedExpiration)
      ? selectedExpiration
      : allExps[0]!;

  const primaryQuotes = quotes.filter((q) => q.expirationDate === primaryExp);
  const calls = primaryQuotes
    .filter((q) => q.optionType === 'call')
    .sort((a, b) => a.strikeSubCents - b.strikeSubCents);
  const puts = primaryQuotes
    .filter((q) => q.optionType === 'put')
    .sort((a, b) => a.strikeSubCents - b.strikeSubCents);

  const atmCallIdx = findClosestStrikeIndex(calls, underlyingPriceDollars);
  const atmPutIdx = findClosestStrikeIndex(puts, underlyingPriceDollars);

  const pick = (arr: readonly OptionContractQuote[], idx: number): OptionContractQuote | null => {
    if (arr.length === 0) return null;
    const clamped = Math.max(0, Math.min(arr.length - 1, idx));
    return arr[clamped] ?? null;
  };

  switch (templateId) {
    case 'bull_call_spread': {
      const longCall = pick(calls, atmCallIdx);
      const shortCall = pick(calls, Math.min(calls.length - 1, atmCallIdx + 1));
      if (!longCall || !shortCall || longCall.optionId === shortCall.optionId) {
        const altLong = pick(calls, Math.max(0, atmCallIdx - 1));
        if (altLong && shortCall && altLong.optionId !== shortCall.optionId) {
          return [
            quoteToSpreadLeg(altLong, 'BTO', 1, 'leg-1', nowMs),
            quoteToSpreadLeg(shortCall, 'STO', 1, 'leg-2', nowMs),
          ];
        }
        return longCall ? [quoteToSpreadLeg(longCall, 'BTO', 1, 'leg-1', nowMs)] : [];
      }
      return [
        quoteToSpreadLeg(longCall, 'BTO', 1, 'leg-1', nowMs),
        quoteToSpreadLeg(shortCall, 'STO', 1, 'leg-2', nowMs),
      ];
    }

    case 'bear_put_spread': {
      const longPut = pick(puts, atmPutIdx);
      const shortPut = pick(puts, Math.max(0, atmPutIdx - 1));
      if (!longPut || !shortPut || longPut.optionId === shortPut.optionId) {
        const altLong = pick(puts, Math.min(puts.length - 1, atmPutIdx + 1));
        if (altLong && shortPut && altLong.optionId !== shortPut.optionId) {
          return [
            quoteToSpreadLeg(altLong, 'BTO', 1, 'leg-1', nowMs),
            quoteToSpreadLeg(shortPut, 'STO', 1, 'leg-2', nowMs),
          ];
        }
        return longPut ? [quoteToSpreadLeg(longPut, 'BTO', 1, 'leg-1', nowMs)] : [];
      }
      return [
        quoteToSpreadLeg(longPut, 'BTO', 1, 'leg-1', nowMs),
        quoteToSpreadLeg(shortPut, 'STO', 1, 'leg-2', nowMs),
      ];
    }

    case 'bull_put_spread': {
      const shortPut = pick(puts, Math.max(1, atmPutIdx - 1));
      const longPut = pick(puts, Math.max(0, (shortPut ? puts.indexOf(shortPut) : atmPutIdx) - 1));
      if (!shortPut || !longPut || shortPut.optionId === longPut.optionId) {
        return [];
      }
      return [
        quoteToSpreadLeg(shortPut, 'STO', 1, 'leg-1', nowMs),
        quoteToSpreadLeg(longPut, 'BTO', 1, 'leg-2', nowMs),
      ];
    }

    case 'bear_call_spread': {
      const shortCall = pick(calls, Math.min(calls.length - 2, atmCallIdx + 1));
      const longCall = pick(
        calls,
        Math.min(calls.length - 1, (shortCall ? calls.indexOf(shortCall) : atmCallIdx) + 1),
      );
      if (!shortCall || !longCall || shortCall.optionId === longCall.optionId) {
        return [];
      }
      return [
        quoteToSpreadLeg(shortCall, 'STO', 1, 'leg-1', nowMs),
        quoteToSpreadLeg(longCall, 'BTO', 1, 'leg-2', nowMs),
      ];
    }

    case 'iron_condor': {
      const shortPutIdx = Math.max(1, atmPutIdx - 1);
      const longPutIdx = Math.max(0, shortPutIdx - 1);
      const shortCallIdx = Math.min(calls.length - 2, atmCallIdx + 1);
      const longCallIdx = Math.min(calls.length - 1, shortCallIdx + 1);
      const longPut = pick(puts, longPutIdx);
      const shortPut = pick(puts, shortPutIdx);
      const shortCall = pick(calls, shortCallIdx);
      const longCall = pick(calls, longCallIdx);
      const out: SpreadLegInput[] = [];
      if (longPut && shortPut && longPut.optionId !== shortPut.optionId) {
        out.push(
          quoteToSpreadLeg(longPut, 'BTO', 1, 'leg-1', nowMs),
          quoteToSpreadLeg(shortPut, 'STO', 1, 'leg-2', nowMs),
        );
      }
      if (shortCall && longCall && shortCall.optionId !== longCall.optionId) {
        out.push(
          quoteToSpreadLeg(shortCall, 'STO', 1, 'leg-3', nowMs),
          quoteToSpreadLeg(longCall, 'BTO', 1, 'leg-4', nowMs),
        );
      }
      return out;
    }

    case 'straddle': {
      const atmCall = pick(calls, atmCallIdx);
      const atmPut = pick(puts, atmPutIdx);
      const out: SpreadLegInput[] = [];
      if (atmCall) out.push(quoteToSpreadLeg(atmCall, 'BTO', 1, 'leg-1', nowMs));
      if (atmPut) out.push(quoteToSpreadLeg(atmPut, 'BTO', 1, 'leg-2', nowMs));
      return out;
    }

    case 'strangle': {
      const otmCall = pick(calls, Math.min(calls.length - 1, atmCallIdx + 1));
      const otmPut = pick(puts, Math.max(0, atmPutIdx - 1));
      const out: SpreadLegInput[] = [];
      if (otmCall) out.push(quoteToSpreadLeg(otmCall, 'BTO', 1, 'leg-1', nowMs));
      if (otmPut) out.push(quoteToSpreadLeg(otmPut, 'BTO', 1, 'leg-2', nowMs));
      return out;
    }

    case 'butterfly': {
      const midIdx = Math.max(1, Math.min(calls.length - 2, atmCallIdx));
      const lower = pick(calls, midIdx - 1);
      const middle = pick(calls, midIdx);
      const upper = pick(calls, midIdx + 1);
      if (
        lower &&
        middle &&
        upper &&
        lower.optionId !== middle.optionId &&
        middle.optionId !== upper.optionId
      ) {
        return [
          quoteToSpreadLeg(lower, 'BTO', 1, 'leg-1', nowMs),
          quoteToSpreadLeg(middle, 'STO', 2, 'leg-2', nowMs),
          quoteToSpreadLeg(upper, 'BTO', 1, 'leg-3', nowMs),
        ];
      }
      return [];
    }

    case 'calendar': {
      const nearCall = pick(calls, atmCallIdx);
      const nextExp = allExps.find((e) => e > primaryExp);
      if (nearCall && nextExp) {
        const nextCalls = quotes
          .filter((q) => q.expirationDate === nextExp && q.optionType === 'call')
          .sort((a, b) => a.strikeSubCents - b.strikeSubCents);
        const farIdx = findClosestStrikeIndex(nextCalls, nearCall.strikeSubCents / SUBCENTS_PER_DOLLAR);
        const farCall = pick(nextCalls, farIdx);
        if (farCall && farCall.optionId !== nearCall.optionId) {
          return [
            quoteToSpreadLeg(nearCall, 'STO', 1, 'leg-1', nowMs),
            quoteToSpreadLeg(farCall, 'BTO', 1, 'leg-2', nowMs),
          ];
        }
      }
      // Fallback if only one expiration is loaded in quotes: bull call spread
      return buildStrategyPresetLegs('bull_call_spread', quotes, underlyingPriceDollars, primaryExp, nowMs);
    }

    case 'custom':
    default: {
      const longCall = pick(calls, atmCallIdx);
      const shortCall = pick(calls, Math.min(calls.length - 1, atmCallIdx + 1));
      const out: SpreadLegInput[] = [];
      if (longCall) out.push(quoteToSpreadLeg(longCall, 'BTO', 1, 'leg-1', nowMs));
      if (shortCall && shortCall.optionId !== longCall?.optionId) {
        out.push(quoteToSpreadLeg(shortCall, 'STO', 1, 'leg-2', nowMs));
      }
      return out;
    }
  }
}
