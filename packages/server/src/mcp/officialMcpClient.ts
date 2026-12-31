import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
  type StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  getEasternParts,
  getEquityMarketSessionStatus,
  getInterdayBarDateStr,
  getMarketSessionStatus,
  getMostRecentRegularSessionCloseMs,
  is24HourMarketOpen,
  isGthCurbEligibleSymbol,
  resolveIndexQuoteSymbol,
  tryParseDecimalToSubCents,
  type Account,
  type BrokerOrder,
  type CandleBar,
  type ChartBounds,
  type ChartInterval,
  type EarningsAlertInfo,
  type EquityBrokerOrder,
  type EquityMarketHours,
  type EquityOrderType,
  type EquityPosition,
  type EquityPriceBookLevel,
  type EquityPriceBookSnapshot,
  type EquityTimeInForce,
  type IndexQuotePulse,
  type OptionContractQuote,
  type OptionPosition,
  type OptionSide,
  type OptionType,
  type PortfolioSummary,
  type PositionEffect,
  type SymbolCandles,
  type TransportState,
} from '@better-robinhood/shared';
import { z } from 'zod';
import { AuthRequiredError, type OAuthManager } from '../auth/oauthManager.js';
import { AbortError, defaultClock, type Clock } from '../clock.js';
import {
  DecimalLike,
  extractArray,
  extractMoneyLike,
  extractNextCursor,
  extractOptionId,
  normalizeAccount,
  normalizeBrokerOrder,
  normalizeEquityBrokerOrder,
  normalizeEquityPosition,
  normalizeOptionChain,
  normalizeOptionInstrument,
  normalizeOptionPosition,
  normalizeOptionQuote,
  normalizePortfolio,
  toInt,
  toNumber,
  toOptionalNumber,
  toTimestampMs,
  tryParseMoneyToCentsNullable,
  unwrapMcpData,
  type ExpirationChainOption,
  type OptionChainMetadata,
  type OptionInstrumentInfo,
} from './mcpNormalizers.js';
import {
  RateLimitError,
  RequestLane,
  isRateLimitText,
  type RateGovernor,
} from './rateGovernor.js';

export {
  DecimalLike,
  normalizeAccount,
  normalizeBrokerOrder,
  normalizeEquityBrokerOrder,
  normalizeEquityPosition,
  normalizeOptionChain,
  normalizeOptionInstrument,
  normalizeOptionPosition,
  normalizeOptionQuote,
  normalizePortfolio,
  type ExpirationChainOption,
  type OptionChainMetadata,
  type OptionInstrumentInfo,
};

export const REQUIRED_MCP_TOOLS = [
  'get_accounts',
  'get_portfolio',
  'get_equity_positions',
  'get_option_positions',
  'get_option_orders',
  'get_option_chains',
  'get_option_instruments',
  'get_option_quotes',
  'get_equity_quotes',
  'place_option_order',
  'cancel_option_order',
] as const;

export type RequiredMcpToolName = (typeof REQUIRED_MCP_TOOLS)[number];

export interface McpCapabilities {
  hasReplaceOptionOrder: boolean;
  hasReviewOptionOrder: boolean;
  hasPlaceMultiLegOptionOrder: boolean;
  hasMarketOptionOrders: boolean;
  hasMarketHours: boolean;
  hasEquityHistoricals: boolean;
  hasPlaceEquityOrder: boolean;
  hasCancelEquityOrder: boolean;
  hasGetEquityOrders: boolean;
  hasReplaceEquityOrder: boolean;
  hasReviewEquityOrder: boolean;
  placeEquityOrderToolName: string | null;
  getEquityOrdersToolName: string | null;
  cancelEquityOrderToolName: string | null;
  replaceEquityOrderToolName: string | null;
  reviewEquityOrderToolName: string | null;
  marketHoursToolName: string | null;
  schemaFingerprint: string;
  toolNames: string[];
  schemaVerifiedAtMs: number;
}

export interface SchemaValidationResult {
  valid: boolean;
  reason: string | null;
  missingTools: string[];
  invalidToolSchemas: string[];
  capabilities: McpCapabilities;
  tools: Tool[];
}

export class McpSessionExpiredError extends Error {
  override readonly name = 'McpSessionExpiredError';
  constructor(message = 'MCP session expired (HTTP 404)') {
    super(message);
  }
}

export class McpSchemaMismatchError extends Error {
  override readonly name = 'McpSchemaMismatchError';
  readonly reason: string;
  constructor(reason: string) {
    super(`MCP schema mismatch: ${reason}`);
    this.reason = reason;
  }
}

export class McpToolError extends Error {
  override readonly name = 'McpToolError';
  readonly toolName: string;
  readonly isDeterministicReject: boolean;
  readonly statusCode: number | null;
  readonly rawPayload: unknown;

  constructor(
    toolName: string,
    message: string,
    opts?: { isDeterministicReject?: boolean; statusCode?: number | null; rawPayload?: unknown },
  ) {
    super(message);
    this.toolName = toolName;
    this.isDeterministicReject = opts?.isDeterministicReject ?? false;
    this.statusCode = opts?.statusCode ?? null;
    this.rawPayload = opts?.rawPayload;
  }
}

export const DEFAULT_INDEX_OPTION_SYMBOLS: ReadonlySet<string> = new Set([
  'SPX',
  'SPXW',
  'XSP',
  'NDX',
  'NDXP',
  'RUT',
  'RUTW',
  'VIX',
  'VIXW',
  'DJX',
  'OEX',
  'XEO',
  'MRUT',
  'MXEF',
  'MXEA',
]);

export { resolveIndexQuoteSymbol };

export interface EquityQuoteInfo {
  symbol: string;
  lastPriceSubCents: number;
  regPriceSubCents?: number;
  bidSubCents: number;
  askSubCents: number;
  priorCloseSubCents: number;
  changePct: number;
  regChangePct?: number;
  extPriceSubCents?: number;
  extChangePct?: number;
  sessionLabel?: 'RTH' | 'PM' | 'AH' | '24H';
  sparkline: number[];
  quoteAsOfMs: number;
  lastTradeAtMs?: number;
}

export interface PortfolioResult {
  portfolio: PortfolioSummary;
  sparkline: number[];
}

export interface PlaceOptionOrderParams {
  accountNumber: string;
  refId: string;
  optionId: string;
  symbol: string;
  side: OptionSide;
  positionEffect: PositionEffect;
  orderType?: 'limit' | 'market';
  quantity: number;
  limitPriceDecimal?: string;
  direction: 'debit' | 'credit';
  timeInForce: 'gfd' | 'gtc';
  marketHours?: 'regular_hours' | 'regular_curb_hours';
  skipBrokerReview?: boolean;
}

export interface PlaceMultiLegOptionOrderLegParam {
  optionId: string;
  side: OptionSide;
  positionEffect: PositionEffect;
  ratioQuantity: number;
}

export interface PlaceMultiLegOptionOrderParams {
  accountNumber: string;
  refId: string;
  symbol: string;
  direction: 'debit' | 'credit';
  quantity: number;
  limitPriceDecimal: string;
  timeInForce: 'gfd' | 'gtc';
  marketHours?: 'regular_hours' | 'regular_curb_hours';
  openingStrategy?: string;
  legs: PlaceMultiLegOptionOrderLegParam[];
}

export interface ReplaceOptionOrderParams {
  brokerOrderId: string;
  accountNumber: string;
  limitPriceDecimal: string;
  quantity?: number;
  timeInForce?: 'gfd' | 'gtc';
}

export interface PlaceEquityOrderParams {
  accountNumber: string;
  refId: string;
  symbol: string;
  side: OptionSide;
  orderType: EquityOrderType;
  quantity?: number;
  dollarAmountDecimal?: string;
  limitPriceDecimal?: string;
  stopPriceDecimal?: string;
  timeInForce: EquityTimeInForce;
  marketHours: EquityMarketHours;
  skipBrokerReview?: boolean;
}

export interface ReplaceEquityOrderParams {
  brokerOrderId: string;
  accountNumber: string;
  limitPriceDecimal: string;
  stopPriceDecimal?: string;
  quantity?: number;
  timeInForce?: EquityTimeInForce;
}

export interface OfficialMcpClientOptions {
  mcpUrl: string;
  oauthManager: OAuthManager;
  rateGovernor: RateGovernor;
  clock?: Clock;
  fetchFn?: typeof fetch;
  clientName?: string;
  clientVersion?: string;
  onTransportStateChange?: (state: TransportState, message: string | null) => void;
  onSchemaDrift?: (details: { reason: string; fingerprint: string; previousFingerprint: string | null }) => void;
}

// ---------------------------------------------------------------------------
// Canonical JSON & SchemaGuard helpers
// ---------------------------------------------------------------------------

function canonicalize(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalize);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      out[key] = canonicalize((val as Record<string, unknown>)[key]);
    }
    return out;
  }
  return val;
}

export function computeSchemaFingerprint(tools: Tool[]): string {
  const normalized = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({
      name: t.name,
      inputSchema: canonicalize(t.inputSchema ?? {}),
    }));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function getSchemaProperties(tool: Tool): Record<string, unknown> | null {
  const schema = tool.inputSchema as Record<string, unknown> | undefined;
  if (!schema || typeof schema !== 'object') return null;
  const props = schema['properties'];
  if (!props || typeof props !== 'object' || Array.isArray(props)) return null;
  return props as Record<string, unknown>;
}

function schemaAcceptsArray(prop: unknown): boolean {
  if (!prop || typeof prop !== 'object') return false;
  const t = (prop as { type?: unknown }).type;
  if (t === 'array') return true;
  if (Array.isArray(t)) return t.includes('array');
  return false;
}

function hasAnyKey(obj: Record<string, unknown>, candidates: string[]): boolean {
  return candidates.some((k) => k in obj);
}

/**
 * Fail-closed SchemaGuard validator:
 * Verifies every required trading/read tool exists and carries valid inputSchema properties.
 */
export function validateMcpToolsSchema(tools: Tool[], nowMs: number): SchemaValidationResult {
  const byName = new Map<string, Tool>();
  for (const t of tools) {
    byName.set(t.name, t);
  }

  const missingTools: string[] = [];
  const invalidToolSchemas: string[] = [];

  for (const name of REQUIRED_MCP_TOOLS) {
    const tool = byName.get(name);
    if (!tool) {
      missingTools.push(name);
      continue;
    }
    const schema = tool.inputSchema as Record<string, unknown> | undefined;
    if (!schema || typeof schema !== 'object' || schema['type'] !== 'object') {
      invalidToolSchemas.push(`${name}: inputSchema.type must be 'object'`);
      continue;
    }
    const props = getSchemaProperties(tool);
    if (name === 'place_option_order') {
      if (!props) {
        invalidToolSchemas.push(`${name}: missing properties`);
      } else {
        const hasPrice = hasAnyKey(props, ['price', 'limit_price', 'limitPrice']);
        const hasQty = hasAnyKey(props, ['quantity', 'qty']);
        const hasLegOrOption = hasAnyKey(props, ['legs', 'option_id', 'optionId', 'option_instrument_id']);
        if (!hasPrice || !hasQty || !hasLegOrOption) {
          invalidToolSchemas.push(
            `${name}: missing required schema properties (price/quantity/legs|option_id)`,
          );
        }
      }
    } else if (name === 'cancel_option_order') {
      if (!props || !hasAnyKey(props, ['order_id', 'orderId', 'id'])) {
        invalidToolSchemas.push(`${name}: missing order_id/orderId/id property`);
      }
    } else if (name === 'get_option_quotes') {
      if (
        !props ||
        !hasAnyKey(props, ['instrument_ids', 'option_ids', 'optionIds', 'instruments', 'ids', 'option_id'])
      ) {
        invalidToolSchemas.push(`${name}: missing instrument_ids/option_ids property`);
      }
    } else if (name === 'get_option_chains') {
      if (
        !props ||
        !hasAnyKey(props, [
          'underlying_symbol',
          'underlyingSymbol',
          'symbol',
          'symbols',
          'chain_symbol',
          'chainSymbol',
          'ids',
        ])
      ) {
        invalidToolSchemas.push(`${name}: missing symbol/underlying_symbol property`);
      }
    } else if (name === 'get_option_instruments') {
      if (
        !props ||
        !hasAnyKey(props, [
          'chain_id',
          'chainId',
          'symbol',
          'chain_symbol',
          'expiration_dates',
          'expiration_date',
          'expirationDate',
        ])
      ) {
        invalidToolSchemas.push(`${name}: missing chain/symbol/expiration property`);
      }
    } else if (name === 'get_equity_quotes') {
      if (!props || !hasAnyKey(props, ['symbols', 'symbol'])) {
        invalidToolSchemas.push(`${name}: missing symbols/symbol property`);
      }
    }
  }

  const marketHoursTool =
    tools.find((t) => t.name === 'get_market_hours') ??
    tools.find((t) => /market.*hour/i.test(t.name)) ??
    null;

  const placeTool = byName.get('place_option_order');
  const placeProps = placeTool ? getSchemaProperties(placeTool) : null;
  let hasMarketOptionOrders = false;
  if (placeProps) {
    const typeProp = (placeProps['order_type'] ?? placeProps['type']) as Record<string, unknown> | undefined;
    if (typeProp && typeof typeProp === 'object') {
      const enumVals = typeProp['enum'];
      if (Array.isArray(enumVals)) {
        hasMarketOptionOrders = enumVals.some((v) => String(v).toLowerCase() === 'market');
      } else if (typeProp['type'] === 'string' || typeProp['type'] === undefined) {
        hasMarketOptionOrders = true;
      }
    }
  }

  const placeEquityToolName = byName.has('place_equity_order')
    ? 'place_equity_order'
    : byName.has('place_stock_order')
      ? 'place_stock_order'
      : null;
  const getEquityOrdersToolName = byName.has('get_equity_orders')
    ? 'get_equity_orders'
    : byName.has('get_stock_orders')
      ? 'get_stock_orders'
      : null;
  const cancelEquityToolName = byName.has('cancel_equity_order')
    ? 'cancel_equity_order'
    : byName.has('cancel_stock_order')
      ? 'cancel_stock_order'
      : null;
  const replaceEquityToolName = byName.has('replace_equity_order')
    ? 'replace_equity_order'
    : byName.has('replace_stock_order')
      ? 'replace_stock_order'
      : null;
  const reviewEquityToolName = byName.has('review_equity_order')
    ? 'review_equity_order'
    : byName.has('review_stock_order')
      ? 'review_stock_order'
      : null;

  const capabilities: McpCapabilities = {
    hasReplaceOptionOrder: byName.has('replace_option_order'),
    hasReviewOptionOrder: byName.has('review_option_order'),
    hasPlaceMultiLegOptionOrder: byName.has('place_multi_leg_option_order'),
    hasMarketOptionOrders,
    hasMarketHours: marketHoursTool !== null,
    hasEquityHistoricals: byName.has('get_equity_historicals'),
    hasPlaceEquityOrder: placeEquityToolName !== null,
    hasCancelEquityOrder: cancelEquityToolName !== null,
    hasGetEquityOrders: getEquityOrdersToolName !== null,
    hasReplaceEquityOrder: replaceEquityToolName !== null,
    hasReviewEquityOrder: reviewEquityToolName !== null,
    placeEquityOrderToolName: placeEquityToolName,
    getEquityOrdersToolName,
    cancelEquityOrderToolName: cancelEquityToolName,
    replaceEquityOrderToolName: replaceEquityToolName,
    reviewEquityOrderToolName: reviewEquityToolName,
    marketHoursToolName: marketHoursTool?.name ?? null,
    schemaFingerprint: computeSchemaFingerprint(tools),
    toolNames: [...byName.keys()].sort(),
    schemaVerifiedAtMs: nowMs,
  };

  const reasons: string[] = [];
  if (missingTools.length > 0) {
    reasons.push(`Missing required tools: ${missingTools.join(', ')}`);
  }
  if (invalidToolSchemas.length > 0) {
    reasons.push(`Invalid tool schemas: ${invalidToolSchemas.join('; ')}`);
  }

  return {
    valid: reasons.length === 0,
    reason: reasons.length > 0 ? reasons.join(' | ') : null,
    missingTools,
    invalidToolSchemas,
    capabilities,
    tools,
  };
}

// ---------------------------------------------------------------------------
// Historical window & date helpers
// ---------------------------------------------------------------------------

export function floorIsoToMinute(isoOrMs: string | number): string {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return typeof isoOrMs === 'string' ? isoOrMs : new Date().toISOString();
  return new Date(Math.floor(ms / 60_000) * 60_000).toISOString();
}

export function floorIsoTo15Minute(isoOrMs: string | number): string {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return typeof isoOrMs === 'string' ? isoOrMs : new Date().toISOString();
  return new Date(Math.floor(ms / 900_000) * 900_000).toISOString();
}

export function ceilIsoTo15Minute(isoOrMs: string | number, maxMs?: number): string {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return typeof isoOrMs === 'string' ? isoOrMs : new Date().toISOString();
  let ceiledMs = Math.ceil(ms / 900_000) * 900_000;
  if (maxMs !== undefined && Number.isFinite(maxMs) && ceiledMs > maxMs) {
    ceiledMs = Math.floor(maxMs / 60_000) * 60_000;
  }
  return new Date(ceiledMs).toISOString();
}

/**
 * Aggregates 5-minute bars (sorted or unsorted) into 15-minute (900s) OHLCV buckets.
 * Robinhood MCP historical endpoints expose '5minute' rather than native '15minute' bars.
 */
export function aggregateFiveMinuteBarsTo15Minute(bars: readonly CandleBar[]): CandleBar[] {
  if (bars.length === 0) return [];
  const buckets = new Map<
    number,
    { bar: CandleBar; firstTimeSec: number; lastTimeSec: number }
  >();
  for (const bar of bars) {
    const bucketSec = Math.floor(bar.timeSec / 900) * 900;
    const existing = buckets.get(bucketSec);
    if (!existing) {
      buckets.set(bucketSec, {
        bar: {
          timeSec: bucketSec,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
        },
        firstTimeSec: bar.timeSec,
        lastTimeSec: bar.timeSec,
      });
    } else {
      if (bar.timeSec < existing.firstTimeSec) {
        existing.firstTimeSec = bar.timeSec;
        existing.bar.open = bar.open;
      }
      if (bar.timeSec > existing.lastTimeSec) {
        existing.lastTimeSec = bar.timeSec;
        existing.bar.close = bar.close;
      }
      existing.bar.high = Math.max(existing.bar.high, bar.high);
      existing.bar.low = Math.min(existing.bar.low, bar.low);
      existing.bar.volume += bar.volume;
    }
  }
  return [...buckets.values()]
    .map((entry) => entry.bar)
    .sort((a, b) => a.timeSec - b.timeSec);
}

/**
 * Returns the maximum wall-clock lookback span (in ms) for an equity/option historicals
 * request that stays strictly below Robinhood MCP's 5,000-bar hard cap on every day of the
 * week (including Mondays and holiday weekends).
 *
 * Robinhood MCP estimates bar counts from the wall-clock calendar span `(end - start)`
 * rather than trading weekdays, so stepping back by weekdays inflates the span by +48h/+72h
 * across weekends and trips the 5,000-bar cap on short intraday intervals.
 */
export function getMaxSafeEquityLookbackMs(
  interval: ChartInterval,
  bounds: ChartBounds | '24_5' = 'regular',
): number {
  const HOUR_MS = 3_600_000;
  const DAY_MS = 86_400_000;
  const is24x5 = bounds === '24_5';
  const isExtended = bounds === 'extended';

  switch (interval) {
    case '15second':
      // 24_5: 5,760/day -> 18h = 4,320; extended: 3,840/day -> 24h = 3,840; regular: 1,560/day -> 72h = 4,680 (reaches Fri RTH on Mon pre-market)
      return is24x5 ? 18 * HOUR_MS : isExtended ? 24 * HOUR_MS : 72 * HOUR_MS;
    case '30second':
      // 24_5: 2,880/day -> 36h = 4,320; extended: 1,920/day -> 48h = 3,840; regular: 780/day -> 5d = 3,900
      return is24x5 ? 36 * HOUR_MS : isExtended ? 48 * HOUR_MS : 5 * DAY_MS;
    case 'minute':
      // 24_5: 1,440/day -> 3d = 4,320; extended: 960/day -> 4d = 3,840; regular: 390/day -> 10d = 3,900
      return is24x5 ? 3 * DAY_MS : isExtended ? 4 * DAY_MS : 10 * DAY_MS;
    case '5minute':
    case '15minute':
      // 15minute is fetched upstream as 5minute and aggregated 3:1
      // 24_5: 288/day -> 15d = 4,320; extended: 192/day -> 22d = 4,224; regular: 78/day -> 35d = 2,730
      return is24x5 ? 15 * DAY_MS : isExtended ? 22 * DAY_MS : 35 * DAY_MS;
    case '10minute':
      // 24_5: 144/day -> 30d = 4,320; extended: 96/day -> 35d = 3,360; regular: 39/day -> 35d = 1,365
      return is24x5 ? 30 * DAY_MS : 35 * DAY_MS;
    case '30minute':
    case 'hour':
      return 35 * DAY_MS;
    case '4hour':
      return 120 * DAY_MS;
    case 'day':
      return 220 * DAY_MS;
    case 'week':
      return 1095 * DAY_MS;
    case 'month':
      return 3650 * DAY_MS;
  }
}

function getMostRecentExtendedSessionCloseMs(nowMs: number): number {
  const todayEt = getEasternParts(nowMs).dateStr;
  const [y0, m0, d0] = todayEt.split('-').map(Number);
  if (!y0 || !m0 || !d0) return nowMs;

  for (let daysBack = 0; daysBack <= 10; daysBack++) {
    // 16:00 UTC is 11:00 EST / 12:00 EDT — strictly inside RTH even on 13:00 ET early-close days.
    const probeMiddayUtc = Date.UTC(y0, m0 - 1, d0 - daysBack, 16, 0, 0);
    if (!getEquityMarketSessionStatus(probeMiddayUtc).isRegularHours) continue;

    const et = getEasternParts(probeMiddayUtc);
    const closeMin = 20 * 60; // 20:00 ET
    let candidateMs = probeMiddayUtc + (closeMin - et.minutesFromMidnight) * 60_000;
    const verify = getEasternParts(candidateMs);
    if (verify.dateStr === et.dateStr && verify.minutesFromMidnight !== closeMin) {
      candidateMs += (closeMin - verify.minutesFromMidnight) * 60_000;
    }
    if (candidateMs <= nowMs) {
      return candidateMs;
    }
  }
  return nowMs;
}

/**
 * Anchors intraday equity historical queries to the most recent completed session close for
 * `bounds` when that session is currently closed (weekends, US holidays, or off-hours for
 * `regular`/`extended`), so short intraday lookbacks (`15second`, `30second`, `minute`) never
 * fall wholly inside empty closed hours.
 * Interday intervals (`day`/`week`/`month`) always stay at `nowMs`.
 */
export function getEquityHistoryAnchorEndMs(
  nowMs: number,
  interval: ChartInterval,
  bounds: ChartBounds | '24_5' = 'regular',
): number {
  const isInterday = interval === 'day' || interval === 'week' || interval === 'month';
  if (isInterday) return nowMs;

  if (bounds === '24_5') {
    return is24HourMarketOpen(nowMs) ? nowMs : getMostRecentExtendedSessionCloseMs(nowMs);
  }
  const eqStatus = getEquityMarketSessionStatus(nowMs);
  if (bounds === 'regular') {
    return eqStatus.isRegularHours ? nowMs : getMostRecentRegularSessionCloseMs(nowMs);
  }
  // Market-data `extended` bars span 04:00–20:00 ET on trading weekdays (even though
  // Robinhood's extended-order entry starts at 07:00 ET, where eqStatus is OVERNIGHT_24H).
  const et = getEasternParts(nowMs);
  const isExtendedDataWindow =
    eqStatus.state !== 'CLOSED' &&
    et.minutesFromMidnight >= 4 * 60 &&
    et.minutesFromMidnight < 20 * 60;
  if (eqStatus.isRegularHours || eqStatus.isExtendedHours || isExtendedDataWindow) {
    return nowMs;
  }
  return getMostRecentExtendedSessionCloseMs(nowMs);
}

/**
 * Computes a minute-floored (or 15-minute-floored for `15minute`) ISO `start_time`
 * using the cap-safe wall-clock lookback from `getMaxSafeEquityLookbackMs`.
 */
export function computeHistoricalStartIso(
  nowMs: number,
  interval: ChartInterval,
  bounds: ChartBounds | '24_5' = 'regular',
): string {
  const startMs = nowMs - getMaxSafeEquityLookbackMs(interval, bounds);
  if (interval === '15minute') {
    return floorIsoTo15Minute(startMs);
  }
  return floorIsoToMinute(startMs);
}

function calendarDaysBetween(fromYmd: string, toYmd: string): number | null {
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromYmd);
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toYmd);
  if (!m1 || !m2) return null;
  const t1 = Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const t2 = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  return Math.round((t2 - t1) / 86_400_000);
}

const CallToolResultLooseSchema = z
  .object({
    isError: z.boolean().optional(),
    structuredContent: z.unknown().optional(),
    content: z
      .array(
        z
          .object({
            type: z.string(),
            text: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

function parseRetryAfterHeader(headerVal: string | null, nowMs: number = Date.now()): number | null {
  if (!headerVal) return null;
  const asSeconds = Number(headerVal);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.round(asSeconds * 1000);
  }
  const asDate = Date.parse(headerVal);
  if (Number.isFinite(asDate)) {
    return Math.max(0, asDate - nowMs);
  }
  return null;
}

export function isConfirmedUnknownSymbolError(err: unknown): boolean {
  if (
    err instanceof AbortError ||
    err instanceof AuthRequiredError ||
    err instanceof RateLimitError ||
    err instanceof McpSessionExpiredError
  ) {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /\btimeout\b|\btimed out\b|\btemporarily\b|\brate.?limit\b|\b429\b|\bhttp\s*5\d\d\b|\bstatus\s*:?\s*5\d\d\b|(?<![\d$])\b(?:500|502|503|504)\b(?!\.\d)|\bgateway\b|\bunavailable\b|\bmethod\s+not\s+found\b|\b-3260[0123]\b/i.test(
      msg,
    )
  ) {
    return false;
  }
  return /missing_instruments|unknown[_\s-]?symbol|invalid[_\s-]?symbol|unrecognized\s+symbol|(?:symbol|ticker|instrument|equity)\s+(?:was\s+)?not\s+found|no\s+(?:instrument|equity|quote|symbol)/i.test(
    msg,
  );
}

export class OfficialRobinhoodMcpClient {
  private readonly mcpUrl: string;
  private readonly oauthManager: OAuthManager;
  private readonly rateGovernor: RateGovernor;
  private readonly clock: Clock;
  private readonly baseFetch: typeof fetch;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly onTransportStateChange: ((state: TransportState, message: string | null) => void) | undefined;
  private readonly onSchemaDrift:
    | ((details: { reason: string; fingerprint: string; previousFingerprint: string | null }) => void)
    | undefined;

  private client: Client | null = null;
  private transport: StreamableHTTPClientTransport | null = null;
  private sessionId: string | null = null;
  private transportState: TransportState = 'DISCONNECTED';
  private transportMessage: string | null = null;
  private capabilities: McpCapabilities | null = null;
  private toolSchemasByName = new Map<string, Record<string, unknown>>();
  private availableToolNames = new Set<string>();
  private rhsAccountNumberByAccount = new Map<string, string>();
  private indexIdBySymbol = new Map<string, string>();
  private knownIndexSymbols = new Set<string>(DEFAULT_INDEX_OPTION_SYMBOLS);
  private indexPriorCloseCache = new Map<string, { prevCloseSubCents: number; etDate: string; fetchedAtMs: number }>();
  private indexPriorCloseBackoff = new Map<string, number>();
  private optionWatchlistPositionTypes = new Map<string, 'long' | 'short'>();
  private readonly chainSettleOnOpenById = new Map<string, boolean>();
  private lastSchemaValidation: SchemaValidationResult | null = null;
  private pinnedFingerprint: string | null = null;
  private serverClockOffsetMs = 0;
  private connectInFlight: Promise<SchemaValidationResult> | null = null;
  private pendingClient: Client | null = null;
  private pendingTransport: StreamableHTTPClientTransport | null = null;
  private connectEpoch = 0;
  private readonly notifiedConnectPromises = new WeakSet<Promise<SchemaValidationResult>>();

  constructor(opts: OfficialMcpClientOptions) {
    this.mcpUrl = opts.mcpUrl;
    this.oauthManager = opts.oauthManager;
    this.rateGovernor = opts.rateGovernor;
    this.clock = opts.clock ?? defaultClock;
    this.baseFetch = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.clientName = opts.clientName ?? 'better-robinhood';
    this.clientVersion = opts.clientVersion ?? '0.1.0';
    this.onTransportStateChange = opts.onTransportStateChange;
    this.onSchemaDrift = opts.onSchemaDrift;
  }

  getTransportState(): TransportState {
    return this.transportState;
  }

  getTransportMessage(): string | null {
    return this.transportMessage;
  }

  getCapabilities(): McpCapabilities | null {
    return this.capabilities ? { ...this.capabilities } : null;
  }

  hasTool(toolName: string): boolean {
    return this.availableToolNames.has(toolName) || this.toolSchemasByName.has(toolName);
  }

  supportsToolProperty(toolName: string, propName: string): boolean {
    const props = this.toolSchemasByName.get(toolName);
    return Boolean(props && propName in props);
  }

  getLastSchemaValidation(): SchemaValidationResult | null {
    return this.lastSchemaValidation;
  }

  getSessionId(): string | null {
    return this.sessionId ?? this.transport?.sessionId ?? null;
  }

  getServerClockOffsetMs(): number {
    return this.serverClockOffsetMs;
  }

  getRateGovernor(): RateGovernor {
    return this.rateGovernor;
  }

  isKnownIndexSymbol(symbol: string): boolean {
    return this.knownIndexSymbols.has(symbol.trim().toUpperCase());
  }

  markKnownIndexSymbol(symbol: string): void {
    const upper = symbol.trim().toUpperCase();
    if (upper) this.knownIndexSymbols.add(upper);
  }

  getOptionWatchlistPositionType(optionId: string): 'long' | 'short' | undefined {
    return this.optionWatchlistPositionTypes.get(optionId.trim());
  }

  setTransportState(state: TransportState, message: string | null = null): void {
    if (this.transportState !== state || this.transportMessage !== message) {
      this.transportState = state;
      this.transportMessage = message;
      this.onTransportStateChange?.(state, message);
    }
  }

  /**
   * Custom fetch injected into StreamableHTTPClientTransport.
   * - Single-owner Bearer token injection via OAuthManager (never uses SDK authProvider).
   * - Single-flight 401 refresh + single retry.
   * - Tracks Mcp-Session-Id and HTTP Date clock skew.
   * - Surfaces HTTP 429 as RateLimitError and HTTP 404 (with session) as McpSessionExpiredError.
   */
  private static readonly MAX_CHAIN_SETTLE_CACHE = 500;
  private static readonly MAX_INDEX_PRIOR_CLOSE_CACHE = 100;
  private static readonly MAX_INDEX_PRIOR_CLOSE_BACKOFF = 100;
  private static readonly FAST_TOOL_TIMEOUT_MS = 10_000;
  private static readonly SLOW_TOOL_TIMEOUT_MS = 25_000;
  private static readonly SLOW_TIMEOUT_TOOLS = new Set<string>([
    'get_option_instruments',
    'get_option_chains',
    'get_option_historicals',
    'get_equity_historicals',
    'get_index_historicals',
    'get_option_orders',
    'get_option_positions',
    'get_equity_positions',
    'get_portfolio',
    'get_portfolio_historicals',
    'get_realized_pnl',
    'place_option_order',
    'place_multi_leg_option_order',
    'cancel_option_order',
    'replace_option_order',
    'cancel_all_option_orders',
    'get_equity_orders',
    'get_stock_orders',
    'place_equity_order',
    'place_stock_order',
    'cancel_equity_order',
    'cancel_stock_order',
    'replace_equity_order',
    'replace_stock_order',
  ]);

  private setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
    map.delete(key);
    while (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
    map.set(key, value);
  }

  private getToolTimeoutMs(toolName: string, _lane: RequestLane, mutation?: boolean): number {
    if (mutation || OfficialRobinhoodMcpClient.SLOW_TIMEOUT_TOOLS.has(toolName)) {
      return OfficialRobinhoodMcpClient.SLOW_TOOL_TIMEOUT_MS;
    }
    return OfficialRobinhoodMcpClient.FAST_TOOL_TIMEOUT_MS;
  }

  private createAuthenticatedFetch(connectEpoch: number): typeof fetch {
    return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const executeAttempt = async (token: string): Promise<Response> => {
        const headers = new Headers(init?.headers);
        headers.set('Authorization', `Bearer ${token}`);
        const method = (
          init?.method ??
          (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
        ).toUpperCase();
        // Attach a cancellable HTTP-layer timeout to non-GET requests (POST/DELETE) without killing
        // the long-lived StreamableHTTP GET SSE stream. Always clearTimeout once headers settle.
        let timer: ReturnType<typeof setTimeout> | null = null;
        let signal: AbortSignal | undefined = init?.signal ?? undefined;
        if (method !== 'GET') {
          const timeoutController = new AbortController();
          timer = globalThis.setTimeout(() => {
            timeoutController.abort(
              new Error(`MCP HTTP ${method} timed out after ${OfficialRobinhoodMcpClient.SLOW_TOOL_TIMEOUT_MS}ms`),
            );
          }, OfficialRobinhoodMcpClient.SLOW_TOOL_TIMEOUT_MS);
          (timer as { unref?: () => void }).unref?.();
          signal = init?.signal
            ? AbortSignal.any([init.signal, timeoutController.signal])
            : timeoutController.signal;
        }
        let res: Response;
        try {
          res = await this.baseFetch(input, { ...init, headers, signal });
        } finally {
          if (timer !== null) {
            globalThis.clearTimeout(timer);
          }
        }

        // Calibrate server clock offset from HTTP Date header
        const dateHeader = res.headers.get('date');
        if (dateHeader) {
          const parsed = Date.parse(dateHeader);
          if (Number.isFinite(parsed)) {
            this.serverClockOffsetMs = parsed - this.clock.now();
          }
        }

        const sid = res.headers.get('mcp-session-id');
        if (sid) {
          this.sessionId = sid;
        }
        return res;
      };

      if (this.connectEpoch !== connectEpoch) {
        throw new AuthRequiredError('MCP connection superseded by newer session');
      }
      if (this.transportState === 'AUTH_REQUIRED') {
        throw new AuthRequiredError(this.transportMessage ?? 'Re-authentication required');
      }
      let token: string;
      try {
        token = await this.oauthManager.getValidAccessToken();
      } catch (err) {
        if (err instanceof AuthRequiredError && this.connectEpoch === connectEpoch) {
          this.setTransportState('AUTH_REQUIRED', err.message);
        }
        throw err;
      }
      let res = await executeAttempt(token);

      if (res.status === 401) {
        void res.body?.cancel().catch(() => {});
        try {
          const refreshed = await this.oauthManager.getValidAccessToken({
            forceRefresh: true,
            failedToken: token,
          });
          res = await executeAttempt(refreshed);
        } catch (err) {
          if (err instanceof AuthRequiredError && this.connectEpoch === connectEpoch) {
            this.setTransportState('AUTH_REQUIRED', err.message);
          }
          throw err;
        }
        if (res.status === 401) {
          void res.body?.cancel().catch(() => {});
          if (this.connectEpoch === connectEpoch) {
            this.setTransportState('AUTH_REQUIRED', 'Broker rejected refreshed Bearer token (401)');
          }
          throw new AuthRequiredError('Broker rejected refreshed Bearer token (401)');
        }
      }

      if (res.status === 429) {
        const retryAfterMs = parseRetryAfterHeader(res.headers.get('retry-after'), this.clock.now());
        void res.body?.cancel().catch(() => {});
        throw new RateLimitError('Broker returned HTTP 429 Too Many Requests', {
          retryAfterMs,
          source: 'http_429',
        });
      }

      if (res.status === 404) {
        const hadSession =
          Boolean(this.sessionId) ||
          new Headers(init?.headers).has('mcp-session-id') ||
          Boolean(this.transport?.sessionId);
        if (hadSession) {
          void res.body?.cancel().catch(() => {});
          this.sessionId = null;
          throw new McpSessionExpiredError('MCP session expired (HTTP 404); re-initialization required');
        }
      }

      return res;
    };
  }

  /**
   * Connects to Robinhood MCP Streamable HTTP endpoint and runs fail-closed SchemaGuard (`tools/list`).
   */
  async connect(): Promise<SchemaValidationResult> {
    return this.connectWithOrigin(false);
  }

  private async connectWithOrigin(fromScheduled: boolean): Promise<SchemaValidationResult> {
    let run = this.connectInFlight;
    if (!run) {
      const createdRun = this.connectInternal().finally(() => {
        if (this.connectInFlight === createdRun) {
          this.connectInFlight = null;
        }
      });
      this.connectInFlight = createdRun;
      run = createdRun;
    }
    if (fromScheduled) {
      this.notifiedConnectPromises.add(run);
    }
    try {
      return await run;
    } catch (err) {
      // Notify RateGovernor at most once per shared connectInternal() attempt when called unscheduled;
      // calls inside RateGovernor.schedule let executeWithOptionalRetry notify once.
      if (!fromScheduled && err instanceof RateLimitError && !this.notifiedConnectPromises.has(run)) {
        this.notifiedConnectPromises.add(run);
        this.rateGovernor.notifyRateLimit(err.retryAfterMs);
      }
      throw err;
    }
  }

  private async connectInternal(): Promise<SchemaValidationResult> {
    await this.disconnectInternal();
    const myEpoch = this.connectEpoch;
    this.setTransportState('CONNECTING', 'Connecting to Robinhood MCP...');

    // Verify we have a valid or refreshable token before opening transport
    try {
      await this.oauthManager.getValidAccessToken();
    } catch (err) {
      if (this.connectEpoch === myEpoch) {
        if (err instanceof AuthRequiredError) {
          this.setTransportState('AUTH_REQUIRED', err.message);
        } else {
          this.setTransportState('DEGRADED', err instanceof Error ? err.message : String(err));
        }
      }
      throw err;
    }

    if (this.connectEpoch !== myEpoch) {
      throw new Error('MCP connection aborted during disconnect');
    }

    const customFetch = this.createAuthenticatedFetch(myEpoch);
    const transport = new StreamableHTTPClientTransport(new URL(this.mcpUrl), {
      fetch: customFetch as NonNullable<StreamableHTTPClientTransportOptions['fetch']>,
      reconnectionOptions: {
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 15_000,
        reconnectionDelayGrowFactor: 1.5,
        maxRetries: 2,
      },
    });

    const client = new Client(
      {
        name: this.clientName,
        version: this.clientVersion,
      },
      {
        capabilities: {},
      },
    );

    this.pendingClient = client;
    this.pendingTransport = transport;

    try {
      await client.connect(transport);
      if (this.connectEpoch !== myEpoch) {
        try {
          await client.close();
        } catch {
          // ignore
        }
        try {
          await transport.close();
        } catch {
          // ignore
        }
        throw new Error('MCP connection aborted during disconnect');
      }
      this.client = client;
      this.transport = transport;
      if (transport.sessionId) {
        this.sessionId = transport.sessionId;
      }

      const listed = await client.listTools();
      if (this.connectEpoch !== myEpoch) {
        throw new Error('MCP connection aborted during disconnect');
      }
      const validation = validateMcpToolsSchema(listed.tools ?? [], this.clock.now());
      this.lastSchemaValidation = validation;
      this.capabilities = validation.capabilities;
      this.toolSchemasByName.clear();
      this.availableToolNames.clear();
      for (const tool of listed.tools ?? []) {
        this.availableToolNames.add(tool.name);
        const props = getSchemaProperties(tool);
        if (props) this.toolSchemasByName.set(tool.name, props);
      }

      if (!validation.valid) {
        const reason = validation.reason ?? 'Unknown MCP schema mismatch';
        this.setTransportState('SCHEMA_MISMATCH', reason);
        this.onSchemaDrift?.({
          reason,
          fingerprint: validation.capabilities.schemaFingerprint,
          previousFingerprint: this.pinnedFingerprint,
        });
        return validation;
      }

      // Detect unexpected live runtime schema drift after initial pin
      if (
        this.pinnedFingerprint !== null &&
        this.pinnedFingerprint !== validation.capabilities.schemaFingerprint
      ) {
        const reason = `Runtime schema fingerprint drifted (${this.pinnedFingerprint.slice(0, 12)} -> ${validation.capabilities.schemaFingerprint.slice(0, 12)})`;
        const drifted: SchemaValidationResult = {
          ...validation,
          valid: false,
          reason,
        };
        this.lastSchemaValidation = drifted;
        this.setTransportState('SCHEMA_MISMATCH', reason);
        this.onSchemaDrift?.({
          reason,
          fingerprint: validation.capabilities.schemaFingerprint,
          previousFingerprint: this.pinnedFingerprint,
        });
        return drifted;
      }

      this.pinnedFingerprint = validation.capabilities.schemaFingerprint;
      this.setTransportState('READY', null);
      return validation;
    } catch (err) {
      if (this.connectEpoch === myEpoch) {
        await this.disconnectInternal();
        if (err instanceof AuthRequiredError) {
          this.setTransportState('AUTH_REQUIRED', err.message);
        } else {
          this.setTransportState('DEGRADED', err instanceof Error ? err.message : String(err));
        }
      }
      throw err;
    } finally {
      if (this.pendingClient === client) this.pendingClient = null;
      if (this.pendingTransport === transport) this.pendingTransport = null;
    }
  }

  async reconnect(): Promise<SchemaValidationResult> {
    return this.connect();
  }

  clearSessionState(): void {
    this.rhsAccountNumberByAccount.clear();
    this.optionWatchlistPositionTypes.clear();
    this.indexPriorCloseBackoff.clear();
    this.indexPriorCloseCache.clear();
    this.chainSettleOnOpenById.clear();
    this.overnightOptionMarkCache.clear();
  }

  async disconnect(): Promise<void> {
    this.clearSessionState();
    this.setTransportState('DISCONNECTED', null);
    await this.disconnectInternal();
  }

  private async disconnectInternal(): Promise<void> {
    this.connectEpoch += 1;
    this.connectInFlight = null;
    const client = this.client;
    const transport = this.transport;
    const pendingClient = this.pendingClient;
    const pendingTransport = this.pendingTransport;
    this.client = null;
    this.transport = null;
    this.pendingClient = null;
    this.pendingTransport = null;
    this.sessionId = null;
    try {
      if (client) await client.close();
    } catch {
      // ignore close errors
    }
    try {
      if (pendingClient && pendingClient !== client) await pendingClient.close();
    } catch {
      // ignore close errors
    }
    try {
      if (transport) await transport.close();
    } catch {
      // ignore close errors
    }
    try {
      if (pendingTransport && pendingTransport !== transport) await pendingTransport.close();
    } catch {
      // ignore close errors
    }
  }

  private assertReadyForMutation(): void {
    if (this.transportState === 'SCHEMA_MISMATCH') {
      throw new McpSchemaMismatchError(
        this.transportMessage ?? 'Order mutations locked due to MCP schema mismatch',
      );
    }
    if (this.transportState === 'AUTH_REQUIRED') {
      throw new AuthRequiredError('Re-authentication required before submitting orders');
    }
  }

  private parseToolResult(toolName: string, rawResult: unknown): unknown {
    const parsed = CallToolResultLooseSchema.safeParse(rawResult);
    if (!parsed.success) {
      return rawResult;
    }
    const { isError, structuredContent, content } = parsed.data;
    const textBlocks = (content ?? [])
      .filter((c) => typeof c.text === 'string')
      .map((c) => c.text!)
      .join('\n')
      .trim();

    let jsonPayload: unknown = structuredContent;
    if (jsonPayload === undefined && textBlocks.length > 0) {
      try {
        jsonPayload = JSON.parse(textBlocks);
      } catch {
        jsonPayload = textBlocks;
      }
    }

    if (isError) {
      const errorText =
        typeof jsonPayload === 'string'
          ? jsonPayload
          : jsonPayload && typeof jsonPayload === 'object'
            ? JSON.stringify(jsonPayload)
            : textBlocks || `MCP tool ${toolName} returned isError=true`;

      if (isRateLimitText(errorText)) {
        throw new RateLimitError(`MCP tool ${toolName} rate-limited: ${errorText}`, {
          source: 'mcp_is_error',
        });
      }

      const deterministic =
        /\binsufficient\b|\binvalid\b|\brejected\b|\bnot allowed\b|\bforbidden\b|\bbuying power\b|\bticks?\b|\bnot found\b|\balready cancel|\bcannot cancel|\b(?:market|account|option|position)\s+(?:is\s+)?closed\b|\bexpired\b|\bdisabled\b|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[_\s]?code)?|error(?:[_\s]?code)?)\s*["']?\s*[:=]?\s*["']?(?:400|403|404|422)\b/i.test(
          errorText,
        ) &&
        !/\btimeout\b|\btimed out\b|\btemporarily\b|\bhttp(?:\/\d(?:\.\d)?)?\s*5\d\d\b|\bstatus(?:[_\s]?code)?\s*["']?\s*[:=]?\s*["']?5\d\d\b|(?<![\d$])\b(?:500|502|503|504)\b(?!\.\d)|\bgateway\b|\bunavailable\b/i.test(
          errorText,
        );

      throw new McpToolError(toolName, errorText, {
        isDeterministicReject: deterministic,
        rawPayload: jsonPayload,
      });
    }

    return jsonPayload;
  }

  private isSessionExpiredError(err: unknown): boolean {
    if (err instanceof McpToolError) return false;
    if (err instanceof McpSessionExpiredError) return true;
    if (err instanceof StreamableHTTPError && err.code === 404) return true;
    if (err && typeof err === 'object') {
      const rec = err as Record<string, unknown>;
      if (rec['code'] === 404 || rec['status'] === 404) return true;
    }
    return false;
  }

  private filterArgsBySchema(
    toolName: string,
    rawArgs: Record<string, unknown>,
  ): Record<string, unknown> {
    const schemaProps = this.toolSchemasByName.get(toolName);
    if (!schemaProps) return rawArgs;
    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawArgs)) {
      if (value !== undefined && key in schemaProps) {
        filtered[key] = value;
      }
    }
    return filtered;
  }

  /**
   * Executes an MCP tool call through the RateGovernor with automatic HTTP 404 session recovery
   * (only retrying idempotent calls — NEVER blindly retrying `place_option_order`!).
   */
  async callToolRaw(
    toolName: string,
    args: Record<string, unknown>,
    opts: {
      lane: RequestLane;
      coalesceKey?: string;
      idempotent?: boolean;
      retryOnRateLimit?: boolean;
      mutation?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<unknown> {
    if (opts.signal?.aborted) {
      throw new AbortError(`MCP tool ${toolName} aborted`);
    }
    if (opts.mutation) {
      this.assertReadyForMutation();
    }

    if (!this.client) {
      const schemaRes = await this.connect();
      if (opts.mutation && !schemaRes.valid) {
        throw new McpSchemaMismatchError(schemaRes.reason ?? 'Schema verification failed');
      }
    }

    return this.rateGovernor.schedule(
      {
        lane: opts.lane,
        coalesceKey: opts.coalesceKey,
        retryOnRateLimit: opts.retryOnRateLimit,
        signal: opts.signal,
      },
      async (effectiveSignal) => {
        let clientBefore: Client | null = null;
        const invokeOnce = async (): Promise<unknown> => {
          if (effectiveSignal?.aborted) {
            throw new AbortError(`MCP tool ${toolName} aborted`);
          }
          if (!this.client) {
            await this.connectWithOrigin(true);
          }
          if (effectiveSignal?.aborted) {
            throw new AbortError(`MCP tool ${toolName} aborted`);
          }
          clientBefore = this.client;
          if (opts.mutation) {
            this.assertReadyForMutation();
          }
          const timeoutMs = this.getToolTimeoutMs(toolName, opts.lane, opts.mutation);
          // Use MCP SDK's built-in cancellable `timeout` option (cleaned up in Protocol._onresponse)
          // rather than an uncancellable AbortSignal.timeout that would fire delayed notifications/cancelled POSTs.
          const result = await this.client!.callTool(
            {
              name: toolName,
              arguments: args,
            },
            undefined,
            {
              ...(effectiveSignal ? { signal: effectiveSignal } : {}),
              timeout: timeoutMs,
            },
          );
          return this.parseToolResult(toolName, result);
        };

        try {
          return await invokeOnce();
        } catch (err) {
          if (effectiveSignal?.aborted) {
            throw new AbortError(`MCP tool ${toolName} aborted`);
          }
          if (this.isSessionExpiredError(err)) {
            let schemaRes: SchemaValidationResult | null = this.lastSchemaValidation;
            if (this.client === clientBefore) {
              schemaRes = await this.connectWithOrigin(true);
            } else if (this.connectInFlight) {
              schemaRes = await this.connectInFlight;
            }
            if (schemaRes && !schemaRes.valid && opts.mutation) {
              throw new McpSchemaMismatchError(schemaRes.reason ?? 'Schema drift detected on reconnect');
            }
            if (opts.idempotent) {
              return await invokeOnce();
            }
          }
          throw err;
        }
      },
    );
  }

  // -------------------------------------------------------------------------
  // Typed Robinhood MCP Read Methods
  // -------------------------------------------------------------------------

  async getAccounts(lane: RequestLane = RequestLane.INTERACTIVE): Promise<Account[]> {
    const raw = await this.callToolRaw(
      'get_accounts',
      {},
      { lane, coalesceKey: 'get_accounts', idempotent: true },
    );
    const items = extractArray(raw, ['accounts', 'results', 'data']);
    const activeItems = items.filter((item) => {
      if (!item || typeof item !== 'object') return false;
      const rec = item as Record<string, unknown>;
      if (rec['deactivated'] === true || rec['permanently_deactivated'] === true) return false;
      const st = String(rec['state'] ?? 'active').toLowerCase();
      return st !== 'inactive' && st !== 'closed' && st !== 'deactivated';
    });
    const source = activeItems.length > 0 ? activeItems : items;
    for (const item of source) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const acctNum = String(rec['account_number'] ?? rec['accountNumber'] ?? rec['id'] ?? '').trim();
        const rhsNum = rec['rhs_account_number'] ?? rec['rhsAccountNumber'];
        if (acctNum && rhsNum !== undefined && rhsNum !== null && String(rhsNum).trim().length > 0) {
          this.rhsAccountNumberByAccount.set(acctNum, String(rhsNum).trim());
        }
      }
    }
    return source.map(normalizeAccount).filter((a): a is Account => a !== null);
  }

  async getPortfolio(
    accountNumber: string,
    lane: RequestLane = RequestLane.BACKGROUND,
  ): Promise<PortfolioSummary> {
    const res = await this.getPortfolioWithSparkline(accountNumber, lane);
    return res.portfolio;
  }

  async getPortfolioWithSparkline(
    accountNumber: string,
    lane: RequestLane = RequestLane.BACKGROUND,
  ): Promise<PortfolioResult> {
    const raw = await this.callToolRaw(
      'get_portfolio',
      { account_number: accountNumber },
      { lane, coalesceKey: `get_portfolio:${accountNumber}`, idempotent: true },
    );
    const portfolio = normalizePortfolio(raw, accountNumber, this.clock.now());
    const unwrapped = unwrapMcpData(raw);
    const rec = unwrapped && typeof unwrapped === 'object' ? (unwrapped as Record<string, unknown>) : {};
    const rawSpark = rec['intraday_sparkline'] ?? rec['sparkline'];
    const sparkline = Array.isArray(rawSpark)
      ? rawSpark.map((n) => Number(n)).filter((n) => Number.isFinite(n))
      : [];
    return { portfolio, sparkline };
  }

  async getEquityPositions(
    accountNumber: string,
    lane: RequestLane = RequestLane.BACKGROUND,
    signal?: AbortSignal,
  ): Promise<EquityPosition[]> {
    const schemaProps = this.toolSchemasByName.get('get_equity_positions');
    const supportsCursor = Boolean(schemaProps && 'cursor' in schemaProps);
    const maxPages = 10;
    const out: EquityPosition[] = [];
    const seenSymbols = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;

    for (let page = 0; page < maxPages; page++) {
      if (signal?.aborted) {
        throw new AbortError('getEquityPositions aborted');
      }
      const rawArgs: Record<string, unknown> = { account_number: accountNumber, nonzero: true };
      if (cursor) {
        rawArgs['cursor'] = cursor;
      }
      const args = this.filterArgsBySchema('get_equity_positions', rawArgs);
      const raw = await this.callToolRaw('get_equity_positions', args, {
        lane,
        coalesceKey:
          page === 0 && !cursor ? `get_equity_positions:${accountNumber}` : undefined,
        idempotent: true,
        signal,
      });
      const items = extractArray(raw, ['positions', 'equity_positions', 'results', 'data']);
      for (const item of items) {
        const pos = normalizeEquityPosition(item, accountNumber);
        if (!pos) continue;
        const key = pos.symbol.toUpperCase();
        if (!seenSymbols.has(key)) {
          seenSymbols.add(key);
          out.push(pos);
        }
      }
      if (!supportsCursor) break;
      const nextCursor = extractNextCursor(raw);
      if (nextCursor.length > 0 && !seenCursors.has(nextCursor)) {
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } else {
        break;
      }
    }
    return out;
  }

  async getOptionPositions(
    accountNumber: string,
    lane: RequestLane = RequestLane.BACKGROUND,
    quoteByOptionId?: ReadonlyMap<string, OptionContractQuote>,
    optionIds?: string[],
    signal?: AbortSignal,
  ): Promise<OptionPosition[]> {
    const cleanOptionIds = optionIds
      ? [...new Set(optionIds.map((id) => id.trim()).filter(Boolean))]
      : [];
    const schemaProps = this.toolSchemasByName.get('get_option_positions');
    const baseArgs: Record<string, unknown> = { account_number: accountNumber, nonzero: true };
    if (cleanOptionIds.length > 0) {
      baseArgs['option_ids'] = schemaAcceptsArray(schemaProps?.['option_ids'])
        ? cleanOptionIds
        : cleanOptionIds.join(',');
    }
    const coalesceSuffix =
      cleanOptionIds.length > 0 ? `:${[...cleanOptionIds].sort().join(',')}` : '';
    // Keep filtered optionIds lookups single-page fast; paginate unfiltered full-account position lists.
    const supportsCursor =
      cleanOptionIds.length === 0 && Boolean(schemaProps && 'cursor' in schemaProps);
    const maxPages = cleanOptionIds.length > 0 ? 1 : 10;
    const out: OptionPosition[] = [];
    const seenKeys = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;

    for (let page = 0; page < maxPages; page++) {
      if (signal?.aborted) {
        throw new AbortError('getOptionPositions aborted');
      }
      const pageArgs = cursor ? { ...baseArgs, cursor } : baseArgs;
      const args = this.filterArgsBySchema('get_option_positions', pageArgs);
      const raw = await this.callToolRaw('get_option_positions', args, {
        lane,
        coalesceKey:
          lane === RequestLane.URGENT_TRADING || page > 0 || cursor
            ? undefined
            : `get_option_positions:${accountNumber}${coalesceSuffix}`,
        idempotent: true,
        signal,
      });
      const nowMs = this.clock.now();
      const items = extractArray(raw, ['positions', 'option_positions', 'results', 'data']);
      for (const item of items) {
        const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
        const oid = rec ? extractOptionId(rec) : '';
        const pos = normalizeOptionPosition(
          item,
          accountNumber,
          nowMs,
          oid ? quoteByOptionId?.get(oid) : undefined,
        );
        if (!pos) continue;
        const key = `${pos.optionId}:${pos.positionType}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          out.push(pos);
        }
      }
      if (!supportsCursor) break;
      const nextCursor = extractNextCursor(raw);
      if (nextCursor.length > 0 && !seenCursors.has(nextCursor)) {
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } else {
        break;
      }
    }
    return out;
  }

  async getOptionOrders(
    accountNumber: string,
    lane: RequestLane = RequestLane.BACKGROUND,
    opts?: {
      maxPages?: number;
      stateGroup?: 'open' | 'closed';
      signal?: AbortSignal;
      onMeta?: (meta: { hasMore: boolean }) => void;
    },
  ): Promise<BrokerOrder[]> {
    const schemaProps = this.toolSchemasByName.get('get_option_orders');
    const supportsCursor = Boolean(schemaProps && 'cursor' in schemaProps);
    const maxPages = Math.max(1, Math.min(20, opts?.maxPages ?? 10));
    const signal = opts?.signal;
    const baseArgs: Record<string, unknown> = { account_number: accountNumber };
    if (opts?.stateGroup) {
      baseArgs['state_group'] = opts.stateGroup;
    }
    const out: BrokerOrder[] = [];
    const seenOrderIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let hasMorePages = false;

    for (let page = 0; page < maxPages; page++) {
      if (signal?.aborted) {
        throw new AbortError('getOptionOrders aborted');
      }
      const pageArgs = cursor ? { ...baseArgs, cursor } : baseArgs;
      const args = this.filterArgsBySchema('get_option_orders', pageArgs);
      const raw = await this.callToolRaw('get_option_orders', args, {
        lane,
        coalesceKey:
          lane === RequestLane.URGENT_TRADING || page > 0 || cursor
            ? undefined
            : `get_option_orders:${accountNumber}${opts?.stateGroup ? `:${opts.stateGroup}` : ''}`,
        idempotent: true,
        signal,
      });
      const nowMs = this.clock.now();
      const items = extractArray(raw, ['orders', 'option_orders', 'results', 'data']);
      for (const item of items) {
        const ord = normalizeBrokerOrder(item, accountNumber, nowMs);
        if (!ord) continue;
        if (!seenOrderIds.has(ord.brokerOrderId)) {
          seenOrderIds.add(ord.brokerOrderId);
          out.push(ord);
        }
      }
      if (!supportsCursor) {
        if (items.length >= 50) {
          hasMorePages = true;
        }
        break;
      }
      const nextCursor = extractNextCursor(raw);
      if (nextCursor.length > 0 && !seenCursors.has(nextCursor)) {
        if (page + 1 >= maxPages) {
          hasMorePages = true;
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } else {
        break;
      }
    }
    opts?.onMeta?.({ hasMore: hasMorePages });
    return out;
  }

  async getOptionOrderById(
    brokerOrderId: string,
    accountNumber: string,
    lane: RequestLane = RequestLane.URGENT_TRADING,
  ): Promise<BrokerOrder | null> {
    const trimmedId = brokerOrderId.trim();
    if (!trimmedId) return null;
    const args = this.filterArgsBySchema('get_option_orders', {
      order_id: trimmedId,
      account_number: accountNumber,
    });
    const raw = await this.callToolRaw('get_option_orders', args, {
      lane,
      coalesceKey:
        lane === RequestLane.URGENT_TRADING
          ? undefined
          : `get_option_orders:${accountNumber}:${trimmedId}`,
      idempotent: true,
    });
    const nowMs = this.clock.now();
    const items = extractArray(raw, ['orders', 'option_orders', 'results', 'data']);
    const candidates =
      items.length > 0
        ? items
        : (() => {
            const unwrapped = unwrapMcpData(raw);
            return unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)
              ? [unwrapped]
              : [];
          })();
    const normalized = candidates
      .map((item) => normalizeBrokerOrder(item, accountNumber, nowMs))
      .filter((o): o is BrokerOrder => o !== null);
    const lowerTarget = trimmedId.toLowerCase();
    return (
      normalized.find((o) => o.brokerOrderId === trimmedId || o.brokerOrderId.toLowerCase() === lowerTarget) ??
      null
    );
  }

  async getOptionChains(
    symbol: string,
    lane: RequestLane = RequestLane.INTERACTIVE,
    signal?: AbortSignal,
  ): Promise<OptionChainMetadata | null> {
    const upper = symbol.trim().toUpperCase();
    const chainProps = this.toolSchemasByName.get('get_option_chains');
    const buildChainArgs = (sym: string): Record<string, unknown> =>
      chainProps && 'underlying_symbol' in chainProps && !('symbol' in chainProps)
        ? { underlying_symbol: sym }
        : chainProps && 'chain_symbol' in chainProps && !('symbol' in chainProps)
          ? { chain_symbol: sym }
          : { symbol: sym };
    const fetchRawChainRecs = async (sym: string): Promise<Record<string, unknown>[]> => {
      const raw = await this.callToolRaw(
        'get_option_chains',
        buildChainArgs(sym),
        { lane, coalesceKey: `get_option_chains:${sym}`, idempotent: true, signal },
      );
      const list = extractArray(raw, ['chains', 'option_chains', 'results', 'data']);
      const unwrapped = unwrapMcpData(raw);
      const rawChains =
        list.length > 0
          ? list
          : unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)
            ? [unwrapped]
            : [];
      return rawChains.filter(
        (c): c is Record<string, unknown> =>
          Boolean(c && typeof c === 'object' && ('id' in c || 'chain_id' in c || 'chainId' in c || 'expiration_dates' in c || 'expirations' in c)),
      );
    };

    let chainRecs = await fetchRawChainRecs(upper);
    const canonicalUnderlying = resolveIndexQuoteSymbol(upper);
    if (chainRecs.length === 0 && canonicalUnderlying !== upper) {
      chainRecs = await fetchRawChainRecs(canonicalUnderlying);
    }
    if (chainRecs.length === 0) return null;

    const metadata = normalizeOptionChain(chainRecs, upper, {
      isKnownIndex: this.knownIndexSymbols.has(upper),
    });
    if (!metadata) return null;

    if (metadata.isIndex) {
      this.knownIndexSymbols.add(upper);
      for (const r of chainRecs) {
        const sym = String(r['symbol'] ?? '').trim().toUpperCase();
        if (sym) this.knownIndexSymbols.add(sym);
      }
    }
    for (const r of chainRecs) {
      const cid = String(r['id'] ?? r['chain_id'] ?? r['chainId'] ?? metadata.chainId);
      if (cid) {
        this.setBoundedMapEntry(
          this.chainSettleOnOpenById,
          cid,
          r['settle_on_open'] === true,
          OfficialRobinhoodMcpClient.MAX_CHAIN_SETTLE_CACHE,
        );
      }
    }

    return metadata;
  }

  private parseOptionInstrumentList(
    items: unknown[],
    fallbackSymbol = 'UNKNOWN',
    fallbackChainId?: string,
    fallbackExpiration = '2099-01-01',
  ): OptionInstrumentInfo[] {
    const out: OptionInstrumentInfo[] = [];
    for (const item of items) {
      const normalized = normalizeOptionInstrument(item, {
        fallbackSymbol,
        fallbackChainId,
        fallbackExpiration,
        chainSettleOnOpenById: this.chainSettleOnOpenById,
      });
      if (normalized) {
        out.push(normalized);
      }
    }
    return out;
  }

  async getOptionInstrumentsByIds(
    optionIds: string[],
    lane: RequestLane = RequestLane.INTERACTIVE,
  ): Promise<OptionInstrumentInfo[]> {
    const unique = [...new Set(optionIds.map((id) => id.trim()).filter(Boolean))];
    if (unique.length === 0) return [];
    const schemaProps = this.toolSchemasByName.get('get_option_instruments');
    if (schemaProps && !('ids' in schemaProps) && !('option_ids' in schemaProps)) {
      return [];
    }

    const out: OptionInstrumentInfo[] = [];
    const CHUNK = 50;
    const useOptionIdsKey = Boolean(schemaProps && !('ids' in schemaProps) && 'option_ids' in schemaProps);
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const rawArgs: Record<string, unknown> = useOptionIdsKey
        ? {
            option_ids: schemaAcceptsArray(schemaProps?.['option_ids']) ? chunk : chunk.join(','),
            state: 'active',
          }
        : {
            ids: schemaAcceptsArray(schemaProps?.['ids']) ? chunk : chunk.join(','),
            state: 'active',
          };
      const args = this.filterArgsBySchema('get_option_instruments', rawArgs);
      const raw = await this.callToolRaw('get_option_instruments', args, {
        lane,
        coalesceKey: `get_option_instruments:ids:${[...chunk].sort().join(',')}`,
        idempotent: true,
      });
      const items = extractArray(raw, ['instruments', 'option_instruments', 'results', 'data']);
      out.push(...this.parseOptionInstrumentList(items));
    }
    return out;
  }

  async getOptionInstruments(
    params: {
      symbol: string;
      chainId?: string;
      expirationDate: string;
      optionType?: OptionType;
      /** Optional ATM stop hint: when strikes are returned ascending, stop paginating once enough strikes above spot are collected. */
      stopAboveStrikeSubCents?: number;
      minStrikesAboveSpot?: number;
      startCursor?: string | null;
      maxPages?: number;
    },
    lane: RequestLane = RequestLane.INTERACTIVE,
    signal?: AbortSignal,
  ): Promise<OptionInstrumentInfo[]> {
    const res = await this.getOptionInstrumentsPaged(params, lane, signal);
    return res.instruments;
  }

  async getOptionInstrumentsPaged(
    params: {
      symbol: string;
      chainId?: string;
      expirationDate: string;
      optionType?: OptionType;
      stopAboveStrikeSubCents?: number;
      minStrikesAboveSpot?: number;
      startCursor?: string | null;
      maxPages?: number;
      /** Optional incremental callback invoked after each page so callers can preserve partial progress on abort. */
      onPage?: (state: {
        instruments: OptionInstrumentInfo[];
        nextCursor: string | null;
        complete: boolean;
        ascendingOrdered: boolean;
      }) => void;
    },
    lane: RequestLane = RequestLane.INTERACTIVE,
    signal?: AbortSignal,
  ): Promise<{
    instruments: OptionInstrumentInfo[];
    nextCursor: string | null;
    complete: boolean;
    ascendingOrdered: boolean;
  }> {
    const upper = params.symbol.trim().toUpperCase();
    const schemaProps = this.toolSchemasByName.get('get_option_instruments');
    const expDatesSchema = schemaProps?.['expiration_dates'] as { type?: unknown } | undefined;
    const expDatesVal =
      expDatesSchema?.type === 'string' ||
      (Array.isArray(expDatesSchema?.type) && expDatesSchema.type.includes('string') && !expDatesSchema.type.includes('array'))
        ? params.expirationDate
        : [params.expirationDate];

    // When chainId is explicitly supplied, omit chain_symbol if chain_id is in schema so sibling sub-chains
    // (e.g. SPXW chain UUID requested under symbol "SPX") aren't filtered out by chain_symbol="SPX".
    const hasChainIdProp = Boolean(schemaProps && ('chain_id' in schemaProps || 'chainId' in schemaProps));
    const baseArgs: Record<string, unknown> = {
      expiration_date: params.expirationDate,
      expiration_dates: expDatesVal,
      expirationDate: params.expirationDate,
      state: 'active',
    };
    if (params.chainId && hasChainIdProp) {
      baseArgs['chain_id'] = params.chainId;
      baseArgs['chainId'] = params.chainId;
    } else {
      baseArgs['symbol'] = upper;
      baseArgs['chain_symbol'] = upper;
      if (params.chainId) {
        baseArgs['chain_id'] = params.chainId;
        baseArgs['chainId'] = params.chainId;
      }
    }
    if (params.optionType) {
      baseArgs['type'] = params.optionType;
      baseArgs['option_type'] = params.optionType;
    }

    const supportsCursor = Boolean(schemaProps && 'cursor' in schemaProps);
    const out: OptionInstrumentInfo[] = [];
    const seenIds = new Set<string>();
    const strikesAboveSpot = new Set<number>();
    const callStrikesAboveSpot = new Set<number>();
    const putStrikesAboveSpot = new Set<number>();
    const distinctStrikesSeen = new Set<number>();
    let sawCall = false;
    let sawPut = false;
    let lastStrikeSubCents = 0;
    let isNonDecreasingStrikes = true;
    let cursor: string | null = params.startCursor ? params.startCursor.trim() || null : null;
    const seenCursors = new Set<string>(cursor ? [cursor] : []);
    let complete = false;
    const maxPages = Math.max(1, Math.min(20, params.maxPages ?? 12));
    const stopSpot = params.stopAboveStrikeSubCents ?? 0;
    const minAbove = params.minStrikesAboveSpot ?? 0;

    const isAscendingOrderConfirmed = (): boolean =>
      isNonDecreasingStrikes && distinctStrikesSeen.size >= 2;

    const canEarlyStop = (): boolean => {
      if (stopSpot <= 0 || minAbove <= 0) return false;
      if (!isAscendingOrderConfirmed()) return false;
      if (!params.optionType) {
        return (
          sawCall &&
          sawPut &&
          callStrikesAboveSpot.size >= minAbove &&
          putStrikesAboveSpot.size >= minAbove
        );
      }
      return strikesAboveSpot.size >= minAbove;
    };

    for (let page = 0; page < maxPages; page++) {
      if (signal?.aborted) {
        throw new AbortError('getOptionInstruments aborted');
      }
      const pageArgs = cursor ? { ...baseArgs, cursor } : baseArgs;
      const args = this.filterArgsBySchema('get_option_instruments', pageArgs);
      const raw = await this.callToolRaw('get_option_instruments', args, {
        lane,
        coalesceKey:
          page === 0 && !cursor
            ? `get_option_instruments:${params.chainId ?? upper}:${params.expirationDate}:${params.optionType ?? 'all'}`
            : undefined,
        idempotent: true,
        signal,
      });
      const items = extractArray(raw, ['instruments', 'option_instruments', 'results', 'data']);
      for (const inst of this.parseOptionInstrumentList(items, upper, params.chainId, params.expirationDate)) {
        // Keep sub-chain alias (e.g. SPXW loaded under SPX) aligned with the requested underlying symbol
        const normalizedInst =
          resolveIndexQuoteSymbol(inst.symbol) === upper && inst.symbol !== upper
            ? { ...inst, symbol: upper }
            : inst;
        if (!seenIds.has(normalizedInst.optionId)) {
          seenIds.add(normalizedInst.optionId);
          out.push(normalizedInst);
          if (lastStrikeSubCents > 0 && normalizedInst.strikeSubCents < lastStrikeSubCents) {
            isNonDecreasingStrikes = false;
          }
          lastStrikeSubCents = normalizedInst.strikeSubCents;
          distinctStrikesSeen.add(normalizedInst.strikeSubCents);
          if (normalizedInst.optionType === 'call') sawCall = true;
          else sawPut = true;
          if (stopSpot > 0 && normalizedInst.strikeSubCents > stopSpot) {
            strikesAboveSpot.add(normalizedInst.strikeSubCents);
            if (normalizedInst.optionType === 'call') {
              callStrikesAboveSpot.add(normalizedInst.strikeSubCents);
            } else {
              putStrikesAboveSpot.add(normalizedInst.strikeSubCents);
            }
          }
        }
      }
      const ascendingOrdered = isAscendingOrderConfirmed();
      if (!supportsCursor) {
        complete = true;
        cursor = null;
        params.onPage?.({ instruments: [...out], nextCursor: cursor, complete, ascendingOrdered });
        break;
      }
      const trimmedNext = extractNextCursor(raw);
      if (trimmedNext.length > 0 && !seenCursors.has(trimmedNext)) {
        seenCursors.add(trimmedNext);
        cursor = trimmedNext;
        params.onPage?.({ instruments: [...out], nextCursor: cursor, complete: false, ascendingOrdered });
        if (canEarlyStop()) {
          break;
        }
      } else {
        complete = true;
        cursor = null;
        params.onPage?.({ instruments: [...out], nextCursor: cursor, complete, ascendingOrdered });
        break;
      }
    }
    return { instruments: out, nextCursor: cursor, complete, ascendingOrdered: isAscendingOrderConfirmed() };
  }

  /**
   * Fetches option quotes with configurable chunking (default <=20 to preserve prior-close data,
   * or up to 50 for fast single-RTT chain loads where closes are optional).
   */
  async getOptionQuotes(
    optionIds: string[],
    lane: RequestLane = RequestLane.BACKGROUND,
    instrumentHints?: ReadonlyMap<string, OptionInstrumentInfo>,
    signal?: AbortSignal,
    maxChunkSize = 20,
  ): Promise<Map<string, OptionContractQuote>> {
    if (signal?.aborted) {
      throw new AbortError('getOptionQuotes aborted');
    }
    const unique = [...new Set(optionIds.map((id) => id.trim()).filter(Boolean))];
    const result = new Map<string, OptionContractQuote>();
    if (unique.length === 0) return result;

    const CHUNK_SIZE = Math.max(1, Math.min(50, Math.round(maxChunkSize)));
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
      chunks.push(unique.slice(i, i + CHUNK_SIZE));
    }

    const quoteSchemaProps = this.toolSchemasByName.get('get_option_quotes');
    const quoteIdsKey =
      quoteSchemaProps && 'instrument_ids' in quoteSchemaProps
        ? 'instrument_ids'
        : quoteSchemaProps && 'option_ids' in quoteSchemaProps
          ? 'option_ids'
          : 'instrument_ids';

    const fetchChunk = async (chunk: string[]): Promise<OptionContractQuote[]> => {
      if (signal?.aborted) {
        throw new AbortError('getOptionQuotes aborted');
      }
      const sortedKey = [...chunk].sort().join(',');
      const raw = await this.callToolRaw(
        'get_option_quotes',
        { [quoteIdsKey]: chunk },
        {
          lane,
          coalesceKey: `get_option_quotes:${sortedKey}`,
          idempotent: true,
          signal,
        },
      );
      const nowMs = this.clock.now();
      const unwrapped = unwrapMcpData(raw);
      const closesByOptionId = new Map<string, number>();
      if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) {
        const rawCloses = (unwrapped as Record<string, unknown>)['closes'];
        if (Array.isArray(rawCloses)) {
          for (const c of rawCloses) {
            if (!c || typeof c !== 'object') continue;
            const cr = c as Record<string, unknown>;
            const oid = extractOptionId(cr);
            const px = Math.abs(
              tryParseDecimalToSubCents((cr['price'] ?? cr['previous_close_price'] ?? 0) as string | number, 0),
            );
            if (oid && px > 0) closesByOptionId.set(oid, px);
          }
        } else if (rawCloses && typeof rawCloses === 'object') {
          for (const [k, v] of Object.entries(rawCloses as Record<string, unknown>)) {
            const pxLike = extractMoneyLike(v);
            const px = pxLike !== null ? Math.abs(tryParseDecimalToSubCents(pxLike, 0)) : 0;
            if (k && px > 0) closesByOptionId.set(k.trim(), px);
          }
        }
      }
      const items = extractArray(raw, ['quotes', 'option_quotes', 'results', 'data']);
      return items
        .map((item) => {
          const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
          const inner =
            rec && rec['quote'] && typeof rec['quote'] === 'object' && !Array.isArray(rec['quote'])
              ? (rec['quote'] as Record<string, unknown>)
              : rec;
          const oid = inner ? extractOptionId(inner, rec ? extractOptionId(rec) : '') : '';
          const parsed = normalizeOptionQuote(item, nowMs, oid ? instrumentHints?.get(oid) : undefined);
          if (parsed && parsed.priorCloseSubCents <= 0) {
            const closeSubCents = closesByOptionId.get(parsed.optionId);
            if (closeSubCents && closeSubCents > 0) {
              return { ...parsed, priorCloseSubCents: closeSubCents };
            }
          }
          return parsed;
        })
        .filter((q): q is OptionContractQuote => q !== null);
    };

    if (signal?.aborted) {
      throw new AbortError('getOptionQuotes aborted');
    }

    const responses = await Promise.all(
      chunks.map(async (chunk) => {
        if (signal?.aborted) {
          throw new AbortError('getOptionQuotes aborted');
        }
        return fetchChunk(chunk);
      }),
    );
    for (const batch of responses) {
      for (const quote of batch) {
        result.set(quote.optionId, quote);
      }
    }
    await this.enrichStaleOvernightIndexQuotes(result, unique, lane, signal);
    return result;
  }

  private readonly overnightOptionMarkCache = new Map<
    string,
    { markSubCents: number; barTsMs: number; checkedAtMs: number; verifiedAtMs: number }
  >();
  private static readonly OVERNIGHT_MARK_TTL_MS = 5_000;
  private static readonly OVERNIGHT_INTERACTIVE_MARK_TTL_MS = 1_500;
  private static readonly STALE_RTH_QUOTE_AGE_MS = 5 * 60_000;
  private static readonly MAX_OVERNIGHT_MARK_CACHE = 200;

  private extractOvernightMarksFromResults(
    results: readonly unknown[],
    minBarTsById: ReadonlyMap<string, number>,
    nowMs: number,
    strictGreater: boolean,
  ): Map<string, { markSubCents: number; barTsMs: number }> {
    const liveById = new Map<string, { markSubCents: number; barTsMs: number }>();
    for (const item of results) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const oid = extractOptionId(rec);
      if (!oid) continue;
      const bars = Array.isArray(rec['bars'])
        ? rec['bars']
        : Array.isArray(rec['data_points'])
          ? rec['data_points']
          : [];
      const floorTsMs = minBarTsById.get(oid) ?? 0;
      let bestTsMs = 0;
      let bestCloseSubCents = 0;
      let fallbackTsMs = 0;
      let fallbackCloseSubCents = 0;
      for (const rawBar of bars) {
        if (!rawBar || typeof rawBar !== 'object') continue;
        const b = rawBar as Record<string, unknown>;
        const tsMs = toTimestampMs(b['begins_at'] ?? b['timestamp'], 0);
        const closeSubCents = Math.abs(
          tryParseDecimalToSubCents(
            (b['close_price'] ?? b['close'] ?? b['mark_price'] ?? 0) as string | number,
            0,
          ),
        );
        const passesFloor = strictGreater ? tsMs > floorTsMs : tsMs >= floorTsMs;
        if (tsMs <= 0 || closeSubCents <= 0 || !passesFloor) continue;
        if (b['interpolated'] === true) {
          const barSession = String(b['session'] ?? '').trim().toLowerCase();
          const isExtendedSession =
            barSession === 'overnight' ||
            barSession === 'extended' ||
            barSession === 'curb' ||
            barSession === 'extended_hours' ||
            barSession === 'after_hours' ||
            barSession === 'pre_market';
          const isWithinWindow = nowMs - tsMs <= 30 * 60_000 && tsMs <= nowMs + 60_000;
          if (isExtendedSession && isWithinWindow && tsMs >= fallbackTsMs) {
            fallbackTsMs = tsMs;
            fallbackCloseSubCents = closeSubCents;
          }
          continue;
        }
        if (tsMs >= bestTsMs) {
          bestTsMs = tsMs;
          bestCloseSubCents = closeSubCents;
        }
      }
      const chosenCloseSubCents = bestCloseSubCents > 0 ? bestCloseSubCents : fallbackCloseSubCents;
      const chosenTsMs = bestCloseSubCents > 0 ? bestTsMs : fallbackTsMs;
      if (chosenCloseSubCents > 0 && chosenTsMs > 0) {
        liveById.set(oid, { markSubCents: chosenCloseSubCents, barTsMs: chosenTsMs });
      }
    }
    return liveById;
  }

  private setOvernightOptionMarkCache(
    optionId: string,
    markSubCents: number,
    barTsMs: number,
    fetchedAtMs: number,
  ): void {
    const existing = this.overnightOptionMarkCache.get(optionId);
    if (
      existing &&
      existing.markSubCents > 0 &&
      fetchedAtMs - existing.barTsMs <= 30 * 60_000 &&
      (markSubCents <= 0 || existing.barTsMs > barTsMs)
    ) {
      // Never poison or regress a still-valid cached overnight mark with an older or transient empty bar,
      // and NEVER advance verifiedAtMs on an unverified/empty fetch (only advance checkedAtMs cooldown).
      this.overnightOptionMarkCache.delete(optionId);
      this.overnightOptionMarkCache.set(optionId, { ...existing, checkedAtMs: fetchedAtMs });
      return;
    }
    this.overnightOptionMarkCache.delete(optionId);
    if (this.overnightOptionMarkCache.size >= OfficialRobinhoodMcpClient.MAX_OVERNIGHT_MARK_CACHE) {
      const oldestKey = this.overnightOptionMarkCache.keys().next().value;
      if (oldestKey !== undefined) this.overnightOptionMarkCache.delete(oldestKey);
    }
    this.overnightOptionMarkCache.set(optionId, {
      markSubCents,
      barTsMs,
      checkedAtMs: fetchedAtMs,
      verifiedAtMs: markSubCents > 0 ? fetchedAtMs : 0,
    });
  }

  /**
   * Direct 1-RTT overnight mark refresh for already-identified GTH index options (`overnightMarkOnly`).
   * Skips the redundant frozen `get_option_quotes` round-trip during `EXTENDED_CURB` so held/focused
   * contracts refresh in 1 MCP call at ~1.5s cadence while background ticks still poll `get_option_quotes`
   * to detect seamless transition back to live NBBO at 09:30 ET RTH open.
   */
  async refreshOvernightIndexOptionMarks(
    baseQuotes: readonly OptionContractQuote[],
    lane: RequestLane = RequestLane.INTERACTIVE,
    signal?: AbortSignal,
  ): Promise<Map<string, OptionContractQuote>> {
    const out = new Map<string, OptionContractQuote>();
    if (baseQuotes.length === 0 || signal?.aborted || !this.toolSchemasByName.has('get_option_historicals')) {
      return out;
    }

    const startNowMs = this.clock.now();
    const effectiveTtlMs =
      lane === RequestLane.BACKGROUND
        ? OfficialRobinhoodMcpClient.OVERNIGHT_MARK_TTL_MS
        : OfficialRobinhoodMcpClient.OVERNIGHT_INTERACTIVE_MARK_TTL_MS;

    const byId = new Map<string, OptionContractQuote>();
    const toFetchIds: string[] = [];

    for (const base of baseQuotes) {
      if (!base.optionId || byId.has(base.optionId)) continue;
      if (!isGthCurbEligibleSymbol(base.symbol)) continue;
      const session = getMarketSessionStatus(
        startNowMs,
        base.symbol,
        base.expirationDate,
        base.settleOnOpen,
      );
      if (session.state !== 'EXTENDED_CURB') continue;
      byId.set(base.optionId, base);

      const cached = this.overnightOptionMarkCache.get(base.optionId);
      if (cached && startNowMs - cached.checkedAtMs < effectiveTtlMs) {
        if (cached.markSubCents > 0 && cached.barTsMs >= (base.quoteUpdatedAtMs ?? 0)) {
          const updated: OptionContractQuote = {
            ...base,
            markSubCents: cached.markSubCents,
            lastTradeSubCents: cached.markSubCents,
            bidSubCents: 0,
            askSubCents: 0,
            bidSize: null,
            askSize: null,
            highFillRateBuySubCents: null,
            highFillRateSellSubCents: null,
            quoteAsOfMs: cached.verifiedAtMs > 0 ? cached.verifiedAtMs : base.quoteAsOfMs,
            quoteUpdatedAtMs: cached.barTsMs,
            overnightMarkOnly: true,
          };
          delete updated.overnightStaleRth;
          out.set(base.optionId, updated);
        }
      } else if (toFetchIds.length < 50) {
        toFetchIds.push(base.optionId);
      }
    }

    if (toFetchIds.length === 0) return out;

    const startTimeIso = new Date(startNowMs - 30 * 60_000).toISOString();
    const chunks: string[][] = [];
    for (let i = 0; i < toFetchIds.length; i += 25) {
      chunks.push(toFetchIds.slice(i, i + 25));
    }
    const settledChunks = await Promise.allSettled(
      chunks.map(async (chunk) => {
        const sortedKey = [...chunk].sort().join(',');
        const raw = await this.callToolRaw(
          'get_option_historicals',
          this.filterArgsBySchema('get_option_historicals', {
            instrument_ids: chunk,
            interval: '15second',
            bounds: '24_5',
            start_time: startTimeIso,
          }),
          {
            lane,
            coalesceKey: `get_option_historicals:gth:${sortedKey}`,
            idempotent: true,
            signal,
          },
        );
        return { chunk, items: extractArray(raw, ['results', 'historicals', 'data']) };
      }),
    );
    if (signal?.aborted) return out;

    const succeededIds: string[] = [];
    const rawItems: unknown[] = [];
    for (const res of settledChunks) {
      if (res.status === 'rejected') {
        if (res.reason instanceof AbortError) throw res.reason;
        continue;
      }
      succeededIds.push(...res.value.chunk);
      rawItems.push(...res.value.items);
    }
    if (succeededIds.length === 0) return out;

    const completedAtMs = this.clock.now();
    const minBarTsById = new Map<string, number>();
    for (const oid of succeededIds) {
      minBarTsById.set(oid, byId.get(oid)?.quoteUpdatedAtMs ?? 0);
    }
    const liveById = this.extractOvernightMarksFromResults(
      rawItems,
      minBarTsById,
      completedAtMs,
      false,
    );

    for (const oid of succeededIds) {
      const base = byId.get(oid);
      if (!base) continue;
      const hit = liveById.get(oid) ?? { markSubCents: 0, barTsMs: 0 };
      this.setOvernightOptionMarkCache(oid, hit.markSubCents, hit.barTsMs, completedAtMs);
      if (hit.markSubCents > 0 && hit.barTsMs >= (base.quoteUpdatedAtMs ?? 0)) {
        const updated: OptionContractQuote = {
          ...base,
          markSubCents: hit.markSubCents,
          lastTradeSubCents: hit.markSubCents,
          bidSubCents: 0,
          askSubCents: 0,
          bidSize: null,
          askSize: null,
          highFillRateBuySubCents: null,
          highFillRateSellSubCents: null,
          quoteAsOfMs: completedAtMs,
          quoteUpdatedAtMs: hit.barTsMs,
          overnightMarkOnly: true,
        };
        delete updated.overnightStaleRth;
        out.set(oid, updated);
      }
    }

    return out;
  }

  /**
   * Robinhood MCP's `get_option_quotes` freezes `bid_price` / `ask_price` / `mark_price` at the
   * 16:15 ET RTH close (`updated_at`) during Cboe GTH overnight (`EXTENDED_CURB`) for index options
   * like SPX / SPXW, whereas `get_option_historicals(bounds='24_5', interval='15second')` streams
   * live 15-second overnight marks. When an index quote is genuinely stale during `EXTENDED_CURB`,
   * enrich up to 50 prioritized contracts (held/focused/armed sit at the front of the batch) with
   * their latest 24/5 overnight mark (preferring non-interpolated bars over a 30-minute window,
   * falling back to interpolated bars strictly newer than the frozen RTH close when quiet OTM
   * strikes have no non-interpolated prints) and clear stale RTH NBBO / high-fill anchors.
   */
  private async enrichStaleOvernightIndexQuotes(
    quotes: Map<string, OptionContractQuote>,
    prioritizedIds: readonly string[],
    lane: RequestLane,
    signal?: AbortSignal,
  ): Promise<void> {
    if (quotes.size === 0 || signal?.aborted) return;

    const nowMs = this.clock.now();
    const effectiveOvernightTtlMs =
      lane === RequestLane.BACKGROUND
        ? OfficialRobinhoodMcpClient.OVERNIGHT_MARK_TTL_MS
        : OfficialRobinhoodMcpClient.OVERNIGHT_INTERACTIVE_MARK_TTL_MS;
    const staleCandidates: OptionContractQuote[] = [];
    const toFetchIds: string[] = [];

    const markUnenrichedStaleRth = (quote: OptionContractQuote): OptionContractQuote => ({
      ...quote,
      bidSubCents: 0,
      askSubCents: 0,
      bidSize: null,
      askSize: null,
      highFillRateBuySubCents: null,
      highFillRateSellSubCents: null,
      overnightMarkOnly: true,
      overnightStaleRth: true,
    });

    const applyOvernightMark = (
      quote: OptionContractQuote,
      markSubCents: number,
      barTsMs: number,
      verifiedAtMs: number,
    ): void => {
      const updatedAt = quote.quoteUpdatedAtMs ?? 0;
      if (markSubCents <= 0 || barTsMs <= updatedAt) return;
      const enriched: OptionContractQuote = {
        ...quote,
        markSubCents,
        lastTradeSubCents: markSubCents,
        bidSubCents: 0,
        askSubCents: 0,
        bidSize: null,
        askSize: null,
        highFillRateBuySubCents: null,
        highFillRateSellSubCents: null,
        quoteAsOfMs: verifiedAtMs > 0 ? verifiedAtMs : quote.quoteAsOfMs,
        quoteUpdatedAtMs: barTsMs,
        overnightMarkOnly: true,
      };
      delete enriched.overnightStaleRth;
      quotes.set(quote.optionId, enriched);
    };

    const orderedIds: string[] = [];
    const seenOrdered = new Set<string>();
    for (const oid of prioritizedIds) {
      if (!seenOrdered.has(oid)) {
        seenOrdered.add(oid);
        orderedIds.push(oid);
      }
    }
    for (const oid of quotes.keys()) {
      if (!seenOrdered.has(oid)) {
        seenOrdered.add(oid);
        orderedIds.push(oid);
      }
    }

    const canFetchHistoricals = this.toolSchemasByName.has('get_option_historicals');

    for (const oid of orderedIds) {
      const quote = quotes.get(oid);
      if (!quote) continue;
      if (!isGthCurbEligibleSymbol(quote.symbol)) continue;
      const updatedAt = quote.quoteUpdatedAtMs;
      if (updatedAt == null || updatedAt <= 0) continue;
      if (nowMs - updatedAt <= OfficialRobinhoodMcpClient.STALE_RTH_QUOTE_AGE_MS) continue;
      const session = getMarketSessionStatus(
        nowMs,
        quote.symbol,
        quote.expirationDate,
        quote.settleOnOpen,
      );
      if (session.state !== 'EXTENDED_CURB') continue;

      // Unconditionally clear stale RTH NBBO and mark as unenriched overnight stale RTH FIRST
      // so contracts past the 50-ID cap or failed historical fetches never leak stale RTH quotes.
      const markedStale = markUnenrichedStaleRth(quote);
      quotes.set(quote.optionId, markedStale);
      staleCandidates.push(markedStale);

      const cached = this.overnightOptionMarkCache.get(quote.optionId);
      if (cached && nowMs - cached.checkedAtMs < effectiveOvernightTtlMs) {
        applyOvernightMark(markedStale, cached.markSubCents, cached.barTsMs, cached.verifiedAtMs);
      } else if (canFetchHistoricals && toFetchIds.length < 50) {
        toFetchIds.push(quote.optionId);
      }
    }

    if (staleCandidates.length === 0 || toFetchIds.length === 0 || !canFetchHistoricals) return;

    try {
      const startTimeIso = new Date(nowMs - 30 * 60_000).toISOString();
      const chunks: string[][] = [];
      for (let i = 0; i < toFetchIds.length; i += 25) {
        chunks.push(toFetchIds.slice(i, i + 25));
      }
      const chunkResults = await Promise.all(
        chunks.map(async (chunk) => {
          const sortedKey = [...chunk].sort().join(',');
          const raw = await this.callToolRaw(
            'get_option_historicals',
            this.filterArgsBySchema('get_option_historicals', {
              instrument_ids: chunk,
              interval: '15second',
              bounds: '24_5',
              start_time: startTimeIso,
            }),
            {
              lane,
              coalesceKey: `get_option_historicals:gth:${sortedKey}`,
              idempotent: true,
              signal,
            },
          );
          return extractArray(raw, ['results', 'historicals', 'data']);
        }),
      );
      if (signal?.aborted) return;

      const minBarTsById = new Map<string, number>();
      for (const oid of toFetchIds) {
        minBarTsById.set(oid, quotes.get(oid)?.quoteUpdatedAtMs ?? 0);
      }
      const liveById = this.extractOvernightMarksFromResults(
        chunkResults.flat(),
        minBarTsById,
        nowMs,
        true,
      );

      const completedAtMs = this.clock.now();
      for (const oid of toFetchIds) {
        const hit = liveById.get(oid) ?? { markSubCents: 0, barTsMs: 0 };
        this.setOvernightOptionMarkCache(oid, hit.markSubCents, hit.barTsMs, completedAtMs);
        const quote = quotes.get(oid);
        if (quote && hit.markSubCents > 0) {
          applyOvernightMark(quote, hit.markSubCents, hit.barTsMs, completedAtMs);
        }
      }
    } catch (err) {
      if (err instanceof AbortError) throw err;
      // Non-fatal fallback: keep base get_option_quotes payload if 24/5 historicals fail transiently
    }
  }

  private extractIndexSymbolsFromError(err: unknown, candidates: string[]): string[] {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/market index|get_index_(?:quotes|historicals)/i.test(msg)) return [];
    const candidateSet = new Set(candidates.map((c) => c.trim().toUpperCase()));
    const found = new Set<string>();
    const callMatch = /get_index_(?:quotes|historicals)[^[]*\[([^\]]+)\]/i.exec(msg);
    if (callMatch?.[1]) {
      for (const m of callMatch[1].matchAll(/["']([A-Z0-9.\-^]+)["']/gi)) {
        const sym = m[1]?.trim().toUpperCase();
        if (sym && candidateSet.has(sym)) {
          found.add(sym);
        }
      }
    }
    if (found.size === 0 && /market index/i.test(msg)) {
      for (const m of msg.matchAll(/["']([A-Z0-9.\-^]+)["']/gi)) {
        const sym = m[1]?.trim().toUpperCase();
        if (sym && candidateSet.has(sym)) {
          found.add(sym);
        }
      }
      if (found.size === 0 && candidates.length === 1) {
        const only = candidates[0]?.trim().toUpperCase();
        if (only) found.add(only);
      }
    }
    return [...found];
  }

  private readonly unknownEquitySymbolsUntil = new Map<string, number>();
  private static readonly UNKNOWN_EQUITY_TTL_MS = 10 * 60_000;
  private static readonly MAX_UNKNOWN_EQUITY_CACHE = 500;

  private markUnknownEquitySymbol(sym: string, until: number, nowMs: number): void {
    this.unknownEquitySymbolsUntil.delete(sym);
    if (this.unknownEquitySymbolsUntil.size >= OfficialRobinhoodMcpClient.MAX_UNKNOWN_EQUITY_CACHE) {
      for (const [k, exp] of this.unknownEquitySymbolsUntil.entries()) {
        if (nowMs >= exp) this.unknownEquitySymbolsUntil.delete(k);
      }
      while (this.unknownEquitySymbolsUntil.size >= OfficialRobinhoodMcpClient.MAX_UNKNOWN_EQUITY_CACHE) {
        const oldestKey = this.unknownEquitySymbolsUntil.keys().next().value;
        if (oldestKey === undefined) break;
        this.unknownEquitySymbolsUntil.delete(oldestKey);
      }
    }
    this.unknownEquitySymbolsUntil.set(sym, until);
  }

  private extractBadSymbolsFromError(err: unknown, candidates: string[]): string[] {
    const msg = err instanceof Error ? err.message : String(err);
    const candidateSet = new Set(candidates.map((c) => c.trim().toUpperCase()));
    const found = new Set<string>();
    const missingMatch = /missing_instruments[^[\]]*\[([^\]]+)\]/i.exec(msg);
    if (missingMatch?.[1]) {
      for (const m of missingMatch[1].matchAll(/["']([A-Z0-9.\-^]+)["']/gi)) {
        const sym = m[1]?.trim().toUpperCase();
        if (sym && candidateSet.has(sym)) {
          found.add(sym);
        }
      }
    }
    return [...found];
  }

  private isConfirmedUnknownSymbolError(err: unknown): boolean {
    return isConfirmedUnknownSymbolError(err);
  }

  private async runSettledBranches(branches: Array<Promise<void>>): Promise<void> {
    if (branches.length === 0) return;
    const settled = await Promise.allSettled(branches);
    const rejections = settled
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => r.reason);
    if (rejections.length === 0) return;
    for (const reason of rejections) {
      if (
        reason instanceof AbortError ||
        reason instanceof AuthRequiredError ||
        reason instanceof RateLimitError
      ) {
        throw reason;
      }
    }
    if (rejections.length === settled.length) {
      throw rejections[0];
    }
  }

  private async resolveIndexIds(
    symbols: string[],
    lane: RequestLane,
    signal?: AbortSignal,
  ): Promise<void> {
    const unique = [...new Set(symbols.map((s) => resolveIndexQuoteSymbol(s)).filter(Boolean))];
    const missingIds = unique.filter((sym) => !this.indexIdBySymbol.has(sym));
    if (missingIds.length === 0 || !this.hasTool('get_indexes')) return;
    const idxProps = this.toolSchemasByName.get('get_indexes');
    const symbolsArg: string | string[] = schemaAcceptsArray(idxProps?.['symbols'])
      ? missingIds
      : missingIds.join(',');
    const idxArgs = this.filterArgsBySchema('get_indexes', { symbols: symbolsArg });
    const rawIdx = await this.callToolRaw('get_indexes', idxArgs, {
      lane,
      coalesceKey: `get_indexes:${[...missingIds].sort().join(',')}`,
      idempotent: true,
      signal,
    });
    const idxItems = extractArray(rawIdx, ['indexes', 'results', 'data']);
    for (const entry of idxItems) {
      if (!entry || typeof entry !== 'object') continue;
      const r = entry as Record<string, unknown>;
      const sym = String(r['symbol'] ?? '').trim().toUpperCase();
      const id = String(r['instrument_id'] ?? r['id'] ?? r['index_id'] ?? r['indexId'] ?? '').trim();
      if (sym && id) {
        this.indexIdBySymbol.set(sym, id);
      }
    }
  }

  async getEquityQuotes(
    symbols: string[],
    lane: RequestLane = RequestLane.BACKGROUND,
    signal?: AbortSignal,
  ): Promise<Map<string, EquityQuoteInfo>> {
    const unique = [...new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))];
    const out = new Map<string, EquityQuoteInfo>();
    if (unique.length === 0) return out;

    const indexReqs = this.hasTool('get_index_quotes')
      ? unique.filter((s) => this.knownIndexSymbols.has(s))
      : [];
    const equityReqs = unique.filter((s) => !indexReqs.includes(s));

    const fetchIndexIntoOut = async (requestedSyms: string[], confirmKnown = false): Promise<void> => {
      if (requestedSyms.length === 0 || !this.hasTool('get_index_quotes')) return;
      const canonicalByReq = new Map<string, string>();
      const canonicalList: string[] = [];
      for (const reqSym of requestedSyms) {
        const canon = resolveIndexQuoteSymbol(reqSym);
        canonicalByReq.set(reqSym, canon);
        if (!canonicalList.includes(canon)) canonicalList.push(canon);
      }
      const pulses = await this.getIndexQuotes(canonicalList, lane, signal);
      const nowMs = this.clock.now();
      const byCanon = new Map(pulses.map((p) => [p.symbol.toUpperCase(), p]));
      for (const [reqSym, canon] of canonicalByReq.entries()) {
        const pulse = byCanon.get(canon);
        if (!pulse || pulse.priceSubCents <= 0) continue;
        if (confirmKnown) {
          this.knownIndexSymbols.add(reqSym);
          this.knownIndexSymbols.add(canon);
        }
        const info: EquityQuoteInfo = {
          symbol: reqSym,
          lastPriceSubCents: pulse.priceSubCents,
          regPriceSubCents: pulse.priceSubCents,
          bidSubCents: pulse.priceSubCents,
          askSubCents: pulse.priceSubCents,
          priorCloseSubCents: pulse.prevCloseSubCents > 0 ? pulse.prevCloseSubCents : pulse.priceSubCents,
          changePct: pulse.changePct,
          regChangePct: pulse.changePct,
          sessionLabel: 'RTH',
          sparkline: [],
          quoteAsOfMs: nowMs,
          lastTradeAtMs: pulse.updatedAtMs ?? 0,
        };
        out.set(reqSym, info);
        this.unknownEquitySymbolsUntil.delete(reqSym);
        if (canon !== reqSym && !out.has(canon)) {
          out.set(canon, { ...info, symbol: canon });
          this.unknownEquitySymbolsUntil.delete(canon);
        }
      }
    };

    const fetchEquitiesIntoOut = async (rawEqSyms: string[], allowIndexFallback: boolean): Promise<void> => {
      if (rawEqSyms.length === 0) return;
      const nowBeforeFetch = this.clock.now();
      // For multi-symbol batches, skip recently confirmed bad symbols (10m negative cache) so one bad
      // ticker never slows down background polling; single-symbol explicit lookups still probe live.
      const eqSyms =
        rawEqSyms.length > 1
          ? rawEqSyms.filter((s) => {
              const until = this.unknownEquitySymbolsUntil.get(s);
              if (until !== undefined && nowBeforeFetch < until) return false;
              if (until !== undefined) this.unknownEquitySymbolsUntil.delete(s);
              return true;
            })
          : rawEqSyms;
      if (eqSyms.length === 0) return;
      // Robinhood's get_equity_quotes omits `closes` when symbols.length > 20; chunk cleanly.
      if (eqSyms.length > 20) {
        const eqChunks: Array<Promise<void>> = [];
        for (let i = 0; i < eqSyms.length; i += 20) {
          eqChunks.push(fetchEquitiesIntoOut(eqSyms.slice(i, i + 20), allowIndexFallback));
        }
        await this.runSettledBranches(eqChunks);
        return;
      }
      let raw: unknown;
      try {
        raw = await this.callToolRaw(
          'get_equity_quotes',
          { symbols: eqSyms },
          {
            lane,
            coalesceKey: `get_equity_quotes:${[...eqSyms].sort().join(',')}`,
            idempotent: true,
            signal,
          },
        );
      } catch (err) {
        if (allowIndexFallback && this.hasTool('get_index_quotes')) {
          const discoveredIdx = this.extractIndexSymbolsFromError(err, eqSyms);
          if (discoveredIdx.length > 0) {
            const discoveredSet = new Set(discoveredIdx);
            const remainingEq = eqSyms.filter((s) => !discoveredSet.has(s));
            const fallbackBranches: Array<Promise<void>> = [fetchIndexIntoOut(discoveredIdx, true)];
            if (remainingEq.length > 0) {
              fallbackBranches.push(fetchEquitiesIntoOut(remainingEq, false));
            }
            await this.runSettledBranches(fallbackBranches);
            return;
          }
        }
        if (this.isConfirmedUnknownSymbolError(err)) {
          const nowMs = this.clock.now();
          const until = nowMs + OfficialRobinhoodMcpClient.UNKNOWN_EQUITY_TTL_MS;
          if (eqSyms.length === 1) {
            this.markUnknownEquitySymbol(eqSyms[0]!, until, nowMs);
            throw err;
          }
          const namedBad = this.extractBadSymbolsFromError(err, eqSyms);
          if (namedBad.length > 0 && namedBad.length < eqSyms.length) {
            for (const b of namedBad) {
              this.markUnknownEquitySymbol(b, until, nowMs);
            }
            const badSet = new Set(namedBad);
            const remaining = eqSyms.filter((s) => !badSet.has(s));
            if (remaining.length > 0) {
              await fetchEquitiesIntoOut(remaining, allowIndexFallback);
            }
            return;
          }
          // Isolate unknown symbol(s) via binary bisection (O(log N) vs N-way fanout)
          const mid = Math.ceil(eqSyms.length / 2);
          const left = eqSyms.slice(0, mid);
          const right = eqSyms.slice(mid);
          await this.runSettledBranches([
            fetchEquitiesIntoOut(left, allowIndexFallback),
            fetchEquitiesIntoOut(right, allowIndexFallback),
          ]);
          return;
        }
        throw err;
      }

      const nowMs = this.clock.now();
      const items = extractArray(raw, ['quotes', 'equity_quotes', 'results', 'data']);
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const outer = item as Record<string, unknown>;
        const r =
          outer['quote'] && typeof outer['quote'] === 'object' && !Array.isArray(outer['quote'])
            ? (outer['quote'] as Record<string, unknown>)
            : outer;
        const closeObj =
          outer['close'] && typeof outer['close'] === 'object' && !Array.isArray(outer['close'])
            ? (outer['close'] as Record<string, unknown>)
            : null;
        const symbol = String(outer['symbol'] ?? r['symbol'] ?? '').trim().toUpperCase();
        if (!symbol) continue;
        this.unknownEquitySymbolsUntil.delete(symbol);

        // Pick whichever of regular vs extended/24-hour trade price has the more recent REAL trade timestamp
        const regPriceSubCents = Math.abs(
          tryParseDecimalToSubCents((r['last_trade_price'] ?? r['price'] ?? 0) as string | number, 0),
        );
        const nonRegPriceSubCents = Math.abs(
          tryParseDecimalToSubCents(
            (r['last_non_reg_trade_price'] ?? r['last_extended_hours_trade_price'] ?? 0) as string | number,
            0,
          ),
        );
        const regTsMs = toTimestampMs(r['venue_last_trade_time'] ?? r['last_trade_time'], 0);
        const nonRegTsMs = toTimestampMs(
          r['venue_last_non_reg_trade_time'] ??
            r['last_extended_hours_trade_time'] ??
            r['extended_hours_trade_time'],
          0,
        );
        const sessionState = getMarketSessionStatus(nowMs, symbol).state;
        const isRegularHours = sessionState === 'REGULAR_OPEN' || sessionState === 'EARLY_CLOSE_SOON';
        const preferNonRegWithoutTs =
          regTsMs === 0 && nonRegTsMs === 0 && !isRegularHours && is24HourMarketOpen(nowMs);
        const useNonReg =
          nonRegPriceSubCents > 0 &&
          (regPriceSubCents <= 0 || nonRegTsMs > regTsMs || preferNonRegWithoutTs);
        const lastPriceSubCents = useNonReg
          ? nonRegPriceSubCents
          : regPriceSubCents > 0
            ? regPriceSubCents
            : nonRegPriceSubCents;
        const lastTradeAtMs = useNonReg ? nonRegTsMs : regPriceSubCents > 0 ? regTsMs : nonRegTsMs;

        const rawBidSubCents = Math.abs(
          tryParseDecimalToSubCents((r['bid_price'] ?? r['bid'] ?? 0) as string | number, 0),
        );
        const rawAskSubCents = Math.abs(
          tryParseDecimalToSubCents((r['ask_price'] ?? r['ask'] ?? 0) as string | number, 0),
        );
        const bidSubCents = rawBidSubCents > 0 ? rawBidSubCents : lastPriceSubCents;
        const askSubCents = rawAskSubCents > 0 ? rawAskSubCents : lastPriceSubCents;
        const rawPriorCloseSubCents = Math.abs(
          tryParseDecimalToSubCents(
            (r['adjusted_previous_close'] ??
              r['previous_close'] ??
              closeObj?.['price'] ??
              0) as string | number,
            0,
          ),
        );
        const priorCloseSubCents = rawPriorCloseSubCents > 0 ? rawPriorCloseSubCents : lastPriceSubCents;
        const changePct =
          priorCloseSubCents > 0
            ? Number((((lastPriceSubCents - priorCloseSubCents) / priorCloseSubCents) * 100).toFixed(2))
            : 0;
        const resolvedRegSubCents = regPriceSubCents > 0 ? regPriceSubCents : lastPriceSubCents;
        const regChangePct =
          priorCloseSubCents > 0
            ? Number((((resolvedRegSubCents - priorCloseSubCents) / priorCloseSubCents) * 100).toFixed(2))
            : 0;
        const eqSessionState = getEquityMarketSessionStatus(nowMs).state;
        const isEqRth =
          eqSessionState === 'REGULAR_OPEN' || eqSessionState === 'EARLY_CLOSE_SOON';
        const sessionLabel: 'RTH' | 'PM' | 'AH' | '24H' =
          eqSessionState === 'PRE_MARKET'
            ? 'PM'
            : eqSessionState === 'AFTER_HOURS'
              ? 'AH'
              : eqSessionState === 'OVERNIGHT_24H'
                ? '24H'
                : eqSessionState === 'CLOSED' &&
                    nonRegPriceSubCents > 0 &&
                    nonRegPriceSubCents !== resolvedRegSubCents
                  ? 'AH'
                  : 'RTH';
        const hasExtMove =
          !isEqRth &&
          nonRegPriceSubCents > 0 &&
          (useNonReg ||
            (regTsMs === 0 && nonRegTsMs === 0 && nonRegPriceSubCents !== resolvedRegSubCents));
        const extBaseSubCents =
          sessionLabel === 'PM'
            ? priorCloseSubCents
            : resolvedRegSubCents > 0
              ? resolvedRegSubCents
              : priorCloseSubCents;
        const extPriceSubCents = hasExtMove ? nonRegPriceSubCents : undefined;
        const extChangePct =
          hasExtMove && extBaseSubCents > 0
            ? Number((((nonRegPriceSubCents - extBaseSubCents) / extBaseSubCents) * 100).toFixed(2))
            : undefined;
        const rawSpark = r['sparkline'];
        const sparkline = Array.isArray(rawSpark)
          ? rawSpark.map((n) => Number(n)).filter((n) => Number.isFinite(n))
          : [];
        out.set(symbol, {
          symbol,
          lastPriceSubCents,
          regPriceSubCents: resolvedRegSubCents,
          bidSubCents,
          askSubCents,
          priorCloseSubCents,
          changePct,
          regChangePct,
          ...(extPriceSubCents !== undefined ? { extPriceSubCents } : {}),
          ...(extChangePct !== undefined ? { extChangePct } : {}),
          sessionLabel,
          sparkline,
          quoteAsOfMs: nowMs,
          lastTradeAtMs,
        });
      }
    };

    const branches: Array<Promise<void>> = [];
    if (indexReqs.length > 0) branches.push(fetchIndexIntoOut(indexReqs));
    if (equityReqs.length > 0) branches.push(fetchEquitiesIntoOut(equityReqs, true));
    await this.runSettledBranches(branches);
    return out;
  }

  /**
   * Computes a start_time for `get_index_historicals` that stays safely under Robinhood's
   * 1,500-interval wall-clock cap (which counts nights & weekends).
   */
  private computeIndexHistoricalStartIso(nowMs: number, interval: ChartInterval): string {
    const lookbackMs: Record<ChartInterval, number> = {
      '15second': 5 * 3_600_000,       // 1,200 intervals
      '30second': 11 * 3_600_000,      // 1,320 intervals
      minute: 23 * 3_600_000,          // 1,380 intervals
      '5minute': 4 * 86_400_000,       // 1,152 intervals
      '10minute': 9 * 86_400_000,      // 1,296 intervals
      '15minute': 4 * 86_400_000,      // fetched as 5minute (1,152 intervals) and combined 3:1
      '30minute': 28 * 86_400_000,     // 1,344 intervals
      hour: 55 * 86_400_000,           // 1,320 intervals
      '4hour': 120 * 86_400_000,       // 720 intervals
      day: 220 * 86_400_000,           // 220 intervals
      week: 1095 * 86_400_000,         // ~156 intervals
      month: 3650 * 86_400_000,        // ~122 intervals
    };
    const startMs = nowMs - lookbackMs[interval];
    if (interval === '15minute') {
      return new Date(Math.floor(startMs / 900_000) * 900_000).toISOString();
    }
    return floorIsoToMinute(startMs);
  }

  async getIndexHistoricals(
    params: {
      symbols: string[];
      interval: ChartInterval;
      bounds?: ChartBounds | '24_5';
      startTimeIso?: string;
      endTimeIso?: string;
    },
    lane: RequestLane = RequestLane.INTERACTIVE,
  ): Promise<Map<string, SymbolCandles>> {
    const out = new Map<string, SymbolCandles>();
    const requested = [...new Set(params.symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))].slice(0, 10);
    if (requested.length === 0 || !this.hasTool('get_index_historicals')) return out;

    const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
    const canonicalByReq = new Map<string, string>();
    const canonicals: string[] = [];
    for (const sym of requested) {
      const canon = resolveIndexQuoteSymbol(sym);
      canonicalByReq.set(sym, canon);
      if (!canonicals.includes(canon)) canonicals.push(canon);
    }

    await this.resolveIndexIds(canonicals, safeLane);
    const idToCanon = new Map<string, string>();
    const ids: string[] = [];
    for (const canon of canonicals) {
      const id = this.indexIdBySymbol.get(canon);
      if (id) {
        ids.push(id);
        idToCanon.set(id, canon);
      }
    }
    if (ids.length === 0) return out;

    const wants15Min = params.interval === '15minute';
    const upstreamInterval = wants15Min ? '5minute' : params.interval;
    const nowMs = this.clock.now();
    // Only anchor intraday queries to the most recent regular session close outside RTH:
    // for interday (`day`/`week`/`month`) bars, Robinhood rounds end_time down to UTC boundary, which would drop the latest completed bar!
    const isInterday =
      params.interval === 'day' || params.interval === 'week' || params.interval === 'month';
    const isOutsideRthIntraday =
      !params.startTimeIso && !params.endTimeIso && !isInterday && getMarketSessionStatus(nowMs).state === 'CLOSED';
    const anchorEndMs = params.endTimeIso
      ? Date.parse(params.endTimeIso) || nowMs
      : isOutsideRthIntraday
        ? getMostRecentRegularSessionCloseMs(nowMs)
        : nowMs;
    const endTimeIso = params.endTimeIso
      ? wants15Min
        ? ceilIsoTo15Minute(params.endTimeIso, nowMs)
        : floorIsoToMinute(params.endTimeIso)
      : isOutsideRthIntraday
        ? wants15Min
          ? floorIsoTo15Minute(anchorEndMs)
          : floorIsoToMinute(anchorEndMs)
        : undefined;
    let startTimeIso = params.startTimeIso
      ? wants15Min
        ? floorIsoTo15Minute(params.startTimeIso)
        : floorIsoToMinute(params.startTimeIso)
      : this.computeIndexHistoricalStartIso(anchorEndMs, params.interval);
    if (wants15Min && endTimeIso) {
      const startMs = Date.parse(startTimeIso);
      const endMs = Date.parse(endTimeIso);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && startMs >= endMs) {
        startTimeIso = floorIsoTo15Minute(endMs - 900_000);
      }
    }

    const args = this.filterArgsBySchema('get_index_historicals', {
      instrument_ids: ids,
      start_time: startTimeIso,
      ...(endTimeIso ? { end_time: endTimeIso } : {}),
      interval: upstreamInterval,
    });
    const raw = await this.callToolRaw('get_index_historicals', args, {
      lane: safeLane,
      coalesceKey: `get_index_historicals:${[...ids].sort().join(',')}:${upstreamInterval}:${startTimeIso}:${endTimeIso ?? 'now'}`,
      idempotent: true,
    });

    const asOfMs = this.clock.now();
    const bounds = (params.bounds ?? 'regular') as ChartBounds;
    const items = extractArray(raw, ['results', 'historicals', 'indexes', 'data']);
    const MAX_BARS = 5_000;
    const byCanon = new Map<string, SymbolCandles>();

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const rawSym = String(r['symbol'] ?? '').trim().toUpperCase();
      const rawId = String(r['instrument_id'] ?? r['id'] ?? r['index_id'] ?? r['indexId'] ?? '').trim();
      const canon = rawSym || (rawId ? (idToCanon.get(rawId) ?? '') : '');
      if (!canon) continue;

      const rawBars = r['bars'] ?? r['data_points'] ?? r['historicals'] ?? r['candles'];
      if (!Array.isArray(rawBars)) continue;

      const nonInterp = new Map<number, CandleBar>();
      const allBars = new Map<number, CandleBar>();
      for (const rawBar of rawBars) {
        if (!rawBar || typeof rawBar !== 'object') continue;
        const b = rawBar as Record<string, unknown>;
        const rawTs = b['begins_at'] ?? b['timestamp'] ?? b['time'] ?? b['timeSec'];
        let timeSec = 0;
        if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
          timeSec = rawTs < 10_000_000_000 ? Math.floor(rawTs) : Math.floor(rawTs / 1000);
        } else if (typeof rawTs === 'string' && rawTs.trim() !== '') {
          const parsedMs = Date.parse(rawTs);
          if (Number.isFinite(parsedMs)) {
            timeSec = Math.floor(parsedMs / 1000);
          } else {
            const asNum = Number(rawTs);
            if (Number.isFinite(asNum)) {
              timeSec = asNum < 10_000_000_000 ? Math.floor(asNum) : Math.floor(asNum / 1000);
            }
          }
        }
        const open = toNumber(b['open_value'] ?? b['open_price'] ?? b['open'], 0);
        const high = toNumber(b['high_value'] ?? b['high_price'] ?? b['high'], 0);
        const low = toNumber(b['low_value'] ?? b['low_price'] ?? b['low'], 0);
        const close = toNumber(b['close_value'] ?? b['close_price'] ?? b['close'], 0);
        const volume = Math.max(0, toNumber(b['volume'], 0));
        if (!Number.isInteger(timeSec) || timeSec <= 0 || open <= 0 || high <= 0 || low <= 0 || close <= 0) {
          continue;
        }
        const bar: CandleBar = {
          timeSec,
          open,
          high: Math.max(high, open, close),
          low: Math.min(low, open, close),
          close,
          volume,
        };
        allBars.set(timeSec, bar);
        if (b['interpolated'] !== true) {
          nonInterp.set(timeSec, bar);
        }
      }

      const chosenMap = nonInterp.size > 0 ? nonInterp : allBars;
      let sorted = [...chosenMap.values()].sort((a, b) => a.timeSec - b.timeSec);
      if (wants15Min && sorted.length > 0) {
        if (endTimeIso) {
          const endBoundarySec = Math.floor(Date.parse(endTimeIso) / 1000);
          if (Number.isFinite(endBoundarySec)) {
            sorted = sorted.filter((bar) => bar.timeSec < endBoundarySec);
          }
        }
        sorted = aggregateFiveMinuteBarsTo15Minute(sorted);
      }

      const bars = sorted.length > MAX_BARS ? sorted.slice(-MAX_BARS) : sorted;
      byCanon.set(canon, {
        symbol: canon,
        interval: params.interval,
        bounds,
        bars,
        asOfMs,
      });
    }

    for (const [reqSym, canon] of canonicalByReq.entries()) {
      const series = byCanon.get(canon);
      if (series) {
        out.set(reqSym, { ...series, symbol: reqSym });
      }
    }
    return out;
  }

  /**
   * Fetches historical OHLCV candles for up to 20 symbols in ONE single batch MCP call
   * (transparently routing market index symbols such as SPX/NDX/VIX/RUT through get_index_historicals).
   * Always schedules on INTERACTIVE or BACKGROUND (never preempts Lane 0 urgent trading orders),
   * deduplicates & sorts timestamps strictly ascending, and caps each symbol to the latest 240 bars.
   */
  async getEquityHistoricals(
    params: {
      symbols: string[];
      interval: ChartInterval;
      bounds?: ChartBounds | '24_5';
      startTimeIso?: string;
      endTimeIso?: string;
    },
    lane: RequestLane = RequestLane.INTERACTIVE,
  ): Promise<Map<string, SymbolCandles>> {
    const unique = [...new Set(params.symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))].slice(0, 20);
    const out = new Map<string, SymbolCandles>();
    if (unique.length === 0) return out;

    if (!this.client) {
      await this.connect();
    }

    const indexSyms = this.hasTool('get_index_historicals')
      ? unique.filter((s) => this.knownIndexSymbols.has(s))
      : [];
    const eqSyms = unique.filter((s) => !indexSyms.includes(s));

    const fetchIndexesIntoOut = async (
      requestedIdxSyms: string[],
      confirmKnown = false,
    ): Promise<void> => {
      if (requestedIdxSyms.length === 0 || !this.hasTool('get_index_historicals')) return;
      if (confirmKnown) {
        for (const sym of requestedIdxSyms) {
          this.knownIndexSymbols.add(sym);
          this.knownIndexSymbols.add(resolveIndexQuoteSymbol(sym));
        }
      }
      // When dynamically falling back from an equity query, an equity-sized startTimeIso can
      // exceed Robinhood's stricter 1,500-interval index cap; clamp or let getIndexHistoricals compute it.
      let indexStartTimeIso = params.startTimeIso;
      if (confirmKnown && params.startTimeIso) {
        if (!params.endTimeIso) {
          indexStartTimeIso = undefined;
        } else {
          const endMs = Date.parse(params.endTimeIso) || this.clock.now();
          const capStartIso = this.computeIndexHistoricalStartIso(endMs, params.interval);
          const reqStartMs = Date.parse(params.startTimeIso);
          const capStartMs = Date.parse(capStartIso);
          if (Number.isFinite(reqStartMs) && Number.isFinite(capStartMs) && reqStartMs < capStartMs) {
            indexStartTimeIso = capStartIso;
          }
        }
      }
      const idxMap = await this.getIndexHistoricals(
        {
          symbols: requestedIdxSyms,
          interval: params.interval,
          bounds: params.bounds,
          startTimeIso: indexStartTimeIso,
          endTimeIso: params.endTimeIso,
        },
        lane,
      );
      for (const [sym, series] of idxMap.entries()) {
        this.unknownEquitySymbolsUntil.delete(sym);
        out.set(sym, series);
      }
    };

    const fetchEquitiesIntoOut = async (
      rawEqSyms: string[],
      allowIndexFallback: boolean,
    ): Promise<void> => {
      if (rawEqSyms.length === 0) return;
      if (this.capabilities && !this.capabilities.hasEquityHistoricals) return;

      const nowBeforeFetch = this.clock.now();
      // For multi-symbol batches, skip recently confirmed bad symbols (10m negative cache)
      // so one bad ticker never fails or slows down a batch; single-symbol lookups still probe live.
      const batchEqSyms =
        rawEqSyms.length > 1
          ? rawEqSyms.filter((s) => {
              const until = this.unknownEquitySymbolsUntil.get(s);
              if (until !== undefined && nowBeforeFetch < until) return false;
              if (until !== undefined) this.unknownEquitySymbolsUntil.delete(s);
              return true;
            })
          : rawEqSyms;
      if (batchEqSyms.length === 0) return;

      const bounds = (params.bounds ?? 'regular') as ChartBounds;
      const wants15Min = params.interval === '15minute';
      const upstreamInterval: ChartInterval = wants15Min ? '5minute' : params.interval;
      const nowMs = this.clock.now();
      const closedSessionAnchorMs =
        !params.startTimeIso && !params.endTimeIso
          ? getEquityHistoryAnchorEndMs(nowMs, params.interval, bounds)
          : nowMs;
      const isClosedSessionAnchored = closedSessionAnchorMs < nowMs;
      const endTimeIso = params.endTimeIso
        ? wants15Min
          ? ceilIsoTo15Minute(params.endTimeIso, nowMs)
          : floorIsoToMinute(params.endTimeIso)
        : isClosedSessionAnchored
          ? wants15Min
            ? floorIsoTo15Minute(closedSessionAnchorMs)
            : floorIsoToMinute(closedSessionAnchorMs)
          : undefined;
      const anchorEndMs = endTimeIso ? Date.parse(endTimeIso) || closedSessionAnchorMs : nowMs;
      let startTimeIso = params.startTimeIso
        ? wants15Min
          ? floorIsoTo15Minute(params.startTimeIso)
          : floorIsoToMinute(params.startTimeIso)
        : computeHistoricalStartIso(anchorEndMs, params.interval, bounds);
      if (wants15Min && endTimeIso) {
        const startMs = Date.parse(startTimeIso);
        const endMs = Date.parse(endTimeIso);
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && startMs >= endMs) {
          startTimeIso = floorIsoTo15Minute(endMs - 900_000);
        }
      }

      const rawArgs: Record<string, unknown> = {
        symbols: batchEqSyms,
        start_time: startTimeIso,
        ...(endTimeIso ? { end_time: endTimeIso } : {}),
        interval: upstreamInterval,
        bounds,
      };
      const args = this.filterArgsBySchema('get_equity_historicals', rawArgs);
      const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
      const sortedKey = [...batchEqSyms].sort().join(',');

      let raw: unknown;
      try {
        raw = await this.callToolRaw('get_equity_historicals', args, {
          lane: safeLane,
          coalesceKey: `get_equity_historicals:${sortedKey}:${upstreamInterval}:${bounds}:${startTimeIso}:${endTimeIso ?? 'now'}`,
          idempotent: true,
        });
      } catch (err) {
        if (allowIndexFallback && this.hasTool('get_index_historicals')) {
          const discoveredIdx = this.extractIndexSymbolsFromError(err, batchEqSyms);
          if (discoveredIdx.length > 0) {
            const discoveredSet = new Set(discoveredIdx);
            const remainingEq = batchEqSyms.filter((s) => !discoveredSet.has(s));
            const fallbackBranches: Array<Promise<void>> = [
              fetchIndexesIntoOut(discoveredIdx, true),
            ];
            if (remainingEq.length > 0) {
              fallbackBranches.push(fetchEquitiesIntoOut(remainingEq, false));
            }
            await this.runSettledBranches(fallbackBranches);
            return;
          }
        }
        if (this.isConfirmedUnknownSymbolError(err)) {
          const failNowMs = this.clock.now();
          const until = failNowMs + OfficialRobinhoodMcpClient.UNKNOWN_EQUITY_TTL_MS;
          if (batchEqSyms.length === 1) {
            this.markUnknownEquitySymbol(batchEqSyms[0]!, until, failNowMs);
            throw err;
          }
          const namedBad = this.extractBadSymbolsFromError(err, batchEqSyms);
          if (namedBad.length > 0 && namedBad.length < batchEqSyms.length) {
            for (const b of namedBad) {
              this.markUnknownEquitySymbol(b, until, failNowMs);
            }
            const badSet = new Set(namedBad);
            const remaining = batchEqSyms.filter((s) => !badSet.has(s));
            if (remaining.length > 0) {
              await fetchEquitiesIntoOut(remaining, allowIndexFallback);
            }
            return;
          }
          // Isolate unknown symbol(s) via binary bisection (O(log N) vs N-way fanout)
          const mid = Math.ceil(batchEqSyms.length / 2);
          const left = batchEqSyms.slice(0, mid);
          const right = batchEqSyms.slice(mid);
          await this.runSettledBranches([
            fetchEquitiesIntoOut(left, allowIndexFallback),
            fetchEquitiesIntoOut(right, allowIndexFallback),
          ]);
          return;
        }
        throw err;
      }

      const asOfMs = this.clock.now();
      const items = extractArray(raw, ['results', 'historicals', 'data']);
      const MAX_BARS = 5_000;

      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const symbol = String(r['symbol'] ?? '').trim().toUpperCase();
        if (!symbol) continue;
        this.unknownEquitySymbolsUntil.delete(symbol);

        const rawBars = r['bars'] ?? r['historicals'] ?? r['data_points'] ?? r['candles'];
        if (!Array.isArray(rawBars)) continue;

        const byTime = new Map<number, CandleBar>();
        for (const rawBar of rawBars) {
          if (!rawBar || typeof rawBar !== 'object') continue;
          const b = rawBar as Record<string, unknown>;
          const rawTs = b['begins_at'] ?? b['timestamp'] ?? b['time'] ?? b['timeSec'];
          let timeSec = 0;
          if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
            timeSec = rawTs < 10_000_000_000 ? Math.floor(rawTs) : Math.floor(rawTs / 1000);
          } else if (typeof rawTs === 'string' && rawTs.trim() !== '') {
            const parsedMs = Date.parse(rawTs);
            if (Number.isFinite(parsedMs)) {
              timeSec = Math.floor(parsedMs / 1000);
            } else {
              const asNum = Number(rawTs);
              if (Number.isFinite(asNum)) {
                timeSec = asNum < 10_000_000_000 ? Math.floor(asNum) : Math.floor(asNum / 1000);
              }
            }
          }

          const open = toNumber(b['open_price'] ?? b['open'], 0);
          const high = toNumber(b['high_price'] ?? b['high'], 0);
          const low = toNumber(b['low_price'] ?? b['low'], 0);
          const close = toNumber(b['close_price'] ?? b['close'], 0);
          const volume = Math.max(0, toNumber(b['volume'], 0));

          if (!Number.isInteger(timeSec) || timeSec <= 0 || open <= 0 || high <= 0 || low <= 0 || close <= 0) {
            continue;
          }

          byTime.set(timeSec, {
            timeSec,
            open,
            high: Math.max(high, open, close),
            low: Math.min(low, open, close),
            close,
            volume,
          });
        }

        let sortedBars = [...byTime.values()].sort((a, b) => a.timeSec - b.timeSec);
        if (wants15Min && sortedBars.length > 0) {
          if (endTimeIso) {
            const endBoundarySec = Math.floor(Date.parse(endTimeIso) / 1000);
            if (Number.isFinite(endBoundarySec)) {
              sortedBars = sortedBars.filter((bar) => bar.timeSec < endBoundarySec);
            }
          }
          sortedBars = aggregateFiveMinuteBarsTo15Minute(sortedBars);
        }
        const bars = sortedBars.length > MAX_BARS ? sortedBars.slice(-MAX_BARS) : sortedBars;

        out.set(symbol, {
          symbol,
          interval: params.interval,
          bounds,
          bars,
          asOfMs,
        });
      }
    };

    const histBranches: Array<Promise<void>> = [];
    if (eqSyms.length > 0) histBranches.push(fetchEquitiesIntoOut(eqSyms, true));
    if (indexSyms.length > 0) histBranches.push(fetchIndexesIntoOut(indexSyms));
    await this.runSettledBranches(histBranches);
    return out;
  }

  // -------------------------------------------------------------------------
  // Enriched Market Intelligence, Watchlist, L2, Option Historicals & Approvals
  // -------------------------------------------------------------------------

  private async ensureIndexPriorCloses(
    symbols: string[],
    todayEt: string,
    lane: RequestLane,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.hasTool('get_index_historicals')) return;
    if (signal?.aborted) {
      throw new AbortError('ensureIndexPriorCloses aborted');
    }
    const now = this.clock.now();
    const needed = symbols.filter((sym) => {
      const cached = this.indexPriorCloseCache.get(sym);
      if (cached && cached.etDate === todayEt && cached.prevCloseSubCents > 0) return false;
      const backoffUntil = this.indexPriorCloseBackoff.get(sym) ?? 0;
      return now >= backoffUntil;
    });
    if (needed.length === 0) return;

    try {
      // 1. Resolve & cache index UUIDs once via get_indexes if needed
      await this.resolveIndexIds(needed, lane, signal);

      // 2. Fetch weekly daily historicals once per trading day to compute accurate prior trading-day close
      const idToSym = new Map<string, string>();
      const ids: string[] = [];
      for (const sym of needed) {
        const id = this.indexIdBySymbol.get(sym);
        if (id) {
          ids.push(id);
          idToSym.set(id, sym);
        }
      }

      const histProps = this.toolSchemasByName.get('get_index_historicals');
      const wantsIds = Boolean(
        histProps && ('instrument_ids' in histProps || 'ids' in histProps || 'index_ids' in histProps),
      );
      if (wantsIds && ids.length === 0 && !(histProps && 'symbols' in histProps)) {
        for (const sym of needed) this.indexPriorCloseBackoff.set(sym, now + 5 * 60_000);
        return;
      }

      const rawHistArgs: Record<string, unknown> = {
        ...(ids.length > 0 ? { instrument_ids: ids, ids, index_ids: ids } : {}),
        symbols: needed,
        start_time: floorIsoToMinute(now - 7 * 86_400_000),
        interval: 'day',
        span: 'week',
        bounds: 'regular',
      };
      const histArgs = this.filterArgsBySchema('get_index_historicals', rawHistArgs);
      const rawHist = await this.callToolRaw('get_index_historicals', histArgs, {
        lane,
        coalesceKey: `get_index_historicals:${todayEt}:${[...needed].sort().join(',')}`,
        idempotent: true,
        signal,
      });

      const histItems = extractArray(rawHist, ['results', 'historicals', 'indexes', 'data']);
      for (const entry of histItems) {
        if (!entry || typeof entry !== 'object') continue;
        const r = entry as Record<string, unknown>;
        const rawSym = String(r['symbol'] ?? '').trim().toUpperCase();
        const rawId = String(r['instrument_id'] ?? r['id'] ?? r['index_id'] ?? r['indexId'] ?? '').trim();
        const sym = rawSym || (rawId ? (idToSym.get(rawId) ?? '') : '');
        if (!sym) continue;

        const rawBars = r['data_points'] ?? r['bars'] ?? r['historicals'] ?? r['candles'];
        if (!Array.isArray(rawBars) || rawBars.length === 0) continue;

        const parsedBars: Array<{ tsMs: number; barDate: string; closeSubCents: number }> = [];
        for (const rb of rawBars) {
          if (!rb || typeof rb !== 'object') continue;
          const b = rb as Record<string, unknown>;
          if (b['interpolated'] === true) continue;
          const rawBegins = String(b['begins_at'] ?? b['timestamp'] ?? b['time'] ?? '').trim();
          const tsMs = toTimestampMs(rawBegins, 0);
          const closeLike = extractMoneyLike(b['close_value'] ?? b['close_price'] ?? b['close'] ?? b['value']);
          const closeSubCents = closeLike !== null ? Math.abs(tryParseDecimalToSubCents(closeLike, 0)) : 0;
          if (tsMs > 0 && closeSubCents > 0) {
            const barDate = getInterdayBarDateStr(Math.floor(tsMs / 1000));
            parsedBars.push({ tsMs, barDate, closeSubCents });
          }
        }
        parsedBars.sort((a, b) => a.tsMs - b.tsMs);
        if (parsedBars.length === 0) continue;

        // Pick the most recent completed trading day strictly before todayEt when present;
        // otherwise if the latest bar is todayEt and >=2 bars exist, take the prior bar.
        const beforeToday = parsedBars.filter((b) => b.barDate < todayEt);
        const lastBar = parsedBars[parsedBars.length - 1]!;
        const priorBar =
          beforeToday.length > 0
            ? beforeToday[beforeToday.length - 1]!
            : lastBar.barDate === todayEt && parsedBars.length >= 2
              ? parsedBars[parsedBars.length - 2]!
              : lastBar;

        this.setBoundedMapEntry(
          this.indexPriorCloseCache,
          sym,
          {
            prevCloseSubCents: priorBar.closeSubCents,
            etDate: todayEt,
            fetchedAtMs: now,
          },
          OfficialRobinhoodMcpClient.MAX_INDEX_PRIOR_CLOSE_CACHE,
        );
      }

      // Back off any requested symbol that still had no historical data
      for (const sym of needed) {
        if (this.indexPriorCloseCache.get(sym)?.etDate !== todayEt) {
          this.setBoundedMapEntry(
            this.indexPriorCloseBackoff,
            sym,
            now + 5 * 60_000,
            OfficialRobinhoodMcpClient.MAX_INDEX_PRIOR_CLOSE_BACKOFF,
          );
        }
      }
    } catch (err) {
      if (err instanceof AbortError) {
        throw err;
      }
      for (const sym of needed) {
        this.setBoundedMapEntry(
          this.indexPriorCloseBackoff,
          sym,
          now + 5 * 60_000,
          OfficialRobinhoodMcpClient.MAX_INDEX_PRIOR_CLOSE_BACKOFF,
        );
      }
    }
  }

  async getIndexQuotes(
    symbols: string[],
    lane: RequestLane = RequestLane.BACKGROUND,
    signal?: AbortSignal,
  ): Promise<IndexQuotePulse[]> {
    const unique = [...new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))];
    if (unique.length === 0 || !this.hasTool('get_index_quotes')) return [];

    const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
      const args = this.filterArgsBySchema('get_index_quotes', { symbols: unique });
      const raw = await this.callToolRaw('get_index_quotes', args, {
        lane: safeLane,
        coalesceKey: `get_index_quotes:${[...unique].sort().join(',')}`,
        idempotent: true,
        signal,
      });
      const unwrapped = unwrapMcpData(raw);
      let items = extractArray(raw, ['quotes', 'index_quotes', 'values', 'indexes', 'results', 'data']);
      if (items.length === 0 && unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) {
        const rec = unwrapped as Record<string, unknown>;
        if ('symbol' in rec || 'value' in rec || 'price' in rec) {
          items = [rec];
        }
      }

      const rawEntries: Array<{
        symbol: string;
        priceSubCents: number;
        prevCloseRaw: number;
        rawPct: number | null;
        updatedAtMs: number;
      }> = [];
      const seen = new Set<string>();
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const outer = item as Record<string, unknown>;
        const r =
          outer['quote'] && typeof outer['quote'] === 'object' && !Array.isArray(outer['quote'])
            ? (outer['quote'] as Record<string, unknown>)
            : outer['value'] && typeof outer['value'] === 'object' && !Array.isArray(outer['value'])
              ? (outer['value'] as Record<string, unknown>)
              : outer;
        const closeObj =
          outer['close'] && typeof outer['close'] === 'object' && !Array.isArray(outer['close'])
            ? (outer['close'] as Record<string, unknown>)
            : null;
        const symbol = String(outer['symbol'] ?? r['symbol'] ?? '').trim().toUpperCase();
        if (!symbol || seen.has(symbol)) continue;
        const idxId = String(outer['instrument_id'] ?? r['instrument_id'] ?? outer['id'] ?? '').trim();
        if (idxId) {
          this.indexIdBySymbol.set(symbol, idxId);
        }

        const priceLike = extractMoneyLike(
          r['value'] ??
            r['current_value'] ??
            r['index_value'] ??
            r['last_trade_price'] ??
            r['price'] ??
            outer['value'] ??
            outer['price'],
        );
        const priceSubCents =
          typeof outer['priceSubCents'] === 'number'
            ? Math.max(0, Math.round(outer['priceSubCents']))
            : priceLike !== null
              ? Math.abs(tryParseDecimalToSubCents(priceLike, 0))
              : 0;
        if (priceSubCents <= 0) continue;

        const prevLike = extractMoneyLike(
          r['previous_close'] ??
            r['adjusted_previous_close'] ??
            r['prior_close'] ??
            r['prev_close'] ??
            r['previous_close_value'] ??
            closeObj?.['price'] ??
            closeObj?.['value'] ??
            outer['previous_close'],
        );
        const prevCloseRaw =
          typeof outer['prevCloseSubCents'] === 'number'
            ? Math.max(0, Math.round(outer['prevCloseSubCents']))
            : prevLike !== null
              ? Math.abs(tryParseDecimalToSubCents(prevLike, 0))
              : 0;
        const rawPct = toOptionalNumber(r['change_pct'] ?? r['percent_change'] ?? outer['changePct']);
        const updatedAtMs = toTimestampMs(
          r['updated_at'] ??
            r['updatedAt'] ??
            r['value_timestamp'] ??
            r['last_updated_at'] ??
            r['quote_timestamp'] ??
            r['timestamp'] ??
            r['as_of'] ??
            outer['updated_at'] ??
            outer['updatedAt'] ??
            outer['value_timestamp'] ??
            outer['last_updated_at'] ??
            outer['timestamp'],
          0,
        );

        seen.add(symbol);
        rawEntries.push({ symbol, priceSubCents, prevCloseRaw, rawPct, updatedAtMs });
      }

      const todayEt = getEasternParts(this.clock.now()).dateStr;
      const missingPrevSymbols = rawEntries
        .filter((e) => e.prevCloseRaw <= 0)
        .map((e) => e.symbol);
      if (missingPrevSymbols.length > 0) {
        await this.ensureIndexPriorCloses(missingPrevSymbols, todayEt, safeLane, signal);
      }

      return rawEntries.map(({ symbol, priceSubCents, prevCloseRaw, rawPct, updatedAtMs }) => {
        const cachedPrev = this.indexPriorCloseCache.get(symbol);
        const prevCloseSubCents =
          prevCloseRaw > 0
            ? prevCloseRaw
            : cachedPrev && cachedPrev.prevCloseSubCents > 0
              ? cachedPrev.prevCloseSubCents
              : priceSubCents;
        const changePct =
          rawPct !== null
            ? Number(rawPct.toFixed(2))
            : prevCloseSubCents > 0
              ? Number((((priceSubCents - prevCloseSubCents) / prevCloseSubCents) * 100).toFixed(2))
              : 0;
        return { symbol, priceSubCents, prevCloseSubCents, changePct, updatedAtMs };
      });
  }

  async getWatchlistSymbols(lane: RequestLane = RequestLane.BACKGROUND): Promise<string[]> {
    if (!this.hasTool('get_watchlists') || !this.hasTool('get_watchlist_items')) return [];

    const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
      const rawLists = await this.callToolRaw('get_watchlists', {}, {
        lane: safeLane,
        coalesceKey: 'get_watchlists',
        idempotent: true,
      });
      const lists = extractArray(rawLists, ['watchlists', 'lists', 'results', 'data']);
      if (lists.length === 0) return [];

      const candidates: Array<{ id: string; isCustom: boolean }> = [];
      for (const entry of lists) {
        if (!entry || typeof entry !== 'object') continue;
        const r = entry as Record<string, unknown>;
        const id = String(r['id'] ?? r['list_id'] ?? r['listId'] ?? '').trim();
        if (!id) continue;

        const name = String(r['display_name'] ?? r['name'] ?? '').trim();
        const typeStr = String(
          r['list_type'] ?? r['type'] ?? r['object_type'] ?? r['item_type'] ?? '',
        ).toLowerCase();
        // Skip options watchlists because get_watchlist_items rejects them with HTTP 400
        if (
          typeStr.includes('option') ||
          r['is_options_watchlist'] === true ||
          /^options?(\s+watchlist)?$/i.test(name)
        ) {
          continue;
        }
        const ownerType = String(r['owner_type'] ?? r['source'] ?? '').toLowerCase();
        const isCustom =
          ownerType === 'custom' ||
          ownerType === 'user' ||
          r['is_user_created'] === true ||
          r['default_list'] === true;
        candidates.push({ id, isCustom });
      }

      candidates.sort((a, b) => Number(b.isCustom) - Number(a.isCustom));
      const picked = candidates.slice(0, 2);
      if (picked.length === 0) return [];

      const symbols: string[] = [];
      const seen = new Set<string>();
      for (const wl of picked) {
        try {
          const itemArgs = this.filterArgsBySchema('get_watchlist_items', { list_id: wl.id });
          const rawItems = await this.callToolRaw('get_watchlist_items', itemArgs, {
            lane: safeLane,
            coalesceKey: `get_watchlist_items:${wl.id}`,
            idempotent: true,
          });
          const items = extractArray(rawItems, ['items', 'results', 'data']);
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const objType = String(rec['object_type'] ?? rec['asset_type'] ?? '').toLowerCase();
            if (
              objType &&
              !['instrument', 'equity', 'stock', 'etf', 'security'].includes(objType)
            ) {
              continue;
            }
            const nestedInst =
              rec['instrument'] && typeof rec['instrument'] === 'object'
                ? (rec['instrument'] as Record<string, unknown>)
                : null;
            const sym = String(rec['symbol'] ?? rec['ticker'] ?? nestedInst?.['symbol'] ?? '')
              .trim()
              .toUpperCase();
            if (sym && /^[A-Z][A-Z0-9.\-]{0,9}$/.test(sym) && !seen.has(sym)) {
              seen.add(sym);
              symbols.push(sym);
            }
          }
        } catch {
          // Skip individual watchlist failures cleanly
        }
      }
      return symbols;
  }

  async getOptionWatchlist(lane: RequestLane = RequestLane.BACKGROUND): Promise<string[]> {
    if (!this.hasTool('get_option_watchlist')) return [];

    const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
      const raw = await this.callToolRaw('get_option_watchlist', {}, {
        lane: safeLane,
        coalesceKey: 'get_option_watchlist',
        idempotent: true,
      });
      const items = extractArray(raw, ['items', 'options', 'watchlist', 'results', 'data']);
      const ids: string[] = [];
      const seen = new Set<string>();
      const nextPosTypes = new Map<string, 'long' | 'short'>();

      for (const item of items) {
        if (typeof item === 'string' && item.trim().length > 0) {
          const id = item.trim();
          if (!seen.has(id)) {
            seen.add(id);
            ids.push(id);
          }
          continue;
        }
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const rawPosType = String(r['position_type'] ?? r['positionType'] ?? '').trim().toLowerCase();
        const posType: 'long' | 'short' | undefined =
          rawPosType === 'short' ? 'short' : rawPosType === 'long' ? 'long' : undefined;

        const optIdsArr = r['option_ids'] ?? r['optionIds'];
        if (Array.isArray(optIdsArr)) {
          for (const entry of optIdsArr) {
            if (typeof entry === 'string' && entry.trim().length > 0) {
              const id = entry.trim();
              if (posType) nextPosTypes.set(id, posType);
              if (!seen.has(id)) {
                seen.add(id);
                ids.push(id);
              }
            }
          }
          // Do NOT fall back to extractOptionId(r) when option_ids array is present,
          // because r.id is the watchlist row UUID rather than an option contract ID.
          continue;
        }
        const direct = extractOptionId(r);
        if (direct) {
          if (posType) nextPosTypes.set(direct, posType);
          if (!seen.has(direct)) {
            seen.add(direct);
            ids.push(direct);
          }
        }
      }
      this.optionWatchlistPositionTypes = nextPosTypes;
      return ids;
  }

  async addOptionToWatchlist(
    optionId: string,
    positionType: 'long' | 'short' = 'long',
    lane: RequestLane = RequestLane.INTERACTIVE,
  ): Promise<boolean> {
    const trimmed = optionId.trim();
    if (!trimmed || !this.hasTool('add_option_to_watchlist')) return false;

    try {
      const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
      const args = this.filterArgsBySchema('add_option_to_watchlist', {
        option_ids: [trimmed],
        position_type: positionType,
      });
      await this.callToolRaw('add_option_to_watchlist', args, {
        lane: safeLane,
        idempotent: true,
        mutation: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  async removeOptionFromWatchlist(
    optionId: string,
    positionType: 'long' | 'short' = 'long',
    lane: RequestLane = RequestLane.INTERACTIVE,
  ): Promise<boolean> {
    const trimmed = optionId.trim();
    if (!trimmed || !this.hasTool('remove_option_from_watchlist')) return false;

    try {
      const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
      const args = this.filterArgsBySchema('remove_option_from_watchlist', {
        option_ids: [trimmed],
        position_type: positionType,
      });
      await this.callToolRaw('remove_option_from_watchlist', args, {
        lane: safeLane,
        idempotent: true,
        mutation: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  async getEarningsResults(
    symbol: string,
    lane: RequestLane = RequestLane.BACKGROUND,
  ): Promise<EarningsAlertInfo | null> {
    const upper = symbol.trim().toUpperCase();
    if (!upper || !this.hasTool('get_earnings_results')) return null;

    const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
      const args = this.filterArgsBySchema('get_earnings_results', { symbol: upper });
      const raw = await this.callToolRaw('get_earnings_results', args, {
        lane: safeLane,
        coalesceKey: `get_earnings_results:${upper}`,
        idempotent: true,
      });
      const unwrapped = unwrapMcpData(raw);
      let items = extractArray(raw, ['earnings', 'quarters', 'results', 'data']);
      if (items.length === 0 && unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) {
        const rec = unwrapped as Record<string, unknown>;
        if ('report' in rec || 'report_date' in rec || 'reportDate' in rec) {
          items = [rec];
        }
      }

      const todayEt = getEasternParts(this.clock.now()).dateStr;
      let best: { date: string; timing: string | null; epsEstimate: number | null; daysUntil: number } | null = null;

      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const reportObj =
          r['report'] && typeof r['report'] === 'object' && !Array.isArray(r['report'])
            ? (r['report'] as Record<string, unknown>)
            : r;
        const rawDate = String(
          reportObj['date'] ?? r['report_date'] ?? r['reportDate'] ?? r['date'] ?? '',
        )
          .trim()
          .slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) continue;
        if (rawDate < todayEt) continue;

        const daysUntil = calendarDaysBetween(todayEt, rawDate);
        if (daysUntil === null || daysUntil < 0) continue;

        const epsObj =
          r['eps'] && typeof r['eps'] === 'object' && !Array.isArray(r['eps'])
            ? (r['eps'] as Record<string, unknown>)
            : r;
        const epsEstimate = toOptionalNumber(
          epsObj['estimate'] ?? r['eps_estimate'] ?? r['epsEstimate'],
        );
        const timingRaw = reportObj['timing'] ?? r['timing'] ?? r['report_timing'];
        const timing =
          typeof timingRaw === 'string' && timingRaw.trim().length > 0 ? timingRaw.trim() : null;

        if (!best || rawDate < best.date) {
          best = { date: rawDate, timing, epsEstimate, daysUntil };
        }
      }

      if (!best) {
        return {
          symbol: upper,
          nextReportDate: null,
          timing: null,
          epsEstimate: null,
          daysUntil: null,
        };
      }

      return {
        symbol: upper,
        nextReportDate: best.date,
        timing: best.timing,
        epsEstimate: best.epsEstimate,
        daysUntil: best.daysUntil,
      };
  }

  async getRealizedPnl(
    accountNumber: string,
    span: 'day' | 'month' | 'ytd',
    lane: RequestLane = RequestLane.BACKGROUND,
  ): Promise<number | null> {
    const trimmed = accountNumber.trim();
    if (!trimmed || !this.hasTool('get_realized_pnl')) return null;

    const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
      const targetAccountNumber = this.rhsAccountNumberByAccount.get(trimmed) ?? trimmed;
      const args = this.filterArgsBySchema('get_realized_pnl', {
        account_number: targetAccountNumber,
        span,
      });
      const raw = await this.callToolRaw('get_realized_pnl', args, {
        lane: safeLane,
        coalesceKey: `get_realized_pnl:${targetAccountNumber}:${span}`,
        idempotent: true,
      });
      const unwrapped = unwrapMcpData(raw);
      if (!unwrapped || typeof unwrapped !== 'object') return null;
      const rec = unwrapped as Record<string, unknown>;

      const containers: Array<Record<string, unknown>> = [rec];
      for (const k of ['totals', 'total', 'summary', 'window_total', 'window_totals', 'realized_pnl', 'realized_gain']) {
        const sub = rec[k];
        if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
          containers.push(sub as Record<string, unknown>);
        }
      }

      const candidateKeys = [
        'total_realized_pnl',
        'realized_pnl',
        'net_realized_pnl',
        'total_realized_gain',
        'realized_gain',
        'total_gain_loss',
        'gain_loss',
        'realized_gain_loss',
        'total_profit_loss',
        'profit_loss',
        'total_pnl',
        'pnl',
        'gain',
        'return',
        'amount',
      ];
      for (const c of containers) {
        if (typeof c['totalRealizedPnlCents'] === 'number' && Number.isFinite(c['totalRealizedPnlCents'])) {
          return Math.round(c['totalRealizedPnlCents']);
        }
        for (const key of candidateKeys) {
          if (c[key] !== undefined && c[key] !== null) {
            const cents = tryParseMoneyToCentsNullable(c[key]);
            if (cents !== null) return cents;
          }
        }
      }

      const buckets = extractArray(raw, ['data_points', 'buckets', 'results', 'items', 'data']);
      if (buckets.length > 0) {
        let sumCents = 0;
        let foundAny = false;
        let sawZeroTradeBucket = false;
        for (const b of buckets) {
          if (!b || typeof b !== 'object') continue;
          const br = b as Record<string, unknown>;
          if (typeof br['number_of_trades'] === 'number' && br['number_of_trades'] === 0) {
            sawZeroTradeBucket = true;
          }
          for (const key of candidateKeys) {
            const cents = tryParseMoneyToCentsNullable(br[key]);
            if (cents !== null) {
              sumCents += cents;
              foundAny = true;
              break;
            }
          }
        }
        if (foundAny) return sumCents;
        if (sawZeroTradeBucket) return 0;
      }

      return null;
  }

  async getEquityPriceBook(
    symbol: string,
    lane: RequestLane = RequestLane.INTERACTIVE,
  ): Promise<EquityPriceBookSnapshot | null> {
    const upper = symbol.trim().toUpperCase();
    if (!upper || !this.hasTool('get_equity_price_book')) return null;

    const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
    const args = this.filterArgsBySchema('get_equity_price_book', { symbols: [upper] });
    const raw = await this.callToolRaw('get_equity_price_book', args, {
      lane: safeLane,
      coalesceKey: `get_equity_price_book:${upper}`,
      idempotent: true,
    });

    const unwrapped = unwrapMcpData(raw);
    const list = extractArray(raw, ['results', 'books', 'price_books', 'order_books', 'data']);
    let bookObj: Record<string, unknown> | null = null;
    if (list.length > 0) {
      const matched = list.find(
        (item) =>
          item &&
          typeof item === 'object' &&
          String((item as Record<string, unknown>)['symbol'] ?? '')
            .trim()
            .toUpperCase() === upper,
      );
      const chosen = matched ?? list[0];
      if (chosen && typeof chosen === 'object') {
        bookObj = chosen as Record<string, unknown>;
      }
    } else if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) {
      const rec = unwrapped as Record<string, unknown>;
      if ('bids' in rec || 'asks' in rec) {
        bookObj = rec;
      } else if (rec[upper] && typeof rec[upper] === 'object') {
        bookObj = rec[upper] as Record<string, unknown>;
      }
    }

    if (!bookObj) return null;
    const nestedBook =
      bookObj['book'] && typeof bookObj['book'] === 'object' && !Array.isArray(bookObj['book'])
        ? (bookObj['book'] as Record<string, unknown>)
        : bookObj['price_book'] && typeof bookObj['price_book'] === 'object' && !Array.isArray(bookObj['price_book'])
          ? (bookObj['price_book'] as Record<string, unknown>)
          : bookObj;

    const parseLevels = (rawLevels: unknown): EquityPriceBookLevel[] => {
      if (!Array.isArray(rawLevels)) return [];
      const out: EquityPriceBookLevel[] = [];
      for (const lvl of rawLevels) {
        if (!lvl || typeof lvl !== 'object') continue;
        const r = lvl as Record<string, unknown>;
        const priceLike = extractMoneyLike(
          r['price'] ?? r['limit_price'] ?? r['price_dollars'] ?? r['bid_price'] ?? r['ask_price'],
        );
        const priceSubCents =
          typeof r['priceSubCents'] === 'number'
            ? Math.max(0, Math.round(r['priceSubCents']))
            : priceLike !== null
              ? Math.abs(tryParseDecimalToSubCents(priceLike, 0))
              : 0;
        const quantity = Math.max(
          0,
          toInt(r['quantity'] ?? r['size'] ?? r['shares'] ?? r['volume'], 0),
        );
        if (priceSubCents > 0 && quantity > 0) {
          out.push({ priceSubCents, quantity });
        }
      }
      return out;
    };

    const bids = parseLevels(nestedBook['bids'] ?? nestedBook['bid_levels']).sort(
      (a, b) => b.priceSubCents - a.priceSubCents,
    );
    const asks = parseLevels(nestedBook['asks'] ?? nestedBook['ask_levels']).sort(
      (a, b) => a.priceSubCents - b.priceSubCents,
    );

    return {
      symbol: upper,
      bids,
      asks,
      asOfMs: this.clock.now(),
    };
  }

  async getOptionHistoricals(
    optionId: string,
    interval: string,
    startTime: string,
    lane: RequestLane = RequestLane.INTERACTIVE,
    bounds: ChartBounds = 'regular',
    signal?: AbortSignal,
    endTime?: string,
  ): Promise<CandleBar[]> {
    const trimmed = optionId.trim();
    if (!trimmed || !this.hasTool('get_option_historicals')) return [];

    const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
    const wants15Min = interval === '15minute';
    const upstreamInterval = wants15Min ? '5minute' : interval;
    const MAX_BARS = 2_000;

    const fetchForBounds = async (
      reqBounds: ChartBounds,
      reqStartTime: string,
      reqEndTime?: string,
    ): Promise<CandleBar[]> => {
      const flooredStartTime = wants15Min
        ? floorIsoTo15Minute(reqStartTime)
        : floorIsoToMinute(reqStartTime);
      const flooredEndTime = reqEndTime
        ? wants15Min
          ? floorIsoTo15Minute(reqEndTime)
          : floorIsoToMinute(reqEndTime)
        : undefined;
      const args = this.filterArgsBySchema('get_option_historicals', {
        instrument_ids: [trimmed],
        start_time: flooredStartTime,
        ...(flooredEndTime ? { end_time: flooredEndTime } : {}),
        interval: upstreamInterval,
        bounds: reqBounds,
      });
      const raw = await this.callToolRaw('get_option_historicals', args, {
        lane: safeLane,
        coalesceKey: `get_option_historicals:${trimmed}:${upstreamInterval}:${reqBounds}:${flooredStartTime}:${flooredEndTime ?? 'now'}`,
        idempotent: true,
        signal,
      });

      const items = extractArray(raw, ['results', 'historicals', 'data']);
      let rawBars: unknown[] = [];
      if (items.length > 0) {
        const matched =
          items.find((entry) => {
            if (!entry || typeof entry !== 'object') return false;
            const r = entry as Record<string, unknown>;
            const id = extractOptionId(r);
            return id === trimmed;
          }) ?? items[0];
        if (matched && typeof matched === 'object') {
          const r = matched as Record<string, unknown>;
          const nested = r['bars'] ?? r['data_points'] ?? r['historicals'] ?? r['candles'];
          if (Array.isArray(nested)) {
            rawBars = nested;
          } else if ('begins_at' in r || 'open_price' in r || 'open' in r) {
            rawBars = items;
          }
        }
      }

      const byTime = new Map<number, CandleBar>();
      for (const rawBar of rawBars) {
        if (!rawBar || typeof rawBar !== 'object') continue;
        const b = rawBar as Record<string, unknown>;
        const rawTs = b['begins_at'] ?? b['timestamp'] ?? b['time'] ?? b['timeSec'];
        let timeSec = 0;
        if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
          timeSec = rawTs < 10_000_000_000 ? Math.floor(rawTs) : Math.floor(rawTs / 1000);
        } else if (typeof rawTs === 'string' && rawTs.trim() !== '') {
          const parsedMs = Date.parse(rawTs);
          if (Number.isFinite(parsedMs)) {
            timeSec = Math.floor(parsedMs / 1000);
          } else {
            const asNum = Number(rawTs);
            if (Number.isFinite(asNum)) {
              timeSec = asNum < 10_000_000_000 ? Math.floor(asNum) : Math.floor(asNum / 1000);
            }
          }
        }

        const open = toNumber(b['open_price'] ?? b['open'], 0);
        const high = toNumber(b['high_price'] ?? b['high'], 0);
        const low = toNumber(b['low_price'] ?? b['low'], 0);
        const close = toNumber(b['close_price'] ?? b['close'], 0);
        const volume = Math.max(0, toNumber(b['volume'], 0));
        if (!Number.isInteger(timeSec) || timeSec <= 0 || open <= 0 || high <= 0 || low <= 0 || close <= 0) {
          continue;
        }
        byTime.set(timeSec, {
          timeSec,
          open,
          high: Math.max(high, open, close),
          low: Math.min(low, open, close),
          close,
          volume,
        });
      }

      let sorted = [...byTime.values()].sort((a, b) => a.timeSec - b.timeSec);

      // Per Robinhood MCP schema: there is no '15minute' bar — request '5minute' and aggregate every 3 bars
      if (wants15Min && sorted.length > 0) {
        sorted = aggregateFiveMinuteBarsTo15Minute(sorted);
      }

      return sorted.length > MAX_BARS ? sorted.slice(-MAX_BARS) : sorted;
    };

    try {
      const primary = await fetchForBounds(bounds, startTime, endTime);
      if (primary.length > 0 || bounds === 'regular') {
        return primary;
      }
    } catch (err) {
      if (
        bounds === 'regular' ||
        err instanceof AuthRequiredError ||
        err instanceof RateLimitError ||
        err instanceof AbortError ||
        signal?.aborted
      ) {
        throw err;
      }
      // Fall through to 'regular' bounds if upstream rejects extended/24_5 on standard equity options
    }

    const fallbackNowMs = this.clock.now();
    const fallbackAnchorMs = getEquityHistoryAnchorEndMs(
      fallbackNowMs,
      interval as ChartInterval,
      'regular',
    );
    const fallbackStart = computeHistoricalStartIso(
      fallbackAnchorMs,
      interval as ChartInterval,
      'regular',
    );
    const fallbackEnd =
      fallbackAnchorMs < fallbackNowMs ? new Date(fallbackAnchorMs).toISOString() : undefined;
    return fetchForBounds('regular', fallbackStart, fallbackEnd);
  }

  async getPendingTradeApprovalsCount(
    accountNumber: string,
    lane: RequestLane = RequestLane.BACKGROUND,
  ): Promise<number> {
    const trimmed = accountNumber.trim();
    if (!trimmed || !this.hasTool('get_trade_approvals')) return 0;

    const safeLane = lane === RequestLane.URGENT_TRADING ? RequestLane.INTERACTIVE : lane;
      const args = this.filterArgsBySchema('get_trade_approvals', { account_number: trimmed });
      const raw = await this.callToolRaw('get_trade_approvals', args, {
        lane: safeLane,
        coalesceKey: `get_trade_approvals:${trimmed}`,
        idempotent: true,
      });
      const items = extractArray(raw, ['approvals', 'trade_approvals', 'pending_approvals', 'results', 'data']);
      let pending = 0;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const state = String(r['state'] ?? r['status'] ?? 'pending').toLowerCase();
        if (
          state === 'pending' ||
          state === 'pending_approval' ||
          state === 'awaiting_approval' ||
          state === 'open' ||
          state === ''
        ) {
          pending += 1;
        }
      }
      return pending;
  }

  // -------------------------------------------------------------------------
  // Typed Robinhood MCP Trading Mutation Methods (Lane 0 ONLY)
  // -------------------------------------------------------------------------

  private resolveOptionMarketHours(
    toolName: 'review_option_order' | 'place_option_order' | 'place_multi_leg_option_order',
    requestedMarketHours: 'regular_hours' | 'regular_curb_hours' | undefined,
    orderType: 'limit' | 'market' = 'limit',
  ): string {
    const effectiveRequested =
      orderType === 'market' ? 'regular_hours' : (requestedMarketHours ?? 'regular_hours');
    if (effectiveRequested !== 'regular_curb_hours') {
      return effectiveRequested;
    }
    const schemaProps = this.toolSchemasByName.get(toolName);
    const mhSchema = schemaProps?.['market_hours'] as
      | {
          enum?: unknown;
          anyOf?: Array<{ enum?: unknown }>;
          oneOf?: Array<{ enum?: unknown }>;
        }
      | undefined;
    const enumValues: string[] = [];
    if (Array.isArray(mhSchema?.enum)) {
      for (const v of mhSchema.enum) {
        enumValues.push(String(v));
      }
    }
    for (const branchList of [mhSchema?.anyOf, mhSchema?.oneOf]) {
      if (!Array.isArray(branchList)) continue;
      for (const branch of branchList) {
        if (branch && typeof branch === 'object' && Array.isArray(branch.enum)) {
          for (const v of branch.enum) {
            enumValues.push(String(v));
          }
        }
      }
    }
    if (enumValues.length > 0) {
      if (enumValues.includes('regular_curb_overnight_hours')) {
        return 'regular_curb_overnight_hours';
      }
      if (enumValues.includes('regular_curb_hours')) {
        return 'regular_curb_hours';
      }
      throw new McpToolError(
        toolName,
        `Broker schema for ${toolName} does not allow extended/overnight option market_hours (supported: ${enumValues.join(', ')})`,
        { isDeterministicReject: true },
      );
    }
    return 'regular_curb_overnight_hours';
  }

  private buildOrderToolArgs(
    toolName: 'review_option_order' | 'place_option_order',
    params: PlaceOptionOrderParams,
  ): Record<string, unknown> {
    const schemaProps = this.toolSchemasByName.get(toolName);
    const usesLegsArray = Boolean(
      schemaProps &&
        'legs' in schemaProps &&
        !('option_id' in schemaProps) &&
        !('optionId' in schemaProps) &&
        !('option_instrument_id' in schemaProps),
    );
    const typeKey = schemaProps && 'type' in schemaProps && !('order_type' in schemaProps) ? 'type' : 'order_type';
    const priceKey =
      schemaProps && 'price' in schemaProps
        ? 'price'
        : schemaProps && 'limit_price' in schemaProps
          ? 'limit_price'
          : schemaProps && 'limitPrice' in schemaProps
            ? 'limitPrice'
            : 'price';
    const qtyKey = schemaProps && 'qty' in schemaProps && !('quantity' in schemaProps) ? 'qty' : 'quantity';
    const qtySchema = schemaProps?.[qtyKey] as { type?: unknown } | undefined;
    const qtyValue: string | number =
      qtySchema?.type === 'string' ||
      (Array.isArray(qtySchema?.type) && qtySchema.type.includes('string') && !qtySchema.type.includes('number') && !qtySchema.type.includes('integer'))
        ? String(params.quantity)
        : params.quantity;
    const optionIdKey =
      schemaProps && 'option_id' in schemaProps
        ? 'option_id'
        : schemaProps && 'optionId' in schemaProps
          ? 'optionId'
          : schemaProps && 'option_instrument_id' in schemaProps
            ? 'option_instrument_id'
            : 'option_id';
    const orderType = params.orderType ?? 'limit';
    const pricePart = orderType === 'limit' && params.limitPriceDecimal ? { [priceKey]: params.limitPriceDecimal } : {};
    const resolvedMarketHours = this.resolveOptionMarketHours(
      toolName,
      params.marketHours,
      orderType,
    );

    const rawArgs: Record<string, unknown> = usesLegsArray
      ? {
          account_number: params.accountNumber,
          ...(toolName === 'place_option_order' ? { ref_id: params.refId } : {}),
          ...pricePart,
          [qtyKey]: qtyValue,
          [typeKey]: orderType,
          time_in_force: orderType === 'market' ? 'gfd' : params.timeInForce,
          market_hours: resolvedMarketHours,
          legs: [
            {
              option_id: params.optionId,
              side: params.side,
              position_effect: params.positionEffect,
              ratio_quantity: 1,
            },
          ],
        }
      : {
          account_number: params.accountNumber,
          ...(toolName === 'place_option_order' ? { ref_id: params.refId } : {}),
          [optionIdKey]: params.optionId,
          side: params.side,
          position_effect: params.positionEffect,
          [qtyKey]: qtyValue,
          ...pricePart,
          [typeKey]: orderType,
          time_in_force: orderType === 'market' ? 'gfd' : params.timeInForce,
          market_hours: resolvedMarketHours,
        };

    return this.filterArgsBySchema(toolName, rawArgs);
  }

  async reviewOptionOrder(params: PlaceOptionOrderParams): Promise<Record<string, unknown> | null> {
    if (!this.capabilities?.hasReviewOptionOrder) {
      return null;
    }
    const raw = await this.callToolRaw(
      'review_option_order',
      this.buildOrderToolArgs('review_option_order', params),
      {
        lane: RequestLane.INTERACTIVE,
        idempotent: true,
        mutation: false,
      },
    );
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : { raw };
  }

  /**
   * Places a single-leg limit or market option order on Lane 0.
   * NEVER sets idempotent or retryOnRateLimit — duplicate fills must be impossible!
   */
  async placeOptionOrder(params: PlaceOptionOrderParams): Promise<BrokerOrder> {
    if ((params.orderType ?? 'limit') === 'market' && this.capabilities && !this.capabilities.hasMarketOptionOrders) {
      throw new McpToolError(
        'place_option_order',
        'Broker MCP schema does not advertise market option order support',
        { isDeterministicReject: true },
      );
    }
    const raw = await this.callToolRaw(
      'place_option_order',
      this.buildOrderToolArgs('place_option_order', params),
      {
        lane: RequestLane.URGENT_TRADING,
        idempotent: false,
        retryOnRateLimit: false,
        mutation: true,
      },
    );

    const unwrapped = unwrapMcpData(raw);
    const payload =
      unwrapped && typeof unwrapped === 'object' && 'order' in (unwrapped as Record<string, unknown>)
        ? (unwrapped as Record<string, unknown>)['order']
        : unwrapped;

    const normalized = normalizeBrokerOrder(payload, params.accountNumber, this.clock.now());
    if (!normalized) {
      throw new McpToolError(
        'place_option_order',
        'Broker returned unrecognized order payload; reconciliation required',
        { isDeterministicReject: false, rawPayload: raw },
      );
    }
    return normalized;
  }

  /**
   * Places a multi-leg (2-4 leg) option spread limit order on Lane 0.
   * NEVER sets idempotent or retryOnRateLimit — duplicate fills must be impossible!
   */
  async placeMultiLegOptionOrder(params: PlaceMultiLegOptionOrderParams): Promise<BrokerOrder> {
    if (this.capabilities && !this.capabilities.hasPlaceMultiLegOptionOrder) {
      throw new McpToolError(
        'place_multi_leg_option_order',
        'Broker MCP schema does not advertise place_multi_leg_option_order support',
        { isDeterministicReject: true },
      );
    }
    const resolvedMarketHours = this.resolveOptionMarketHours(
      'place_multi_leg_option_order',
      params.marketHours,
      'limit',
    );
    const rawArgs = this.filterArgsBySchema('place_multi_leg_option_order', {
      account_number: params.accountNumber,
      ref_id: params.refId,
      direction: params.direction,
      price: params.limitPriceDecimal,
      quantity: params.quantity,
      order_type: 'limit',
      time_in_force: params.timeInForce,
      market_hours: resolvedMarketHours,
      ...(params.openingStrategy ? { opening_strategy: params.openingStrategy } : {}),
      legs: params.legs.map((leg) => ({
        option_id: leg.optionId,
        side: leg.side,
        position_effect: leg.positionEffect,
        ratio_quantity: leg.ratioQuantity,
      })),
    });

    const raw = await this.callToolRaw('place_multi_leg_option_order', rawArgs, {
      lane: RequestLane.URGENT_TRADING,
      idempotent: false,
      retryOnRateLimit: false,
      mutation: true,
    });

    const unwrapped = unwrapMcpData(raw);
    const payload =
      unwrapped && typeof unwrapped === 'object' && 'order' in (unwrapped as Record<string, unknown>)
        ? (unwrapped as Record<string, unknown>)['order']
        : unwrapped;

    const normalized = normalizeBrokerOrder(payload, params.accountNumber, this.clock.now());
    if (!normalized) {
      throw new McpToolError(
        'place_multi_leg_option_order',
        'Broker returned unrecognized multi-leg order payload; reconciliation required',
        { isDeterministicReject: false, rawPayload: raw },
      );
    }
    return normalized;
  }

  /**
   * Cancels an open option order on Lane 0.
   * Idempotent: automatically retries on rate limit with short backoff!
   */
  async cancelOptionOrder(
    brokerOrderId: string,
    accountNumber?: string,
    signal?: AbortSignal,
  ): Promise<BrokerOrder | { cancelled: true; brokerOrderId: string }> {
    const schemaProps = this.toolSchemasByName.get('cancel_option_order');
    const orderIdKey =
      !schemaProps || 'order_id' in schemaProps
        ? 'order_id'
        : 'orderId' in schemaProps
          ? 'orderId'
          : 'id' in schemaProps
            ? 'id'
            : 'order_id';
    const rawArgs: Record<string, unknown> = { [orderIdKey]: brokerOrderId };
    if (accountNumber) rawArgs['account_number'] = accountNumber;
    const args = this.filterArgsBySchema('cancel_option_order', rawArgs);

    const raw = await this.callToolRaw('cancel_option_order', args, {
      lane: RequestLane.URGENT_TRADING,
      idempotent: true,
      retryOnRateLimit: true,
      mutation: true,
      signal,
    });

    const unwrapped = unwrapMcpData(raw);
    const payload =
      unwrapped && typeof unwrapped === 'object' && 'order' in (unwrapped as Record<string, unknown>)
        ? (unwrapped as Record<string, unknown>)['order']
        : unwrapped;
    const normalized = normalizeBrokerOrder(payload, accountNumber ?? '', this.clock.now());
    if (normalized) return normalized;
    return { cancelled: true, brokerOrderId };
  }

  async replaceOptionOrder(params: ReplaceOptionOrderParams): Promise<BrokerOrder> {
    if (!this.capabilities?.hasReplaceOptionOrder) {
      throw new McpToolError('replace_option_order', 'replace_option_order not supported by broker', {
        isDeterministicReject: true,
      });
    }
    const rawArgs = this.filterArgsBySchema('replace_option_order', {
      order_id: params.brokerOrderId,
      account_number: params.accountNumber,
      price: params.limitPriceDecimal,
      ...(params.quantity !== undefined ? { quantity: params.quantity } : {}),
      ...(params.timeInForce ? { time_in_force: params.timeInForce } : {}),
    });
    const raw = await this.callToolRaw(
      'replace_option_order',
      rawArgs,
      {
        lane: RequestLane.URGENT_TRADING,
        idempotent: false,
        retryOnRateLimit: false,
        mutation: true,
      },
    );
    const unwrapped = unwrapMcpData(raw);
    const payload =
      unwrapped && typeof unwrapped === 'object' && 'order' in (unwrapped as Record<string, unknown>)
        ? (unwrapped as Record<string, unknown>)['order']
        : unwrapped;
    const normalized = normalizeBrokerOrder(payload, params.accountNumber, this.clock.now());
    if (!normalized) {
      throw new McpToolError(
        'replace_option_order',
        'Broker returned unrecognized replace payload; reconciliation required',
        { isDeterministicReject: false, rawPayload: raw },
      );
    }
    return normalized;
  }

  // ---------------------------------------------------------------------------
  // Equity (Shares) Order Tools (schema-adaptive across Robinhood MCP versions)
  // ---------------------------------------------------------------------------

  async getEquityOrders(
    accountNumber: string,
    lane: RequestLane = RequestLane.BACKGROUND,
    opts?: {
      maxPages?: number;
      status?: 'all' | 'open' | 'filled' | 'cancelled';
      symbol?: string;
      signal?: AbortSignal;
      onMeta?: (meta: { hasMore: boolean }) => void;
    },
  ): Promise<EquityBrokerOrder[]> {
    const toolName = this.capabilities?.getEquityOrdersToolName;
    if (!toolName) return [];
    const schemaProps = this.toolSchemasByName.get(toolName);
    const supportsCursor = Boolean(schemaProps && 'cursor' in schemaProps);
    const maxPages = Math.max(1, Math.min(20, opts?.maxPages ?? 5));
    const signal = opts?.signal;
    const baseArgs: Record<string, unknown> = { account_number: accountNumber };
    if (opts?.status && opts.status !== 'all') baseArgs['status'] = opts.status;
    if (opts?.symbol) baseArgs['symbol'] = opts.symbol.toUpperCase();

    const out: EquityBrokerOrder[] = [];
    const seenOrderIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let hasMorePages = false;

    for (let page = 0; page < maxPages; page++) {
      if (signal?.aborted) throw new AbortError('getEquityOrders aborted');
      const pageArgs = cursor ? { ...baseArgs, cursor } : baseArgs;
      const args = this.filterArgsBySchema(toolName, pageArgs);
      const raw = await this.callToolRaw(toolName, args, {
        lane,
        coalesceKey:
          lane === RequestLane.URGENT_TRADING || page > 0 || cursor
            ? undefined
            : `${toolName}:${accountNumber}:${opts?.status ?? 'all'}:${opts?.symbol?.toUpperCase() ?? '*'}`,
        idempotent: true,
        signal,
      });
      const nowMs = this.clock.now();
      const items = extractArray(raw, ['orders', 'equity_orders', 'stock_orders', 'results', 'data']);
      for (const item of items) {
        const ord = normalizeEquityBrokerOrder(item, accountNumber, nowMs);
        if (!ord) continue;
        if (!seenOrderIds.has(ord.brokerOrderId)) {
          seenOrderIds.add(ord.brokerOrderId);
          out.push(ord);
        }
      }
      if (!supportsCursor) {
        if (items.length >= 50) {
          hasMorePages = true;
        }
        break;
      }
      const nextCursor = extractNextCursor(raw);
      if (nextCursor.length > 0 && !seenCursors.has(nextCursor)) {
        if (page + 1 >= maxPages) {
          hasMorePages = true;
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } else {
        break;
      }
    }
    opts?.onMeta?.({ hasMore: hasMorePages });
    return out;
  }

  async getEquityOrderById(
    brokerOrderId: string,
    accountNumber: string,
    lane: RequestLane = RequestLane.URGENT_TRADING,
  ): Promise<EquityBrokerOrder | null> {
    const toolName = this.capabilities?.getEquityOrdersToolName;
    const trimmedId = brokerOrderId.trim();
    if (!toolName || !trimmedId) return null;
    const schemaProps = this.toolSchemasByName.get(toolName);
    const orderIdKey =
      !schemaProps || 'order_id' in schemaProps
        ? 'order_id'
        : 'orderId' in schemaProps
          ? 'orderId'
          : 'id' in schemaProps
            ? 'id'
            : 'order_id';
    const args = this.filterArgsBySchema(toolName, {
      [orderIdKey]: trimmedId,
      account_number: accountNumber,
    });
    const raw = await this.callToolRaw(toolName, args, {
      lane,
      coalesceKey:
        lane === RequestLane.URGENT_TRADING
          ? undefined
          : `${toolName}:${accountNumber}:${trimmedId}`,
      idempotent: true,
    });
    const nowMs = this.clock.now();
    const items = extractArray(raw, ['orders', 'equity_orders', 'stock_orders', 'results', 'data']);
    const candidates =
      items.length > 0
        ? items
        : (() => {
            const unwrapped = unwrapMcpData(raw);
            return unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)
              ? [unwrapped]
              : [];
          })();
    const normalized = candidates
      .map((item) => normalizeEquityBrokerOrder(item, accountNumber, nowMs))
      .filter((o): o is EquityBrokerOrder => o !== null);
    const lowerTarget = trimmedId.toLowerCase();
    return (
      normalized.find((o) => o.brokerOrderId === trimmedId || o.brokerOrderId.toLowerCase() === lowerTarget) ??
      null
    );
  }

  private buildEquityOrderToolArgs(
    toolName: string,
    params: PlaceEquityOrderParams,
  ): Record<string, unknown> {
    const schemaProps = this.toolSchemasByName.get(toolName);
    const typeKey = schemaProps && 'type' in schemaProps && !('order_type' in schemaProps) ? 'type' : 'order_type';
    const priceKey =
      schemaProps && 'limit_price' in schemaProps && !('price' in schemaProps) ? 'limit_price' : 'price';
    const dollarKey =
      schemaProps && 'notional_amount' in schemaProps && !('dollar_amount' in schemaProps)
        ? 'notional_amount'
        : 'dollar_amount';
    const rawOrderType = params.orderType === 'smart_chase' ? 'limit' : params.orderType;

    const rawArgs: Record<string, unknown> = {
      account_number: params.accountNumber,
      ...(toolName === this.capabilities?.placeEquityOrderToolName ? { ref_id: params.refId } : {}),
      symbol: params.symbol.toUpperCase(),
      side: params.side,
      [typeKey]: rawOrderType,
      time_in_force: rawOrderType === 'market' ? 'gfd' : params.timeInForce,
      market_hours: params.marketHours,
      extended_hours: params.marketHours !== 'regular_hours',
    };
    if (params.quantity !== undefined) {
      const qtyProp = schemaProps?.['quantity'] as Record<string, unknown> | undefined;
      rawArgs['quantity'] = qtyProp?.['type'] === 'string' ? String(params.quantity) : params.quantity;
    }
    if (params.dollarAmountDecimal !== undefined) {
      const dProp = schemaProps?.[dollarKey] as Record<string, unknown> | undefined;
      rawArgs[dollarKey] =
        dProp?.['type'] === 'number' ? Number(params.dollarAmountDecimal) : params.dollarAmountDecimal;
    }
    if (params.limitPriceDecimal !== undefined && (rawOrderType === 'limit' || rawOrderType === 'stop_limit')) {
      rawArgs[priceKey] = params.limitPriceDecimal;
    }
    if (params.stopPriceDecimal !== undefined && (rawOrderType === 'stop' || rawOrderType === 'stop_limit')) {
      rawArgs['stop_price'] = params.stopPriceDecimal;
    }
    return this.filterArgsBySchema(toolName, rawArgs);
  }

  async reviewEquityOrder(params: PlaceEquityOrderParams): Promise<Record<string, unknown> | null> {
    const toolName = this.capabilities?.reviewEquityOrderToolName;
    if (!toolName) return null;
    const raw = await this.callToolRaw(toolName, this.buildEquityOrderToolArgs(toolName, params), {
      lane: RequestLane.INTERACTIVE,
      idempotent: true,
      mutation: false,
    });
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : { raw };
  }

  async placeEquityOrder(params: PlaceEquityOrderParams): Promise<EquityBrokerOrder> {
    const toolName = this.capabilities?.placeEquityOrderToolName;
    if (!toolName) {
      throw new McpToolError(
        'place_equity_order',
        'Broker MCP server does not expose equity order placement tools',
        { isDeterministicReject: true },
      );
    }
    const raw = await this.callToolRaw(toolName, this.buildEquityOrderToolArgs(toolName, params), {
      lane: RequestLane.URGENT_TRADING,
      idempotent: false,
      retryOnRateLimit: false,
      mutation: true,
    });
    const unwrapped = unwrapMcpData(raw);
    const payload =
      unwrapped && typeof unwrapped === 'object' && 'order' in (unwrapped as Record<string, unknown>)
        ? (unwrapped as Record<string, unknown>)['order']
        : unwrapped;
    const normalized = normalizeEquityBrokerOrder(payload, params.accountNumber, this.clock.now());
    if (!normalized) {
      throw new McpToolError(
        toolName,
        'Broker returned unrecognized equity order payload; reconciliation required',
        { isDeterministicReject: false, rawPayload: raw },
      );
    }
    return normalized;
  }

  async cancelEquityOrder(
    brokerOrderId: string,
    accountNumber?: string,
    signal?: AbortSignal,
  ): Promise<EquityBrokerOrder | { cancelled: true; brokerOrderId: string }> {
    const toolName = this.capabilities?.cancelEquityOrderToolName;
    if (!toolName) {
      throw new McpToolError(
        'cancel_equity_order',
        'Broker MCP server does not expose equity order cancellation tools',
        { isDeterministicReject: true },
      );
    }
    const schemaProps = this.toolSchemasByName.get(toolName);
    const orderIdKey =
      !schemaProps || 'order_id' in schemaProps
        ? 'order_id'
        : 'orderId' in schemaProps
          ? 'orderId'
          : 'id' in schemaProps
            ? 'id'
            : 'order_id';
    const rawArgs: Record<string, unknown> = { [orderIdKey]: brokerOrderId };
    if (accountNumber) rawArgs['account_number'] = accountNumber;
    const args = this.filterArgsBySchema(toolName, rawArgs);
    const raw = await this.callToolRaw(toolName, args, {
      lane: RequestLane.URGENT_TRADING,
      idempotent: true,
      retryOnRateLimit: true,
      mutation: true,
      signal,
    });
    const unwrapped = unwrapMcpData(raw);
    const payload =
      unwrapped && typeof unwrapped === 'object' && 'order' in (unwrapped as Record<string, unknown>)
        ? (unwrapped as Record<string, unknown>)['order']
        : unwrapped;
    const normalized = normalizeEquityBrokerOrder(payload, accountNumber ?? '', this.clock.now());
    if (normalized) return normalized;
    return { cancelled: true, brokerOrderId };
  }

  async replaceEquityOrder(params: ReplaceEquityOrderParams): Promise<EquityBrokerOrder> {
    const toolName = this.capabilities?.replaceEquityOrderToolName;
    if (!toolName) {
      throw new McpToolError('replace_equity_order', 'replace_equity_order not supported by broker', {
        isDeterministicReject: true,
      });
    }
    const schemaProps = this.toolSchemasByName.get(toolName);
    const priceKey =
      schemaProps && 'limit_price' in schemaProps && !('price' in schemaProps) ? 'limit_price' : 'price';
    const rawArgs = this.filterArgsBySchema(toolName, {
      order_id: params.brokerOrderId,
      account_number: params.accountNumber,
      [priceKey]: params.limitPriceDecimal,
      ...(params.stopPriceDecimal ? { stop_price: params.stopPriceDecimal } : {}),
      ...(params.quantity !== undefined ? { quantity: params.quantity } : {}),
      ...(params.timeInForce ? { time_in_force: params.timeInForce } : {}),
    });
    const raw = await this.callToolRaw(toolName, rawArgs, {
      lane: RequestLane.URGENT_TRADING,
      idempotent: false,
      retryOnRateLimit: false,
      mutation: true,
    });
    const unwrapped = unwrapMcpData(raw);
    const payload =
      unwrapped && typeof unwrapped === 'object' && 'order' in (unwrapped as Record<string, unknown>)
        ? (unwrapped as Record<string, unknown>)['order']
        : unwrapped;
    const normalized = normalizeEquityBrokerOrder(payload, params.accountNumber, this.clock.now());
    if (!normalized) {
      throw new McpToolError(
        toolName,
        'Broker returned unrecognized equity replace payload; reconciliation required',
        { isDeterministicReject: false, rawPayload: raw },
      );
    }
    return normalized;
  }
}
