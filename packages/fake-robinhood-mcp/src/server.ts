import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo, Socket } from 'node:net';
import {
  SUBCENTS_PER_DOLLAR,
  ChartIntervalSchema,
  ChartBoundsSchema,
  computeDte,
  computeEstimatedShortCollateralCents,
  computeNotionalCents,
  formatSubCentsToBrokerPrice,
  getEasternParts,
  isValidTickPrice,
  parseDecimalToSubCents,
  resolveIndexQuoteSymbol,
  roundToTick,
  type ChartBounds,
  type ChartInterval,
  type OptionSide,
  type PositionEffect,
} from '@better-robinhood/shared';
import {
  computeEquityMarketValueCents,
  computeOptionsMarketValueCents,
  createSeedState,
  formatContractAveragePriceWire,
  formatMinTicksWire,
  formatOrderPriceWire,
  formatStrikeWire,
  positionKey,
  priceOptionContract,
  type SimAccount,
  type SimBrokerState,
  type SimEquityOrder,
  type SimOptionInstrument,
  type SimOptionOrder,
  type SimOptionPosition,
  type SimOptionQuote,
} from './seed.js';

export type FaultType =
  | 'ACCEPT_THEN_DROP'
  | 'DROP_BEFORE_ACCEPT'
  | 'REJECT'
  | 'RATE_LIMIT_HTTP_429'
  | 'RATE_LIMIT_MCP_IS_ERROR'
  | 'AWAITING_APPROVAL'
  | 'SESSION_EXPIRED_404';

export type FaultSpec =
  | FaultType
  | {
      type: FaultType;
      reason?: string;
      retryAfterSeconds?: number;
      mode?: 'http_502' | 'destroy_socket';
    };

export interface NormalizedFault {
  type: FaultType;
  reason?: string;
  retryAfterSeconds?: number;
  mode?: 'http_502' | 'destroy_socket';
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export interface QuotePatch {
  bidSubCents?: number;
  askSubCents?: number;
  markSubCents?: number;
  lastTradeSubCents?: number;
  priorCloseSubCents?: number;
  bid?: string | number;
  ask?: string | number;
  mark?: string | number;
  last?: string | number;
  priorClose?: string | number;
  bid_price?: string | number;
  ask_price?: string | number;
  mark_price?: string | number;
  last_trade_price?: string | number;
  previous_close_price?: string | number;
  bidSize?: number;
  askSize?: number;
  bid_size?: number;
  ask_size?: number;
  delta?: number;
  gamma?: number;
  theta?: number;
  vega?: number;
  impliedVolatility?: number;
  implied_volatility?: number;
  openInterest?: number;
  open_interest?: number;
  volume?: number;
  updatedAtMs?: number;
}

export interface CallLogEntry {
  seq: number;
  tsMs: number;
  toolName: string;
  args: Record<string, unknown>;
  faultApplied: FaultType | null;
}

export interface FakeRobinhoodMcpServerOptions {
  port?: number;
  host?: string;
  nowMs?: number;
  /** Enables a pre-authorized Bearer token for `dev:sim` fast boot without OAuth login */
  devBypassToken?: string | boolean;
  accessTokenTtlSec?: number;
  authCodeTtlSec?: number;
}

export interface ServerAddressInfo {
  host: string;
  port: number;
  baseUrl: string;
  mcpUrl: string;
}

interface RegisteredOAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: string;
  issuedAtSec: number;
}

interface IssuedAuthCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  expiresAtMs: number;
  used: boolean;
}

interface TokenFamily {
  familyId: string;
  clientId: string;
  scope: string;
  revoked: boolean;
}

interface IssuedAccessToken {
  token: string;
  familyId: string;
  scope: string;
  expiresAtMs: number;
  expiredManually: boolean;
}

interface IssuedRefreshToken {
  token: string;
  familyId: string;
  clientId: string;
  used: boolean;
}

interface PartialFillOnCancelRule {
  filledQty: number;
  positionLagReads: number;
}

interface LaggedPositionSnapshot {
  remainingReads: number;
  positions: SimOptionPosition[];
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

function buildDefaultToolDefinitions(): McpToolDefinition[] {
  return [
    {
      name: 'get_accounts',
      description: 'List brokerage accounts with margin/agentic eligibility and options approval level.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'get_portfolio',
      description: 'Get portfolio balances, options buying power, cash, day P&L, and intraday sparkline.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
        },
      },
    },
    {
      name: 'get_equity_positions',
      description: 'List equity positions for an account.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          nonzero: { type: 'boolean' },
        },
      },
    },
    {
      name: 'get_option_positions',
      description: 'List held option positions (long and short) with contract-level average_price.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          nonzero: { type: 'boolean' },
          chain_ids: { type: 'string' },
          option_ids: { type: 'string' },
          type: { type: 'string' },
          option_type: { type: 'string' },
          expiration_date: { type: 'string' },
        },
      },
    },
    {
      name: 'get_option_orders',
      description: 'List single-leg and multi-leg option orders, optionally filtered by account, state, state_group, or ref_id.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          state: { type: 'string' },
          state_group: { type: 'string', enum: ['open', 'closed'] },
          states: { type: 'array', items: { type: 'string' } },
          chain_ids: { type: 'string' },
          placed_agent: { type: 'string' },
          agent_initiated: { type: ['null', 'boolean'] },
          ref_id: { type: 'string' },
          order_id: { type: 'string' },
        },
      },
    },
    {
      name: 'get_option_chains',
      description: 'Get option chain metadata including expiration dates and 3-field min_ticks rules.',
      inputSchema: {
        type: 'object',
        properties: {
          symbol: { type: 'string' },
          symbols: { type: 'array', items: { type: 'string' } },
          chain_id: { type: 'string' },
        },
      },
    },
    {
      name: 'get_option_instruments',
      description: 'List option contract instruments filtered by symbol/chain, expiration date(s), type, or IDs.',
      inputSchema: {
        type: 'object',
        properties: {
          symbol: { type: 'string' },
          chain_id: { type: 'string' },
          expiration_date: { type: 'string' },
          expiration_dates: { type: 'array', items: { type: 'string' } },
          type: { type: 'string', enum: ['call', 'put'] },
          option_type: { type: 'string', enum: ['call', 'put'] },
          ids: { type: 'string' },
          option_ids: { type: 'array', items: { type: 'string' } },
          instrument_ids: { type: 'array', items: { type: 'string' } },
          state: { type: 'string' },
        },
      },
    },
    {
      name: 'get_option_quotes',
      description: 'Fetch option quotes and Greeks for instrument_ids. Requests with >20 IDs omit previous_close and set closes_error.',
      inputSchema: {
        type: 'object',
        properties: {
          instrument_ids: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        required: ['instrument_ids'],
      },
    },
    {
      name: 'get_equity_quotes',
      description: 'Fetch latest equity quotes and intraday sparklines for underlying symbols.',
      inputSchema: {
        type: 'object',
        properties: {
          symbols: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        required: ['symbols'],
      },
    },
    {
      name: 'get_equity_historicals',
      description: 'Fetch historical OHLCV candlestick bars for one or more equity symbols.',
      inputSchema: {
        type: 'object',
        properties: {
          symbols: {
            type: 'array',
            items: { type: 'string' },
          },
          start_time: { type: 'string' },
          end_time: { type: 'string' },
          interval: {
            type: 'string',
            enum: [
              '15second',
              '30second',
              'minute',
              '5minute',
              '10minute',
              '15minute',
              '30minute',
              'hour',
              '4hour',
              'day',
              'week',
              'month',
            ],
          },
          bounds: {
            type: 'string',
            enum: ['regular', 'extended', '24_5', '24_7'],
          },
        },
        required: ['symbols', 'start_time'],
      },
    },
    {
      name: 'review_option_order',
      description: 'Preview and validate a single-leg option limit order without submitting it.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          option_id: { type: 'string' },
          side: { type: 'string', enum: ['buy', 'sell'] },
          position_effect: { type: 'string', enum: ['open', 'close'] },
          quantity: { type: 'integer', minimum: 1 },
          price: { type: 'string' },
          order_type: { type: 'string', enum: ['limit'] },
          time_in_force: { type: 'string', enum: ['gfd', 'gtc'] },
          market_hours: { type: 'string', enum: ['regular_hours', 'regular_curb_hours', 'regular_curb_overnight_hours'] },
        },
        required: ['account_number', 'option_id', 'side', 'position_effect', 'quantity', 'price'],
      },
    },
    {
      name: 'place_option_order',
      description: 'Place a single-leg option limit order with ref_id idempotency, agentic check, and min_ticks validation.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          option_id: { type: 'string' },
          side: { type: 'string', enum: ['buy', 'sell'] },
          position_effect: { type: 'string', enum: ['open', 'close'] },
          quantity: { type: 'integer', minimum: 1 },
          price: { type: 'string' },
          ref_id: { type: 'string' },
          order_type: { type: 'string', enum: ['limit', 'market'] },
          time_in_force: { type: 'string', enum: ['gfd', 'gtc'] },
          market_hours: { type: 'string', enum: ['regular_hours', 'regular_curb_hours', 'regular_curb_overnight_hours'] },
        },
        required: ['account_number', 'option_id', 'side', 'position_effect', 'quantity', 'ref_id'],
      },
    },
    {
      name: 'place_multi_leg_option_order',
      description: 'Place a multi-leg (2-4 leg) option spread limit order with ref_id idempotency and agentic check.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          ref_id: { type: 'string' },
          direction: { type: 'string', enum: ['debit', 'credit'] },
          price: { type: 'string' },
          quantity: { type: 'integer', minimum: 1 },
          order_type: { type: 'string', enum: ['limit'] },
          time_in_force: { type: 'string', enum: ['gfd', 'gtc'] },
          market_hours: { type: 'string', enum: ['regular_hours', 'regular_curb_hours', 'regular_curb_overnight_hours'] },
          opening_strategy: { type: 'string' },
          legs: {
            type: 'array',
            minItems: 2,
            maxItems: 4,
            items: {
              type: 'object',
              properties: {
                option_id: { type: 'string' },
                side: { type: 'string', enum: ['buy', 'sell'] },
                position_effect: { type: 'string', enum: ['open', 'close'] },
                ratio_quantity: { type: 'integer', minimum: 1, maximum: 10 },
              },
              required: ['option_id', 'side', 'position_effect'],
            },
          },
        },
        required: ['account_number', 'ref_id', 'direction', 'price', 'quantity', 'legs'],
      },
    },
    {
      name: 'cancel_option_order',
      description: 'Cancel an active single-leg or multi-leg option order by order_id.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          order_id: { type: 'string' },
        },
        required: ['order_id'],
      },
    },
    {
      name: 'get_index_quotes',
      description: 'Get real-time values for one or more market indexes by instrument ID or symbol.',
      inputSchema: {
        type: 'object',
        properties: {
          instrument_ids: { type: ['null', 'array'], items: { type: 'string' } },
          symbols: { type: ['null', 'array'], items: { type: 'string' } },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'get_watchlists',
      description: "List the user's watchlists, including user-created custom lists.",
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'get_watchlist_items',
      description: 'List the items in a watchlist by list_id.',
      inputSchema: {
        type: 'object',
        properties: {
          list_id: { type: 'string' },
        },
        required: ['list_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_option_watchlist',
      description: "List single-leg option contracts on the user's options watchlist.",
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'add_option_to_watchlist',
      description: "Add option contracts to the user's options watchlist.",
      inputSchema: {
        type: 'object',
        properties: {
          option_ids: { type: ['null', 'array'], items: { type: 'string' } },
          position_type: { type: 'string' },
        },
        required: ['option_ids'],
        additionalProperties: false,
      },
    },
    {
      name: 'remove_option_from_watchlist',
      description: "Remove option contracts from the user's options watchlist.",
      inputSchema: {
        type: 'object',
        properties: {
          option_ids: { type: ['null', 'array'], items: { type: 'string' } },
          position_type: { type: 'string' },
        },
        required: ['option_ids'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_earnings_results',
      description: 'Get recent and upcoming earnings for ONE equity symbol.',
      inputSchema: {
        type: 'object',
        properties: {
          symbol: { type: 'string' },
        },
        required: ['symbol'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_realized_pnl',
      description: "Get a customer's realized profit & loss for an account over a time window.",
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          span: { type: 'string' },
          start_date: { type: 'string' },
          end_date: { type: 'string' },
          asset_classes: { type: ['null', 'array'], items: { type: 'string' } },
          display_currency: { type: 'string' },
          timezone: { type: 'string' },
        },
        required: ['account_number'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_equity_price_book',
      description: 'Get a real-time bid/ask Level 2 order book snapshot for equity symbols (max 4).',
      inputSchema: {
        type: 'object',
        properties: {
          symbols: { type: ['null', 'array'], items: { type: 'string' } },
        },
        required: ['symbols'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_option_historicals',
      description: 'Get OHLC price bars for one or more option contracts across an explicit time range.',
      inputSchema: {
        type: 'object',
        properties: {
          instrument_ids: { type: ['null', 'array'], items: { type: 'string' } },
          start_time: { type: 'string' },
          end_time: { type: 'string' },
          interval: { type: 'string' },
          bounds: { type: 'string' },
        },
        required: ['instrument_ids', 'start_time'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_trade_approvals',
      description: 'List pending trade approvals waiting on the customer for an agentic account.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          asset_class: { type: 'string' },
          cursor: { type: 'string' },
          approval_ids: { type: ['null', 'array'], items: { type: 'string' } },
        },
        required: ['account_number'],
        additionalProperties: false,
      },
    },
    {
      name: 'get_equity_orders',
      description: 'List equity (stock/ETF) orders for an account with optional status/symbol filtering.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          symbol: { type: 'string' },
          status: { type: 'string', enum: ['all', 'open', 'filled', 'cancelled'] },
          cursor: { type: 'string' },
        },
        required: ['account_number'],
        additionalProperties: false,
      },
    },
    {
      name: 'review_equity_order',
      description: 'Dry-run review of an equity (stock/ETF) order before placement.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          symbol: { type: 'string' },
          side: { type: 'string', enum: ['buy', 'sell'] },
          order_type: { type: 'string', enum: ['market', 'limit', 'stop', 'stop_limit'] },
          quantity: { type: ['number', 'string'] },
          dollar_amount: { type: ['number', 'string'] },
          price: { type: 'string' },
          stop_price: { type: 'string' },
          time_in_force: { type: 'string', enum: ['gfd', 'gtc'] },
          market_hours: { type: 'string', enum: ['regular_hours', 'extended_hours', 'all_day_hours'] },
        },
        required: ['account_number', 'symbol', 'side'],
        additionalProperties: false,
      },
    },
    {
      name: 'place_equity_order',
      description: 'Place an equity (stock/ETF) order on an agentic-enabled account.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          ref_id: { type: 'string' },
          symbol: { type: 'string' },
          side: { type: 'string', enum: ['buy', 'sell'] },
          order_type: { type: 'string', enum: ['market', 'limit', 'stop', 'stop_limit'] },
          quantity: { type: ['number', 'string'] },
          dollar_amount: { type: ['number', 'string'] },
          price: { type: 'string' },
          stop_price: { type: 'string' },
          time_in_force: { type: 'string', enum: ['gfd', 'gtc'] },
          market_hours: { type: 'string', enum: ['regular_hours', 'extended_hours', 'all_day_hours'] },
        },
        required: ['account_number', 'symbol', 'side'],
        additionalProperties: false,
      },
    },
    {
      name: 'cancel_equity_order',
      description: 'Cancel an open equity (stock/ETF) order by order_id.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          order_id: { type: 'string' },
        },
        required: ['order_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'replace_equity_order',
      description: 'Replace price or quantity on an open equity (stock/ETF) order.',
      inputSchema: {
        type: 'object',
        properties: {
          account_number: { type: 'string' },
          order_id: { type: 'string' },
          price: { type: 'string' },
          stop_price: { type: 'string' },
          quantity: { type: ['number', 'string'] },
          time_in_force: { type: 'string', enum: ['gfd', 'gtc'] },
        },
        required: ['order_id', 'price'],
        additionalProperties: false,
      },
    },
  ];
}

function normalizeFault(spec: FaultSpec): NormalizedFault {
  return typeof spec === 'string' ? { type: spec } : { ...spec };
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!verifier || !challenge) return false;
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
  return constantTimeEqual(computed, challenge);
}

function isWorkingOrderState(state: SimOptionOrder['state']): boolean {
  return state === 'queued' || state === 'confirmed' || state === 'partially_filled';
}

function asString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function asStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out;
}

function parsePositiveInt(val: unknown): number | null {
  const num = typeof val === 'number' ? val : typeof val === 'string' ? Number(val) : NaN;
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

export class FakeRobinhoodMcpServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly accessTokenTtlMs: number;
  private readonly authCodeTtlMs: number;
  private readonly devBypassTokenValue: string | null;

  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly sockets = new Set<Socket>();

  private state: SimBrokerState;
  private toolDefinitions: McpToolDefinition[];

  // OAuth 2.1 state
  private readonly oauthClients = new Map<string, RegisteredOAuthClient>();
  private readonly authCodes = new Map<string, IssuedAuthCode>();
  private readonly tokenFamilies = new Map<string, TokenFamily>();
  private readonly accessTokens = new Map<string, IssuedAccessToken>();
  private readonly refreshTokens = new Map<string, IssuedRefreshToken>();
  private refreshCount = 0;

  // MCP session state
  private readonly activeSessions = new Set<string>();

  // Fault injection & test observability
  private readonly faultQueues = new Map<string, NormalizedFault[]>();
  private readonly partialFillOnCancel = new Map<string, PartialFillOnCancelRule>();
  private laggedPositionSnapshot: LaggedPositionSnapshot | null = null;
  private readonly callLog: CallLogEntry[] = [];
  private callSeq = 0;

  // Simulated index quotes & options watchlist
  private readonly indexQuotes = new Map<string, { valueSubCents: number; prevCloseSubCents: number }>();
  private readonly optionWatchlist = new Map<string, 'long' | 'short'>();

  constructor(options: FakeRobinhoodMcpServerOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    this.accessTokenTtlMs = (options.accessTokenTtlSec ?? 3600) * 1000;
    this.authCodeTtlMs = (options.authCodeTtlSec ?? 120) * 1000;
    this.devBypassTokenValue =
      options.devBypassToken === true
        ? 'rh-dev-sim-bypass-token'
        : typeof options.devBypassToken === 'string' && options.devBypassToken.length > 0
          ? options.devBypassToken
          : null;

    this.state = createSeedState(options.nowMs);
    this.seedEnrichedSimState();
    this.toolDefinitions = buildDefaultToolDefinitions();
    this.installDevBypassTokenIfEnabled();
  }

  private seedEnrichedSimState(): void {
    this.indexQuotes.clear();
    this.indexQuotes.set('VIX', { valueSubCents: 164_200, prevCloseSubCents: 171_000 });
    this.indexQuotes.set('SPX', { valueSubCents: 58_425_000, prevCloseSubCents: 58_102_500 });
    this.indexQuotes.set('NDX', { valueSubCents: 205_854_000, prevCloseSubCents: 204_100_000 });
    this.indexQuotes.set('RUT', { valueSubCents: 22_451_000, prevCloseSubCents: 22_320_000 });

    this.optionWatchlist.clear();
    for (const inst of this.state.instruments.values()) {
      if (inst.symbol === 'SPY' && inst.optionType === 'call') {
        this.optionWatchlist.set(inst.optionId, 'long');
        break;
      }
    }
  }

  private installDevBypassTokenIfEnabled(): void {
    if (!this.devBypassTokenValue) return;
    const familyId = 'fam-dev-bypass';
    this.tokenFamilies.set(familyId, {
      familyId,
      clientId: 'dev-bypass-client',
      scope: 'trading',
      revoked: false,
    });
    this.accessTokens.set(this.devBypassTokenValue, {
      token: this.devBypassTokenValue,
      familyId,
      scope: 'trading',
      expiresAtMs: Date.now() + 86_400_000 * 365,
      expiredManually: false,
    });
  }

  public async start(): Promise<ServerAddressInfo> {
    if (this.server) {
      return {
        host: this.host,
        port: this.boundPort,
        baseUrl: this.getBaseUrl(),
        mcpUrl: this.getMcpUrl(),
      };
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, {
            error: 'internal_server_error',
            message: err instanceof Error ? err.message : String(err),
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });

    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind FakeRobinhoodMcpServer TCP address');
    }

    this.server = server;
    this.boundPort = addr.port;

    return {
      host: this.host,
      port: this.boundPort,
      baseUrl: this.getBaseUrl(),
      mcpUrl: this.getMcpUrl(),
    };
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;

    const closedPromise = new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
    if (typeof srv.closeIdleConnections === 'function') {
      srv.closeIdleConnections();
    }
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    if (typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
    await closedPromise;
  }

  public getPort(): number {
    return this.boundPort;
  }

  public getBaseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  public getMcpUrl(): string {
    return `${this.getBaseUrl()}/mcp/trading`;
  }

  public getDevBypassToken(): string | null {
    return this.devBypassTokenValue;
  }

  public reset(nowMs?: number): void {
    this.state = createSeedState(nowMs);
    this.seedEnrichedSimState();
    this.toolDefinitions = buildDefaultToolDefinitions();
    this.faultQueues.clear();
    this.partialFillOnCancel.clear();
    this.laggedPositionSnapshot = null;
    this.callLog.length = 0;
    this.callSeq = 0;
    this.oauthClients.clear();
    this.authCodes.clear();
    this.tokenFamilies.clear();
    this.accessTokens.clear();
    this.refreshTokens.clear();
    this.refreshCount = 0;
    this.activeSessions.clear();
    this.installDevBypassTokenIfEnabled();
  }

  // --- Programmatic Fault Injection & Simulation Controls ---

  public injectNextCallFault(toolName: string, fault: FaultSpec): void {
    const queue = this.faultQueues.get(toolName) ?? [];
    queue.push(normalizeFault(fault));
    this.faultQueues.set(toolName, queue);
  }

  public clearFaults(): void {
    this.faultQueues.clear();
    this.partialFillOnCancel.clear();
    this.laggedPositionSnapshot = null;
  }

  public setPartialFillOnCancel(brokerOrderId: string, filledQty: number, positionLagReads = 0): void {
    if (!Number.isInteger(filledQty) || filledQty < 0) {
      throw new Error(`Invalid filledQty: ${filledQty}`);
    }
    if (!Number.isInteger(positionLagReads) || positionLagReads < 0) {
      throw new Error(`Invalid positionLagReads: ${positionLagReads}`);
    }
    this.partialFillOnCancel.set(brokerOrderId, { filledQty, positionLagReads });
  }

  public setQuote(optionId: string, patch: QuotePatch): SimOptionQuote {
    const quote = this.state.quotes.get(optionId);
    const inst = this.state.instruments.get(optionId);
    if (!quote || !inst) {
      throw new Error(`Unknown optionId for setQuote: ${optionId}`);
    }

    const parsePricePatch = (
      subVal: number | undefined,
      strValA: string | number | undefined,
      strValB: string | number | undefined,
    ): number | undefined => {
      if (typeof subVal === 'number' && Number.isFinite(subVal)) return Math.round(subVal);
      if (strValA !== undefined) return parseDecimalToSubCents(strValA) as number;
      if (strValB !== undefined) return parseDecimalToSubCents(strValB) as number;
      return undefined;
    };

    const nextBid = parsePricePatch(patch.bidSubCents, patch.bid, patch.bid_price);
    const nextAsk = parsePricePatch(patch.askSubCents, patch.ask, patch.ask_price);
    const nextMark = parsePricePatch(patch.markSubCents, patch.mark, patch.mark_price);
    const nextLast = parsePricePatch(patch.lastTradeSubCents, patch.last, patch.last_trade_price);
    const nextPrior = parsePricePatch(patch.priorCloseSubCents, patch.priorClose, patch.previous_close_price);

    if (nextBid !== undefined) quote.bidSubCents = Math.max(0, nextBid);
    if (nextAsk !== undefined) quote.askSubCents = Math.max(0, nextAsk);
    if (nextMark !== undefined) {
      quote.markSubCents = Math.max(0, nextMark);
    } else if (nextBid !== undefined || nextAsk !== undefined) {
      quote.markSubCents = roundToTick(
        Math.round((quote.bidSubCents + quote.askSubCents) / 2),
        inst.minTicks,
        'nearest',
      ) as number;
    }
    if (nextLast !== undefined) quote.lastTradeSubCents = Math.max(0, nextLast);
    if (nextPrior !== undefined) quote.priorCloseSubCents = Math.max(0, nextPrior);

    const bidSz = patch.bidSize ?? patch.bid_size;
    const askSz = patch.askSize ?? patch.ask_size;
    if (typeof bidSz === 'number') quote.bidSize = Math.max(0, Math.round(bidSz));
    if (typeof askSz === 'number') quote.askSize = Math.max(0, Math.round(askSz));
    if (typeof patch.delta === 'number') quote.delta = patch.delta;
    if (typeof patch.gamma === 'number') quote.gamma = patch.gamma;
    if (typeof patch.theta === 'number') quote.theta = patch.theta;
    if (typeof patch.vega === 'number') quote.vega = patch.vega;
    const iv = patch.impliedVolatility ?? patch.implied_volatility;
    if (typeof iv === 'number') quote.impliedVolatility = iv;
    const oi = patch.openInterest ?? patch.open_interest;
    if (typeof oi === 'number') quote.openInterest = Math.max(0, Math.round(oi));
    if (typeof patch.volume === 'number') quote.volume = Math.max(0, Math.round(patch.volume));

    quote.updatedAtMs = typeof patch.updatedAtMs === 'number' ? Math.round(patch.updatedAtMs) : Date.now();
    return { ...quote };
  }

  /**
   * Subtle deterministic PRNG random walk of underlying prices, sparklines, option quotes,
   * and portfolio intraday sparkline (for `dev:sim` live feel).
   */
  public tickMarket(nowMs = Date.now()): void {
    this.state.nowMs = nowMs;

    const nextRand = (): number => {
      // Mulberry32 deterministic step
      let t = (this.state.rngState += 0x6d2b79f5);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };

    for (const eq of this.state.equityQuotes.values()) {
      const movePct = (nextRand() - 0.5) * 0.0028; // ±0.14% per tick
      const nextLast = Math.max(
        10_000,
        Math.round((eq.lastPriceSubCents * (1 + movePct)) / 100) * 100,
      );
      eq.lastPriceSubCents = nextLast;
      eq.bidSubCents = Math.max(100, nextLast - 100);
      eq.askSubCents = nextLast + 100;
      eq.updatedAtMs = nowMs;
      eq.sparkline.push(Number((nextLast / SUBCENTS_PER_DOLLAR).toFixed(2)));
      if (eq.sparkline.length > 48) {
        eq.sparkline.shift();
      }
    }

    for (const inst of this.state.instruments.values()) {
      const chain = this.state.chains.get(inst.chainId);
      const eq = this.state.equityQuotes.get(inst.symbol);
      const prevQuote = this.state.quotes.get(inst.optionId);
      if (!chain || !eq || !prevQuote) continue;
      const dte = computeDte(inst.expirationDate, nowMs);
      const repriced = priceOptionContract({
        optionId: inst.optionId,
        symbol: inst.symbol,
        underlyingSubCents: eq.lastPriceSubCents,
        previousUnderlyingSubCents: eq.previousCloseSubCents,
        strikeSubCents: inst.strikeSubCents,
        optionType: inst.optionType,
        dte,
        baseIv: chain.baseIv,
        minTicks: inst.minTicks,
        nowMs,
        existingOi: prevQuote.openInterest,
        existingVol: prevQuote.volume + Math.floor(nextRand() * 6),
      });
      this.state.quotes.set(inst.optionId, repriced);
    }

    for (const acct of this.state.accounts.values()) {
      const summary = this.computePortfolioMetrics(acct);
      acct.portfolioSparkline.push(Number((summary.totalValueCents / 100).toFixed(2)));
      if (acct.portfolioSparkline.length > 48) {
        acct.portfolioSparkline.shift();
      }
    }

    for (const [sym, idxQ] of this.indexQuotes.entries()) {
      const vol = sym === 'VIX' ? 0.008 : 0.0018;
      const movePct = (nextRand() - 0.5) * vol;
      idxQ.valueSubCents = Math.max(10_000, Math.round((idxQ.valueSubCents * (1 + movePct)) / 100) * 100);
    }
  }

  public mutateToolSchema(
    toolName: string,
    mutateFn: (schema: McpToolDefinition) => McpToolDefinition | void,
  ): void {
    const idx = this.toolDefinitions.findIndex((t) => t.name === toolName);
    if (idx === -1) {
      throw new Error(`Unknown MCP tool for mutateToolSchema: ${toolName}`);
    }
    const existing = this.toolDefinitions[idx];
    if (!existing) return;
    const copy = structuredClone(existing);
    const replaced = mutateFn(copy);
    this.toolDefinitions[idx] = replaced ?? copy;
  }

  public resetToolSchemas(): void {
    this.toolDefinitions = buildDefaultToolDefinitions();
  }

  public forceExpireAccessToken(): void {
    for (const entry of this.accessTokens.values()) {
      entry.expiredManually = true;
    }
  }

  public invalidateSessions(): void {
    this.activeSessions.clear();
  }

  public getRefreshCount(): number {
    return this.refreshCount;
  }

  public getCallLog(): CallLogEntry[] {
    return this.callLog.map((e) => ({ ...e, args: { ...e.args } }));
  }

  public clearCallLog(): void {
    this.callLog.length = 0;
  }

  public getSeedBrokerState(): SimBrokerState {
    return this.state;
  }

  // --- HTTP Router ---

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', this.getBaseUrl());
    const pathname = url.pathname;

    // 1. OAuth 2.1 Discovery Metadata (RFC 9728 & RFC 8414)
    if (
      method === 'GET' &&
      (pathname === '/.well-known/oauth-protected-resource/mcp/trading' ||
        pathname === '/.well-known/oauth-protected-resource')
    ) {
      sendJson(res, 200, {
        resource: this.getMcpUrl(),
        authorization_servers: [this.getMcpUrl()],
        scopes_supported: ['trading'],
        bearer_methods_supported: ['header'],
      });
      return;
    }

    if (
      method === 'GET' &&
      (pathname === '/.well-known/oauth-authorization-server/mcp/trading' ||
        pathname === '/.well-known/oauth-authorization-server')
    ) {
      const base = this.getBaseUrl();
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth2/token/`,
        registration_endpoint: `${base}/oauth/trading/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: ['trading'],
      });
      return;
    }

    // 2. OAuth 2.1 DCR
    if (method === 'POST' && pathname === '/oauth/trading/register') {
      await this.handleOAuthRegister(req, res);
      return;
    }

    // 3. OAuth 2.1 Authorize (PKCE S256)
    if (method === 'GET' && pathname === '/oauth/authorize') {
      this.handleOAuthAuthorize(url, res);
      return;
    }

    // 4. OAuth 2.1 Token Exchange & Single-Use Rotating Refresh Token
    if (method === 'POST' && (pathname === '/oauth2/token/' || pathname === '/oauth2/token')) {
      await this.handleOAuthToken(req, res);
      return;
    }

    // 5. MCP Streamable HTTP Endpoint (/mcp/trading)
    if (pathname === '/mcp/trading') {
      if (method === 'GET') {
        sendJson(
          res,
          405,
          { error: 'method_not_allowed', message: 'GET SSE stream is not supported; use POST' },
          { allow: 'POST' },
        );
        return;
      }
      if (method === 'DELETE') {
        const sessionId = this.getHeaderValue(req, 'mcp-session-id');
        if (sessionId && this.activeSessions.delete(sessionId)) {
          res.writeHead(200);
          res.end();
        } else {
          sendJson(res, 404, { error: 'session_not_found' });
        }
        return;
      }
      if (method === 'POST') {
        await this.handleMcpPost(req, res);
        return;
      }
      sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      return;
    }

    // 6. Test/Playwright Control Endpoints
    if (method === 'POST' && pathname === '/sim/control') {
      await this.handleSimControl(req, res);
      return;
    }
    if (method === 'GET' && pathname === '/sim/stats') {
      sendJson(res, 200, {
        refreshCount: this.refreshCount,
        callLog: this.getCallLog(),
        activeSessionCount: this.activeSessions.size,
        orderCount: this.state.orders.size,
      });
      return;
    }

    sendJson(res, 404, { error: 'not_found', path: pathname });
  }

  private getHeaderValue(req: IncomingMessage, name: string): string | undefined {
    const val = req.headers[name.toLowerCase()];
    if (Array.isArray(val)) return val[0];
    return typeof val === 'string' ? val : undefined;
  }

  // --- OAuth 2.1 Handlers ---

  private async handleOAuthRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readRequestBody(req);
    let body: Record<string, unknown>;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Invalid JSON body' });
      return;
    }

    const redirectUris = asStringArray(body['redirect_uris']);
    if (!redirectUris || redirectUris.length === 0) {
      sendJson(res, 400, {
        error: 'invalid_client_metadata',
        error_description: 'redirect_uris must be a non-empty array of valid URIs',
      });
      return;
    }

    for (const uri of redirectUris) {
      try {
        new URL(uri);
      } catch {
        sendJson(res, 400, {
          error: 'invalid_redirect_uri',
          error_description: `Invalid redirect_uri: ${uri}`,
        });
        return;
      }
    }

    const clientId = `rh_sim_client_${crypto.randomBytes(12).toString('hex')}`;
    const issuedAtSec = Math.floor(Date.now() / 1000);
    const client: RegisteredOAuthClient = {
      clientId,
      clientName: asString(body['client_name']) ?? 'Better Robinhood',
      redirectUris,
      grantTypes: asStringArray(body['grant_types']) ?? ['authorization_code', 'refresh_token'],
      responseTypes: asStringArray(body['response_types']) ?? ['code'],
      tokenEndpointAuthMethod: asString(body['token_endpoint_auth_method']) ?? 'none',
      issuedAtSec,
    };
    this.oauthClients.set(clientId, client);

    sendJson(res, 201, {
      client_id: client.clientId,
      client_id_issued_at: client.issuedAtSec,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      grant_types: client.grantTypes,
      response_types: client.responseTypes,
      token_endpoint_auth_method: client.tokenEndpointAuthMethod,
    });
  }

  private handleOAuthAuthorize(url: URL, res: ServerResponse): void {
    const responseType = url.searchParams.get('response_type');
    const clientId = url.searchParams.get('client_id');
    const redirectUri = url.searchParams.get('redirect_uri');
    const codeChallenge = url.searchParams.get('code_challenge');
    const codeChallengeMethod = url.searchParams.get('code_challenge_method');
    const state = url.searchParams.get('state');
    const scope = url.searchParams.get('scope') ?? 'trading';

    if (responseType !== 'code') {
      sendJson(res, 400, { error: 'unsupported_response_type', error_description: 'response_type must be code' });
      return;
    }
    if (!clientId) {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'Missing client_id' });
      return;
    }
    const client = this.oauthClients.get(clientId);
    if (!client) {
      sendJson(res, 400, { error: 'unauthorized_client', error_description: 'Unknown client_id' });
      return;
    }
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'Unregistered or missing redirect_uri' });
      return;
    }
    if (!codeChallenge) {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'PKCE code_challenge is required' });
      return;
    }
    if (codeChallengeMethod !== 'S256') {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'code_challenge_method must be S256' });
      return;
    }
    if (!state) {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'Missing state parameter' });
      return;
    }

    const code = `rh_code_${crypto.randomBytes(18).toString('base64url')}`;
    this.authCodes.set(code, {
      code,
      clientId,
      redirectUri,
      codeChallenge,
      scope,
      expiresAtMs: Date.now() + this.authCodeTtlMs,
      used: false,
    });

    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', state);

    res.writeHead(302, { location: target.toString() });
    res.end();
  }

  private async handleOAuthToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readRequestBody(req);
    const contentType = (this.getHeaderValue(req, 'content-type') ?? '').toLowerCase();
    const params = new Map<string, string>();

    if (contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string') params.set(k, v);
        }
      } catch {
        sendJson(res, 400, { error: 'invalid_request', error_description: 'Invalid JSON body' });
        return;
      }
    } else {
      const form = new URLSearchParams(raw);
      for (const [k, v] of form.entries()) {
        params.set(k, v);
      }
    }

    // Extract client_id from Basic Authorization if omitted from body
    const authHeader = this.getHeaderValue(req, 'authorization');
    if (!params.has('client_id') && authHeader?.startsWith('Basic ')) {
      const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
      const colonIdx = decoded.indexOf(':');
      if (colonIdx > 0) {
        params.set('client_id', decoded.slice(0, colonIdx));
      }
    }

    const grantType = params.get('grant_type');
    if (grantType === 'authorization_code') {
      const code = params.get('code') ?? '';
      const redirectUri = params.get('redirect_uri') ?? '';
      const clientId = params.get('client_id') ?? '';
      const codeVerifier = params.get('code_verifier') ?? '';

      const record = this.authCodes.get(code);
      if (!record || record.used || Date.now() > record.expiresAtMs) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid, used, or expired authorization code' });
        return;
      }
      if (record.clientId !== clientId || record.redirectUri !== redirectUri) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id or redirect_uri mismatch' });
        return;
      }
      if (!verifyPkceS256(codeVerifier, record.codeChallenge)) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE code_verifier verification failed' });
        return;
      }

      record.used = true;
      const familyId = `fam_${crypto.randomBytes(12).toString('hex')}`;
      this.tokenFamilies.set(familyId, {
        familyId,
        clientId,
        scope: record.scope,
        revoked: false,
      });

      const issued = this.issueTokenPair(familyId, clientId, record.scope);
      sendJson(res, 200, {
        access_token: issued.accessToken,
        token_type: 'Bearer',
        expires_in: Math.round(this.accessTokenTtlMs / 1000),
        refresh_token: issued.refreshToken,
        scope: record.scope,
      });
      return;
    }

    if (grantType === 'refresh_token') {
      const rt = params.get('refresh_token') ?? '';
      const clientId = params.get('client_id');
      const record = this.refreshTokens.get(rt);
      if (!record) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Unknown refresh token' });
        return;
      }

      const family = this.tokenFamilies.get(record.familyId);
      if (!family || family.revoked) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Token family has been revoked' });
        return;
      }

      if (clientId && clientId !== record.clientId) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' });
        return;
      }

      // Single-use rotating refresh token reuse detection -> REVOKE ENTIRE CHAIN!
      if (record.used) {
        family.revoked = true;
        sendJson(res, 400, {
          error: 'invalid_grant',
          error_description: 'Refresh token reuse detected; entire token chain revoked',
        });
        return;
      }

      record.used = true;
      this.refreshCount += 1;
      const issued = this.issueTokenPair(family.familyId, family.clientId, family.scope);
      sendJson(res, 200, {
        access_token: issued.accessToken,
        token_type: 'Bearer',
        expires_in: Math.round(this.accessTokenTtlMs / 1000),
        refresh_token: issued.refreshToken,
        scope: family.scope,
      });
      return;
    }

    if (grantType === 'dev_bypass' && this.devBypassTokenValue) {
      const entry = this.accessTokens.get(this.devBypassTokenValue);
      if (entry) {
        entry.expiredManually = false;
        entry.expiresAtMs = Date.now() + 86_400_000 * 365;
      }
      sendJson(res, 200, {
        access_token: this.devBypassTokenValue,
        token_type: 'Bearer',
        expires_in: 86_400,
        scope: 'trading',
      });
      return;
    }

    sendJson(res, 400, { error: 'unsupported_grant_type', error_description: `Unsupported grant_type: ${grantType ?? ''}` });
  }

  private issueTokenPair(
    familyId: string,
    clientId: string,
    scope: string,
  ): { accessToken: string; refreshToken: string } {
    const accessToken = `rh_at_${crypto.randomBytes(20).toString('base64url')}`;
    const refreshToken = `rh_rt_${crypto.randomBytes(20).toString('base64url')}`;
    this.accessTokens.set(accessToken, {
      token: accessToken,
      familyId,
      scope,
      expiresAtMs: Date.now() + this.accessTokenTtlMs,
      expiredManually: false,
    });
    this.refreshTokens.set(refreshToken, {
      token: refreshToken,
      familyId,
      clientId,
      used: false,
    });
    return { accessToken, refreshToken };
  }

  private authenticateBearer(req: IncomingMessage, res: ServerResponse): boolean {
    const authHeader = this.getHeaderValue(req, 'authorization');
    const wwwAuth = `Bearer resource_metadata="${this.getBaseUrl()}/.well-known/oauth-protected-resource/mcp/trading", scope="trading"`;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      sendJson(
        res,
        401,
        { error: 'invalid_token', error_description: 'Missing Bearer access token' },
        { 'www-authenticate': wwwAuth },
      );
      return false;
    }

    const token = authHeader.slice(7).trim();
    const entry = this.accessTokens.get(token);
    if (!entry) {
      sendJson(
        res,
        401,
        { error: 'invalid_token', error_description: 'Unknown access token' },
        { 'www-authenticate': wwwAuth },
      );
      return false;
    }

    const family = this.tokenFamilies.get(entry.familyId);
    if (!family || family.revoked || entry.expiredManually || Date.now() > entry.expiresAtMs) {
      sendJson(
        res,
        401,
        { error: 'invalid_token', error_description: 'Access token expired or revoked' },
        { 'www-authenticate': wwwAuth },
      );
      return false;
    }

    return true;
  }

  // --- MCP Streamable HTTP JSON-RPC Handler ---

  private popFault(key: string): NormalizedFault | undefined {
    const queue = this.faultQueues.get(key);
    if (!queue || queue.length === 0) return undefined;
    const next = queue.shift();
    if (queue.length === 0) this.faultQueues.delete(key);
    return next;
  }

  private async handleMcpPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authenticateBearer(req, res)) {
      return;
    }

    const raw = await readRequestBody(req);
    let rpc: JsonRpcRequest;
    try {
      rpc = JSON.parse(raw) as JsonRpcRequest;
    } catch {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: rpc?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC request' },
      });
      return;
    }

    const incomingSessionId = this.getHeaderValue(req, 'mcp-session-id');

    // `initialize` starts a fresh MCP session
    if (rpc.method === 'initialize') {
      const sessionId = crypto.randomUUID();
      this.activeSessions.add(sessionId);
      const requestedVersion = asString(rpc.params?.['protocolVersion']) ?? DEFAULT_PROTOCOL_VERSION;
      sendJson(
        res,
        200,
        {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          result: {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: 'robinhood-trading-mcp-sim',
              version: '0.1.0',
            },
          },
        },
        { 'mcp-session-id': sessionId },
      );
      return;
    }

    // All non-initialize methods must present an active session ID
    if (!incomingSessionId) {
      sendJson(res, 400, {
        error: 'missing_session_id',
        message: 'Mcp-Session-Id header is required after initialize',
      });
      return;
    }
    if (!this.activeSessions.has(incomingSessionId)) {
      sendJson(res, 404, {
        error: 'session_not_found',
        message: 'MCP session expired or invalid; re-initialize required',
      });
      return;
    }

    // Notifications (no `id` or `notifications/*`) -> 202 Accepted
    if (rpc.method === 'notifications/initialized' || rpc.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    if (rpc.method === 'ping') {
      sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id, result: {} });
      return;
    }

    if (rpc.method === 'tools/list') {
      const fault = this.popFault('tools/list');
      if (fault) {
        if (this.applyPreExecutionFault(fault, incomingSessionId, rpc.id, req, res)) {
          return;
        }
      }
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: structuredClone(this.toolDefinitions),
        },
      });
      return;
    }

    if (rpc.method === 'tools/call') {
      const params = rpc.params ?? {};
      const toolName = asString(params['name']);
      const toolArgs =
        params['arguments'] && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments'])
          ? (params['arguments'] as Record<string, unknown>)
          : {};

      if (!toolName) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpc.id,
          error: { code: -32602, message: 'Missing tools/call name parameter' },
        });
        return;
      }

      const fault = this.popFault(toolName) ?? this.popFault('*');
      this.callLog.push({
        seq: ++this.callSeq,
        tsMs: Date.now(),
        toolName,
        args: { ...toolArgs },
        faultApplied: fault?.type ?? null,
      });

      if (fault && fault.type !== 'ACCEPT_THEN_DROP' && fault.type !== 'AWAITING_APPROVAL') {
        if (this.applyPreExecutionFault(fault, incomingSessionId, rpc.id, req, res)) {
          return;
        }
      }

      const toolOutcome = this.executeTool(toolName, toolArgs, {
        forceAwaitingApproval: fault?.type === 'AWAITING_APPROVAL',
      });

      // ACCEPT_THEN_DROP: order was already booked in broker state above — now fail the transport!
      if (fault?.type === 'ACCEPT_THEN_DROP') {
        if (fault.mode === 'destroy_socket') {
          req.socket.destroy();
          return;
        }
        sendJson(res, 502, {
          error: 'bad_gateway',
          message: 'Upstream connection dropped after accepting request',
        });
        return;
      }

      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: toolOutcome.isError
          ? {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(toolOutcome.payload) }],
            }
          : {
              content: [{ type: 'text', text: JSON.stringify(toolOutcome.payload) }],
            },
      });
      return;
    }

    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: rpc.id,
      error: { code: -32601, message: `Method not found: ${rpc.method}` },
    });
  }

  private applyPreExecutionFault(
    fault: NormalizedFault,
    sessionId: string,
    rpcId: string | number | null,
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    switch (fault.type) {
      case 'SESSION_EXPIRED_404':
        this.activeSessions.delete(sessionId);
        sendJson(res, 404, { error: 'session_expired', message: 'MCP session expired' });
        return true;

      case 'RATE_LIMIT_HTTP_429': {
        const retrySec = fault.retryAfterSeconds ?? 5;
        sendJson(
          res,
          429,
          { error: 'RATE_LIMITED', retry_after_seconds: retrySec, message: 'Too many requests' },
          { 'retry-after': String(retrySec) },
        );
        return true;
      }

      case 'RATE_LIMIT_MCP_IS_ERROR': {
        const retrySec = fault.retryAfterSeconds ?? 5;
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: 'RATE_LIMITED', retry_after_seconds: retrySec }),
              },
            ],
          },
        });
        return true;
      }

      case 'DROP_BEFORE_ACCEPT':
        if (fault.mode === 'destroy_socket') {
          req.socket.destroy();
          return true;
        }
        sendJson(res, 502, {
          error: 'bad_gateway',
          message: 'Upstream dropped request before acceptance',
        });
        return true;

      case 'REJECT':
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: 'ORDER_REJECTED',
                  reason: fault.reason ?? 'Broker rejected request',
                }),
              },
            ],
          },
        });
        return true;

      default:
        return false;
    }
  }

  // --- Tool Dispatch ---

  private executeTool(
    toolName: string,
    args: Record<string, unknown>,
    opts: { forceAwaitingApproval: boolean },
  ): { isError: boolean; payload: unknown } {
    switch (toolName) {
      case 'get_accounts':
        return { isError: false, payload: this.toolGetAccounts() };
      case 'get_portfolio':
        return this.toolGetPortfolio(args);
      case 'get_equity_positions':
        return { isError: false, payload: this.toolGetEquityPositions(args) };
      case 'get_option_positions':
        return { isError: false, payload: this.toolGetOptionPositions(args) };
      case 'get_option_orders':
        return { isError: false, payload: this.toolGetOptionOrders(args) };
      case 'get_option_chains':
        return { isError: false, payload: this.toolGetOptionChains(args) };
      case 'get_option_instruments':
        return { isError: false, payload: this.toolGetOptionInstruments(args) };
      case 'get_option_quotes':
        return this.toolGetOptionQuotes(args);
      case 'get_equity_quotes':
        return this.toolGetEquityQuotes(args);
      case 'get_equity_historicals':
        return this.toolGetEquityHistoricals(args);
      case 'review_option_order':
        return this.toolReviewOptionOrder(args);
      case 'place_option_order':
        return this.toolPlaceOptionOrder(args, opts.forceAwaitingApproval);
      case 'place_multi_leg_option_order':
        return this.toolPlaceMultiLegOptionOrder(args, opts.forceAwaitingApproval);
      case 'cancel_option_order':
        return this.toolCancelOptionOrder(args);
      case 'get_index_quotes':
        return this.toolGetIndexQuotes(args);
      case 'get_watchlists':
        return this.toolGetWatchlists();
      case 'get_watchlist_items':
        return this.toolGetWatchlistItems(args);
      case 'get_option_watchlist':
        return this.toolGetOptionWatchlist();
      case 'add_option_to_watchlist':
        return this.toolAddOptionToWatchlist(args);
      case 'remove_option_from_watchlist':
        return this.toolRemoveOptionFromWatchlist(args);
      case 'get_earnings_results':
        return this.toolGetEarningsResults(args);
      case 'get_realized_pnl':
        return this.toolGetRealizedPnl(args);
      case 'get_equity_price_book':
        return this.toolGetEquityPriceBook(args);
      case 'get_option_historicals':
        return this.toolGetOptionHistoricals(args);
      case 'get_trade_approvals':
        return this.toolGetTradeApprovals(args);
      case 'get_equity_orders':
        return { isError: false, payload: this.toolGetEquityOrders(args) };
      case 'review_equity_order':
        return this.toolReviewEquityOrder(args);
      case 'place_equity_order':
        return this.toolPlaceEquityOrder(args, opts.forceAwaitingApproval);
      case 'cancel_equity_order':
        return this.toolCancelEquityOrder(args);
      case 'replace_equity_order':
        return this.toolReplaceEquityOrder(args);
      default:
        return {
          isError: true,
          payload: { error: 'UNKNOWN_TOOL', message: `Unknown tool: ${toolName}` },
        };
    }
  }

  private computePortfolioMetrics(acct: SimAccount): {
    totalValueCents: number;
    equityValueCents: number;
    optionsValueCents: number;
    cashCents: number;
    buyingPowerCents: number;
    optionsBuyingPowerCents: number;
    dayPnlCents: number;
    dayPnlPct: number;
  } {
    const currentOptMv = computeOptionsMarketValueCents(this.state, acct.accountNumber);
    const currentEqMv = computeEquityMarketValueCents(this.state, acct.accountNumber);
    const cashDelta = acct.cashCents - acct.baseCashCents;
    const optDelta = currentOptMv - acct.baseOptionsMarketValueCents;
    const eqDelta = currentEqMv - acct.baseEquityMarketValueCents;
    const liveDelta = cashDelta + optDelta + eqDelta;

    const totalValueCents = acct.baseTotalValueCents + liveDelta;
    const dayPnlCents = acct.baseDayPnlCents + liveDelta;
    const dayPnlPct =
      acct.basePreviousCloseCents > 0
        ? Number(((dayPnlCents / acct.basePreviousCloseCents) * 100).toFixed(2))
        : 0;

    return {
      totalValueCents,
      equityValueCents: currentEqMv,
      optionsValueCents: currentOptMv,
      cashCents: acct.cashCents,
      buyingPowerCents: acct.buyingPowerCents,
      optionsBuyingPowerCents: acct.optionsBuyingPowerCents,
      dayPnlCents,
      dayPnlPct,
    };
  }

  private toolGetAccounts(): unknown {
    const results = Array.from(this.state.accounts.values()).map((a) => ({
      account_number: a.accountNumber,
      type: a.type,
      brokerage_account_type: a.brokerageAccountType,
      agentic_allowed: a.agenticAllowed,
      option_level: a.optionLevel,
      state: a.state,
      day_trade_count: a.dayTradeCount,
      cash: (a.cashCents / 100).toFixed(2),
      buying_power: (a.buyingPowerCents / 100).toFixed(2),
      options_buying_power: (a.optionsBuyingPowerCents / 100).toFixed(2),
    }));
    return { results };
  }

  private toolGetPortfolio(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const accountNumber = asString(args['account_number']) ?? 'RH-AG-4821';
    const acct = this.state.accounts.get(accountNumber);
    if (!acct) {
      return {
        isError: true,
        payload: { error: 'ACCOUNT_NOT_FOUND', message: `Unknown account_number: ${accountNumber}` },
      };
    }
    const m = this.computePortfolioMetrics(acct);
    return {
      isError: false,
      payload: {
        account_number: acct.accountNumber,
        total_value: (m.totalValueCents / 100).toFixed(2),
        equity: (m.totalValueCents / 100).toFixed(2),
        equity_value: (m.equityValueCents / 100).toFixed(2),
        options_value: (m.optionsValueCents / 100).toFixed(2),
        cash: (m.cashCents / 100).toFixed(2),
        buying_power: (m.buyingPowerCents / 100).toFixed(2),
        options_buying_power: (m.optionsBuyingPowerCents / 100).toFixed(2),
        day_pnl: (m.dayPnlCents / 100).toFixed(2),
        day_pnl_pct: m.dayPnlPct,
        previous_close: (acct.basePreviousCloseCents / 100).toFixed(2),
        intraday_sparkline: [...acct.portfolioSparkline],
        as_of: new Date(this.state.nowMs).toISOString(),
      },
    };
  }

  private toolGetEquityPositions(args: Record<string, unknown>): unknown {
    const accountNumber = asString(args['account_number']);
    const nonzero = args['nonzero'] !== false;
    const filtered = this.state.equityPositions.filter((p) => {
      if (accountNumber && p.accountNumber !== accountNumber) return false;
      if (nonzero && p.quantity <= 0) return false;
      return true;
    });

    const results = filtered.map((p) => {
      const q = this.state.equityQuotes.get(p.symbol);
      const acct = this.state.accounts.get(p.accountNumber);
      const lastSub = q ? q.lastPriceSubCents : p.averageBuyPriceSubCents;
      const bidSub = q ? q.bidSubCents : lastSub;
      const askSub = q ? q.askSubCents : lastSub;
      const prevSub = q ? q.previousCloseSubCents : lastSub;
      const heldForSells = this.computeWorkingEquitySellQty(p.accountNumber, p.symbol);
      const heldForCollateral = p.sharesHeldForOptionsCollateral ?? 0;
      const pendingOptionsEvents = p.sharesPendingFromOptionsEvents ?? 0;
      return {
        account_number: p.accountNumber,
        instrument_id: `eq-inst-${p.symbol.toLowerCase()}`,
        symbol: p.symbol,
        quantity: p.quantity.toFixed(4),
        shares_held_for_sells: heldForSells.toFixed(4),
        shares_held_for_options_collateral: heldForCollateral.toFixed(4),
        shares_pending_from_options_events: pendingOptionsEvents.toFixed(4),
        average_buy_price: (p.averageBuyPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        last_trade_price: (lastSub / SUBCENTS_PER_DOLLAR).toFixed(4),
        bid_price: (bidSub / SUBCENTS_PER_DOLLAR).toFixed(4),
        ask_price: (askSub / SUBCENTS_PER_DOLLAR).toFixed(4),
        previous_close: (prevSub / SUBCENTS_PER_DOLLAR).toFixed(4),
        tradable: acct?.agenticAllowed ?? false,
      };
    });
    return { results };
  }

  private computeWorkingEquitySellQty(accountNumber: string, symbol: string): number {
    let total = 0;
    for (const ord of this.state.equityOrders.values()) {
      if (ord.accountNumber !== accountNumber || ord.symbol !== symbol) continue;
      if (ord.side !== 'sell' || !isWorkingOrderState(ord.state)) continue;
      total += ord.remainingQuantity;
    }
    return Number(total.toFixed(6));
  }

  private serializeEquityOrder(ord: SimEquityOrder): Record<string, unknown> {
    return {
      id: ord.id,
      order_id: ord.id,
      ref_id: ord.refId,
      account_number: ord.accountNumber,
      instrument_id: `eq-inst-${ord.symbol.toLowerCase()}`,
      symbol: ord.symbol,
      side: ord.side,
      type: ord.orderType,
      order_type: ord.orderType,
      time_in_force: ord.timeInForce,
      market_hours: ord.marketHours,
      quantity: ord.quantity.toFixed(6).replace(/\.?0+$/, ''),
      cumulative_quantity: ord.processedQuantity.toFixed(6).replace(/\.?0+$/, ''),
      processed_quantity: ord.processedQuantity.toFixed(6).replace(/\.?0+$/, ''),
      remaining_quantity: ord.remainingQuantity.toFixed(6).replace(/\.?0+$/, ''),
      canceled_quantity: ord.canceledQuantity.toFixed(6).replace(/\.?0+$/, ''),
      price:
        ord.limitPriceSubCents !== null && ord.limitPriceSubCents > 0
          ? (ord.limitPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(
              ord.limitPriceSubCents < SUBCENTS_PER_DOLLAR && ord.limitPriceSubCents % 100 !== 0 ? 4 : 2,
            )
          : null,
      stop_price:
        ord.stopPriceSubCents !== null && ord.stopPriceSubCents > 0
          ? (ord.stopPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(
              ord.stopPriceSubCents < SUBCENTS_PER_DOLLAR && ord.stopPriceSubCents % 100 !== 0 ? 4 : 2,
            )
          : null,
      average_price:
        ord.averageFillPriceSubCents !== null && ord.averageFillPriceSubCents > 0
          ? (ord.averageFillPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(4)
          : null,
      dollar_amount: ord.notionalCents !== null ? (ord.notionalCents / 100).toFixed(2) : null,
      state: ord.state,
      is_replaceable: ord.isReplaceable,
      reject_reason: ord.rejectReason,
      placed_agent: ord.placedAgent,
      agent_initiated: ord.agentInitiated,
      created_at: new Date(ord.createdAtMs).toISOString(),
      updated_at: new Date(ord.updatedAtMs).toISOString(),
    };
  }

  private toolGetEquityOrders(args: Record<string, unknown>): unknown {
    const accountNumber = asString(args['account_number']);
    const symbolFilter = asString(args['symbol'])?.toUpperCase();
    const statusFilter = (asString(args['status']) ?? 'all').toLowerCase();
    const orders = Array.from(this.state.equityOrders.values())
      .filter((ord) => {
        if (accountNumber && ord.accountNumber !== accountNumber) return false;
        if (symbolFilter && ord.symbol !== symbolFilter) return false;
        if (statusFilter === 'open') return isWorkingOrderState(ord.state);
        if (statusFilter === 'filled') return ord.state === 'filled';
        if (statusFilter === 'cancelled') return ord.state === 'cancelled';
        return true;
      })
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
    return { results: orders.map((o) => this.serializeEquityOrder(o)), next_cursor: null };
  }

  private applyEquityFill(ord: SimEquityOrder, fillQty: number, fillPriceSubCents: number): void {
    const acct = this.state.accounts.get(ord.accountNumber);
    const totalCents = Math.round((fillPriceSubCents * fillQty) / 100);
    const existingIdx = this.state.equityPositions.findIndex(
      (p) => p.accountNumber === ord.accountNumber && p.symbol === ord.symbol,
    );

    if (ord.side === 'buy') {
      if (acct) {
        acct.cashCents = Math.max(0, acct.cashCents - totalCents);
        acct.buyingPowerCents = Math.max(0, acct.buyingPowerCents - totalCents);
        acct.optionsBuyingPowerCents = Math.max(0, acct.optionsBuyingPowerCents - totalCents);
      }
      if (existingIdx >= 0) {
        const pos = this.state.equityPositions[existingIdx]!;
        const newQty = Number((pos.quantity + fillQty).toFixed(6));
        const weightedAvg = Math.round(
          (pos.averageBuyPriceSubCents * pos.quantity + fillPriceSubCents * fillQty) / newQty,
        );
        pos.quantity = newQty;
        pos.averageBuyPriceSubCents = weightedAvg;
      } else {
        this.state.equityPositions.push({
          accountNumber: ord.accountNumber,
          symbol: ord.symbol,
          quantity: Number(fillQty.toFixed(6)),
          averageBuyPriceSubCents: fillPriceSubCents,
        });
      }
    } else {
      if (acct) {
        acct.cashCents += totalCents;
        acct.buyingPowerCents += totalCents;
        acct.optionsBuyingPowerCents += totalCents;
      }
      if (existingIdx >= 0) {
        const pos = this.state.equityPositions[existingIdx]!;
        const remaining = Number(Math.max(0, pos.quantity - fillQty).toFixed(6));
        if (remaining <= 0.000001) {
          this.state.equityPositions.splice(existingIdx, 1);
        } else {
          pos.quantity = remaining;
        }
      }
    }
  }

  private toolReviewEquityOrder(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const accountNumber = asString(args['account_number']) ?? 'RH-AG-4821';
    const symbol = (asString(args['symbol']) ?? '').toUpperCase();
    const side = (asString(args['side']) ?? 'buy').toLowerCase() as OptionSide;
    const acct = this.state.accounts.get(accountNumber);
    if (!acct) {
      return { isError: true, payload: { error: 'ACCOUNT_NOT_FOUND', message: `Unknown account: ${accountNumber}` } };
    }
    if (!acct.agenticAllowed) {
      return {
        isError: true,
        payload: { error: 'AGENTIC_TRADING_DISABLED', message: 'Account does not permit agentic equity orders.' },
      };
    }
    const q = this.state.equityQuotes.get(symbol);
    const refPriceSub = q ? (side === 'buy' ? q.askSubCents : q.bidSubCents) : 100 * SUBCENTS_PER_DOLLAR;
    const rawQty = Number(args['quantity'] ?? 0);
    const rawDollar = Number(args['dollar_amount'] ?? 0);
    const qty = rawQty > 0 ? rawQty : rawDollar > 0 && refPriceSub > 0 ? Number(((rawDollar * SUBCENTS_PER_DOLLAR) / refPriceSub).toFixed(6)) : 0;
    if (qty <= 0) {
      return { isError: true, payload: { error: 'INVALID_QUANTITY', message: 'Quantity or dollar_amount must be > 0.' } };
    }
    const estCostCents = Math.round((refPriceSub * qty) / 100);
    return {
      isError: false,
      payload: {
        account_number: accountNumber,
        symbol,
        side,
        quantity: qty,
        estimated_cost: (estCostCents / 100).toFixed(2),
        buying_power_impact: side === 'buy' ? (estCostCents / 100).toFixed(2) : '0.00',
        warnings: [],
      },
    };
  }

  private toolPlaceEquityOrder(
    args: Record<string, unknown>,
    forceAwaitingApproval = false,
  ): { isError: boolean; payload: unknown } {
    const accountNumber = asString(args['account_number']) ?? 'RH-AG-4821';
    const symbol = (asString(args['symbol']) ?? '').toUpperCase();
    const side = (asString(args['side']) ?? 'buy').toLowerCase() as OptionSide;
    const orderTypeRaw = (asString(args['order_type']) ?? asString(args['type']) ?? 'limit').toLowerCase();
    const orderType: SimEquityOrder['orderType'] =
      orderTypeRaw === 'market' || orderTypeRaw === 'stop' || orderTypeRaw === 'stop_limit'
        ? orderTypeRaw
        : 'limit';
    const tifRaw = (asString(args['time_in_force']) ?? 'gfd').toLowerCase();
    const timeInForce: 'gfd' | 'gtc' = tifRaw === 'gtc' ? 'gtc' : 'gfd';
    const mhRaw = (asString(args['market_hours']) ?? 'regular_hours').toLowerCase();
    const marketHours: SimEquityOrder['marketHours'] =
      mhRaw === 'extended_hours' || mhRaw === 'all_day_hours' ? mhRaw : 'regular_hours';
    const refId = asString(args['ref_id']) ?? `sim-eq-ref-${++this.state.orderSeq}`;

    const parseOptionalDecimalSubCents = (
      val: unknown,
      fieldName: string,
    ): { ok: true; value: number | null } | { ok: false; error: string; message: string } => {
      if (val === undefined || val === null || String(val).trim() === '') {
        return { ok: true, value: null };
      }
      try {
        const parsed = parseDecimalToSubCents(String(val)) as number;
        if (!Number.isInteger(parsed) || parsed <= 0) {
          return {
            ok: false,
            error: 'INVALID_PRICE',
            message: `${fieldName} must be a positive decimal.`,
          };
        }
        return { ok: true, value: parsed };
      } catch {
        return {
          ok: false,
          error: 'INVALID_PRICE',
          message: `Invalid ${fieldName}: ${String(val)}`,
        };
      }
    };

    const parsedLimit = parseOptionalDecimalSubCents(args['price'], 'price');
    if (!parsedLimit.ok) {
      return { isError: true, payload: { error: parsedLimit.error, message: parsedLimit.message } };
    }
    const parsedStop = parseOptionalDecimalSubCents(args['stop_price'], 'stop_price');
    if (!parsedStop.ok) {
      return { isError: true, payload: { error: parsedStop.error, message: parsedStop.message } };
    }
    const limitPriceSubCents = parsedLimit.value;
    const stopPriceSubCents = parsedStop.value;

    const rawQty = Number(args['quantity'] ?? 0);
    const rawDollar = Number(args['dollar_amount'] ?? 0);
    const notionalCents = rawDollar > 0 ? Math.round(rawDollar * 100) : null;

    const existingId = this.state.equityOrdersByRefId.get(refId);
    if (existingId) {
      const existing = this.state.equityOrders.get(existingId);
      if (existing) {
        const qtyMatches =
          notionalCents !== null
            ? existing.notionalCents === notionalCents
            : existing.notionalCents === null &&
              Number.isFinite(rawQty) &&
              Math.abs(Number(rawQty.toFixed(6)) - existing.quantity) <= 1e-6;
        const priceMatches =
          orderType === 'market' || orderType === 'stop'
            ? true
            : existing.limitPriceSubCents === limitPriceSubCents;
        const stopMatches =
          orderType === 'stop' || orderType === 'stop_limit'
            ? existing.stopPriceSubCents === stopPriceSubCents
            : true;
        const samePayload =
          existing.accountNumber === accountNumber &&
          existing.symbol === symbol &&
          existing.side === side &&
          existing.orderType === orderType &&
          qtyMatches &&
          priceMatches &&
          stopMatches;
        if (!samePayload) {
          return {
            isError: true,
            payload: {
              error: 'DUPLICATE_REF_ID_CONFLICT',
              message: `ref_id ${refId} was already used for a different equity order payload`,
            },
          };
        }
        return { isError: false, payload: { order: this.serializeEquityOrder(existing) } };
      }
    }

    const acct = this.state.accounts.get(accountNumber);
    if (!acct) {
      return { isError: true, payload: { error: 'ACCOUNT_NOT_FOUND', message: `Unknown account: ${accountNumber}` } };
    }
    if (!acct.agenticAllowed) {
      return {
        isError: true,
        payload: { error: 'AGENTIC_TRADING_DISABLED', message: 'Primary account is read-only. Switch to Agentic account.' },
      };
    }

    let q = this.state.equityQuotes.get(symbol);
    if (!q) {
      const syntheticLast = 100 * SUBCENTS_PER_DOLLAR;
      q = {
        symbol,
        lastPriceSubCents: syntheticLast,
        bidSubCents: syntheticLast - 100,
        askSubCents: syntheticLast + 100,
        previousCloseSubCents: syntheticLast,
        sparkline: [100, 100],
        updatedAtMs: this.state.nowMs,
      };
      this.state.equityQuotes.set(symbol, q);
    }

    const refPriceSub =
      limitPriceSubCents && limitPriceSubCents > 0
        ? limitPriceSubCents
        : side === 'buy'
          ? q.askSubCents || q.lastPriceSubCents
          : q.bidSubCents || q.lastPriceSubCents;
    const quantity =
      rawQty > 0
        ? Number(rawQty.toFixed(6))
        : notionalCents !== null && refPriceSub > 0
          ? Number(((notionalCents * 100) / refPriceSub).toFixed(6))
          : 0;
    if (quantity <= 0) {
      return { isError: true, payload: { error: 'INVALID_QUANTITY', message: 'Share quantity must be positive.' } };
    }

    if (side === 'sell') {
      const pos = this.state.equityPositions.find((p) => p.accountNumber === accountNumber && p.symbol === symbol);
      const heldForSells = this.computeWorkingEquitySellQty(accountNumber, symbol);
      const heldForCollateral = pos?.sharesHeldForOptionsCollateral ?? 0;
      const available = pos ? Math.max(0, Number((pos.quantity - heldForSells - heldForCollateral).toFixed(6))) : 0;
      if (quantity > available + 1e-6) {
        return {
          isError: true,
          payload: {
            error: 'INSUFFICIENT_SHARES',
            message: `Insufficient available ${symbol} shares to sell (${available} available; ${heldForCollateral} held as options collateral, ${heldForSells} in open sells).`,
          },
        };
      }
    } else {
      const estCostCents = notionalCents ?? Math.round((refPriceSub * quantity) / 100);
      if (estCostCents > acct.buyingPowerCents) {
        return {
          isError: true,
          payload: {
            error: 'INSUFFICIENT_BUYING_POWER',
            message: `Order notional ($${(estCostCents / 100).toFixed(2)}) exceeds buying power ($${(acct.buyingPowerCents / 100).toFixed(2)}).`,
          },
        };
      }
    }

    const orderId = `eq-ord-sim-${String(++this.state.orderSeq).padStart(5, '0')}`;
    const now = this.state.nowMs;

    let fillsNow = false;
    let fillPrice = side === 'buy' ? q.askSubCents || q.lastPriceSubCents : q.bidSubCents || q.lastPriceSubCents;

    if (!forceAwaitingApproval) {
      if (orderType === 'market') {
        fillsNow = true;
      } else if (orderType === 'limit' && limitPriceSubCents !== null) {
        if (side === 'buy' && limitPriceSubCents >= q.askSubCents) {
          fillsNow = true;
          fillPrice = Math.min(limitPriceSubCents, q.askSubCents);
        } else if (side === 'sell' && limitPriceSubCents <= q.bidSubCents) {
          fillsNow = true;
          fillPrice = Math.max(limitPriceSubCents, q.bidSubCents);
        }
      } else if (orderType === 'stop' && stopPriceSubCents !== null) {
        const triggered =
          (side === 'buy' && q.lastPriceSubCents >= stopPriceSubCents) ||
          (side === 'sell' && q.lastPriceSubCents <= stopPriceSubCents);
        if (triggered) fillsNow = true;
      } else if (orderType === 'stop_limit' && stopPriceSubCents !== null && limitPriceSubCents !== null) {
        const triggered =
          (side === 'buy' && q.lastPriceSubCents >= stopPriceSubCents) ||
          (side === 'sell' && q.lastPriceSubCents <= stopPriceSubCents);
        if (triggered) {
          if (side === 'buy' && limitPriceSubCents >= q.askSubCents) {
            fillsNow = true;
            fillPrice = Math.min(limitPriceSubCents, q.askSubCents);
          } else if (side === 'sell' && limitPriceSubCents <= q.bidSubCents) {
            fillsNow = true;
            fillPrice = Math.max(limitPriceSubCents, q.bidSubCents);
          }
        }
      }
    }

    const ord: SimEquityOrder = {
      id: orderId,
      refId,
      accountNumber,
      symbol,
      side,
      orderType,
      timeInForce,
      marketHours,
      limitPriceSubCents,
      stopPriceSubCents,
      averageFillPriceSubCents: fillsNow ? fillPrice : null,
      notionalCents,
      quantity,
      processedQuantity: fillsNow ? quantity : 0,
      remainingQuantity: fillsNow ? 0 : quantity,
      canceledQuantity: 0,
      state: forceAwaitingApproval ? 'queued' : fillsNow ? 'filled' : 'confirmed',
      isReplaceable: !fillsNow && !forceAwaitingApproval && (orderType === 'limit' || orderType === 'stop_limit'),
      rejectReason: null,
      placedAgent: 'better-robinhood-cockpit',
      agentInitiated: true,
      createdAtMs: now,
      updatedAtMs: now,
    };

    this.state.equityOrders.set(orderId, ord);
    this.state.equityOrdersByRefId.set(refId, orderId);
    if (fillsNow) {
      this.applyEquityFill(ord, quantity, fillPrice);
    }

    return { isError: false, payload: { order: this.serializeEquityOrder(ord) } };
  }

  private toolCancelEquityOrder(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const orderId = asString(args['order_id']) ?? asString(args['id']) ?? '';
    const accountNumber = asString(args['account_number']);
    if (!orderId) {
      return { isError: true, payload: { error: 'INVALID_PARAMS', message: 'order_id is required' } };
    }
    const ord = this.state.equityOrders.get(orderId);
    if (!ord) {
      return { isError: true, payload: { error: 'ORDER_NOT_FOUND', message: `Equity order not found: ${orderId}` } };
    }
    if (accountNumber && ord.accountNumber !== accountNumber) {
      return {
        isError: true,
        payload: {
          error: 'ACCOUNT_MISMATCH',
          message: `Equity order ${orderId} does not belong to account ${accountNumber}`,
        },
      };
    }
    const owningAcct = this.state.accounts.get(ord.accountNumber);
    if (owningAcct && !owningAcct.agenticAllowed) {
      return {
        isError: true,
        payload: {
          error: 'ACCOUNT_NOT_AGENTIC',
          message: `Account ${ord.accountNumber} is read-only and cannot cancel equity orders`,
        },
      };
    }
    if (!isWorkingOrderState(ord.state)) {
      return {
        isError: true,
        payload: {
          error: 'ORDER_NOT_CANCELLABLE',
          message: `Equity order ${orderId} is already in terminal state "${ord.state}"`,
          state: ord.state,
        },
      };
    }
    ord.canceledQuantity = ord.remainingQuantity;
    ord.remainingQuantity = 0;
    ord.state = 'cancelled';
    ord.isReplaceable = false;
    ord.updatedAtMs = this.state.nowMs;
    return { isError: false, payload: { order: this.serializeEquityOrder(ord) } };
  }

  private toolReplaceEquityOrder(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const orderId = asString(args['order_id']) ?? asString(args['id']) ?? '';
    const accountNumber = asString(args['account_number']);
    if (!orderId) {
      return { isError: true, payload: { error: 'INVALID_PARAMS', message: 'order_id is required' } };
    }
    const ord = this.state.equityOrders.get(orderId);
    if (!ord) {
      return { isError: true, payload: { error: 'ORDER_NOT_FOUND', message: `Equity order not found: ${orderId}` } };
    }
    if (accountNumber && ord.accountNumber !== accountNumber) {
      return {
        isError: true,
        payload: {
          error: 'ACCOUNT_MISMATCH',
          message: `Equity order ${orderId} does not belong to account ${accountNumber}`,
        },
      };
    }
    const owningAcct = this.state.accounts.get(ord.accountNumber);
    if (owningAcct && !owningAcct.agenticAllowed) {
      return {
        isError: true,
        payload: {
          error: 'ACCOUNT_NOT_AGENTIC',
          message: `Account ${ord.accountNumber} is read-only and cannot replace equity orders`,
        },
      };
    }
    if (!isWorkingOrderState(ord.state)) {
      return { isError: true, payload: { error: 'ORDER_NOT_OPEN', message: `Cannot replace order in state ${ord.state}` } };
    }

    let newLimit: number;
    try {
      if (args['price'] === undefined || args['price'] === null || String(args['price']).trim() === '') {
        throw new Error('missing price');
      }
      newLimit = parseDecimalToSubCents(String(args['price'])) as number;
    } catch {
      return { isError: true, payload: { error: 'INVALID_PRICE', message: 'Replacement price must be a valid positive decimal.' } };
    }
    if (!Number.isInteger(newLimit) || newLimit <= 0) {
      return { isError: true, payload: { error: 'INVALID_PRICE', message: 'Replacement price must be > 0.' } };
    }

    let newStop: number | null = null;
    if (args['stop_price'] !== undefined && args['stop_price'] !== null && String(args['stop_price']).trim() !== '') {
      try {
        const parsedStop = parseDecimalToSubCents(String(args['stop_price'])) as number;
        if (!Number.isInteger(parsedStop) || parsedStop <= 0) {
          return { isError: true, payload: { error: 'INVALID_PRICE', message: 'Replacement stop_price must be > 0.' } };
        }
        newStop = parsedStop;
      } catch {
        return { isError: true, payload: { error: 'INVALID_PRICE', message: `Invalid stop_price: ${String(args['stop_price'])}` } };
      }
    }

    let newQty = ord.quantity;
    let newRemaining = ord.remainingQuantity;
    if (args['quantity'] !== undefined && args['quantity'] !== null && String(args['quantity']).trim() !== '') {
      const parsedQty = Number(args['quantity']);
      if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
        return { isError: true, payload: { error: 'INVALID_QUANTITY', message: 'Replacement quantity must be positive.' } };
      }
      newQty = Number(parsedQty.toFixed(6));
      if (newQty <= ord.processedQuantity) {
        return {
          isError: true,
          payload: {
            error: 'INVALID_QUANTITY',
            message: `Replacement quantity (${newQty}) must exceed already processed quantity (${ord.processedQuantity}).`,
          },
        };
      }
      newRemaining = Number((newQty - ord.processedQuantity).toFixed(6));
    }

    let newTif = ord.timeInForce;
    if (args['time_in_force'] !== undefined && args['time_in_force'] !== null && String(args['time_in_force']).trim() !== '') {
      const tifRaw = String(args['time_in_force']).trim().toLowerCase();
      if (tifRaw !== 'gfd' && tifRaw !== 'gtc') {
        return { isError: true, payload: { error: 'INVALID_PARAMS', message: `Invalid time_in_force: ${tifRaw}` } };
      }
      newTif = tifRaw;
    }

    if (ord.side === 'sell') {
      const pos = this.state.equityPositions.find(
        (p) => p.accountNumber === ord.accountNumber && p.symbol === ord.symbol,
      );
      const heldForOtherSells = Math.max(
        0,
        Number((this.computeWorkingEquitySellQty(ord.accountNumber, ord.symbol) - ord.remainingQuantity).toFixed(6)),
      );
      const heldForCollateral = pos?.sharesHeldForOptionsCollateral ?? 0;
      const available = pos ? Math.max(0, Number((pos.quantity - heldForOtherSells - heldForCollateral).toFixed(6))) : 0;
      if (newRemaining > available + 1e-6) {
        return {
          isError: true,
          payload: {
            error: 'INSUFFICIENT_SHARES',
            message: `Insufficient available ${ord.symbol} shares for replacement (${available} available).`,
          },
        };
      }
    } else if (owningAcct) {
      const estCostCents = Math.round((newLimit * newRemaining) / 100);
      if (estCostCents > owningAcct.buyingPowerCents) {
        return {
          isError: true,
          payload: {
            error: 'INSUFFICIENT_BUYING_POWER',
            message: `Replacement notional ($${(estCostCents / 100).toFixed(2)}) exceeds buying power ($${(owningAcct.buyingPowerCents / 100).toFixed(2)}).`,
          },
        };
      }
    }

    ord.limitPriceSubCents = newLimit;
    if (newStop !== null) {
      ord.stopPriceSubCents = newStop;
    }
    ord.quantity = newQty;
    ord.remainingQuantity = newRemaining;
    ord.timeInForce = newTif;
    ord.updatedAtMs = this.state.nowMs;

    const q = this.state.equityQuotes.get(ord.symbol);
    if (q && ord.orderType === 'limit') {
      const fillsNow =
        (ord.side === 'buy' && newLimit >= q.askSubCents) ||
        (ord.side === 'sell' && newLimit <= q.bidSubCents);
      if (fillsNow) {
        const fillPrice = ord.side === 'buy' ? Math.min(newLimit, q.askSubCents) : Math.max(newLimit, q.bidSubCents);
        const fillQty = ord.remainingQuantity;
        const prevFilled = ord.processedQuantity;
        const prevAvg = ord.averageFillPriceSubCents ?? fillPrice;
        ord.processedQuantity = ord.quantity;
        ord.remainingQuantity = 0;
        ord.averageFillPriceSubCents =
          prevFilled > 0
            ? Math.round((prevFilled * prevAvg + fillQty * fillPrice) / ord.quantity)
            : fillPrice;
        ord.state = 'filled';
        ord.isReplaceable = false;
        this.applyEquityFill(ord, fillQty, fillPrice);
      }
    }
    return { isError: false, payload: { order: this.serializeEquityOrder(ord) } };
  }

  private computeWorkingCloseQty(accountNumber: string, optionId: string, side: OptionSide): number {
    let total = 0;
    for (const ord of this.state.orders.values()) {
      if (ord.accountNumber !== accountNumber || !isWorkingOrderState(ord.state)) continue;
      for (const leg of ord.legs) {
        if (leg.optionId === optionId && leg.positionEffect === 'close' && leg.side === side) {
          total += ord.remainingQuantity * leg.ratioQuantity;
        }
      }
    }
    return total;
  }

  private toolGetOptionPositions(args: Record<string, unknown>): unknown {
    const accountNumber = asString(args['account_number']);
    const nonzero = args['nonzero'] !== false;
    const parseCsvOrArray = (val: unknown): Set<string> | null => {
      const arr = asStringArray(val);
      if (arr && arr.length > 0) return new Set(arr);
      const csv = asString(val);
      if (!csv) return null;
      const parts = csv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return parts.length > 0 ? new Set(parts) : null;
    };
    const optionIdSet = parseCsvOrArray(args['option_ids']);
    const chainIdSet = parseCsvOrArray(args['chain_ids']);
    const typeFilter = asString(args['type'])?.toLowerCase();
    const optionTypeFilter = asString(args['option_type'])?.toLowerCase();
    const expirationDateFilter = asString(args['expiration_date']);

    // Honor OMS-to-position-ledger lag if configured by setPartialFillOnCancel
    let sourcePositions: SimOptionPosition[];
    if (this.laggedPositionSnapshot && this.laggedPositionSnapshot.remainingReads > 0) {
      sourcePositions = this.laggedPositionSnapshot.positions;
      this.laggedPositionSnapshot.remainingReads -= 1;
      if (this.laggedPositionSnapshot.remainingReads <= 0) {
        this.laggedPositionSnapshot = null;
      }
    } else {
      sourcePositions = Array.from(this.state.optionPositions.values());
    }

    const filtered = sourcePositions.filter((p) => {
      if (accountNumber && p.accountNumber !== accountNumber) return false;
      if (nonzero && p.quantity <= 0) return false;
      if (optionIdSet && !optionIdSet.has(p.optionId)) return false;
      if (chainIdSet && !chainIdSet.has(p.chainId)) return false;
      if (typeFilter && p.type !== typeFilter) return false;
      if (optionTypeFilter || expirationDateFilter) {
        const inst = this.state.instruments.get(p.optionId);
        if (optionTypeFilter && inst?.optionType !== optionTypeFilter) return false;
        if (expirationDateFilter && inst?.expirationDate !== expirationDateFilter) return false;
      }
      return true;
    });

    const results = filtered.map((p) => {
      const inst = this.state.instruments.get(p.optionId);
      const acct = this.state.accounts.get(p.accountNumber);
      const pendingSellQty = p.type === 'long' ? this.computeWorkingCloseQty(p.accountNumber, p.optionId, 'sell') : 0;
      const pendingBuyQty = p.type === 'short' ? this.computeWorkingCloseQty(p.accountNumber, p.optionId, 'buy') : 0;
      return {
        id: p.id,
        account_number: p.accountNumber,
        option_id: p.optionId,
        chain_id: p.chainId,
        chain_symbol: p.symbol,
        symbol: p.symbol,
        strike_price: inst ? formatStrikeWire(inst.strikeSubCents) : '0.0000',
        expiration_date: inst?.expirationDate ?? '',
        option_type: inst?.optionType ?? 'call',
        type: p.type,
        quantity: p.quantity.toFixed(4),
        average_price: formatContractAveragePriceWire(p),
        trade_value_multiplier: p.multiplier.toFixed(4),
        pending_buy_quantity: pendingBuyQty.toFixed(4),
        pending_sell_quantity: pendingSellQty.toFixed(4),
        collateral_held_quantity: p.collateralHeldQty.toFixed(4),
        pending_exercise_quantity: p.pendingExerciseQty.toFixed(4),
        min_ticks: inst ? formatMinTicksWire(inst.minTicks) : undefined,
        tradable: acct?.agenticAllowed ?? false,
      };
    });

    return { results };
  }

  private formatOrderWire(ord: SimOptionOrder): Record<string, unknown> {
    const firstLeg = ord.legs[0];
    const inst = firstLeg ? this.state.instruments.get(firstLeg.optionId) : undefined;
    const avgFillSub =
      ord.processedQuantity > 0
        ? (ord.averageFillPriceSubCents ?? ord.limitPriceSubCents)
        : null;
    return {
      id: ord.id,
      ref_id: ord.refId,
      account_number: ord.accountNumber,
      chain_id: ord.chainId,
      chain_symbol: ord.chainSymbol,
      direction: ord.direction,
      type: ord.orderType,
      order_type: ord.orderType,
      time_in_force: ord.timeInForce,
      market_hours: ord.marketHours,
      price: formatOrderPriceWire(ord.limitPriceSubCents, inst?.minTicks),
      average_price:
        avgFillSub !== null && avgFillSub > 0
          ? formatOrderPriceWire(avgFillSub, inst?.minTicks)
          : null,
      quantity: ord.quantity.toFixed(4),
      processed_quantity: ord.processedQuantity.toFixed(4),
      pending_quantity: ord.remainingQuantity.toFixed(4),
      canceled_quantity: ord.canceledQuantity.toFixed(4),
      state: ord.state,
      is_replaceable: ord.isReplaceable,
      opening_strategy: ord.openingStrategy,
      closing_strategy: ord.closingStrategy,
      reject_reason: ord.rejectReason,
      placed_agent: ord.placedAgent,
      agent_initiated: ord.agentInitiated,
      created_at: new Date(ord.createdAtMs).toISOString(),
      updated_at: new Date(ord.updatedAtMs).toISOString(),
      legs: ord.legs.map((leg) => ({
        id: leg.id,
        option_id: leg.optionId,
        symbol: leg.symbol,
        strike_price: formatStrikeWire(leg.strikeSubCents),
        expiration_date: leg.expirationDate,
        option_type: leg.optionType,
        side: leg.side,
        position_effect: leg.positionEffect,
        ratio_quantity: leg.ratioQuantity,
      })),
    };
  }

  private toolGetOptionOrders(args: Record<string, unknown>): unknown {
    const accountNumber = asString(args['account_number']);
    const stateFilter = asString(args['state'])?.toLowerCase();
    const stateGroup = asString(args['state_group'])?.toLowerCase();
    const statesFilter = asStringArray(args['states'])?.map((s) => s.toLowerCase());
    const chainIdsRaw = asString(args['chain_ids']);
    const chainIdSet = chainIdsRaw
      ? new Set(
          chainIdsRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        )
      : null;
    const placedAgentFilter = asString(args['placed_agent']);
    const agentInitiatedFilter =
      typeof args['agent_initiated'] === 'boolean' ? args['agent_initiated'] : undefined;
    const refIdFilter = asString(args['ref_id']);
    const orderIdFilter = asString(args['order_id']);

    const list = Array.from(this.state.orders.values())
      .filter((ord) => {
        if (accountNumber && ord.accountNumber !== accountNumber) return false;
        if (stateFilter && ord.state.toLowerCase() !== stateFilter) return false;
        if (stateGroup === 'open' && !isWorkingOrderState(ord.state)) return false;
        if (stateGroup === 'closed' && isWorkingOrderState(ord.state)) return false;
        if (statesFilter && statesFilter.length > 0 && !statesFilter.includes(ord.state.toLowerCase())) return false;
        if (chainIdSet && chainIdSet.size > 0 && !chainIdSet.has(ord.chainId)) return false;
        if (placedAgentFilter && ord.placedAgent !== placedAgentFilter) return false;
        if (agentInitiatedFilter !== undefined && ord.agentInitiated !== agentInitiatedFilter) {
          return false;
        }
        if (refIdFilter && ord.refId !== refIdFilter) return false;
        if (orderIdFilter && ord.id !== orderIdFilter) return false;
        return true;
      })
      .sort((a, b) => b.createdAtMs - a.createdAtMs);

    return {
      results: list.map((ord) => this.formatOrderWire(ord)),
    };
  }

  private toolGetOptionChains(args: Record<string, unknown>): unknown {
    const symbol = asString(args['symbol'])?.toUpperCase();
    const symbols = asStringArray(args['symbols'])?.map((s) => s.toUpperCase());
    const chainId = asString(args['chain_id']);

    const results = Array.from(this.state.chains.values())
      .filter((c) => {
        if (symbol && c.symbol !== symbol) return false;
        if (symbols && symbols.length > 0 && !symbols.includes(c.symbol)) return false;
        if (chainId && c.chainId !== chainId) return false;
        return true;
      })
      .map((c) => {
        const eq = this.state.equityQuotes.get(c.symbol);
        const last = eq ? eq.lastPriceSubCents : 0;
        const prev = eq ? eq.previousCloseSubCents : last;
        const changePct = prev > 0 ? Number((((last - prev) / prev) * 100).toFixed(2)) : 0;
        return {
          id: c.chainId,
          symbol: c.symbol,
          can_open_position: true,
          trade_value_multiplier: c.multiplier.toFixed(4),
          expiration_dates: [...c.expirationDates],
          min_ticks: formatMinTicksWire(c.minTicks),
          underlying_price: (last / SUBCENTS_PER_DOLLAR).toFixed(2),
          underlying_change_pct: changePct,
          underlying_sparkline: eq ? [...eq.sparkline] : [],
        };
      });

    return { results };
  }

  private toolGetOptionInstruments(args: Record<string, unknown>): unknown {
    const symbol = asString(args['symbol'])?.toUpperCase();
    const chainId = asString(args['chain_id']);
    const expSingle = asString(args['expiration_date']);
    const expList = asStringArray(args['expiration_dates']);
    const expSet = new Set<string>([...(expSingle ? [expSingle] : []), ...(expList ?? [])]);
    const optionType = asString(args['type']) ?? asString(args['option_type']);
    const parseCsvOrArray = (val: unknown): string[] | null => {
      const arr = asStringArray(val);
      if (arr && arr.length > 0) return arr;
      const csv = asString(val);
      if (!csv) return null;
      const parts = csv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return parts.length > 0 ? parts : null;
    };
    const requestedIds =
      parseCsvOrArray(args['ids']) ??
      parseCsvOrArray(args['option_ids']) ??
      parseCsvOrArray(args['instrument_ids']);
    const idSet = requestedIds ? new Set(requestedIds) : null;
    const stateFilter = asString(args['state']);

    const results = Array.from(this.state.instruments.values())
      .filter((inst) => {
        if (symbol && inst.symbol !== symbol) return false;
        if (chainId && inst.chainId !== chainId) return false;
        if (expSet.size > 0 && !expSet.has(inst.expirationDate)) return false;
        if (optionType && inst.optionType !== optionType) return false;
        if (idSet && !idSet.has(inst.optionId)) return false;
        if (stateFilter && inst.state !== stateFilter) return false;
        return true;
      })
      .sort((a, b) => {
        if (a.expirationDate !== b.expirationDate) return a.expirationDate.localeCompare(b.expirationDate);
        if (a.strikeSubCents !== b.strikeSubCents) return a.strikeSubCents - b.strikeSubCents;
        return a.optionType.localeCompare(b.optionType);
      })
      .map((inst) => ({
        id: inst.optionId,
        chain_id: inst.chainId,
        chain_symbol: inst.symbol,
        symbol: inst.symbol,
        expiration_date: inst.expirationDate,
        strike_price: formatStrikeWire(inst.strikeSubCents),
        type: inst.optionType,
        option_type: inst.optionType,
        state: inst.state,
        tradability: inst.tradability,
        trade_value_multiplier: inst.multiplier.toFixed(4),
        min_ticks: formatMinTicksWire(inst.minTicks),
      }));

    return { results };
  }

  private toolGetOptionQuotes(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const ids = asStringArray(args['instrument_ids']) ?? asStringArray(args['option_ids']);
    if (!ids) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'instrument_ids must be an array of option IDs' },
      };
    }

    // Exact live Robinhood behavior: > 20 instrument_ids sets closes_error and omits previous_close!
    const exceedsCloseLimit = ids.length > 20;
    const results: Record<string, unknown>[] = [];

    for (const id of ids) {
      const q = this.state.quotes.get(id);
      if (!q) continue;
      const inst = this.state.instruments.get(id);
      const rawHighBuy =
        q.bidSubCents > 0 && q.askSubCents > q.bidSubCents
          ? Math.round(q.bidSubCents + (q.askSubCents - q.bidSubCents) * 0.7)
          : q.askSubCents || q.markSubCents;
      const rawHighSell =
        q.bidSubCents > 0 && q.askSubCents > q.bidSubCents
          ? Math.round(q.bidSubCents + (q.askSubCents - q.bidSubCents) * 0.3)
          : q.bidSubCents || q.markSubCents;
      const highBuySub = Math.min(
        q.askSubCents > 0 ? q.askSubCents : rawHighBuy,
        Math.max(
          q.bidSubCents,
          inst ? (roundToTick(rawHighBuy, inst.minTicks, 'up') as number) : rawHighBuy,
        ),
      );
      const highSellSub = Math.max(
        q.bidSubCents,
        Math.min(
          q.askSubCents > 0 ? q.askSubCents : rawHighSell,
          inst ? (roundToTick(rawHighSell, inst.minTicks, 'down') as number) : rawHighSell,
        ),
      );
      const item: Record<string, unknown> = {
        instrument_id: q.optionId,
        option_id: q.optionId,
        bid_price: (q.bidSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        ask_price: (q.askSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        mark_price: (q.markSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        adjusted_mark_price: (q.markSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        high_fill_rate_buy_price: (highBuySub / SUBCENTS_PER_DOLLAR).toFixed(4),
        high_fill_rate_sell_price: (highSellSub / SUBCENTS_PER_DOLLAR).toFixed(4),
        last_trade_price: (q.lastTradeSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        bid_size: q.bidSize,
        ask_size: q.askSize,
        delta: q.delta.toFixed(4),
        gamma: q.gamma.toFixed(4),
        theta: q.theta.toFixed(4),
        vega: q.vega.toFixed(4),
        implied_volatility: q.impliedVolatility.toFixed(4),
        open_interest: q.openInterest,
        volume: q.volume,
        updated_at: new Date(q.updatedAtMs).toISOString(),
      };
      if (!exceedsCloseLimit) {
        const priorStr = (q.priorCloseSubCents / SUBCENTS_PER_DOLLAR).toFixed(4);
        item['previous_close'] = priorStr;
        item['previous_close_price'] = priorStr;
      }
      results.push(item);
    }

    const payload: Record<string, unknown> = { results };
    if (exceedsCloseLimit) {
      payload['closes_error'] =
        'Previous close data is unavailable when requesting more than 20 instrument_ids in a single batch';
    }
    return { isError: false, payload };
  }

  private toolGetEquityQuotes(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const symbols = asStringArray(args['symbols']);
    if (!symbols) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'symbols must be an array of ticker symbols' },
      };
    }

    const results: Record<string, unknown>[] = [];
    for (const rawSym of symbols) {
      const eq = this.state.equityQuotes.get(rawSym.toUpperCase());
      if (!eq) continue;
      const changePct =
        eq.previousCloseSubCents > 0
          ? Number((((eq.lastPriceSubCents - eq.previousCloseSubCents) / eq.previousCloseSubCents) * 100).toFixed(2))
          : 0;
      results.push({
        symbol: eq.symbol,
        last_trade_price: (eq.lastPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        bid_price: (eq.bidSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        ask_price: (eq.askSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        previous_close: (eq.previousCloseSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        change_pct: changePct,
        sparkline: [...eq.sparkline],
        updated_at: new Date(eq.updatedAtMs).toISOString(),
      });
    }
    return { isError: false, payload: { results } };
  }

  private toolGetEquityHistoricals(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const symbols = asStringArray(args['symbols']);
    if (!symbols || symbols.length === 0) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'symbols must be a non-empty array of ticker symbols' },
      };
    }

    const rawInterval = asString(args['interval']) ?? '5minute';
    const intervalParsed = ChartIntervalSchema.safeParse(rawInterval);
    if (!intervalParsed.success) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: `Unsupported interval: ${rawInterval}` },
      };
    }
    const interval: ChartInterval = intervalParsed.data;

    const rawBounds = asString(args['bounds']) ?? 'regular';
    const boundsParsed = ChartBoundsSchema.safeParse(rawBounds);
    if (!boundsParsed.success) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: `Unsupported bounds: ${rawBounds}` },
      };
    }
    const bounds: ChartBounds = boundsParsed.data;

    const stepSecByInterval: Record<ChartInterval, number> = {
      '15second': 15,
      '30second': 30,
      minute: 60,
      '5minute': 300,
      '10minute': 600,
      '15minute': 900,
      '30minute': 1800,
      hour: 3600,
      '4hour': 14_400,
      day: 86_400,
      week: 604_800,
      month: 2_592_000,
    };
    const stepSec = stepSecByInterval[interval];

    const endTimeStr = asString(args['end_time']);
    const parsedEndMs = endTimeStr ? Date.parse(endTimeStr) : Number.NaN;
    const endMs = Number.isFinite(parsedEndMs) ? parsedEndMs : this.state.nowMs;

    const barCount = 100;
    const barTimestampsSec: number[] = [];
    if (interval === 'day') {
      const endDate = new Date(endMs);
      let cursorMs = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate(), 13, 30, 0);
      while (barTimestampsSec.length < barCount) {
        const dow = new Date(cursorMs).getUTCDay();
        if (dow !== 0 && dow !== 6) {
          barTimestampsSec.push(Math.floor(cursorMs / 1000));
        }
        cursorMs -= 86_400_000;
      }
      barTimestampsSec.reverse();
    } else if (interval === 'week') {
      const endDate = new Date(endMs);
      const daysSinceMonday = (endDate.getUTCDay() + 6) % 7;
      let cursorMs = Date.UTC(
        endDate.getUTCFullYear(),
        endDate.getUTCMonth(),
        endDate.getUTCDate() - daysSinceMonday,
        13,
        30,
        0,
      );
      while (barTimestampsSec.length < barCount) {
        barTimestampsSec.push(Math.floor(cursorMs / 1000));
        cursorMs -= 7 * 86_400_000;
      }
      barTimestampsSec.reverse();
    } else if (interval === 'month') {
      const endDate = new Date(endMs);
      let year = endDate.getUTCFullYear();
      let month = endDate.getUTCMonth();
      while (barTimestampsSec.length < barCount) {
        barTimestampsSec.push(Math.floor(Date.UTC(year, month, 1, 13, 30, 0) / 1000));
        month -= 1;
        if (month < 0) {
          month = 11;
          year -= 1;
        }
      }
      barTimestampsSec.reverse();
    } else {
      const endBucketSec = Math.floor(endMs / 1000 / stepSec) * stepSec;
      for (let i = 0; i < barCount; i++) {
        barTimestampsSec.push(endBucketSec - (barCount - 1 - i) * stepSec);
      }
    }

    const hashSeed = (key: string): number => {
      let h = 2166136261;
      for (let i = 0; i < key.length; i++) {
        h ^= key.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return h >>> 0;
    };

    const makeRng = (seedKey: string): (() => number) => {
      let s = hashSeed(seedKey) || 1;
      return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
      };
    };

    const uniqueSymbols = [...new Set(symbols.map((s) => s.toUpperCase()))].slice(0, 20);
    const results: Array<Record<string, unknown>> = [];

    for (const sym of uniqueSymbols) {
      const canonSym = resolveIndexQuoteSymbol(sym);
      const eq = this.state.equityQuotes.get(sym);
      const idxQ = this.indexQuotes.get(sym) ?? this.indexQuotes.get(canonSym);
      const rng = makeRng(`hist:${sym}:${interval}:${bounds}`);
      const spot = eq
        ? eq.lastPriceSubCents / SUBCENTS_PER_DOLLAR
        : idxQ
          ? idxQ.valueSubCents / SUBCENTS_PER_DOLLAR
          : Number((65 + (hashSeed(sym) % 380) + rng() * 0.99).toFixed(2));
      const prevClose = eq
        ? eq.previousCloseSubCents / SUBCENTS_PER_DOLLAR
        : idxQ
          ? idxQ.prevCloseSubCents / SUBCENTS_PER_DOLLAR
          : Number((spot * (0.988 + rng() * 0.024)).toFixed(2));
      const chain = Array.from(this.state.chains.values()).find((c) => c.symbol === sym);
      const baseIv = chain?.baseIv ?? 0.28;

      // Scale bar-level volatility realistically with timeframe
      const barAnnualFrac = stepSec / (252 * 6.5 * 3600);
      const maxSigma = interval === 'month' ? 0.075 : interval === 'week' ? 0.05 : 0.035;
      const sigmaBar = Math.max(0.0005, Math.min(maxSigma, baseIv * Math.sqrt(barAnnualFrac) * 1.15));
      const startPrice =
        interval === 'day'
          ? Math.max(1, Number((spot * (0.91 + rng() * 0.16)).toFixed(4)))
          : interval === 'week'
            ? Math.max(1, Number((spot * (0.78 + rng() * 0.36)).toFixed(4)))
            : interval === 'month'
              ? Math.max(1, Number((spot * (0.62 + rng() * 0.56)).toFixed(4)))
              : interval === '4hour'
                ? Math.max(1, Number((spot * (0.94 + rng() * 0.12)).toFixed(4)))
                : Math.max(1, prevClose);

      // Build deterministic Brownian bridge so series exhibits momentum waves and lands cleanly at live spot
      const walk: number[] = [0];
      const phase1 = rng() * Math.PI * 2;
      const phase2 = rng() * Math.PI * 2;
      for (let i = 1; i <= barCount; i++) {
        const t = i / barCount;
        const waveStep =
          (Math.sin(t * Math.PI * 4.5 + phase1) * 0.35 + Math.cos(t * Math.PI * 9 + phase2) * 0.2) * sigmaBar;
        const noiseStep = (rng() - 0.5) * 2.1 * sigmaBar;
        walk.push(walk[i - 1]! + waveStep + noiseStep);
      }
      const walkEnd = walk[barCount]!;

      const baseVol =
        sym === 'SPY'
          ? 240_000
          : sym === 'NVDA'
            ? 320_000
            : sym === 'QQQ' || sym === 'TSLA'
              ? 185_000
              : 95_000;
      const volTimeScale = Math.max(0.15, Math.sqrt(stepSec / 300));

      const bars: Array<Record<string, unknown>> = [];
      let prevBarClose = startPrice;

      for (let i = 0; i < barCount; i++) {
        const frac = (i + 1) / barCount;
        const bridgeOffset = walk[i + 1]! - frac * walkEnd;
        const linearTarget = startPrice + (spot - startPrice) * frac;
        const rawClose = i === barCount - 1 ? spot : Math.max(0.01, linearTarget + spot * bridgeOffset);
        const close = Number(rawClose.toFixed(4));
        const hasSessionGap =
          interval === 'day' || interval === 'week' || interval === 'month' || interval === '4hour';
        const openGap = hasSessionGap && i > 0 ? (rng() - 0.5) * sigmaBar * 0.45 * prevBarClose : 0;
        const open = Number(Math.max(0.01, i === 0 ? startPrice : prevBarClose + openGap).toFixed(4));

        const bodyHigh = Math.max(open, close);
        const bodyLow = Math.min(open, close);
        const wickScale = Math.max(0.01, spot * sigmaBar * (0.45 + rng() * 0.65));
        const upperWick = wickScale * (0.1 + rng() * 0.9);
        const lowerWick = wickScale * (0.1 + rng() * 0.9);
        const high = Number((bodyHigh + upperWick).toFixed(4));
        const low = Number(Math.max(0.01, bodyLow - lowerWick).toFixed(4));

        // U-shaped intraday volume curve + range-driven volume spikes
        const uShape = 1 + 0.85 * Math.pow(2 * frac - 1, 2);
        const rangeRatio = (high - low) / Math.max(0.01, spot * sigmaBar);
        const spike = rng() > 0.88 ? 1.8 + rng() * 1.4 : 0.7 + rng() * 0.65;
        const volume = Math.max(100, Math.round(baseVol * volTimeScale * uShape * (0.65 + rangeRatio * 0.45) * spike));

        const session =
          bounds === 'regular'
            ? 'reg'
            : bounds === '24_5' && i >= Math.floor(barCount * 0.8)
              ? 'overnight'
              : i < Math.floor(barCount * 0.15)
                ? 'pre'
                : i >= Math.floor(barCount * 0.85)
                  ? 'post'
                  : 'reg';

        bars.push({
          begins_at: new Date(barTimestampsSec[i]! * 1000).toISOString(),
          open_price: open.toFixed(4),
          high_price: high.toFixed(4),
          low_price: low.toFixed(4),
          close_price: close.toFixed(4),
          volume,
          session,
        });
        prevBarClose = close;
      }

      results.push({
        symbol: sym,
        interval,
        bounds,
        bars,
      });
    }

    return {
      isError: false,
      payload: {
        data: { results },
        guide: 'Simulated equity historicals',
      },
    };
  }

  private toolGetIndexQuotes(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const requested = asStringArray(args['symbols'])?.map((s) => s.toUpperCase()) ?? ['VIX', 'SPX', 'NDX'];
    const results: Array<Record<string, unknown>> = [];
    for (const sym of requested) {
      const q = this.indexQuotes.get(sym);
      if (!q) continue;
      const changePct =
        q.prevCloseSubCents > 0
          ? Number((((q.valueSubCents - q.prevCloseSubCents) / q.prevCloseSubCents) * 100).toFixed(2))
          : 0;
      results.push({
        symbol: sym,
        value: (q.valueSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        previous_close: (q.prevCloseSubCents / SUBCENTS_PER_DOLLAR).toFixed(4),
        change_pct: changePct,
        updated_at: new Date(this.state.nowMs).toISOString(),
      });
    }
    return {
      isError: false,
      payload: {
        data: { results },
        guide: 'Simulated index quotes',
      },
    };
  }

  private toolGetWatchlists(): { isError: boolean; payload: unknown } {
    return {
      isError: false,
      payload: {
        data: {
          results: [
            { id: 'wl-sim-core', display_name: 'Core Momentum', owner_type: 'custom' },
            { id: 'wl-sim-tech', display_name: 'Semis & AI', owner_type: 'custom' },
          ],
        },
        guide: 'Simulated watchlists',
      },
    };
  }

  private toolGetWatchlistItems(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const listId = asString(args['list_id']);
    if (!listId) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'list_id is required' },
      };
    }
    const itemsByList: Record<string, string[]> = {
      'wl-sim-core': ['SPY', 'QQQ', 'NVDA', 'TSLA', 'AMD', 'META'],
      'wl-sim-tech': ['MSFT', 'AMZN', 'PLTR', 'COIN'],
    };
    const syms = itemsByList[listId] ?? [];
    return {
      isError: false,
      payload: {
        data: {
          results: syms.map((symbol) => ({
            list_id: listId,
            object_type: 'instrument',
            symbol,
          })),
        },
        guide: 'Simulated watchlist items',
      },
    };
  }

  private toolGetOptionWatchlist(): { isError: boolean; payload: unknown } {
    const results: Array<Record<string, unknown>> = [];
    for (const [optionId, positionType] of this.optionWatchlist.entries()) {
      const inst = this.state.instruments.get(optionId);
      results.push({
        option_ids: [optionId],
        option_id: optionId,
        position_type: positionType,
        symbol: inst?.symbol ?? 'SPY',
        strike_price: inst ? formatStrikeWire(inst.strikeSubCents) : '0.0000',
        expiration_date: inst?.expirationDate ?? '',
        option_type: inst?.optionType ?? 'call',
      });
    }
    return {
      isError: false,
      payload: {
        data: { results },
        guide: 'Simulated options watchlist',
      },
    };
  }

  private toolAddOptionToWatchlist(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const optionIds = asStringArray(args['option_ids']);
    if (!optionIds || optionIds.length === 0) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'option_ids must be a non-empty array' },
      };
    }
    const posRaw = asString(args['position_type'])?.toLowerCase();
    const positionType: 'long' | 'short' = posRaw === 'short' ? 'short' : 'long';
    for (const id of optionIds) {
      this.optionWatchlist.set(id, positionType);
    }
    return {
      isError: false,
      payload: {
        data: { added: optionIds, position_type: positionType },
        guide: 'Added option contracts to simulated watchlist',
      },
    };
  }

  private toolRemoveOptionFromWatchlist(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const optionIds = asStringArray(args['option_ids']);
    if (!optionIds || optionIds.length === 0) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'option_ids must be a non-empty array' },
      };
    }
    const posRaw = asString(args['position_type'])?.toLowerCase();
    const positionType: 'long' | 'short' = posRaw === 'short' ? 'short' : 'long';
    for (const id of optionIds) {
      this.optionWatchlist.delete(id);
    }
    return {
      isError: false,
      payload: {
        data: { removed: optionIds, position_type: positionType },
        guide: 'Removed option contracts from simulated watchlist',
      },
    };
  }

  private toolGetEarningsResults(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const symbol = asString(args['symbol'])?.toUpperCase();
    if (!symbol) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'symbol is required' },
      };
    }

    const upcomingBySymbol: Record<string, { daysOut: number; timing: 'am' | 'pm'; epsEst: string }> = {
      NVDA: { daysOut: 5, timing: 'pm', epsEst: '0.89' },
      AMD: { daysOut: 8, timing: 'pm', epsEst: '1.08' },
      TSLA: { daysOut: 12, timing: 'pm', epsEst: '0.72' },
      AAPL: { daysOut: 19, timing: 'pm', epsEst: '2.35' },
      META: { daysOut: 24, timing: 'pm', epsEst: '6.15' },
      MSFT: { daysOut: 28, timing: 'pm', epsEst: '3.22' },
    };

    const schedule = upcomingBySymbol[symbol];
    if (!schedule) {
      return {
        isError: false,
        payload: {
          data: { results: [] },
          guide: 'Simulated earnings results (no upcoming earnings for ETF/symbol)',
        },
      };
    }

    const addEtDays = (daysOffset: number): string => {
      const todayEt = getEasternParts(this.state.nowMs).dateStr;
      const parts = todayEt.split('-').map(Number);
      const utcMs = Date.UTC(parts[0] ?? 2026, (parts[1] ?? 1) - 1, (parts[2] ?? 1) + daysOffset, 12, 0, 0);
      return new Date(utcMs).toISOString().slice(0, 10);
    };

    const results = [
      {
        symbol,
        year: Number(addEtDays(-90).slice(0, 4)),
        quarter: 1,
        eps: { estimate: schedule.epsEst, actual: (Number(schedule.epsEst) + 0.04).toFixed(2) },
        report: { date: addEtDays(-90), timing: schedule.timing, verified: true },
      },
      {
        symbol,
        year: Number(addEtDays(schedule.daysOut).slice(0, 4)),
        quarter: 2,
        eps: { estimate: schedule.epsEst, actual: null },
        report: { date: addEtDays(schedule.daysOut), timing: schedule.timing, verified: true },
      },
    ];

    return {
      isError: false,
      payload: {
        data: { results },
        guide: 'Simulated earnings results',
      },
    };
  }

  private toolGetRealizedPnl(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const accountNumber = asString(args['account_number']);
    if (!accountNumber) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'account_number is required' },
      };
    }
    const acct = this.state.accounts.get(accountNumber);
    if (!acct) {
      return {
        isError: true,
        payload: { error: 'ACCOUNT_NOT_FOUND', message: `Unknown account_number: ${accountNumber}` },
      };
    }
    const span = (asString(args['span']) ?? '3month').toLowerCase();
    const baseBySpan: Record<string, number> = {
      day: 34_500,
      week: 89_000,
      month: 184_250,
      '3month': 412_500,
      ytd: 641_025,
      year: 825_000,
      all: 1_240_000,
    };
    const totalCents = (baseBySpan[span] ?? 184_250) + acct.realizedPnlCents;
    return {
      isError: false,
      payload: {
        data: {
          account_number: acct.accountNumber,
          span,
          total_realized_pnl: (totalCents / 100).toFixed(2),
          totals: {
            realized_pnl: (totalCents / 100).toFixed(2),
            closing_trades: span === 'day' ? 4 : 38,
          },
        },
        guide: 'Simulated realized P&L',
      },
    };
  }

  private toolGetEquityPriceBook(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const symbols = asStringArray(args['symbols']);
    if (!symbols || symbols.length === 0) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'symbols must be a non-empty array' },
      };
    }

    const hashSeed = (key: string): number => {
      let h = 2166136261;
      for (let i = 0; i < key.length; i++) {
        h ^= key.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return h >>> 0;
    };

    const results: Array<Record<string, unknown>> = [];
    for (const rawSym of symbols.slice(0, 4)) {
      const sym = rawSym.toUpperCase();
      const eq = this.state.equityQuotes.get(sym);
      const midSub = eq
        ? eq.lastPriceSubCents
        : (100 + (hashSeed(sym) % 300)) * SUBCENTS_PER_DOLLAR;
      const topBidSub = Math.max(100, (eq ? eq.bidSubCents : midSub - 100));
      const topAskSub = Math.max(topBidSub + 100, (eq ? eq.askSubCents : midSub + 100));
      const seed = hashSeed(`l2:${sym}`);

      const bids: Array<{ price: string; quantity: number }> = [];
      const asks: Array<{ price: string; quantity: number }> = [];
      for (let lvl = 0; lvl < 10; lvl++) {
        const bidPx = Math.max(100, topBidSub - lvl * 100);
        const askPx = topAskSub + lvl * 100;
        const bidQty = (2 + ((seed + lvl * 37) % 42)) * 100;
        const askQty = (2 + ((seed + lvl * 53 + 11) % 42)) * 100;
        bids.push({ price: (bidPx / SUBCENTS_PER_DOLLAR).toFixed(4), quantity: bidQty });
        asks.push({ price: (askPx / SUBCENTS_PER_DOLLAR).toFixed(4), quantity: askQty });
      }
      results.push({ symbol: sym, bids, asks });
    }

    return {
      isError: false,
      payload: {
        data: { results },
        guide: 'Simulated Level 2 equity price book',
      },
    };
  }

  private toolGetOptionHistoricals(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const ids = asStringArray(args['instrument_ids']);
    if (!ids || ids.length === 0) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'instrument_ids must be a non-empty array' },
      };
    }
    const startTime = asString(args['start_time']);
    if (!startTime) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'start_time is required' },
      };
    }

    const interval = asString(args['interval']) ?? '5minute';
    const stepByInterval: Record<string, number> = {
      '15second': 15,
      '30second': 30,
      minute: 60,
      '5minute': 300,
      '10minute': 600,
      '30minute': 1800,
      hour: 3600,
      '4hour': 14_400,
      day: 86_400,
      week: 604_800,
      month: 2_592_000,
    };
    const stepSec = stepByInterval[interval];
    if (!stepSec) {
      return {
        isError: true,
        payload: {
          error: 'INVALID_PARAMS',
          message: `Unsupported option historicals interval: ${interval}`,
        },
      };
    }

    const hashSeed = (key: string): number => {
      let h = 2166136261;
      for (let i = 0; i < key.length; i++) {
        h ^= key.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return h >>> 0;
    };

    const endMs = this.state.nowMs;
    const endBucketSec = Math.floor(endMs / 1000 / stepSec) * stepSec;
    const barCount = 60;
    const results: Array<Record<string, unknown>> = [];

    for (const optionId of ids.slice(0, 10)) {
      const q = this.state.quotes.get(optionId);
      const anchor = q && q.markSubCents > 0 ? q.markSubCents / SUBCENTS_PER_DOLLAR : 2.5;
      const prior = q && q.priorCloseSubCents > 0 ? q.priorCloseSubCents / SUBCENTS_PER_DOLLAR : anchor * 0.94;
      let s = hashSeed(`opthist:${optionId}:${interval}`) || 1;
      const rng = () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
      };

      const bars: Array<Record<string, unknown>> = [];
      let prevClose = Math.max(0.05, prior);
      for (let i = 0; i < barCount; i++) {
        const tsSec = endBucketSec - (barCount - 1 - i) * stepSec;
        const frac = (i + 1) / barCount;
        const target = prior + (anchor - prior) * frac;
        const noise = (rng() - 0.5) * anchor * 0.04;
        const close = i === barCount - 1 ? anchor : Math.max(0.01, Number((target + noise).toFixed(4)));
        const open = Number(Math.max(0.01, i === 0 ? prior : prevClose).toFixed(4));
        const high = Number((Math.max(open, close) + anchor * 0.012 * rng()).toFixed(4));
        const low = Number(Math.max(0.01, Math.min(open, close) - anchor * 0.012 * rng()).toFixed(4));
        const volume = 10 + Math.floor(rng() * 140);
        bars.push({
          begins_at: new Date(tsSec * 1000).toISOString(),
          open_price: open.toFixed(4),
          high_price: high.toFixed(4),
          low_price: low.toFixed(4),
          close_price: close.toFixed(4),
          volume,
          interpolated: false,
        });
        prevClose = close;
      }
      results.push({ instrument_id: optionId, interval, bars });
    }

    return {
      isError: false,
      payload: {
        data: { results },
        guide: 'Simulated option historicals',
      },
    };
  }

  private toolGetTradeApprovals(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const accountNumber = asString(args['account_number']);
    if (!accountNumber) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'account_number is required' },
      };
    }
    const acct = this.state.accounts.get(accountNumber);
    if (!acct) {
      return {
        isError: true,
        payload: { error: 'ACCOUNT_NOT_FOUND', message: `Unknown account_number: ${accountNumber}` },
      };
    }
    if (!acct.agenticAllowed) {
      return {
        isError: true,
        payload: {
          error: 'ACCOUNT_NOT_AGENTIC',
          message: `Account ${accountNumber} is not accessible for agentic trade approvals`,
        },
      };
    }
    const pending = Array.from(this.state.orders.values())
      .filter((ord) => ord.accountNumber === accountNumber && ord.state === 'queued' && ord.placedAgent === 'user')
      .map((ord) => ({
        id: `appr-${ord.id}`,
        order_id: ord.id,
        account_number: ord.accountNumber,
        asset_class: 'ASSET_CLASS_OPTION',
        state: 'pending',
        created_at: new Date(ord.createdAtMs).toISOString(),
      }));

    return {
      isError: false,
      payload: {
        data: { results: pending },
        guide: 'Simulated pending trade approvals',
      },
    };
  }

  private validateOrderParams(args: Record<string, unknown>):
    | {
        ok: true;
        account: SimAccount;
        instrument: SimOptionInstrument;
        side: OptionSide;
        positionEffect: PositionEffect;
        orderType: 'limit' | 'market';
        quantity: number;
        limitPriceSubCents: number;
        timeInForce: 'gfd' | 'gtc';
        marketHours: 'regular_hours' | 'regular_curb_hours';
      }
    | { ok: false; error: string; message: string } {
    const accountNumber = asString(args['account_number']);
    const optionId = asString(args['option_id']);
    const sideRaw = asString(args['side']);
    const effectRaw = asString(args['position_effect']);
    const orderTypeRaw = (asString(args['order_type']) ?? asString(args['type']) ?? 'limit').toLowerCase();
    const quantity = parsePositiveInt(args['quantity']);
    const priceRaw = args['price'];
    const tifRaw = asString(args['time_in_force']) ?? 'gfd';
    const mhRaw = asString(args['market_hours']) ?? 'regular_hours';

    if (!accountNumber || !optionId) {
      return { ok: false, error: 'INVALID_PARAMS', message: 'account_number and option_id are required' };
    }
    if (sideRaw !== 'buy' && sideRaw !== 'sell') {
      return { ok: false, error: 'INVALID_PARAMS', message: 'side must be "buy" or "sell"' };
    }
    if (effectRaw !== 'open' && effectRaw !== 'close') {
      return { ok: false, error: 'INVALID_PARAMS', message: 'position_effect must be "open" or "close"' };
    }
    if (orderTypeRaw !== 'limit' && orderTypeRaw !== 'market') {
      return { ok: false, error: 'INVALID_PARAMS', message: 'order_type must be "limit" or "market"' };
    }
    if (quantity === null) {
      return { ok: false, error: 'INVALID_PARAMS', message: 'quantity must be a positive integer' };
    }
    if (tifRaw !== 'gfd' && tifRaw !== 'gtc') {
      return { ok: false, error: 'INVALID_PARAMS', message: 'time_in_force must be "gfd" or "gtc"' };
    }
    if (mhRaw !== 'regular_hours' && mhRaw !== 'regular_curb_hours' && mhRaw !== 'regular_curb_overnight_hours') {
      return { ok: false, error: 'INVALID_PARAMS', message: 'market_hours must be "regular_hours", "regular_curb_hours", or "regular_curb_overnight_hours"' };
    }
    if (orderTypeRaw === 'market' && (tifRaw !== 'gfd' || mhRaw !== 'regular_hours')) {
      return {
        ok: false,
        error: 'INVALID_MARKET_ORDER_PARAMS',
        message: 'Market option orders require time_in_force="gfd" and market_hours="regular_hours"',
      };
    }

    const account = this.state.accounts.get(accountNumber);
    if (!account) {
      return { ok: false, error: 'ACCOUNT_NOT_FOUND', message: `Unknown account: ${accountNumber}` };
    }
    if (account.state !== 'active') {
      return { ok: false, error: 'ACCOUNT_INACTIVE', message: `Account ${accountNumber} is not active` };
    }
    if (!account.agenticAllowed) {
      return {
        ok: false,
        error: 'ACCOUNT_NOT_AGENTIC',
        message: `Account ${accountNumber} is read-only (agentic_allowed=false); trading is disabled`,
      };
    }

    const instrument = this.state.instruments.get(optionId);
    if (!instrument || instrument.state !== 'active' || instrument.tradability !== 'tradable') {
      return { ok: false, error: 'INSTRUMENT_NOT_TRADABLE', message: `Option instrument ${optionId} is not tradable` };
    }

    let limitPriceSubCents = 0;
    if (orderTypeRaw === 'limit') {
      if (typeof priceRaw !== 'string' && typeof priceRaw !== 'number') {
        return { ok: false, error: 'INVALID_PARAMS', message: 'price is required for limit orders' };
      }
      try {
        limitPriceSubCents = parseDecimalToSubCents(priceRaw) as number;
      } catch (err) {
        return {
          ok: false,
          error: 'INVALID_PRICE',
          message: err instanceof Error ? err.message : 'Invalid price format',
        };
      }
      if (limitPriceSubCents <= 0) {
        return { ok: false, error: 'INVALID_PRICE', message: 'Limit price must be positive' };
      }
      // Strict 3-field min_ticks validation!
      if (!isValidTickPrice(limitPriceSubCents, instrument.minTicks)) {
        const below = (instrument.minTicks.belowTickSubCents / SUBCENTS_PER_DOLLAR).toFixed(2);
        const above = (instrument.minTicks.aboveTickSubCents / SUBCENTS_PER_DOLLAR).toFixed(2);
        const cutoff = (instrument.minTicks.cutoffPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2);
        return {
          ok: false,
          error: 'INVALID_TICK_INCREMENT',
          message: `Price $${(limitPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} violates min_ticks (below $${cutoff}: $${below}, >= $${cutoff}: $${above}) for ${instrument.symbol}`,
        };
      }
    } else {
      const q = this.state.quotes.get(optionId);
      const nbboPx = sideRaw === 'buy' ? (q?.askSubCents ?? q?.markSubCents ?? 0) : (q?.bidSubCents ?? q?.markSubCents ?? 0);
      if (sideRaw === 'sell' && (q?.bidSubCents ?? 0) <= 0) {
        return { ok: false, error: 'NO_BID_FOR_MARKET_SELL', message: 'Cannot execute market sell with $0.00 bid' };
      }
      if (sideRaw === 'buy' && (q?.askSubCents ?? 0) <= 0) {
        return { ok: false, error: 'NO_ASK_FOR_MARKET_BUY', message: 'Cannot execute market buy with $0.00 ask' };
      }
      limitPriceSubCents = Math.max(100, nbboPx);
    }

    // Position / inventory validation
    const pos = this.state.optionPositions.get(positionKey(accountNumber, optionId));
    if (effectRaw === 'close') {
      const expectedType = sideRaw === 'sell' ? 'long' : 'short';
      if (!pos || pos.type !== expectedType) {
        return {
          ok: false,
          error: 'INSUFFICIENT_POSITION',
          message: `Cannot ${sideRaw} to close ${optionId}: no ${expectedType} position held`,
        };
      }
      const workingCloseQty = this.computeWorkingCloseQty(accountNumber, optionId, sideRaw);
      const available = pos.quantity - workingCloseQty - pos.collateralHeldQty - pos.pendingExerciseQty;
      if (quantity > available) {
        return {
          ok: false,
          error: 'INSUFFICIENT_POSITION',
          message: `Requested close qty ${quantity} exceeds available qty ${available} (held=${pos.quantity}, working=${workingCloseQty})`,
        };
      }
    } else if (pos) {
      // Prevent simultaneous long and short of the exact same contract in one account
      if (sideRaw === 'buy' && pos.type === 'short') {
        return {
          ok: false,
          error: 'CONFLICTING_POSITION_DIRECTION',
          message: `Cannot BTO ${optionId} while holding a short position; use BTC to close`,
        };
      }
      if (sideRaw === 'sell' && pos.type === 'long') {
        return {
          ok: false,
          error: 'CONFLICTING_POSITION_DIRECTION',
          message: `Cannot STO ${optionId} while holding a long position; use STC to close`,
        };
      }
    }

    return {
      ok: true,
      account,
      instrument,
      side: sideRaw,
      positionEffect: effectRaw,
      orderType: orderTypeRaw,
      quantity,
      limitPriceSubCents,
      timeInForce: tifRaw,
      marketHours: mhRaw === 'regular_curb_overnight_hours' ? 'regular_curb_hours' : mhRaw,
    };
  }

  private toolReviewOptionOrder(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const v = this.validateOrderParams(args);
    if (!v.ok) {
      return {
        isError: true,
        payload: { error: v.error, message: v.message },
      };
    }

    const notionalCents = computeNotionalCents(v.limitPriceSubCents, v.quantity, v.instrument.multiplier);
    const collateralCents =
      v.positionEffect === 'open' && v.side === 'sell'
        ? computeEstimatedShortCollateralCents({
            optionType: v.instrument.optionType,
            strikeSubCents: v.instrument.strikeSubCents,
            limitPriceSubCents: v.limitPriceSubCents,
            quantity: v.quantity,
            multiplier: v.instrument.multiplier,
          })
        : v.positionEffect === 'open' && v.side === 'buy'
          ? notionalCents
          : 0;

    const warnings: string[] = [];
    if (computeDte(v.instrument.expirationDate, this.state.nowMs) === 0) {
      warnings.push('0DTE contract expires today');
    }

    return {
      isError: false,
      payload: {
        valid: true,
        account_number: v.account.accountNumber,
        option_id: v.instrument.optionId,
        side: v.side,
        position_effect: v.positionEffect,
        direction: v.side === 'buy' ? 'debit' : 'credit',
        quantity: v.quantity,
        price: formatSubCentsToBrokerPrice(v.limitPriceSubCents, v.instrument.minTicks),
        estimated_notional: (notionalCents / 100).toFixed(2),
        estimated_collateral: (collateralCents / 100).toFixed(2),
        buying_power_impact: (collateralCents / 100).toFixed(2),
        warnings,
        errors: [],
      },
    };
  }

  private applyPositionFill(
    account: SimAccount,
    instrument: SimOptionInstrument,
    side: OptionSide,
    positionEffect: PositionEffect,
    qty: number,
    fillPriceSubCents: number,
  ): void {
    const key = positionKey(account.accountNumber, instrument.optionId);
    const existing = this.state.optionPositions.get(key);
    const mult = instrument.multiplier;
    const notionalCents = computeNotionalCents(fillPriceSubCents, qty, mult) as number;

    if (side === 'buy' && positionEffect === 'open') {
      // BTO -> long position
      if (!existing) {
        this.state.optionPositions.set(key, {
          id: `pos-sim-${String(this.state.positionSeq++).padStart(4, '0')}`,
          accountNumber: account.accountNumber,
          optionId: instrument.optionId,
          chainId: instrument.chainId,
          symbol: instrument.symbol,
          type: 'long',
          quantity: qty,
          averageCostPerShareSubCents: fillPriceSubCents,
          multiplier: mult,
          collateralHeldQty: 0,
          pendingExerciseQty: 0,
        });
      } else if (existing.type === 'long') {
        const newQty = existing.quantity + qty;
        existing.averageCostPerShareSubCents = Math.round(
          (existing.quantity * existing.averageCostPerShareSubCents + qty * fillPriceSubCents) / newQty,
        );
        existing.quantity = newQty;
      } else {
        return;
      }
      account.cashCents -= notionalCents;
      account.buyingPowerCents -= notionalCents;
      account.optionsBuyingPowerCents -= notionalCents;
      return;
    }

    if (side === 'sell' && positionEffect === 'close') {
      // STC -> reduce or close long position
      const closedQty = existing && existing.type === 'long' ? Math.min(qty, existing.quantity) : 0;
      const closedNotionalCents = computeNotionalCents(fillPriceSubCents, closedQty, mult) as number;
      if (existing && existing.type === 'long' && closedQty > 0) {
        const realizedCents = Math.round(
          ((fillPriceSubCents - existing.averageCostPerShareSubCents) * closedQty * mult) / 100,
        );
        account.realizedPnlCents += realizedCents;
        const remaining = existing.quantity - closedQty;
        if (remaining <= 0) {
          this.state.optionPositions.delete(key);
        } else {
          existing.quantity = remaining;
        }
      }
      account.cashCents += closedNotionalCents;
      account.buyingPowerCents += closedNotionalCents;
      account.optionsBuyingPowerCents += closedNotionalCents;
      return;
    }

    if (side === 'sell' && positionEffect === 'open') {
      // STO -> short position
      if (!existing) {
        this.state.optionPositions.set(key, {
          id: `pos-sim-${String(this.state.positionSeq++).padStart(4, '0')}`,
          accountNumber: account.accountNumber,
          optionId: instrument.optionId,
          chainId: instrument.chainId,
          symbol: instrument.symbol,
          type: 'short',
          quantity: qty,
          averageCostPerShareSubCents: fillPriceSubCents,
          multiplier: mult,
          collateralHeldQty: 0,
          pendingExerciseQty: 0,
        });
      } else if (existing.type === 'short') {
        const newQty = existing.quantity + qty;
        existing.averageCostPerShareSubCents = Math.round(
          (existing.quantity * existing.averageCostPerShareSubCents + qty * fillPriceSubCents) / newQty,
        );
        existing.quantity = newQty;
      } else {
        return;
      }
      const collateralCents = computeEstimatedShortCollateralCents({
        optionType: instrument.optionType,
        strikeSubCents: instrument.strikeSubCents,
        limitPriceSubCents: fillPriceSubCents,
        quantity: qty,
        multiplier: mult,
      }) as number;
      account.cashCents += notionalCents;
      account.buyingPowerCents -= collateralCents;
      account.optionsBuyingPowerCents -= collateralCents;
      return;
    }

    if (side === 'buy' && positionEffect === 'close') {
      // BTC -> reduce or close short position
      const closedQty = existing && existing.type === 'short' ? Math.min(qty, existing.quantity) : 0;
      const closedNotionalCents = computeNotionalCents(fillPriceSubCents, closedQty, mult) as number;
      if (existing && existing.type === 'short' && closedQty > 0) {
        const realizedCents = Math.round(
          ((existing.averageCostPerShareSubCents - fillPriceSubCents) * closedQty * mult) / 100,
        );
        account.realizedPnlCents += realizedCents;
        const releasedCollateral = computeEstimatedShortCollateralCents({
          optionType: instrument.optionType,
          strikeSubCents: instrument.strikeSubCents,
          limitPriceSubCents: existing.averageCostPerShareSubCents,
          quantity: closedQty,
          multiplier: mult,
        }) as number;
        account.buyingPowerCents += releasedCollateral;
        account.optionsBuyingPowerCents += releasedCollateral;
        if (instrument.optionType === 'call') {
          const eqPos = this.state.equityPositions.find(
            (p) =>
              p.accountNumber === account.accountNumber &&
              p.symbol.toUpperCase() === instrument.symbol.toUpperCase(),
          );
          if (eqPos && (eqPos.sharesHeldForOptionsCollateral ?? 0) > 0) {
            eqPos.sharesHeldForOptionsCollateral = Math.max(
              0,
              (eqPos.sharesHeldForOptionsCollateral ?? 0) - closedQty * mult,
            );
          }
        }
        const remaining = existing.quantity - closedQty;
        if (remaining <= 0) {
          this.state.optionPositions.delete(key);
        } else {
          existing.quantity = remaining;
        }
      }
      account.cashCents -= closedNotionalCents;
    }
  }

  private toolPlaceOptionOrder(
    args: Record<string, unknown>,
    forceAwaitingApproval: boolean,
  ): { isError: boolean; payload: unknown } {
    const refId = asString(args['ref_id']);
    if (!refId) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'ref_id is required for idempotency' },
      };
    }

    // 1. Idempotency check on ref_id BEFORE mutating anything
    const existingOrderId = this.state.ordersByRefId.get(refId);
    if (existingOrderId) {
      const existingOrd = this.state.orders.get(existingOrderId);
      if (existingOrd) {
        const leg = existingOrd.legs[0];
        let reqPriceSub: number | null = null;
        if (typeof args['price'] === 'string' || typeof args['price'] === 'number') {
          try {
            reqPriceSub = parseDecimalToSubCents(args['price']) as number;
          } catch {
            reqPriceSub = null;
          }
        }
        const reqQty = parsePositiveInt(args['quantity']);
        const reqOrderType = (asString(args['order_type']) ?? asString(args['type']) ?? 'limit').toLowerCase();
        const samePayload =
          existingOrd.accountNumber === asString(args['account_number']) &&
          leg?.optionId === asString(args['option_id']) &&
          leg?.side === asString(args['side']) &&
          leg?.positionEffect === asString(args['position_effect']) &&
          existingOrd.quantity === reqQty &&
          existingOrd.orderType === reqOrderType &&
          (reqOrderType === 'market' || existingOrd.limitPriceSubCents === reqPriceSub);

        if (!samePayload) {
          return {
            isError: true,
            payload: {
              error: 'DUPLICATE_REF_ID_CONFLICT',
              message: `ref_id ${refId} was already used for a different order payload`,
            },
          };
        }
        return { isError: false, payload: this.formatOrderWire(existingOrd) };
      }
    }

    // 2. Full validation (account, agentic_allowed, min_ticks, position inventory)
    const v = this.validateOrderParams(args);
    if (!v.ok) {
      return {
        isError: true,
        payload: { error: v.error, message: v.message },
      };
    }

    const nowMs = Date.now();
    const orderId = `ord-sim-${String(this.state.orderSeq++).padStart(4, '0')}`;
    const quote = this.state.quotes.get(v.instrument.optionId);

    // 3. Determine fill vs working vs awaiting broker approval
    let state: SimOptionOrder['state'] = 'confirmed';
    let processedQty = 0;
    let remainingQty = v.quantity;
    let fillPriceSubCents = v.limitPriceSubCents;

    if (forceAwaitingApproval) {
      state = 'queued';
    } else if (v.orderType === 'market') {
      state = 'filled';
      processedQty = v.quantity;
      remainingQty = 0;
      if (quote) {
        fillPriceSubCents = v.side === 'buy'
          ? (quote.askSubCents > 0 ? quote.askSubCents : v.limitPriceSubCents)
          : (quote.bidSubCents > 0 ? quote.bidSubCents : v.limitPriceSubCents);
      }
    } else if (quote) {
      const crossesAsk = v.side === 'buy' && quote.askSubCents > 0 && v.limitPriceSubCents >= quote.askSubCents;
      const crossesBid = v.side === 'sell' && quote.bidSubCents > 0 && v.limitPriceSubCents <= quote.bidSubCents;
      if (crossesAsk) {
        state = 'filled';
        processedQty = v.quantity;
        remainingQty = 0;
        fillPriceSubCents = quote.askSubCents;
      } else if (crossesBid) {
        state = 'filled';
        processedQty = v.quantity;
        remainingQty = 0;
        fillPriceSubCents = quote.bidSubCents;
      }
    }

    const strategyName = `${v.side === 'buy' ? 'long' : 'short'}_${v.instrument.optionType}`;
    const order: SimOptionOrder = {
      id: orderId,
      refId,
      accountNumber: v.account.accountNumber,
      chainId: v.instrument.chainId,
      chainSymbol: v.instrument.symbol,
      direction: v.side === 'buy' ? 'debit' : 'credit',
      orderType: v.orderType,
      timeInForce: v.timeInForce,
      marketHours: v.marketHours,
      limitPriceSubCents: v.orderType === 'market' ? fillPriceSubCents : v.limitPriceSubCents,
      averageFillPriceSubCents: state === 'filled' ? fillPriceSubCents : null,
      quantity: v.quantity,
      processedQuantity: processedQty,
      remainingQuantity: remainingQty,
      canceledQuantity: 0,
      state,
      isReplaceable: false,
      openingStrategy: v.positionEffect === 'open' ? strategyName : null,
      closingStrategy: v.positionEffect === 'close' ? strategyName : null,
      rejectReason: null,
      placedAgent: forceAwaitingApproval ? 'user' : 'cockpit',
      agentInitiated: true,
      legs: [
        {
          id: `leg-${orderId}-1`,
          optionId: v.instrument.optionId,
          symbol: v.instrument.symbol,
          strikeSubCents: v.instrument.strikeSubCents,
          expirationDate: v.instrument.expirationDate,
          optionType: v.instrument.optionType,
          side: v.side,
          positionEffect: v.positionEffect,
          ratioQuantity: 1,
        },
      ],
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };

    this.state.orders.set(orderId, order);
    this.state.ordersByRefId.set(refId, orderId);

    if (state === 'filled') {
      this.applyPositionFill(
        v.account,
        v.instrument,
        v.side,
        v.positionEffect,
        processedQty,
        fillPriceSubCents,
      );
    }

    return { isError: false, payload: this.formatOrderWire(order) };
  }

  private toolPlaceMultiLegOptionOrder(
    args: Record<string, unknown>,
    forceAwaitingApproval: boolean,
  ): { isError: boolean; payload: unknown } {
    const refId = asString(args['ref_id']);
    if (!refId) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'ref_id is required for idempotency' },
      };
    }

    const accountNumber = asString(args['account_number']);
    const direction = asString(args['direction'])?.toLowerCase();
    const quantity = parsePositiveInt(args['quantity']);
    const timeInForce = (asString(args['time_in_force']) ?? 'gfd').toLowerCase() as 'gfd' | 'gtc';
    const rawMarketHours = asString(args['market_hours']) ?? 'regular_hours';
    const marketHours: 'regular_hours' | 'regular_curb_hours' =
      rawMarketHours === 'regular_curb_hours' || rawMarketHours === 'regular_curb_overnight_hours'
        ? 'regular_curb_hours'
        : 'regular_hours';
    const strategyTag = asString(args['opening_strategy']) ?? 'multi_leg_spread';

    let limitPriceSubCents: number;
    try {
      if (typeof args['price'] !== 'string' && typeof args['price'] !== 'number') {
        throw new Error('missing price');
      }
      limitPriceSubCents = parseDecimalToSubCents(args['price']) as number;
    } catch {
      return {
        isError: true,
        payload: { error: 'INVALID_PRICE', message: 'A valid positive limit price is required' },
      };
    }

    const rawLegs = Array.isArray(args['legs']) ? args['legs'] : null;
    if (!rawLegs || rawLegs.length < 2 || rawLegs.length > 4) {
      return {
        isError: true,
        payload: { error: 'INVALID_LEGS', message: 'Multi-leg order requires between 2 and 4 legs' },
      };
    }

    interface ParsedLegInput {
      optionId: string;
      side: OptionSide;
      positionEffect: PositionEffect;
      ratioQuantity: number;
    }

    const parsedLegs: ParsedLegInput[] = [];
    for (let i = 0; i < rawLegs.length; i++) {
      const rec = rawLegs[i] as Record<string, unknown> | null;
      if (!rec || typeof rec !== 'object') {
        return {
          isError: true,
          payload: { error: 'INVALID_LEGS', message: `Leg ${i + 1} must be an object` },
        };
      }
      const optionId = asString(rec['option_id']);
      const side = asString(rec['side'])?.toLowerCase();
      const positionEffect = asString(rec['position_effect'])?.toLowerCase();
      const ratioQuantity = rec['ratio_quantity'] === undefined ? 1 : parsePositiveInt(rec['ratio_quantity']);
      if (
        !optionId ||
        (side !== 'buy' && side !== 'sell') ||
        (positionEffect !== 'open' && positionEffect !== 'close') ||
        !ratioQuantity ||
        ratioQuantity > 10
      ) {
        return {
          isError: true,
          payload: { error: 'INVALID_LEGS', message: `Leg ${i + 1} has invalid option_id, side, position_effect, or ratio_quantity` },
        };
      }
      parsedLegs.push({ optionId, side, positionEffect, ratioQuantity });
    }

    // 1. Idempotency check on ref_id BEFORE mutating anything
    const existingOrderId = this.state.ordersByRefId.get(refId);
    if (existingOrderId) {
      const existingOrd = this.state.orders.get(existingOrderId);
      if (existingOrd) {
        const legsMatch =
          existingOrd.legs.length === parsedLegs.length &&
          existingOrd.legs.every((el, idx) => {
            const pl = parsedLegs[idx]!;
            return (
              el.optionId === pl.optionId &&
              el.side === pl.side &&
              el.positionEffect === pl.positionEffect &&
              el.ratioQuantity === pl.ratioQuantity
            );
          });
        const samePayload =
          existingOrd.accountNumber === accountNumber &&
          existingOrd.direction === direction &&
          existingOrd.quantity === quantity &&
          existingOrd.limitPriceSubCents === limitPriceSubCents &&
          legsMatch;

        if (!samePayload) {
          return {
            isError: true,
            payload: {
              error: 'DUPLICATE_REF_ID_CONFLICT',
              message: `ref_id ${refId} was already used for a different multi-leg order payload`,
            },
          };
        }
        return { isError: false, payload: this.formatOrderWire(existingOrd) };
      }
    }

    // 2. Validate account, direction, price, legs
    if (!accountNumber) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'account_number is required' },
      };
    }
    const account = this.state.accounts.get(accountNumber);
    if (!account) {
      return {
        isError: true,
        payload: { error: 'ACCOUNT_NOT_FOUND', message: `Unknown account: ${accountNumber}` },
      };
    }
    if (!account.agenticAllowed) {
      return {
        isError: true,
        payload: { error: 'AGENTIC_DISABLED', message: `Account ${accountNumber} is not agentic-enabled` },
      };
    }
    if (direction !== 'debit' && direction !== 'credit') {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'direction must be debit or credit' },
      };
    }
    if (!quantity) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'quantity must be a positive integer' },
      };
    }
    if (!Number.isInteger(limitPriceSubCents) || limitPriceSubCents <= 0) {
      return {
        isError: true,
        payload: { error: 'INVALID_PRICE', message: 'price must be positive' },
      };
    }

    const seenOptionIds = new Set<string>();
    const resolvedLegs: Array<{ input: ParsedLegInput; instrument: SimOptionInstrument; quote?: SimOptionQuote }> = [];
    let chainSymbol: string | null = null;
    let chainId: string | null = null;

    for (const leg of parsedLegs) {
      if (seenOptionIds.has(leg.optionId)) {
        return {
          isError: true,
          payload: { error: 'INVALID_LEGS', message: `Duplicate option_id in spread: ${leg.optionId}` },
        };
      }
      seenOptionIds.add(leg.optionId);
      const instrument = this.state.instruments.get(leg.optionId);
      if (!instrument) {
        return {
          isError: true,
          payload: { error: 'INSTRUMENT_NOT_FOUND', message: `Unknown option_id: ${leg.optionId}` },
        };
      }
      if (chainSymbol === null) {
        chainSymbol = instrument.symbol;
        chainId = instrument.chainId;
      } else if (instrument.symbol !== chainSymbol) {
        return {
          isError: true,
          payload: {
            error: 'INVALID_LEGS',
            message: `All legs must share the same underlying (${chainSymbol} vs ${instrument.symbol})`,
          },
        };
      }

      const key = positionKey(account.accountNumber, instrument.optionId);
      const pos = this.state.optionPositions.get(key);
      if (leg.positionEffect === 'close') {
        const requiredType = leg.side === 'sell' ? 'long' : 'short';
        const neededQty = quantity * leg.ratioQuantity;
        if (!pos || pos.type !== requiredType) {
          return {
            isError: true,
            payload: {
              error: 'INSUFFICIENT_POSITION',
              message: `Insufficient ${requiredType} position to close ${neededQty}x ${instrument.optionId}`,
            },
          };
        }
        const workingCloseQty = this.computeWorkingCloseQty(
          account.accountNumber,
          instrument.optionId,
          leg.side,
        );
        const available =
          pos.quantity - workingCloseQty - pos.collateralHeldQty - pos.pendingExerciseQty;
        if (neededQty > available) {
          return {
            isError: true,
            payload: {
              error: 'INSUFFICIENT_POSITION',
              message: `Requested close qty ${neededQty} exceeds available qty ${available} (held=${pos.quantity}, working=${workingCloseQty})`,
            },
          };
        }
      } else if (pos) {
        if (leg.side === 'buy' && pos.type === 'short') {
          return {
            isError: true,
            payload: {
              error: 'CONFLICTING_POSITION_DIRECTION',
              message: `Cannot BTO ${instrument.optionId} while holding a short position; use BTC to close`,
            },
          };
        }
        if (leg.side === 'sell' && pos.type === 'long') {
          return {
            isError: true,
            payload: {
              error: 'CONFLICTING_POSITION_DIRECTION',
              message: `Cannot STO ${instrument.optionId} while holding a long position; use STC to close`,
            },
          };
        }
      }

      resolvedLegs.push({
        input: leg,
        instrument,
        quote: this.state.quotes.get(instrument.optionId),
      });
    }

    const firstInst = resolvedLegs[0]!.instrument;
    if (!isValidTickPrice(limitPriceSubCents, firstInst.minTicks)) {
      const below = (firstInst.minTicks.belowTickSubCents / SUBCENTS_PER_DOLLAR).toFixed(2);
      const above = (firstInst.minTicks.aboveTickSubCents / SUBCENTS_PER_DOLLAR).toFixed(2);
      const cutoff = (firstInst.minTicks.cutoffPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2);
      return {
        isError: true,
        payload: {
          error: 'INVALID_TICK_INCREMENT',
          message: `Price $${(limitPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} violates min_ticks (below $${cutoff}: $${below}, >= $${cutoff}: $${above}) for ${firstInst.symbol}`,
        },
      };
    }

    // 3. Determine immediate fill vs working order based on natural combo market
    let naturalDebitSubCents = 0;
    let naturalCreditSubCents = 0;
    let allQuotesAvailable = true;
    for (const rl of resolvedLegs) {
      if (!rl.quote) {
        allQuotesAvailable = false;
        break;
      }
      const r = rl.input.ratioQuantity;
      if (rl.input.side === 'buy') {
        naturalDebitSubCents += (rl.quote.askSubCents > 0 ? rl.quote.askSubCents : rl.quote.markSubCents) * r;
        naturalCreditSubCents -= (rl.quote.askSubCents > 0 ? rl.quote.askSubCents : rl.quote.markSubCents) * r;
      } else {
        naturalDebitSubCents -= (rl.quote.bidSubCents > 0 ? rl.quote.bidSubCents : rl.quote.markSubCents) * r;
        naturalCreditSubCents += (rl.quote.bidSubCents > 0 ? rl.quote.bidSubCents : rl.quote.markSubCents) * r;
      }
    }

    let state: SimOptionOrder['state'] = 'confirmed';
    let processedQty = 0;
    let remainingQty = quantity;
    let fillPriceSubCents = limitPriceSubCents;

    if (forceAwaitingApproval) {
      state = 'queued';
    } else if (allQuotesAvailable) {
      const crossesDebit = direction === 'debit' && naturalDebitSubCents > 0 && limitPriceSubCents >= naturalDebitSubCents;
      const crossesCredit = direction === 'credit' && naturalCreditSubCents > 0 && limitPriceSubCents <= naturalCreditSubCents;
      if (crossesDebit) {
        state = 'filled';
        processedQty = quantity;
        remainingQty = 0;
        fillPriceSubCents = naturalDebitSubCents;
      } else if (crossesCredit) {
        state = 'filled';
        processedQty = quantity;
        remainingQty = 0;
        fillPriceSubCents = naturalCreditSubCents;
      }
    }

    const nowMs = Date.now();
    const orderId = `ord-sim-ml-${String(this.state.orderSeq++).padStart(4, '0')}`;
    const hasOpenLeg = resolvedLegs.some((rl) => rl.input.positionEffect === 'open');
    const order: SimOptionOrder = {
      id: orderId,
      refId,
      accountNumber: account.accountNumber,
      chainId: chainId ?? '',
      chainSymbol: chainSymbol ?? '',
      direction,
      orderType: 'limit',
      timeInForce: timeInForce === 'gtc' ? 'gtc' : 'gfd',
      marketHours,
      limitPriceSubCents,
      averageFillPriceSubCents: state === 'filled' ? fillPriceSubCents : null,
      quantity,
      processedQuantity: processedQty,
      remainingQuantity: remainingQty,
      canceledQuantity: 0,
      state,
      isReplaceable: false,
      openingStrategy: hasOpenLeg ? strategyTag : null,
      closingStrategy: hasOpenLeg ? null : strategyTag,
      rejectReason: null,
      placedAgent: forceAwaitingApproval ? 'user' : 'cockpit',
      agentInitiated: true,
      legs: resolvedLegs.map((rl, idx) => ({
        id: `leg-${orderId}-${idx + 1}`,
        optionId: rl.instrument.optionId,
        symbol: rl.instrument.symbol,
        strikeSubCents: rl.instrument.strikeSubCents,
        expirationDate: rl.instrument.expirationDate,
        optionType: rl.instrument.optionType,
        side: rl.input.side,
        positionEffect: rl.input.positionEffect,
        ratioQuantity: rl.input.ratioQuantity,
      })),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };

    this.state.orders.set(orderId, order);
    this.state.ordersByRefId.set(refId, orderId);

    if (state === 'filled') {
      for (const rl of resolvedLegs) {
        const legFill = rl.quote
          ? rl.input.side === 'buy'
            ? (rl.quote.askSubCents > 0 ? rl.quote.askSubCents : rl.quote.markSubCents)
            : (rl.quote.bidSubCents > 0 ? rl.quote.bidSubCents : rl.quote.markSubCents)
          : limitPriceSubCents;
        this.applyPositionFill(
          account,
          rl.instrument,
          rl.input.side,
          rl.input.positionEffect,
          processedQty * rl.input.ratioQuantity,
          Math.max(100, legFill),
        );
      }
    }

    return { isError: false, payload: this.formatOrderWire(order) };
  }

  private toolCancelOptionOrder(args: Record<string, unknown>): { isError: boolean; payload: unknown } {
    const orderId = asString(args['order_id']) ?? asString(args['broker_order_id']) ?? asString(args['id']);
    const accountNumber = asString(args['account_number']);
    if (!orderId) {
      return {
        isError: true,
        payload: { error: 'INVALID_PARAMS', message: 'order_id is required' },
      };
    }

    const order = this.state.orders.get(orderId);
    if (!order) {
      return {
        isError: true,
        payload: { error: 'ORDER_NOT_FOUND', message: `Unknown option order: ${orderId}` },
      };
    }

    if (accountNumber && order.accountNumber !== accountNumber) {
      return {
        isError: true,
        payload: {
          error: 'ACCOUNT_MISMATCH',
          message: `Order ${orderId} does not belong to account ${accountNumber}`,
        },
      };
    }

    const owningAcct = this.state.accounts.get(order.accountNumber);
    if (owningAcct && !owningAcct.agenticAllowed) {
      return {
        isError: true,
        payload: {
          error: 'ACCOUNT_NOT_AGENTIC',
          message: `Account ${order.accountNumber} is read-only and cannot cancel orders`,
        },
      };
    }

    if (!isWorkingOrderState(order.state)) {
      return {
        isError: true,
        payload: {
          error: 'ORDER_NOT_CANCELLABLE',
          message: `Order ${orderId} is already in terminal state "${order.state}"`,
          state: order.state,
        },
      };
    }

    const partialRule = this.partialFillOnCancel.get(orderId);
    if (partialRule) {
      this.partialFillOnCancel.delete(orderId);
      const fillQty = Math.min(partialRule.filledQty, order.remainingQuantity);
      if (fillQty > 0) {
        if (partialRule.positionLagReads > 0) {
          // Snapshot pre-fill positions to simulate OMS-to-position-ledger lag
          this.laggedPositionSnapshot = {
            remainingReads: partialRule.positionLagReads,
            positions: Array.from(this.state.optionPositions.values()).map((p) => ({ ...p })),
          };
        }

        const leg = order.legs[0];
        const acct = this.state.accounts.get(order.accountNumber);
        const inst = leg ? this.state.instruments.get(leg.optionId) : undefined;
        if (order.legs.length === 1 && leg && acct && inst) {
          this.applyPositionFill(acct, inst, leg.side, leg.positionEffect, fillQty, order.limitPriceSubCents);
        }

        const prevQty = order.processedQuantity;
        const prevAvg = order.averageFillPriceSubCents ?? order.limitPriceSubCents;
        order.processedQuantity = prevQty + fillQty;
        order.averageFillPriceSubCents = Math.round(
          (prevQty * prevAvg + fillQty * order.limitPriceSubCents) / order.processedQuantity,
        );
      }

      const unexecuted = Math.max(0, order.quantity - order.processedQuantity);
      order.remainingQuantity = 0;
      order.canceledQuantity = unexecuted;
      order.state = unexecuted === 0 ? 'filled' : 'cancelled';
      order.updatedAtMs = Date.now();
      return { isError: false, payload: this.formatOrderWire(order) };
    }

    order.canceledQuantity += order.remainingQuantity;
    order.remainingQuantity = 0;
    order.state = 'cancelled';
    order.updatedAtMs = Date.now();
    return { isError: false, payload: this.formatOrderWire(order) };
  }

  // --- HTTP /sim/control Endpoint ---

  private async handleSimControl(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readRequestBody(req);
    let body: Record<string, unknown>;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      sendJson(res, 400, { error: 'invalid_json' });
      return;
    }

    const action = asString(body['action']);
    if (!action) {
      sendJson(res, 400, { error: 'missing_action' });
      return;
    }

    switch (action) {
      case 'injectNextCallFault': {
        const toolName = asString(body['toolName']);
        const fault = body['fault'] as FaultSpec | undefined;
        if (!toolName || !fault) {
          sendJson(res, 400, { error: 'toolName and fault are required' });
          return;
        }
        this.injectNextCallFault(toolName, fault);
        sendJson(res, 200, { ok: true });
        return;
      }
      case 'clearFaults':
        this.clearFaults();
        sendJson(res, 200, { ok: true });
        return;

      case 'setPartialFillOnCancel': {
        const brokerOrderId = asString(body['brokerOrderId']);
        const filledQty = typeof body['filledQty'] === 'number' ? body['filledQty'] : NaN;
        const positionLagReads =
          typeof body['positionLagReads'] === 'number' ? body['positionLagReads'] : 0;
        if (!brokerOrderId || !Number.isInteger(filledQty) || filledQty < 0) {
          sendJson(res, 400, { error: 'brokerOrderId and non-negative integer filledQty are required' });
          return;
        }
        this.setPartialFillOnCancel(brokerOrderId, filledQty, positionLagReads);
        sendJson(res, 200, { ok: true });
        return;
      }

      case 'setQuote': {
        const optionId = asString(body['optionId']);
        const patch = body['patch'] as QuotePatch | undefined;
        if (!optionId || !patch || typeof patch !== 'object') {
          sendJson(res, 400, { error: 'optionId and patch object are required' });
          return;
        }
        try {
          const updated = this.setQuote(optionId, patch);
          sendJson(res, 200, { ok: true, quote: updated });
        } catch (err) {
          sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      case 'tickMarket': {
        const nowMs = typeof body['nowMs'] === 'number' ? body['nowMs'] : Date.now();
        this.tickMarket(nowMs);
        sendJson(res, 200, { ok: true, nowMs });
        return;
      }

      case 'mutateToolSchema': {
        const toolName = asString(body['toolName']);
        if (!toolName) {
          sendJson(res, 400, { error: 'toolName is required' });
          return;
        }
        const removeRequired = asStringArray(body['removeRequired']);
        const addRequired = asStringArray(body['addRequired']);
        const removeProperty = asStringArray(body['removeProperty']);
        const renameProperty = body['renameProperty'] as { from?: string; to?: string } | undefined;
        try {
          this.mutateToolSchema(toolName, (schema) => {
            if (removeRequired && schema.inputSchema.required) {
              schema.inputSchema.required = schema.inputSchema.required.filter((r) => !removeRequired.includes(r));
            }
            if (addRequired) {
              schema.inputSchema.required = [...(schema.inputSchema.required ?? []), ...addRequired];
            }
            if (removeProperty) {
              for (const prop of removeProperty) {
                delete schema.inputSchema.properties[prop];
              }
            }
            if (renameProperty?.from && renameProperty.to) {
              const existingProp = schema.inputSchema.properties[renameProperty.from];
              if (existingProp !== undefined) {
                delete schema.inputSchema.properties[renameProperty.from];
                schema.inputSchema.properties[renameProperty.to] = existingProp;
              }
              if (schema.inputSchema.required) {
                schema.inputSchema.required = schema.inputSchema.required.map((r) =>
                  r === renameProperty.from ? renameProperty.to! : r,
                );
              }
            }
          });
          sendJson(res, 200, { ok: true });
        } catch (err) {
          sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      case 'resetToolSchemas':
        this.resetToolSchemas();
        sendJson(res, 200, { ok: true });
        return;

      case 'forceExpireAccessToken':
        this.forceExpireAccessToken();
        sendJson(res, 200, { ok: true });
        return;

      case 'invalidateSessions':
        this.invalidateSessions();
        sendJson(res, 200, { ok: true });
        return;

      case 'getStats':
        sendJson(res, 200, {
          refreshCount: this.refreshCount,
          callLog: this.getCallLog(),
          activeSessionCount: this.activeSessions.size,
          orderCount: this.state.orders.size,
        });
        return;

      case 'reset': {
        const nowMs = typeof body['nowMs'] === 'number' ? body['nowMs'] : undefined;
        this.reset(nowMs);
        sendJson(res, 200, { ok: true });
        return;
      }

      default:
        sendJson(res, 400, { error: `unknown_action: ${action}` });
    }
  }
}
