import {
  PENNY_MIN_TICKS,
  STANDARD_MIN_TICKS,
  SUBCENTS_PER_DOLLAR,
  computeDte,
  formatSubCentsToBrokerPrice,
  getEasternParts,
  getTickForPrice,
  roundToTick,
  stepPriceByTicks,
  type MinTicks,
  type OptionSide,
  type OptionType,
  type PositionEffect,
} from '@better-robinhood/shared';

export interface SimAccount {
  accountNumber: string;
  type: 'margin' | 'cash' | 'limited_margin';
  brokerageAccountType: string;
  agenticAllowed: boolean;
  optionLevel: string;
  state: string;
  dayTradeCount: number;
  cashCents: number;
  baseCashCents: number;
  buyingPowerCents: number;
  optionsBuyingPowerCents: number;
  /** Baseline portfolio values anchored at seed time so totalValue = baseline + liveDelta */
  baseTotalValueCents: number;
  baseDayPnlCents: number;
  basePreviousCloseCents: number;
  baseOptionsMarketValueCents: number;
  baseEquityMarketValueCents: number;
  realizedPnlCents: number;
  portfolioSparkline: number[];
}

export interface SimEquityQuote {
  symbol: string;
  lastPriceSubCents: number;
  bidSubCents: number;
  askSubCents: number;
  previousCloseSubCents: number;
  sparkline: number[];
  updatedAtMs: number;
}

export interface SimEquityPosition {
  accountNumber: string;
  symbol: string;
  quantity: number;
  averageBuyPriceSubCents: number;
  sharesHeldForOptionsCollateral?: number;
  sharesPendingFromOptionsEvents?: number;
}

export interface SimEquityOrder {
  id: string;
  refId: string;
  accountNumber: string;
  symbol: string;
  side: OptionSide;
  orderType: 'market' | 'limit' | 'stop' | 'stop_limit';
  timeInForce: 'gfd' | 'gtc';
  marketHours: 'regular_hours' | 'extended_hours' | 'all_day_hours';
  limitPriceSubCents: number | null;
  stopPriceSubCents: number | null;
  averageFillPriceSubCents: number | null;
  notionalCents: number | null;
  quantity: number;
  processedQuantity: number;
  remainingQuantity: number;
  canceledQuantity: number;
  state: 'queued' | 'confirmed' | 'partially_filled' | 'filled' | 'cancelled' | 'rejected';
  isReplaceable: boolean;
  rejectReason: string | null;
  placedAgent: string | null;
  agentInitiated: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SimOptionChain {
  chainId: string;
  symbol: string;
  multiplier: number;
  minTicks: MinTicks;
  expirationDates: string[];
  baseIv: number;
}

export interface SimOptionInstrument {
  optionId: string;
  chainId: string;
  symbol: string;
  expirationDate: string;
  strikeSubCents: number;
  optionType: OptionType;
  multiplier: number;
  minTicks: MinTicks;
  state: 'active' | 'inactive';
  tradability: 'tradable' | 'untradable';
}

export interface SimOptionQuote {
  optionId: string;
  bidSubCents: number;
  askSubCents: number;
  markSubCents: number;
  lastTradeSubCents: number;
  priorCloseSubCents: number;
  bidSize: number;
  askSize: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  impliedVolatility: number;
  openInterest: number;
  volume: number;
  updatedAtMs: number;
}

export interface SimOptionPosition {
  id: string;
  accountNumber: string;
  optionId: string;
  chainId: string;
  symbol: string;
  type: 'long' | 'short';
  quantity: number;
  /** Always stored positive per share in SubCents; formatted signed total contract value on wire */
  averageCostPerShareSubCents: number;
  multiplier: number;
  collateralHeldQty: number;
  pendingExerciseQty: number;
}

export interface SimOptionOrderLeg {
  id: string;
  optionId: string;
  symbol: string;
  strikeSubCents: number;
  expirationDate: string;
  optionType: OptionType;
  side: OptionSide;
  positionEffect: PositionEffect;
  ratioQuantity: number;
}

export interface SimOptionOrder {
  id: string;
  refId: string;
  accountNumber: string;
  chainId: string;
  chainSymbol: string;
  direction: 'debit' | 'credit';
  orderType: 'limit' | 'market';
  timeInForce: 'gfd' | 'gtc';
  marketHours: 'regular_hours' | 'regular_curb_hours';
  limitPriceSubCents: number;
  averageFillPriceSubCents?: number | null;
  quantity: number;
  processedQuantity: number;
  remainingQuantity: number;
  canceledQuantity: number;
  state: 'queued' | 'confirmed' | 'partially_filled' | 'filled' | 'cancelled' | 'rejected';
  isReplaceable: boolean;
  openingStrategy: string | null;
  closingStrategy: string | null;
  rejectReason: string | null;
  placedAgent: string | null;
  agentInitiated: boolean;
  legs: SimOptionOrderLeg[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SimBrokerState {
  nowMs: number;
  accounts: Map<string, SimAccount>;
  equityQuotes: Map<string, SimEquityQuote>;
  equityPositions: SimEquityPosition[];
  chains: Map<string, SimOptionChain>;
  instruments: Map<string, SimOptionInstrument>;
  quotes: Map<string, SimOptionQuote>;
  optionPositions: Map<string, SimOptionPosition>; // key: `${accountNumber}:${optionId}`
  orders: Map<string, SimOptionOrder>; // key: brokerOrderId
  ordersByRefId: Map<string, string>; // refId -> brokerOrderId
  equityOrders: Map<string, SimEquityOrder>; // key: brokerOrderId
  equityOrdersByRefId: Map<string, string>; // refId -> brokerOrderId
  orderSeq: number;
  positionSeq: number;
  rngState: number;
}

export function positionKey(accountNumber: string, optionId: string): string {
  return `${accountNumber}:${optionId}`;
}

export function formatMinTicksWire(minTicks: MinTicks): {
  below_tick: string;
  above_tick: string;
  cutoff_price: string;
} {
  return {
    below_tick: (minTicks.belowTickSubCents / SUBCENTS_PER_DOLLAR).toFixed(2),
    above_tick: (minTicks.aboveTickSubCents / SUBCENTS_PER_DOLLAR).toFixed(2),
    cutoff_price: (minTicks.cutoffPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2),
  };
}

/** Standard normal CDF (Abramowitz & Stegun 7.1.26) */
function normCdf(x: number): number {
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

function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

/** Deterministic string hash -> [0, 1) */
function deterministicUnit(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10_000) / 10_000;
}

function addCalendarDays(dateStr: string, days: number): string {
  const parts = dateStr.split('-').map(Number);
  const y = parts[0] ?? 2026;
  const m = parts[1] ?? 1;
  const d = parts[2] ?? 1;
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function getDayOfWeekUtc(dateStr: string): number {
  const parts = dateStr.split('-').map(Number);
  const y = parts[0] ?? 2026;
  const m = parts[1] ?? 1;
  const d = parts[2] ?? 1;
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function thirdFridayOfMonth(year: number, monthIndex0: number): string {
  const firstOfMonth = new Date(Date.UTC(year, monthIndex0, 1));
  const firstDow = firstOfMonth.getUTCDay();
  const daysToFirstFriday = (5 - firstDow + 7) % 7;
  const thirdFridayDay = 1 + daysToFirstFriday + 14;
  const dt = new Date(Date.UTC(year, monthIndex0, thirdFridayDay));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Generates 4 strictly distinct sorted expirations anchored to today ET:
 * [0] 0DTE (today ET)
 * [1] 1DTE (tomorrow)
 * [2] weekly Friday strictly after 1DTE
 * [3] monthly 3rd Friday (>= 18 days after today)
 */
export function buildExpirations(nowMs: number): [string, string, string, string] {
  const todayEt = getEasternParts(nowMs).dateStr;
  const exp0 = todayEt;
  const exp1 = addCalendarDays(todayEt, 1);

  // Nearest Friday strictly after exp1
  let weeklyOffset = 2;
  let expWeekly = addCalendarDays(todayEt, weeklyOffset);
  while (getDayOfWeekUtc(expWeekly) !== 5) {
    weeklyOffset += 1;
    expWeekly = addCalendarDays(todayEt, weeklyOffset);
  }

  // Monthly 3rd Friday at least 18 days out and strictly after expWeekly
  const parts = todayEt.split('-').map(Number);
  let y = parts[0] ?? 2026;
  let m0 = (parts[1] ?? 1) - 1;
  let expMonthly = thirdFridayOfMonth(y, m0);
  while (computeDte(expMonthly, nowMs) < 18 || expMonthly <= expWeekly) {
    m0 += 1;
    if (m0 >= 12) {
      m0 = 0;
      y += 1;
    }
    expMonthly = thirdFridayOfMonth(y, m0);
  }

  return [exp0, exp1, expWeekly, expMonthly];
}

export function buildOptionId(
  symbol: string,
  expirationDate: string,
  strikeDollars: number,
  optionType: OptionType,
): string {
  const expCompact = expirationDate.replace(/-/g, '');
  const strikeSlug = Number.isInteger(strikeDollars)
    ? String(strikeDollars)
    : strikeDollars.toFixed(2).replace(/\.?0+$/, '').replace('.', 'p');
  return `opt-${symbol.toLowerCase()}-${expCompact}-${strikeSlug}-${optionType === 'call' ? 'c' : 'p'}`;
}

/**
 * Computes Black-Scholes-like deterministic quote and Greeks aligned strictly to `minTicks`.
 */
export function priceOptionContract(params: {
  optionId: string;
  symbol: string;
  underlyingSubCents: number;
  previousUnderlyingSubCents: number;
  strikeSubCents: number;
  optionType: OptionType;
  dte: number;
  baseIv: number;
  minTicks: MinTicks;
  nowMs: number;
  existingOi?: number;
  existingVol?: number;
}): SimOptionQuote {
  const S = params.underlyingSubCents / SUBCENTS_PER_DOLLAR;
  const prevS = params.previousUnderlyingSubCents / SUBCENTS_PER_DOLLAR;
  const K = params.strikeSubCents / SUBCENTS_PER_DOLLAR;
  const r = 0.045;
  const effectiveDays = Math.max(0.25, params.dte <= 0 ? 0.35 : params.dte);
  const T = effectiveDays / 365;
  const sqrtT = Math.sqrt(T);

  // Realistic volatility skew + mild term structure
  const moneyness = Math.log(K / S);
  const skew = moneyness < 0 ? Math.abs(moneyness) * 0.45 : Math.abs(moneyness) * 0.18;
  const termBump = params.dte <= 1 ? 1.08 : params.dte <= 7 ? 1.0 : 0.94;
  const sigma = Math.max(0.08, Math.min(1.5, params.baseIv * termBump + skew));

  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const discK = K * Math.exp(-r * T);

  const rawPrice =
    params.optionType === 'call'
      ? Math.max(0.01, S * normCdf(d1) - discK * normCdf(d2))
      : Math.max(0.01, discK * normCdf(-d2) - S * normCdf(-d1));

  const delta = params.optionType === 'call' ? normCdf(d1) : normCdf(d1) - 1;
  const gamma = normPdf(d1) / (S * sigma * sqrtT);
  const vega = (S * normPdf(d1) * sqrtT) / 100;
  const theta =
    params.optionType === 'call'
      ? (-(S * normPdf(d1) * sigma) / (2 * sqrtT) - r * discK * normCdf(d2)) / 365
      : (-(S * normPdf(d1) * sigma) / (2 * sqrtT) + r * discK * normCdf(-d2)) / 365;

  const rawMarkSubCents = Math.round(rawPrice * SUBCENTS_PER_DOLLAR);
  const markSubCents = roundToTick(rawMarkSubCents, params.minTicks, 'nearest') as number;
  const tick = getTickForPrice(markSubCents, params.minTicks);

  // Realistic spread: 1-2 ticks for tight penny liquid names, wider for high-premium or far OTM
  const spreadTicks =
    params.minTicks.belowTickSubCents >= 500
      ? markSubCents >= 80_000
        ? 2
        : 1
      : markSubCents >= 100_000
        ? 4
        : markSubCents >= 30_000
          ? 2
          : 1;

  const halfDown = Math.max(1, Math.floor(spreadTicks / 2));
  const halfUp = Math.max(1, spreadTicks - halfDown);
  const minFloor = Math.max(100, params.minTicks.belowTickSubCents);

  let bidSubCents =
    markSubCents <= minFloor
      ? minFloor
      : (stepPriceByTicks(markSubCents, -halfDown, params.minTicks) as number);
  let askSubCents = stepPriceByTicks(markSubCents, halfUp, params.minTicks) as number;
  if (askSubCents <= bidSubCents) {
    askSubCents = stepPriceByTicks(bidSubCents, 1, params.minTicks) as number;
  }
  const finalMarkSubCents = roundToTick(Math.round((bidSubCents + askSubCents) / 2), params.minTicks, 'nearest') as number;

  // Approximate previous close via delta from prior underlying close
  const underlyingDeltaDollars = S - prevS;
  const priorApproxDollars = Math.max(0.01, rawPrice - delta * underlyingDeltaDollars);
  const priorCloseSubCents = roundToTick(
    Math.round(priorApproxDollars * SUBCENTS_PER_DOLLAR),
    params.minTicks,
    'nearest',
  ) as number;

  const u1 = deterministicUnit(`${params.optionId}:oi`);
  const u2 = deterministicUnit(`${params.optionId}:vol`);
  const u3 = deterministicUnit(`${params.optionId}:sz`);
  const atmWeight = Math.exp(-Math.pow(moneyness * 14, 2));
  const liquidityScale =
    params.symbol === 'SPY'
      ? 1.8
      : params.symbol === 'QQQ'
        ? 1.4
        : params.symbol === 'NVDA' || params.symbol === 'TSLA'
          ? 1.25
          : 0.9;

  const openInterest =
    params.existingOi ?? Math.max(45, Math.round((450 + 9_500 * atmWeight) * liquidityScale * (0.65 + u1 * 0.7)));
  const volume =
    params.existingVol ?? Math.max(12, Math.round(openInterest * (0.15 + u2 * 0.45)));
  const bidSize = Math.max(5, Math.round((15 + 180 * atmWeight) * (0.5 + u3)));
  const askSize = Math.max(5, Math.round((15 + 180 * atmWeight) * (0.5 + (1 - u3))));

  // Last trade sits at mark (or tick-aligned inside spread)
  const lastTradeSubCents = Math.max(bidSubCents, Math.min(askSubCents, finalMarkSubCents));
  void tick;

  return {
    optionId: params.optionId,
    bidSubCents,
    askSubCents,
    markSubCents: finalMarkSubCents,
    lastTradeSubCents,
    priorCloseSubCents,
    bidSize,
    askSize,
    delta: Number(delta.toFixed(4)),
    gamma: Number(gamma.toFixed(4)),
    theta: Number(theta.toFixed(4)),
    vega: Number(vega.toFixed(4)),
    impliedVolatility: Number(sigma.toFixed(4)),
    openInterest,
    volume,
    updatedAtMs: params.nowMs,
  };
}

function buildDeterministicSparkline(
  seedKey: string,
  startVal: number,
  endVal: number,
  points = 30,
  wiggleRatio = 0.0025,
): number[] {
  const result: number[] = [];
  for (let i = 0; i < points; i++) {
    const t = i / (points - 1);
    if (i === 0) {
      result.push(Number(startVal.toFixed(2)));
    } else if (i === points - 1) {
      result.push(Number(endVal.toFixed(2)));
    } else {
      const linear = startVal + (endVal - startVal) * t;
      const wave =
        Math.sin(t * Math.PI * 3 + deterministicUnit(seedKey) * Math.PI * 2) * 0.6 +
        (deterministicUnit(`${seedKey}:${i}`) - 0.5) * 0.8;
      const envelope = Math.sin(t * Math.PI); // 0 at ends, 1 in middle
      const val = linear * (1 + wave * wiggleRatio * envelope);
      result.push(Number(val.toFixed(2)));
    }
  }
  return result;
}

interface SymbolSeedConfig {
  symbol: string;
  priceDollars: number;
  prevCloseDollars: number;
  centerStrike: number;
  strikeStep: number;
  minTicks: MinTicks;
  baseIv: number;
}

const SYMBOL_CONFIGS: readonly SymbolSeedConfig[] = [
  {
    symbol: 'SPY',
    priceDollars: 598.42,
    prevCloseDollars: 593.10,
    centerStrike: 598,
    strikeStep: 1,
    minTicks: PENNY_MIN_TICKS,
    baseIv: 0.155,
  },
  {
    symbol: 'QQQ',
    priceDollars: 521.15,
    prevCloseDollars: 516.80,
    centerStrike: 521,
    strikeStep: 1,
    minTicks: PENNY_MIN_TICKS,
    baseIv: 0.195,
  },
  {
    symbol: 'NVDA',
    priceDollars: 141.80,
    prevCloseDollars: 138.95,
    centerStrike: 142,
    strikeStep: 1,
    minTicks: PENNY_MIN_TICKS,
    baseIv: 0.48,
  },
  {
    symbol: 'TSLA',
    priceDollars: 356.20,
    prevCloseDollars: 351.40,
    centerStrike: 355,
    strikeStep: 5,
    minTicks: STANDARD_MIN_TICKS,
    baseIv: 0.45,
  },
  {
    symbol: 'AAPL',
    priceDollars: 246.50,
    prevCloseDollars: 244.85,
    centerStrike: 247.5,
    strikeStep: 2.5,
    minTicks: PENNY_MIN_TICKS,
    baseIv: 0.24,
  },
  {
    symbol: 'IWM',
    priceDollars: 234.10,
    prevCloseDollars: 232.25,
    centerStrike: 234,
    strikeStep: 1,
    minTicks: PENNY_MIN_TICKS,
    baseIv: 0.21,
  },
];

export function computeOptionsMarketValueCents(
  state: Pick<SimBrokerState, 'optionPositions' | 'quotes'>,
  accountNumber: string,
): number {
  let total = 0;
  for (const pos of state.optionPositions.values()) {
    if (pos.accountNumber !== accountNumber) continue;
    const q = state.quotes.get(pos.optionId);
    const markSubCents = q ? q.markSubCents : pos.averageCostPerShareSubCents;
    const sign = pos.type === 'long' ? 1 : -1;
    total += Math.round((sign * markSubCents * pos.quantity * pos.multiplier) / 100);
  }
  return total;
}

export function computeEquityMarketValueCents(
  state: Pick<SimBrokerState, 'equityPositions' | 'equityQuotes'>,
  accountNumber: string,
): number {
  let total = 0;
  for (const pos of state.equityPositions) {
    if (pos.accountNumber !== accountNumber) continue;
    const q = state.equityQuotes.get(pos.symbol);
    const pxSubCents = q ? q.lastPriceSubCents : pos.averageBuyPriceSubCents;
    total += Math.round((pxSubCents * pos.quantity) / 100);
  }
  return total;
}

export function createSeedState(nowMs = Date.now()): SimBrokerState {
  const expirations = buildExpirations(nowMs);
  const [, , expWeekly, expMonthly] = expirations;

  const accounts = new Map<string, SimAccount>();
  const equityQuotes = new Map<string, SimEquityQuote>();
  const chains = new Map<string, SimOptionChain>();
  const instruments = new Map<string, SimOptionInstrument>();
  const quotes = new Map<string, SimOptionQuote>();
  const optionPositions = new Map<string, SimOptionPosition>();
  const orders = new Map<string, SimOptionOrder>();
  const ordersByRefId = new Map<string, string>();
  const equityOrders = new Map<string, SimEquityOrder>();
  const equityOrdersByRefId = new Map<string, string>();

  // 1. Seed equity quotes, chains, 4 expirations x 15 strikes x (call + put)
  for (const cfg of SYMBOL_CONFIGS) {
    const lastPriceSubCents = Math.round(cfg.priceDollars * SUBCENTS_PER_DOLLAR);
    const previousCloseSubCents = Math.round(cfg.prevCloseDollars * SUBCENTS_PER_DOLLAR);
    equityQuotes.set(cfg.symbol, {
      symbol: cfg.symbol,
      lastPriceSubCents,
      bidSubCents: lastPriceSubCents - 100,
      askSubCents: lastPriceSubCents + 100,
      previousCloseSubCents,
      sparkline: buildDeterministicSparkline(`eq:${cfg.symbol}`, cfg.prevCloseDollars, cfg.priceDollars, 30, 0.003),
      updatedAtMs: nowMs,
    });

    const chainId = `chain-${cfg.symbol.toLowerCase()}`;
    chains.set(chainId, {
      chainId,
      symbol: cfg.symbol,
      multiplier: 100,
      minTicks: cfg.minTicks,
      expirationDates: [...expirations],
      baseIv: cfg.baseIv,
    });

    for (const expDate of expirations) {
      const dte = computeDte(expDate, nowMs);
      for (let i = -7; i <= 7; i++) {
        const strikeDollars = Number((cfg.centerStrike + i * cfg.strikeStep).toFixed(2));
        const strikeSubCents = Math.round(strikeDollars * SUBCENTS_PER_DOLLAR);
        for (const optionType of ['call', 'put'] as const) {
          const optionId = buildOptionId(cfg.symbol, expDate, strikeDollars, optionType);
          instruments.set(optionId, {
            optionId,
            chainId,
            symbol: cfg.symbol,
            expirationDate: expDate,
            strikeSubCents,
            optionType,
            multiplier: 100,
            minTicks: cfg.minTicks,
            state: 'active',
            tradability: 'tradable',
          });
          quotes.set(
            optionId,
            priceOptionContract({
              optionId,
              symbol: cfg.symbol,
              underlyingSubCents: lastPriceSubCents,
              previousUnderlyingSubCents: previousCloseSubCents,
              strikeSubCents,
              optionType,
              dte,
              baseIv: cfg.baseIv,
              minTicks: cfg.minTicks,
              nowMs,
            }),
          );
        }
      }
    }
  }

  // 2. Seed equity holdings on RH-AG-4821
  const equityPositions: SimEquityPosition[] = [
    {
      accountNumber: 'RH-AG-4821',
      symbol: 'SPY',
      quantity: 40,
      averageBuyPriceSubCents: Math.round(572.40 * SUBCENTS_PER_DOLLAR),
    },
    {
      accountNumber: 'RH-AG-4821',
      symbol: 'NVDA',
      quantity: 120,
      averageBuyPriceSubCents: Math.round(128.50 * SUBCENTS_PER_DOLLAR),
    },
    {
      accountNumber: 'RH-AG-4821',
      symbol: 'AAPL',
      quantity: 35,
      averageBuyPriceSubCents: Math.round(231.20 * SUBCENTS_PER_DOLLAR),
    },
  ];

  // 3. Seed held option positions (BOTH long & short calls & puts + read-only primary account position)
  let positionSeq = 1;
  const addPosition = (params: {
    accountNumber: string;
    symbol: string;
    expirationDate: string;
    strikeDollars: number;
    optionType: OptionType;
    type: 'long' | 'short';
    quantity: number;
    avgPerShareDollars: number;
  }): SimOptionPosition => {
    const optionId = buildOptionId(params.symbol, params.expirationDate, params.strikeDollars, params.optionType);
    const inst = instruments.get(optionId);
    if (!inst) {
      throw new Error(`Seed position missing option instrument: ${optionId}`);
    }
    const pos: SimOptionPosition = {
      id: `pos-sim-${String(positionSeq++).padStart(4, '0')}`,
      accountNumber: params.accountNumber,
      optionId,
      chainId: inst.chainId,
      symbol: params.symbol,
      type: params.type,
      quantity: params.quantity,
      averageCostPerShareSubCents: Math.round(params.avgPerShareDollars * SUBCENTS_PER_DOLLAR),
      multiplier: inst.multiplier,
      collateralHeldQty: 0,
      pendingExerciseQty: 0,
    };
    optionPositions.set(positionKey(params.accountNumber, optionId), pos);
    return pos;
  };

  // Long 5x SPY nearest weekly 600C (avg $2.10/sh -> average_price "210.00")
  const spy600cPos = addPosition({
    accountNumber: 'RH-AG-4821',
    symbol: 'SPY',
    expirationDate: expWeekly,
    strikeDollars: 600,
    optionType: 'call',
    type: 'long',
    quantity: 5,
    avgPerShareDollars: 2.10,
  });

  // Short 3x NVDA nearest weekly 140P (avg $2.45/sh -> average_price "-245.00")
  addPosition({
    accountNumber: 'RH-AG-4821',
    symbol: 'NVDA',
    expirationDate: expWeekly,
    strikeDollars: 140,
    optionType: 'put',
    type: 'short',
    quantity: 3,
    avgPerShareDollars: 2.45,
  });

  // Long 4x QQQ nearest weekly 520P (avg $1.95/sh -> average_price "195.00")
  addPosition({
    accountNumber: 'RH-AG-4821',
    symbol: 'QQQ',
    expirationDate: expWeekly,
    strikeDollars: 520,
    optionType: 'put',
    type: 'long',
    quantity: 4,
    avgPerShareDollars: 1.95,
  });

  // Short 2x TSLA nearest weekly 360C (avg $4.20/sh -> average_price "-420.00", standard $0.05/$0.10 ticks!)
  addPosition({
    accountNumber: 'RH-AG-4821',
    symbol: 'TSLA',
    expirationDate: expWeekly,
    strikeDollars: 360,
    optionType: 'call',
    type: 'short',
    quantity: 2,
    avgPerShareDollars: 4.20,
  });

  // Read-only position in RH-PR-9104: Long 2x AAPL monthly 250C
  addPosition({
    accountNumber: 'RH-PR-9104',
    symbol: 'AAPL',
    expirationDate: expMonthly,
    strikeDollars: 250,
    optionType: 'call',
    type: 'long',
    quantity: 2,
    avgPerShareDollars: 4.80,
  });

  // 4. Seed accounts anchored to exact prompt portfolio metrics
  const agBaseOptMv = computeOptionsMarketValueCents({ optionPositions, quotes }, 'RH-AG-4821');
  const agBaseEqMv = computeEquityMarketValueCents({ equityPositions, equityQuotes }, 'RH-AG-4821');
  const prBaseOptMv = computeOptionsMarketValueCents({ optionPositions, quotes }, 'RH-PR-9104');
  const prBaseEqMv = computeEquityMarketValueCents({ equityPositions, equityQuotes }, 'RH-PR-9104');

  // RH-AG-4821: $48,210 total value, $28,400 options BP, $15,100 cash, +$1,142.50 (+2.43%) day P&L
  accounts.set('RH-AG-4821', {
    accountNumber: 'RH-AG-4821',
    type: 'margin',
    brokerageAccountType: 'agentic',
    agenticAllowed: true,
    optionLevel: 'option_level_3',
    state: 'active',
    dayTradeCount: 1,
    cashCents: 1_510_000, // $15,100.00
    baseCashCents: 1_510_000,
    buyingPowerCents: 2_840_000, // $28,400.00
    optionsBuyingPowerCents: 2_840_000, // $28,400.00
    baseTotalValueCents: 4_821_000, // $48,210.00
    baseDayPnlCents: 114_250, // +$1,142.50 (+2.43% of $47,067.50)
    basePreviousCloseCents: 4_706_750, // $47,067.50
    baseOptionsMarketValueCents: agBaseOptMv,
    baseEquityMarketValueCents: agBaseEqMv,
    realizedPnlCents: 0,
    portfolioSparkline: buildDeterministicSparkline('pf:RH-AG-4821', 47_067.50, 48_210.00, 30, 0.004),
  });

  // RH-PR-9104: read-only individual primary margin account
  accounts.set('RH-PR-9104', {
    accountNumber: 'RH-PR-9104',
    type: 'margin',
    brokerageAccountType: 'individual',
    agenticAllowed: false,
    optionLevel: 'option_level_3',
    state: 'active',
    dayTradeCount: 0,
    cashCents: 1_240_000, // $12,400.00
    baseCashCents: 1_240_000,
    buyingPowerCents: 1_925_000, // $19,250.00
    optionsBuyingPowerCents: 1_925_000, // $19,250.00
    baseTotalValueCents: 3_642_000, // $36,420.00
    baseDayPnlCents: 41_500, // +$415.00
    basePreviousCloseCents: 3_600_500,
    baseOptionsMarketValueCents: prBaseOptMv,
    baseEquityMarketValueCents: prBaseEqMv,
    realizedPnlCents: 0,
    portfolioSparkline: buildDeterministicSparkline('pf:RH-PR-9104', 36_005.00, 36_420.00, 30, 0.0025),
  });

  // 5. Seed 2 active single-leg working orders + 1 multi-leg spread order on RH-AG-4821
  let orderSeq = 1;

  // Working Order 1: STC 2x SPY nearest weekly 600C resting ABOVE ask
  const spy600cInst = instruments.get(spy600cPos.optionId);
  const spy600cQuote = quotes.get(spy600cPos.optionId);
  if (!spy600cInst || !spy600cQuote) {
    throw new Error('Missing seed SPY 600C instrument/quote');
  }
  const stcLimit = stepPriceByTicks(spy600cQuote.askSubCents, 25, spy600cInst.minTicks) as number;
  const ord1Id = `ord-sim-${String(orderSeq++).padStart(4, '0')}`;
  const ord1RefId = '11111111-1111-4111-8111-111111111101';
  orders.set(ord1Id, {
    id: ord1Id,
    refId: ord1RefId,
    accountNumber: 'RH-AG-4821',
    chainId: spy600cInst.chainId,
    chainSymbol: 'SPY',
    direction: 'credit',
    orderType: 'limit',
    timeInForce: 'gfd',
    marketHours: 'regular_hours',
    limitPriceSubCents: stcLimit,
    quantity: 2,
    processedQuantity: 0,
    remainingQuantity: 2,
    canceledQuantity: 0,
    state: 'confirmed',
    isReplaceable: false,
    openingStrategy: null,
    closingStrategy: 'long_call',
    rejectReason: null,
    placedAgent: 'cockpit',
    agentInitiated: true,
    legs: [
      {
        id: `leg-${ord1Id}-1`,
        optionId: spy600cInst.optionId,
        symbol: 'SPY',
        strikeSubCents: spy600cInst.strikeSubCents,
        expirationDate: spy600cInst.expirationDate,
        optionType: 'call',
        side: 'sell',
        positionEffect: 'close',
        ratioQuantity: 1,
      },
    ],
    createdAtMs: nowMs - 15 * 60_000,
    updatedAtMs: nowMs - 15 * 60_000,
  });
  ordersByRefId.set(ord1RefId, ord1Id);

  // Working Order 2: BTO 2x QQQ nearest weekly 522C resting BELOW bid
  const qqq522cId = buildOptionId('QQQ', expWeekly, 522, 'call');
  const qqq522cInst = instruments.get(qqq522cId);
  const qqq522cQuote = quotes.get(qqq522cId);
  if (!qqq522cInst || !qqq522cQuote) {
    throw new Error('Missing seed QQQ 522C instrument/quote');
  }
  const btoLimit = stepPriceByTicks(qqq522cQuote.bidSubCents, -25, qqq522cInst.minTicks) as number;
  const ord2Id = `ord-sim-${String(orderSeq++).padStart(4, '0')}`;
  const ord2RefId = '11111111-1111-4111-8111-111111111102';
  orders.set(ord2Id, {
    id: ord2Id,
    refId: ord2RefId,
    accountNumber: 'RH-AG-4821',
    chainId: qqq522cInst.chainId,
    chainSymbol: 'QQQ',
    direction: 'debit',
    orderType: 'limit',
    timeInForce: 'gfd',
    marketHours: 'regular_hours',
    limitPriceSubCents: btoLimit,
    quantity: 2,
    processedQuantity: 0,
    remainingQuantity: 2,
    canceledQuantity: 0,
    state: 'confirmed',
    isReplaceable: false,
    openingStrategy: 'long_call',
    closingStrategy: null,
    rejectReason: null,
    placedAgent: 'cockpit',
    agentInitiated: true,
    legs: [
      {
        id: `leg-${ord2Id}-1`,
        optionId: qqq522cInst.optionId,
        symbol: 'QQQ',
        strikeSubCents: qqq522cInst.strikeSubCents,
        expirationDate: qqq522cInst.expirationDate,
        optionType: 'call',
        side: 'buy',
        positionEffect: 'open',
        ratioQuantity: 1,
      },
    ],
    createdAtMs: nowMs - 8 * 60_000,
    updatedAtMs: nowMs - 8 * 60_000,
  });
  ordersByRefId.set(ord2RefId, ord2Id);

  // Working Order 3: Multi-leg spread order (legs.length === 2, placed via mobile app)
  const spy598cId = buildOptionId('SPY', expWeekly, 598, 'call');
  const spy602cId = buildOptionId('SPY', expWeekly, 602, 'call');
  const spy598cInst = instruments.get(spy598cId);
  const spy602cInst = instruments.get(spy602cId);
  if (!spy598cInst || !spy602cInst) {
    throw new Error('Missing seed SPY spread legs');
  }
  const ord3Id = `ord-sim-${String(orderSeq++).padStart(4, '0')}`;
  const ord3RefId = '11111111-1111-4111-8111-111111111103';
  orders.set(ord3Id, {
    id: ord3Id,
    refId: ord3RefId,
    accountNumber: 'RH-AG-4821',
    chainId: spy598cInst.chainId,
    chainSymbol: 'SPY',
    direction: 'debit',
    orderType: 'limit',
    timeInForce: 'gfd',
    marketHours: 'regular_hours',
    limitPriceSubCents: Math.round(1.50 * SUBCENTS_PER_DOLLAR),
    quantity: 1,
    processedQuantity: 0,
    remainingQuantity: 1,
    canceledQuantity: 0,
    state: 'confirmed',
    isReplaceable: false,
    openingStrategy: 'long_call_spread',
    closingStrategy: null,
    rejectReason: null,
    placedAgent: 'mobile',
    agentInitiated: false,
    legs: [
      {
        id: `leg-${ord3Id}-1`,
        optionId: spy598cInst.optionId,
        symbol: 'SPY',
        strikeSubCents: spy598cInst.strikeSubCents,
        expirationDate: spy598cInst.expirationDate,
        optionType: 'call',
        side: 'buy',
        positionEffect: 'open',
        ratioQuantity: 1,
      },
      {
        id: `leg-${ord3Id}-2`,
        optionId: spy602cInst.optionId,
        symbol: 'SPY',
        strikeSubCents: spy602cInst.strikeSubCents,
        expirationDate: spy602cInst.expirationDate,
        optionType: 'call',
        side: 'sell',
        positionEffect: 'open',
        ratioQuantity: 1,
      },
    ],
    createdAtMs: nowMs - 22 * 60_000,
    updatedAtMs: nowMs - 22 * 60_000,
  });
  ordersByRefId.set(ord3RefId, ord3Id);

  return {
    nowMs,
    accounts,
    equityQuotes,
    equityPositions,
    chains,
    instruments,
    quotes,
    optionPositions,
    orders,
    ordersByRefId,
    equityOrders,
    equityOrdersByRefId,
    orderSeq,
    positionSeq,
    rngState: 0x5f3759df,
  };
}

export function formatContractAveragePriceWire(pos: SimOptionPosition): string {
  const totalPerContractDollars = (pos.averageCostPerShareSubCents * pos.multiplier) / SUBCENTS_PER_DOLLAR;
  const signed = pos.type === 'short' ? -totalPerContractDollars : totalPerContractDollars;
  return signed.toFixed(2);
}

export function formatStrikeWire(strikeSubCents: number): string {
  return (strikeSubCents / SUBCENTS_PER_DOLLAR).toFixed(4);
}

export function formatOrderPriceWire(priceSubCents: number, minTicks?: MinTicks): string {
  return formatSubCentsToBrokerPrice(priceSubCents, minTicks);
}
