import {
  PENNY_MIN_TICKS,
  STANDARD_MIN_TICKS,
  computeDte,
  tryParseDecimalToCents,
  tryParseDecimalToSubCents,
  type Account,
  type BrokerOrder,
  type BrokerOrderLeg,
  type EquityBrokerOrder,
  type EquityPosition,
  type MinTicks,
  type OptionContractQuote,
  type OptionPosition,
  type OptionSide,
  type OptionType,
  type PortfolioSummary,
  type PositionEffect,
} from '@better-robinhood/shared';
import { z } from 'zod';

export interface ExpirationChainOption {
  chainId: string;
  chainSymbol: string;
  settleOnOpen: boolean;
}

export interface OptionChainMetadata {
  chainId: string;
  symbol: string;
  expirations: string[];
  multiplier: number;
  minTicks: MinTicks;
  isIndex?: boolean;
  /** Per-expiration preferred chain UUID (e.g. PM-settled SPXW preferred over AM-settled SPX). */
  chainIdByExpiration?: Record<string, string>;
  /** All available chains per expiration (PM-settled first, then AM-settled) for explicit settlement selection. */
  chainIdsByExpiration?: Record<string, ExpirationChainOption[]>;
}

export interface OptionInstrumentInfo {
  optionId: string;
  chainId: string;
  symbol: string;
  expirationDate: string;
  strikeSubCents: number;
  optionType: OptionType;
  multiplier: number;
  minTicks: MinTicks;
  tradable: boolean;
  state: string;
  settleOnOpen?: boolean;
}

// ---------------------------------------------------------------------------
// Strict Zod payload normalizers (Robinhood snake_case & camelCase compatible)
// ---------------------------------------------------------------------------

export const DecimalLike = z.union([z.string(), z.number(), z.null(), z.undefined()]);

export function toNumber(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

export function toOptionalNumber(v: unknown): number | null {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function toInt(v: unknown, fallback = 0): number {
  return Math.round(toNumber(v, fallback));
}

export function toTimestampMs(v: unknown, fallbackMs: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v < 10_000_000_000 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v === 'string' && v.trim() !== '') {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
    const asNum = Number(v);
    if (Number.isFinite(asNum)) {
      return asNum < 10_000_000_000 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
  }
  return fallbackMs;
}

export function cleanMoneyString(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  let neg = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    neg = true;
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/[\$,+\s]/g, '');
  if (s.startsWith('-')) {
    neg = !neg;
    s = s.slice(1);
  }
  if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
  return neg ? `-${s}` : s;
}

export function extractMoneyLike(v: unknown, depth = 0): string | number | null {
  if (depth > 4 || v === null || v === undefined) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') return cleanMoneyString(v);
  if (typeof v === 'object' && !Array.isArray(v)) {
    const rec = v as Record<string, unknown>;
    for (const key of [
      'amount',
      'value',
      'dollars',
      'price',
      'net_amount',
      'total',
      'realized_gain',
      'gain',
    ]) {
      if (rec[key] !== undefined && rec[key] !== null) {
        const inner = extractMoneyLike(rec[key], depth + 1);
        if (inner !== null) return inner;
      }
    }
  }
  return null;
}

export function tryParseMoneyToCentsNullable(v: unknown): number | null {
  const raw = extractMoneyLike(v);
  if (raw === null) return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return tryParseDecimalToCents(raw, Math.round(num * 100));
}

export function unwrapMcpData(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if ('data' in rec && rec['data'] !== null && rec['data'] !== undefined && typeof rec['data'] === 'object') {
      return rec['data'];
    }
  }
  return raw;
}

export function extractArray(raw: unknown, candidateKeys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  const unwrapped = unwrapMcpData(raw);
  if (Array.isArray(unwrapped)) return unwrapped;
  for (const target of [unwrapped, raw]) {
    if (target && typeof target === 'object' && !Array.isArray(target)) {
      const rec = target as Record<string, unknown>;
      for (const k of candidateKeys) {
        const val = rec[k];
        if (Array.isArray(val)) return val;
      }
    }
  }
  return [];
}

export function extractNextCursor(raw: unknown): string {
  const unwrapped = unwrapMcpData(raw);
  for (const target of [unwrapped, raw]) {
    if (target && typeof target === 'object' && !Array.isArray(target)) {
      const rec = target as Record<string, unknown>;
      const nextVal = rec['next'] ?? rec['next_cursor'];
      if (typeof nextVal === 'string') {
        const trimmed = nextVal.trim();
        if (trimmed.length > 0) return trimmed;
      }
    }
  }
  return '';
}

const OPTION_UUID_RE = /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;

export function extractOptionId(raw: Record<string, unknown>, fallback = ''): string {
  const direct = raw['option_id'] ?? raw['optionId'] ?? raw['instrument_id'];
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim();
  }
  const optUrl = raw['option'] ?? raw['instrument'];
  if (typeof optUrl === 'string' && optUrl.trim().length > 0) {
    const trimmed = optUrl.trim();
    const match = OPTION_UUID_RE.exec(trimmed);
    if (match?.[1]) {
      return match[1];
    }
    return trimmed;
  }
  if (fallback) return fallback;
  const idVal = raw['id'];
  if (typeof idVal === 'string' && idVal.trim().length > 0) {
    return idVal.trim();
  }
  return '';
}

export function parseMinTicks(raw: unknown, symbolHint?: string): MinTicks {
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const belowRaw = rec['below_tick'] ?? rec['belowTick'] ?? rec['belowTickSubCents'];
    const aboveRaw = rec['above_tick'] ?? rec['aboveTick'] ?? rec['aboveTickSubCents'];
    const cutoffRaw = rec['cutoff_price'] ?? rec['cutoffPrice'] ?? rec['cutoffPriceSubCents'];

    const isSubCents =
      typeof rec['belowTickSubCents'] === 'number' || typeof rec['aboveTickSubCents'] === 'number';
    if (isSubCents) {
      return {
        belowTickSubCents: Math.max(100, toInt(belowRaw, 100)),
        aboveTickSubCents: Math.max(100, toInt(aboveRaw, 100)),
        cutoffPriceSubCents: Math.max(0, toInt(cutoffRaw, 0)),
      };
    }

    const below = tryParseDecimalToSubCents(belowRaw as string | number | null | undefined, 0);
    const above = tryParseDecimalToSubCents(aboveRaw as string | number | null | undefined, 0);
    const cutoff = tryParseDecimalToSubCents(cutoffRaw as string | number | null | undefined, 0);
    if (below > 0 && above > 0) {
      return {
        belowTickSubCents: Math.max(100, below),
        aboveTickSubCents: Math.max(100, above),
        cutoffPriceSubCents: Math.max(0, cutoff),
      };
    }
  }
  if (symbolHint && ['SPY', 'QQQ', 'IWM', 'AAPL', 'NVDA', 'TSLA', 'MSFT', 'META', 'AMZN'].includes(symbolHint.toUpperCase())) {
    return PENNY_MIN_TICKS;
  }
  return STANDARD_MIN_TICKS;
}

const RawAccountSchema = z.object({}).passthrough();

export function normalizeAccount(raw: unknown): Account | null {
  const parsed = RawAccountSchema.safeParse(raw);
  if (!parsed.success) return null;
  const r = parsed.data as Record<string, unknown>;
  const accountNumber = String(r['account_number'] ?? r['accountNumber'] ?? r['id'] ?? '').trim();
  if (!accountNumber) return null;

  const rawType = String(r['type'] ?? r['account_type'] ?? 'unknown').toLowerCase();
  const type: Account['type'] =
    rawType === 'cash' || rawType === 'margin' || rawType === 'limited_margin' ? rawType : 'unknown';

  const brokerageAccountType = String(
    r['brokerage_account_type'] ?? r['brokerageAccountType'] ?? rawType,
  );
  const agenticAllowedRaw = r['agentic_allowed'] ?? r['agenticAllowed'] ?? r['agentic_trading_enabled'];
  const agenticAllowed =
    agenticAllowedRaw === true ||
    (typeof agenticAllowedRaw === 'string' && agenticAllowedRaw.trim().toLowerCase() === 'true');

  const optionLevel = String(
    r['option_level'] ?? r['optionLevel'] ?? r['max_ach_early_access_amount'] ?? 'level_2',
  );
  const state = String(r['state'] ?? 'active');
  const dayTradeRaw = r['day_trade_count'] ?? r['dayTradeCount'];

  return {
    accountNumber,
    type,
    brokerageAccountType,
    agenticAllowed,
    optionLevel,
    state,
    dayTradeCount: dayTradeRaw === undefined || dayTradeRaw === null ? null : Math.max(0, toInt(dayTradeRaw)),
  };
}

export function normalizePortfolio(
  raw: unknown,
  fallbackAccountNumber: string,
  nowMs: number,
): PortfolioSummary {
  const unwrapped = unwrapMcpData(raw);
  const container =
    unwrapped && typeof unwrapped === 'object' && 'portfolio' in (unwrapped as Record<string, unknown>)
      ? ((unwrapped as Record<string, unknown>)['portfolio'] as Record<string, unknown>)
      : ((unwrapped ?? {}) as Record<string, unknown>);

  const accountNumber = String(
    container['account_number'] ?? container['accountNumber'] ?? fallbackAccountNumber,
  );

  const totalValueCents =
    typeof container['totalValueCents'] === 'number'
      ? Math.round(container['totalValueCents'])
      : tryParseDecimalToCents(
          (container['equity'] ??
            container['total_value'] ??
            container['market_value'] ??
            container['net_liquidation_value'] ??
            0) as string | number,
        );

  const equityValueCents =
    typeof container['equityValueCents'] === 'number'
      ? Math.round(container['equityValueCents'])
      : tryParseDecimalToCents(
          (container['equity_value'] ?? container['stock_market_value'] ?? container['market_value'] ?? 0) as
            | string
            | number,
        );

  const optionsValueCents =
    typeof container['optionsValueCents'] === 'number'
      ? Math.round(container['optionsValueCents'])
      : tryParseDecimalToCents(
          (container['options_value'] ?? container['option_market_value'] ?? 0) as string | number,
        );

  const cashCents =
    typeof container['cashCents'] === 'number'
      ? Math.round(container['cashCents'])
      : tryParseDecimalToCents((container['cash'] ?? container['cash_balance'] ?? 0) as string | number);

  const bpObj =
    container['buying_power'] && typeof container['buying_power'] === 'object' && !Array.isArray(container['buying_power'])
      ? (container['buying_power'] as Record<string, unknown>)
      : null;

  const buyingPowerCents =
    typeof container['buyingPowerCents'] === 'number'
      ? Math.round(container['buyingPowerCents'])
      : tryParseDecimalToCents(
          (bpObj
            ? (bpObj['buying_power'] ?? bpObj['intraday_buying_power'] ?? container['cash'] ?? 0)
            : (container['buying_power'] ?? container['cash'] ?? 0)) as string | number,
        );

  const optionsBuyingPowerCents =
    typeof container['optionsBuyingPowerCents'] === 'number'
      ? Math.round(container['optionsBuyingPowerCents'])
      : tryParseDecimalToCents(
          (container['options_buying_power'] ??
            (bpObj
              ? (bpObj['unleveraged_buying_power'] ?? bpObj['buying_power'] ?? container['cash'] ?? 0)
              : (container['buying_power'] ?? container['cash'] ?? 0))) as string | number,
        );

  const prevCloseCents = tryParseDecimalToCents(
    (container['equity_previous_close'] ?? container['adjusted_equity_previous_close'] ?? 0) as string | number,
  );

  const dayPnlCents =
    typeof container['dayPnlCents'] === 'number'
      ? Math.round(container['dayPnlCents'])
      : container['day_pnl'] !== undefined
        ? tryParseDecimalToCents(container['day_pnl'] as string | number)
        : prevCloseCents > 0
          ? totalValueCents - prevCloseCents
          : 0;

  const dayPnlPct =
    typeof container['dayPnlPct'] === 'number'
      ? container['dayPnlPct']
      : container['day_pnl_pct'] !== undefined
        ? toNumber(container['day_pnl_pct'])
        : prevCloseCents > 0
          ? Number(((dayPnlCents / prevCloseCents) * 100).toFixed(2))
          : 0;

  return {
    accountNumber,
    totalValueCents,
    equityValueCents,
    optionsValueCents,
    cashCents,
    buyingPowerCents,
    optionsBuyingPowerCents,
    dayPnlCents,
    dayPnlPct,
    asOfMs: nowMs,
  };
}

export function normalizeEquityPosition(
  raw: unknown,
  fallbackAccountNumber: string,
): EquityPosition | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const symbol = String(r['symbol'] ?? '').trim().toUpperCase();
  if (!symbol) return null;
  const quantity = toNumber(r['quantity'], 0);
  if (quantity === 0) return null;

  const accountNumber = String(r['account_number'] ?? r['accountNumber'] ?? fallbackAccountNumber);
  const averageCostSubCents =
    typeof r['averageCostSubCents'] === 'number'
      ? Math.round(r['averageCostSubCents'])
      : Math.abs(tryParseDecimalToSubCents((r['average_buy_price'] ?? r['average_cost'] ?? 0) as string | number));
  const lastPriceSubCents =
    typeof r['lastPriceSubCents'] === 'number'
      ? Math.round(r['lastPriceSubCents'])
      : Math.abs(
          tryParseDecimalToSubCents((r['last_trade_price'] ?? r['price'] ?? r['last_price'] ?? 0) as string | number),
        );
  const bidSubCents =
    typeof r['bidSubCents'] === 'number'
      ? Math.round(r['bidSubCents'])
      : Math.abs(tryParseDecimalToSubCents((r['bid_price'] ?? r['bid'] ?? lastPriceSubCents / 10_000) as string | number));
  const askSubCents =
    typeof r['askSubCents'] === 'number'
      ? Math.round(r['askSubCents'])
      : Math.abs(tryParseDecimalToSubCents((r['ask_price'] ?? r['ask'] ?? lastPriceSubCents / 10_000) as string | number));

  const marketValueCents =
    typeof r['marketValueCents'] === 'number'
      ? Math.round(r['marketValueCents'])
      : Math.round((lastPriceSubCents * quantity) / 100);
  const costBasisCents = Math.round((averageCostSubCents * quantity) / 100);
  const totalPnlCents =
    typeof r['totalPnlCents'] === 'number' ? Math.round(r['totalPnlCents']) : marketValueCents - costBasisCents;
  const totalPnlPct =
    typeof r['totalPnlPct'] === 'number'
      ? r['totalPnlPct']
      : costBasisCents > 0
        ? Number(((totalPnlCents / costBasisCents) * 100).toFixed(2))
        : 0;
  const dayPnlCents =
    typeof r['dayPnlCents'] === 'number'
      ? Math.round(r['dayPnlCents'])
      : tryParseDecimalToCents((r['day_pnl'] ?? 0) as string | number);

  const workingCloseQty = Math.max(
    0,
    toNumber(r['shares_held_for_sells'] ?? r['workingCloseQty'] ?? 0, 0),
  );
  const collateralHeldQty = Math.max(
    0,
    toNumber(r['shares_held_for_options_collateral'] ?? r['collateralHeldQty'] ?? 0, 0),
  );
  const pendingOptionsEventsQty = Math.max(
    0,
    toNumber(r['shares_pending_from_options_events'] ?? r['pendingOptionsEventsQty'] ?? 0, 0),
  );
  const explicitAvail = r['availableQty'] !== undefined ? toNumber(r['availableQty'], Number.NaN) : Number.NaN;
  const availableQty = Number.isFinite(explicitAvail)
    ? Math.max(0, explicitAvail)
    : Number(Math.max(0, quantity - workingCloseQty - collateralHeldQty).toFixed(6));
  const instrumentId = r['instrument_id']
    ? String(r['instrument_id'])
    : r['instrumentId']
      ? String(r['instrumentId'])
      : null;

  return {
    accountNumber,
    symbol,
    instrumentId,
    quantity,
    availableQty,
    workingCloseQty,
    collateralHeldQty,
    pendingOptionsEventsQty,
    averageCostSubCents,
    lastPriceSubCents,
    bidSubCents,
    askSubCents,
    dayPnlCents,
    totalPnlCents,
    totalPnlPct,
    marketValueCents,
    tradable: r['tradable'] === undefined ? true : Boolean(r['tradable']),
  };
}

/**
 * Normalizes Robinhood option position payloads:
 * Explicitly handles Robinhood's `average_price` sign & 100x total contract value convention
 * (e.g. short 1 contract at $2.60/sh has `average_price: "-260.0000"`, `trade_value_multiplier: "100.0000"`).
 */
export function normalizeOptionPosition(
  raw: unknown,
  fallbackAccountNumber: string,
  nowMs: number,
  quoteOverride?: OptionContractQuote | null,
): OptionPosition | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;

  const optionId = extractOptionId(r);
  if (!optionId) return null;

  const rawQty = toNumber(r['quantity'], 0);
  const quantity = Math.round(Math.abs(rawQty));
  if (quantity <= 0) return null;

  const symbol = String(
    r['chain_symbol'] ?? r['symbol'] ?? quoteOverride?.symbol ?? '',
  )
    .trim()
    .toUpperCase();
  const chainId = String(r['chain_id'] ?? r['chainId'] ?? quoteOverride?.chainId ?? symbol);
  const accountNumber = String(r['account_number'] ?? r['accountNumber'] ?? fallbackAccountNumber);

  const multiplier = Math.max(
    1,
    toInt(r['trade_value_multiplier'] ?? r['multiplier'] ?? quoteOverride?.multiplier, 100),
  );

  // Determine long vs short cleanly from explicit type OR negative average_price / negative quantity
  const rawType = String(r['type'] ?? r['position_type'] ?? r['positionType'] ?? '').toLowerCase();
  const rawAveragePriceDecimal = r['average_price'] ?? r['averagePrice'];
  const parsedRawAverageSubCents =
    rawAveragePriceDecimal !== undefined && rawAveragePriceDecimal !== null
      ? tryParseDecimalToSubCents(rawAveragePriceDecimal as string | number, 0)
      : 0;

  let positionType: 'long' | 'short';
  if (rawType === 'short') {
    positionType = 'short';
  } else if (rawType === 'long') {
    positionType = 'long';
  } else if (parsedRawAverageSubCents < 0 || rawQty < 0) {
    positionType = 'short';
  } else {
    positionType = 'long';
  }

  // Convert Robinhood 100x contract total `average_price` to positive per-share SubCents
  let averageCostPerShareSubCents: number;
  if (typeof r['averageCostPerShareSubCents'] === 'number') {
    averageCostPerShareSubCents = Math.max(0, Math.round(Math.abs(r['averageCostPerShareSubCents'])));
  } else if (r['average_cost_per_share'] !== undefined && r['average_cost_per_share'] !== null) {
    averageCostPerShareSubCents = Math.abs(
      tryParseDecimalToSubCents(r['average_cost_per_share'] as string | number, 0),
    );
  } else {
    averageCostPerShareSubCents = Math.round(Math.abs(parsedRawAverageSubCents) / multiplier);
  }

  const strikeSubCents =
    typeof r['strikeSubCents'] === 'number'
      ? Math.round(r['strikeSubCents'])
      : r['strike_price'] !== undefined
        ? Math.abs(tryParseDecimalToSubCents(r['strike_price'] as string | number, 0))
        : (quoteOverride?.strikeSubCents ?? 10_000);

  const expirationDate = String(
    r['expiration_date'] ?? r['expirationDate'] ?? quoteOverride?.expirationDate ?? '2099-01-01',
  );
  const rawOptType = String(
    r['option_type'] ?? r['optionType'] ?? quoteOverride?.optionType ?? 'call',
  ).toLowerCase();
  const optionType: OptionType = rawOptType === 'put' ? 'put' : 'call';

  const minTicks =
    r['min_ticks'] || r['minTicks']
      ? parseMinTicks(r['min_ticks'] ?? r['minTicks'], symbol)
      : (quoteOverride?.minTicks ?? parseMinTicks(null, symbol));

  const bidSubCents =
    quoteOverride?.bidSubCents ??
    (typeof r['bidSubCents'] === 'number'
      ? Math.round(r['bidSubCents'])
      : Math.max(0, tryParseDecimalToSubCents((r['bid_price'] ?? r['bid'] ?? 0) as string | number, 0)));
  const askSubCents =
    quoteOverride?.askSubCents ??
    (typeof r['askSubCents'] === 'number'
      ? Math.round(r['askSubCents'])
      : Math.max(0, tryParseDecimalToSubCents((r['ask_price'] ?? r['ask'] ?? 0) as string | number, 0)));
  const markSubCents =
    quoteOverride?.markSubCents ??
    (typeof r['markSubCents'] === 'number'
      ? Math.round(r['markSubCents'])
      : Math.max(
          0,
          tryParseDecimalToSubCents(
            (r['adjusted_mark_price'] ?? r['mark_price'] ?? r['mark'] ?? 0) as string | number,
            0,
          ),
        ) || (bidSubCents > 0 && askSubCents > 0 ? Math.round((bidSubCents + askSubCents) / 2) : 0));
  const lastTradeSubCents =
    quoteOverride?.lastTradeSubCents ??
    (typeof r['lastTradeSubCents'] === 'number'
      ? Math.round(r['lastTradeSubCents'])
      : Math.max(0, tryParseDecimalToSubCents((r['last_trade_price'] ?? markSubCents / 10_000) as string | number, 0)));
  const priorCloseSubCents =
    quoteOverride && quoteOverride.priorCloseSubCents > 0
      ? quoteOverride.priorCloseSubCents
      : typeof r['priorCloseSubCents'] === 'number'
        ? Math.round(r['priorCloseSubCents'])
        : Math.max(
            0,
            tryParseDecimalToSubCents(
              (r['previous_close_price'] ?? r['prior_close_price'] ?? markSubCents / 10_000) as string | number,
              0,
            ),
          );

  const pendingExerciseQty = Math.max(
    0,
    toInt(
      r['pending_exercise_quantity'] ??
        r['pendingExerciseQty'] ??
        r['pending_assignment_quantity'] ??
        0,
    ),
  );
  const collateralHeldQty = Math.max(
    0,
    toInt(r['collateral_held_quantity'] ?? r['collateralHeldQty'] ?? r['held_for_collateral'] ?? 0),
  );
  const workingCloseRaw =
    r['working_close_quantity'] ??
    r['workingCloseQty'] ??
    (positionType === 'long' ? r['pending_sell_quantity'] : r['pending_buy_quantity']) ??
    0;
  const workingCloseQty = Math.max(0, toInt(workingCloseRaw, 0));
  const availableQtyRaw = r['available_quantity'] ?? r['availableQty'];
  const availableQty =
    availableQtyRaw !== undefined && availableQtyRaw !== null
      ? Math.max(0, Math.min(quantity, toInt(availableQtyRaw)))
      : Math.max(0, quantity - workingCloseQty - collateralHeldQty - pendingExerciseQty);

  const signedSign = positionType === 'long' ? 1 : -1;
  const grossMarketCents = Math.round((markSubCents * quantity * multiplier) / 100);
  const marketValueCents = signedSign * grossMarketCents;
  const costTotalCents = Math.round((averageCostPerShareSubCents * quantity * multiplier) / 100);
  const unrealizedPnlCents =
    positionType === 'long' ? grossMarketCents - costTotalCents : costTotalCents - grossMarketCents;
  const unrealizedPnlPct =
    costTotalCents > 0 ? Number(((unrealizedPnlCents / costTotalCents) * 100).toFixed(2)) : 0;

  return {
    optionId,
    chainId,
    accountNumber,
    symbol: symbol || 'UNKNOWN',
    strikeSubCents: Math.max(1, strikeSubCents),
    expirationDate,
    optionType,
    positionType,
    quantity,
    availableQty,
    workingCloseQty,
    collateralHeldQty,
    pendingExerciseQty,
    averageCostPerShareSubCents,
    multiplier,
    minTicks,
    bidSubCents,
    askSubCents,
    markSubCents,
    lastTradeSubCents,
    priorCloseSubCents,
    delta: quoteOverride?.delta ?? toOptionalNumber(r['delta']),
    gamma: quoteOverride?.gamma ?? toOptionalNumber(r['gamma']),
    theta: quoteOverride?.theta ?? toOptionalNumber(r['theta']),
    vega: quoteOverride?.vega ?? toOptionalNumber(r['vega']),
    impliedVolatility: quoteOverride?.impliedVolatility ?? toOptionalNumber(r['implied_volatility'] ?? r['impliedVolatility']),
    openInterest:
      quoteOverride?.openInterest ??
      (r['open_interest'] !== undefined ? Math.max(0, toInt(r['open_interest'])) : null),
    volume:
      quoteOverride?.volume ?? (r['volume'] !== undefined ? Math.max(0, toInt(r['volume'])) : null),
    unrealizedPnlCents,
    unrealizedPnlPct,
    marketValueCents,
    quoteAsOfMs: quoteOverride?.quoteAsOfMs ?? nowMs,
    ...((quoteOverride ? quoteOverride.overnightMarkOnly : Boolean(r['overnightMarkOnly']))
      ? { overnightMarkOnly: true }
      : {}),
    ...((quoteOverride ? quoteOverride.overnightStaleRth : Boolean(r['overnightStaleRth']))
      ? { overnightStaleRth: true }
      : {}),
    dte: computeDte(expirationDate, nowMs),
    tradable: r['tradable'] === undefined ? true : Boolean(r['tradable']),
  };
}

export function normalizeOptionQuote(
  raw: unknown,
  nowMs: number,
  instrumentHint?: OptionInstrumentInfo,
): OptionContractQuote | null {
  if (!raw || typeof raw !== 'object') return null;
  const outer = raw as Record<string, unknown>;
  const r =
    outer['quote'] && typeof outer['quote'] === 'object' && !Array.isArray(outer['quote'])
      ? (outer['quote'] as Record<string, unknown>)
      : outer;
  const closeObj =
    outer['close'] && typeof outer['close'] === 'object' && !Array.isArray(outer['close'])
      ? (outer['close'] as Record<string, unknown>)
      : null;
  const optionId = extractOptionId(r, extractOptionId(outer, instrumentHint?.optionId ?? ''));
  if (!optionId) return null;

  const symbol = String(
    r['symbol'] ?? r['chain_symbol'] ?? closeObj?.['symbol'] ?? instrumentHint?.symbol ?? 'UNKNOWN',
  )
    .trim()
    .toUpperCase();
  const chainId = String(r['chain_id'] ?? r['chainId'] ?? instrumentHint?.chainId ?? symbol);
  const expirationDate = String(
    r['expiration_date'] ?? r['expirationDate'] ?? instrumentHint?.expirationDate ?? '2099-01-01',
  );
  const strikeSubCents =
    typeof r['strikeSubCents'] === 'number'
      ? Math.round(r['strikeSubCents'])
      : r['strike_price'] !== undefined
        ? Math.abs(tryParseDecimalToSubCents(r['strike_price'] as string | number, 0))
        : (instrumentHint?.strikeSubCents ?? 10_000);
  const rawType = String(
    r['option_type'] ?? r['optionType'] ?? r['type'] ?? instrumentHint?.optionType ?? 'call',
  ).toLowerCase();
  const optionType: OptionType = rawType === 'put' ? 'put' : 'call';
  const multiplier = Math.max(1, toInt(r['trade_value_multiplier'] ?? r['multiplier'] ?? instrumentHint?.multiplier, 100));
  const minTicks =
    r['min_ticks'] || r['minTicks']
      ? parseMinTicks(r['min_ticks'] ?? r['minTicks'], symbol)
      : (instrumentHint?.minTicks ?? parseMinTicks(null, symbol));

  const bidSubCents =
    typeof r['bidSubCents'] === 'number'
      ? Math.max(0, Math.round(r['bidSubCents']))
      : Math.max(0, tryParseDecimalToSubCents((r['bid_price'] ?? r['bid'] ?? 0) as string | number, 0));
  const askSubCents =
    typeof r['askSubCents'] === 'number'
      ? Math.max(0, Math.round(r['askSubCents']))
      : Math.max(0, tryParseDecimalToSubCents((r['ask_price'] ?? r['ask'] ?? 0) as string | number, 0));
  const markRaw =
    typeof r['markSubCents'] === 'number'
      ? Math.max(0, Math.round(r['markSubCents']))
      : Math.max(
          0,
          tryParseDecimalToSubCents(
            (r['adjusted_mark_price'] ?? r['mark_price'] ?? r['mark'] ?? 0) as string | number,
            0,
          ),
        );
  const markSubCents =
    markRaw > 0 ? markRaw : bidSubCents > 0 && askSubCents > 0 ? Math.round((bidSubCents + askSubCents) / 2) : askSubCents || bidSubCents;
  const lastTradeSubCents =
    typeof r['lastTradeSubCents'] === 'number'
      ? Math.max(0, Math.round(r['lastTradeSubCents']))
      : Math.max(0, tryParseDecimalToSubCents((r['last_trade_price'] ?? r['last_trade'] ?? 0) as string | number, 0));
  const priorCloseSubCents =
    typeof r['priorCloseSubCents'] === 'number'
      ? Math.max(0, Math.round(r['priorCloseSubCents']))
      : Math.max(
          0,
          tryParseDecimalToSubCents(
            (r['previous_close_price'] ??
              r['prior_close_price'] ??
              closeObj?.['price'] ??
              0) as string | number,
            0,
          ),
        );

  const rawHighFillBuy =
    r['high_fill_rate_buy_price'] ?? r['highFillRateBuyPrice'] ?? r['highFillRateBuySubCents'];
  const highFillRateBuySubCents =
    typeof r['highFillRateBuySubCents'] === 'number'
      ? Math.max(0, Math.round(r['highFillRateBuySubCents'])) || null
      : rawHighFillBuy !== undefined && rawHighFillBuy !== null && rawHighFillBuy !== ''
        ? Math.max(0, tryParseDecimalToSubCents(rawHighFillBuy as string | number, 0)) || null
        : null;
  const rawHighFillSell =
    r['high_fill_rate_sell_price'] ?? r['highFillRateSellPrice'] ?? r['highFillRateSellSubCents'];
  const highFillRateSellSubCents =
    typeof r['highFillRateSellSubCents'] === 'number'
      ? Math.max(0, Math.round(r['highFillRateSellSubCents'])) || null
      : rawHighFillSell !== undefined && rawHighFillSell !== null && rawHighFillSell !== ''
        ? Math.max(0, tryParseDecimalToSubCents(rawHighFillSell as string | number, 0)) || null
        : null;

  const rawUpdatedAt = r['updated_at'] ?? r['updatedAt'] ?? r['quoteUpdatedAtMs'];
  const quoteUpdatedAtMs =
    typeof r['quoteUpdatedAtMs'] === 'number' && Number.isFinite(r['quoteUpdatedAtMs'])
      ? Math.round(r['quoteUpdatedAtMs'])
      : rawUpdatedAt !== undefined && rawUpdatedAt !== null && rawUpdatedAt !== ''
        ? toTimestampMs(rawUpdatedAt, 0) || null
        : null;

  return {
    optionId,
    chainId,
    symbol,
    expirationDate,
    strikeSubCents: Math.max(1, strikeSubCents),
    optionType,
    multiplier,
    minTicks,
    bidSubCents,
    askSubCents,
    markSubCents,
    lastTradeSubCents,
    priorCloseSubCents,
    bidSize: r['bid_size'] !== undefined || r['bidSize'] !== undefined ? Math.max(0, toInt(r['bid_size'] ?? r['bidSize'])) : null,
    askSize: r['ask_size'] !== undefined || r['askSize'] !== undefined ? Math.max(0, toInt(r['ask_size'] ?? r['askSize'])) : null,
    highFillRateBuySubCents,
    highFillRateSellSubCents,
    ...(typeof r['settle_on_open'] === 'boolean'
      ? { settleOnOpen: r['settle_on_open'] }
      : typeof r['settleOnOpen'] === 'boolean'
        ? { settleOnOpen: r['settleOnOpen'] }
        : instrumentHint?.settleOnOpen !== undefined
          ? { settleOnOpen: instrumentHint.settleOnOpen }
          : {}),
    delta: toOptionalNumber(r['delta']),
    gamma: toOptionalNumber(r['gamma']),
    theta: toOptionalNumber(r['theta']),
    vega: toOptionalNumber(r['vega']),
    impliedVolatility: toOptionalNumber(r['implied_volatility'] ?? r['impliedVolatility']),
    openInterest: r['open_interest'] !== undefined || r['openInterest'] !== undefined ? Math.max(0, toInt(r['open_interest'] ?? r['openInterest'])) : null,
    volume: r['volume'] !== undefined ? Math.max(0, toInt(r['volume'])) : null,
    quoteUpdatedAtMs,
    ...(r['overnightMarkOnly'] ? { overnightMarkOnly: true } : {}),
    ...(r['overnightStaleRth'] ? { overnightStaleRth: true } : {}),
    // Always stamp MCP poll completion time for decoupled quote freshness gating
    quoteAsOfMs: nowMs,
  };
}

function normalizeBrokerLeg(raw: unknown): BrokerOrderLeg | null {
  if (!raw || typeof raw !== 'object') return null;
  const l = raw as Record<string, unknown>;
  const optionId = extractOptionId(l);
  if (!optionId) return null;
  const sideRaw = String(l['side'] ?? 'buy').toLowerCase();
  const side: OptionSide = sideRaw === 'sell' ? 'sell' : 'buy';
  const effRaw = String(l['position_effect'] ?? l['positionEffect'] ?? 'open').toLowerCase();
  const positionEffect: PositionEffect = effRaw === 'close' ? 'close' : 'open';
  const strikeVal = l['strike_price'] ?? l['strikeSubCents'];
  const strikeSubCents =
    typeof l['strikeSubCents'] === 'number'
      ? Math.round(l['strikeSubCents'])
      : strikeVal !== undefined
        ? Math.abs(tryParseDecimalToSubCents(strikeVal as string | number, 0))
        : undefined;
  const optTypeRaw = l['option_type'] ?? l['optionType'];
  const optionType: OptionType | undefined =
    optTypeRaw !== undefined ? (String(optTypeRaw).toLowerCase() === 'put' ? 'put' : 'call') : undefined;

  return {
    optionId,
    symbol: l['symbol'] ? String(l['symbol']).toUpperCase() : undefined,
    strikeSubCents,
    expirationDate: l['expiration_date'] || l['expirationDate'] ? String(l['expiration_date'] ?? l['expirationDate']) : undefined,
    optionType,
    side,
    positionEffect,
    ratioQuantity: Math.max(1, toInt(l['ratio_quantity'] ?? l['ratioQuantity'], 1)),
  };
}

/**
 * Normalizes inbound Robinhood option orders, including multi-leg orders (`isMultiLeg: legs.length > 1`),
 * without crashing on multi-leg payloads.
 */
export function normalizeBrokerOrder(
  raw: unknown,
  fallbackAccountNumber: string,
  nowMs: number,
): BrokerOrder | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const brokerOrderId = String(r['id'] ?? r['order_id'] ?? r['brokerOrderId'] ?? '').trim();
  if (!brokerOrderId) return null;

  const rawLegs = Array.isArray(r['legs']) ? r['legs'] : [];
  let legs: BrokerOrderLeg[] = rawLegs
    .map(normalizeBrokerLeg)
    .filter((x): x is BrokerOrderLeg => x !== null);

  if (legs.length === 0) {
    // Some simplified responses flatten a single leg at top level
    const fallbackLeg = normalizeBrokerLeg(r);
    if (fallbackLeg) {
      legs = [fallbackLeg];
    } else {
      legs = [
        {
          optionId: String(r['option_id'] ?? r['optionId'] ?? `unknown:${brokerOrderId}`),
          side: String(r['side'] ?? 'buy').toLowerCase() === 'sell' ? 'sell' : 'buy',
          positionEffect:
            String(r['position_effect'] ?? r['positionEffect'] ?? 'open').toLowerCase() === 'close'
              ? 'close'
              : 'open',
          ratioQuantity: 1,
        },
      ];
    }
  }

  const quantity = Math.max(1, toInt(r['quantity'], 1));
  const processedQuantity = Math.max(0, Math.min(quantity, toInt(r['processed_quantity'] ?? r['processedQuantity'] ?? r['filled_quantity'], 0)));
  const explicitRemaining =
    toOptionalNumber(r['remaining_quantity']) ??
    toOptionalNumber(r['remainingQuantity']) ??
    toOptionalNumber(r['pending_quantity']);
  const remainingQuantity =
    explicitRemaining !== null
      ? Math.max(0, Math.round(explicitRemaining))
      : Math.max(0, quantity - processedQuantity);

  const limitPriceSubCents =
    typeof r['limitPriceSubCents'] === 'number'
      ? Math.max(0, Math.round(r['limitPriceSubCents']))
      : Math.max(0, tryParseDecimalToSubCents((r['price'] ?? r['limit_price'] ?? 0) as string | number, 0));

  let averageFillPriceSubCents: number | null = null;
  if (typeof r['averageFillPriceSubCents'] === 'number' && Number.isFinite(r['averageFillPriceSubCents'])) {
    const rounded = Math.max(0, Math.round(r['averageFillPriceSubCents']));
    averageFillPriceSubCents = rounded > 0 ? rounded : null;
  } else {
    const rawAvg =
      r['average_price'] ?? r['averagePrice'] ?? r['average_fill_price'] ?? r['avg_fill_price'];
    if (rawAvg !== undefined && rawAvg !== null && rawAvg !== '') {
      const parsedAvg = Math.abs(tryParseDecimalToSubCents(rawAvg as string | number, 0));
      if (parsedAvg > 0) {
        averageFillPriceSubCents = parsedAvg;
      }
    }
  }
  if (averageFillPriceSubCents === null) {
    const execCandidates: unknown[] = [];
    if (Array.isArray(r['executions']) && (r['executions'] as unknown[]).length > 0) {
      execCandidates.push(...(r['executions'] as unknown[]));
    } else if (rawLegs.length === 1 && rawLegs[0] && typeof rawLegs[0] === 'object') {
      const legExecs = (rawLegs[0] as Record<string, unknown>)['executions'];
      if (Array.isArray(legExecs)) {
        execCandidates.push(...legExecs);
      }
    }
    let weightedSum = 0;
    let totalExecQty = 0;
    for (const ex of execCandidates) {
      if (!ex || typeof ex !== 'object') continue;
      const er = ex as Record<string, unknown>;
      const px = Math.abs(
        tryParseDecimalToSubCents((er['price'] ?? er['execution_price'] ?? 0) as string | number, 0),
      );
      const qty = Math.abs(toNumber(er['quantity'] ?? er['filled_quantity'] ?? 0, 0));
      if (px > 0 && qty > 0) {
        weightedSum += px * qty;
        totalExecQty += qty;
      }
    }
    if (totalExecQty > 0) {
      averageFillPriceSubCents = Math.round(weightedSum / totalExecQty);
    }
  }

  const dirRaw = String(r['direction'] ?? '').toLowerCase();
  const direction: 'debit' | 'credit' | undefined =
    dirRaw === 'debit' || dirRaw === 'credit' ? dirRaw : undefined;

  const state = String(r['state'] ?? 'queued').toLowerCase();
  const createdAtMs = toTimestampMs(r['created_at'] ?? r['createdAtMs'], nowMs);
  const updatedAtMs = toTimestampMs(r['updated_at'] ?? r['updatedAtMs'], createdAtMs);

  const accountNumber = String(r['account_number'] ?? r['accountNumber'] ?? fallbackAccountNumber);
  const chainSymbol = String(
    r['chain_symbol'] ?? r['chainSymbol'] ?? r['symbol'] ?? legs[0]?.symbol ?? 'UNKNOWN',
  ).toUpperCase();

  return {
    brokerOrderId,
    refId: r['ref_id'] !== undefined ? (r['ref_id'] ? String(r['ref_id']) : null) : r['refId'] !== undefined ? (r['refId'] ? String(r['refId']) : null) : null,
    accountNumber,
    chainSymbol,
    legs,
    isMultiLeg: legs.length > 1,
    quantity,
    processedQuantity,
    remainingQuantity,
    limitPriceSubCents,
    averageFillPriceSubCents,
    direction,
    orderType: String(r['type'] ?? r['order_type'] ?? r['orderType'] ?? 'limit'),
    timeInForce: String(r['time_in_force'] ?? r['timeInForce'] ?? 'gfd'),
    state,
    isReplaceable: Boolean(r['is_replaceable'] ?? r['isReplaceable'] ?? r['replaceable'] ?? false),
    rejectReason: r['reject_reason'] ? String(r['reject_reason']) : r['rejectReason'] ? String(r['rejectReason']) : null,
    placedAgent: r['placed_agent'] ? String(r['placed_agent']) : r['placedAgent'] ? String(r['placedAgent']) : null,
    agentInitiated: r['agent_initiated'] !== undefined ? Boolean(r['agent_initiated']) : r['agentInitiated'] !== undefined ? Boolean(r['agentInitiated']) : undefined,
    createdAtMs,
    updatedAtMs,
  };
}

export function normalizeOptionInstrument(
  raw: unknown,
  opts?: {
    fallbackSymbol?: string;
    fallbackChainId?: string;
    fallbackExpiration?: string;
    chainSettleOnOpenById?: ReadonlyMap<string, boolean>;
  },
): OptionInstrumentInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const fallbackSymbol = opts?.fallbackSymbol ?? 'UNKNOWN';
  const fallbackExpiration = opts?.fallbackExpiration ?? '2099-01-01';
  const r = raw as Record<string, unknown>;
  const optionId = String(r['id'] ?? r['option_id'] ?? r['optionId'] ?? '').trim();
  if (!optionId) return null;
  const strikeSubCents =
    typeof r['strikeSubCents'] === 'number'
      ? Math.round(r['strikeSubCents'])
      : Math.abs(tryParseDecimalToSubCents((r['strike_price'] ?? 0) as string | number, 0));
  if (strikeSubCents <= 0) return null;
  const optTypeRaw = String(r['type'] ?? r['option_type'] ?? r['optionType'] ?? 'call').toLowerCase();
  const sym = String(r['chain_symbol'] ?? r['symbol'] ?? fallbackSymbol).trim().toUpperCase() || fallbackSymbol;
  const resolvedChainId = String(r['chain_id'] ?? r['chainId'] ?? opts?.fallbackChainId ?? sym);
  const rawSettleOnOpen =
    typeof r['settle_on_open'] === 'boolean'
      ? r['settle_on_open']
      : typeof r['settleOnOpen'] === 'boolean'
        ? r['settleOnOpen']
        : opts?.chainSettleOnOpenById?.get(resolvedChainId);
  return {
    optionId,
    chainId: resolvedChainId,
    symbol: sym,
    expirationDate: String(r['expiration_date'] ?? r['expirationDate'] ?? fallbackExpiration),
    strikeSubCents,
    optionType: optTypeRaw === 'put' ? 'put' : 'call',
    multiplier: Math.max(1, toInt(r['trade_value_multiplier'] ?? r['multiplier'], 100)),
    minTicks: parseMinTicks(r['min_ticks'] ?? r['minTicks'], sym),
    tradable: String(r['tradability'] ?? 'tradable').toLowerCase() !== 'untradable',
    state: String(r['state'] ?? 'active'),
    ...(rawSettleOnOpen !== undefined ? { settleOnOpen: rawSettleOnOpen } : {}),
  };
}

export function normalizeOptionChain(
  chainRecs: Record<string, unknown>[],
  symbol: string,
  opts?: { isKnownIndex?: boolean },
): OptionChainMetadata | null {
  if (chainRecs.length === 0) return null;
  const upper = symbol.trim().toUpperCase();

  // Detect index option chains (Robinhood sets underlying_instruments: [] on index chains like SPX/SPXW/NDX/VIX)
  const isIndex =
    Boolean(opts?.isKnownIndex) ||
    chainRecs.some((r) => {
      const ui = r['underlying_instruments'];
      const ut = String(r['underlying_type'] ?? '').toLowerCase();
      return (Array.isArray(ui) && ui.length === 0) || ut === 'index';
    });

  // Prefer PM-settled chains (settle_on_open !== true, e.g. SPXW 0DTE/daily/weekly) before AM-settled (SPX)
  const orderedChains = [...chainRecs].sort((a, b) => {
    const aAm = a['settle_on_open'] === true ? 1 : 0;
    const bAm = b['settle_on_open'] === true ? 1 : 0;
    if (aAm !== bAm) return aAm - bAm;
    const aExps = a['expiration_dates'] ?? a['expirations'];
    const bExps = b['expiration_dates'] ?? b['expirations'];
    const aExpLen = Array.isArray(aExps) ? aExps.length : 0;
    const bExpLen = Array.isArray(bExps) ? bExps.length : 0;
    return bExpLen - aExpLen;
  });

  const primary = orderedChains[0]!;
  const primaryChainId = String(primary['id'] ?? primary['chain_id'] ?? primary['chainId'] ?? upper);

  // Merge all expirations across sibling chains (e.g. SPXW dailies + SPX monthly LEAPS),
  // mapping each expiration to its highest-priority chainId (PM-settled first) while also
  // preserving every available settlement chain so AM-settled monthly contracts stay reachable.
  const chainIdByExpiration: Record<string, string> = {};
  const chainIdsByExpiration: Record<string, ExpirationChainOption[]> = {};
  const expSet = new Set<string>();
  for (const r of orderedChains) {
    const cid = String(r['id'] ?? r['chain_id'] ?? r['chainId'] ?? primaryChainId);
    const csym = String(r['symbol'] ?? upper).trim().toUpperCase() || upper;
    const settleOnOpen = r['settle_on_open'] === true;
    const exps = r['expiration_dates'] ?? r['expirations'] ?? [];
    if (Array.isArray(exps)) {
      for (const e of exps) {
        const expStr = String(e).trim();
        if (!expStr) continue;
        expSet.add(expStr);
        if (!(expStr in chainIdByExpiration)) {
          chainIdByExpiration[expStr] = cid;
        }
        const list = chainIdsByExpiration[expStr] ?? [];
        if (!list.some((item) => item.chainId === cid)) {
          list.push({ chainId: cid, chainSymbol: csym, settleOnOpen });
          chainIdsByExpiration[expStr] = list;
        }
      }
    }
  }
  const expirations = [...expSet].sort();
  const multiplier = Math.max(1, toInt(primary['trade_value_multiplier'] ?? primary['multiplier'], 100));
  const minTicks = parseMinTicks(primary['min_ticks'] ?? primary['minTicks'], upper);

  return {
    chainId: primaryChainId,
    // Always preserve requested underlying symbol (e.g. "SPX" even when primary sub-chain is "SPXW")
    symbol: upper,
    expirations,
    multiplier,
    minTicks,
    isIndex,
    chainIdByExpiration,
    chainIdsByExpiration,
  };
}

export function normalizeEquityBrokerOrder(
  raw: unknown,
  fallbackAccountNumber: string,
  nowMs: number,
): EquityBrokerOrder | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const brokerOrderId = String(r['id'] ?? r['order_id'] ?? r['brokerOrderId'] ?? '').trim();
  if (!brokerOrderId) return null;

  const symbol = String(r['symbol'] ?? r['ticker'] ?? '').trim().toUpperCase();
  if (!symbol) return null;

  const sideRaw = String(r['side'] ?? 'buy').toLowerCase();
  const side: OptionSide = sideRaw === 'sell' ? 'sell' : 'buy';

  const quantity = Math.max(0, toNumber(r['quantity'] ?? r['shares'] ?? 0, 0));
  const processedQuantity = Math.max(
    0,
    toNumber(r['cumulative_quantity'] ?? r['processed_quantity'] ?? r['processedQuantity'] ?? r['filled_quantity'] ?? 0, 0),
  );
  const explicitRemaining =
    toOptionalNumber(r['remaining_quantity']) ??
    toOptionalNumber(r['remainingQuantity']) ??
    toOptionalNumber(r['pending_quantity']);
  const remainingQuantity =
    explicitRemaining !== null
      ? Math.max(0, explicitRemaining)
      : Math.max(0, Number((quantity - processedQuantity).toFixed(6)));

  const rawLimit = r['price'] ?? r['limit_price'] ?? r['limitPriceSubCents'];
  const limitPriceSubCents =
    typeof r['limitPriceSubCents'] === 'number'
      ? Math.max(0, Math.round(r['limitPriceSubCents']))
      : rawLimit !== undefined && rawLimit !== null && String(rawLimit).trim() !== ''
        ? Math.abs(tryParseDecimalToSubCents(rawLimit as string | number, 0))
        : null;

  const rawStop = r['stop_price'] ?? r['stopPriceSubCents'];
  const stopPriceSubCents =
    typeof r['stopPriceSubCents'] === 'number'
      ? Math.max(0, Math.round(r['stopPriceSubCents']))
      : rawStop !== undefined && rawStop !== null && String(rawStop).trim() !== ''
        ? Math.abs(tryParseDecimalToSubCents(rawStop as string | number, 0))
        : null;

  const rawAvgFill = r['average_price'] ?? r['average_fill_price'] ?? r['averageFillPriceSubCents'];
  let averageFillPriceSubCents: number | null =
    typeof r['averageFillPriceSubCents'] === 'number'
      ? Math.max(0, Math.round(r['averageFillPriceSubCents']))
      : rawAvgFill !== undefined && rawAvgFill !== null && String(rawAvgFill).trim() !== ''
        ? Math.abs(tryParseDecimalToSubCents(rawAvgFill as string | number, 0))
        : null;
  if (averageFillPriceSubCents === 0) averageFillPriceSubCents = null;

  const rawDollar = r['dollar_amount'] ?? r['notional_amount'] ?? r['notionalCents'];
  const notionalCents =
    typeof r['notionalCents'] === 'number'
      ? Math.max(0, Math.round(r['notionalCents']))
      : rawDollar !== undefined && rawDollar !== null && String(rawDollar).trim() !== ''
        ? Math.abs(tryParseDecimalToCents(rawDollar as string | number, 0))
        : null;

  const state = String(r['state'] ?? 'queued').toLowerCase();
  const createdAtMs = toTimestampMs(r['created_at'] ?? r['createdAtMs'], nowMs);
  const updatedAtMs = toTimestampMs(r['updated_at'] ?? r['updatedAtMs'], createdAtMs);
  const accountNumber = String(r['account_number'] ?? r['accountNumber'] ?? fallbackAccountNumber);
  const instrumentId = r['instrument_id']
    ? String(r['instrument_id'])
    : r['instrumentId']
      ? String(r['instrumentId'])
      : null;

  return {
    brokerOrderId,
    refId:
      r['ref_id'] !== undefined
        ? r['ref_id']
          ? String(r['ref_id'])
          : null
        : r['refId'] !== undefined
          ? r['refId']
            ? String(r['refId'])
            : null
          : null,
    accountNumber,
    symbol,
    instrumentId,
    side,
    orderType: String(r['order_type'] ?? r['type'] ?? r['orderType'] ?? 'limit').toLowerCase(),
    quantity,
    processedQuantity,
    remainingQuantity,
    notionalCents,
    limitPriceSubCents,
    stopPriceSubCents,
    averageFillPriceSubCents,
    timeInForce: String(r['time_in_force'] ?? r['timeInForce'] ?? 'gfd').toLowerCase(),
    marketHours: String(r['market_hours'] ?? r['marketHours'] ?? 'regular_hours').toLowerCase(),
    state,
    isReplaceable: Boolean(r['is_replaceable'] ?? r['isReplaceable'] ?? r['replaceable'] ?? false),
    rejectReason: r['reject_reason']
      ? String(r['reject_reason'])
      : r['rejectReason']
        ? String(r['rejectReason'])
        : null,
    placedAgent: r['placed_agent']
      ? String(r['placed_agent'])
      : r['placedAgent']
        ? String(r['placedAgent'])
        : null,
    agentInitiated:
      r['agent_initiated'] !== undefined
        ? Boolean(r['agent_initiated'])
        : r['agentInitiated'] !== undefined
          ? Boolean(r['agentInitiated'])
          : undefined,
    createdAtMs,
    updatedAtMs,
  };
}
