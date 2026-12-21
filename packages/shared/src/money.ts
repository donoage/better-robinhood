import type { OptionAction, OptionSide, OptionType } from './contracts.js';

export type Cents = number & { readonly __brand: 'Cents' };
export type SubCents = number & { readonly __brand: 'SubCents' };
export type OrderRefId = string & { readonly __brand: 'OrderRefId' };

export const SUBCENTS_PER_CENT = 100;
export const SUBCENTS_PER_DOLLAR = 10_000;

export interface MinTicks {
  belowTickSubCents: number;
  aboveTickSubCents: number;
  cutoffPriceSubCents: number;
}

export const PENNY_MIN_TICKS: MinTicks = {
  belowTickSubCents: 100, // $0.01
  aboveTickSubCents: 100, // $0.01
  cutoffPriceSubCents: 0,
};

/**
 * SEC Rule 612 equity tick increments:
 * - $0.0001 (1 sub-cent) strictly below $1.00
 * - $0.01 (100 sub-cents) at or above $1.00
 */
export const EQUITY_MIN_TICKS: MinTicks = {
  belowTickSubCents: 1, // $0.0001 below $1.00
  aboveTickSubCents: 100, // $0.01 at/above $1.00
  cutoffPriceSubCents: 10_000, // $1.00
};

export const STANDARD_MIN_TICKS: MinTicks = {
  belowTickSubCents: 500, // $0.05 below $3.00
  aboveTickSubCents: 1000, // $0.10 at/above $3.00
  cutoffPriceSubCents: 30_000, // $3.00
};

export function asCents(n: number): Cents {
  if (!Number.isFinite(n)) throw new Error(`Invalid cents value: ${n}`);
  return Math.round(n) as Cents;
}

export function asSubCents(n: number): SubCents {
  if (!Number.isFinite(n)) throw new Error(`Invalid subCents value: ${n}`);
  return Math.round(n) as SubCents;
}

export function isUuidV4(s: string): s is OrderRefId {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
}

/**
 * Exact decimal string / number -> SubCents ($1.25 -> 12500) without float drift.
 */
export function parseDecimalToSubCents(input: string | number | null | undefined): SubCents {
  if (input === null || input === undefined) return 0 as SubCents;
  const raw = typeof input === 'number' ? input.toFixed(4) : String(input).trim().replace(/[$,]/g, '');
  if (!raw || raw === '-' || raw === '.') return 0 as SubCents;
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(raw);
  if (!match) throw new Error(`Cannot parse decimal price: "${input}"`);
  const sign = match[1] === '-' ? -1 : 1;
  const whole = match[2] ? Number.parseInt(match[2], 10) : 0;
  const fracRaw = (match[3] ?? '').slice(0, 4).padEnd(4, '0');
  const frac = Number.parseInt(fracRaw, 10);
  // Check 5th decimal digit for half-up rounding if provided
  const fifth = (match[3] ?? '')[4];
  const roundExtra = fifth && Number.parseInt(fifth, 10) >= 5 ? 1 : 0;
  const result = sign * (whole * SUBCENTS_PER_DOLLAR + frac + roundExtra);
  return (result === 0 ? 0 : result) as SubCents;
}

export function parseDecimalToCents(input: string | number | null | undefined): Cents {
  const sc = parseDecimalToSubCents(input);
  return Math.round(sc / SUBCENTS_PER_CENT) as Cents;
}

/**
 * Non-throwing decimal parser for untrusted external broker payloads.
 * Handles "N/A", "--", NaN, Infinity, and scientific notation (e.g. "1e-4") safely.
 */
export function tryParseDecimalToSubCents(
  input: string | number | null | undefined,
  fallback = 0,
): SubCents {
  if (input === null || input === undefined) return fallback as SubCents;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return fallback as SubCents;
    try {
      return parseDecimalToSubCents(input);
    } catch {
      return fallback as SubCents;
    }
  }
  if (typeof input !== 'string') return fallback as SubCents;
  const cleaned = input.trim().replace(/[$,]/g, '');
  if (!cleaned || cleaned === '-' || cleaned === '.' || cleaned === '--' || /^n\/?a$/i.test(cleaned)) {
    return fallback as SubCents;
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)[eE][+-]?\d+$/.test(cleaned)) {
    const num = Number(cleaned);
    if (!Number.isFinite(num)) return fallback as SubCents;
    return Math.round(num * SUBCENTS_PER_DOLLAR) as SubCents;
  }
  try {
    return parseDecimalToSubCents(cleaned);
  } catch {
    return fallback as SubCents;
  }
}

export function tryParseDecimalToCents(
  input: string | number | null | undefined,
  fallback = 0,
): Cents {
  const sc = tryParseDecimalToSubCents(input, Number.NaN);
  if (!Number.isFinite(sc)) return fallback as Cents;
  return Math.round(sc / SUBCENTS_PER_CENT) as Cents;
}

export function subCentsToDollars(subCents: number): number {
  return subCents / SUBCENTS_PER_DOLLAR;
}

export function centsToDollars(cents: number): number {
  return cents / 100;
}

export function getTickForPrice(priceSubCents: number, minTicks: MinTicks): number {
  const cutoff = minTicks.cutoffPriceSubCents;
  if (cutoff > 0 && priceSubCents >= cutoff) {
    return Math.max(1, minTicks.aboveTickSubCents);
  }
  return Math.max(1, minTicks.belowTickSubCents);
}

export function isValidTickPrice(priceSubCents: number, minTicks: MinTicks): boolean {
  if (!Number.isInteger(priceSubCents) || priceSubCents <= 0) return false;
  const tick = getTickForPrice(priceSubCents, minTicks);
  return priceSubCents % tick === 0;
}

export function roundToTick(
  priceSubCents: number,
  minTicks: MinTicks,
  mode: 'nearest' | 'down' | 'up' = 'nearest',
): SubCents {
  if (!Number.isFinite(priceSubCents) || priceSubCents <= 0) {
    return Math.max(1, minTicks.belowTickSubCents) as SubCents;
  }
  const tick = getTickForPrice(priceSubCents, minTicks);
  const ratio = priceSubCents / tick;
  let rounded: number;
  if (mode === 'down') {
    rounded = Math.floor(ratio) * tick;
  } else if (mode === 'up') {
    rounded = Math.ceil(ratio) * tick;
  } else {
    rounded = Math.round(ratio) * tick;
  }
  const minFloor = Math.max(1, minTicks.belowTickSubCents);
  if (rounded < minFloor) rounded = minFloor;
  // Re-check boundary crossing (e.g. $2.98 rounded up to $3.00 is valid under both $0.05 and $0.10,
  // but $3.05 rounded down to $3.00 is valid; $2.99 with aboveTick 1000 rounding up hits $3.00).
  if (!isValidTickPrice(rounded, minTicks)) {
    const postTick = getTickForPrice(rounded, minTicks);
    if (mode === 'down') {
      rounded = Math.floor(rounded / postTick) * postTick;
    } else if (mode === 'up') {
      rounded = Math.ceil(rounded / postTick) * postTick;
    } else {
      rounded = Math.round(rounded / postTick) * postTick;
    }
    if (rounded < minFloor) rounded = minFloor;
  }
  return rounded as SubCents;
}

/**
 * Step a price up or down by N valid ticks, cleanly handling cutoff boundaries ($1.00 equities, $3.00 options).
 */
export function stepPriceByTicks(
  startPriceSubCents: number,
  steps: number,
  minTicks: MinTicks,
): SubCents {
  let current = roundToTick(startPriceSubCents, minTicks, 'nearest') as number;
  const dir = steps >= 0 ? 1 : -1;
  const count = Math.abs(Math.trunc(steps));
  const minFloor = Math.max(1, minTicks.belowTickSubCents);

  for (let i = 0; i < count; i++) {
    if (dir > 0) {
      const tick = getTickForPrice(current, minTicks);
      current = current + tick;
    } else {
      // Stepping down FROM cutoff (e.g. $3.00 -> $2.95 or $1.00 -> $0.9999) uses belowTick!
      const probePrice = current - 1;
      const tick = getTickForPrice(probePrice, minTicks);
      current = Math.max(minFloor, current - tick);
    }
  }
  return roundToTick(current, minTicks, dir >= 0 ? 'up' : 'down');
}

export function computeMidSubCents(
  bidSubCents: number,
  askSubCents: number,
  minTicks: MinTicks,
  side?: OptionSide,
  fallbackMarkSubCents?: number,
): SubCents {
  if (side) {
    return computeSideFavorableMidSubCents(
      side,
      bidSubCents,
      askSubCents,
      minTicks,
      fallbackMarkSubCents,
    );
  }
  if (bidSubCents <= 0 && askSubCents <= 0) {
    if (fallbackMarkSubCents !== undefined && Number.isFinite(fallbackMarkSubCents) && fallbackMarkSubCents > 0) {
      return roundToTick(fallbackMarkSubCents, minTicks, 'nearest');
    }
    return Math.max(1, minTicks.belowTickSubCents) as SubCents;
  }
  if (bidSubCents <= 0) return roundToTick(askSubCents, minTicks, 'nearest');
  if (askSubCents <= 0) return roundToTick(bidSubCents, minTicks, 'nearest');
  const rawMid = Math.round((bidSubCents + askSubCents) / 2);
  return roundToTick(rawMid, minTicks, 'nearest');
}

/**
 * Returns true when a valid two-sided NBBO spread has no valid interior tick
 * between tick-rounded `safeBid` and `safeAsk` (i.e. locked or 1-tick wide).
 */
export function isTightOneTickSpread(
  bidSubCents: number,
  askSubCents: number,
  minTicks: MinTicks,
): boolean {
  if (bidSubCents <= 0 || askSubCents <= 0) return false;
  const minFloor = Math.max(1, minTicks.belowTickSubCents);
  const safeBid = Math.max(minFloor, roundToTick(bidSubCents, minTicks, 'down'));
  const safeAsk = Math.max(minFloor, roundToTick(askSubCents, minTicks, 'up'));
  if (safeAsk <= safeBid) return true;
  return stepPriceByTicks(safeBid, 1, minTicks) >= safeAsk;
}

/**
 * Side-aware best-price midpoint:
 * - BUY rounds midpoint DOWN toward the Bid (floored at safeBid) so odd-tick spreads stay passive,
 *   stepping 1 tick UP when rounding hits safeBid despite a valid interior tick existing (e.g. across $3.00).
 * - SELL rounds midpoint UP toward the Ask (capped at safeAsk) so odd-tick spreads preserve edge,
 *   stepping 1 tick DOWN when rounding hits safeAsk despite a valid interior tick existing (e.g. across $3.00).
 */
export function computeSideFavorableMidSubCents(
  side: OptionSide,
  bidSubCents: number,
  askSubCents: number,
  minTicks: MinTicks,
  fallbackMarkSubCents?: number,
): SubCents {
  const minFloor = Math.max(1, minTicks.belowTickSubCents);
  if (bidSubCents <= 0 && askSubCents <= 0) {
    if (fallbackMarkSubCents !== undefined && Number.isFinite(fallbackMarkSubCents) && fallbackMarkSubCents > 0) {
      return roundToTick(fallbackMarkSubCents, minTicks, 'nearest');
    }
    return minFloor as SubCents;
  }
  const safeBid = bidSubCents > 0 ? roundToTick(bidSubCents, minTicks, 'down') : 0;
  const safeAsk = askSubCents > 0 ? roundToTick(askSubCents, minTicks, 'up') : 0;
  if (safeBid <= 0) return (safeAsk || minFloor) as SubCents;
  if (safeAsk <= 0) return (safeBid || minFloor) as SubCents;
  if (safeAsk <= safeBid) return safeBid as SubCents;

  const rawMid = (safeBid + safeAsk) / 2;
  if (side === 'buy') {
    const rounded = roundToTick(Math.floor(rawMid), minTicks, 'down');
    let mid = Math.max(safeBid, Math.min(rounded, safeAsk));
    if (mid <= safeBid) {
      const steppedUp = stepPriceByTicks(safeBid, 1, minTicks);
      if (steppedUp > safeBid && steppedUp < safeAsk) {
        mid = steppedUp;
      }
    }
    return mid as SubCents;
  }
  const rounded = roundToTick(Math.ceil(rawMid), minTicks, 'up');
  let mid = Math.min(safeAsk, Math.max(rounded, safeBid));
  if (mid >= safeAsk) {
    const steppedDown = stepPriceByTicks(safeAsk, -1, minTicks);
    if (steppedDown > safeBid && steppedDown < safeAsk) {
      mid = steppedDown;
    }
  }
  return mid as SubCents;
}

export function computeSpreadBps(bidSubCents: number, askSubCents: number): number {
  if (askSubCents <= 0 || bidSubCents < 0 || askSubCents < bidSubCents) return 10_000;
  const mid = (bidSubCents + askSubCents) / 2;
  if (mid <= 0) return 10_000;
  return Math.round(((askSubCents - bidSubCents) / mid) * 10_000);
}

/**
 * Formats integer SubCents as exact decimal string expected by Robinhood order APIs:
 * - 4 decimals (e.g. "0.4525") when `minTicks` allows sub-cent ticks (< 100) for prices below cutoff
 * - 2 decimals (e.g. "2.60") otherwise.
 */
export function formatSubCentsToBrokerPrice(priceSubCents: number, minTicks?: MinTicks): string {
  const safe = minTicks ? roundToTick(priceSubCents, minTicks, 'nearest') : Math.round(priceSubCents / 100) * 100;
  const effectiveTick = minTicks ? getTickForPrice(safe, minTicks) : 100;
  if (effectiveTick < SUBCENTS_PER_CENT) {
    const abs = Math.abs(Math.round(safe));
    const dollars = Math.floor(abs / SUBCENTS_PER_DOLLAR);
    const remSubCents = abs % SUBCENTS_PER_DOLLAR;
    const sign = safe < 0 ? '-' : '';
    return `${sign}${dollars}.${String(remSubCents).padStart(4, '0')}`;
  }
  const cents = Math.round(safe / SUBCENTS_PER_CENT);
  const dollars = Math.floor(Math.abs(cents) / 100);
  const remCents = Math.abs(cents) % 100;
  const sign = cents < 0 ? '-' : '';
  return `${sign}${dollars}.${String(remCents).padStart(2, '0')}`;
}

export function formatSubCentsDisplay(priceSubCents: number): string {
  if (!Number.isFinite(priceSubCents)) return '$0.00';
  const rounded = Math.round(priceSubCents);
  const abs = Math.abs(rounded);
  const sign = rounded < 0 ? '-' : '';
  if (abs > 0 && abs < SUBCENTS_PER_DOLLAR && abs % SUBCENTS_PER_CENT !== 0) {
    return `${sign}$0.${String(abs).padStart(4, '0')}`;
  }
  const cents = Math.round(abs / SUBCENTS_PER_CENT);
  const dollars = Math.floor(cents / 100);
  const remCents = cents % 100;
  return `${sign}$${dollars}.${String(remCents).padStart(2, '0')}`;
}

export function formatIntegerWithCommas(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n);
  const neg = rounded < 0;
  const s = String(Math.abs(rounded));
  const len = s.length;
  if (len <= 3) return neg ? `-${s}` : s;
  let out = '';
  const firstGroup = len % 3 || 3;
  out = s.slice(0, firstGroup);
  for (let i = firstGroup; i < len; i += 3) {
    out += ',' + s.slice(i, i + 3);
  }
  return neg ? `-${out}` : out;
}

export function formatCentsDisplay(cents: number, signed = false): string {
  if (!Number.isFinite(cents)) return '$0.00';
  const prefix = cents < 0 ? '-' : signed && cents > 0 ? '+' : '';
  const absCents = Math.round(Math.abs(cents));
  const dollars = Math.floor(absCents / 100);
  const rem = absCents % 100;
  const centsStr = rem < 10 ? `0${rem}` : String(rem);
  return `${prefix}$${formatIntegerWithCommas(dollars)}.${centsStr}`;
}

/**
 * Compute total order premium notional in integer Cents using the contract's real multiplier.
 */
export function computeNotionalCents(
  priceSubCents: number,
  quantity: number,
  multiplier: number,
): Cents {
  const rawCents = (priceSubCents * quantity * multiplier) / SUBCENTS_PER_CENT;
  return Math.round(rawCents) as Cents;
}

/**
 * Compute estimated cash collateral for Sell-to-Open puts (or notional risk for short calls).
 * For CSP (STO put): strike * multiplier * qty - premium credit.
 * For STO call: covered/margin placeholder = max(strike * multiplier * qty * 0.2, premium * 2) when broker review unavailable.
 */
export function computeEstimatedShortCollateralCents(params: {
  optionType: 'call' | 'put';
  strikeSubCents: number;
  limitPriceSubCents: number;
  quantity: number;
  multiplier: number;
}): Cents {
  const strikeNotionalCents = Math.round(
    (params.strikeSubCents * params.quantity * params.multiplier) / SUBCENTS_PER_CENT,
  );
  const creditCents = computeNotionalCents(params.limitPriceSubCents, params.quantity, params.multiplier);
  if (params.optionType === 'put') {
    return Math.max(0, strikeNotionalCents - creditCents) as Cents;
  }
  // Standard ~20% margin estimate for uncovered short call when broker collateral check is skipped
  return Math.max(creditCents, Math.round(strikeNotionalCents * 0.2)) as Cents;
}

export interface PayoffPoint {
  underlyingPrice: number;
  pnlDollars: number;
}

export interface PayoffSummary {
  points: PayoffPoint[];
  breakeven: number;
  maxProfitDollars: number | null; // null = theoretically unlimited
  maxLossDollars: number | null;   // null = theoretically unlimited
  minPrice: number;
  maxPrice: number;
  isCredit: boolean;
}

/**
 * Pure expiration payoff curve generator for the live SVG Payoff Visualizer in the Quick Ticket.
 */
export function computeOptionPayoffCurve(params: {
  optionType: 'call' | 'put';
  action: 'BTO' | 'STC' | 'STO' | 'BTC';
  strikeDollars: number;
  premiumDollars: number;
  underlyingDollars: number;
  quantity: number;
  multiplier: number;
  steps?: number;
}): PayoffSummary {
  const { optionType, action, strikeDollars, premiumDollars, underlyingDollars, quantity, multiplier } = params;
  const steps = params.steps ?? 41;
  // Direction of resulting exposure:
  // BTO -> Long; STO -> Short; STC -> Closing a long (show remaining exposure flip / realized lock);
  // BTC -> Closing a short. For visual clarity, show long payoff on BTO/STC and short payoff on STO/BTC.
  const isShort = action === 'STO' || action === 'BTC';
  const isCredit = action === 'STO' || action === 'STC';
  const anchor = underlyingDollars > 0 ? underlyingDollars : strikeDollars;
  const span = Math.max(anchor * 0.12, Math.abs(anchor - strikeDollars) * 1.8, premiumDollars * 3, 2);
  const minPrice = Math.max(0.01, anchor - span);
  const maxPrice = anchor + span;

  const points: PayoffPoint[] = [];
  for (let i = 0; i < steps; i++) {
    const px = minPrice + ((maxPrice - minPrice) * i) / (steps - 1);
    const intrinsic = optionType === 'call' ? Math.max(0, px - strikeDollars) : Math.max(0, strikeDollars - px);
    const perSharePnl = isShort ? premiumDollars - intrinsic : intrinsic - premiumDollars;
    points.push({
      underlyingPrice: Number(px.toFixed(2)),
      pnlDollars: Number((perSharePnl * quantity * multiplier).toFixed(2)),
    });
  }

  const breakeven =
    optionType === 'call'
      ? Number((strikeDollars + premiumDollars).toFixed(2))
      : Number(Math.max(0, strikeDollars - premiumDollars).toFixed(2));

  let maxProfitDollars: number | null;
  let maxLossDollars: number | null;
  const totalPremium = Number((premiumDollars * quantity * multiplier).toFixed(2));
  const strikeTotal = Number((strikeDollars * quantity * multiplier).toFixed(2));

  if (!isShort) {
    maxLossDollars = -totalPremium;
    maxProfitDollars = optionType === 'call' ? null : Number((strikeTotal - totalPremium).toFixed(2));
  } else {
    maxProfitDollars = totalPremium;
    maxLossDollars = optionType === 'call' ? null : Number((-(strikeTotal - totalPremium)).toFixed(2));
  }

  return {
    points,
    breakeven,
    maxProfitDollars,
    maxLossDollars,
    minPrice,
    maxPrice,
    isCredit,
  };
}

/** Standard normal CDF (Abramowitz & Stegun 7.1.26, max error < 1.5e-7). */
function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * absX);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const erf = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-absX * absX);
  return 0.5 * (1 + sign * erf);
}

/**
 * Standard tastylive 1-SD ATM straddle expected move formula in SubCents:
 * 0.85 * (ATM Call Mid + ATM Put Mid).
 */
export function computeExpectedMoveSubCents(
  atmCallMidSubCents: number,
  atmPutMidSubCents: number,
): number {
  const call = Number.isFinite(atmCallMidSubCents) ? Math.max(0, atmCallMidSubCents) : 0;
  const put = Number.isFinite(atmPutMidSubCents) ? Math.max(0, atmPutMidSubCents) : 0;
  return Math.round(0.85 * (call + put));
}

/**
 * Estimates Probability of Profit (POP %) at expiration for opening option orders (BTO / STO).
 * Returns null for closing orders (STC / BTC) or when neither live delta nor spot price is available.
 */
export function estimateOptionPopPct(params: {
  action: OptionAction;
  optionType: OptionType;
  delta?: number | null;
  strikeSubCents: number;
  spotSubCents: number;
  limitPriceSubCents: number;
}): number | null {
  if (params.action === 'STC' || params.action === 'BTC') {
    return null;
  }

  let baseProb: number;
  if (typeof params.delta === 'number' && Number.isFinite(params.delta)) {
    baseProb = Math.min(0.99, Math.max(0.01, Math.abs(params.delta)));
  } else if (
    Number.isFinite(params.spotSubCents) &&
    params.spotSubCents > 0 &&
    Number.isFinite(params.strikeSubCents) &&
    params.strikeSubCents > 0
  ) {
    const signedMoneyness =
      params.optionType === 'call'
        ? (params.spotSubCents - params.strikeSubCents) / params.spotSubCents
        : (params.strikeSubCents - params.spotSubCents) / params.spotSubCents;
    baseProb = Math.min(0.99, Math.max(0.01, normalCdf(signedMoneyness / 0.05)));
  } else {
    return null;
  }

  let extrinsicPenalty = 0;
  if (
    Number.isFinite(params.spotSubCents) &&
    params.spotSubCents > 0 &&
    Number.isFinite(params.limitPriceSubCents) &&
    params.limitPriceSubCents > 0
  ) {
    const intrinsicSubCents =
      params.optionType === 'call'
        ? Math.max(0, params.spotSubCents - params.strikeSubCents)
        : Math.max(0, params.strikeSubCents - params.spotSubCents);
    const extrinsicSubCents = Math.max(0, params.limitPriceSubCents - intrinsicSubCents);
    if (extrinsicSubCents > 0) {
      const extrinsicRatio = extrinsicSubCents / params.spotSubCents;
      extrinsicPenalty = Math.min(baseProb * 0.45, Math.sqrt(extrinsicRatio) * 1.1 * baseProb);
    }
  }

  const buyerPop = Math.min(99, Math.max(1, Math.round((baseProb - extrinsicPenalty) * 100)));
  if (params.action === 'BTO') {
    return buyerPop;
  }
  return Math.min(99, Math.max(1, 100 - buyerPop));
}

export interface OptionHeatmapCell {
  pnlDollars: number;
  pnlPct: number;
}

export interface OptionHeatmapGrid {
  priceLevels: number[];
  pctOffsets: number[];
  timeLabels: string[];
  cells: OptionHeatmapCell[][];
}

function blackScholesPrice(
  spot: number,
  strike: number,
  timeYears: number,
  rate: number,
  iv: number,
  optionType: OptionType,
): number {
  const intrinsic = optionType === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  if (timeYears <= 0 || spot <= 0 || strike <= 0) {
    return intrinsic;
  }
  const sqrtT = Math.sqrt(timeYears);
  const d1 = (Math.log(spot / strike) + (rate + 0.5 * iv * iv) * timeYears) / (iv * sqrtT);
  const d2 = d1 - iv * sqrtT;
  const discK = strike * Math.exp(-rate * timeYears);
  if (optionType === 'call') {
    return Math.max(0, spot * normalCdf(d1) - discK * normalCdf(d2));
  }
  return Math.max(0, discK * normalCdf(-d2) - spot * normalCdf(-d1));
}

/**
 * Pure Black-Scholes P&L heatmap grid (OptionStrat style: highest underlying price on top,
 * lowest on bottom; 5 time columns from Now to Exp).
 */
export function computeOptionHeatmapGrid(params: {
  action: OptionAction;
  optionType: OptionType;
  strikeDollars: number;
  spotDollars: number;
  entryPriceDollars: number;
  quantity: number;
  multiplier: number;
  iv: number;
  dte: number;
}): OptionHeatmapGrid {
  const r = 0.045;
  const rawIv = Number.isFinite(params.iv) && params.iv > 0 ? params.iv : 0.35;
  const iv = Math.min(3.0, Math.max(0.08, rawIv));
  const safeDte = Number.isFinite(params.dte) ? Math.max(0, params.dte) : 0;
  const strike =
    Number.isFinite(params.strikeDollars) && params.strikeDollars > 0 ? params.strikeDollars : 0.01;
  const spot =
    Number.isFinite(params.spotDollars) && params.spotDollars > 0 ? params.spotDollars : strike;
  const entry = Math.max(0, Number.isFinite(params.entryPriceDollars) ? params.entryPriceDollars : 0);
  const qty = Math.max(1, Number.isFinite(params.quantity) ? Math.round(params.quantity) : 1);
  const mult = Math.max(1, Number.isFinite(params.multiplier) ? Math.round(params.multiplier) : 100);

  // Sorted highest price on top -> lowest on bottom (matching OptionStrat layout)
  const pctOffsets = iv > 0.65 ? [6, 3, 0, -3, -6] : [4, 2, 0, -2, -4];
  const priceLevels = pctOffsets.map((p) =>
    Math.max(0.01, Number((spot * (1 + p / 100)).toFixed(2))),
  );

  let timeLabels: string[];
  let timeYearsCols: number[];
  if (safeDte === 0) {
    timeLabels = ['Now', '+1h', '+2h', '+4h', 'Exp'];
    timeYearsCols = [6, 5, 4, 2, 0].map((hrs) => hrs / (24 * 365));
  } else {
    const remainingFractions = [1, 0.75, 0.5, 0.25, 0];
    timeYearsCols = remainingFractions.map((frac) => (safeDte * frac) / 365);
    timeLabels =
      safeDte >= 4
        ? [
            'Now',
            `D+${Math.round(safeDte * 0.25)}`,
            `D+${Math.round(safeDte * 0.5)}`,
            `D+${Math.round(safeDte * 0.75)}`,
            'Exp',
          ]
        : ['Now', '25%', '50%', '75%', 'Exp'];
  }

  // Matches computeOptionPayoffCurve: BTO/STC show long payoff, STO/BTC show short payoff
  const isShort = params.action === 'STO' || params.action === 'BTC';
  const basisDollars = entry * qty * mult;

  const cells: OptionHeatmapCell[][] = priceLevels.map((px) =>
    timeYearsCols.map((timeYears) => {
      const theo = blackScholesPrice(px, strike, timeYears, r, iv, params.optionType);
      const perSharePnl = isShort ? entry - theo : theo - entry;
      const pnlDollars = Number((perSharePnl * qty * mult).toFixed(2));
      const pnlPct = basisDollars > 0 ? Number(((pnlDollars / basisDollars) * 100).toFixed(1)) : 0;
      return { pnlDollars, pnlPct };
    }),
  );

  return {
    priceLevels,
    pctOffsets,
    timeLabels,
    cells,
  };
}
