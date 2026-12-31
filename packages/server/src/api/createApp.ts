import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import {
  RiskPolicySchema,
  TERMINAL_ORDER_STATES,
  WORKING_ORDER_STATE_SET,
  computeDte,
  getEasternParts,
  getEquityMarketSessionStatus,
  getMarketSessionStatus,
  getStartOfEasternDayMs,
  isGthCurbEligibleSymbol,
  resolveEffectiveRiskCaps,
  resolveIndexQuoteSymbol,
  type Account,
  type BrokerOrder,
  type CandleBar,
  type ChainSnapshot,
  type CockpitSnapshot,
  type EarningsAlertInfo,
  type EquityBrokerOrder,
  type EquityPosition,
  type EquityPriceBookSnapshot,
  type ExecutionScorecard,
  type IndexQuotePulse,
  type LocalOrderRecord,
  type OptionContractQuote,
  type OptionPosition,
  type PortfolioSummary,
  type QuoteDeltaPayload,
  type RealizedPnlSummary,
  type ServerWatchdogGap,
  type StrikeRow,
  type SymbolCandles,
  type TransportState,
  type WsServerMessage,
} from '@better-robinhood/shared';
import Fastify, {
  type FastifyInstance,
  type FastifyListenOptions,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import { registerAuthRoutes } from './routes/authRoutes.js';
import { registerGexRoutes } from './routes/gexRoutes.js';
import { registerMarketDataRoutes } from './routes/marketDataRoutes.js';
import { registerOrderRoutes } from './routes/orderRoutes.js';
import { registerPolicyRoutes } from './routes/policyRoutes.js';
import { registerPreferencesRoutes } from './routes/preferencesRoutes.js';
import { registerTriggerRoutes } from './routes/triggerRoutes.js';
import { registerUpdateRoutes } from './routes/updateRoutes.js';
import { registerWatchlistRoutes } from './routes/watchlistRoutes.js';
import {
  createLoopbackSecurityValidators,
  decodeRequestPath,
  normalizeHttpHost,
  parseCookieHeader,
  redactRequestUrl,
  safeEqual,
} from './loopbackSecurity.js';
interface WsSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  ping?(): void;
  terminate?(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
}
import { z } from 'zod';
import { AuthRequiredError, OAuthFlowError, OAuthManager } from '../auth/oauthManager.js';
import {
  TemporaryTokenStoreError,
  createDefaultTokenStore,
  type TokenStore,
} from '../auth/tokenStore.js';
import { AbortError, defaultClock, type Clock, type TimerHandle } from '../clock.js';
import {
  ExecutionEngine,
  ExecutionError,
  GuardRejectedError,
  IdempotencyConflictError,
  type BrokerStateProvider,
  type ToastPayload,
} from '../execution/executionEngine.js';
import { EquityExecutionEngine } from '../execution/equityExecutionEngine.js';
import { reconcileEquityPositionsWorkingClose } from '../execution/equityGuardrails.js';
import { reconcileOptionPositionsWorkingClose } from '../execution/guardrails.js';
import { TriggerEngine } from '../execution/triggerEngine.js';
import { SqliteLedger } from '../ledger/sqliteLedger.js';
import {
  McpSchemaMismatchError,
  McpToolError,
  OfficialRobinhoodMcpClient,
  type EquityQuoteInfo,
  type OptionChainMetadata,
  type OptionInstrumentInfo,
} from '../mcp/officialMcpClient.js';
import { RateGovernor, RateLimitError, RequestLane } from '../mcp/rateGovernor.js';
import { PgCandleCache, type CandleCoverage } from '../storage/pgCandleCache.js';
import { atomicWriteFile0600 } from '../storage/atomicFile.js';
import { PgSettingsStore } from '../storage/pgSettingsStore.js';

export const DEFAULT_BFF_HOST = '127.0.0.1';
export const DEFAULT_BFF_PORT = 41973;
export const SESSION_COOKIE_NAME = 'rh_cockpit_session';

export function isOptionQuoteDataEqual(
  a: OptionContractQuote | undefined,
  b: OptionContractQuote,
): boolean {
  if (!a) return false;
  if (a === b) return true;
  return (
    a.optionId === b.optionId &&
    a.chainId === b.chainId &&
    a.symbol === b.symbol &&
    a.expirationDate === b.expirationDate &&
    a.strikeSubCents === b.strikeSubCents &&
    a.optionType === b.optionType &&
    a.multiplier === b.multiplier &&
    a.minTicks.aboveTickSubCents === b.minTicks.aboveTickSubCents &&
    a.minTicks.belowTickSubCents === b.minTicks.belowTickSubCents &&
    a.minTicks.cutoffPriceSubCents === b.minTicks.cutoffPriceSubCents &&
    a.bidSubCents === b.bidSubCents &&
    a.askSubCents === b.askSubCents &&
    a.markSubCents === b.markSubCents &&
    a.lastTradeSubCents === b.lastTradeSubCents &&
    a.priorCloseSubCents === b.priorCloseSubCents &&
    a.bidSize === b.bidSize &&
    a.askSize === b.askSize &&
    a.highFillRateBuySubCents === b.highFillRateBuySubCents &&
    a.highFillRateSellSubCents === b.highFillRateSellSubCents &&
    a.settleOnOpen === b.settleOnOpen &&
    a.delta === b.delta &&
    a.gamma === b.gamma &&
    a.theta === b.theta &&
    a.vega === b.vega &&
    a.impliedVolatility === b.impliedVolatility &&
    a.openInterest === b.openInterest &&
    a.volume === b.volume &&
    a.quoteUpdatedAtMs === b.quoteUpdatedAtMs &&
    a.overnightMarkOnly === b.overnightMarkOnly &&
    a.overnightStaleRth === b.overnightStaleRth
  );
}

export function isEquityQuoteDataEqual(
  a: EquityQuoteInfo | undefined,
  b: EquityQuoteInfo,
): boolean {
  if (!a) return false;
  if (a === b) return true;
  if (
    a.symbol !== b.symbol ||
    a.lastPriceSubCents !== b.lastPriceSubCents ||
    a.regPriceSubCents !== b.regPriceSubCents ||
    a.bidSubCents !== b.bidSubCents ||
    a.askSubCents !== b.askSubCents ||
    a.priorCloseSubCents !== b.priorCloseSubCents ||
    a.changePct !== b.changePct ||
    a.regChangePct !== b.regChangePct ||
    a.extPriceSubCents !== b.extPriceSubCents ||
    a.extChangePct !== b.extChangePct ||
    a.sessionLabel !== b.sessionLabel ||
    a.lastTradeAtMs !== b.lastTradeAtMs ||
    a.sparkline.length !== b.sparkline.length
  ) {
    return false;
  }
  for (let i = 0; i < a.sparkline.length; i++) {
    if (a.sparkline[i] !== b.sparkline[i]) return false;
  }
  return true;
}

export function applyActiveChainOptionQuotesPure(
  activeChain: ChainSnapshot,
  mergedFreshQuotes: ReadonlyMap<string, OptionContractQuote>,
  heldByOptionId: ReadonlyMap<string, number> | null,
  nowMs: number,
): { nextChain: ChainSnapshot; changed: boolean } {
  if (mergedFreshQuotes.size === 0) {
    return { nextChain: activeChain, changed: false };
  }
  let anyRowChanged = false;
  const nextStrikes = activeChain.strikes.map((row) => {
    const freshCall = row.call ? mergedFreshQuotes.get(row.call.optionId) : undefined;
    const freshPut = row.put ? mergedFreshQuotes.get(row.put.optionId) : undefined;
    const nextCall =
      freshCall && (!row.call || !isOptionQuoteDataEqual(row.call, freshCall))
        ? freshCall
        : row.call;
    const nextPut =
      freshPut && (!row.put || !isOptionQuoteDataEqual(row.put, freshPut))
        ? freshPut
        : row.put;
    const nextHeldCall = heldByOptionId
      ? (row.call ? (heldByOptionId.get(row.call.optionId) ?? 0) : 0)
      : row.heldCallQty;
    const nextHeldPut = heldByOptionId
      ? (row.put ? (heldByOptionId.get(row.put.optionId) ?? 0) : 0)
      : row.heldPutQty;
    if (
      nextCall === row.call &&
      nextPut === row.put &&
      nextHeldCall === row.heldCallQty &&
      nextHeldPut === row.heldPutQty
    ) {
      return row;
    }
    anyRowChanged = true;
    return {
      ...row,
      call: nextCall,
      put: nextPut,
      heldCallQty: nextHeldCall,
      heldPutQty: nextHeldPut,
    };
  });
  if (!anyRowChanged) {
    return { nextChain: activeChain, changed: false };
  }
  return {
    nextChain: {
      ...activeChain,
      strikes: nextStrikes,
      asOfMs: nowMs,
    },
    changed: true,
  };
}

export interface CreateAppOptions {
  host?: string;
  port?: number;
  mcpUrl?: string;
  redirectUri?: string;
  isSimServer?: boolean;
  dbPath?: string;
  dataDir?: string;
  tokenStore?: TokenStore;
  clock?: Clock;
  fetchFn?: typeof fetch;
  staticDir?: string | null;
  allowedDevPorts?: number[];
  /** Optional explicit local reverse-proxy Host:port allowlist (strictly *.localhost only, e.g. cockpit.localhost:8080) */
  allowedHosts?: string[];
  /** Optional public URL (e.g. http://better-rh.localhost or https://app.onrender.com) used for safe OAuth callback messaging */
  publicUrl?: string;
  /** Optional reusable access token (>=16 chars) for self-hosted remote deployments */
  accessToken?: string;
  /** When true (Electron desktop shell), preserve local browser session on broker disconnect. */
  isDesktopApp?: boolean;
  /**
   * When true (used in sim mode or when explicitly opted-in via `RH_ALLOW_LOOPBACK_SESSION=1`
   * on a loopback bind), allows loopback browser sessions to auto-initialize on `GET /api/v1/session`
   * (requiring `Sec-Fetch-Site: same-origin` outside sim mode) while still enforcing Host, Origin,
   * Sec-Fetch-Site, HttpOnly SameSite=Strict cookies, and X-CSRF-Token on all mutations.
   * Defaults to false so strict bootstrap-code auth is enforced unless explicitly enabled.
   */
  allowLoopbackAutoSession?: boolean;
  disableBackgroundPolling?: boolean;
  pollIntervalMs?: number;
  ignoreMarketClosed?: boolean;
  logLevel?: string;
  pgUrl?: string;
  disablePg?: boolean;
}

export interface CockpitAppContext {
  app: FastifyInstance;
  ledger: SqliteLedger;
  pgStore: PgSettingsStore;
  tokenStore: TokenStore;
  oauthManager: OAuthManager;
  rateGovernor: RateGovernor;
  mcpClient: OfficialRobinhoodMcpClient;
  executionEngine: ExecutionEngine;
  equityExecutionEngine: EquityExecutionEngine;
  triggerEngine: TriggerEngine;
  /** Initial single-use bootstrap code valid for POST /api/v1/bootstrap or GET /bootstrap?code=... */
  getInitialBootCode(): string;
  /** Issues an additional single-use bootstrap code (for tests / launchers). */
  issueBootCode(): string;
  /** Initializes optional PostgreSQL settings persistence and hydrates/seeds settings. */
  initPersistence(): Promise<boolean>;
  /** Connects to MCP if tokens exist and runs startup crash reconciliation + initial poll. */
  initializeConnection(): Promise<void>;
  /** Triggers an immediate poll refresh on the requested lane. */
  refreshAll(lane?: RequestLane): Promise<CockpitSnapshot>;
  /** Builds current CockpitSnapshot. */
  buildSnapshot(): CockpitSnapshot;
  /** Starts listening on strict 127.0.0.1 with exclusive port binding. */
  listen(port?: number): Promise<{ host: string; port: number; url: string; bootstrapUrl: string }>;
  /** Cleanly stops timers, WebSockets, Fastify, MCP client, and SQLite. */
  close(): Promise<void>;
}

interface SessionRecord {
  id: string;
  csrfToken: string;
  createdAtMs: number;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function safeUnlink(filePath: string | null): void {
  if (!filePath) return;
  try {
    if (existsSync(filePath)) {
      unlinkSync(filePath);
    }
  } catch {
    // ignore ENOENT/permission races
  }
}

const VALID_SYMBOL_RE = /^[A-Z0-9.\-^]{1,12}$/;
const MAX_UI_PREFERENCES_BYTES = 32_768;
const FORBIDDEN_PREF_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UiPreferencesPatchSchema = z.record(
  z
    .string()
    .min(1)
    .max(64)
    .refine((k) => !FORBIDDEN_PREF_KEYS.has(k), 'Forbidden preference key'),
  z.unknown(),
);
const WatchlistOverridesSchema = z.object({
  added: z.array(z.string()),
  removed: z.array(z.string()),
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const MAX_ARMED_TRIGGERS_PER_ACCOUNT = 50;
const MAX_WS_CLIENTS = 32;
const BOOT_CODE_TTL_MS = 10 * 60_000;
const MAX_QUOTE_CACHE = 2_000;
const MAX_INSTRUMENT_CACHE = 2_000;
const MAX_CHAIN_META_CACHE = 200;
const MAX_CHAIN_INSTRUMENTS_CACHE = 200;
const MAX_EARNINGS_CACHE = 500;
const MAX_UNDERLYING_QUOTES_CACHE = 500;
const MAX_ACCOUNT_DATA_CACHE = 20;

export function createApp(opts: CreateAppOptions = {}): CockpitAppContext {
  const host = opts.host ?? DEFAULT_BFF_HOST;
  const configuredPort = opts.port ?? DEFAULT_BFF_PORT;
  const clock = opts.clock ?? defaultClock;
  const isSimServer = opts.isSimServer ?? false;
  const allowLoopbackAutoSession = opts.allowLoopbackAutoSession ?? false;
  const configuredAccessToken = (opts.accessToken ?? '').trim();
  const hasRemoteAccessToken = configuredAccessToken.length >= 16;
  const allowedDevPorts = new Set<number>(opts.allowedDevPorts ?? (isSimServer ? [41974] : []));
  const allowedHostPattern = hasRemoteAccessToken
    ? /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/
    : /^[a-z0-9-]+\.localhost(?::\d{1,5})?$/;
  const allowedHostSet = new Set<string>(
    (opts.allowedHosts ?? [])
      .map((h) => h.trim().toLowerCase())
      .filter((h) => allowedHostPattern.test(h))
      .map((h) => normalizeHttpHost(h)),
  );

  const mcpUrl = opts.mcpUrl ?? process.env.RH_MCP_URL ?? 'https://agent.robinhood.com/mcp/trading';
  const redirectUri = opts.redirectUri ?? `http://127.0.0.1:${configuredPort}/oauth/callback`;

  const ledger = new SqliteLedger(opts.dbPath);
  const tokenStore = opts.tokenStore ?? createDefaultTokenStore({ dataDir: opts.dataDir });

  // Dynamic bound port tracking (especially when port === 0 in tests)
  let actualBoundPort = configuredPort;

  // Public URL for cross-host OAuth callback messaging (e.g. http://better-rh.localhost)
  const configuredPublicUrl = (opts.publicUrl ?? process.env.RH_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  if (hasRemoteAccessToken && configuredPublicUrl) {
    try {
      const parsed = new URL(configuredPublicUrl);
      if (parsed.host) {
        allowedHostSet.add(normalizeHttpHost(parsed.host));
      }
    } catch {
      // ignore malformed publicUrl
    }
  }

  // Session & single-use boot codes (10-minute TTL)
  const launchUrlFilePath =
    opts.dbPath && opts.dbPath !== ':memory:' ? join(dirname(opts.dbPath), 'launch-url.txt') : null;
  const validBootCodes = new Map<string, number>();
  const initialBootCode = randomBytes(24).toString('base64url');
  validBootCodes.set(initialBootCode, clock.now() + BOOT_CODE_TTL_MS);

  function pruneExpiredBootCodes(): void {
    const nowMs = clock.now();
    let expiredAny = false;
    for (const [code, expiresAtMs] of validBootCodes.entries()) {
      if (nowMs > expiresAtMs) {
        validBootCodes.delete(code);
        expiredAny = true;
      }
    }
    if (expiredAny && !validBootCodes.has(initialBootCode)) {
      safeUnlink(launchUrlFilePath);
    }
  }

  function consumeBootCode(code: string): boolean {
    pruneExpiredBootCodes();
    if (!code) return false;
    if (hasRemoteAccessToken && safeEqual(code, configuredAccessToken)) {
      return true;
    }
    const expiresAtMs = validBootCodes.get(code);
    if (expiresAtMs === undefined) return false;
    validBootCodes.delete(code);
    safeUnlink(launchUrlFilePath);
    return clock.now() <= expiresAtMs;
  }

  const MAX_SESSIONS = 24;
  const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
  const sessionsFilePath =
    opts.dbPath && opts.dbPath !== ':memory:' ? join(dirname(opts.dbPath), 'sessions.json') : null;
  const sessions = new Map<string, SessionRecord>();

  if (sessionsFilePath && existsSync(sessionsFilePath)) {
    try {
      const raw = JSON.parse(readFileSync(sessionsFilePath, 'utf8')) as unknown;
      const nowMs = clock.now();
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (!item || typeof item !== 'object') continue;
          const r = item as Partial<SessionRecord>;
          if (
            typeof r.id === 'string' &&
            r.id.length >= 16 &&
            typeof r.csrfToken === 'string' &&
            r.csrfToken.length >= 16 &&
            typeof r.createdAtMs === 'number' &&
            nowMs - r.createdAtMs < SESSION_TTL_MS
          ) {
            sessions.set(r.id, { id: r.id, csrfToken: r.csrfToken, createdAtMs: r.createdAtMs });
          }
        }
      }
    } catch {
      // ignore corrupted sessions file
    }
  }

  function persistSessionsToDisk(): void {
    if (!sessionsFilePath) return;
    try {
      atomicWriteFile0600(sessionsFilePath, JSON.stringify([...sessions.values()]));
    } catch {
      // ignore disk errors
    }
  }

  function purgeSessionsOnDisk(): void {
    safeUnlink(sessionsFilePath);
  }

  // Connected WebSocket clients
  const wsClients = new Set<WsSocketLike>();

  // Live in-memory broker cache
  let snapshotSeq = 0;
  let lastPollSuccessMs = 0;
  let lastQuotePollSuccessMs = 0;
  let accounts: Account[] = [];
  let activeAccountNumber: string | null = null;
  let loadedPositionsAccountNumber: string | null = null;
  let loadedEquityPositionsAccountNumber: string | null = null;
  let portfolio: PortfolioSummary | null = null;
  let portfolioSparkline: number[] = [];
  let optionPositions: OptionPosition[] = [];
  let equityPositions: EquityPosition[] = [];
  let brokerOrders: BrokerOrder[] = [];
  let equityOrders: EquityBrokerOrder[] = [];
  const accountDataCache = new Map<
    string,
    {
      portfolio: PortfolioSummary | null;
      portfolioSparkline: number[];
      optionPositions: OptionPosition[];
      equityPositions: EquityPosition[];
      brokerOrders: BrokerOrder[];
      equityOrders: EquityBrokerOrder[];
      optionPositionsLoaded: boolean;
      equityPositionsLoaded: boolean;
    }
  >();
  const createEmptyAccountCacheEntry = () => ({
    portfolio: null as PortfolioSummary | null,
    portfolioSparkline: [] as number[],
    optionPositions: [] as OptionPosition[],
    equityPositions: [] as EquityPosition[],
    brokerOrders: [] as BrokerOrder[],
    equityOrders: [] as EquityBrokerOrder[],
    optionPositionsLoaded: false,
    equityPositionsLoaded: false,
  });
  let accountSwitchSeq = 0;
  let authSessionEpoch = 0;

  function saveActiveAccountCache(): void {
    if (
      !activeAccountNumber ||
      (loadedPositionsAccountNumber !== activeAccountNumber &&
        loadedEquityPositionsAccountNumber !== activeAccountNumber)
    ) {
      return;
    }
    const existing = accountDataCache.get(activeAccountNumber);
    const optLoaded = loadedPositionsAccountNumber === activeAccountNumber;
    const eqLoaded = loadedEquityPositionsAccountNumber === activeAccountNumber;
    lruSet(
      accountDataCache,
      activeAccountNumber,
      {
        portfolio,
        portfolioSparkline: [...portfolioSparkline],
        optionPositions: optLoaded ? [...optionPositions] : (existing?.optionPositions ?? []),
        equityPositions: eqLoaded ? [...equityPositions] : (existing?.equityPositions ?? []),
        brokerOrders: [...brokerOrders],
        equityOrders: [...equityOrders],
        optionPositionsLoaded: optLoaded || Boolean(existing?.optionPositionsLoaded),
        equityPositionsLoaded: eqLoaded || Boolean(existing?.equityPositionsLoaded),
      },
      MAX_ACCOUNT_DATA_CACHE,
    );
  }

  function switchActiveAccountInMemory(next: string): void {
    // Immediately restore cached state (or clean empty state) for instant UI paint,
    // but NEVER mark positions freshly loaded until refreshAccountOnly commits from broker!
    const cached = accountDataCache.get(next);
    if (cached) {
      portfolio = cached.portfolio;
      portfolioSparkline = [...cached.portfolioSparkline];
      optionPositions = [...cached.optionPositions];
      equityPositions = [...cached.equityPositions];
      brokerOrders = [...cached.brokerOrders];
      equityOrders = [...cached.equityOrders];
    } else {
      portfolio = null;
      portfolioSparkline = [];
      optionPositions = [];
      equityPositions = [];
      brokerOrders = [];
      equityOrders = [];
    }
    loadedPositionsAccountNumber = null;
    loadedEquityPositionsAccountNumber = null;
    syncHeldQtyOntoActiveChain();
  }
  const quoteCache = new Map<string, OptionContractQuote>();
  const instrumentCache = new Map<string, OptionInstrumentInfo>();
  const underlyingQuotesCache = new Map<string, number>();
  const underlyingQuoteAsOfCache = new Map<string, number>();
  const equityQuoteCache = new Map<string, EquityQuoteInfo>();

  /**
   * Preserves cached `priorCloseSubCents` from the same ET trading date when a >20-contract batch quote
   * omits `closes` (Robinhood MCP omits `closes` with `closes_error` whenever `instrument_ids.length > 20`).
   */
  function mergeQuotePreservingPriorClose(fresh: OptionContractQuote): OptionContractQuote {
    const prev = quoteCache.get(fresh.optionId);
    const preservedSettle =
      fresh.settleOnOpen !== undefined ? fresh.settleOnOpen : prev?.settleOnOpen;
    const needsPriorClose =
      fresh.priorCloseSubCents <= 0 &&
      prev !== undefined &&
      prev.priorCloseSubCents > 0 &&
      getEasternParts(prev.quoteAsOfMs).dateStr === getEasternParts(fresh.quoteAsOfMs).dateStr;
    if (!needsPriorClose && preservedSettle === fresh.settleOnOpen) {
      return fresh;
    }
    return {
      ...fresh,
      ...(needsPriorClose ? { priorCloseSubCents: prev?.priorCloseSubCents } : {}),
      ...(preservedSettle !== undefined ? { settleOnOpen: preservedSettle } : {}),
    };
  }

  /**
   * Merges an incoming option quote into `quoteCache` without allowing an older response to clobber
   * newer bid/ask/mark/greeks, while still adopting a newly discovered `priorCloseSubCents`.
   */
  function upsertQuoteRaceSafe(incoming: OptionContractQuote): OptionContractQuote {
    const prev = quoteCache.get(incoming.optionId);
    let result: OptionContractQuote;
    const isStaleRthRegression =
      Boolean(prev?.overnightMarkOnly) &&
      !prev?.overnightStaleRth &&
      (!incoming.overnightMarkOnly || Boolean(incoming.overnightStaleRth)) &&
      (prev?.quoteUpdatedAtMs ?? 0) > 0 &&
      (incoming.quoteUpdatedAtMs ?? 0) > 0 &&
      prev?.quoteUpdatedAtMs! > incoming.quoteUpdatedAtMs!;
    const isOlderOvernightBarRegression =
      Boolean(prev?.overnightMarkOnly) &&
      !prev?.overnightStaleRth &&
      Boolean(incoming.overnightMarkOnly) &&
      !incoming.overnightStaleRth &&
      (prev?.quoteUpdatedAtMs ?? 0) > 0 &&
      (incoming.quoteUpdatedAtMs ?? 0) > 0 &&
      prev?.quoteUpdatedAtMs! > incoming.quoteUpdatedAtMs!;

    const isNewerOvernightBar =
      Boolean(prev?.overnightMarkOnly) &&
      !prev?.overnightStaleRth &&
      Boolean(incoming.overnightMarkOnly) &&
      !incoming.overnightStaleRth &&
      (prev?.quoteUpdatedAtMs ?? 0) > 0 &&
      (incoming.quoteUpdatedAtMs ?? 0) > 0 &&
      incoming.quoteUpdatedAtMs! > prev?.quoteUpdatedAtMs!;

    if ((isStaleRthRegression || isOlderOvernightBarRegression) && prev) {
      // Never clobber a fresher 24/5 overnight mark with a 7-hour-old RTH close quote or an older
      // overnight bar on transient historicals failure; do not advance prev.quoteAsOfMs so staleness
      // guards still trip if overnight marks stop updating.
      result = prev;
    } else if (prev && prev.quoteAsOfMs > incoming.quoteAsOfMs && !isNewerOvernightBar) {
      const sameEtDay =
        getEasternParts(prev.quoteAsOfMs).dateStr === getEasternParts(incoming.quoteAsOfMs).dateStr;
      result =
        sameEtDay && incoming.priorCloseSubCents > 0 && prev.priorCloseSubCents <= 0
          ? { ...prev, priorCloseSubCents: incoming.priorCloseSubCents }
          : prev;
    } else {
      result = mergeQuotePreservingPriorClose(incoming);
    }
    lruSet(quoteCache, result.optionId, result, MAX_QUOTE_CACHE);
    return result;
  }

  function recordEquityQuotes(eqMap: ReadonlyMap<string, EquityQuoteInfo>): void {
    for (const [sym, eqVal] of eqMap.entries()) {
      const upperSym = sym.toUpperCase();
      if (eqVal.lastPriceSubCents > 0) {
        if ((underlyingQuoteAsOfCache.get(upperSym) ?? 0) > eqVal.quoteAsOfMs) {
          continue;
        }
        lruSet(underlyingQuotesCache, upperSym, eqVal.lastPriceSubCents, MAX_UNDERLYING_QUOTES_CACHE);
        lruSet(underlyingQuoteAsOfCache, upperSym, eqVal.quoteAsOfMs, MAX_UNDERLYING_QUOTES_CACHE);
        lruSet(equityQuoteCache, upperSym, eqVal, MAX_UNDERLYING_QUOTES_CACHE);
      }
    }
  }

  function mergeQuotesIntoEquityPositions(rawPositions: EquityPosition[]): EquityPosition[] {
    if (rawPositions.length === 0) return rawPositions;
    let anyChanged = false;
    const next = rawPositions.map((p) => {
      const upperSym = p.symbol.toUpperCase();
      const eq = equityQuoteCache.get(upperSym);
      const spotSubCents = eq?.lastPriceSubCents ?? underlyingQuotesCache.get(upperSym) ?? 0;
      if (spotSubCents <= 0) return p;
      const lastPriceSubCents = spotSubCents;
      const bidSubCents = eq && eq.bidSubCents > 0 ? eq.bidSubCents : lastPriceSubCents;
      const askSubCents = eq && eq.askSubCents > 0 ? eq.askSubCents : lastPriceSubCents;
      const marketValueCents = Math.round((lastPriceSubCents * p.quantity) / 100);
      const costBasisCents = Math.round((p.averageCostSubCents * p.quantity) / 100);
      const totalPnlCents = marketValueCents - costBasisCents;
      const totalPnlPct =
        costBasisCents > 0 ? Number(((totalPnlCents / costBasisCents) * 100).toFixed(2)) : 0;
      const dayPnlCents =
        eq && eq.priorCloseSubCents > 0
          ? Math.round(((lastPriceSubCents - eq.priorCloseSubCents) * p.quantity) / 100)
          : p.dayPnlCents;
      if (
        p.lastPriceSubCents === lastPriceSubCents &&
        p.bidSubCents === bidSubCents &&
        p.askSubCents === askSubCents &&
        p.marketValueCents === marketValueCents &&
        p.totalPnlCents === totalPnlCents &&
        p.totalPnlPct === totalPnlPct &&
        p.dayPnlCents === dayPnlCents
      ) {
        return p;
      }
      anyChanged = true;
      return {
        ...p,
        lastPriceSubCents,
        bidSubCents,
        askSubCents,
        marketValueCents,
        totalPnlCents,
        totalPnlPct,
        dayPnlCents,
      };
    });
    return anyChanged ? next : rawPositions;
  }

  const MAX_CHART_CACHE_ENTRIES = 200;
  let chartCacheEpoch = 0;
  const chartCandlesCache = new Map<
    string,
    { data: SymbolCandles; fetchedAtMs: number; coverage?: CandleCoverage | null }
  >();
  const chartCandlesInFlight = new Map<string, Promise<SymbolCandles | null>>();

  // Enriched Robinhood MCP caches (strict TTLs to prevent rate-limit bloat)
  const DEFAULT_WATCHLIST_SYMBOLS = ['SPY', 'QQQ', 'NVDA', 'TSLA', 'AAPL', 'IWM'] as const;
  const MARKET_PULSE_TTL_MS = 20_000;
  const WATCHLISTS_TTL_MS = 5 * 60_000;
  const EARNINGS_TTL_MS = 15 * 60_000;
  const REALIZED_PNL_TTL_MS = 60_000;
  const PENDING_APPROVALS_TTL_MS = 15_000;
  const L2_BOOK_TTL_MS = 3_000;
  const OPTION_CANDLES_TTL_MS = 10_000;
  const ENRICHMENT_ERROR_RETRY_MS = 10_000;
  const MAX_PRICE_BOOK_CACHE = 64;
  const MAX_OPTION_CANDLES_CACHE = 128;
  const SAFE_OPTION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

  function setPriceBookCacheEntry(key: string, book: EquityPriceBookSnapshot | null, fetchedAtMs: number): void {
    priceBookCache.delete(key);
    priceBookCache.set(key, { book, fetchedAtMs });
    while (priceBookCache.size > MAX_PRICE_BOOK_CACHE) {
      const oldest = priceBookCache.keys().next().value;
      if (oldest === undefined) break;
      priceBookCache.delete(oldest);
    }
  }

  function setOptionCandlesCacheEntry(key: string, bars: CandleBar[], fetchedAtMs: number): void {
    optionCandlesCache.delete(key);
    optionCandlesCache.set(key, { bars, fetchedAtMs });
    while (optionCandlesCache.size > MAX_OPTION_CANDLES_CACHE) {
      const oldest = optionCandlesCache.keys().next().value;
      if (oldest === undefined) break;
      optionCandlesCache.delete(oldest);
    }
  }

  let enrichmentEpoch = 0;
  let watchlistsEpoch = 0;
  let isClosing = false;
  let marketPulse: IndexQuotePulse[] = [];
  let marketPulseBySym = new Map<string, IndexQuotePulse>();
  let lastMarketPulsePollMs = 0;
  let marketPulseInFlight = false;
  let liveWatchlistSymbols: string[] = [];
  let cachedMergedWatchlistSymbols: string[] | null = null;
  let cachedMergedWatchlistOverridesVersion = -1;
  let cachedMergedLiveWatchlistRef: string[] | null = null;
  let optionWatchlistIds: string[] = [];
  let lastWatchlistsPollMs = 0;
  let watchlistsInFlight = false;
  const earningsCache = new Map<string, { info: EarningsAlertInfo | null; fetchedAtMs: number }>();
  const earningsInFlight = new Set<string>();
  const realizedPnlCache = new Map<string, { summary: RealizedPnlSummary; fetchedAtMs: number }>();
  const realizedPnlInFlight = new Set<string>();
  const pendingApprovalsCache = new Map<string, { count: number; fetchedAtMs: number }>();
  const pendingApprovalsInFlight = new Set<string>();
  const priceBookCache = new Map<string, { book: EquityPriceBookSnapshot | null; fetchedAtMs: number }>();
  const priceBookInFlight = new Map<string, Promise<EquityPriceBookSnapshot | null>>();
  const optionCandlesCache = new Map<string, { bars: CandleBar[]; fetchedAtMs: number }>();
  const optionCandlesInFlight = new Map<string, Promise<CandleBar[]>>();

  function setMarketPulse(quotes: IndexQuotePulse[]): void {
    marketPulse = quotes;
    const nextMap = new Map<string, IndexQuotePulse>();
    for (const m of quotes) {
      const upper = m.symbol.trim().toUpperCase();
      if (!upper) continue;
      if (!nextMap.has(upper)) nextMap.set(upper, m);
      const norm = resolveIndexQuoteSymbol(upper);
      if (norm && !nextMap.has(norm)) nextMap.set(norm, m);
    }
    marketPulseBySym = nextMap;
  }

  function getMergedWatchlistSymbols(): string[] {
    const overridesVersion = ledger.getWatchlistOverridesVersion();
    if (
      cachedMergedWatchlistSymbols !== null &&
      cachedMergedWatchlistOverridesVersion === overridesVersion &&
      cachedMergedLiveWatchlistRef === liveWatchlistSymbols
    ) {
      return cachedMergedWatchlistSymbols;
    }
    const overrides = ledger.getWatchlistOverrides();
    const removedSet = new Set(overrides.removed.map((s) => s.trim().toUpperCase()));
    const merged: string[] = [];
    const seen = new Set<string>();
    const defaultSet = new Set<string>(DEFAULT_WATCHLIST_SYMBOLS);
    for (const sym of DEFAULT_WATCHLIST_SYMBOLS) {
      if (!removedSet.has(sym) && !seen.has(sym)) {
        seen.add(sym);
        merged.push(sym);
      }
    }
    for (const raw of overrides.added) {
      const sym = raw.trim().toUpperCase();
      if (!sym) continue;
      if (!removedSet.has(sym) && !seen.has(sym)) {
        seen.add(sym);
        merged.push(sym);
      }
    }
    // Cap imported Robinhood watchlist symbols BEFORE applying removedSet or user-added overlap so
    // deleting or re-adding a ticker never backfills a previously hidden broker watchlist symbol.
    let liveSlotsConsidered = 0;
    const liveSeen = new Set<string>();
    for (const raw of liveWatchlistSymbols) {
      const sym = raw.trim().toUpperCase();
      if (!sym || defaultSet.has(sym) || liveSeen.has(sym)) continue;
      liveSeen.add(sym);
      if (liveSlotsConsidered >= 16) break;
      liveSlotsConsidered += 1;
      if (!removedSet.has(sym) && !seen.has(sym) && merged.length < 32) {
        seen.add(sym);
        merged.push(sym);
      }
    }
    const result = merged.slice(0, 32);
    cachedMergedWatchlistSymbols = result;
    cachedMergedWatchlistOverridesVersion = overridesVersion;
    cachedMergedLiveWatchlistRef = liveWatchlistSymbols;
    return result;
  }

  function clearEnrichmentCaches(): void {
    enrichmentEpoch += 1;
    setMarketPulse([]);
    lastMarketPulsePollMs = 0;
    liveWatchlistSymbols = [];
    cachedMergedWatchlistSymbols = null;
    cachedMergedLiveWatchlistRef = null;
    optionWatchlistIds = [];
    lastWatchlistsPollMs = 0;
    earningsCache.clear();
    realizedPnlCache.clear();
    pendingApprovalsCache.clear();
    priceBookCache.clear();
    priceBookInFlight.clear();
    optionCandlesCache.clear();
    optionCandlesInFlight.clear();
  }

  function setChartCandlesCacheEntry(
    key: string,
    data: SymbolCandles,
    fetchedAtMs: number,
    coverage?: CandleCoverage | null,
  ): void {
    chartCandlesCache.delete(key);
    chartCandlesCache.set(key, {
      data,
      fetchedAtMs,
      ...(coverage !== undefined ? { coverage } : {}),
    });
    while (chartCandlesCache.size > MAX_CHART_CACHE_ENTRIES) {
      const oldestKey = chartCandlesCache.keys().next().value;
      if (oldestKey === undefined) break;
      chartCandlesCache.delete(oldestKey);
    }
  }

  let selectedChainSymbol = 'SPY';
  let selectedChainExpiration: string | null = null;
  let selectedChainSettlement: 'pm' | 'am' | null = null;
  let selectedStrikeRadius = 12;
  let userSelectedChainExplicitly = false;
  let chainRequestSeq = 0;
  let activeChainLoadAbort: AbortController | null = null;
  let chainPrefetchAbort: AbortController | null = null;
  const shutdownAbortController = new AbortController();
  let activeChain: ChainSnapshot | null = null;

  function hydrateChainSelectionFromPrefs(prefs: Record<string, unknown>): void {
    if (userSelectedChainExplicitly || activeChain !== null) return;
    const rawSym = prefs['activeSymbol'];
    if (typeof rawSym === 'string') {
      const upper = rawSym.trim().toUpperCase();
      if (upper && VALID_SYMBOL_RE.test(upper)) {
        selectedChainSymbol = upper;
      }
    }
    const rawRad = prefs['strikeRadius'];
    if (typeof rawRad === 'number' && Number.isInteger(rawRad) && rawRad >= 3 && rawRad <= 60) {
      selectedStrikeRadius = rawRad;
    }
  }
  hydrateChainSelectionFromPrefs(ledger.getUiPreferences());
  let userSelectedAccount = false;
  let userSelectedAccountExplicitly = false;
  {
    const savedAcct = ledger.getUiPreferences().activeAccountNumber;
    if (typeof savedAcct === 'string' && savedAcct.length > 0 && savedAcct.length <= 64) {
      activeAccountNumber = savedAcct;
      userSelectedAccount = true;
    }
  }
  let chainQuoteCursor = 0;
  let heldQuoteCursor = 0;
  let focusedOptionIds: string[] = [];
  function setFocusedOptionIdsList(ids: readonly string[]): void {
    const seen = new Set<string>();
    const next: string[] = [];
    for (const raw of ids) {
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      next.push(trimmed);
      if (next.length >= 8) break;
    }
    focusedOptionIds = next;
  }
  const MAX_CONCURRENT_QUOTE_WARMS = 8;
  const quoteWarmInFlight = new Map<string, Promise<OptionContractQuote | null>>();
  const chainMetaCache = new Map<string, { meta: OptionChainMetadata; fetchedAtMs: number }>();
  const chainInstrumentsCache = new Map<
    string,
    {
      instruments: OptionInstrumentInfo[];
      nextCursor: string | null;
      complete: boolean;
      ascendingOrdered: boolean;
      fetchedAtMs: number;
    }
  >();
  const chainPrefetchInFlight = new Set<string>();
  const MAX_PRIOR_CLOSE_BACKFILL_KEYS = 2_000;
  const priorCloseBackfilledKeys = new Map<string, true>();
  const priorCloseBackfillInFlight = new Set<string>();
  let lastEquityPositionsPollMs = 0;
  let lastOrdersPositionsPollMs = 0;
  let fastQuoteTickCount = 0;

  function syncHeldQtyOntoActiveChain(): void {
    if (!activeChain) return;
    const heldByOptionId = new Map<string, number>();
    for (const pos of optionPositions) {
      if (activeAccountNumber && pos.accountNumber !== activeAccountNumber) continue;
      const signed = pos.positionType === 'long' ? pos.quantity : -pos.quantity;
      heldByOptionId.set(pos.optionId, (heldByOptionId.get(pos.optionId) ?? 0) + signed);
    }
    activeChain = {
      ...activeChain,
      strikes: activeChain.strikes.map((row) => ({
        ...row,
        heldCallQty: row.call ? (heldByOptionId.get(row.call.optionId) ?? 0) : 0,
        heldPutQty: row.put ? (heldByOptionId.get(row.put.optionId) ?? 0) : 0,
      })),
    };
  }

  const WS_BACKPRESSURE_DROP_BYTES = 256 * 1024;
  const WS_BACKPRESSURE_CLOSE_BYTES = 2 * 1024 * 1024;
  const broadcastWs = (msg: WsServerMessage): void => {
    if (wsClients.size === 0) return;
    const isNonCritical = msg.type === 'QUOTE_DELTA' || msg.type === 'HEARTBEAT';
    const serialized = JSON.stringify(msg);
    for (const sock of [...wsClients]) {
      if (sock.readyState !== 1) {
        wsClients.delete(sock);
        continue;
      }
      const buffered = sock.bufferedAmount ?? 0;
      if (buffered > WS_BACKPRESSURE_CLOSE_BYTES) {
        wsClients.delete(sock);
        try {
          sock.close(1008, 'Slow consumer');
        } catch {
          // ignore
        }
        continue;
      }
      if (isNonCritical && buffered > WS_BACKPRESSURE_DROP_BYTES) {
        continue;
      }
      try {
        sock.send(serialized);
      } catch {
        wsClients.delete(sock);
      }
    }
  };

  const broadcastToast = (toast: ToastPayload): void => {
    broadcastWs({ type: 'TOAST', data: toast });
  };

  const rateGovernor = new RateGovernor({
    clock,
    backgroundRatePerSec: 2.0,
    backgroundBurst: 3,
    onRateLimitChange: () => {
      broadcastSnapshot();
    },
  });

  const oauthManager = new OAuthManager({
    mcpUrl,
    redirectUri,
    tokenStore,
    clock,
    fetchFn: opts.fetchFn,
    onAuthRequired: (reason) => {
      broadcastToast({
        id: randomUUID(),
        level: 'warning',
        title: 'Robinhood Sign-In Required',
        detail: `Session requires authentication (${reason}).`,
        tsMs: clock.now(),
      });
      broadcastSnapshot();
    },
    onWarning: (warning) => {
      broadcastToast({
        id: randomUUID(),
        level: 'warning',
        title: 'Keychain Warning',
        detail: warning,
        tsMs: clock.now(),
      });
    },
  });

  const mcpClient = new OfficialRobinhoodMcpClient({
    mcpUrl,
    oauthManager,
    rateGovernor,
    clock,
    fetchFn: opts.fetchFn,
    onTransportStateChange: (_state: TransportState) => {
      broadcastSnapshot();
    },
    onSchemaDrift: (details) => {
      ledger.appendAuditEvent({
        tsMs: clock.now(),
        eventType: 'SCHEMA_DRIFT',
        correlationId: randomUUID(),
        refId: null,
        orderId: null,
        payload: details,
      });
      broadcastToast({
        id: randomUUID(),
        level: 'error',
        title: 'MCP Schema Drift Detected',
        detail: `${details.reason}. Order mutations are hard-locked.`,
        tsMs: clock.now(),
      });
      broadcastSnapshot();
    },
  });

  const stateProvider: BrokerStateProvider = {
    getAccounts: () => accounts,
    getActiveAccountNumber: () => activeAccountNumber,
    getPortfolio: (accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        return accountDataCache.get(accountNumber)?.portfolio ?? null;
      }
      return portfolio;
    },
    getOptionPositions: (accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        return accountDataCache.get(accountNumber)?.optionPositions ?? [];
      }
      return optionPositions;
    },
    getBrokerOrders: (accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        return accountDataCache.get(accountNumber)?.brokerOrders ?? [];
      }
      return brokerOrders;
    },
    getQuote: (optionId) => quoteCache.get(optionId) ?? null,
    getInstrumentHint: (optionId) => instrumentCache.get(optionId),
    upsertQuote: (quote) => {
      upsertQuoteRaceSafe(quote);
    },
    updateBrokerOrders: (orders, accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        const existing = accountDataCache.get(accountNumber) ?? createEmptyAccountCacheEntry();
        lruSet(
          accountDataCache,
          accountNumber,
          { ...existing, brokerOrders: [...orders] },
          MAX_ACCOUNT_DATA_CACHE,
        );
        return;
      }
      brokerOrders = orders;
      saveActiveAccountCache();
    },
    updateOptionPositions: (positions, accountNumber?: string) => {
      const ordersForAcct =
        accountNumber && accountNumber !== activeAccountNumber
          ? (accountDataCache.get(accountNumber)?.brokerOrders ?? [])
          : brokerOrders;
      const merged = reconcileOptionPositionsWorkingClose(
        mergeQuotesIntoOptionPositions(positions),
        ordersForAcct,
      );
      optionPositionMutationSeq += 1;
      if (accountNumber && accountNumber !== activeAccountNumber) {
        const existing = accountDataCache.get(accountNumber) ?? createEmptyAccountCacheEntry();
        const wasLoaded = Boolean(existing.optionPositionsLoaded);
        lruSet(
          accountDataCache,
          accountNumber,
          { ...existing, optionPositions: [...merged], optionPositionsLoaded: wasLoaded },
          MAX_ACCOUNT_DATA_CACHE,
        );
        if (wasLoaded) {
          triggerEngineRef?.reconcileOptionExitTriggers(accountNumber, merged, { notify: false });
        }
        return;
      }
      const targetAcct = accountNumber ?? activeAccountNumber;
      const wasLoaded = Boolean(targetAcct && loadedPositionsAccountNumber === targetAcct);
      optionPositions = merged;
      syncHeldQtyOntoActiveChain();
      saveActiveAccountCache();
      if (wasLoaded && targetAcct) {
        triggerEngineRef?.reconcileOptionExitTriggers(targetAcct, merged);
      }
    },
  };

  let triggerEngineRef: TriggerEngine | null = null;
  let optionPositionMutationSeq = 0;
  let equityPositionMutationSeq = 0;

  let serverWatchdogGap: ServerWatchdogGap | null = null;
  let scorecardVersion = 0;
  let cachedScorecard: { accountNumber: string | null; version: number; data: ExecutionScorecard } | null = null;

  function getCachedExecutionScorecard(): ExecutionScorecard {
    if (
      cachedScorecard &&
      cachedScorecard.accountNumber === activeAccountNumber &&
      cachedScorecard.version === scorecardVersion
    ) {
      return cachedScorecard.data;
    }
    const data = ledger.computeExecutionScorecard(activeAccountNumber ?? undefined);
    cachedScorecard = { accountNumber: activeAccountNumber, version: scorecardVersion, data };
    return data;
  }

  const executionEngine = new ExecutionEngine({
    ledger,
    mcpClient,
    stateProvider,
    rateGovernor,
    clock,
    ignoreMarketClosed: opts.ignoreMarketClosed ?? isSimServer,
    enableFastFillWatch: !opts.disableBackgroundPolling,
    onOrderUpdate: (order: LocalOrderRecord) => {
      if (order.state === 'FILLED') {
        scorecardVersion += 1;
      }
      broadcastWs({ type: 'ORDER_UPDATE', data: order });
    },
    onToast: (toast) => {
      broadcastToast(toast);
    },
    onOptimisticStateChanged: () => {
      broadcastOrderStateDelta();
    },
    onStateMutated: (accountNumber?: string) => {
      scorecardVersion += 1;
      optionPositionMutationSeq += 1;
      const mutatedAcct = accountNumber ?? activeAccountNumber;
      void refreshAfterTrade(mutatedAcct ?? undefined, 'option').catch(() => {
        if (!isClosing) broadcastSnapshot();
      });
    },
  });

  const equityExecutionEngine = new EquityExecutionEngine({
    mcpClient,
    ledger,
    rateGovernor,
    clock,
    ignoreMarketClosed: opts.ignoreMarketClosed ?? isSimServer,
    getAccount: (accountNumber: string) =>
      accounts.find((a) => a.accountNumber === accountNumber) ?? null,
    getPortfolio: (accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        return accountDataCache.get(accountNumber)?.portfolio ?? null;
      }
      return portfolio;
    },
    getEquityQuote: (symbol: string) => {
      const sym = symbol.trim().toUpperCase();
      const q = equityQuoteCache.get(sym);
      if (q) {
        return {
          symbol: sym,
          lastPriceSubCents: q.lastPriceSubCents,
          bidSubCents: q.bidSubCents,
          askSubCents: q.askSubCents,
          quoteAsOfMs: q.quoteAsOfMs,
        };
      }
      const fallbackPx = underlyingQuotesCache.get(sym) ?? 0;
      if (fallbackPx > 0) {
        return {
          symbol: sym,
          lastPriceSubCents: fallbackPx,
          bidSubCents: fallbackPx,
          askSubCents: fallbackPx,
          quoteAsOfMs: underlyingQuoteAsOfCache.get(sym) ?? 0,
        };
      }
      return null;
    },
    fetchFreshEquityQuote: async (symbol: string) => {
      const sym = symbol.trim().toUpperCase();
      const eqMap = await mcpClient.getEquityQuotes([sym], RequestLane.URGENT_TRADING);
      recordEquityQuotes(eqMap);
      const q = equityQuoteCache.get(sym);
      return q
        ? {
            symbol: sym,
            lastPriceSubCents: q.lastPriceSubCents,
            bidSubCents: q.bidSubCents,
            askSubCents: q.askSubCents,
            quoteAsOfMs: q.quoteAsOfMs,
          }
        : null;
    },
    refreshEquityPositions: async (accountNumber: string) => {
      const fetched = await mcpClient.getEquityPositions(accountNumber, RequestLane.URGENT_TRADING);
      const ordersForAcct =
        accountNumber === activeAccountNumber
          ? equityOrders
          : (accountDataCache.get(accountNumber)?.equityOrders ?? []);
      const merged = reconcileEquityPositionsWorkingClose(
        mergeQuotesIntoEquityPositions(fetched),
        ordersForAcct,
      );
      equityPositionMutationSeq += 1;
      if (accountNumber === activeAccountNumber) {
        equityPositions = merged;
        loadedEquityPositionsAccountNumber = accountNumber;
        saveActiveAccountCache();
        triggerEngineRef?.reconcileEquityExitTriggers(accountNumber, merged);
      } else {
        const cached = accountDataCache.get(accountNumber) ?? createEmptyAccountCacheEntry();
        lruSet(
          accountDataCache,
          accountNumber,
          { ...cached, equityPositions: [...merged], equityPositionsLoaded: true },
          MAX_ACCOUNT_DATA_CACHE,
        );
        triggerEngineRef?.reconcileEquityExitTriggers(accountNumber, merged, { notify: false });
      }
      return merged;
    },
    getEquityPositions: (accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        return accountDataCache.get(accountNumber)?.equityPositions ?? [];
      }
      return equityPositions;
    },
    getEquityOrders: (accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        return accountDataCache.get(accountNumber)?.equityOrders ?? [];
      }
      return equityOrders;
    },
    setEquityOrders: (orders, accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        const existing = accountDataCache.get(accountNumber) ?? createEmptyAccountCacheEntry();
        lruSet(
          accountDataCache,
          accountNumber,
          { ...existing, equityOrders: [...orders] },
          MAX_ACCOUNT_DATA_CACHE,
        );
        return;
      }
      if (!activeAccountNumber) {
        equityOrders = orders;
        return;
      }
      const activeList: EquityBrokerOrder[] = [];
      const foreignByAcct = new Map<string, EquityBrokerOrder[]>();
      for (const ord of orders) {
        if (!ord.accountNumber || ord.accountNumber === activeAccountNumber) {
          activeList.push(ord);
        } else {
          const list = foreignByAcct.get(ord.accountNumber) ?? [];
          list.push(ord);
          foreignByAcct.set(ord.accountNumber, list);
        }
      }
      equityOrders = activeList;
      saveActiveAccountCache();
      for (const [acct, foreignOrders] of foreignByAcct.entries()) {
        const cached = accountDataCache.get(acct) ?? createEmptyAccountCacheEntry();
        const merged = [...cached.equityOrders];
        for (const fo of foreignOrders) {
          const idx = merged.findIndex((x) => x.brokerOrderId === fo.brokerOrderId);
          if (idx >= 0) merged[idx] = fo;
          else merged.unshift(fo);
        }
        lruSet(accountDataCache, acct, { ...cached, equityOrders: merged }, MAX_ACCOUNT_DATA_CACHE);
      }
    },
    setEquityPositions: (positions, accountNumber?: string) => {
      equityPositionMutationSeq += 1;
      if (accountNumber && accountNumber !== activeAccountNumber) {
        const existing = accountDataCache.get(accountNumber) ?? createEmptyAccountCacheEntry();
        lruSet(
          accountDataCache,
          accountNumber,
          { ...existing, equityPositions: [...positions] },
          MAX_ACCOUNT_DATA_CACHE,
        );
        if (existing.equityPositionsLoaded) {
          triggerEngineRef?.reconcileEquityExitTriggers(accountNumber, positions, { notify: false });
        }
        return;
      }
      if (!activeAccountNumber) {
        equityPositions = positions;
        return;
      }
      const wasActiveLoaded = loadedEquityPositionsAccountNumber === activeAccountNumber;
      const activeList: EquityPosition[] = [];
      const foreignByAcct = new Map<string, EquityPosition[]>();
      for (const pos of positions) {
        if (!pos.accountNumber || pos.accountNumber === activeAccountNumber) {
          activeList.push(pos);
        } else {
          const list = foreignByAcct.get(pos.accountNumber) ?? [];
          list.push(pos);
          foreignByAcct.set(pos.accountNumber, list);
        }
      }
      equityPositions = activeList;
      saveActiveAccountCache();
      if (wasActiveLoaded) {
        triggerEngineRef?.reconcileEquityExitTriggers(activeAccountNumber, activeList);
      }
      for (const [acct, foreignPositions] of foreignByAcct.entries()) {
        const cached = accountDataCache.get(acct) ?? createEmptyAccountCacheEntry();
        const merged = [...cached.equityPositions];
        for (const fp of foreignPositions) {
          const idx = merged.findIndex((x) => x.symbol === fp.symbol);
          if (idx >= 0) merged[idx] = fp;
          else merged.push(fp);
        }
        lruSet(accountDataCache, acct, { ...cached, equityPositions: merged }, MAX_ACCOUNT_DATA_CACHE);
        if (cached.equityPositionsLoaded) {
          triggerEngineRef?.reconcileEquityExitTriggers(acct, merged, { notify: false });
        }
      }
    },
    onOrderUpdate: (order) => {
      broadcastWs({ type: 'ORDER_UPDATE', data: order });
    },
    onOptimisticStateChanged: () => {
      broadcastOrderStateDelta();
    },
    onStateMutated: (accountNumber?: string) => {
      scorecardVersion += 1;
      equityPositionMutationSeq += 1;
      const mutatedAcct = accountNumber ?? activeAccountNumber;
      void refreshAfterTrade(mutatedAcct ?? undefined, 'equity').catch(() => {
        if (!isClosing) broadcastSnapshot();
      });
    },
    onToast: (toast) => {
      broadcastToast(toast);
    },
    onRefreshAfterTrade: async (accountNumber?: string) => {
      const mutatedAcct = accountNumber ?? activeAccountNumber;
      await refreshAfterTrade(mutatedAcct ?? undefined, 'equity').catch(() => {
        if (!isClosing) broadcastSnapshot();
      });
    },
  });

  const triggerEngine = new TriggerEngine({
    ledger,
    executionEngine,
    equityExecutionEngine,
    clock,
    ignoreMarketClosed: opts.ignoreMarketClosed ?? isSimServer,
    getPositions: (accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        const cached = accountDataCache.get(accountNumber);
        return cached?.optionPositionsLoaded ? cached.optionPositions : null;
      }
      return activeAccountNumber && loadedPositionsAccountNumber === activeAccountNumber
        ? optionPositions
        : null;
    },
    getEquityPositions: (accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        const cached = accountDataCache.get(accountNumber);
        return cached?.equityPositionsLoaded ? cached.equityPositions : null;
      }
      return activeAccountNumber && loadedEquityPositionsAccountNumber === activeAccountNumber
        ? equityPositions
        : null;
    },
    getEquityOrders: (accountNumber?: string) => {
      if (accountNumber && accountNumber !== activeAccountNumber) {
        return accountDataCache.get(accountNumber)?.equityOrders ?? [];
      }
      return equityOrders;
    },
    getBrokerOrders: (accountNumber?: string) => stateProvider.getBrokerOrders(accountNumber),
    getQuote: (optionId: string) => stateProvider.getQuote(optionId),
    getAccount: (accountNumber: string) =>
      accounts.find((a) => a.accountNumber === accountNumber) ?? null,
    onToast: (toast) => {
      broadcastToast(toast);
    },
    onTriggersChanged: () => {
      broadcastSnapshot();
    },
  });
  triggerEngineRef = triggerEngine;

  function buildSnapshot(): CockpitSnapshot {
    snapshotSeq += 1;
    const nowMs = clock.now();
    const policy = ledger.getRiskPolicy();
    const effectiveCaps = resolveEffectiveRiskCaps(policy, portfolio);
    const market = getMarketSessionStatus(nowMs, activeChain?.symbol ?? selectedChainSymbol);
    const eqMarket = getEquityMarketSessionStatus(nowMs);
    const mcpCaps = mcpClient.getCapabilities();
    const dailyOpenNotionalUsedCents = ledger.computeDailyOpenNotionalUsedCents(
      getStartOfEasternDayMs(nowMs),
      activeAccountNumber ?? undefined,
    );

    const activeChainSym = (activeChain?.symbol ?? selectedChainSymbol).trim().toUpperCase();
    const activeAcctObj = accounts.find((a) => a.accountNumber === activeAccountNumber) ?? null;
    const activeEarnings = earningsCache.get(activeChainSym)?.info ?? null;
    const realizedPnl = activeAccountNumber
      ? (realizedPnlCache.get(activeAccountNumber)?.summary ?? null)
      : null;
    const pendingApprovalsCount =
      activeAcctObj?.agenticAllowed && activeAccountNumber
        ? (pendingApprovalsCache.get(activeAccountNumber)?.count ?? 0)
        : 0;

    const watchlistSymbols = getMergedWatchlistSymbols();
    const activeSyms = collectActiveUnderlyingSymbols(watchlistSymbols);

    return {
      snapshotSeq,
      serverNowMs: nowMs,
      lastPollSuccessMs,
      lastQuotePollSuccessMs,
      isSimServer,
      transportState: mcpClient.getTransportState(),
      transportMessage: mcpClient.getTransportMessage(),
      rateLimitedUntilMs: rateGovernor.getRateLimitedUntilMs(),
      marketSession: market.state,
      marketSessionLabel: market.label,
      equityMarketSession: eqMarket.state,
      equityMarketSessionLabel: eqMarket.label,
      equityCapabilities: mcpCaps
        ? {
            hasPlaceEquityOrder: mcpCaps.hasPlaceEquityOrder,
            hasCancelEquityOrder: mcpCaps.hasCancelEquityOrder,
            hasGetEquityOrders: mcpCaps.hasGetEquityOrders,
            hasReplaceEquityOrder: mcpCaps.hasReplaceEquityOrder,
            hasReviewEquityOrder: mcpCaps.hasReviewEquityOrder,
          }
        : undefined,
      policy,
      effectiveCaps,
      accounts,
      activeAccountNumber,
      portfolio,
      portfolioSparkline,
      optionPositions,
      equityPositions,
      brokerOrders,
      equityOrders,
      localOrders: ledger.listRecentOrders(100, activeAccountNumber ?? undefined),
      activeChain,
      dailyOpenNotionalUsedCents,
      priceTriggers: triggerEngine.listTriggers(100, activeAccountNumber),
      underlyingQuotes: buildActiveUnderlyingQuotes(activeSyms),
      underlyingQuoteDetails: buildActiveUnderlyingQuoteDetails(activeSyms),
      marketPulse,
      watchlistSymbols,
      optionWatchlistIds: [...optionWatchlistIds],
      activeEarnings,
      realizedPnl,
      pendingApprovalsCount,
      serverWatchdogGap,
      executionScorecard: getCachedExecutionScorecard(),
    };
  }

  const wsAlive = new WeakMap<WsSocketLike, boolean>();

  function collectActiveUnderlyingSymbols(watchlistSymbols?: readonly string[]): Set<string> {
    const activeSyms = new Set<string>();
    const addSym = (raw: string | null | undefined) => {
      if (!raw) return;
      const upper = raw.trim().toUpperCase();
      if (!upper) return;
      activeSyms.add(upper);
      const norm = resolveIndexQuoteSymbol(upper);
      if (norm) activeSyms.add(norm);
    };
    addSym(activeChain?.symbol);
    addSym(selectedChainSymbol);
    for (const s of watchlistSymbols ?? getMergedWatchlistSymbols()) addSym(s);
    for (const p of optionPositions) addSym(p.symbol);
    for (const p of equityPositions) addSym(p.symbol);
    for (const s of triggerEngine.getArmedUnderlyingSymbols(activeAccountNumber)) addSym(s);
    for (const m of marketPulse) addSym(m.symbol);
    return activeSyms;
  }

  function buildActiveUnderlyingQuotes(activeSyms?: Iterable<string>): Record<string, number> {
    const syms = activeSyms ?? collectActiveUnderlyingSymbols();
    const out: Record<string, number> = {};
    for (const sym of syms) {
      const val = underlyingQuotesCache.get(sym);
      if (val !== undefined) out[sym] = val;
    }
    return out;
  }

  function toUnderlyingQuoteDetail(
    sym: string,
    eq: EquityQuoteInfo | undefined,
  ): NonNullable<CockpitSnapshot['underlyingQuoteDetails']>[string] | null {
    if (eq && eq.lastPriceSubCents > 0) {
      const regPriceSubCents =
        eq.regPriceSubCents && eq.regPriceSubCents > 0 ? eq.regPriceSubCents : eq.lastPriceSubCents;
      const prevCloseSubCents =
        eq.priorCloseSubCents > 0 ? eq.priorCloseSubCents : regPriceSubCents;
      const dayChangePct =
        eq.extPriceSubCents !== undefined && eq.regChangePct !== undefined
          ? eq.regChangePct
          : eq.changePct;
      return {
        priceSubCents: eq.lastPriceSubCents,
        regPriceSubCents,
        prevCloseSubCents,
        changePct: dayChangePct,
        ...(eq.extPriceSubCents !== undefined ? { extPriceSubCents: eq.extPriceSubCents } : {}),
        ...(eq.extChangePct !== undefined ? { extChangePct: eq.extChangePct } : {}),
        ...(eq.sessionLabel ? { sessionLabel: eq.sessionLabel } : {}),
        ...(eq.quoteAsOfMs > 0 ? { quoteAsOfMs: eq.quoteAsOfMs } : {}),
      };
    }
    const pulse = marketPulseBySym.get(sym);
    if (pulse && pulse.priceSubCents > 0) {
      return {
        priceSubCents: pulse.priceSubCents,
        regPriceSubCents: pulse.priceSubCents,
        prevCloseSubCents:
          pulse.prevCloseSubCents > 0 ? pulse.prevCloseSubCents : pulse.priceSubCents,
        changePct: pulse.changePct,
        sessionLabel: 'RTH',
        ...(pulse.updatedAtMs && pulse.updatedAtMs > 0 ? { quoteAsOfMs: pulse.updatedAtMs } : {}),
      };
    }
    return null;
  }

  function buildActiveUnderlyingQuoteDetails(
    explicitSymbols?: Iterable<string>,
  ): NonNullable<CockpitSnapshot['underlyingQuoteDetails']> {
    const activeSyms = explicitSymbols ? explicitSymbols : collectActiveUnderlyingSymbols();
    const out: NonNullable<CockpitSnapshot['underlyingQuoteDetails']> = {};
    for (const sym of activeSyms) {
      const detail = toUnderlyingQuoteDetail(sym, equityQuoteCache.get(sym));
      if (detail) out[sym] = detail;
    }
    return out;
  }

  let hasEverHadWsClient = false;
  let lastIdleBackgroundTickMs = 0;
  let lastClosedBackgroundTickMs = 0;
  let lastQuoteDeltaBroadcastMs = 0;
  const lastPublishedOptionQuotes = new Map<string, OptionContractQuote>();
  const lastPublishedEquityQuotes = new Map<string, EquityQuoteInfo>();
  let lastBroadcastOptionPositions: readonly OptionPosition[] | null = null;
  let lastBroadcastEquityPositions: readonly EquityPosition[] | null = null;
  let lastBroadcastPriceTriggersVersion: number | null = null;
  let lastBroadcastAccountNumber: string | null = null;

  function resetBroadcastDeltaRefs(): void {
    lastQuoteDeltaBroadcastMs = 0;
    lastPublishedOptionQuotes.clear();
    lastPublishedEquityQuotes.clear();
    lastBroadcastOptionPositions = null;
    lastBroadcastEquityPositions = null;
    lastBroadcastPriceTriggersVersion = null;
    lastBroadcastAccountNumber = null;
  }

  function computeFreshnessHeartbeatIntervalMs(): number {
    const policy = ledger.getRiskPolicy();
    return Math.max(
      500,
      Math.min(
        4_000,
        Math.floor(policy.frozenQuoteBlockMs / 3),
        Math.floor(policy.staleQuoteWarningMs / 2),
      ),
    );
  }

  function broadcastSnapshot(): void {
    if (wsClients.size === 0) return;
    const snap = buildSnapshot();
    lastQuoteDeltaBroadcastMs = snap.serverNowMs;
    lastBroadcastOptionPositions = snap.optionPositions;
    lastBroadcastEquityPositions = snap.equityPositions;
    lastBroadcastPriceTriggersVersion = ledger.getPriceTriggersVersion();
    lastBroadcastAccountNumber = snap.activeAccountNumber;
    broadcastWs({ type: 'SNAPSHOT', data: snap });
  }

  function broadcastOrderStateDelta(): void {
    if (wsClients.size === 0) return;
    broadcastWs({
      type: 'ORDER_STATE_DELTA',
      data: {
        serverNowMs: clock.now(),
        activeAccountNumber,
        brokerOrders,
        optionPositions,
        equityOrders,
        equityPositions,
      },
    });
  }

  function broadcastQuoteDelta(params: {
    optionIds: Iterable<string>;
    underlyingSymbols: Iterable<string>;
    includeOptionPositions?: boolean;
    includeEquityPositions?: boolean;
    includeTriggers?: boolean;
    touchedChain?: boolean;
  }): void {
    if (wsClients.size === 0) return;
    // Read latest quotes & activeChain at send time (after any awaited triggerEngine.evaluateTick)
    // and filter out placeholder UNKNOWN quotes that lack instrument metadata.
    const latestOptionQuotes: OptionContractQuote[] = [];
    const seenOptionIds = new Set<string>();
    for (const id of params.optionIds) {
      if (seenOptionIds.has(id)) continue;
      seenOptionIds.add(id);
      const q = quoteCache.get(id);
      if (q?.symbol && q.symbol !== 'UNKNOWN' && q.strikeSubCents > 0) {
        latestOptionQuotes.push(q);
      }
    }
    const latestUnderlyingQuotes: Record<string, number> = {};
    const latestUnderlyingQuoteDetails: NonNullable<QuoteDeltaPayload['underlyingQuoteDetails']> = {};
    for (const rawSym of params.underlyingSymbols) {
      const sym = rawSym.toUpperCase();
      const px = underlyingQuotesCache.get(sym);
      if (px !== undefined && px > 0) {
        latestUnderlyingQuotes[sym] = px;
      }
      const detail = toUnderlyingQuoteDetail(sym, equityQuoteCache.get(sym));
      if (detail) {
        latestUnderlyingQuoteDetails[sym] = detail;
      }
    }
    const chainMeta: QuoteDeltaPayload['activeChainUpdate'] | undefined =
      params.touchedChain && activeChain
        ? {
            symbol: activeChain.symbol,
            selectedExpiration: activeChain.selectedExpiration,
            asOfMs: activeChain.asOfMs,
            underlyingPriceSubCents: activeChain.underlyingPriceSubCents,
            underlyingChangePct: activeChain.underlyingChangePct,
            underlyingSparkline: activeChain.underlyingSparkline,
          }
        : undefined;

    if (lastBroadcastAccountNumber !== activeAccountNumber) {
      resetBroadcastDeltaRefs();
      lastBroadcastAccountNumber = activeAccountNumber;
    }

    const sendOptionPositions =
      Boolean(params.includeOptionPositions) && optionPositions !== lastBroadcastOptionPositions;
    const sendEquityPositions =
      Boolean(params.includeEquityPositions) && equityPositions !== lastBroadcastEquityPositions;
    const curTriggersVersion = ledger.getPriceTriggersVersion();
    const sendTriggers =
      Boolean(params.includeTriggers) && curTriggersVersion !== lastBroadcastPriceTriggersVersion;
    const latestTriggers = sendTriggers
      ? triggerEngine.listTriggers(100, activeAccountNumber)
      : null;

    if (sendOptionPositions) lastBroadcastOptionPositions = optionPositions;
    if (sendEquityPositions) lastBroadcastEquityPositions = equityPositions;
    if (sendTriggers) lastBroadcastPriceTriggersVersion = curTriggersVersion;

    const broadcastNowMs = clock.now();
    lastQuoteDeltaBroadcastMs = broadcastNowMs;
    const data: QuoteDeltaPayload = {
      serverNowMs: broadcastNowMs,
      lastPollSuccessMs,
      lastQuotePollSuccessMs,
      activeAccountNumber,
      optionQuotes: latestOptionQuotes,
      underlyingQuotes: latestUnderlyingQuotes,
      ...(Object.keys(latestUnderlyingQuoteDetails).length > 0
        ? { underlyingQuoteDetails: latestUnderlyingQuoteDetails }
        : {}),
      ...(chainMeta ? { activeChainUpdate: chainMeta } : {}),
      ...(sendOptionPositions ? { optionPositions } : {}),
      ...(sendEquityPositions ? { equityPositions } : {}),
      ...(sendTriggers && latestTriggers ? { priceTriggers: latestTriggers } : {}),
    };
    broadcastWs({ type: 'QUOTE_DELTA', data });
  }

  /**
   * Non-blocking background enrichment for secondary Robinhood MCP data (market pulse, watchlists,
   * earnings, realized P&L, and agentic trade approvals). Strictly respects per-resource TTLs so
   * it never bloats rate limits or blocks the refreshAll / trading critical path.
   */
  function scheduleBackgroundEnrichment(): void {
    if (
      opts.disableBackgroundPolling ||
      isClosing ||
      mcpClient.getTransportState() !== 'READY' ||
      rateGovernor.getRateLimitedUntilMs() !== null
    ) {
      return;
    }
    const epoch = enrichmentEpoch;
    const now = clock.now();

    const maybeBroadcast = () => {
      if (!isClosing && epoch === enrichmentEpoch && mcpClient.getTransportState() === 'READY') {
        broadcastSnapshot();
      }
    };

    // 1. Index Pulse (VIX, SPX, NDX) — TTL 20s
    if (!marketPulseInFlight && (lastMarketPulsePollMs === 0 || now - lastMarketPulsePollMs >= MARKET_PULSE_TTL_MS)) {
      marketPulseInFlight = true;
      lastMarketPulsePollMs = now;
      const pollStartedMs = now;
      void mcpClient
        .getIndexQuotes(['VIX', 'SPX', 'NDX'], RequestLane.BACKGROUND, shutdownAbortController.signal)
        .then((quotes) => {
          if (epoch === enrichmentEpoch && !isClosing) {
            if (quotes.length > 0) {
              setMarketPulse(quotes);
              const mirrorAsOfMs = clock.now();
              for (const pulse of quotes) {
                const sym = pulse.symbol.trim().toUpperCase();
                if (!sym || pulse.priceSubCents <= 0) continue;
                const existingAsOfMs = underlyingQuoteAsOfCache.get(sym);
                const existingEq = equityQuoteCache.get(sym);
                const pulseUpdatedAtMs = pulse.updatedAtMs ?? 0;
                const existingLastTradeMs = existingEq?.lastTradeAtMs ?? 0;
                const isBrokerOlder =
                  pulseUpdatedAtMs > 0 &&
                  existingLastTradeMs > 0 &&
                  pulseUpdatedAtMs < existingLastTradeMs;
                const isBrokerNewer =
                  pulseUpdatedAtMs > 0 &&
                  existingLastTradeMs > 0 &&
                  pulseUpdatedAtMs > existingLastTradeMs;
                const shouldMirror =
                  !isBrokerOlder &&
                  (existingAsOfMs === undefined || existingAsOfMs < pollStartedMs || isBrokerNewer);
                if (shouldMirror) {
                  lruSet(underlyingQuotesCache, sym, pulse.priceSubCents, MAX_UNDERLYING_QUOTES_CACHE);
                  lruSet(underlyingQuoteAsOfCache, sym, mirrorAsOfMs, MAX_UNDERLYING_QUOTES_CACHE);
                  lruSet(
                    equityQuoteCache,
                    sym,
                    {
                      symbol: sym,
                      lastPriceSubCents: pulse.priceSubCents,
                      bidSubCents: pulse.priceSubCents,
                      askSubCents: pulse.priceSubCents,
                      priorCloseSubCents:
                        pulse.prevCloseSubCents > 0 ? pulse.prevCloseSubCents : pulse.priceSubCents,
                      changePct: pulse.changePct,
                      sparkline: existingEq?.sparkline ?? [],
                      quoteAsOfMs: mirrorAsOfMs,
                      lastTradeAtMs: pulse.updatedAtMs ?? 0,
                    },
                    MAX_UNDERLYING_QUOTES_CACHE,
                  );
                }
              }
              maybeBroadcast();
            }
          }
        })
        .catch(() => {
          if (epoch === enrichmentEpoch && !isClosing) {
            lastMarketPulsePollMs = clock.now() - MARKET_PULSE_TTL_MS + ENRICHMENT_ERROR_RETRY_MS;
          }
        })
        .finally(() => {
          marketPulseInFlight = false;
        });
    }

    // 2. Equity & Option Watchlists — TTL 5 minutes (invalidated on star/unstar)
    if (!watchlistsInFlight && (lastWatchlistsPollMs === 0 || now - lastWatchlistsPollMs >= WATCHLISTS_TTL_MS)) {
      watchlistsInFlight = true;
      lastWatchlistsPollMs = now;
      const wlEpoch = watchlistsEpoch;
      void Promise.all([
        mcpClient.getWatchlistSymbols(RequestLane.BACKGROUND),
        mcpClient.getOptionWatchlist(RequestLane.BACKGROUND),
      ])
        .then(([eqSyms, optIds]) => {
          if (epoch === enrichmentEpoch && !isClosing) {
            liveWatchlistSymbols = eqSyms;
            if (wlEpoch === watchlistsEpoch) {
              optionWatchlistIds = optIds;
            }
            maybeBroadcast();
          }
        })
        .catch(() => {
          if (epoch === enrichmentEpoch && !isClosing) {
            lastWatchlistsPollMs = clock.now() - WATCHLISTS_TTL_MS + ENRICHMENT_ERROR_RETRY_MS;
          }
        })
        .finally(() => {
          watchlistsInFlight = false;
        });
    }

    // 3. Active Chain Earnings Alert — cached per symbol with 15 minute TTL (skip market indexes which have no earnings)
    const activeSym = (activeChain?.symbol ?? selectedChainSymbol).trim().toUpperCase();
    const cachedEarn = activeSym ? earningsCache.get(activeSym) : undefined;
    if (
      activeSym &&
      !mcpClient.isKnownIndexSymbol(activeSym) &&
      !earningsInFlight.has(activeSym) &&
      (!cachedEarn || now - cachedEarn.fetchedAtMs >= EARNINGS_TTL_MS)
    ) {
      earningsInFlight.add(activeSym);
      void mcpClient
        .getEarningsResults(activeSym, RequestLane.BACKGROUND)
        .then((info) => {
          if (epoch === enrichmentEpoch && !isClosing) {
            lruSet(earningsCache, activeSym, { info, fetchedAtMs: clock.now() }, MAX_EARNINGS_CACHE);
            maybeBroadcast();
          }
        })
        .catch((err) => {
          if (epoch === enrichmentEpoch && !isClosing) {
            // Deterministic ETF / symbol-without-earnings rejection: cache empty for full TTL
            const isDeterministicNotFound =
              err instanceof McpToolError && err.isDeterministicReject;
            lruSet(
              earningsCache,
              activeSym,
              {
                info: isDeterministicNotFound
                  ? {
                      symbol: activeSym,
                      nextReportDate: null,
                      timing: null,
                      epsEstimate: null,
                      daysUntil: null,
                    }
                  : (cachedEarn?.info ?? null),
                fetchedAtMs: isDeterministicNotFound
                  ? clock.now()
                  : clock.now() - EARNINGS_TTL_MS + ENRICHMENT_ERROR_RETRY_MS,
              },
              MAX_EARNINGS_CACHE,
            );
          }
        })
        .finally(() => {
          earningsInFlight.delete(activeSym);
        });
    }

    // 4. Realized P&L (day, ytd) — cached per account with 60s TTL
    const acct = activeAccountNumber;
    const cachedPnl = acct ? realizedPnlCache.get(acct) : undefined;
    if (
      acct &&
      !realizedPnlInFlight.has(acct) &&
      (!cachedPnl || now - cachedPnl.fetchedAtMs >= REALIZED_PNL_TTL_MS)
    ) {
      realizedPnlInFlight.add(acct);
      void Promise.all([
        mcpClient.getRealizedPnl(acct, 'day', RequestLane.BACKGROUND),
        mcpClient.getRealizedPnl(acct, 'ytd', RequestLane.BACKGROUND),
      ])
        .then(([dayCents, ytdCents]) => {
          if (epoch === enrichmentEpoch && !isClosing) {
            const summary: RealizedPnlSummary = {
              dayCents,
              monthCents: cachedPnl?.summary.monthCents ?? null,
              ytdCents,
            };
            lruSet(realizedPnlCache, acct, { summary, fetchedAtMs: clock.now() }, MAX_ACCOUNT_DATA_CACHE);
            maybeBroadcast();
          }
        })
        .catch(() => {
          if (epoch === enrichmentEpoch && !isClosing) {
            lruSet(
              realizedPnlCache,
              acct,
              {
                summary: cachedPnl?.summary ?? { dayCents: null, monthCents: null, ytdCents: null },
                fetchedAtMs: clock.now() - REALIZED_PNL_TTL_MS + ENRICHMENT_ERROR_RETRY_MS,
              },
              MAX_ACCOUNT_DATA_CACHE,
            );
          }
        })
        .finally(() => {
          realizedPnlInFlight.delete(acct);
        });
    }

    // 5. Pending Trade Approvals — ONLY when activeAccount.agenticAllowed === true, TTL 15s
    const activeAcctObj = acct ? accounts.find((a) => a.accountNumber === acct) : null;
    const cachedApprovals = acct ? pendingApprovalsCache.get(acct) : undefined;
    if (
      acct &&
      activeAcctObj?.agenticAllowed === true &&
      !pendingApprovalsInFlight.has(acct) &&
      (!cachedApprovals || now - cachedApprovals.fetchedAtMs >= PENDING_APPROVALS_TTL_MS)
    ) {
      pendingApprovalsInFlight.add(acct);
      void mcpClient
        .getPendingTradeApprovalsCount(acct, RequestLane.BACKGROUND)
        .then((count) => {
          if (epoch === enrichmentEpoch && !isClosing) {
            lruSet(pendingApprovalsCache, acct, { count, fetchedAtMs: clock.now() }, MAX_ACCOUNT_DATA_CACHE);
            maybeBroadcast();
          }
        })
        .catch(() => {
          if (epoch === enrichmentEpoch && !isClosing) {
            lruSet(
              pendingApprovalsCache,
              acct,
              {
                count: cachedApprovals?.count ?? 0,
                fetchedAtMs: clock.now() - PENDING_APPROVALS_TTL_MS + ENRICHMENT_ERROR_RETRY_MS,
              },
              MAX_ACCOUNT_DATA_CACHE,
            );
          }
        })
        .finally(() => {
          pendingApprovalsInFlight.delete(acct);
        });
    }
  }

  // -------------------------------------------------------------------------
  // Chain Loader & Polling Coordinator
  // -------------------------------------------------------------------------

  async function getCachedChainMeta(
    symbol: string,
    lane: RequestLane,
    signal?: AbortSignal,
  ): Promise<OptionChainMetadata | null> {
    const upper = symbol.trim().toUpperCase();
    const cached = chainMetaCache.get(upper);
    if (cached && clock.now() - cached.fetchedAtMs < 10 * 60_000) {
      return cached.meta;
    }
    const fetched = await mcpClient.getOptionChains(upper, lane, signal);
    if (fetched) {
      lruSet(chainMetaCache, upper, { meta: fetched, fetchedAtMs: clock.now() }, MAX_CHAIN_META_CACHE);
    }
    return fetched;
  }

  async function getCachedInstruments(
    symbol: string,
    chainId: string,
    expirationDate: string,
    lane: RequestLane,
    signal?: AbortSignal,
    optsHint?: { underlyingPriceSubCents?: number; strikeRadius?: number },
  ): Promise<{ instruments: OptionInstrumentInfo[]; complete: boolean }> {
    const key = `${symbol.toUpperCase()}:${chainId}:${expirationDate}`;
    const cached = chainInstrumentsCache.get(key);
    const spot = optsHint?.underlyingPriceSubCents ?? 0;
    const radius = optsHint?.strikeRadius ?? selectedStrikeRadius;
    const wantsAll = radius >= 50 || spot <= 0;
    const minAbove = wantsAll ? 0 : Math.max(radius + 8, 20);

    const countSidesAboveSpot = (list: OptionInstrumentInfo[]): { calls: number; puts: number } => {
      const callAbove = new Set<number>();
      const putAbove = new Set<number>();
      for (const inst of list) {
        if (inst.strikeSubCents > spot) {
          if (inst.optionType === 'call') callAbove.add(inst.strikeSubCents);
          else putAbove.add(inst.strikeSubCents);
        }
      }
      return { calls: callAbove.size, puts: putAbove.size };
    };

    const hasEnoughAboveSpot = (list: OptionInstrumentInfo[]): boolean => {
      if (wantsAll) return false;
      const counts = countSidesAboveSpot(list);
      return counts.calls >= minAbove && counts.puts >= minAbove;
    };

    const cacheFresh = Boolean(cached && clock.now() - cached.fetchedAtMs < 5 * 60_000);
    if (
      cacheFresh &&
      cached &&
      (cached.complete || (cached.ascendingOrdered && hasEnoughAboveSpot(cached.instruments)))
    ) {
      return { instruments: cached.instruments, complete: cached.complete };
    }

    const startCursor = cacheFresh && cached && !cached.complete ? cached.nextCursor : null;
    const baseList = startCursor && cached ? cached.instruments : [];
    const baseAscendingOrdered = startCursor && cached ? cached.ascendingOrdered : true;
    const existingAboveCount = (() => {
      if (wantsAll || !baseAscendingOrdered || baseList.length === 0) return 0;
      const counts = countSidesAboveSpot(baseList);
      return Math.min(counts.calls, counts.puts);
    })();
    const remainingAboveNeeded = wantsAll ? 0 : Math.max(1, minAbove - existingAboveCount);
    const startEpoch = authSessionEpoch;

    const persistInstrumentsProgress = (pageState: {
      instruments: OptionInstrumentInfo[];
      nextCursor: string | null;
      complete: boolean;
      ascendingOrdered: boolean;
    }): OptionInstrumentInfo[] => {
      const merged: OptionInstrumentInfo[] = [...baseList];
      const seen = new Set(baseList.map((i) => i.optionId));
      for (const inst of pageState.instruments) {
        if (!seen.has(inst.optionId)) {
          seen.add(inst.optionId);
          merged.push(inst);
        }
      }
      if (merged.length > 0 && startEpoch === authSessionEpoch && !isClosing) {
        const lastBaseStrike = baseList[baseList.length - 1]?.strikeSubCents ?? 0;
        const firstNewStrike = pageState.instruments[0]?.strikeSubCents ?? lastBaseStrike;
        const combinedAscending =
          baseAscendingOrdered &&
          pageState.ascendingOrdered &&
          (lastBaseStrike <= 0 || firstNewStrike >= lastBaseStrike);
        lruSet(
          chainInstrumentsCache,
          key,
          {
            instruments: merged,
            nextCursor: pageState.nextCursor,
            complete: pageState.complete,
            ascendingOrdered: combinedAscending,
            fetchedAtMs: clock.now(),
          },
          MAX_CHAIN_INSTRUMENTS_CACHE,
        );
        for (const inst of pageState.instruments) {
          lruSet(instrumentCache, inst.optionId, inst, MAX_INSTRUMENT_CACHE);
        }
      }
      return merged;
    };

    const paged = await mcpClient.getOptionInstrumentsPaged(
      {
        symbol: symbol.toUpperCase(),
        chainId,
        expirationDate,
        stopAboveStrikeSubCents: wantsAll || !baseAscendingOrdered ? 0 : spot,
        minStrikesAboveSpot: remainingAboveNeeded,
        startCursor,
        onPage: (pageState) => {
          persistInstrumentsProgress(pageState);
        },
      },
      lane,
      signal,
    );

    return { instruments: persistInstrumentsProgress(paged), complete: paged.complete };
  }

  /**
   * Opportunistically schedules non-blocking background follow-ups after `loadChain`:
   * 1. One-time ATM `priorCloseSubCents` cold-start backfill (single <=20-ID `getOptionQuotes` call
   *    when the initial >20-contract chain batch omitted `closes`), tracked per `${optionId}:${etDate}`.
   * 2. Prefetch of option instruments for the next 2 upcoming expirations so switching 0DTE <-> 1DTE
   *    <-> 2DTE is near-instant.
   * Both share `chainPrefetchAbort`, respect `disableBackgroundPolling` and urgent saga pauses, and
   * cancel immediately on symbol/expiration switch, logout, or shutdown.
   */
  function scheduleChainFollowUps(
    meta: OptionChainMetadata,
    currentExp: string,
    spotSubCents: number,
    orderedOutwardQuoteIds: string[],
  ): void {
    if (
      opts.disableBackgroundPolling ||
      isClosing ||
      mcpClient.getTransportState() !== 'READY' ||
      rateGovernor.isUrgentSagaActive() ||
      rateGovernor.getRateLimitedUntilMs() !== null
    ) {
      return;
    }

    const todayEt = getEasternParts(clock.now()).dateStr;
    const atmBackfillIds =
      orderedOutwardQuoteIds.length > 20
        ? orderedOutwardQuoteIds.slice(0, 20).filter((id) => {
            const q = quoteCache.get(id);
            if (q && q.priorCloseSubCents > 0) return false;
            if (priorCloseBackfilledKeys.has(`${id}:${todayEt}`)) return false;
            if (priorCloseBackfillInFlight.has(id)) return false;
            return true;
          })
        : [];

    const upcoming = meta.expirations
      .slice(0, 3)
      .filter((exp) => exp !== currentExp)
      .slice(0, 2);

    if (atmBackfillIds.length === 0 && upcoming.length === 0) return;

    if (chainPrefetchAbort) {
      chainPrefetchAbort.abort();
    }
    const prefetchAbort = new AbortController();
    chainPrefetchAbort = prefetchAbort;
    const combinedSignal = AbortSignal.any([prefetchAbort.signal, shutdownAbortController.signal]);
    const startEpoch = authSessionEpoch;
    let activeTasks = 0;
    const releaseTask = () => {
      activeTasks -= 1;
      if (activeTasks <= 0 && chainPrefetchAbort === prefetchAbort) {
        chainPrefetchAbort = null;
      }
    };

    // 1. One-time ATM priorCloseSubCents cold-start backfill (single <=20-ID BACKGROUND call)
    if (atmBackfillIds.length > 0) {
      activeTasks += 1;
      for (const id of atmBackfillIds) {
        priorCloseBackfillInFlight.add(id);
      }
      void (async () => {
        try {
          if (
            isClosing ||
            combinedSignal.aborted ||
            startEpoch !== authSessionEpoch ||
            mcpClient.getTransportState() !== 'READY' ||
            rateGovernor.isUrgentSagaActive() ||
            rateGovernor.getRateLimitedUntilMs() !== null
          ) {
            return;
          }
          const fetched = await mcpClient.getOptionQuotes(
            atmBackfillIds,
            RequestLane.BACKGROUND,
            instrumentCache,
            combinedSignal,
            20,
          );
          if (isClosing || combinedSignal.aborted || startEpoch !== authSessionEpoch) {
            return;
          }
          for (const id of atmBackfillIds) {
            lruSet(priorCloseBackfilledKeys, `${id}:${todayEt}`, true, MAX_PRIOR_CLOSE_BACKFILL_KEYS);
          }
          const updatedById = new Map<string, OptionContractQuote>();
          for (const q of fetched.values()) {
            const merged = upsertQuoteRaceSafe(q);
            updatedById.set(merged.optionId, merged);
          }
          if (updatedById.size === 0) return;

          let touchedPositions = false;
          let touchedChain = false;
          if (optionPositions.some((p) => updatedById.has(p.optionId))) {
            optionPositions = mergeQuotesIntoOptionPositions(optionPositions);
            touchedPositions = true;
          }
          if (activeChain) {
            const nextStrikes = activeChain.strikes.map((row) => {
              let nextCall = row.call;
              let nextPut = row.put;
              if (row.call) {
                const u = updatedById.get(row.call.optionId);
                if (u) {
                  if (row.call.quoteAsOfMs > u.quoteAsOfMs) {
                    if (u.priorCloseSubCents > 0 && row.call.priorCloseSubCents <= 0) {
                      nextCall = { ...row.call, priorCloseSubCents: u.priorCloseSubCents };
                      touchedChain = true;
                    }
                  } else {
                    nextCall = u;
                    touchedChain = true;
                  }
                }
              }
              if (row.put) {
                const u = updatedById.get(row.put.optionId);
                if (u) {
                  if (row.put.quoteAsOfMs > u.quoteAsOfMs) {
                    if (u.priorCloseSubCents > 0 && row.put.priorCloseSubCents <= 0) {
                      nextPut = { ...row.put, priorCloseSubCents: u.priorCloseSubCents };
                      touchedChain = true;
                    }
                  } else {
                    nextPut = u;
                    touchedChain = true;
                  }
                }
              }
              return nextCall === row.call && nextPut === row.put
                ? row
                : { ...row, call: nextCall, put: nextPut };
            });
            if (touchedChain) {
              activeChain = { ...activeChain, strikes: nextStrikes };
            }
          }
          if (
            (touchedPositions || touchedChain) &&
            !isClosing &&
            startEpoch === authSessionEpoch &&
            mcpClient.getTransportState() === 'READY'
          ) {
            broadcastQuoteDelta({
              optionIds: updatedById.keys(),
              underlyingSymbols: [],
              includeOptionPositions: touchedPositions,
              touchedChain,
            });
          }
        } catch {
          // Best-effort opportunistic cold-start backfill
        } finally {
          for (const id of atmBackfillIds) {
            priorCloseBackfillInFlight.delete(id);
          }
          releaseTask();
        }
      })();
    }

    // 2. Upcoming expiration instrument prefetch (next 2 expirations)
    if (upcoming.length > 0) {
      activeTasks += 1;
      const upper = meta.symbol.trim().toUpperCase();
      const minAboveTarget =
        selectedStrikeRadius >= 50 || spotSubCents <= 0 ? 0 : Math.max(selectedStrikeRadius + 8, 20);

      void (async () => {
        try {
          for (const exp of upcoming) {
            if (
              isClosing ||
              combinedSignal.aborted ||
              startEpoch !== authSessionEpoch ||
              mcpClient.getTransportState() !== 'READY' ||
              rateGovernor.isUrgentSagaActive() ||
              rateGovernor.getRateLimitedUntilMs() !== null
            ) {
              return;
            }
            const chosenChainId = meta.chainIdByExpiration?.[exp] ?? meta.chainId;
            const cacheKey = `${upper}:${chosenChainId}:${exp}`;
            const existing = chainInstrumentsCache.get(cacheKey);
            const isFresh = Boolean(existing && clock.now() - existing.fetchedAtMs < 5 * 60_000);
            if (isFresh && existing) {
              if (existing.complete) continue;
              if (existing.ascendingOrdered && minAboveTarget > 0) {
                const callAbove = new Set<number>();
                const putAbove = new Set<number>();
                for (const inst of existing.instruments) {
                  if (inst.strikeSubCents > spotSubCents) {
                    if (inst.optionType === 'call') callAbove.add(inst.strikeSubCents);
                    else putAbove.add(inst.strikeSubCents);
                  }
                }
                if (callAbove.size >= minAboveTarget && putAbove.size >= minAboveTarget) continue;
              }
            }
            if (chainPrefetchInFlight.has(cacheKey)) continue;
            chainPrefetchInFlight.add(cacheKey);
            try {
              await getCachedInstruments(upper, chosenChainId, exp, RequestLane.BACKGROUND, combinedSignal, {
                underlyingPriceSubCents: spotSubCents,
                strikeRadius: selectedStrikeRadius,
              });
            } catch {
              // Best-effort opportunistic background prefetch
            } finally {
              chainPrefetchInFlight.delete(cacheKey);
            }
          }
        } finally {
          releaseTask();
        }
      })();
    }
  }

  const verifiedInstrumentIds = new Set<string>();

  function seedInstrumentCacheFromPositions(positions: OptionPosition[]): void {
    for (const p of positions) {
      if (
        !instrumentCache.has(p.optionId) &&
        p.symbol &&
        p.symbol !== 'UNKNOWN' &&
        p.expirationDate !== '2099-01-01'
      ) {
        lruSet(
          instrumentCache,
          p.optionId,
          {
            optionId: p.optionId,
            chainId: p.chainId,
            symbol: p.symbol,
            expirationDate: p.expirationDate,
            strikeSubCents: p.strikeSubCents,
            optionType: p.optionType,
            multiplier: p.multiplier,
            minTicks: p.minTicks,
            tradable: p.tradable,
            state: 'active',
            ...(p.settleOnOpen !== undefined ? { settleOnOpen: p.settleOnOpen } : {}),
          },
          MAX_INSTRUMENT_CACHE,
        );
      }
    }
  }

  async function ensurePositionInstruments(
    positions: OptionPosition[],
    lane: RequestLane,
    extraOptionIds: readonly string[] = [],
  ): Promise<void> {
    const missing = [
      ...new Set([
        ...positions.map((p) => p.optionId),
        ...extraOptionIds,
      ]),
    ].filter((id) => Boolean(id) && (!verifiedInstrumentIds.has(id) || !instrumentCache.has(id)));
    if (missing.length > 0) {
      try {
        // Pre-warm chain metadata for any held index symbols so chainSettleOnOpenById is populated
        // before getOptionInstrumentsByIds parses instruments (e.g. held AM-settled SPX while SPY is active).
        const heldIndexSyms = new Set<string>();
        for (const p of positions) {
          if (!missing.includes(p.optionId)) continue;
          const canonical = resolveIndexQuoteSymbol(p.symbol);
          if (canonical && canonical !== 'UNKNOWN' && mcpClient.isKnownIndexSymbol(canonical)) {
            heldIndexSyms.add(canonical);
          }
        }
        if (heldIndexSyms.size > 0) {
          await Promise.allSettled([...heldIndexSyms].map((sym) => getCachedChainMeta(sym, lane)));
        }

        const fetched = await mcpClient.getOptionInstrumentsByIds(missing, lane);

        // If any fetched index instrument still lacks settleOnOpen (e.g. symbol was UNKNOWN before lookup),
        // fetch its chain metadata and attach settleOnOpen directly from the chain record.
        const missingSettleIndexSyms = new Set<string>();
        for (const inst of fetched) {
          const canonical = resolveIndexQuoteSymbol(inst.symbol);
          if (mcpClient.isKnownIndexSymbol(canonical) && inst.settleOnOpen === undefined) {
            missingSettleIndexSyms.add(canonical);
          }
        }
        const metaByCanonical = new Map<string, OptionChainMetadata>();
        if (missingSettleIndexSyms.size > 0) {
          const settled = await Promise.allSettled(
            [...missingSettleIndexSyms].map(async (sym) => ({ sym, meta: await getCachedChainMeta(sym, lane) })),
          );
          for (const entry of settled) {
            if (entry.status === 'fulfilled' && entry.value.meta) {
              metaByCanonical.set(entry.value.sym, entry.value.meta);
            }
          }
        }

        for (const rawInst of fetched) {
          let inst = rawInst;
          const canonical = resolveIndexQuoteSymbol(inst.symbol);
          const isIdx = mcpClient.isKnownIndexSymbol(canonical);
          if (isIdx && inst.settleOnOpen === undefined) {
            const meta = metaByCanonical.get(canonical) ?? chainMetaCache.get(canonical)?.meta;
            const optsForExp = meta?.chainIdsByExpiration?.[inst.expirationDate];
            const matchByChain = optsForExp?.find((c) => c.chainId === inst.chainId);
            if (matchByChain) {
              inst = { ...inst, settleOnOpen: matchByChain.settleOnOpen };
            }
          }
          lruSet(instrumentCache, inst.optionId, inst, MAX_INSTRUMENT_CACHE);
          if (!isIdx || inst.settleOnOpen !== undefined) {
            verifiedInstrumentIds.add(inst.optionId);
            if (verifiedInstrumentIds.size > MAX_INSTRUMENT_CACHE) {
              const oldest = verifiedInstrumentIds.values().next().value;
              if (oldest !== undefined) verifiedInstrumentIds.delete(oldest);
            }
          }
        }
      } catch (err) {
        app.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'getOptionInstrumentsByIds failed');
      }
    }
    seedInstrumentCacheFromPositions(positions);
  }

  function applyActiveChainOptionQuotes(
    mergedFreshQuotes: ReadonlyMap<string, OptionContractQuote>,
    rehydrateHeldQty: boolean,
  ): boolean {
    if (!activeChain || mergedFreshQuotes.size === 0) return false;
    let heldByOptionId: Map<string, number> | null = null;
    if (rehydrateHeldQty) {
      heldByOptionId = new Map<string, number>();
      for (const pos of optionPositions) {
        if (activeAccountNumber && pos.accountNumber !== activeAccountNumber) continue;
        const signed = pos.positionType === 'long' ? pos.quantity : -pos.quantity;
        heldByOptionId.set(pos.optionId, (heldByOptionId.get(pos.optionId) ?? 0) + signed);
      }
    }
    const { nextChain, changed } = applyActiveChainOptionQuotesPure(
      activeChain,
      mergedFreshQuotes,
      heldByOptionId,
      clock.now(),
    );
    if (!changed) return false;
    activeChain = nextChain;
    return true;
  }

  function applyEquityQuotesUpdate(
    eqMap: Map<string, EquityQuoteInfo>,
    deltaUnderlyingSymbols: string[],
  ): { touchedChain: boolean; touchedEquityPositions: boolean } {
    const changedSyms = new Set<string>();
    for (const [sym, eqVal] of eqMap.entries()) {
      const upperSym = sym.toUpperCase();
      if (eqVal.lastPriceSubCents <= 0) continue;
      if ((underlyingQuoteAsOfCache.get(upperSym) ?? 0) > eqVal.quoteAsOfMs) {
        continue;
      }
      const prevPublished = lastPublishedEquityQuotes.get(upperSym);
      if (!isEquityQuoteDataEqual(prevPublished, eqVal)) {
        changedSyms.add(upperSym);
        deltaUnderlyingSymbols.push(sym);
        lruSet(lastPublishedEquityQuotes, upperSym, eqVal, MAX_UNDERLYING_QUOTES_CACHE);
      }
    }
    recordEquityQuotes(eqMap);
    const prevEquityPositions = equityPositions;
    if (changedSyms.size > 0) {
      equityPositions = mergeQuotesIntoEquityPositions(equityPositions);
    }
    const touchedEquityPositions = equityPositions !== prevEquityPositions;
    let touchedChain = false;
    if (activeChain) {
      const chainSymUpper = activeChain.symbol.toUpperCase();
      const canonicalUpper = resolveIndexQuoteSymbol(activeChain.symbol).toUpperCase();
      const touchedChainSym =
        changedSyms.has(chainSymUpper) ||
        changedSyms.has(canonicalUpper) ||
        eqMap.has(activeChain.symbol) ||
        eqMap.has(canonicalUpper);
      const eq = touchedChainSym
        ? equityQuoteCache.get(chainSymUpper) ?? equityQuoteCache.get(canonicalUpper)
        : undefined;
      if (eq) {
        const nextSparkline = eq.sparkline.length > 0 ? eq.sparkline : activeChain.underlyingSparkline;
        const sparklineChanged =
          nextSparkline !== activeChain.underlyingSparkline &&
          (nextSparkline.length !== activeChain.underlyingSparkline.length ||
            nextSparkline.some((v, idx) => v !== activeChain!.underlyingSparkline[idx]));
        if (
          activeChain.underlyingPriceSubCents !== eq.lastPriceSubCents ||
          activeChain.underlyingChangePct !== eq.changePct ||
          sparklineChanged
        ) {
          activeChain = {
            ...activeChain,
            underlyingPriceSubCents: eq.lastPriceSubCents,
            underlyingChangePct: eq.changePct,
            underlyingSparkline: sparklineChanged ? nextSparkline : activeChain.underlyingSparkline,
          };
          touchedChain = true;
        }
      }
    }
    return { touchedChain, touchedEquityPositions };
  }

  function mergeQuotesIntoOptionPositions(rawPositions: OptionPosition[]): OptionPosition[] {
    seedInstrumentCacheFromPositions(rawPositions);
    const activeAcct = accounts.find((a) => a.accountNumber === activeAccountNumber) ?? null;
    const acctByNum = new Map(accounts.map((a) => [a.accountNumber, a]));
    const nowMs = clock.now();
    let anyChanged = rawPositions.length !== optionPositions.length;
    const prevByKey =
      rawPositions === optionPositions
        ? null
        : new Map(optionPositions.map((p) => [`${p.accountNumber}:${p.optionId}`, p]));

    const next = rawPositions.map((p, idx) => {
      const prev =
        rawPositions === optionPositions
          ? p
          : prevByKey?.get(`${p.accountNumber}:${p.optionId}`) ?? optionPositions[idx];
      const posAcct = acctByNum.get(p.accountNumber) ?? activeAcct;
      const tradable = Boolean(posAcct?.agenticAllowed && p.tradable);
      const inst = instrumentCache.get(p.optionId);
      const expirationDate = inst?.expirationDate || p.expirationDate;
      const dte = inst ? computeDte(expirationDate, nowMs) : p.dte;
      const q = quoteCache.get(p.optionId);
      const nextMinTicks = inst ? inst.minTicks : p.minTicks;
      const sameMinTicks =
        prev !== undefined &&
        prev.minTicks.belowTickSubCents === nextMinTicks.belowTickSubCents &&
        prev.minTicks.aboveTickSubCents === nextMinTicks.aboveTickSubCents &&
        prev.minTicks.cutoffPriceSubCents === nextMinTicks.cutoffPriceSubCents;
      const noQuoteSettle =
        inst?.settleOnOpen !== undefined ? inst.settleOnOpen : p.settleOnOpen;
      if (!q) {
        if (
          prev &&
          prev === p &&
          prev.tradable === tradable &&
          sameMinTicks &&
          prev.settleOnOpen === noQuoteSettle &&
          (!inst ||
            (prev.symbol === (inst.symbol && inst.symbol !== 'UNKNOWN' ? inst.symbol : p.symbol) &&
              prev.strikeSubCents === (inst.strikeSubCents > 0 ? inst.strikeSubCents : p.strikeSubCents) &&
              prev.optionType === inst.optionType &&
              prev.expirationDate === expirationDate &&
              prev.dte === dte &&
              prev.multiplier === (inst.multiplier || p.multiplier)))
        ) {
          return prev;
        }
        anyChanged = true;
        return inst
          ? {
              ...p,
              symbol: inst.symbol && inst.symbol !== 'UNKNOWN' ? inst.symbol : p.symbol,
              strikeSubCents: inst.strikeSubCents > 0 ? inst.strikeSubCents : p.strikeSubCents,
              optionType: inst.optionType,
              expirationDate,
              dte,
              minTicks: inst.minTicks,
              multiplier: inst.multiplier || p.multiplier,
              tradable,
              ...(inst.settleOnOpen !== undefined
                ? { settleOnOpen: inst.settleOnOpen }
                : p.settleOnOpen !== undefined
                  ? { settleOnOpen: p.settleOnOpen }
                  : {}),
            }
          : { ...p, tradable };
      }

      const symbol = inst && inst.symbol && inst.symbol !== 'UNKNOWN' ? inst.symbol : p.symbol;
      const strikeSubCents = inst && inst.strikeSubCents > 0 ? inst.strikeSubCents : p.strikeSubCents;
      const optionType = inst ? inst.optionType : p.optionType;
      const multiplier = inst ? inst.multiplier || p.multiplier : p.multiplier;
      const settleOnOpen =
        inst?.settleOnOpen !== undefined
          ? inst.settleOnOpen
          : p.settleOnOpen !== undefined
            ? p.settleOnOpen
            : q.settleOnOpen;
      const grossMv = Math.round((q.markSubCents * p.quantity * multiplier) / 100);
      const signedMv = p.positionType === 'long' ? grossMv : -grossMv;
      const costTotal = Math.round((p.averageCostPerShareSubCents * p.quantity * multiplier) / 100);
      const unrealizedPnlCents = p.positionType === 'long' ? grossMv - costTotal : costTotal - grossMv;
      const unrealizedPnlPct =
        costTotal > 0 ? Number(((unrealizedPnlCents / costTotal) * 100).toFixed(2)) : 0;
      const priorCloseSubCents = q.priorCloseSubCents > 0 ? q.priorCloseSubCents : p.priorCloseSubCents;
      const overnightMarkOnly = q.overnightMarkOnly ? true : undefined;
      const overnightStaleRth = q.overnightStaleRth ? true : undefined;

      if (
        prev &&
        prev === p &&
        prev.symbol === symbol &&
        prev.strikeSubCents === strikeSubCents &&
        prev.optionType === optionType &&
        prev.expirationDate === expirationDate &&
        prev.dte === dte &&
        sameMinTicks &&
        prev.multiplier === multiplier &&
        prev.tradable === tradable &&
        prev.settleOnOpen === settleOnOpen &&
        prev.bidSubCents === q.bidSubCents &&
        prev.askSubCents === q.askSubCents &&
        prev.markSubCents === q.markSubCents &&
        prev.lastTradeSubCents === q.lastTradeSubCents &&
        prev.priorCloseSubCents === priorCloseSubCents &&
        prev.delta === q.delta &&
        prev.gamma === q.gamma &&
        prev.theta === q.theta &&
        prev.vega === q.vega &&
        prev.impliedVolatility === q.impliedVolatility &&
        prev.openInterest === q.openInterest &&
        prev.volume === q.volume &&
        prev.marketValueCents === signedMv &&
        prev.unrealizedPnlCents === unrealizedPnlCents &&
        prev.unrealizedPnlPct === unrealizedPnlPct &&
        prev.quoteAsOfMs === q.quoteAsOfMs &&
        prev.overnightMarkOnly === overnightMarkOnly &&
        prev.overnightStaleRth === overnightStaleRth
      ) {
        return prev;
      }

      anyChanged = true;
      return {
        ...p,
        symbol,
        strikeSubCents,
        optionType,
        expirationDate,
        dte,
        minTicks: inst ? inst.minTicks : p.minTicks,
        multiplier,
        tradable,
        ...(settleOnOpen !== undefined ? { settleOnOpen } : {}),
        bidSubCents: q.bidSubCents,
        askSubCents: q.askSubCents,
        markSubCents: q.markSubCents,
        lastTradeSubCents: q.lastTradeSubCents,
        priorCloseSubCents,
        delta: q.delta,
        gamma: q.gamma,
        theta: q.theta,
        vega: q.vega,
        impliedVolatility: q.impliedVolatility,
        openInterest: q.openInterest,
        volume: q.volume,
        marketValueCents: signedMv,
        unrealizedPnlCents,
        unrealizedPnlPct,
        quoteAsOfMs: q.quoteAsOfMs,
        ...(overnightMarkOnly ? { overnightMarkOnly: true } : { overnightMarkOnly: undefined }),
        ...(overnightStaleRth ? { overnightStaleRth: true } : { overnightStaleRth: undefined }),
      };
    });

    return anyChanged || rawPositions !== optionPositions ? next : optionPositions;
  }

  async function loadChain(
    symbol: string,
    expiration?: string | null,
    strikeRadius = selectedStrikeRadius,
    lane: RequestLane = RequestLane.INTERACTIVE,
    callerSignal?: AbortSignal,
    settlement?: 'pm' | 'am' | null,
    options?: { previewOnly?: boolean; minExpirationAfter?: string | null },
  ): Promise<ChainSnapshot | null> {
    const previewOnly = Boolean(options?.previewOnly);
    const minExpirationAfter = options?.minExpirationAfter ?? null;
    const upper = symbol.trim().toUpperCase();
    const clampedRadius = Math.max(3, Math.min(60, strikeRadius));
    if (mcpClient.getTransportState() !== 'READY') {
      if (previewOnly) {
        return null;
      }
      userSelectedChainExplicitly = true;
      selectedChainSymbol = upper;
      selectedChainExpiration = expiration ?? null;
      selectedStrikeRadius = clampedRadius;
      selectedChainSettlement = settlement ?? null;
      throw new ExecutionError('MCP transport not ready', 'TRANSPORT_NOT_READY', 503);
    }
    if (callerSignal?.aborted) {
      throw new AbortError('Chain load aborted');
    }
    if (!previewOnly && lane === RequestLane.INTERACTIVE) {
      userSelectedChainExplicitly = true;
    }
    const reqSeq = previewOnly ? chainRequestSeq : ++chainRequestSeq;
    const startEpoch = authSessionEpoch;

    // Supersede any in-flight chain load or background prefetch immediately unless this is a non-mutating preview
    if (!previewOnly) {
      if (activeChainLoadAbort) {
        activeChainLoadAbort.abort();
      }
      if (chainPrefetchAbort) {
        chainPrefetchAbort.abort();
        chainPrefetchAbort = null;
      }
    }
    const myAbort = new AbortController();
    if (!previewOnly) {
      activeChainLoadAbort = myAbort;
    }
    const onCallerAbort = () => myAbort.abort();
    if (callerSignal) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    try {
      const nowForEq = clock.now();
      const canonicalUpper = resolveIndexQuoteSymbol(upper);
      const cachedEq = equityQuoteCache.get(upper) ?? equityQuoteCache.get(canonicalUpper);
      const hasFreshCachedEq =
        cachedEq !== undefined &&
        cachedEq.lastPriceSubCents > 0 &&
        nowForEq - cachedEq.quoteAsOfMs < 1_000;
      const [chainMeta, eqQuotes] = await Promise.all([
        getCachedChainMeta(upper, lane, myAbort.signal),
        hasFreshCachedEq
          ? Promise.resolve(new Map<string, EquityQuoteInfo>([[upper, cachedEq]]))
          : mcpClient.getEquityQuotes([upper], lane, myAbort.signal),
      ]);
      if (myAbort.signal.aborted || startEpoch !== authSessionEpoch || isClosing) {
        throw new AbortError('Chain load aborted');
      }
      if (!chainMeta || chainMeta.expirations.length === 0) {
        return null;
      }

      if (!hasFreshCachedEq) {
        recordEquityQuotes(eqQuotes);
        if (eqQuotes.size > 0) {
          lastQuotePollSuccessMs = clock.now();
        }
        equityPositions = mergeQuotesIntoEquityPositions(equityPositions);
      }

      const eq = eqQuotes.get(upper) ?? eqQuotes.get(resolveIndexQuoteSymbol(upper));
      const underlyingPriceSubCents =
        eq?.lastPriceSubCents ??
        underlyingQuotesCache.get(upper) ??
        underlyingQuotesCache.get(resolveIndexQuoteSymbol(upper)) ??
        0;
      const chosenExp =
        expiration && chainMeta.expirations.includes(expiration)
          ? expiration
          : minExpirationAfter
            ? (chainMeta.expirations.find((e) => e > minExpirationAfter) ??
              (chainMeta.expirations.includes(minExpirationAfter)
                ? minExpirationAfter
                : chainMeta.expirations[chainMeta.expirations.length - 1]!))
            : upper === selectedChainSymbol && selectedChainExpiration && chainMeta.expirations.includes(selectedChainExpiration)
              ? selectedChainExpiration
              : chainMeta.expirations[0]!;
      const expChainOptions = chainMeta.chainIdsByExpiration?.[chosenExp] ?? [];
      let chosenChainId = chainMeta.chainIdByExpiration?.[chosenExp] ?? chainMeta.chainId;
      if (settlement === 'am') {
        const amOpt = expChainOptions.find((c) => c.settleOnOpen);
        if (amOpt) chosenChainId = amOpt.chainId;
      } else if (settlement === 'pm') {
        const pmOpt = expChainOptions.find((c) => !c.settleOnOpen);
        if (pmOpt) chosenChainId = pmOpt.chainId;
      } else if (upper === 'SPXW' || upper === 'NDXP' || upper === 'RUTW' || upper === 'VIXW') {
        const exactSymOpt = expChainOptions.find((c) => c.chainSymbol === upper);
        if (exactSymOpt) chosenChainId = exactSymOpt.chainId;
      }

      const { instruments, complete: instrumentsComplete } = await getCachedInstruments(
        upper,
        chosenChainId,
        chosenExp,
        lane,
        myAbort.signal,
        {
          underlyingPriceSubCents,
          strikeRadius: clampedRadius,
        },
      );
      if (myAbort.signal.aborted) {
        throw new AbortError('Chain load aborted');
      }

      // Group by strike and pick strikes centered around ATM within radius
      const byStrike = new Map<number, { call: OptionInstrumentInfo | null; put: OptionInstrumentInfo | null }>();
      for (const inst of instruments) {
        const pair = byStrike.get(inst.strikeSubCents) ?? { call: null, put: null };
        if (inst.optionType === 'call') pair.call = inst;
        else pair.put = inst;
        byStrike.set(inst.strikeSubCents, pair);
      }

      const sortedStrikes = [...byStrike.keys()].sort((a, b) => a - b);
      let selectedStrikes = sortedStrikes;
      if (sortedStrikes.length > clampedRadius * 2 + 1) {
        let atmIdx = Math.floor(sortedStrikes.length / 2);
        if (underlyingPriceSubCents > 0) {
          let bestDiff = Number.MAX_SAFE_INTEGER;
          for (let i = 0; i < sortedStrikes.length; i++) {
            const diff = Math.abs(sortedStrikes[i]! - underlyingPriceSubCents);
            if (diff < bestDiff) {
              bestDiff = diff;
              atmIdx = i;
            }
          }
        }
        const start = Math.max(0, atmIdx - clampedRadius);
        const end = Math.min(sortedStrikes.length, start + clampedRadius * 2 + 1);
        selectedStrikes = sortedStrikes.slice(start, end);
      }

      // Order quoteIds outward from ATM so ATM contracts load in chunk 1
      const strikesOutward = [...selectedStrikes].sort((a, b) => {
        if (underlyingPriceSubCents > 0) {
          return Math.abs(a - underlyingPriceSubCents) - Math.abs(b - underlyingPriceSubCents);
        }
        const mid = selectedStrikes[Math.floor(selectedStrikes.length / 2)] ?? 0;
        return Math.abs(a - mid) - Math.abs(b - mid);
      });
      const quoteIds: string[] = [];
      for (const strike of strikesOutward) {
        const pair = byStrike.get(strike)!;
        if (pair.call) quoteIds.push(pair.call.optionId);
        if (pair.put) quoteIds.push(pair.put.optionId);
      }

      // Fetch up to 50 chain contract quotes in ONE MCP call (~60ms vs 3 sequential calls)
      const quotes = await mcpClient.getOptionQuotes(quoteIds, lane, instrumentCache, myAbort.signal, 50);
      if (myAbort.signal.aborted || startEpoch !== authSessionEpoch || isClosing) {
        throw new AbortError('Chain load aborted');
      }
      const mergedQuotes = new Map<string, OptionContractQuote>();
      for (const q of quotes.values()) {
        const mergedQuote = upsertQuoteRaceSafe(q);
        mergedQuotes.set(mergedQuote.optionId, mergedQuote);
      }
      if (quotes.size > 0) {
        lastQuotePollSuccessMs = clock.now();
      }

      // Build held quantities lookup from active positions
      const heldByOptionId = new Map<string, number>();
      for (const pos of optionPositions) {
        if (activeAccountNumber && pos.accountNumber !== activeAccountNumber) continue;
        const signed = pos.positionType === 'long' ? pos.quantity : -pos.quantity;
        heldByOptionId.set(pos.optionId, (heldByOptionId.get(pos.optionId) ?? 0) + signed);
      }

      const strikes: StrikeRow[] = selectedStrikes.map((strikeSubCents) => {
        const pair = byStrike.get(strikeSubCents)!;
        const callQuote = pair.call ? (mergedQuotes.get(pair.call.optionId) ?? quoteCache.get(pair.call.optionId) ?? null) : null;
        const putQuote = pair.put ? (mergedQuotes.get(pair.put.optionId) ?? quoteCache.get(pair.put.optionId) ?? null) : null;
        return {
          strikeSubCents,
          call: callQuote,
          put: putQuote,
          heldCallQty: pair.call ? (heldByOptionId.get(pair.call.optionId) ?? 0) : 0,
          heldPutQty: pair.put ? (heldByOptionId.get(pair.put.optionId) ?? 0) : 0,
        };
      });

      const built: ChainSnapshot = {
        symbol: chainMeta.symbol,
        chainId: chosenChainId,
        underlyingPriceSubCents,
        underlyingChangePct: eq?.changePct ?? 0,
        underlyingSparkline: eq?.sparkline ?? [],
        expirations: chainMeta.expirations,
        selectedExpiration: chosenExp,
        strikes,
        strikeRadius: clampedRadius,
        truncated: !instrumentsComplete,
        asOfMs: clock.now(),
      };
      if (!previewOnly && reqSeq === chainRequestSeq && startEpoch === authSessionEpoch && !isClosing) {
        if (
          selectedChainSymbol !== upper ||
          selectedChainExpiration !== chosenExp ||
          selectedChainSettlement !== (settlement ?? null) ||
          activeChain?.chainId !== chosenChainId
        ) {
          chainQuoteCursor = 0;
        }
        selectedChainSymbol = upper;
        selectedStrikeRadius = clampedRadius;
        selectedChainExpiration = chosenExp;
        selectedChainSettlement = settlement ?? null;
        activeChain = built;
        scheduleChainFollowUps(chainMeta, chosenExp, underlyingPriceSubCents, quoteIds);
        scheduleBackgroundEnrichment();
      }
      return built;
    } finally {
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
      if (activeChainLoadAbort === myAbort) {
        activeChainLoadAbort = null;
      }
    }
  }

  /**
   * Ultra-fast post-trade sync: fetches ONLY orders, option positions, and portfolio in parallel
   * on Lane 1 so UI reflects fills/cancels/BP in ~150-250ms without redundant chain/equity calls.
   * Single-flight with 1 trailing re-run coalesce if another mutation arrives while in flight.
   */
  type RefreshAfterTradeScope = 'option' | 'equity' | 'both';
  let refreshAfterTradeInFlight: Promise<CockpitSnapshot | null> | null = null;
  const refreshAfterTradeTrailingByAcct = new Map<string, RefreshAfterTradeScope>();

  function mergeRefreshScopes(
    a: RefreshAfterTradeScope | null,
    b: RefreshAfterTradeScope,
  ): RefreshAfterTradeScope {
    if (!a || a === b) return b;
    return 'both';
  }

  function mergeBrokerOrdersById<
    T extends { brokerOrderId: string; state: string; updatedAtMs: number },
  >(recentOrders: T[], openOrders: T[]): T[] {
    if (openOrders.length === 0) return recentOrders;
    const indexById = new Map<string, number>();
    const out: T[] = [];
    for (const ord of recentOrders) {
      indexById.set(ord.brokerOrderId, out.length);
      out.push(ord);
    }
    for (const ord of openOrders) {
      const idx = indexById.get(ord.brokerOrderId);
      if (idx === undefined) {
        indexById.set(ord.brokerOrderId, out.length);
        out.push(ord);
      } else {
        const existing = out[idx]!;
        const existingOpen = WORKING_ORDER_STATE_SET.has(existing.state.toLowerCase());
        const incomingOpen = WORKING_ORDER_STATE_SET.has(ord.state.toLowerCase());
        // Never regress a terminal order back to working; otherwise keep newer working snapshot
        if (existingOpen && (!incomingOpen || ord.updatedAtMs > existing.updatedAtMs)) {
          out[idx] = ord;
        }
      }
    }
    return out;
  }

  function supportsOpenOptionOrderFilter(): boolean {
    if (typeof mcpClient.supportsToolProperty === 'function') {
      return mcpClient.supportsToolProperty('get_option_orders', 'state_group');
    }
    return true;
  }

  function supportsOpenEquityOrderFilter(): boolean {
    const eqTool = mcpClient.getCapabilities?.()?.getEquityOrdersToolName;
    if (!eqTool) return false;
    if (typeof mcpClient.supportsToolProperty === 'function') {
      return mcpClient.supportsToolProperty(eqTool, 'status');
    }
    return true;
  }

  async function fetchOptionOrdersWithOpen(
    acct: string,
    lane: RequestLane,
    recentMaxPages?: number,
    signal?: AbortSignal,
  ): Promise<{ orders: BrokerOrder[]; openFetchAuthoritative: boolean }> {
    let recentMeta: { hasMore: boolean } | null = null;
    const recentOpts = {
      ...(recentMaxPages !== undefined ? { maxPages: recentMaxPages } : {}),
      ...(signal ? { signal } : {}),
      onMeta: (m: { hasMore: boolean }) => {
        recentMeta = m;
      },
    };
    const recentOrders = await mcpClient.getOptionOrders(acct, lane, recentOpts);
    // Skip redundant open-orders call only when this exact mixed-state fetch proved no further pages exist
    if (recentMeta !== null && !(recentMeta as { hasMore: boolean }).hasMore) {
      return { orders: recentOrders, openFetchAuthoritative: true };
    }
    if (!supportsOpenOptionOrderFilter()) {
      return { orders: recentOrders, openFetchAuthoritative: false };
    }
    let openMeta: { hasMore: boolean } | null = null;
    const openOrders = await mcpClient
      .getOptionOrders(acct, lane, {
        stateGroup: 'open',
        maxPages: 3,
        ...(signal ? { signal } : {}),
        onMeta: (m: { hasMore: boolean }) => {
          openMeta = m;
        },
      })
      .catch((err) => {
        if (err instanceof AuthRequiredError || err instanceof AbortError) throw err;
        return null;
      });
    return {
      orders: openOrders ? mergeBrokerOrdersById(recentOrders, openOrders) : recentOrders,
      openFetchAuthoritative: openMeta !== null && !(openMeta as { hasMore: boolean }).hasMore,
    };
  }

  async function fetchEquityOrdersWithOpen(
    acct: string,
    lane: RequestLane,
    recentMaxPages?: number,
    signal?: AbortSignal,
  ): Promise<{ orders: EquityBrokerOrder[]; openFetchAuthoritative: boolean } | null> {
    let recentMeta: { hasMore: boolean } | null = null;
    const recentOpts = {
      ...(recentMaxPages !== undefined ? { maxPages: recentMaxPages } : {}),
      ...(signal ? { signal } : {}),
      onMeta: (m: { hasMore: boolean }) => {
        recentMeta = m;
      },
    };
    const recentOrders = await mcpClient.getEquityOrders(acct, lane, recentOpts).catch((err) => {
      if (err instanceof AuthRequiredError || err instanceof AbortError) throw err;
      return null;
    });
    if (recentOrders !== null && recentMeta !== null && !(recentMeta as { hasMore: boolean }).hasMore) {
      return { orders: recentOrders, openFetchAuthoritative: true };
    }
    if (!supportsOpenEquityOrderFilter()) {
      return recentOrders !== null ? { orders: recentOrders, openFetchAuthoritative: false } : null;
    }
    let openMeta: { hasMore: boolean } | null = null;
    const openOrders = await mcpClient
      .getEquityOrders(acct, lane, {
        status: 'open',
        maxPages: 3,
        ...(signal ? { signal } : {}),
        onMeta: (m: { hasMore: boolean }) => {
          openMeta = m;
        },
      })
      .catch((err) => {
        if (err instanceof AuthRequiredError || err instanceof AbortError) throw err;
        return null;
      });
    if (recentOrders === null && openOrders === null) return null;
    return {
      orders: mergeBrokerOrdersById(recentOrders ?? [], openOrders ?? []),
      openFetchAuthoritative: openMeta !== null && !(openMeta as { hasMore: boolean }).hasMore,
    };
  }

  function preserveOpenBrokerOrders(
    fetched: BrokerOrder[],
    prior: BrokerOrder[],
    acct: string,
  ): BrokerOrder[] {
    const fetchedIds = new Set(fetched.map((o) => o.brokerOrderId));
    const terminalLocalBrokerIds = new Set<string>();
    for (const lo of ledger.listRecentOrders(100, acct)) {
      if (
        lo.brokerOrderId &&
        TERMINAL_ORDER_STATES.has(lo.state) &&
        lo.state !== 'NOT_FOUND_EXPIRED'
      ) {
        terminalLocalBrokerIds.add(lo.brokerOrderId);
      }
    }
    const preserved = prior.filter(
      (o) =>
        !fetchedIds.has(o.brokerOrderId) &&
        WORKING_ORDER_STATE_SET.has(o.state.toLowerCase()) &&
        o.remainingQuantity > 0 &&
        !terminalLocalBrokerIds.has(o.brokerOrderId),
    );
    return preserved.length > 0 ? [...fetched, ...preserved] : fetched;
  }

  function preserveOpenEquityOrders(
    fetched: EquityBrokerOrder[],
    prior: EquityBrokerOrder[],
    acct: string,
  ): EquityBrokerOrder[] {
    const fetchedIds = new Set(fetched.map((o) => o.brokerOrderId));
    const terminalLocalBrokerIds = new Set<string>();
    for (const lo of ledger.listRecentOrders(100, acct)) {
      if (
        lo.brokerOrderId &&
        TERMINAL_ORDER_STATES.has(lo.state) &&
        lo.state !== 'NOT_FOUND_EXPIRED'
      ) {
        terminalLocalBrokerIds.add(lo.brokerOrderId);
      }
    }
    const preserved = prior.filter(
      (o) =>
        !fetchedIds.has(o.brokerOrderId) &&
        WORKING_ORDER_STATE_SET.has(o.state.toLowerCase()) &&
        (o.remainingQuantity > 0 || ((o.notionalCents ?? 0) > 0 && o.processedQuantity === 0)) &&
        !terminalLocalBrokerIds.has(o.brokerOrderId),
    );
    return preserved.length > 0 ? [...fetched, ...preserved] : fetched;
  }

  async function executeRefreshAfterTradeOnce(
    targetAcct?: string,
    scope: RefreshAfterTradeScope = 'both',
  ): Promise<CockpitSnapshot | null> {
    if (isClosing) {
      return null;
    }
    const acct = targetAcct ?? activeAccountNumber;
    if (!acct || mcpClient.getTransportState() !== 'READY') {
      return isClosing ? null : buildSnapshot();
    }
    const startEpoch = authSessionEpoch;
    const includeOptions = scope === 'option' || scope === 'both';
    const includeEquities = scope === 'equity' || scope === 'both';
    try {
      const [portRes, rawOptPos, optOrdersRes, fetchedEqPos, eqOrdersRes] = await Promise.all([
        mcpClient.getPortfolioWithSparkline(acct, RequestLane.INTERACTIVE),
        includeOptions
          ? mcpClient.getOptionPositions(
              acct,
              RequestLane.INTERACTIVE,
              quoteCache,
              undefined,
              shutdownAbortController.signal,
            )
          : Promise.resolve(null),
        includeOptions
          ? fetchOptionOrdersWithOpen(
              acct,
              RequestLane.INTERACTIVE,
              1,
              shutdownAbortController.signal,
            )
          : Promise.resolve(null),
        includeEquities
          ? mcpClient
              .getEquityPositions(acct, RequestLane.INTERACTIVE, shutdownAbortController.signal)
              .catch(() => null)
          : Promise.resolve(null),
        includeEquities
          ? fetchEquityOrdersWithOpen(
              acct,
              RequestLane.INTERACTIVE,
              1,
              shutdownAbortController.signal,
            )
          : Promise.resolve(null),
      ]);
      const page1Orders = optOrdersRes?.orders ?? null;
      const fetchedEqOrdersRaw = eqOrdersRes?.orders ?? null;
      if (isClosing) {
        return null;
      }
      if (startEpoch !== authSessionEpoch) {
        return buildSnapshot();
      }
      if (rawOptPos) {
        const uncachedPositions = rawOptPos.filter(
          (p) => Boolean(p.optionId) && !instrumentCache.has(p.optionId),
        );
        if (uncachedPositions.length > 0) {
          await ensurePositionInstruments(uncachedPositions, RequestLane.INTERACTIVE);
          if (isClosing) {
            return null;
          }
          if (startEpoch !== authSessionEpoch) {
            return buildSnapshot();
          }
        }
      }
      if (page1Orders) {
        executionEngine.syncBrokerOrdersToLedger(page1Orders);
      }
      if (fetchedEqOrdersRaw) {
        equityExecutionEngine.syncBrokerOrdersToLedger(fetchedEqOrdersRaw);
      }
      const priorOrdersForAcct =
        acct === activeAccountNumber
          ? brokerOrders
          : (accountDataCache.get(acct)?.brokerOrders ?? []);
      const orders = page1Orders
        ? optOrdersRes?.openFetchAuthoritative
          ? page1Orders
          : preserveOpenBrokerOrders(page1Orders, priorOrdersForAcct, acct)
        : priorOrdersForAcct;
      const priorEqOrdersForAcct =
        acct === activeAccountNumber
          ? equityOrders
          : (accountDataCache.get(acct)?.equityOrders ?? []);
      const fetchedEqOrders = fetchedEqOrdersRaw
        ? eqOrdersRes?.openFetchAuthoritative
          ? fetchedEqOrdersRaw
          : preserveOpenEquityOrders(fetchedEqOrdersRaw, priorEqOrdersForAcct, acct)
        : null;
      const effectiveEqOrders = fetchedEqOrders ?? priorEqOrdersForAcct;
      const mergedPositions = rawOptPos
        ? reconcileOptionPositionsWorkingClose(mergeQuotesIntoOptionPositions(rawOptPos), orders)
        : null;
      const mergedEqPositions = fetchedEqPos
        ? reconcileEquityPositionsWorkingClose(
            mergeQuotesIntoEquityPositions(fetchedEqPos),
            effectiveEqOrders,
          )
        : null;
      // Guard: if the user switched accounts mid-flight, update ONLY that account's cache
      if (acct !== activeAccountNumber) {
        const existing = accountDataCache.get(acct);
        lruSet(
          accountDataCache,
          acct,
          {
            portfolio: portRes.portfolio,
            portfolioSparkline:
              portRes.sparkline.length > 0 ? portRes.sparkline : (existing?.portfolioSparkline ?? []),
            optionPositions: mergedPositions ?? (existing?.optionPositions ?? []),
            equityPositions: mergedEqPositions ?? (existing?.equityPositions ?? []),
            brokerOrders: orders,
            equityOrders: fetchedEqOrders ?? (existing?.equityOrders ?? []),
            optionPositionsLoaded: mergedPositions
              ? true
              : (existing?.optionPositionsLoaded ?? false),
            equityPositionsLoaded: mergedEqPositions
              ? true
              : (existing?.equityPositionsLoaded ?? false),
          },
          MAX_ACCOUNT_DATA_CACHE,
        );
        if (mergedPositions) {
          triggerEngine.reconcileOptionExitTriggers(acct, mergedPositions, { notify: false });
        }
        if (mergedEqPositions) {
          triggerEngine.reconcileEquityExitTriggers(acct, mergedEqPositions, { notify: false });
        }
        return isClosing ? null : buildSnapshot();
      }
      portfolio = portRes.portfolio;
      if (portRes.sparkline.length > 0) {
        portfolioSparkline = portRes.sparkline;
      }
      if (page1Orders) {
        brokerOrders = orders;
      }
      if (mergedEqPositions) {
        equityPositionMutationSeq += 1;
        equityPositions = mergedEqPositions;
        loadedEquityPositionsAccountNumber = acct;
        triggerEngine.reconcileEquityExitTriggers(acct, equityPositions, { notify: false });
      }
      if (fetchedEqOrders) {
        equityOrders = fetchedEqOrders;
      }
      if (mergedPositions) {
        optionPositionMutationSeq += 1;
        optionPositions = mergedPositions;
        loadedPositionsAccountNumber = acct;
        syncHeldQtyOntoActiveChain();
        triggerEngine.reconcileOptionExitTriggers(acct, optionPositions, { notify: false });
      }
      if (page1Orders || mergedPositions) {
        lastOrdersPositionsPollMs = clock.now();
      }
      if (fetchedEqPos || fetchedEqOrders) {
        lastEquityPositionsPollMs = clock.now();
      }
      lastPollSuccessMs = clock.now();
      saveActiveAccountCache();
    } catch {
      // Keep last known good state
    }
    if (isClosing) {
      return null;
    }
    const snap = buildSnapshot();
    broadcastWs({ type: 'SNAPSHOT', data: snap });
    return snap;
  }

  function refreshAfterTrade(
    targetAcct?: string,
    scope: RefreshAfterTradeScope = 'both',
  ): Promise<CockpitSnapshot | null> {
    if (isClosing) {
      return Promise.resolve(null);
    }
    if (refreshAfterTradeInFlight) {
      const queuedAcct = targetAcct ?? activeAccountNumber;
      if (queuedAcct) {
        refreshAfterTradeTrailingByAcct.set(
          queuedAcct,
          mergeRefreshScopes(refreshAfterTradeTrailingByAcct.get(queuedAcct) ?? null, scope),
        );
      }
      return refreshAfterTradeInFlight;
    }

    const runner = (async (): Promise<CockpitSnapshot | null> => {
      let nextAcct = targetAcct;
      let nextScope: RefreshAfterTradeScope = scope;
      let lastSnap: CockpitSnapshot | null;
      try {
        while (true) {
          lastSnap = await executeRefreshAfterTradeOnce(nextAcct, nextScope);
          if (refreshAfterTradeTrailingByAcct.size === 0 || isClosing) {
            return lastSnap;
          }
          const nextEntry = refreshAfterTradeTrailingByAcct.entries().next().value;
          if (!nextEntry) {
            return lastSnap;
          }
          refreshAfterTradeTrailingByAcct.delete(nextEntry[0]);
          nextAcct = nextEntry[0];
          nextScope = nextEntry[1];
        }
      } finally {
        refreshAfterTradeInFlight = null;
        refreshAfterTradeTrailingByAcct.clear();
      }
    })();

    refreshAfterTradeInFlight = runner;
    return runner;
  }

  /**
   * Lightweight fast background tick (runs every 1.5s):
   * - Single merged quote batch for held options + ATM chain window + round-robin outer strikes (<=20 IDs = 1 call!)
   * - Equity underlying + equity position + watchlist quotes every 2nd tick (3s) or every tick when triggers armed
   * - Orders + Option positions + Portfolio every 2.5s (working) or 4.5s (idle)
   * - Equity positions every 15s
   */
  let fastTickInFlight = false;
  let accountOrdersPollInFlight = false;
  let equityPollInFlight = false;
  let lastArmedAccountRotationMs = 0;
  let armedRotationInFlight = false;
  let armedAccountEvaluatedSinceRotate = true;
  /**
   * Headless (no browser tab) multi-account safety: when armed triggers exist on accounts other than the
   * active one, rotate the active account through every account with ARMED triggers so their positions are
   * loaded and evaluateTick() runs for each (a VPS restart never strands armed stops/OCO on a non-default account).
   */
  function maybeRotateToArmedAccount(): void {
    if (
      armedRotationInFlight ||
      wsClients.size > 0 ||
      isClosing ||
      reconnectInFlight ||
      pollInFlight ||
      fastTickInFlight ||
      triggerTickInFlight ||
      accounts.length === 0 ||
      mcpClient.getTransportState() !== 'READY' ||
      rateGovernor.isUrgentSagaActive()
    ) {
      return;
    }
    const armedAccts = [...new Set(ledger.findArmedPriceTriggers().map((t) => t.accountNumber))].filter(
      (a) => accounts.some((x) => x.accountNumber === a),
    );
    if (armedAccts.length === 0) return;
    const nowMs = clock.now();
    if (armedAccts.length === 1 && armedAccts[0] === activeAccountNumber) {
      if (
        loadedPositionsAccountNumber !== activeAccountNumber &&
        loadedEquityPositionsAccountNumber !== activeAccountNumber &&
        nowMs - lastArmedAccountRotationMs >= 4_000
      ) {
        const targetAcct = activeAccountNumber;
        lastArmedAccountRotationMs = nowMs;
        armedRotationInFlight = true;
        armedAccountEvaluatedSinceRotate = false;
        const switchSeq = ++accountSwitchSeq;
        void refreshAccountOnly(targetAcct, switchSeq, RequestLane.BACKGROUND)
          .catch(() => null)
          .finally(() => {
            lastArmedAccountRotationMs = clock.now();
            armedRotationInFlight = false;
          });
      }
      return;
    }
    const activeIsArmed = activeAccountNumber !== null && armedAccts.includes(activeAccountNumber);
    // Guarantee every rotated armed account gets at least one full dwell (4s AFTER refresh finishes)
    // AND at least one evaluateTick() pass (with a 15s safety valve so an un-evaluable account cannot stall rotation).
    if (
      activeIsArmed &&
      (nowMs - lastArmedAccountRotationMs < 4_000 ||
        (!armedAccountEvaluatedSinceRotate && nowMs - lastArmedAccountRotationMs < 15_000))
    ) {
      return;
    }
    const idx = activeAccountNumber ? armedAccts.indexOf(activeAccountNumber) : -1;
    const next = armedAccts[(idx + 1) % armedAccts.length]!;
    if (next === activeAccountNumber) return;
    lastArmedAccountRotationMs = nowMs;
    armedRotationInFlight = true;
    armedAccountEvaluatedSinceRotate = false;
    saveActiveAccountCache();
    activeAccountNumber = next;
    switchActiveAccountInMemory(next);
    const switchSeq = ++accountSwitchSeq;
    void refreshAccountOnly(next, switchSeq, RequestLane.BACKGROUND)
      .catch(() => null)
      .finally(() => {
        lastArmedAccountRotationMs = clock.now();
        armedRotationInFlight = false;
      });
  }

  async function runFastBackgroundTick(): Promise<void> {
    if (armedRotationInFlight) return;
    maybeRotateToArmedAccount();
    if (
      armedRotationInFlight ||
      fastTickInFlight ||
      pollInFlight ||
      mcpClient.getTransportState() !== 'READY'
    ) {
      return;
    }
    fastTickInFlight = true;
    const startEpoch = authSessionEpoch;
    try {
      const now = clock.now();
      const polledAcct = activeAccountNumber;
      const armedSymbols = triggerEngine.getArmedUnderlyingSymbols(polledAcct);
      const armedOptionIds = triggerEngine.getArmedOptionIdsForWarmth(polledAcct);

      // Gate idle zero-tab & off-hours backoff BEFORE advancing fastQuoteTickCount or rotation cursors
      // so off-hours cadence never causes fastQuoteTickCount % 3 watchlist starvation or cursor skips.
      const hasArmedTriggers = armedSymbols.length > 0 || armedOptionIds.length > 0;
      const hasWorkingPre =
        brokerOrders.some((o) => WORKING_ORDER_STATE_SET.has(o.state.toLowerCase())) ||
        equityOrders.some((o) => WORKING_ORDER_STATE_SET.has(o.state.toLowerCase()));
      if (
        hasEverHadWsClient &&
        wsClients.size === 0 &&
        !hasWorkingPre &&
        !hasArmedTriggers &&
        now - lastIdleBackgroundTickMs < 15_000
      ) {
        return;
      }
      if (hasEverHadWsClient && wsClients.size === 0 && !hasWorkingPre && !hasArmedTriggers) {
        lastIdleBackgroundTickMs = now;
      }

      // Off-hours conservation: when options markets for both activeChain and held positions are CLOSED
      // (and no working orders, armed triggers, or active equity extended-hours session exist), slow
      // background polling while keeping safe headroom below policy.frozenQuoteBlockMs when a tab is open.
      const ignoreClosed = opts.ignoreMarketClosed ?? isSimServer;
      const activeSession = getMarketSessionStatus(
        now,
        activeChain?.symbol ?? selectedChainSymbol,
        activeChain?.selectedExpiration,
      );
      const etNow = getEasternParts(now);
      const isUsEquityExtended =
        activeSession.label !== 'Market Holiday' &&
        etNow.dayOfWeek >= 1 &&
        etNow.dayOfWeek <= 5 &&
        etNow.minutesFromMidnight >= 4 * 60 &&
        etNow.minutesFromMidnight < 20 * 60;
      const isAllClosed =
        !ignoreClosed &&
        activeSession.state === 'CLOSED' &&
        !(isUsEquityExtended && (wsClients.size > 0 || equityPositions.length > 0)) &&
        !optionPositions.some(
          (p) =>
            getMarketSessionStatus(now, p.symbol, p.expirationDate, p.settleOnOpen).state !==
            'CLOSED',
        );
      if (isAllClosed && !hasWorkingPre && !hasArmedTriggers) {
        const closedIntervalMs =
          wsClients.size > 0
            ? Math.min(12_000, Math.max(2_000, ledger.getRiskPolicy().frozenQuoteBlockMs - 4_000))
            : 15_000;
        if (now - lastClosedBackgroundTickMs < closedIntervalMs) {
          return;
        }
        lastClosedBackgroundTickMs = now;
      }

      fastQuoteTickCount += 1;

      // 1. Collect held option IDs + active chain option IDs ordered outward from ATM
      const heldIds = [...new Set(optionPositions.map((p) => p.optionId).filter(Boolean))];
      const orderedChainIds: string[] = [];
      if (activeChain && activeChain.strikes.length > 0) {
        const spot = activeChain.underlyingPriceSubCents;
        const midStrike = activeChain.strikes[Math.floor(activeChain.strikes.length / 2)]?.strikeSubCents ?? 0;
        const strikesOutward = [...activeChain.strikes].sort((a, b) => {
          const ref = spot > 0 ? spot : midStrike;
          return Math.abs(a.strikeSubCents - ref) - Math.abs(b.strikeSubCents - ref);
        });
        for (const s of strikesOutward) {
          if (s.call) {
            orderedChainIds.push(s.call.optionId);
          }
          if (s.put) {
            orderedChainIds.push(s.put.optionId);
          }
        }
      }

      // Pin focused option contract as slot #1, then armed OPTION_MARK trigger contracts,
      // then held positions (rotating if >25),
      // then ALL visible activeChain contracts up to MAX_BATCH=50 in ONE single MCP call
      // (so a full ±12 chain of 50 contracts refreshes 100% live every tick, and ±20 rotates in 2 ticks).
      const MAX_BATCH = 50;
      const batchSet = new Set<string>();
      for (const fId of focusedOptionIds) {
        if (batchSet.size >= MAX_BATCH) break;
        batchSet.add(fId);
      }
      for (const optId of armedOptionIds) {
        if (batchSet.size >= MAX_BATCH) break;
        batchSet.add(optId);
      }
      const heldExcludingFocused = heldIds.filter((id) => !batchSet.has(id));
      const slotsLeftForHeld = Math.max(0, MAX_BATCH - batchSet.size);
      const maxHeldPerTick =
        orderedChainIds.length > 0
          ? Math.min(heldExcludingFocused.length, Math.min(25, slotsLeftForHeld))
          : Math.min(heldExcludingFocused.length, slotsLeftForHeld);
      if (heldExcludingFocused.length > 0 && maxHeldPerTick > 0) {
        if (heldQuoteCursor >= heldExcludingFocused.length) {
          heldQuoteCursor = 0;
        }
        for (let i = 0; i < maxHeldPerTick; i++) {
          const idx = (heldQuoteCursor + i) % heldExcludingFocused.length;
          batchSet.add(heldExcludingFocused[idx]!);
        }
        heldQuoteCursor = (heldQuoteCursor + maxHeldPerTick) % heldExcludingFocused.length;
      }
      const nonHeldOrderedChain = orderedChainIds.filter((id) => !batchSet.has(id));
      const slotsLeftAfterHeld = Math.max(0, MAX_BATCH - batchSet.size);
      if (nonHeldOrderedChain.length <= slotsLeftAfterHeld) {
        // Entire visible chain fits in ONE single tick!
        for (const id of nonHeldOrderedChain) {
          batchSet.add(id);
        }
      } else {
        const atmWindowSize = Math.min(nonHeldOrderedChain.length, Math.min(20, slotsLeftAfterHeld));
        for (let i = 0; i < atmWindowSize; i++) {
          batchSet.add(nonHeldOrderedChain[i]!);
        }
        const outerChainIds = nonHeldOrderedChain.slice(atmWindowSize);
        const outerSlots = Math.max(0, MAX_BATCH - batchSet.size);
        if (outerChainIds.length > 0 && outerSlots > 0) {
          if (chainQuoteCursor >= outerChainIds.length) {
            chainQuoteCursor = 0;
          }
          const takeCount = Math.min(outerSlots, outerChainIds.length);
          for (let i = 0; i < takeCount; i++) {
            const idx = (chainQuoteCursor + i) % outerChainIds.length;
            batchSet.add(outerChainIds[idx]!);
          }
          chainQuoteCursor = (chainQuoteCursor + takeCount) % outerChainIds.length;
        }
      }
      const batchIds = [...batchSet];

      // 1 & 2. Run 50-contract option quotes AND underlying equity/index quotes IN PARALLEL:
      //        poll priority symbols (armed + activeChain + held option/equity positions) every tick,
      //        and include off-screen watchlist symbols every 3rd tick so Lane 2 stays inside 2.0 req/s bgBucket.
      const includeWatchlistThisTick = fastQuoteTickCount % 3 === 1;
      const eqSymbolsToFetch = [
        ...new Set([
          ...armedSymbols,
          ...(activeChain ? [activeChain.symbol] : []),
          ...optionPositions.map((p) => p.symbol),
          ...equityPositions.map((p) => p.symbol),
          ...(includeWatchlistThisTick ? getMergedWatchlistSymbols() : []),
        ]),
      ].slice(0, 48);

      const [optQuotesRes, eqQuotesRes] = await Promise.allSettled([
        batchIds.length > 0
          ? mcpClient.getOptionQuotes(
              batchIds,
              RequestLane.BACKGROUND,
              instrumentCache,
              shutdownAbortController.signal,
              MAX_BATCH,
            )
          : Promise.resolve(null),
        eqSymbolsToFetch.length > 0
          ? mcpClient.getEquityQuotes(
              eqSymbolsToFetch,
              RequestLane.BACKGROUND,
              shutdownAbortController.signal,
            )
          : Promise.resolve(null),
      ]);
      if (startEpoch !== authSessionEpoch || isClosing) return;

      let quotesUpdatedForBroadcast = false;
      const deltaOptionIds: string[] = [];
      const deltaUnderlyingSymbols: string[] = [];
      let deltaTouchedChain = false;
      let deltaTouchedOptionPositions = false;
      let deltaTouchedEquityPositions = false;

      if (optQuotesRes.status === 'fulfilled' && optQuotesRes.value && optQuotesRes.value.size > 0) {
        const freshQuotes = optQuotesRes.value;
        const changedFreshQuotes = new Map<string, OptionContractQuote>();
        for (const q of freshQuotes.values()) {
          const mergedQuote = upsertQuoteRaceSafe(q);
          const prevPublished = lastPublishedOptionQuotes.get(mergedQuote.optionId);
          if (!isOptionQuoteDataEqual(prevPublished, mergedQuote)) {
            changedFreshQuotes.set(mergedQuote.optionId, mergedQuote);
            deltaOptionIds.push(mergedQuote.optionId);
            lruSet(lastPublishedOptionQuotes, mergedQuote.optionId, mergedQuote, MAX_QUOTE_CACHE);
          }
        }
        const pollNowMs = clock.now();
        if (changedFreshQuotes.size > 0) {
          const prevOptPos = optionPositions;
          optionPositions = mergeQuotesIntoOptionPositions(optionPositions);
          deltaTouchedOptionPositions = optionPositions !== prevOptPos;
          if (applyActiveChainOptionQuotes(changedFreshQuotes, true)) {
            deltaTouchedChain = true;
          }
        } else if (
          activeChain &&
          pollNowMs - activeChain.asOfMs >= 15_000 &&
          activeChain.strikes.some(
            (r) =>
              (r.call && freshQuotes.has(r.call.optionId)) ||
              (r.put && freshQuotes.has(r.put.optionId)),
          )
        ) {
          // Keep activeChain.asOfMs fresh every 15s during flat live polling so frontend chain cache TTL & tooltip stay live
          activeChain = { ...activeChain, asOfMs: pollNowMs };
          deltaTouchedChain = true;
        }
        lastPollSuccessMs = pollNowMs;
        lastQuotePollSuccessMs = pollNowMs;
        quotesUpdatedForBroadcast = true;
      }

      if (eqQuotesRes.status === 'fulfilled' && eqQuotesRes.value && eqQuotesRes.value.size > 0) {
        const eqResult = applyEquityQuotesUpdate(eqQuotesRes.value, deltaUnderlyingSymbols);
        deltaTouchedEquityPositions = eqResult.touchedEquityPositions;
        if (eqResult.touchedChain) deltaTouchedChain = true;
        lastQuotePollSuccessMs = clock.now();
        quotesUpdatedForBroadcast = true;
      }

      // Evaluate armed UNDERLYING and OPTION_MARK triggers whenever option OR equity quotes updated,
      // provided activeAccountNumber did not switch mid-await AND positions are freshly loaded for it.
      let evaluatedTriggers = false;
      if (
        quotesUpdatedForBroadcast &&
        polledAcct &&
        polledAcct === activeAccountNumber &&
        (loadedPositionsAccountNumber === polledAcct ||
          loadedEquityPositionsAccountNumber === polledAcct)
      ) {
        await triggerEngine.evaluateTick(
          underlyingQuotesCache,
          optionPositions,
          ledger.getRiskPolicy(),
          polledAcct,
          underlyingQuoteAsOfCache,
          underlyingQuoteAsOfCache,
        );
        evaluatedTriggers = true;
        if (startEpoch !== authSessionEpoch || isClosing) return;
      }

      // Push lightweight QUOTE_DELTA frame immediately when data changed, or a freshness-only heartbeat
      // capped by both frozenQuoteBlockMs/3 and staleQuoteWarningMs/2 so UI freshness & guards stay accurate.
      if (quotesUpdatedForBroadcast) {
        const hasRealDelta =
          deltaOptionIds.length > 0 ||
          deltaUnderlyingSymbols.length > 0 ||
          deltaTouchedChain ||
          deltaTouchedOptionPositions ||
          deltaTouchedEquityPositions ||
          (evaluatedTriggers &&
            ledger.getPriceTriggersVersion() !== lastBroadcastPriceTriggersVersion);
        const heartbeatIntervalMs = computeFreshnessHeartbeatIntervalMs();
        const needsFreshnessHeartbeat =
          lastQuoteDeltaBroadcastMs === 0 ||
          clock.now() - lastQuoteDeltaBroadcastMs >= heartbeatIntervalMs;
        if (hasRealDelta || needsFreshnessHeartbeat) {
          broadcastQuoteDelta({
            optionIds: deltaOptionIds,
            underlyingSymbols: deltaUnderlyingSymbols,
            includeOptionPositions: deltaTouchedOptionPositions,
            includeEquityPositions: deltaTouchedEquityPositions,
            includeTriggers: evaluatedTriggers,
            touchedChain: deltaTouchedChain,
          });
        }
      }

      // 3. Schedule non-blocking refresh of orders + option positions + portfolio so 1.5s quote ticks never stall
      const hasWorking = brokerOrders.some((o) =>
        WORKING_ORDER_STATE_SET.has(o.state.toLowerCase()),
      );
      const ordersCadenceMs = hasWorking ? 2_500 : 8_000;
      const acct = activeAccountNumber;
      if (acct && !accountOrdersPollInFlight && now - lastOrdersPositionsPollMs >= ordersCadenceMs) {
        lastOrdersPositionsPollMs = now;
        accountOrdersPollInFlight = true;
        const startOptMutSeq = optionPositionMutationSeq;
        void (async () => {
          try {
            const [portRes, rawOptPos, optOrdersRes] = await Promise.all([
              mcpClient.getPortfolioWithSparkline(acct, RequestLane.BACKGROUND),
              mcpClient.getOptionPositions(
                acct,
                RequestLane.BACKGROUND,
                quoteCache,
                undefined,
                shutdownAbortController.signal,
              ),
              fetchOptionOrdersWithOpen(
                acct,
                RequestLane.BACKGROUND,
                2,
                shutdownAbortController.signal,
              ),
            ]);
            if (isClosing || startEpoch !== authSessionEpoch) return;
            if (acct === activeAccountNumber) {
              await ensurePositionInstruments(rawOptPos, RequestLane.BACKGROUND);
              if (isClosing || startEpoch !== authSessionEpoch) return;
              if (acct === activeAccountNumber && startOptMutSeq === optionPositionMutationSeq) {
                const orders = optOrdersRes.openFetchAuthoritative
                  ? optOrdersRes.orders
                  : preserveOpenBrokerOrders(optOrdersRes.orders, brokerOrders, acct);
                portfolio = portRes.portfolio;
                if (portRes.sparkline.length > 0) portfolioSparkline = portRes.sparkline;
                brokerOrders = orders;
                executionEngine.syncBrokerOrdersToLedger(orders);
                optionPositions = reconcileOptionPositionsWorkingClose(
                  mergeQuotesIntoOptionPositions(rawOptPos),
                  orders,
                );
                loadedPositionsAccountNumber = acct;
                syncHeldQtyOntoActiveChain();
                triggerEngine.reconcileOptionExitTriggers(acct, optionPositions, { notify: false });
                lastPollSuccessMs = clock.now();
                saveActiveAccountCache();
                broadcastSnapshot();
              }
            }
          } catch {
            // RateGovernor / mcpClient already updated transport state
          } finally {
            accountOrdersPollInFlight = false;
          }
        })();
      }

      // 4. Schedule non-blocking refresh of equity positions & equity orders: 5.0s working, 15s idle
      const hasWorkingEquity = equityOrders.some((o) =>
        WORKING_ORDER_STATE_SET.has(o.state.toLowerCase()),
      );
      const equityCadenceMs = hasWorkingEquity ? 5_000 : 15_000;
      if (
        acct &&
        acct === activeAccountNumber &&
        !equityPollInFlight &&
        now - lastEquityPositionsPollMs >= equityCadenceMs
      ) {
        lastEquityPositionsPollMs = now;
        equityPollInFlight = true;
        const startEqMutSeq = equityPositionMutationSeq;
        void (async () => {
          try {
            const [fetchedEqPos, eqOrdersRes] = await Promise.all([
              mcpClient.getEquityPositions(
                acct,
                RequestLane.BACKGROUND,
                shutdownAbortController.signal,
              ),
              fetchEquityOrdersWithOpen(
                acct,
                RequestLane.BACKGROUND,
                2,
                shutdownAbortController.signal,
              ),
            ]);
            if (isClosing || startEpoch !== authSessionEpoch) return;
            if (acct === activeAccountNumber && startEqMutSeq === equityPositionMutationSeq) {
              const fetchedEqOrds = eqOrdersRes
                ? eqOrdersRes.openFetchAuthoritative
                  ? eqOrdersRes.orders
                  : preserveOpenEquityOrders(eqOrdersRes.orders, equityOrders, acct)
                : null;
              const nextEqOrders = fetchedEqOrds ?? equityOrders;
              if (fetchedEqOrds) {
                equityOrders = fetchedEqOrds;
                equityExecutionEngine.syncBrokerOrdersToLedger(fetchedEqOrds);
              }
              equityPositions = reconcileEquityPositionsWorkingClose(
                mergeQuotesIntoEquityPositions(fetchedEqPos),
                nextEqOrders,
              );
              loadedEquityPositionsAccountNumber = acct;
              triggerEngine.reconcileEquityExitTriggers(acct, equityPositions, { notify: false });
              saveActiveAccountCache();
              broadcastSnapshot();
            }
          } catch {
            // RateGovernor / mcpClient already updated transport state
          } finally {
            equityPollInFlight = false;
          }
        })();
      }

      if (startEpoch !== authSessionEpoch) return;
      // 5. Kick off non-blocking TTL-throttled secondary enrichment (index pulse, watchlists, earnings, realized P&L, approvals)
      scheduleBackgroundEnrichment();

      if (!quotesUpdatedForBroadcast) {
        broadcastSnapshot();
      }
    } catch {
      // RateGovernor / mcpClient already updated transport state
    } finally {
      fastTickInFlight = false;
    }
  }

  /**
   * Dedicated 500ms fast trigger & focused-contract quote tick during live sessions:
   * - Polls armed trigger underlying symbols AND armed optionIds (including UNDERLYING exit
   *   contracts for NBBO warmth during RTH, and GTH/Curb-eligible OPTION_MARK contracts during
   *   EXTENDED_CURB) on RequestLane.INTERACTIVE so stop-loss/take-profit/stop-entry triggers react
   *   within <1s without starving behind background polling.
   * - Also piggybacks `focusedOptionId` when a WS client is connected, `getAvailableTotalTokens() >= 3.5`
   *   (protecting Lane 0's 3-token instant submit burst), and its cached quote is missing or >=350ms old
   *   during RTH (eliminating Nyquist aliasing and 0DTE pre-submit quote-miss RTT; throttled to 4.5s during
   *   EXTENDED_CURB / overnightMarkOnly).
   * - In-flight guarded and skipped whenever an urgent trading saga or rate-limit cooldown is active.
   */
  let triggerTickInFlight = false;
  const lastFastUiOptionAttemptMs = new Map<string, number>();
  async function runFastTriggerQuoteTick(): Promise<void> {
    if (
      triggerTickInFlight ||
      isClosing ||
      mcpClient.getTransportState() !== 'READY' ||
      rateGovernor.isUrgentSagaActive() ||
      rateGovernor.getRateLimitedUntilMs() !== null
    ) {
      return;
    }
    let acquiredTick = false;
    try {
      // O(1) memory fast-path when no browser tabs are connected and no triggers are armed
      if (wsClients.size === 0 && ledger.findArmedPriceTriggers().length === 0) {
        return;
      }
      maybeRotateToArmedAccount();
      const polledAcct = activeAccountNumber;
      const accountLoaded = Boolean(
        polledAcct &&
          (loadedPositionsAccountNumber === polledAcct ||
            loadedEquityPositionsAccountNumber === polledAcct),
      );

      const armedOptionUnderlyingSymbols = accountLoaded
        ? triggerEngine.getArmedOptionUnderlyingSymbols(polledAcct)
        : [];
      const armedEquitySymbols = accountLoaded
        ? triggerEngine.getArmedEquitySymbols(polledAcct)
        : [];
      const armedEvalOptionIds = accountLoaded
        ? new Set(triggerEngine.getArmedOptionIds(polledAcct))
        : new Set<string>();
      const armedWarmOptionIds = accountLoaded
        ? triggerEngine.getArmedOptionIdsForWarmth(polledAcct)
        : [];
      const hasArmedTriggers =
        armedOptionUnderlyingSymbols.length > 0 ||
        armedEquitySymbols.length > 0 ||
        armedWarmOptionIds.length > 0;

      const ignoreClosed = opts.ignoreMarketClosed ?? isSimServer;
      const nowMs = clock.now();
      let posById: Map<string, OptionPosition> | null = null;
      let chainQuoteById: Map<string, OptionContractQuote> | null = null;
      const resolveContractMeta = (optId: string) => {
        const q = quoteCache.get(optId);
        const inst = instrumentCache.get(optId);
        let sym = q?.symbol ?? inst?.symbol;
        let exp = q?.expirationDate ?? inst?.expirationDate;
        let settle = q?.settleOnOpen ?? inst?.settleOnOpen;
        if (!sym || !exp || settle === undefined) {
          if (posById === null) {
            posById = new Map();
            for (const x of optionPositions) posById.set(x.optionId, x);
          }
          const p = posById.get(optId);
          sym = sym ?? p?.symbol;
          exp = exp ?? p?.expirationDate;
          settle = settle ?? p?.settleOnOpen;
        }
        if ((!sym || !exp || settle === undefined) && activeChain) {
          if (chainQuoteById === null) {
            chainQuoteById = new Map();
            for (const row of activeChain.strikes) {
              if (row.call) chainQuoteById.set(row.call.optionId, row.call);
              if (row.put) chainQuoteById.set(row.put.optionId, row.put);
            }
          }
          const hitQuote = chainQuoteById.get(optId);
          if (hitQuote) {
            sym = sym ?? hitQuote.symbol ?? activeChain.symbol;
            exp = exp ?? hitQuote.expirationDate ?? activeChain.selectedExpiration;
            settle = settle ?? hitQuote.settleOnOpen;
          }
        }
        return { q, sym, exp, settle };
      };

      const liveSymbolSet = new Set<string>();
      if (ignoreClosed) {
        for (const sym of armedOptionUnderlyingSymbols) liveSymbolSet.add(sym);
        for (const sym of armedEquitySymbols) liveSymbolSet.add(sym);
      } else {
        for (const sym of armedOptionUnderlyingSymbols) {
          const st = getMarketSessionStatus(nowMs, sym).state;
          if (st === 'REGULAR_OPEN' || st === 'EARLY_CLOSE_SOON') {
            liveSymbolSet.add(sym);
          }
        }
        if (armedEquitySymbols.length > 0) {
          const eqSession = getEquityMarketSessionStatus(nowMs);
          const policy = ledger.getRiskPolicy();
          const equitySessionLive =
            eqSession.state === 'REGULAR_OPEN' ||
            eqSession.state === 'EARLY_CLOSE_SOON' ||
            ((eqSession.state === 'PRE_MARKET' || eqSession.state === 'AFTER_HOURS') &&
              policy.allowEquityExtendedHours) ||
            (eqSession.state === 'OVERNIGHT_24H' && policy.allow24HourMarket);
          if (equitySessionLive) {
            for (const sym of armedEquitySymbols) {
              liveSymbolSet.add(sym);
            }
          }
        }
      }
      const rthOptionIdSet = new Set<string>();
      for (const optId of armedWarmOptionIds) {
        if (rthOptionIdSet.size >= 50) break;
        if (ignoreClosed) {
          rthOptionIdSet.add(optId);
          continue;
        }
        const { sym, exp, settle } = resolveContractMeta(optId);
        const st = getMarketSessionStatus(nowMs, sym, exp, settle).state;
        const isRth = st === 'REGULAR_OPEN' || st === 'EARLY_CLOSE_SOON';
        const isLiveGthCurb =
          st === 'EXTENDED_CURB' && isGthCurbEligibleSymbol(sym) && armedEvalOptionIds.has(optId);
        if (isRth || isLiveGthCurb) {
          rthOptionIdSet.add(optId);
        }
      }

      if (
        wsClients.size > 0 &&
        !rateGovernor.isUrgentSagaActive() &&
        rateGovernor.getAvailableTotalTokens() >= 3.5
      ) {
        // Pin focused contracts + ALL live held option positions (up to 25 held) into the 500ms
        // interactive fast tick so Holdings P&L / Market Value & Order Blade update sub-second in RTH
        // (and every ~1.5s in Cboe GTH) without waiting behind the background chain/account lane.
        const uiPriorityOptionIds: string[] = [];
        const seenUiPriority = new Set<string>();
        for (const fId of focusedOptionIds) {
          if (!seenUiPriority.has(fId)) {
            seenUiPriority.add(fId);
            uiPriorityOptionIds.push(fId);
          }
        }
        let addedHeld = 0;
        if (accountLoaded) {
          for (const pos of optionPositions) {
            if (!pos.optionId || seenUiPriority.has(pos.optionId)) continue;
            if (addedHeld >= 25) break;
            seenUiPriority.add(pos.optionId);
            uiPriorityOptionIds.push(pos.optionId);
            addedHeld += 1;
          }
        }

        for (const optId of uiPriorityOptionIds) {
          if (rthOptionIdSet.size >= 50) break;
          const { q, sym, exp, settle } = resolveContractMeta(optId);
          const st = getMarketSessionStatus(nowMs, sym, exp, settle).state;
          const isLiveGth = st === 'EXTENDED_CURB' && isGthCurbEligibleSymbol(sym);
          const minUiAgeMs = st === 'EXTENDED_CURB' || q?.overnightMarkOnly ? 1_500 : 350;
          const lastFreshOrAttemptMs = Math.max(
            q?.quoteAsOfMs ?? 0,
            lastFastUiOptionAttemptMs.get(optId) ?? 0,
          );
          if (nowMs - lastFreshOrAttemptMs >= minUiAgeMs) {
            const isContractLive =
              ignoreClosed ||
              st === 'REGULAR_OPEN' ||
              st === 'EARLY_CLOSE_SOON' ||
              isLiveGth;
            if (isContractLive) {
              rthOptionIdSet.add(optId);
              lastFastUiOptionAttemptMs.delete(optId);
              if (lastFastUiOptionAttemptMs.size >= 128) {
                const oldest = lastFastUiOptionAttemptMs.keys().next().value;
                if (oldest !== undefined) lastFastUiOptionAttemptMs.delete(oldest);
              }
              lastFastUiOptionAttemptMs.set(optId, nowMs);
            }
          }
        }
      }

      const rthSymbols = [...liveSymbolSet];
      const rthOptionIds = [...rthOptionIdSet];
      if (rthSymbols.length === 0 && rthOptionIds.length === 0) return;

      // Fast 1-RTT GTH path: contracts already confirmed as live `overnightMarkOnly` during EXTENDED_CURB
      // refresh straight from `get_option_historicals` without wasting a frozen `get_option_quotes` RTT.
      // Standard background ticks continue polling `get_option_quotes` to pick up live NBBO at 09:30 ET open.
      const directOvernightQuotes: OptionContractQuote[] = [];
      const standardOptionIds: string[] = [];
      const canDirectOvernight =
        !ignoreClosed &&
        typeof mcpClient.hasTool === 'function' &&
        mcpClient.hasTool('get_option_historicals') &&
        typeof mcpClient.refreshOvernightIndexOptionMarks === 'function';
      for (const optId of rthOptionIds.slice(0, 50)) {
        const { q, sym, exp, settle } = resolveContractMeta(optId);
        const st = getMarketSessionStatus(nowMs, sym, exp, settle).state;
        if (
          canDirectOvernight &&
          q &&
          q.overnightMarkOnly === true &&
          !q.overnightStaleRth &&
          (q.quoteUpdatedAtMs ?? 0) > 0 &&
          st === 'EXTENDED_CURB' &&
          isGthCurbEligibleSymbol(sym)
        ) {
          directOvernightQuotes.push(q);
        } else {
          standardOptionIds.push(optId);
        }
      }

      triggerTickInFlight = true;
      acquiredTick = true;
      const startEpoch = authSessionEpoch;
      const [eqQuotesRes, stdOptQuotesRes, directOvernightRes] = await Promise.allSettled([
        rthSymbols.length > 0
          ? mcpClient.getEquityQuotes(
              rthSymbols.slice(0, 20),
              RequestLane.INTERACTIVE,
              shutdownAbortController.signal,
            )
          : Promise.resolve(null),
        standardOptionIds.length > 0
          ? mcpClient.getOptionQuotes(
              standardOptionIds,
              RequestLane.INTERACTIVE,
              instrumentCache,
              shutdownAbortController.signal,
              50,
            )
          : Promise.resolve(null),
        directOvernightQuotes.length > 0
          ? mcpClient.refreshOvernightIndexOptionMarks(
              directOvernightQuotes,
              RequestLane.INTERACTIVE,
              shutdownAbortController.signal,
            )
          : Promise.resolve(null),
      ]);
      if (startEpoch !== authSessionEpoch || isClosing) return;

      let updatedSnapshotState = false;
      const deltaOptionIds: string[] = [];
      const deltaUnderlyingSymbols: string[] = [];
      let deltaTouchedChain = false;
      let deltaTouchedOptionPositions = false;
      let deltaTouchedEquityPositions = false;

      const combinedOptQuotes = new Map<string, OptionContractQuote>();
      if (stdOptQuotesRes.status === 'fulfilled' && stdOptQuotesRes.value) {
        for (const [k, v] of stdOptQuotesRes.value.entries()) combinedOptQuotes.set(k, v);
      }
      if (directOvernightRes.status === 'fulfilled' && directOvernightRes.value) {
        for (const [k, v] of directOvernightRes.value.entries()) combinedOptQuotes.set(k, v);
      }

      if (combinedOptQuotes.size > 0) {
        const changedFreshQuotes = new Map<string, OptionContractQuote>();
        for (const q of combinedOptQuotes.values()) {
          const mergedQuote = upsertQuoteRaceSafe(q);
          const prevPublished = lastPublishedOptionQuotes.get(mergedQuote.optionId);
          if (!isOptionQuoteDataEqual(prevPublished, mergedQuote)) {
            changedFreshQuotes.set(mergedQuote.optionId, mergedQuote);
            deltaOptionIds.push(mergedQuote.optionId);
            lruSet(lastPublishedOptionQuotes, mergedQuote.optionId, mergedQuote, MAX_QUOTE_CACHE);
          }
        }
        if (changedFreshQuotes.size > 0) {
          if (optionPositions.some((p) => changedFreshQuotes.has(p.optionId))) {
            const prevOptPos = optionPositions;
            optionPositions = mergeQuotesIntoOptionPositions(optionPositions);
            deltaTouchedOptionPositions = optionPositions !== prevOptPos;
          }
          if (applyActiveChainOptionQuotes(changedFreshQuotes, false)) {
            deltaTouchedChain = true;
          }
        }
        lastQuotePollSuccessMs = clock.now();
        updatedSnapshotState = true;
      }

      if (eqQuotesRes.status === 'fulfilled' && eqQuotesRes.value && eqQuotesRes.value.size > 0) {
        const eqResult = applyEquityQuotesUpdate(eqQuotesRes.value, deltaUnderlyingSymbols);
        deltaTouchedEquityPositions = eqResult.touchedEquityPositions;
        if (eqResult.touchedChain) deltaTouchedChain = true;
        lastQuotePollSuccessMs = clock.now();
        updatedSnapshotState = true;
      }

      if (
        hasArmedTriggers &&
        polledAcct &&
        polledAcct === activeAccountNumber &&
        (loadedPositionsAccountNumber === polledAcct ||
          loadedEquityPositionsAccountNumber === polledAcct)
      ) {
        await triggerEngine.evaluateTick(
          underlyingQuotesCache,
          optionPositions,
          ledger.getRiskPolicy(),
          polledAcct,
          underlyingQuoteAsOfCache,
          underlyingQuoteAsOfCache,
        );
        armedAccountEvaluatedSinceRotate = true;
      }
      if (updatedSnapshotState && startEpoch === authSessionEpoch && !isClosing) {
        const hasRealDelta =
          deltaOptionIds.length > 0 ||
          deltaUnderlyingSymbols.length > 0 ||
          deltaTouchedChain ||
          deltaTouchedOptionPositions ||
          deltaTouchedEquityPositions ||
          (hasArmedTriggers &&
            ledger.getPriceTriggersVersion() !== lastBroadcastPriceTriggersVersion);
        const heartbeatIntervalMs = computeFreshnessHeartbeatIntervalMs();
        const needsFreshnessHeartbeat =
          lastQuoteDeltaBroadcastMs === 0 ||
          clock.now() - lastQuoteDeltaBroadcastMs >= heartbeatIntervalMs;
        if (hasRealDelta || needsFreshnessHeartbeat) {
          broadcastQuoteDelta({
            optionIds: deltaOptionIds,
            underlyingSymbols: deltaUnderlyingSymbols,
            includeOptionPositions: deltaTouchedOptionPositions,
            includeEquityPositions: deltaTouchedEquityPositions,
            includeTriggers: hasArmedTriggers,
            touchedChain: deltaTouchedChain,
          });
        }
      }
    } catch (err) {
      if (!isClosing) {
        app.log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Fast trigger quote tick failed',
        );
      }
    } finally {
      if (acquiredTick) {
        triggerTickInFlight = false;
      }
    }
  }

  let pollInFlight: Promise<CockpitSnapshot> | null = null;

  async function refreshAll(lane: RequestLane = RequestLane.BACKGROUND): Promise<CockpitSnapshot> {
    if (pollInFlight && lane === RequestLane.BACKGROUND) {
      return pollInFlight;
    }

    const run = (async (): Promise<CockpitSnapshot> => {
      if (mcpClient.getTransportState() !== 'READY') {
        return buildSnapshot();
      }
      const startEpoch = authSessionEpoch;

      try {
        if (accounts.length === 0 || lane === RequestLane.INTERACTIVE) {
          const fetchedAccounts = await mcpClient.getAccounts(lane);
          if (startEpoch !== authSessionEpoch) {
            return buildSnapshot();
          }
          if (fetchedAccounts.length > 0) {
            accounts = fetchedAccounts;
            if (!activeAccountNumber || !accounts.some((a) => a.accountNumber === activeAccountNumber)) {
              const preferred = accounts.find((a) => a.agenticAllowed) ?? accounts[0]!;
              if (activeAccountNumber !== preferred.accountNumber) {
                loadedPositionsAccountNumber = null;
                loadedEquityPositionsAccountNumber = null;
              }
              activeAccountNumber = preferred.accountNumber;
            }
          }
        }

        let acct = activeAccountNumber;
        if (acct) {
          let [portRes, eqPos, rawOptPos, optOrdersRes, eqOrdersRes] = await Promise.all([
            mcpClient.getPortfolioWithSparkline(acct, lane),
            mcpClient.getEquityPositions(acct, lane),
            mcpClient.getOptionPositions(acct, lane, quoteCache),
            fetchOptionOrdersWithOpen(acct, lane),
            fetchEquityOrdersWithOpen(acct, lane),
          ]);
          let orders = optOrdersRes.orders;
          let eqOrders = eqOrdersRes?.orders ?? ([] as EquityBrokerOrder[]);
          if (startEpoch !== authSessionEpoch || acct !== activeAccountNumber) {
            return buildSnapshot();
          }

          // If user has not explicitly picked an account and the auto-selected Agentic account is completely unfunded/empty,
          // fetch Primary into locals first and only commit activeAccountNumber if Primary actually has holdings/value.
          const currentAcctObj = accounts.find((a) => a.accountNumber === acct);
          const fallbackPrimary = accounts.find((a) => a.accountNumber !== acct && !a.agenticAllowed);
          if (
            !userSelectedAccount &&
            currentAcctObj?.agenticAllowed &&
            fallbackPrimary &&
            portRes.portfolio.totalValueCents === 0 &&
            portRes.portfolio.cashCents === 0 &&
            portRes.portfolio.buyingPowerCents === 0 &&
            portRes.portfolio.optionsBuyingPowerCents === 0 &&
            rawOptPos.length === 0 &&
            eqPos.length === 0 &&
            orders.length === 0
          ) {
            const prevAcct = acct;
            const fbAcct = fallbackPrimary.accountNumber;
            try {
              const [fbPortRes, fbEqPos, fbOptPos, fbOptOrdersRes, fbEqOrdersRes] = await Promise.all([
                mcpClient.getPortfolioWithSparkline(fbAcct, lane),
                mcpClient.getEquityPositions(fbAcct, lane),
                mcpClient.getOptionPositions(fbAcct, lane, quoteCache),
                fetchOptionOrdersWithOpen(fbAcct, lane),
                fetchEquityOrdersWithOpen(fbAcct, lane),
              ]);
              const fbOrders = fbOptOrdersRes.orders;
              const fbEqOrders = fbEqOrdersRes?.orders ?? ([] as EquityBrokerOrder[]);
              if (startEpoch !== authSessionEpoch) {
                return buildSnapshot();
              }
              const fbHasActivity =
                fbPortRes.portfolio.totalValueCents > 0 ||
                fbPortRes.portfolio.cashCents > 0 ||
                fbOptPos.length > 0 ||
                fbEqPos.length > 0 ||
                fbOrders.length > 0 ||
                fbEqOrders.length > 0;
              if (fbHasActivity && !userSelectedAccount && activeAccountNumber === prevAcct) {
                acct = fbAcct;
                activeAccountNumber = fbAcct;
                loadedPositionsAccountNumber = null;
                loadedEquityPositionsAccountNumber = null;
                portRes = fbPortRes;
                eqPos = fbEqPos;
                rawOptPos = fbOptPos;
                orders = fbOrders;
                eqOrders = fbEqOrders;
              }
            } catch (fbErr) {
              app.log.warn(
                { err: fbErr instanceof Error ? fbErr.message : String(fbErr) },
                'Primary account fallback probe failed; staying on active account',
              );
            }
            if (startEpoch !== authSessionEpoch || acct !== activeAccountNumber) {
              return buildSnapshot();
            }
          }

          portfolio = portRes.portfolio;
          if (portRes.sparkline.length > 0) {
            portfolioSparkline = portRes.sparkline;
          }
          brokerOrders = orders;
          equityOrders = eqOrders;
          equityPositions = reconcileEquityPositionsWorkingClose(
            mergeQuotesIntoEquityPositions(eqPos),
            eqOrders,
          );
          executionEngine.syncBrokerOrdersToLedger(orders);
          equityExecutionEngine.syncBrokerOrdersToLedger(eqOrders);

          // Fetch missing live option instrument metadata (strike_price, call/put, min_ticks) BEFORE quoting!
          const armedOptIds = triggerEngine.getArmedOptionIds(acct);
          await ensurePositionInstruments(rawOptPos, lane, armedOptIds);
          if (startEpoch !== authSessionEpoch || acct !== activeAccountNumber) {
            return buildSnapshot();
          }

          // Enrich held option positions + armed contracts AND underlying/watchlist equity quotes IN PARALLEL
          const posOptionIds = [
            ...new Set([
              ...rawOptPos.map((p) => p.optionId),
              ...armedOptIds,
            ]),
          ];
          const posSymbols = rawOptPos
            .map((p) => {
              const instSym = instrumentCache.get(p.optionId)?.symbol;
              return instSym && instSym !== 'UNKNOWN' ? instSym : p.symbol;
            })
            .filter((s) => Boolean(s) && s !== 'UNKNOWN');
          const heldSyms = [
            ...new Set([
              ...triggerEngine.getArmedUnderlyingSymbols(acct),
              ...(activeChain ? [activeChain.symbol] : []),
              ...posSymbols,
              ...eqPos.map((p) => p.symbol),
              ...getMergedWatchlistSymbols(),
            ]),
          ].slice(0, 48);

          const [posQuotesRes, eqQuotesRes] = await Promise.allSettled([
            posOptionIds.length > 0
              ? mcpClient.getOptionQuotes(posOptionIds, lane, instrumentCache)
              : Promise.resolve(null),
            heldSyms.length > 0
              ? mcpClient.getEquityQuotes(heldSyms, lane)
              : Promise.resolve(null),
          ]);
          if (startEpoch !== authSessionEpoch || acct !== activeAccountNumber) {
            return buildSnapshot();
          }
          if (posQuotesRes.status === 'rejected' && posQuotesRes.reason instanceof AuthRequiredError) {
            throw posQuotesRes.reason;
          }
          if (eqQuotesRes.status === 'rejected' && eqQuotesRes.reason instanceof AuthRequiredError) {
            throw eqQuotesRes.reason;
          }
          if (posQuotesRes.status === 'fulfilled' && posQuotesRes.value) {
            for (const q of posQuotesRes.value.values()) {
              upsertQuoteRaceSafe(q);
            }
            if (posQuotesRes.value.size > 0) {
              lastQuotePollSuccessMs = clock.now();
            }
          }
          const refreshedPositions = reconcileOptionPositionsWorkingClose(
            mergeQuotesIntoOptionPositions(rawOptPos),
            orders,
          );
          optionPositionMutationSeq += 1;
          equityPositionMutationSeq += 1;
          optionPositions = refreshedPositions;
          loadedPositionsAccountNumber = acct;
          loadedEquityPositionsAccountNumber = acct;
          syncHeldQtyOntoActiveChain();

          if (eqQuotesRes.status === 'fulfilled' && eqQuotesRes.value) {
            recordEquityQuotes(eqQuotesRes.value);
            if (eqQuotesRes.value.size > 0) {
              lastQuotePollSuccessMs = clock.now();
            }
            if (acct === activeAccountNumber) {
              equityPositions = mergeQuotesIntoEquityPositions(equityPositions);
            }
          }
          if (startEpoch !== authSessionEpoch) {
            return buildSnapshot();
          }
          // Never abort an in-flight user-initiated ticker/expiration chain load
          if (!activeChainLoadAbort) {
            await loadChain(
              selectedChainSymbol,
              selectedChainExpiration,
              selectedStrikeRadius,
              lane,
              undefined,
              selectedChainSettlement,
            );
          }
          if (startEpoch !== authSessionEpoch) {
            return buildSnapshot();
          }
          if (
            acct === activeAccountNumber &&
            (loadedPositionsAccountNumber === acct ||
              loadedEquityPositionsAccountNumber === acct)
          ) {
            syncHeldQtyOntoActiveChain();
            await triggerEngine.evaluateTick(
              underlyingQuotesCache,
              refreshedPositions,
              ledger.getRiskPolicy(),
              acct,
              underlyingQuoteAsOfCache,
              underlyingQuoteAsOfCache,
            );
            if (startEpoch !== authSessionEpoch) {
              return buildSnapshot();
            }
            lastPollSuccessMs = clock.now();
          }
          scheduleBackgroundEnrichment();
        }
      } catch (err) {
        if (!(err instanceof AuthRequiredError) && !(err instanceof RateLimitError) && !(err instanceof AbortError)) {
          app.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'refreshAll failed');
        }
      }

      if (startEpoch !== authSessionEpoch) {
        return buildSnapshot();
      }
      const snap = buildSnapshot();
      saveActiveAccountCache();
      broadcastWs({ type: 'SNAPSHOT', data: snap });
      return snap;
    })().finally(() => {
      if (pollInFlight === run) {
        pollInFlight = null;
      }
    });

    if (lane === RequestLane.BACKGROUND) {
      pollInFlight = run;
    }
    return run;
  }

  /**
   * Fast account-only sync used by POST /api/v1/account/select (~300ms instead of 10-12s!):
   * fetches ONLY portfolio, positions, and orders for the newly selected account without
   * re-fetching accounts or the 50-contract option chain!
   */
  async function refreshAccountOnly(
    targetAcct: string,
    switchSeq: number,
    lane: RequestLane = RequestLane.INTERACTIVE,
  ): Promise<CockpitSnapshot> {
    if (mcpClient.getTransportState() !== 'READY') {
      return buildSnapshot();
    }
    const startEpoch = authSessionEpoch;
    const isStale = () =>
      startEpoch !== authSessionEpoch || switchSeq !== accountSwitchSeq || targetAcct !== activeAccountNumber;

    const [portRes, eqPos, rawOptPos, optOrdersRes, eqOrdersRes] = await Promise.all([
      mcpClient.getPortfolioWithSparkline(targetAcct, lane),
      mcpClient.getEquityPositions(targetAcct, lane),
      mcpClient.getOptionPositions(targetAcct, lane, quoteCache),
      fetchOptionOrdersWithOpen(targetAcct, lane),
      fetchEquityOrdersWithOpen(targetAcct, lane),
    ]);
    const orders = optOrdersRes.orders;
    const eqOrders = eqOrdersRes?.orders ?? ([] as EquityBrokerOrder[]);
    if (isStale()) {
      return buildSnapshot();
    }
    await ensurePositionInstruments(rawOptPos, lane);
    if (isStale()) {
      return buildSnapshot();
    }
    const posIds = rawOptPos.map((p) => p.optionId).filter((id) => id && !quoteCache.has(id));
    if (posIds.length > 0) {
      const posQuotes = await mcpClient.getOptionQuotes(posIds, lane, instrumentCache);
      if (isStale()) {
        return buildSnapshot();
      }
      for (const q of posQuotes.values()) {
        upsertQuoteRaceSafe(q);
      }
      if (posQuotes.size > 0) {
        lastQuotePollSuccessMs = clock.now();
      }
    }
    const missingEqSyms = [
      ...new Set(eqPos.map((p) => p.symbol.toUpperCase()).filter((s) => s && !equityQuoteCache.has(s))),
    ].slice(0, 20);
    if (missingEqSyms.length > 0) {
      try {
        const eqMap = await mcpClient.getEquityQuotes(missingEqSyms, lane);
        if (isStale()) {
          return buildSnapshot();
        }
        recordEquityQuotes(eqMap);
        if (eqMap.size > 0) {
          lastQuotePollSuccessMs = clock.now();
        }
      } catch {
        // Best-effort quote enrichment on account switch
      }
    }
    if (isStale()) {
      return buildSnapshot();
    }
    portfolio = portRes.portfolio;
    portfolioSparkline = portRes.sparkline.length > 0 ? portRes.sparkline : [];
    brokerOrders = orders;
    equityOrders = eqOrders;
    equityPositions = reconcileEquityPositionsWorkingClose(
      mergeQuotesIntoEquityPositions(eqPos),
      eqOrders,
    );
    executionEngine.syncBrokerOrdersToLedger(orders);
    equityExecutionEngine.syncBrokerOrdersToLedger(eqOrders);
    optionPositionMutationSeq += 1;
    equityPositionMutationSeq += 1;
    optionPositions = reconcileOptionPositionsWorkingClose(
      mergeQuotesIntoOptionPositions(rawOptPos),
      orders,
    );
    loadedPositionsAccountNumber = targetAcct;
    loadedEquityPositionsAccountNumber = targetAcct;
    syncHeldQtyOntoActiveChain();
    triggerEngine.reconcileOptionExitTriggers(targetAcct, optionPositions, { notify: false });
    triggerEngine.reconcileEquityExitTriggers(targetAcct, equityPositions, { notify: false });
    lastPollSuccessMs = clock.now();
    lastOrdersPositionsPollMs = clock.now();
    lastEquityPositionsPollMs = clock.now();
    saveActiveAccountCache();
    scheduleBackgroundEnrichment();
    const snap = buildSnapshot();
    broadcastWs({ type: 'SNAPSHOT', data: snap });
    return snap;
  }

  let reconnectInFlight: Promise<void> | null = null;
  let degradedReconnectAttempts = 0;
  let nextDegradedReconnectMs = 0;

  async function initializeConnection(): Promise<void> {
    if (isClosing) return;
    if (reconnectInFlight) return reconnectInFlight;
    const run = (async () => {
      let hasSession = false;
      try {
        hasSession = await oauthManager.hasValidOrRefreshableSession();
      } catch (err) {
        if (isClosing) return;
        if (err instanceof TemporaryTokenStoreError) {
          mcpClient.setTransportState(
            'DEGRADED',
            'Keychain temporarily unavailable — will retry loading session automatically',
          );
          degradedReconnectAttempts += 1;
          const delayMs = Math.min(30_000, 5_000 * 2 ** Math.min(3, degradedReconnectAttempts - 1));
          nextDegradedReconnectMs = clock.now() + delayMs;
          return;
        }
        throw err;
      }
      if (isClosing) return;
      if (!hasSession) {
        mcpClient.setTransportState('AUTH_REQUIRED', 'Sign in with Robinhood OAuth to connect');
        degradedReconnectAttempts = 0;
        nextDegradedReconnectMs = 0;
        return;
      }
      let schemaValid = false;
      executionEngine.beginStartupReconciling();
      equityExecutionEngine.beginStartupReconciling();
      try {
        const schemaRes = await mcpClient.connect();
        if (isClosing) return;
        if (schemaRes.valid) {
          degradedReconnectAttempts = 0;
          nextDegradedReconnectMs = 0;
          if (pgEnabled) {
            await initPersistence();
            if (isClosing) return;
          }
          await executionEngine.reconcileOnStartup();
          if (isClosing) return;
          await equityExecutionEngine.reconcileOnStartup();
          if (isClosing) return;
          triggerEngine.reconcileOnStartup();
          schemaValid = true;
        }
      } catch {
        if (isClosing) return;
        degradedReconnectAttempts += 1;
        const delayMs = Math.min(30_000, 5_000 * 2 ** Math.min(3, degradedReconnectAttempts - 1));
        nextDegradedReconnectMs = clock.now() + delayMs;
      } finally {
        executionEngine.endStartupReconciling();
        equityExecutionEngine.endStartupReconciling();
      }
      if (schemaValid && !isClosing) {
        try {
          await refreshAll(RequestLane.INTERACTIVE);
        } catch {
          if (isClosing) return;
          degradedReconnectAttempts += 1;
          const delayMs = Math.min(30_000, 5_000 * 2 ** Math.min(3, degradedReconnectAttempts - 1));
          nextDegradedReconnectMs = clock.now() + delayMs;
        }
      }
    })().finally(() => {
      reconnectInFlight = null;
    });
    reconnectInFlight = run;
    return run;
  }

  // -------------------------------------------------------------------------
  // Fastify App + Pino Secret Redaction
  // -------------------------------------------------------------------------

  const app = Fastify({
    logger: {
      level: opts.logLevel ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
      serializers: {
        req(request) {
          const safeUrl = redactRequestUrl(request.url ?? '');
          return {
            method: request.method,
            url: safeUrl,
            host: request.headers.host,
            remoteAddress: request.ip,
          };
        },
      },
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["x-csrf-token"]',
          'res.headers["set-cookie"]',
          '*.accessToken',
          '*.refreshToken',
          '*.access_token',
          '*.refresh_token',
          '*.codeVerifier',
          '*.code_verifier',
          '*.clientSecret',
          '*.client_secret',
          '*.csrfToken',
        ],
        censor: '[REDACTED]',
      },
    },
  });

  void app.register(fastifyCookie);
  void app.register(fastifyWebsocket, {
    options: {
      maxPayload: 64 * 1024,
    },
  });

  // Optional PostgreSQL settings persistence (write-through + startup hydration with SQLite fallback)
  const isMemoryDb = opts.dbPath === ':memory:';
  const pgEnabled = opts.disablePg
    ? false
    : Boolean(opts.pgUrl) || (!isSimServer && !isMemoryDb && process.env.RH_PG_DISABLED !== '1');
  const pgStore = new PgSettingsStore({
    connectionString: opts.pgUrl,
    enabled: pgEnabled,
    logger: {
      warn: (msg) => app.log.warn(msg),
    },
  });
  const pgCandleCache = new PgCandleCache(pgStore, {
    logger: {
      warn: (msg) => app.log.warn(msg),
    },
  });

  app.addHook('onClose', async () => {
    await pgStore.close();
  });

  let persistenceInitPromise: Promise<boolean> | null = null;
  async function initPersistence(): Promise<boolean> {
    if (persistenceInitPromise) return persistenceInitPromise;
    persistenceInitPromise = (async (): Promise<boolean> => {
      const ready = await pgStore.init();
      if (!ready || isClosing) {
        return false;
      }
      try {
        // 1. Bidirectional timestamp-compared hydration for risk_policy
        const pgRisk = await pgStore.getWithTimestamp<unknown>('risk_policy');
        if (isClosing) return false;
        const localRiskUpdatedAtMs = ledger.getRiskPolicyUpdatedAtMs();
        if (pgRisk.status === 'missing') {
          if (localRiskUpdatedAtMs > 0) {
            await pgStore.set('risk_policy', ledger.getRiskPolicy(), localRiskUpdatedAtMs);
          }
        } else if (pgRisk.status === 'found') {
          const pgRiskParsed = RiskPolicySchema.safeParse(pgRisk.value);
          if (pgRiskParsed.success && pgRisk.updatedAtMs >= localRiskUpdatedAtMs) {
            ledger.saveRiskPolicy(pgRiskParsed.data, pgRisk.updatedAtMs);
          } else if (
            localRiskUpdatedAtMs > 0 &&
            (!pgRiskParsed.success || localRiskUpdatedAtMs > pgRisk.updatedAtMs)
          ) {
            await pgStore.set(
              'risk_policy',
              ledger.getRiskPolicy(),
              Math.max(localRiskUpdatedAtMs, pgRisk.updatedAtMs),
            );
          }
        }

        // 2. Bidirectional timestamp-compared hydration for watchlist_overrides
        const pgWatchlist = await pgStore.getWithTimestamp<unknown>('watchlist_overrides');
        if (isClosing) return false;
        const localWatchlist = ledger.getWatchlistOverridesWithMeta();
        if (pgWatchlist.status === 'missing') {
          if (
            localWatchlist.updatedAtMs > 0 ||
            localWatchlist.added.length > 0 ||
            localWatchlist.removed.length > 0
          ) {
            await pgStore.set(
              'watchlist_overrides',
              {
                added: localWatchlist.added,
                removed: localWatchlist.removed,
              },
              localWatchlist.updatedAtMs || undefined,
            );
          }
        } else if (pgWatchlist.status === 'found') {
          const pgWatchlistParsed = WatchlistOverridesSchema.safeParse(pgWatchlist.value);
          if (pgWatchlistParsed.success && pgWatchlist.updatedAtMs >= localWatchlist.updatedAtMs) {
            ledger.setWatchlistOverrides(
              pgWatchlistParsed.data.added,
              pgWatchlistParsed.data.removed,
              pgWatchlist.updatedAtMs,
            );
          } else if (
            localWatchlist.updatedAtMs > 0 &&
            (!pgWatchlistParsed.success || localWatchlist.updatedAtMs > pgWatchlist.updatedAtMs)
          ) {
            await pgStore.set(
              'watchlist_overrides',
              {
                added: localWatchlist.added,
                removed: localWatchlist.removed,
              },
              Math.max(localWatchlist.updatedAtMs, pgWatchlist.updatedAtMs),
            );
          }
        }

        // 3. Bidirectional timestamp-compared hydration for ui_preferences
        const pgPrefs = await pgStore.getWithTimestamp<unknown>('ui_preferences');
        if (isClosing) return false;
        const localPrefsMeta = ledger.getUiPreferencesWithMeta();
        if (pgPrefs.status === 'missing') {
          if (localPrefsMeta.updatedAtMs > 0 && Object.keys(localPrefsMeta.preferences).length > 0) {
            await pgStore.set('ui_preferences', localPrefsMeta.preferences, localPrefsMeta.updatedAtMs);
          }
        } else if (pgPrefs.status === 'found') {
          if (isPlainRecord(pgPrefs.value) && pgPrefs.updatedAtMs >= localPrefsMeta.updatedAtMs) {
            ledger.mergeUiPreferences(pgPrefs.value, pgPrefs.updatedAtMs);
          } else if (
            localPrefsMeta.updatedAtMs > 0 &&
            (!isPlainRecord(pgPrefs.value) || localPrefsMeta.updatedAtMs > pgPrefs.updatedAtMs)
          ) {
            await pgStore.set(
              'ui_preferences',
              localPrefsMeta.preferences,
              Math.max(localPrefsMeta.updatedAtMs, pgPrefs.updatedAtMs),
            );
          }
        }
        hydrateChainSelectionFromPrefs(ledger.getUiPreferences());
        if (!userSelectedAccountExplicitly) {
          const savedAcct = ledger.getUiPreferences().activeAccountNumber;
          if (typeof savedAcct === 'string' && savedAcct.length > 0 && savedAcct.length <= 64) {
            if (accounts.length === 0 || accounts.some((a) => a.accountNumber === savedAcct)) {
              if (activeAccountNumber !== savedAcct) {
                saveActiveAccountCache();
                activeAccountNumber = savedAcct;
                switchActiveAccountInMemory(savedAcct);
                const switchSeq = ++accountSwitchSeq;
                broadcastSnapshot();
                if (accounts.length > 0 && mcpClient.getTransportState() === 'READY') {
                  void refreshAccountOnly(savedAcct, switchSeq, RequestLane.BACKGROUND).catch(() => null);
                }
              }
              userSelectedAccount = true;
            }
          }
        }
      } catch (err) {
        app.log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'PostgreSQL settings hydration warning; continuing with SQLite state',
        );
      }
      return pgStore.isReady();
    })();
    return persistenceInitPromise;
  }

  if (pgEnabled) {
    void initPersistence();
  }

  // Resolve built SPA dir (registered inside the guarded plugin below so onRequest protects static routes too!)
  const defaultStaticDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../web/dist');
  const resolvedStaticDir = opts.staticDir === null ? null : (opts.staticDir ?? defaultStaticDir);
  const hasStaticSpa = Boolean(resolvedStaticDir && existsSync(resolve(resolvedStaticDir, 'index.html')));

  // -------------------------------------------------------------------------
  // Security Helpers (Host, Origin, Sec-Fetch-Site, Session Cookie, CSRF)
  // -------------------------------------------------------------------------

  const { isAllowedHostHeader, validateRequestOriginSecurity } = createLoopbackSecurityValidators({
    allowedHostSet,
    allowedDevPorts,
    getActualBoundPort: () => actualBoundPort,
    configuredPort,
    allowTailscaleHosts: hasRemoteAccessToken,
  });

  function computeCookieSecure(req: FastifyRequest): boolean {
    const xfpRaw = req.headers['x-forwarded-proto'];
    const xfp = String(Array.isArray(xfpRaw) ? xfpRaw[0] : (xfpRaw ?? ''))
      .split(',')[0]!
      .trim()
      .toLowerCase();
    const origin = String(req.headers.origin ?? '');
    return configuredPublicUrl.startsWith('https://') || xfp === 'https' || origin.startsWith('https://');
  }

  function createSessionAndSetCookie(req: FastifyRequest, reply: FastifyReply): SessionRecord {
    const sid = randomBytes(24).toString('base64url');
    const csrfToken = randomBytes(24).toString('base64url');
    const nowMs = clock.now();
    for (const [key, rec] of sessions) {
      if (nowMs - rec.createdAtMs >= SESSION_TTL_MS) {
        sessions.delete(key);
      }
    }
    while (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      sessions.delete(oldestKey);
    }
    const record: SessionRecord = { id: sid, csrfToken, createdAtMs: nowMs };
    sessions.set(sid, record);
    persistSessionsToDisk();
    reply.setCookie(SESSION_COOKIE_NAME, sid, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
      secure: computeCookieSecure(req),
    });
    return record;
  }

  function getRequestSession(req: FastifyRequest): SessionRecord | null {
    const sid = req.cookies?.[SESSION_COOKIE_NAME] ?? parseCookieHeader(req.headers.cookie, SESSION_COOKIE_NAME);
    if (!sid || typeof sid !== 'string') return null;
    const rec = sessions.get(sid) ?? null;
    if (!rec) return null;
    if (clock.now() - rec.createdAtMs >= SESSION_TTL_MS) {
      sessions.delete(sid);
      persistSessionsToDisk();
      return null;
    }
    return rec;
  }

  // Register routes & hooks inside a queued plugin so @fastify/cookie and @fastify/websocket
  // are guaranteed initialized before hooks and the /ws route register.
  void app.register(async (app) => {
  // Global security hook for EVERY HTTP request & WS upgrade request
  app.addHook('onRequest', async (req, reply) => {
    const decodedPath = decodeRequestPath(req.url);
    if (decodedPath === null) {
      return reply.code(400).send({ error: 'Invalid percent-encoded URI', code: 'INVALID_URI' });
    }
    const path = decodedPath.length > 1 ? decodedPath.replace(/\/+$/, '') : decodedPath;
    const normPath = path.toLowerCase();
    const routeUrl = typeof req.routeOptions?.url === 'string' ? req.routeOptions.url : '';
    const isApiPath = normPath.startsWith('/api/') || routeUrl.startsWith('/api/');
    const isWsPath = normPath === '/ws' || routeUrl === '/ws';
    const isExempt =
      (path === '/oauth/callback' ||
        path === '/bootstrap' ||
        path === '/healthz') &&
      (!routeUrl ||
        routeUrl === '/oauth/callback' ||
        routeUrl === '/bootstrap' ||
        routeUrl === '/healthz');
    const isWs = isWsPath && Boolean((req as unknown as { ws?: boolean }).ws);

    const sec = validateRequestOriginSecurity(req, {
      isExemptCrossSite: isExempt,
      isWebSocket: isWs || isWsPath,
      isApiPath,
      skipHostCheck:
        hasRemoteAccessToken &&
        path === '/healthz' &&
        (!routeUrl || routeUrl === '/healthz') &&
        (req.method === 'GET' || req.method === 'HEAD'),
    });
    if (!sec.ok) {
      return reply.code(403).send({ error: sec.reason, code: 'FORBIDDEN_ORIGIN' });
    }

    // Never allow Upgrade header on non-/ws routes (blocks Upgrade: websocket CSRF bypass!)
    if (!isWsPath && req.headers.upgrade !== undefined) {
      return reply.code(403).send({
        error: 'Upgrade header not allowed on HTTP API routes',
        code: 'UPGRADE_NOT_ALLOWED',
      });
    }

    // Enforce session cookie on /ws (and NEVER early-return for /api/v1/*!)
    if (isWs || isWsPath) {
      const session = getRequestSession(req);
      if (!session) {
        return reply.code(401).send({ error: 'Unauthorized WebSocket connection', code: 'SESSION_REQUIRED' });
      }
      if (!isWs) {
        return reply.code(426).send({ error: 'WebSocket upgrade required', code: 'UPGRADE_REQUIRED' });
      }
      return;
    }

    if (isApiPath) {
      const isSessionExemptApi =
        (path === '/api/v1/bootstrap' || path === '/api/v1/session') &&
        (!routeUrl || routeUrl === '/api/v1/bootstrap' || routeUrl === '/api/v1/session');
      if (isSessionExemptApi) {
        return;
      }
      const session = getRequestSession(req);
      if (!session) {
        return reply.code(401).send({ error: 'Local session required', code: 'SESSION_REQUIRED' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
        const headerToken = req.headers['x-csrf-token'];
        if (typeof headerToken !== 'string' || !safeEqual(headerToken, session.csrfToken)) {
          return reply.code(403).send({ error: 'Invalid or missing X-CSRF-Token', code: 'INVALID_CSRF' });
        }
      }
    }
  });

  // Security response headers on all HTTP responses
  app.addHook('onSend', async (req, reply, payload) => {
    const decodedPath = decodeRequestPath(req.url) ?? (req.url.split('?')[0] ?? '/');
    const path = (decodedPath.length > 1 ? decodedPath.replace(/\/+$/, '') : decodedPath).toLowerCase();
    const routeUrl = typeof req.routeOptions?.url === 'string' ? req.routeOptions.url : '';
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    if (!reply.getHeader('Content-Security-Policy')) {
      const rawReqHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
      const cspHost = rawReqHost && isAllowedHostHeader(rawReqHost) ? normalizeHttpHost(rawReqHost) : '';
      const connectSrc = cspHost ? `'self' ws://${cspHost} wss://${cspHost}` : "'self'";
      reply.header(
        'Content-Security-Policy',
        `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src ${connectSrc}; font-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
      );
    }
    if (
      path.startsWith('/api/') ||
      path.startsWith('/oauth/') ||
      path.startsWith('/auth/') ||
      path === '/bootstrap' ||
      routeUrl.startsWith('/api/') ||
      routeUrl.startsWith('/oauth/') ||
      routeUrl.startsWith('/auth/') ||
      routeUrl === '/bootstrap'
    ) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  if (hasStaticSpa && resolvedStaticDir) {
    void app.register(fastifyStatic, {
      root: resolvedStaticDir,
      prefix: '/',
      wildcard: true,
    });
  }

  // Centralized domain error mapping
  function sendDomainError(reply: FastifyReply, err: unknown): FastifyReply {
    if (err instanceof IdempotencyConflictError) {
      return reply.code(409).send({ error: err.message, code: err.code });
    }
    if (err instanceof GuardRejectedError) {
      return reply.code(422).send({
        error: err.message,
        code: err.code,
        evaluation: err.evaluation,
      });
    }
    if (err instanceof McpSchemaMismatchError) {
      return reply.code(503).send({ error: err.message, code: 'SCHEMA_MISMATCH' });
    }
    if (err instanceof AuthRequiredError) {
      return reply.code(401).send({ error: err.message, code: err.code });
    }
    if (err instanceof RateLimitError) {
      return reply.code(429).send({ error: err.message, code: 'RATE_LIMITED' });
    }
    if (err instanceof OAuthFlowError) {
      return reply.code(err.statusCode).send({ error: err.message, code: err.code });
    }
    if (err instanceof ExecutionError) {
      return reply.code(err.statusCode).send({ error: err.message, code: err.code });
    }
    if (err instanceof McpToolError) {
      return reply.code(err.isDeterministicReject ? 422 : 502).send({
        error: err.message,
        code: 'BROKER_TOOL_ERROR',
      });
    }
    if (err instanceof z.ZodError) {
      return reply.code(400).send({
        error: 'Validation failed',
        code: 'VALIDATION_ERROR',
        issues: err.issues,
      });
    }
    return reply.code(500).send({
      error: err instanceof Error ? err.message : 'Internal server error',
      code: 'INTERNAL_ERROR',
    });
  }

  // -------------------------------------------------------------------------
  // Bootstrap, Session & OAuth 2.1 Routes
  // -------------------------------------------------------------------------

  app.get('/healthz', async (_req, reply) => {
    return reply.code(200).send({ ok: true, port: actualBoundPort });
  });

  const isDesktopApp = Boolean(opts.isDesktopApp);

  registerAuthRoutes(app, {
    oauthManager,
    mcpClient,
    executionEngine,
    equityExecutionEngine,
    triggerEngine,
    clock,
    isSimServer,
    keepLocalSessionOnBrokerLogout: isDesktopApp,
    allowLoopbackAutoSession,
    configuredPublicUrl,
    sessionCookieName: SESSION_COOKIE_NAME,
    initPersistence,
    consumeBootCode,
    createSessionAndSetCookie,
    computeCookieSecure,
    hasRemoteAccessToken,
    getRequestSession,
    normalizeHttpHost,
    buildSnapshot,
    refreshAll,
    broadcastToast,
    invalidateInFlightForLogout: () => {
      authSessionEpoch += 1;
      accountSwitchSeq += 1;
      (executionEngine as { abortAllActiveChases?: () => void }).abortAllActiveChases?.();
      equityExecutionEngine.abortAllActiveChases();
      if (activeChainLoadAbort) {
        activeChainLoadAbort.abort();
        activeChainLoadAbort = null;
      }
      if (chainPrefetchAbort) {
        chainPrefetchAbort.abort();
        chainPrefetchAbort = null;
      }
      validBootCodes.clear();
      safeUnlink(launchUrlFilePath);
      mcpClient.clearSessionState();
    },
    clearSessionsOnLogout: () => {
      sessions.clear();
      purgeSessionsOnDisk();
    },
    closeWsClientsAndClearCachesOnLogout: () => {
      if (!isDesktopApp) {
        // Close and clear all WebSocket clients (4001 signals auth loss so open tabs stay logged out)
        for (const sock of [...wsClients]) {
          try {
            sock.close(4001, 'Logged out');
          } catch {
            // ignore
          }
        }
        wsClients.clear();
      }

      // Clear ALL account, broker, quote, chain, chart, and enrichment caches
      accountDataCache.clear();
      accounts = [];
      activeAccountNumber = null;
      loadedPositionsAccountNumber = null;
      loadedEquityPositionsAccountNumber = null;
      userSelectedAccount = false;
      userSelectedAccountExplicitly = false;
      portfolio = null;
      portfolioSparkline = [];
      optionPositions = [];
      equityPositions = [];
      brokerOrders = [];
      equityOrders = [];
      activeChain = null;
      selectedChainSettlement = null;
      chainQuoteCursor = 0;
      heldQuoteCursor = 0;
      focusedOptionIds = [];
      quoteWarmInFlight.clear();
      lastPollSuccessMs = 0;
      lastQuotePollSuccessMs = 0;
      lastClosedBackgroundTickMs = 0;
      lastEquityPositionsPollMs = 0;
      lastOrdersPositionsPollMs = 0;
      quoteCache.clear();
      instrumentCache.clear();
      verifiedInstrumentIds.clear();
      underlyingQuotesCache.clear();
      underlyingQuoteAsOfCache.clear();
      equityQuoteCache.clear();
      chainMetaCache.clear();
      chainInstrumentsCache.clear();
      chainPrefetchInFlight.clear();
      priorCloseBackfilledKeys.clear();
      priorCloseBackfillInFlight.clear();
      chartCacheEpoch += 1;
      chartCandlesCache.clear();
      chartCandlesInFlight.clear();
      watchlistsEpoch += 1;
      clearEnrichmentCaches();
      if (isDesktopApp) {
        broadcastSnapshot();
      }
    },
    sendDomainError,
  });

  // -------------------------------------------------------------------------
  // Snapshot, Refresh, Account, Chain, Policy Routes
  // -------------------------------------------------------------------------

  app.get('/api/v1/snapshot', async (_req, reply) => {
    await initPersistence();
    return reply.code(200).send(buildSnapshot());
  });

  app.post('/api/v1/refresh', async (_req, reply) => {
    try {
      const prevPollSuccessMs = lastPollSuccessMs;
      const state = mcpClient.getTransportState();
      if (state === 'DEGRADED' || state === 'DISCONNECTED') {
        await initializeConnection();
      }
      const snap = await refreshAll(RequestLane.INTERACTIVE);
      // Clear serverWatchdogGap ONLY when refreshAll genuinely advanced lastPollSuccessMs
      if (lastPollSuccessMs > prevPollSuccessMs && mcpClient.getTransportState() === 'READY') {
        serverWatchdogGap = null;
        return reply.code(200).send(buildSnapshot());
      }
      return reply.code(200).send(snap);
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.post('/api/v1/account/select', async (req, reply) => {
    try {
      const body = z.object({ accountNumber: z.string().min(1).max(64) }).parse(req.body);
      if (!accounts.some((a) => a.accountNumber === body.accountNumber)) {
        return reply.code(404).send({ error: `Account ${body.accountNumber} not found`, code: 'ACCOUNT_NOT_FOUND' });
      }
      // Persist current account state before switching
      saveActiveAccountCache();

      activeAccountNumber = body.accountNumber;
      userSelectedAccount = true;
      userSelectedAccountExplicitly = true;
      const nowMs = clock.now();
      let mergedPrefs: Record<string, unknown> | null = null;
      try {
        mergedPrefs = ledger.mergeUiPreferences({ activeAccountNumber: body.accountNumber }, nowMs);
      } catch {
        // best-effort persistence
      }
      const switchSeq = ++accountSwitchSeq;

      switchActiveAccountInMemory(body.accountNumber);
      broadcastSnapshot();

      if (mergedPrefs) {
        try {
          await pgStore.set('ui_preferences', mergedPrefs, nowMs);
        } catch (pgErr) {
          app.log.warn(
            { err: pgErr instanceof Error ? pgErr.message : String(pgErr) },
            'PostgreSQL ui_preferences write failed; local SQLite preferences remain persisted',
          );
        }
      }

      // Run fast account-only sync (no 50-contract chain re-fetch!)
      // Transient upstream MCP error returns 200 with warning since switch already succeeded.
      try {
        const snap = await refreshAccountOnly(body.accountNumber, switchSeq, RequestLane.INTERACTIVE);
        if (switchSeq !== accountSwitchSeq) {
          return reply.code(200).send({ ok: true, snapshot: buildSnapshot() });
        }
        return reply.code(200).send({ ok: true, snapshot: snap });
      } catch (refreshErr) {
        const warning = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
        return reply.code(200).send({ ok: true, snapshot: buildSnapshot(), warning });
      }
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Market Data, Chain, Chart, L2 & Quote Routes
  // -------------------------------------------------------------------------

  registerMarketDataRoutes(app, {
    mcpClient,
    pgCandleCache,
    initPersistence,
    shutdownSignal: shutdownAbortController.signal,
    clock,
    isSimServer,
    ignoreMarketClosed: opts.ignoreMarketClosed ?? isSimServer,
    validSymbolRe: VALID_SYMBOL_RE,
    safeOptionIdRe: SAFE_OPTION_ID_RE,
    l2BookTtlMs: L2_BOOK_TTL_MS,
    optionCandlesTtlMs: OPTION_CANDLES_TTL_MS,
    maxConcurrentQuoteWarms: MAX_CONCURRENT_QUOTE_WARMS,
    chartCandlesCache,
    chartCandlesInFlight,
    underlyingQuotesCache,
    underlyingQuoteAsOfCache,
    equityQuoteCache,
    priceBookCache,
    priceBookInFlight,
    optionCandlesCache,
    optionCandlesInFlight,
    quoteCache,
    instrumentCache,
    quoteWarmInFlight,
    getSelectedChainSymbol: () => selectedChainSymbol,
    getSelectedStrikeRadius: () => selectedStrikeRadius,
    getChartCacheEpoch: () => chartCacheEpoch,
    getEnrichmentEpoch: () => enrichmentEpoch,
    getAuthSessionEpoch: () => authSessionEpoch,
    getIsClosing: () => isClosing,
    getFocusedOptionId: () => focusedOptionIds[0] ?? null,
    setFocusedOptionId: (optionId) => {
      setFocusedOptionIdsList(optionId ? [optionId] : []);
    },
    getFocusedOptionIds: () => [...focusedOptionIds],
    setFocusedOptionIds: (optionIds) => {
      setFocusedOptionIdsList(optionIds);
    },
    getOptionPositions: () => optionPositions,
    setOptionPositions: (positions) => {
      optionPositions = positions;
    },
    getActiveChain: () => activeChain,
    setActiveChain: (chain) => {
      activeChain = chain;
    },
    loadChain,
    setChartCandlesCacheEntry,
    setPriceBookCacheEntry,
    setOptionCandlesCacheEntry,
    upsertQuoteRaceSafe,
    mergeQuotesIntoOptionPositions,
    broadcastSnapshot,
    broadcastQuoteDelta,
    sendDomainError,
  });

  registerGexRoutes(app, {
    mcpClient,
    getCachedSpotSubCents: (symbol) => {
      const upper = symbol.trim().toUpperCase();
      const direct = underlyingQuotesCache.get(upper) ?? 0;
      if (direct > 0) return direct;
      const norm = resolveIndexQuoteSymbol(upper);
      return norm ? (underlyingQuotesCache.get(norm) ?? 0) : 0;
    },
    getActiveChain: () => activeChain,
    clock,
    sendDomainError,
  });

  registerUpdateRoutes(app, {
    isSimServer,
    clock,
  });

  registerWatchlistRoutes(app, {
    ledger,
    pgStore,
    mcpClient,
    clock,
    shutdownSignal: shutdownAbortController.signal,
    defaultWatchlistSymbols: DEFAULT_WATCHLIST_SYMBOLS,
    validSymbolRe: VALID_SYMBOL_RE,
    safeOptionIdRe: SAFE_OPTION_ID_RE,
    initPersistence,
    getMergedWatchlistSymbols,
    recordEquityQuotes,
    broadcastSnapshot,
    getOptionWatchlistIds: () => optionWatchlistIds,
    setOptionWatchlistIds: (next) => {
      optionWatchlistIds = next;
    },
    bumpWatchlistsEpochAndResetPoll: () => {
      watchlistsEpoch += 1;
      lastWatchlistsPollMs = 0;
    },
    sendDomainError,
  });

  registerPolicyRoutes(app, {
    ledger,
    pgStore,
    clock,
    initPersistence,
    getPortfolio: () => portfolio,
    broadcastSnapshot,
    sendDomainError,
  });

  // -------------------------------------------------------------------------
  // Persistent UI Preferences Routes
  // -------------------------------------------------------------------------

  registerPreferencesRoutes(app, {
    ledger,
    pgStore,
    clock,
    initPersistence,
    uiPreferencesPatchSchema: UiPreferencesPatchSchema,
    maxUiPreferencesBytes: MAX_UI_PREFERENCES_BYTES,
    sendDomainError,
  });

  // -------------------------------------------------------------------------
  // Order Execution & Audit Routes
  // -------------------------------------------------------------------------

  registerOrderRoutes(app, {
    ledger,
    executionEngine,
    equityExecutionEngine,
    triggerEngine,
    safeOptionIdRe: SAFE_OPTION_ID_RE,
    getActiveAccountNumber: () => activeAccountNumber,
    sendDomainError,
  });

  // -------------------------------------------------------------------------
  // Underlying Price Trigger & OCO Bracket Routes
  // -------------------------------------------------------------------------

  registerTriggerRoutes(app, {
    ledger,
    clock,
    triggerEngine,
    mcpClient,
    instrumentCache,
    underlyingQuotesCache,
    underlyingQuoteAsOfCache,
    maxArmedTriggersPerAccount: MAX_ARMED_TRIGGERS_PER_ACCOUNT,
    getActiveAccountNumber: () => activeAccountNumber,
    getOptionPositions: () => optionPositions,
    getQuote: (optionId) => stateProvider.getQuote(optionId),
    upsertQuoteRaceSafe,
    ensurePositionInstruments,
    recordEquityQuotes,
    sendDomainError,
  });

  // -------------------------------------------------------------------------
  // WebSocket /ws
  // -------------------------------------------------------------------------

  app.get('/ws', { websocket: true }, (socket) => {
    if (wsClients.size >= MAX_WS_CLIENTS) {
      try {
        socket.close(1008, 'Maximum WebSocket client limit reached');
      } catch {
        // ignore
      }
      return;
    }
    const wasEmpty = wsClients.size === 0;
    wsClients.add(socket);
    wsAlive.set(socket, true);
    hasEverHadWsClient = true;
    socket.on('pong', () => {
      wsAlive.set(socket, true);
    });
    let restoredPersistedAccount = false;
    if (wasEmpty) {
      const savedAcct = ledger.getUiPreferences().activeAccountNumber;
      if (
        typeof savedAcct === 'string' &&
        savedAcct.length > 0 &&
        savedAcct.length <= 64 &&
        savedAcct !== activeAccountNumber &&
        accounts.some((a) => a.accountNumber === savedAcct)
      ) {
        saveActiveAccountCache();
        activeAccountNumber = savedAcct;
        userSelectedAccount = true;
        switchActiveAccountInMemory(savedAcct);
        const switchSeq = ++accountSwitchSeq;
        restoredPersistedAccount = true;
        if (mcpClient.getTransportState() === 'READY') {
          void refreshAccountOnly(savedAcct, switchSeq, RequestLane.INTERACTIVE).catch(() => null);
        }
      }
    }
    // Send immediate snapshot on connect & reset delta refs so existing clients never miss pending updates
    resetBroadcastDeltaRefs();
    try {
      socket.send(JSON.stringify({ type: 'SNAPSHOT', data: buildSnapshot() } satisfies WsServerMessage));
    } catch {
      wsClients.delete(socket);
    }
    // If the server was idle while no tabs were open, trigger an immediate live refresh on reconnect
    if (
      !restoredPersistedAccount &&
      !opts.disableBackgroundPolling &&
      mcpClient.getTransportState() === 'READY' &&
      clock.now() - lastPollSuccessMs >= 2_000
    ) {
      void runFastBackgroundTick();
    }
    socket.on('close', () => {
      wsClients.delete(socket);
    });
    socket.on('error', () => {
      wsClients.delete(socket);
    });
  });

  // SPA fallback route when static build is present
  if (hasStaticSpa) {
    app.setNotFoundHandler((req, reply) => {
      const notFoundPath = (decodeRequestPath(req.url) ?? (req.url.split('?')[0] ?? '/')).toLowerCase();
      if (
        req.method === 'GET' &&
        !notFoundPath.startsWith('/api/') &&
        !notFoundPath.startsWith('/ws') &&
        !notFoundPath.startsWith('/oauth/') &&
        !notFoundPath.startsWith('/assets/')
      ) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not Found', code: 'NOT_FOUND' });
    });
  }
  }); // end queued app.register plugin

  // -------------------------------------------------------------------------
  // Background Polling & Heartbeat Timers
  // -------------------------------------------------------------------------

  let accountsRetryAttempts = 0;
  let nextAccountsRetryMs = 0;
  let pollTimer: TimerHandle | null = null;
  let triggerTimer: TimerHandle | null = null;
  let heartbeatTimer: TimerHandle | null = null;

  if (!opts.disableBackgroundPolling) {
    const pollMs = Math.max(1_200, opts.pollIntervalMs ?? 1_500);
    let lastServerWatchdogTickMs = clock.now();
    const serverWatchdogThresholdMs = Math.max(15_000, pollMs * 3);
    pollTimer = clock.setInterval(() => {
      const tickNowMs = clock.now();
      const tickElapsedMs = tickNowMs - lastServerWatchdogTickMs;
      lastServerWatchdogTickMs = tickNowMs;
      if (tickElapsedMs > serverWatchdogThresholdMs) {
        const armedCount = ledger
          .findArmedPriceTriggers()
          .filter((t) => !activeAccountNumber || t.accountNumber === activeAccountNumber).length;
        if (armedCount > 0) {
          serverWatchdogGap = {
            detectedAtMs: tickNowMs,
            gapSec: Math.max(1, Math.round(tickElapsedMs / 1000)),
            armedCount,
          };
          broadcastSnapshot();
        }
        // Automatically reconcile broker positions, orders & triggers right on wake/stall recovery.
        // Only clear serverWatchdogGap when refreshAll genuinely succeeded (lastPollSuccessMs advanced).
        if (mcpClient.getTransportState() === 'READY' && !reconnectInFlight) {
          const beforePollMs = lastPollSuccessMs;
          void refreshAll(RequestLane.URGENT_TRADING)
            .then(() => {
              if (lastPollSuccessMs > beforePollMs && mcpClient.getTransportState() === 'READY') {
                serverWatchdogGap = null;
                broadcastSnapshot();
              }
            })
            .catch(() => null);
        }
      }
      const state = mcpClient.getTransportState();
      if (
        state === 'READY' &&
        !reconnectInFlight &&
        (!activeAccountNumber || accounts.length === 0)
      ) {
        // Headless startup: transient getAccounts() failure left no accounts/active account; retry with backoff.
        if (!pollInFlight && clock.now() >= nextAccountsRetryMs) {
          void refreshAll(RequestLane.BACKGROUND)
            .then(() => {
              if (activeAccountNumber && accounts.length > 0) accountsRetryAttempts = 0;
              else throw new Error('accounts unavailable');
            })
            .catch(() => {
              accountsRetryAttempts += 1;
              nextAccountsRetryMs =
                clock.now() + Math.min(30_000, 2_000 * 2 ** Math.min(4, accountsRetryAttempts - 1));
            });
        }
      } else if (state === 'READY' && !reconnectInFlight) {
        void runFastBackgroundTick();
        // O(1) cached fast-path: skip reconciliation promises & SQLite scans when nothing is reconciling/triggered
        const hasReconciling = ledger.findReconcilingOrSubmittingOrders().length > 0;
        const hasTriggered = ledger.findTriggeredPriceTriggers().length > 0;
        if (hasReconciling || hasTriggered) {
          void Promise.allSettled([
            hasReconciling
              ? ((
                  executionEngine as { retryStuckReconcilingOrders?: () => Promise<void> }
                ).retryStuckReconcilingOrders?.() ?? Promise.resolve())
              : Promise.resolve(),
            hasReconciling
              ? equityExecutionEngine.retryStuckReconcilingOrders()
              : Promise.resolve(),
          ]).then(() => {
            if (hasTriggered) {
              try {
                triggerEngine.reconcileOnStartup();
              } catch {
                // Best-effort trigger startup reconciliation
              }
            }
          });
        }
      } else if (state === 'DEGRADED' && !reconnectInFlight && clock.now() >= nextDegradedReconnectMs) {
        void initializeConnection().catch((err) => {
          if (!isClosing) {
            degradedReconnectAttempts += 1;
            const delayMs = Math.min(30_000, 5_000 * 2 ** Math.min(3, degradedReconnectAttempts - 1));
            nextDegradedReconnectMs = clock.now() + delayMs;
            app.log.warn(
              { err: err instanceof Error ? err.message : String(err) },
              'Background DEGRADED reconnect failed; backing off',
            );
          }
        });
      }
    }, pollMs);

    triggerTimer = clock.setInterval(() => {
      void runFastTriggerQuoteTick().catch((err) => {
        if (!isClosing) {
          app.log.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'Unhandled error in fast trigger quote tick',
          );
        }
      });
    }, 500);

    heartbeatTimer = clock.setInterval(() => {
      for (const sock of [...wsClients]) {
        if (sock.readyState !== 1) {
          wsClients.delete(sock);
          continue;
        }
        if (wsAlive.get(sock) === false) {
          wsClients.delete(sock);
          try {
            if (typeof sock.terminate === 'function') sock.terminate();
            else sock.close(1001, 'Heartbeat timeout');
          } catch {
            // ignore
          }
          continue;
        }
        if (typeof sock.ping === 'function') {
          wsAlive.set(sock, false);
          try {
            sock.ping();
          } catch {
            wsClients.delete(sock);
          }
        }
      }
      broadcastWs({ type: 'HEARTBEAT', serverNowMs: clock.now() });
    }, 15_000);
  }

  async function listen(portOverride?: number): Promise<{
    host: string;
    port: number;
    url: string;
    bootstrapUrl: string;
  }> {
    const targetPort = portOverride ?? configuredPort;
    const listenOpts: FastifyListenOptions = { host, port: targetPort, exclusive: true };
    await app.listen(listenOpts);
    const addr = app.server.address();
    if (addr && typeof addr === 'object') {
      actualBoundPort = addr.port;
    } else {
      actualBoundPort = targetPort;
    }
    const url = `http://${host}:${actualBoundPort}`;
    // Keep OAuth callback redirectUri in sync if desktop fell back from preferredPort to ephemeral port 0
    if (!opts.publicUrl && !opts.redirectUri?.startsWith('https://') && actualBoundPort !== configuredPort) {
      oauthManager.setRedirectUri(`${url}/oauth/callback`);
    }
    return {
      host,
      port: actualBoundPort,
      url,
      bootstrapUrl: `${url}/#code=${initialBootCode}`,
    };
  }

  async function close(): Promise<void> {
    isClosing = true;
    authSessionEpoch += 1;
    enrichmentEpoch += 1;
    chartCacheEpoch += 1;
    safeUnlink(launchUrlFilePath);
    (executionEngine as { abortAllActiveChases?: () => void }).abortAllActiveChases?.();
    if (activeChainLoadAbort) {
      activeChainLoadAbort.abort();
      activeChainLoadAbort = null;
    }
    if (chainPrefetchAbort) {
      chainPrefetchAbort.abort();
      chainPrefetchAbort = null;
    }
    if (!shutdownAbortController.signal.aborted) {
      shutdownAbortController.abort();
    }
    if (pollTimer) {
      pollTimer.cancel();
      pollTimer = null;
    }
    if (triggerTimer) {
      triggerTimer.cancel();
      triggerTimer = null;
    }
    if (heartbeatTimer) {
      heartbeatTimer.cancel();
      heartbeatTimer = null;
    }
    equityExecutionEngine.close();
    for (const sock of [...wsClients]) {
      try {
        sock.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
    }
    wsClients.clear();
    rateGovernor.dispose();
    try {
      await mcpClient.disconnect();
    } finally {
      try {
        await app.close();
      } finally {
        if (reconnectInFlight) {
          try {
            await reconnectInFlight;
          } catch {
            // ignore shutdown reconnect errors
          }
        }
        if (refreshAfterTradeInFlight) {
          try {
            await refreshAfterTradeInFlight;
          } catch {
            // ignore shutdown post-trade refresh errors
          }
        }
        if (persistenceInitPromise) {
          try {
            await persistenceInitPromise;
          } catch {
            // ignore shutdown hydration errors
          }
        }
        ledger.close();
      }
    }
  }

  return {
    app,
    ledger,
    pgStore,
    tokenStore,
    oauthManager,
    rateGovernor,
    mcpClient,
    executionEngine,
    equityExecutionEngine,
    triggerEngine,
    getInitialBootCode: () => initialBootCode,
    issueBootCode: () => {
      pruneExpiredBootCodes();
      const code = randomBytes(24).toString('base64url');
      validBootCodes.set(code, clock.now() + BOOT_CODE_TTL_MS);
      return code;
    },
    initPersistence,
    initializeConnection,
    refreshAll,
    buildSnapshot,
    listen,
    close,
  };
}
