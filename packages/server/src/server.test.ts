import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeRobinhoodMcpServer } from '@better-robinhood/fake-mcp';
import Fastify from 'fastify';
import {
  applyActiveChainOptionQuotesPure,
  createApp,
  isOptionQuoteDataEqual,
  SESSION_COOKIE_NAME,
} from './api/createApp.js';
import {
  isMarketOpenForChartBounds,
  isTodayRthEntryFresh,
  registerMarketDataRoutes,
} from './api/routes/marketDataRoutes.js';
import { AuthRequiredError, OAuthManager } from './auth/oauthManager.js';
import {
  EncryptedFileTokenStore,
  InMemoryTokenStore,
  KeychainTokenStore,
  TemporaryTokenStoreError,
  type KeyringEntryLike,
  type StoredTokenBundle,
  type TokenStore,
} from './auth/tokenStore.js';
import { FakeClock } from './clock.js';
import { evaluateOrderGuards } from './execution/guardrails.js';
import { SqliteLedger, sanitizeAuditPayload } from './ledger/sqliteLedger.js';
import {
  computeHistoricalStartIso,
  getEquityHistoryAnchorEndMs,
  getMaxSafeEquityLookbackMs,
  McpToolError,
  OfficialRobinhoodMcpClient,
  normalizeAccount,
  normalizeBrokerOrder,
  normalizeOptionPosition,
  normalizeOptionQuote,
} from './mcp/officialMcpClient.js';
import {
  ChartsCandlesResponseSchema,
  DEFAULT_RISK_POLICY,
  getMarketSessionStatus,
  resolveIndexQuoteSymbol,
  stepPriceByTicks,
  tryParseDecimalToSubCents,
} from '@better-robinhood/shared';
import { RateGovernor, RateLimitError, RequestLane } from './mcp/rateGovernor.js';
import {
  getEffectiveTargetHistoryStartSec,
  getHistoryAnchorEndMs,
  getHistoryChunkPlan,
  getMaxReturnedBars,
  getTargetHistoryStartSec,
  INTERVAL_STEP_SEC,
  mergeCandleBars,
  PgCandleCache,
} from './storage/pgCandleCache.js';
import { PgSettingsStore } from './storage/pgSettingsStore.js';

const tempDirs: string[] = [];
const stopCallbacks: Array<() => Promise<void>> = [];

async function settleWithFakeClock<T>(
  clock: FakeClock,
  promise: Promise<T>,
  stepMs = 50,
  maxWallMs = 15_000,
): Promise<T> {
  let done = false;
  let val!: T;
  let err: unknown;
  let failed = false;
  promise.then(
    (v) => {
      val = v;
      done = true;
    },
    (e) => {
      err = e;
      failed = true;
      done = true;
    },
  );
  const deadlineMs = performance.now() + maxWallMs;
  while (!done) {
    await new Promise<void>((r) => setImmediate(r));
    if (!done && clock.pendingCount() > 0) {
      await clock.advance(stepMs);
    }
    if (!done && performance.now() > deadlineMs) {
      throw new Error(`settleWithFakeClock exceeded ${maxWallMs}ms wall-clock budget`);
    }
  }
  if (failed) throw err;
  return val;
}

afterEach(async () => {
  while (stopCallbacks.length > 0) {
    const fn = stopCallbacks.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('TokenStore, OAuthManager, RateGovernor, Ledger, MCP Client, and Fastify BFF', () => {
  it('EncryptedFileTokenStore encrypts atomically with 0600 permissions and loads cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rh-token-test-'));
    tempDirs.push(dir);
    const store = new EncryptedFileTokenStore({ dataDir: dir });

    expect(await store.load()).toBeNull();
    await store.save({
      accessToken: 'secret-access-token',
      refreshToken: 'secret-refresh-token',
      expiresAtMs: 1_800_000_000_000,
      clientId: 'client-123',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: 'http://127.0.0.1:41999',
    });

    const loaded = await store.load();
    expect(loaded?.accessToken).toBe('secret-access-token');
    expect(loaded?.refreshToken).toBe('secret-refresh-token');

    const fileStat = statSync(store.filePath);
    expect(fileStat.size).toBeGreaterThan(0);
    if (process.platform !== 'win32') {
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it('OAuthManager completes DCR + PKCE S256 and enforces single-flight RefreshMutex under 10 concurrent 401s', async () => {
    const sim = new FakeRobinhoodMcpServer({ port: 0 });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore();
    const authRequiredReasons: string[] = [];
    const oauth = new OAuthManager({
      mcpUrl: addr.mcpUrl,
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      onAuthRequired: (r) => authRequiredReasons.push(r),
    });

    const { authorizeUrl, state } = await oauth.startAuth();
    // Follow FakeRobinhoodMcpServer's /oauth/authorize redirect without auto-following
    const authRes = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(authRes.status).toBe(302);
    const location = new URL(authRes.headers.get('location')!);
    const code = location.searchParams.get('code')!;
    expect(location.searchParams.get('state')).toBe(state);

    const status = await oauth.handleCallback(code, state);
    expect(status.authenticated).toBe(true);

    // Replaying the same state must fail (single-use)
    await expect(oauth.handleCallback(code, state)).rejects.toThrow(/Invalid or already-consumed/);

    const firstToken = await oauth.getValidAccessToken();
    // Fire 10 concurrent forced refreshes simulating 10 simultaneous 401s!
    const refreshedTokens = await Promise.all(
      Array.from({ length: 10 }, () =>
        oauth.getValidAccessToken({ forceRefresh: true, failedToken: firstToken }),
      ),
    );
    // Every caller gets the exact same rotated access token
    expect(new Set(refreshedTokens).size).toBe(1);
    expect(refreshedTokens[0]).not.toBe(firstToken);

    // Verify broker saw EXACTLY ONE refresh request (no single-use refresh token reuse!)
    const statsRes = await fetch(`${addr.baseUrl}/sim/stats`);
    const stats = (await statsRes.json()) as { refreshCount: number };
    expect(stats.refreshCount).toBe(1);

    // Corrupt refresh token to trigger invalid_grant -> immediate token clear & AUTH_REQUIRED
    const cur = (await tokenStore.load())!;
    await tokenStore.save({ ...cur, refreshToken: 'bad-revoked-refresh-token' });
    // Create fresh OAuthManager reading the corrupted store
    const oauth2 = new OAuthManager({
      mcpUrl: addr.mcpUrl,
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      onAuthRequired: (r) => authRequiredReasons.push(r),
    });
    await expect(
      oauth2.getValidAccessToken({ forceRefresh: true, failedToken: cur.accessToken }),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    expect(await tokenStore.load()).toBeNull();
    expect(authRequiredReasons).toContain('invalid_grant');
  });

  it('RateGovernor enforces Lane 0 preemption, <=1.6 req/s background budget, coalescing, and 5s pause with Lane 0 retry', async () => {
    const clock = new FakeClock(1_776_000_000_000);
    const gov = new RateGovernor({ clock, totalBurst: 5, totalRatePerSec: 3.0, backgroundBurst: 2, backgroundRatePerSec: 1.6 });

    // Coalescing identical reads
    let readCount = 0;
    const [r1, r2, r3] = await Promise.all([
      gov.schedule({ lane: RequestLane.BACKGROUND, coalesceKey: 'q:spy' }, async () => {
        readCount += 1;
        return 'ok';
      }),
      gov.schedule({ lane: RequestLane.BACKGROUND, coalesceKey: 'q:spy' }, async () => {
        readCount += 1;
        return 'ok';
      }),
      gov.schedule({ lane: RequestLane.INTERACTIVE, coalesceKey: 'q:spy' }, async () => {
        readCount += 1;
        return 'ok';
      }),
    ]);
    expect([r1, r2, r3]).toEqual(['ok', 'ok', 'ok']);
    expect(readCount).toBe(1);

    // Rate-limit signal pauses Lanes 1 & 2 for 5s, while Lane 0 retries idempotent cancel immediately!
    let cancelAttempts = 0;
    let bgRan = false;

    const cancelPromise = gov.schedule(
      { lane: RequestLane.URGENT_TRADING, retryOnRateLimit: true },
      async () => {
        cancelAttempts += 1;
        if (cancelAttempts === 1) {
          throw new RateLimitError('429', { source: 'http_429' });
        }
        return 'cancelled';
      },
    );

    await clock.advance(300); // > 250ms first retry backoff
    expect(await cancelPromise).toBe('cancelled');
    expect(cancelAttempts).toBe(2);
    expect(gov.getRateLimitedUntilMs()).not.toBeNull();

    const bgPromise = gov.schedule({ lane: RequestLane.BACKGROUND }, async () => {
      bgRan = true;
      return 'bg-done';
    });

    await clock.advance(4_000); // still inside 5s background pause
    expect(bgRan).toBe(false);

    await clock.advance(1_500); // past 5s pause
    expect(await bgPromise).toBe('bg-done');
    expect(bgRan).toBe(true);

    gov.dispose();
  });

  it('SqliteLedger redacts secrets in audit_events and supports BEGIN IMMEDIATE', () => {
    const ledger = new SqliteLedger(':memory:');
    stopCallbacks.push(async () => ledger.close());

    const sanitized = sanitizeAuditPayload({
      accessToken: 'tok-123',
      nested: { code_verifier: 'ver-456', auth: 'Bearer xyz999', safe: 'ok' },
    }) as Record<string, unknown>;
    expect(sanitized.accessToken).toBe('[REDACTED]');
    expect((sanitized.nested as Record<string, unknown>).code_verifier).toBe('[REDACTED]');
    expect((sanitized.nested as Record<string, unknown>).auth).toBe('[REDACTED_BEARER]');
    expect((sanitized.nested as Record<string, unknown>).safe).toBe('ok');

    const ev = ledger.appendAuditEvent({
      tsMs: 1_776_000_000_000,
      eventType: 'TEST_EVENT',
      correlationId: 'corr-1',
      payload: { refresh_token: 'secret', symbol: 'SPY' },
    });
    expect(ev.payload.refresh_token).toBe('[REDACTED]');
    expect(ev.payload.symbol).toBe('SPY');
  });

  it('OfficialRobinhoodMcpClient handles >20 quote chunking, negative short average_price, multi-leg orders, 404 session expiry, and fail-closed SchemaGuard', async () => {
    const sim = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'test-token' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'test-token',
      refreshToken: null,
      expiresAtMs: Date.now() + 3_600_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const oauth = new OAuthManager({
      mcpUrl: addr.mcpUrl,
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
    });
    const gov = new RateGovernor({ totalBurst: 30, totalRatePerSec: 30, backgroundBurst: 20, backgroundRatePerSec: 1.6 });
    stopCallbacks.push(async () => gov.dispose());

    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: addr.mcpUrl,
      oauthManager: oauth,
      rateGovernor: gov,
    });
    stopCallbacks.push(() => client.disconnect());

    const schema = await client.connect();
    expect(schema.valid).toBe(true);
    expect(client.getTransportState()).toBe('READY');

    // Verify short position negative 100x average_price -> positive per-share SubCents + short
    const accounts = await client.getAccounts();
    const acct = accounts.find((a) => a.agenticAllowed)!;
    const positions = await client.getOptionPositions(acct.accountNumber, RequestLane.URGENT_TRADING);
    const shortPos = positions.find((p) => p.positionType === 'short');
    expect(shortPos).toBeDefined();
    expect(shortPos?.averageCostPerShareSubCents).toBeGreaterThan(0);

    // Verify multi-leg broker order parses cleanly with isMultiLeg = true
    const orders = await client.getOptionOrders(acct.accountNumber, RequestLane.URGENT_TRADING);
    const multiLeg = orders.find((o) => o.isMultiLeg);
    expect(multiLeg).toBeDefined();
    expect(multiLeg?.legs.length).toBeGreaterThan(1);

    // Verify >20 quote IDs chunk cleanly (no closes_error; priorCloseSubCents present)
    const chain = await client.getOptionChains('SPY', RequestLane.URGENT_TRADING);
    const insts = await client.getOptionInstruments(
      { symbol: 'SPY', chainId: chain?.chainId, expirationDate: chain?.expirations[0]! },
      RequestLane.URGENT_TRADING,
    );
    expect(insts.length).toBeGreaterThan(20);
    const quotes = await client.getOptionQuotes(
      insts.map((i) => i.optionId),
      RequestLane.URGENT_TRADING,
    );
    expect(quotes.size).toBe(insts.length);
    for (const q of quotes.values()) {
      expect(q.priorCloseSubCents).toBeGreaterThan(0);
    }

    // Verify HTTP 404 session expiry triggers automatic session re-init & succeeds transparently!
    const oldSessionId = client.getSessionId();
    sim.invalidateSessions();
    const after404Accounts = await client.getAccounts(RequestLane.URGENT_TRADING);
    expect(after404Accounts.length).toBeGreaterThan(0);
    expect(client.getSessionId()).not.toBe(oldSessionId);

    // Verify SchemaGuard fails closed on schema drift
    sim.mutateToolSchema('place_option_order', (s) => {
      delete s.inputSchema.properties.price;
    });
    const driftRes = await client.reconnect();
    expect(driftRes.valid).toBe(false);
    expect(client.getTransportState()).toBe('SCHEMA_MISMATCH');
  });

  it('Fastify BFF enforces Host/Origin/Sec-Fetch-Site/CSRF security, reload-safe session, idempotency, reconcile, and flatten', async () => {
    const fixedNow = Date.UTC(2026, 11, 17, 16, 0, 0);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: fixedNow, devBypassToken: 'sim-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'sim-tok',
      refreshToken: null,
      expiresAtMs: fixedNow + 3_600_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(fixedNow);

    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());

    // 1. Security checks: bad Host, bad Origin, cross-site Sec-Fetch-Site, missing session
    const badHost = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: 'evil.example.com' },
    });
    expect(badHost.statusCode).toBe(403);

    const badOrigin = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: '127.0.0.1:41973', origin: 'https://evil.example.com' },
    });
    expect(badOrigin.statusCode).toBe(403);

    const crossSite = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/snapshot',
      headers: { host: '127.0.0.1:41973', 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.statusCode).toBe(403);

    const noSession = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/snapshot',
      headers: { host: '127.0.0.1:41973' },
    });
    expect(noSession.statusCode).toBe(401);

    // 2. Bootstrap one-time code -> sets HttpOnly SameSite=Strict cookie + returns csrfToken
    const bootCode = ctx.getInitialBootCode();
    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: bootCode },
    });
    expect(bootRes.statusCode).toBe(200);
    const bootJson = bootRes.json() as { authenticated: boolean; csrfToken: string };
    expect(bootJson.authenticated).toBe(true);
    const setCookie = bootRes.headers['set-cookie'];
    const cookieStr = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie);
    expect(cookieStr).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(cookieStr).toMatch(/HttpOnly/i);
    expect(cookieStr).toMatch(/SameSite=Strict/i);
    const sessionCookie = cookieStr.split(';')[0]!;

    // Single-use boot code replay fails
    const replayBoot = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: bootCode },
    });
    expect(replayBoot.statusCode).toBe(401);

    // Reload-safe GET /api/v1/session re-issues csrfToken cleanly
    const reloadRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: '127.0.0.1:41973', cookie: sessionCookie },
    });
    expect(reloadRes.statusCode).toBe(200);
    const reloadJson = reloadRes.json() as { authenticated: boolean; csrfToken: string };
    expect(reloadJson.authenticated).toBe(true);
    expect(reloadJson.csrfToken).toBe(bootJson.csrfToken);

    // Missing CSRF header on mutation -> 403
    const missingCsrf = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/policy',
      headers: { host: '127.0.0.1:41973', cookie: sessionCookie },
      payload: { mode: 'LIVE' },
    });
    expect(missingCsrf.statusCode).toBe(403);

    const authHeaders = {
      host: '127.0.0.1:41973',
      cookie: sessionCookie,
      'x-csrf-token': bootJson.csrfToken,
    };

    // Switch to LIVE mode
    const liveRes = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/policy',
      headers: authHeaders,
      payload: { mode: 'LIVE' },
    });
    expect(liveRes.statusCode).toBe(200);

    // 3. Submit BTO order + verify write-ahead idempotency (200 replay, 409 mismatch)
    const snap = ctx.buildSnapshot();
    const activeAcct = snap.activeAccountNumber!;
    const callQuote = snap.activeChain?.strikes.find((s) => s.call !== null)?.call!;
    const refId = randomUUID();
    const intent = {
      accountNumber: activeAcct,
      optionId: callQuote.optionId,
      symbol: callQuote.symbol,
      strikeSubCents: callQuote.strikeSubCents,
      expirationDate: callQuote.expirationDate,
      optionType: callQuote.optionType,
      action: 'BTO' as const,
      quantity: 1,
      limitPriceSubCents: callQuote.bidSubCents > 0 ? callQuote.bidSubCents : callQuote.markSubCents,
      timeInForce: 'gfd' as const,
      marketHours: 'regular_hours' as const,
      skipBrokerReview: true,
      ack0dte: true,
      ackWideSpread: true,
      ackCollarOverride: false,
    };

    const submit1 = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: { refId, intent },
      }),
    );
    expect(submit1.statusCode).toBe(201);
    const submit1Json = submit1.json() as { order: { id: string; brokerOrderId: string }; idempotentReplay: boolean };
    expect(submit1Json.idempotentReplay).toBe(false);
    expect(submit1Json.order.brokerOrderId).toBeTruthy();

    // Exact replay -> 200 idempotentReplay = true
    const submitReplay = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: { refId, intent },
      }),
    );
    expect(submitReplay.statusCode).toBe(200);
    expect((submitReplay.json() as { idempotentReplay: boolean }).idempotentReplay).toBe(true);

    // Same refId with mutated payload -> 409 conflict
    const submitConflict = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: { refId, intent: { ...intent, quantity: 2 } },
      }),
    );
    expect(submitConflict.statusCode).toBe(409);

    // 4. Flatten a held long position and verify STC order placed
    const longPos = ctx.buildSnapshot().optionPositions.find((p) => p.positionType === 'long');
    expect(longPos).toBeDefined();
    const flattenRes = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/flatten',
        headers: authHeaders,
        payload: {
          accountNumber: activeAcct,
          optionId: longPos?.optionId,
          aggressionTicks: 1,
        },
      }),
    );
    expect(flattenRes.statusCode).toBe(200);
    const flattenJson = flattenRes.json() as { ok: boolean; qtyClosed: number; order?: { action: string } };
    expect(flattenJson.ok).toBe(true);
    expect(flattenJson.qtyClosed).toBeGreaterThan(0);
    expect(flattenJson.order?.action).toBe('STC');
  });

  it('hardening regressions: C1 Upgrade CSRF bypass rejected, C2 closing walkOrder succeeds & preserves order on collar reject, C3 optimistic post-ACK blocks double-close, H1/H11/M5 normalizers & first-run auth', async () => {
    // H11: fail-closed agentic_allowed, option URL UUID extraction, safe decimal parsing
    expect(normalizeAccount({ account_number: 'A1' })?.agenticAllowed).toBe(false);
    expect(normalizeAccount({ account_number: 'A1', agentic_allowed: 'false' })?.agenticAllowed).toBe(false);
    expect(normalizeAccount({ account_number: 'A1', agentic_allowed: 'true' })?.agenticAllowed).toBe(true);
    const uuid = 'a1b2c3d4-e5f6-4789-abcd-ef0123456789';
    const parsedUrlPos = normalizeOptionPosition(
      {
        id: 'pos-row-1',
        option: `https://api.robinhood.com/options/instruments/${uuid}/`,
        chain_symbol: 'SPY',
        quantity: '2.0000',
        average_price: 'N/A',
      },
      'A1',
      Date.now(),
    );
    expect(parsedUrlPos?.optionId).toBe(uuid);
    expect(parsedUrlPos?.averageCostPerShareSubCents).toBe(0);
    expect(tryParseDecimalToSubCents('N/A', 0)).toBe(0);
    expect(tryParseDecimalToSubCents('--', 0)).toBe(0);
    expect(tryParseDecimalToSubCents(Number.NaN, 0)).toBe(0);
    expect(tryParseDecimalToSubCents('1.25e-1', 0)).toBe(1250);

    // M5: initializeConnection without tokens transitions to AUTH_REQUIRED
    const unauthCtx = createApp({
      port: 0,
      mcpUrl: 'http://127.0.0.1:1/mcp/trading',
      dbPath: ':memory:',
      tokenStore: new InMemoryTokenStore(),
      staticDir: null,
      disableBackgroundPolling: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => unauthCtx.close());
    await unauthCtx.initializeConnection();
    expect(unauthCtx.mcpClient.getTransportState()).toBe('AUTH_REQUIRED');

    // Boot simulated server + BFF for C1, C2, C3, H1 end-to-end checks
    const sim = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'hardening-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'hardening-tok',
      refreshToken: null,
      expiresAtMs: Date.now() + 3_600_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(Date.now());
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());
    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());
    await clock.advance(1_700);
    // H1: market option orders capability detected from FakeRobinhoodMcpServer schema
    expect(ctx.mcpClient.getCapabilities()?.hasMarketOptionOrders).toBe(true);

    // Bootstrap session
    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    const bootJson = bootRes.json() as { csrfToken: string };
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;

    // C1: CSRF bypass via `Upgrade: websocket` on /api/v1/* MUST be rejected with 403 UPGRADE_NOT_ALLOWED!
    const upgradeBypass = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/policy',
      headers: {
        host: '127.0.0.1:41973',
        cookie: sessionCookie,
        upgrade: 'websocket',
      },
      payload: { mode: 'LIVE' },
    });
    expect(upgradeBypass.statusCode).toBe(403);
    expect((upgradeBypass.json() as { code: string }).code).toBe('UPGRADE_NOT_ALLOWED');
    expect(ctx.ledger.getRiskPolicy().mode).toBe('READ_ONLY');

    const authHeaders = {
      host: '127.0.0.1:41973',
      cookie: sessionCookie,
      'x-csrf-token': bootJson.csrfToken,
    };
    const liveRes = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/policy',
      headers: authHeaders,
      payload: { mode: 'LIVE' },
    });
    expect(liveRes.statusCode).toBe(200);

    // Pick held long QQQ 520P (qty=4, 0 working close orders) to test C3 & C2 end-to-end
    const snap = ctx.buildSnapshot();
    const activeAcct = snap.activeAccountNumber!;
    const qqqPos = snap.optionPositions.find((p) => p.symbol === 'QQQ' && p.positionType === 'long')!;
    expect(qqqPos).toBeDefined();
    const restingSellPx = stepPriceByTicks(qqqPos.askSubCents, 5, qqqPos.minTicks);

    // Submit resting STC for ALL 4 contracts (encumbered=4, availableQty becomes 0 synchronously via C3!)
    const stcIntent = {
      accountNumber: activeAcct,
      optionId: qqqPos.optionId,
      symbol: qqqPos.symbol,
      strikeSubCents: qqqPos.strikeSubCents,
      expirationDate: qqqPos.expirationDate,
      optionType: qqqPos.optionType,
      action: 'STC' as const,
      quantity: qqqPos.quantity,
      limitPriceSubCents: restingSellPx,
      timeInForce: 'gfd' as const,
      marketHours: 'regular_hours' as const,
      skipBrokerReview: true,
      ack0dte: true,
      ackWideSpread: true,
      ackCollarOverride: false,
    };

    const stc1 = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: { refId: randomUUID(), intent: stcIntent },
      }),
    );
    expect(stc1.statusCode).toBe(201);
    const stc1Order = (stc1.json() as { order: { brokerOrderId: string; state: string } }).order;
    expect(stc1Order.state).toBe('ACCEPTED_WORKING');

    // C3: Immediate second STC before async refresh MUST be blocked with EXCEEDS_AVAILABLE_LONG_QTY!
    const stcDouble = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: { refId: randomUUID(), intent: { ...stcIntent, quantity: 1 } },
      }),
    );
    expect(stcDouble.statusCode).toBe(422);
    expect(
      (stcDouble.json() as { evaluation: { checks: Array<{ code: string }> } }).evaluation.checks.some(
        (c) => c.code === 'EXCEEDS_AVAILABLE_LONG_QTY',
      ),
    ).toBe(true);

    // C2 Part 1: Adverse collar-breaching walkOrder (selling far below bid) MUST be rejected BEFORE cancelling resting broker order!
    const wayTooLowPx = Math.max(
      qqqPos.minTicks.belowTickSubCents,
      stepPriceByTicks(Math.max(qqqPos.minTicks.belowTickSubCents, Math.floor(qqqPos.bidSubCents * 0.25)), 0, qqqPos.minTicks),
    );
    const badWalk = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/walk',
        headers: authHeaders,
        payload: {
          brokerOrderId: stc1Order.brokerOrderId,
          newLimitPriceSubCents: wayTooLowPx,
          ackCollarOverride: false,
        },
      }),
    );
    expect(badWalk.statusCode).toBe(422);
    // Resting broker order MUST still be confirmed & intact!
    expect(sim.getSeedBrokerState().orders.get(stc1Order.brokerOrderId)?.state).toBe('confirmed');

    // C2 Part 2: Valid walkOrder on the 100%-encumbered STC 4x order MUST succeed without EXCEEDS_AVAILABLE_LONG_QTY!
    const walkedPx = stepPriceByTicks(restingSellPx, -1, qqqPos.minTicks);
    await clock.advance(2_000);
    const goodWalk = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/walk',
        headers: authHeaders,
        payload: {
          brokerOrderId: stc1Order.brokerOrderId,
          newLimitPriceSubCents: walkedPx,
          ackCollarOverride: false,
        },
      }),
    );
    expect(goodWalk.statusCode).toBe(200);
    const walkJson = goodWalk.json() as {
      ok: boolean;
      aborted: boolean;
      order?: { brokerOrderId: string; limitPriceSubCents: number; state: string };
    };
    expect(walkJson.ok).toBe(true);
    expect(walkJson.aborted).toBe(false);
    expect(walkJson.order?.limitPriceSubCents).toBe(walkedPx);
    expect(walkJson.order?.state).toBe('ACCEPTED_WORKING');
  });

  it('GET /api/v1/charts/candles rejects unauthenticated (401), batches multiple symbols in 1 MCP call, caches partially, deduplicates single-flight, and merges newer live spot', async () => {
    const fixedNow = Date.UTC(2026, 11, 14, 17, 30);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: fixedNow, devBypassToken: 'chart-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'chart-tok',
      refreshToken: null,
      expiresAtMs: fixedNow + 3_600_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(fixedNow);
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());
    expect(ctx.mcpClient.getCapabilities()?.hasEquityHistoricals).toBe(true);

    // 1. Unauthenticated request MUST be rejected with 401
    const unauthRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/charts/candles?symbols=SPY,QQQ',
      headers: { host: '127.0.0.1:41973' },
    });
    expect(unauthRes.statusCode).toBe(401);

    // Bootstrap authenticated session
    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    expect(bootRes.statusCode).toBe(200);
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const headers = { host: '127.0.0.1:41973', cookie: sessionCookie };

    // Invalid interval -> 400 VALIDATION_ERROR
    const badInterval = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/charts/candles?symbols=SPY&interval=2minute',
      headers,
    });
    expect(badInterval.statusCode).toBe(400);

    sim.clearCallLog();

    // 2. Concurrent single-flight requests for the same 4 symbols -> ONLY 1 batch MCP call!
    const [res1, res2] = await settleClock(
      Promise.all([
        ctx.app.inject({
          method: 'GET',
          url: '/api/v1/charts/candles?symbols=spy,QQQ,NVDA,TSLA,SPY&interval=5minute&bounds=regular',
          headers,
        }),
        ctx.app.inject({
          method: 'GET',
          url: '/api/v1/charts/candles?symbols=SPY,QQQ,NVDA,TSLA&interval=5minute&bounds=regular',
          headers,
        }),
      ]),
    );
    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);

    const parsed = ChartsCandlesResponseSchema.parse(res1.json());
    expect(parsed.ok).toBe(true);
    expect(parsed.interval).toBe('5minute');
    expect(parsed.bounds).toBe('regular');
    expect(Object.keys(parsed.charts).sort()).toEqual(['NVDA', 'QQQ', 'SPY', 'TSLA']);

    // Verify strictly ascending unique timestamps and valid OHLCV on every symbol
    for (const sym of ['SPY', 'QQQ', 'NVDA', 'TSLA']) {
      const series = parsed.charts[sym]!;
      expect(series.bars.length).toBeGreaterThanOrEqual(80);
      expect(series.bars.length).toBeLessThanOrEqual(240);
      for (let i = 1; i < series.bars.length; i++) {
        expect(series.bars[i]?.timeSec).toBeGreaterThan(series.bars[i - 1]?.timeSec);
      }
      for (const bar of series.bars) {
        expect(bar.high).toBeGreaterThanOrEqual(Math.max(bar.open, bar.close));
        expect(bar.low).toBeLessThanOrEqual(Math.min(bar.open, bar.close));
      }
    }

    const histCallsAfterBatch = sim.getCallLog().filter((c) => c.toolName === 'get_equity_historicals');
    expect(histCallsAfterBatch).toHaveLength(1);
    expect([...((histCallsAfterBatch[0]?.args.symbols as string[] | undefined) ?? [])].sort()).toEqual(['NVDA', 'QQQ', 'SPY', 'TSLA']);

    // 3. Warm cache hit within TTL -> 0 additional MCP calls
    await clock.advance(5_000);
    const warmRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/charts/candles?symbols=SPY,QQQ&interval=5minute&bounds=regular',
      headers,
    });
    expect(warmRes.statusCode).toBe(200);
    expect(sim.getCallLog().filter((c) => c.toolName === 'get_equity_historicals')).toHaveLength(1);

    // 4. Partial cache hit (3 fresh + 1 missing AAPL) -> ONLY fetches AAPL!
    const partialRes = await settleClock(
      ctx.app.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=SPY,QQQ,NVDA,AAPL&interval=5minute&bounds=regular',
        headers,
      }),
    );
    expect(partialRes.statusCode).toBe(200);
    const partialParsed = ChartsCandlesResponseSchema.parse(partialRes.json());
    expect(Object.keys(partialParsed.charts).sort()).toEqual(['AAPL', 'NVDA', 'QQQ', 'SPY']);
    const histCallsAfterPartial = sim.getCallLog().filter((c) => c.toolName === 'get_equity_historicals');
    expect(histCallsAfterPartial).toHaveLength(2);
    expect(histCallsAfterPartial[1]?.args.symbols).toEqual(['AAPL']);

    // 5. Newer live quote in underlyingQuotesCache merges into latest bar cleanly
    await clock.advance(2_000);
    const spyEq = sim.getSeedBrokerState().equityQuotes.get('SPY')!;
    const bumpedSpotSubCents = spyEq.lastPriceSubCents + 25_000; // +$2.50 jump
    spyEq.lastPriceSubCents = bumpedSpotSubCents;
    await settleClock(ctx.refreshAll(RequestLane.INTERACTIVE));

    const mergedRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/charts/candles?symbols=SPY&interval=5minute&bounds=regular',
      headers,
    });
    expect(mergedRes.statusCode).toBe(200);
    const mergedParsed = ChartsCandlesResponseSchema.parse(mergedRes.json());
    const latestSpyBar = mergedParsed.charts.SPY?.bars.at(-1)!;
    expect(latestSpyBar.close).toBeCloseTo(bumpedSpotSubCents / 10_000, 4);
    expect(latestSpyBar.high).toBeGreaterThanOrEqual(latestSpyBar.close);
    expect(latestSpyBar.low).toBeLessThanOrEqual(latestSpyBar.close);
  });

  it('supports market index chains (SPX/SPXW multi-chain, index quotes, ATM pagination, index historicals, 4:15 ET hours)', async () => {
    const clock = new FakeClock(Date.UTC(2026, 11, 17, 21, 10, 0)); // 2026-12-17 16:10 ET (4:10 PM ET)
    // SPX options remain open until 4:15 PM ET
    expect(getMarketSessionStatus(clock.now(), 'SPX').state).toBe('REGULAR_OPEN');
    expect(getMarketSessionStatus(clock.now(), 'AAPL').state).toBe('CLOSED');

    const tokenStore = new InMemoryTokenStore();
    const oauthManager = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      clock,
    });
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });
    stopCallbacks.push(async () => rateGovernor.dispose());

    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      oauthManager,
      rateGovernor,
      clock,
    });

    // Inject tool schema definitions matching Robinhood MCP snapshot without hitting network
    const internal = client as unknown as {
      availableToolNames: Set<string>;
      toolSchemasByName: Map<string, Record<string, unknown>>;
      client: object;
      callToolRaw: (toolName: string, args: Record<string, unknown>, opts: unknown) => Promise<unknown>;
    };
    internal.client = {};
    for (const [name, props] of [
      ['get_option_chains', { underlying_symbol: { type: 'string' }, ids: { type: 'string' } }],
      [
        'get_option_instruments',
        {
          chain_id: { type: 'string' },
          chain_symbol: { type: 'string' },
          expiration_dates: { type: 'string' },
          state: { type: 'string' },
          cursor: { type: 'string' },
        },
      ],
      ['get_equity_quotes', { symbols: { type: 'array' } }],
      ['get_index_quotes', { symbols: { type: 'array' }, instrument_ids: { type: 'array' } }],
      ['get_indexes', { symbols: { type: 'string' } }],
      [
        'get_index_historicals',
        { instrument_ids: { type: 'array' }, start_time: { type: 'string' }, interval: { type: 'string' } },
      ],
      ['get_equity_historicals', { symbols: { type: 'array' }, start_time: { type: 'string' }, end_time: { type: 'string' }, interval: { type: 'string' }, bounds: { type: 'string' } }],
    ] as const) {
      internal.availableToolNames.add(name);
      internal.toolSchemasByName.set(name, props as Record<string, unknown>);
    }

    const calls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
    internal.callToolRaw = async (toolName, args) => {
      calls.push({ toolName, args });
      if (toolName === 'get_option_chains') {
        return {
          data: {
            chains: [
              {
                id: 'chain-spx-am',
                symbol: 'SPX',
                expiration_dates: ['2026-12-18', '2027-07-16'],
                underlying_instruments: [],
                trade_value_multiplier: '100.0000',
                min_ticks: { above_tick: '0.10', below_tick: '0.05', cutoff_price: '3.00' },
                settle_on_open: true,
              },
              {
                id: 'chain-spxw-pm',
                symbol: 'SPXW',
                expiration_dates: ['2026-12-17', '2026-12-18'],
                underlying_instruments: [],
                trade_value_multiplier: '100.0000',
                min_ticks: { above_tick: '0.10', below_tick: '0.05', cutoff_price: '3.00' },
                settle_on_open: false,
              },
            ],
          },
        };
      }
      if (toolName === 'get_index_quotes') {
        const syms = (args.symbols as string[]) ?? [];
        return {
          data: {
            quotes: syms.map((s) => ({
              instrument_id: `idx-uuid-${s}`,
              symbol: s,
              value: s === 'SPX' ? '6974.08' : '2500.00',
            })),
          },
        };
      }
      if (toolName === 'get_equity_quotes') {
        const syms = (args.symbols as string[]) ?? [];
        if (syms.includes('CUSTOMIDX')) {
          throw new Error(
            'API error 404: {"missing_instruments":["CUSTOMIDX"]}. CUSTOMIDX is a market index, not a stock; call get_index_quotes with symbols ["CUSTOMIDX"].',
          );
        }
        return {
          data: {
            quotes: syms.map((s) => ({
              symbol: s,
              quote: { last_trade_price: '600.00', previous_close: '595.00' },
            })),
          },
        };
      }
      if (toolName === 'get_option_instruments') {
        if (!args.cursor) {
          return {
            data: {
              instruments: [
                { id: 'opt-6970c', chain_id: 'chain-spxw-pm', chain_symbol: 'SPXW', expiration_date: '2026-12-17', strike_price: '6970.0000', type: 'call', state: 'active' },
                { id: 'opt-6970p', chain_id: 'chain-spxw-pm', chain_symbol: 'SPXW', expiration_date: '2026-12-17', strike_price: '6970.0000', type: 'put', state: 'active' },
                { id: 'opt-6975c', chain_id: 'chain-spxw-pm', chain_symbol: 'SPXW', expiration_date: '2026-12-17', strike_price: '6975.0000', type: 'call', state: 'active' },
                { id: 'opt-6975p', chain_id: 'chain-spxw-pm', chain_symbol: 'SPXW', expiration_date: '2026-12-17', strike_price: '6975.0000', type: 'put', state: 'active' },
                { id: 'opt-6980c', chain_id: 'chain-spxw-pm', chain_symbol: 'SPXW', expiration_date: '2026-12-17', strike_price: '6980.0000', type: 'call', state: 'active' },
                { id: 'opt-6980p', chain_id: 'chain-spxw-pm', chain_symbol: 'SPXW', expiration_date: '2026-12-17', strike_price: '6980.0000', type: 'put', state: 'active' },
              ],
              next: 'page-2',
            },
          };
        }
        return {
          data: {
            instruments: [
              { id: 'opt-7500c', chain_id: 'chain-spxw-pm', chain_symbol: 'SPXW', expiration_date: '2026-12-17', strike_price: '7500.0000', type: 'call', state: 'active' },
            ],
            next: null,
          },
        };
      }
      if (toolName === 'get_indexes') {
        expect(typeof args.symbols).toBe('string');
        return { data: { indexes: [{ id: 'idx-uuid-SPX', symbol: 'SPX' }] } };
      }
      if (toolName === 'get_equity_historicals') {
        if (args.interval === '15minute') {
          throw new Error('Upstream Robinhood MCP does not support native 15minute equity bars');
        }
        return {
          data: {
            results: [
              {
                symbol: 'SPY',
                bars: [
                  { begins_at: '2026-12-17T14:30:00Z', open_price: '600.00', high_price: '601.20', low_price: '599.80', close_price: '601.00', volume: 1000 },
                  { begins_at: '2026-12-17T14:35:00Z', open_price: '601.00', high_price: '602.50', low_price: '600.50', close_price: '602.00', volume: 1500 },
                  { begins_at: '2026-12-17T14:40:00Z', open_price: '602.00', high_price: '602.10', low_price: '599.50', close_price: '601.75', volume: 1200 },
                  // Simulated inclusive boundary bar at 14:45:00Z when end_time === 14:45:00Z
                  ...(args.end_time === '2026-12-17T14:45:00.000Z'
                    ? [{ begins_at: '2026-12-17T14:45:00Z', open_price: '601.75', high_price: '602.00', low_price: '601.50', close_price: '601.90', volume: 500 }]
                    : []),
                ],
              },
            ],
          },
        };
      }
      if (toolName === 'get_index_historicals') {
        if (args.interval === 'day') {
          return {
            data: {
              results: [
                {
                  instrument_id: 'idx-uuid-SPX',
                  symbol: 'SPX',
                  bars: [{ begins_at: '2026-12-16T00:00:00Z', close_value: '6950.00', interpolated: false }],
                },
              ],
            },
          };
        }
        return {
          data: {
            results: [
              {
                instrument_id: 'idx-uuid-SPX',
                symbol: 'SPX',
                bars: [
                  { begins_at: '2026-12-17T14:30:00Z', open_value: '6970', high_value: '6972', low_value: '6969', close_value: '6971', interpolated: false },
                  { begins_at: '2026-12-17T14:35:00Z', open_value: '6971', high_value: '6975', low_value: '6970', close_value: '6974', interpolated: false },
                  { begins_at: '2026-12-17T14:40:00Z', open_value: '6974', high_value: '6976', low_value: '6973', close_value: '6975', interpolated: false },
                ],
              },
            ],
          },
        };
      }
      return { data: {} };
    };

    // 1. Multi-chain SPX merges SPXW (PM preferred) + SPX (AM LEAPS) and preserves symbol="SPX"
    const meta = await client.getOptionChains('SPX', RequestLane.INTERACTIVE);
    expect(meta).not.toBeNull();
    expect(meta?.symbol).toBe('SPX');
    expect(meta?.isIndex).toBe(true);
    expect(meta?.expirations).toEqual(['2026-12-17', '2026-12-18', '2027-07-16']);
    expect(meta?.chainIdByExpiration?.['2026-12-17']).toBe('chain-spxw-pm');
    expect(meta?.chainIdByExpiration?.['2026-12-18']).toBe('chain-spxw-pm');
    expect(meta?.chainIdByExpiration?.['2027-07-16']).toBe('chain-spx-am');

    // 2. Mixed equity + index quote fetch routes SPX to get_index_quotes & discovers unknown index via error fallback
    const quotes = await client.getEquityQuotes(['SPY', 'SPX', 'CUSTOMIDX'], RequestLane.INTERACTIVE);
    expect(quotes.get('SPY')?.lastPriceSubCents).toBe(6_000_000);
    expect(quotes.get('SPX')?.lastPriceSubCents).toBe(69_740_800);
    expect(quotes.get('CUSTOMIDX')?.lastPriceSubCents).toBe(25_000_000);
    expect(client.isKnownIndexSymbol('CUSTOMIDX')).toBe(true);

    // 3. ATM early-stop pagination stops after page 1 (leaving cursor for resume) and normalizes SPXW -> SPX
    const page1 = await client.getOptionInstrumentsPaged({
      symbol: 'SPX',
      chainId: 'chain-spxw-pm',
      expirationDate: '2026-12-17',
      stopAboveStrikeSubCents: 69_740_800,
      minStrikesAboveSpot: 2,
    });
    expect(page1.complete).toBe(false);
    expect(page1.nextCursor).toBe('page-2');
    expect(page1.instruments.every((i) => i.symbol === 'SPX')).toBe(true);
    const instCall = calls.find((c) => c.toolName === 'get_option_instruments')!;
    expect(instCall.args.chain_id).toBe('chain-spxw-pm');
    expect(instCall.args.chain_symbol).toBeUndefined();

    // Resuming from cursor completes the chain
    const page2 = await client.getOptionInstrumentsPaged({
      symbol: 'SPX',
      chainId: 'chain-spxw-pm',
      expirationDate: '2026-12-17',
      startCursor: page1.nextCursor,
    });
    expect(page2.complete).toBe(true);
    expect(page2.instruments.map((i) => i.optionId)).toEqual(['opt-7500c']);

    // 4. SPX 15-minute chart aggregates 3x 5-minute get_index_historicals bars cleanly
    const histMap = await client.getEquityHistoricals(
      { symbols: ['SPX'], interval: '15minute', bounds: 'regular' },
      RequestLane.INTERACTIVE,
    );
    const spxSeries = histMap.get('SPX');
    expect(spxSeries).toBeDefined();
    expect(spxSeries?.bars).toHaveLength(1);
    expect(spxSeries?.bars[0]).toMatchObject({ open: 6970, high: 6976, low: 6969, close: 6975 });

    // 5. Equity (SPY) 15-minute chart translates to upstream 5minute, aligns start_time to 15m boundary, and aggregates 3:1 OHLCV
    const eqHistMap = await client.getEquityHistoricals(
      { symbols: ['SPY'], interval: '15minute', bounds: '24_5' },
      RequestLane.INTERACTIVE,
    );
    const eqCall = calls.find((c) => c.toolName === 'get_equity_historicals');
    expect(eqCall).toBeDefined();
    expect(eqCall?.args.interval).toBe('5minute');
    expect(Date.parse(String(eqCall?.args.start_time)) % 900_000).toBe(0);
    const spySeries = eqHistMap.get('SPY');
    expect(spySeries).toBeDefined();
    expect(spySeries?.interval).toBe('15minute');
    expect(spySeries?.bars).toHaveLength(1);
    expect(spySeries?.bars[0]).toMatchObject({
      timeSec: Math.floor(Date.parse('2026-12-17T14:30:00Z') / 1000),
      open: 600,
      high: 602.5,
      low: 599.5,
      close: 601.75,
      volume: 3700,
    });

    // 6. Chunk-2 / direct 15minute query with explicit endTimeIso excludes inclusive boundary bar at end_time (no 1-of-3 partial candle)
    //    and ceils unaligned endTimeIso (14:44 -> 14:45) instead of shifting backward into the prior bucket
    const eqBoundedMap = await client.getEquityHistoricals(
      {
        symbols: ['SPY'],
        interval: '15minute',
        bounds: '24_5',
        startTimeIso: '2026-12-17T14:30:00Z',
        endTimeIso: '2026-12-17T14:44:00Z',
      },
      RequestLane.INTERACTIVE,
    );
    const boundedCalls = calls.filter((c) => c.toolName === 'get_equity_historicals');
    const boundedCall = boundedCalls[boundedCalls.length - 1]!;
    expect(boundedCall.args.start_time).toBe('2026-12-17T14:30:00.000Z');
    expect(boundedCall.args.end_time).toBe('2026-12-17T14:45:00.000Z');
    expect(eqBoundedMap.get('SPY')?.bars).toHaveLength(1); // 14:45 inclusive bar excluded!
  });

  it('RateGovernor AIMD backoff/recovery + urgent saga ref-counted Lane-2 pause + default 3.6/6 tuning', async () => {
    const clock = new FakeClock(1_776_000_000_000);
    const gov = new RateGovernor({ clock });
    stopCallbacks.push(async () => gov.dispose());

    expect(gov.getEffectiveTotalRatePerSec()).toBe(3.6);
    expect(gov.isUrgentSagaActive()).toBe(false);

    // Ref-counted urgent saga defers BACKGROUND without hanging timers, then drains promptly on endUrgentSaga()
    gov.beginUrgentSaga();
    gov.beginUrgentSaga();
    expect(gov.isUrgentSagaActive()).toBe(true);
    expect(gov.getMetrics().urgentSagaDepth).toBe(2);

    let bgExecuted = false;
    const bgPromise = gov.schedule({ lane: RequestLane.BACKGROUND }, async () => {
      bgExecuted = true;
      return 'drained';
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(bgExecuted).toBe(false);
    expect(clock.pendingCount()).toBe(1); // Bounded urgent-saga lease wake timer only

    // Lane 0 still executes immediately while urgent saga is active
    const urgentRes = await gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => 'urgent-ok');
    expect(urgentRes).toBe('urgent-ok');
    expect(bgExecuted).toBe(false);

    // First endUrgentSaga -> depth=1, still paused
    gov.endUrgentSaga();
    await Promise.resolve();
    expect(bgExecuted).toBe(false);

    // Second endUrgentSaga -> depth=0, drains immediately and cancels lease wake timer
    gov.endUrgentSaga();
    expect(await bgPromise).toBe('drained');
    expect(bgExecuted).toBe(true);
    expect(clock.pendingCount()).toBe(0);

    // AIMD backoff: notifyRateLimit() drops effective rate to 2.5 req/s, recovers gradually after cooldown + clean calls
    gov.notifyRateLimit();
    expect(gov.getEffectiveTotalRatePerSec()).toBe(2.5);

    // Advance past 5s cooldown, then execute clean calls to step rate back up toward 3.6
    await clock.advance(5_100);
    for (let i = 0; i < 5; i++) {
      await gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => i);
      await clock.advance(500);
    }
    expect(gov.getEffectiveTotalRatePerSec()).toBe(2.7);
  });

  it('SPX xreview fixes 1-6 + quote/order normalizers + INTERACTIVE reviewOptionOrder + option_ids filter', async () => {
    // Finding 1: 0DTE SPXW closed at 4:05 PM ET, while SPY 0DTE and non-0DTE SPXW remain open until 4:15 PM ET
    const fourOhFiveEtMs = Date.UTC(2026, 11, 17, 21, 5, 0); // 2026-12-17 16:05 ET
    expect(getMarketSessionStatus(fourOhFiveEtMs, 'SPXW', '2026-12-17').state).toBe('CLOSED');
    expect(getMarketSessionStatus(fourOhFiveEtMs, 'SPX', '2026-12-17').state).toBe('CLOSED');
    expect(getMarketSessionStatus(fourOhFiveEtMs, 'SPY', '2026-12-17').state).toBe('REGULAR_OPEN');
    expect(getMarketSessionStatus(fourOhFiveEtMs, 'SPXW', '2026-12-18').state).toBe('REGULAR_OPEN');
    expect(resolveIndexQuoteSymbol('SPXW')).toBe('SPX');

    // Quote & BrokerOrder new optional fields (high_fill_rate_*, average_price / executions weighted average)
    const parsedQuote = normalizeOptionQuote(
      {
        option_id: 'opt-hfr-1',
        symbol: 'SPY',
        bid_price: '2.00',
        ask_price: '2.20',
        high_fill_rate_buy_price: '2.13',
        high_fill_rate_sell_price: '2.07',
      },
      fourOhFiveEtMs,
    );
    expect(parsedQuote?.highFillRateBuySubCents).toBe(21_300);
    expect(parsedQuote?.highFillRateSellSubCents).toBe(20_700);

    const parsedOrderAvg = normalizeBrokerOrder(
      {
        id: 'ord-avg-1',
        account_number: 'A1',
        chain_symbol: 'SPY',
        quantity: '2',
        processed_quantity: '2',
        price: '2.15',
        average_price: '2.12',
        state: 'filled',
        legs: [{ option_id: 'opt-hfr-1', side: 'buy', position_effect: 'open' }],
      },
      'A1',
      fourOhFiveEtMs,
    );
    expect(parsedOrderAvg?.averageFillPriceSubCents).toBe(21_200);

    const parsedOrderExecs = normalizeBrokerOrder(
      {
        id: 'ord-exec-1',
        account_number: 'A1',
        chain_symbol: 'SPY',
        quantity: '3',
        processed_quantity: '3',
        price: '2.20',
        state: 'filled',
        legs: [
          {
            option_id: 'opt-hfr-1',
            side: 'buy',
            position_effect: 'open',
            executions: [
              { price: '2.10', quantity: '1' },
              { price: '2.16', quantity: '2' },
            ],
          },
        ],
      },
      'A1',
      fourOhFiveEtMs,
    );
    expect(parsedOrderExecs?.averageFillPriceSubCents).toBe(21_400);

    // Sunday 2026-12-20 14:00 ET -> outside RTH (last regular close = Friday 2026-12-18 16:00 ET = 21:00 UTC)
    const sundayMs = Date.UTC(2026, 11, 20, 19, 0, 0);
    const clock = new FakeClock(sundayMs);
    const tokenStore = new InMemoryTokenStore();
    const oauthManager = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      clock,
    });
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });
    stopCallbacks.push(async () => rateGovernor.dispose());

    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      oauthManager,
      rateGovernor,
      clock,
    });

    const internal = client as unknown as {
      availableToolNames: Set<string>;
      toolSchemasByName: Map<string, Record<string, unknown>>;
      capabilities: { hasReviewOptionOrder: boolean; hasEquityHistoricals: boolean };
      client: object;
      callToolRaw: (
        toolName: string,
        args: Record<string, unknown>,
        opts: { lane: RequestLane },
      ) => Promise<unknown>;
    };
    internal.client = {};
    internal.capabilities = { hasReviewOptionOrder: true, hasEquityHistoricals: true };
    for (const [name, props] of [
      ['get_option_positions', { account_number: { type: 'string' }, nonzero: { type: 'boolean' }, option_ids: { type: 'string' } }],
      ['get_option_chains', { underlying_symbol: { type: 'string' } }],
      ['get_equity_quotes', { symbols: { type: 'array' } }],
      ['get_index_quotes', { symbols: { type: 'array' } }],
      ['get_indexes', { symbols: { type: 'string' } }],
      ['get_index_historicals', { instrument_ids: { type: 'array' }, start_time: { type: 'string' }, end_time: { type: 'string' }, interval: { type: 'string' } }],
      ['review_option_order', { account_number: { type: 'string' }, price: { type: 'string' }, quantity: { type: 'string' }, type: { type: 'string' }, legs: { type: 'array' } }],
    ] as const) {
      internal.availableToolNames.add(name);
      internal.toolSchemasByName.set(name, props as Record<string, unknown>);
    }

    let failIndexQuotes = false;
    const calls: Array<{ toolName: string; args: Record<string, unknown>; lane: RequestLane }> = [];
    internal.callToolRaw = async (toolName, args, opts) => {
      calls.push({ toolName, args, lane: opts.lane });
      if (toolName === 'get_equity_quotes') {
        const syms = (args.symbols as string[]) ?? [];
        if (syms.includes('CUSTOMIDX')) {
          throw new Error(
            'API error 404: {"missing_instruments":["CUSTOMIDX"]}. CUSTOMIDX is a market index, not a stock; call get_index_quotes with symbols ["CUSTOMIDX"].',
          );
        }
        return {
          data: {
            quotes: syms.map((s) => ({
              symbol: s,
              quote: { last_trade_price: s === 'A' ? '140.00' : '600.00', previous_close: '595.00' },
            })),
          },
        };
      }
      if (toolName === 'get_index_quotes') {
        if (failIndexQuotes) {
          throw new Error('Upstream index service temporarily unavailable');
        }
        const syms = (args.symbols as string[]) ?? [];
        return {
          data: {
            quotes: syms.map((s) => ({
              instrument_id: `idx-${s}`,
              symbol: s,
              value: '6900.00',
              previous_close: '6880.00',
              updated_at: '2026-12-18T21:00:00Z',
            })),
          },
        };
      }
      if (toolName === 'get_indexes') {
        return { data: { indexes: [{ id: 'idx-SPX', symbol: 'SPX' }] } };
      }
      if (toolName === 'get_index_historicals') {
        return {
          data: {
            results: [
              {
                instrument_id: 'idx-SPX',
                symbol: 'SPX',
                bars: [{ begins_at: '2026-12-18T20:55:00Z', open_value: '6899', high_value: '6901', low_value: '6898', close_value: '6900', interpolated: false }],
              },
            ],
          },
        };
      }
      if (toolName === 'get_option_positions') {
        return { data: { results: [] } };
      }
      if (toolName === 'review_option_order') {
        return { ok: true };
      }
      return { data: {} };
    };

    // Finding 2: ['A', 'API', 'CUSTOMIDX'] error text must NEVER misclassify 'A' or 'API' as an index!
    const mixedQuotes = await client.getEquityQuotes(['A', 'API', 'CUSTOMIDX'], RequestLane.INTERACTIVE);
    expect(mixedQuotes.get('A')?.lastPriceSubCents).toBe(1_400_000);
    expect(mixedQuotes.get('CUSTOMIDX')?.lastPriceSubCents).toBe(69_000_000);
    expect(client.isKnownIndexSymbol('A')).toBe(false);
    expect(client.isKnownIndexSymbol('API')).toBe(false);
    expect(client.isKnownIndexSymbol('CUSTOMIDX')).toBe(true);
    // Finding 5: Index quote carries real updated_at timestamp instead of nowMs!
    expect(mixedQuotes.get('CUSTOMIDX')?.lastTradeAtMs).toBe(Date.parse('2026-12-18T21:00:00Z'));

    // Finding 3: Equity quotes still succeed when index quotes throw a non-auth/non-429 error!
    failIndexQuotes = true;
    const partialRes = await client.getEquityQuotes(['SPY', 'SPX'], RequestLane.INTERACTIVE);
    expect(partialRes.get('SPY')?.lastPriceSubCents).toBe(6_000_000);
    expect(partialRes.has('SPX')).toBe(false);
    failIndexQuotes = false;

    // Finding 4: Outside RTH (Sunday), getIndexHistoricals anchors end_time to Friday 16:00 ET (21:00Z)
    await client.getIndexHistoricals({ symbols: ['SPX'], interval: 'minute' }, RequestLane.INTERACTIVE);
    const idxHistCall = calls.find((c) => c.toolName === 'get_index_historicals')!;
    expect(idxHistCall.args.end_time).toBe('2026-12-18T21:00:00.000Z');
    expect(Date.parse(String(idxHistCall.args.start_time))).toBeLessThan(
      Date.parse(String(idxHistCall.args.end_time)),
    );

    // Requirement 2c: getOptionPositions sends comma-separated option_ids string per MCP schema
    await client.getOptionPositions('ACCT-1', RequestLane.URGENT_TRADING, undefined, ['opt-1', 'opt-2']);
    const posCall = calls.find((c) => c.toolName === 'get_option_positions')!;
    expect(posCall.args.option_ids).toBe('opt-1,opt-2');

    // Requirement 3: reviewOptionOrder schedules on RequestLane.INTERACTIVE (NOT URGENT_TRADING)
    await client.reviewOptionOrder({
      accountNumber: 'ACCT-1',
      refId: randomUUID(),
      optionId: 'opt-1',
      symbol: 'SPY',
      side: 'buy',
      positionEffect: 'open',
      quantity: 1,
      limitPriceDecimal: '2.10',
      direction: 'debit',
      timeInForce: 'gfd',
    });
    const revCall = calls.find((c) => c.toolName === 'review_option_order')!;
    expect(revCall.lane).toBe(RequestLane.INTERACTIVE);
  });

  it('POST /api/v1/quotes/focus, POST /api/v1/quotes/warm, AM/PM settlement selection, and 750ms fast trigger quote tick', async () => {
    const fixedNow = Date.UTC(2026, 11, 17, 16, 0, 0); // 11:00 AM ET RTH
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: fixedNow, devBypassToken: 'opt-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'opt-tok',
      refreshToken: null,
      expiresAtMs: fixedNow + 3_600_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(fixedNow);
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 5_000, // Keep main background poll slow so 750ms trigger tick is isolated!
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());
    await clock.advance(2_000);

    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    const bootJson = bootRes.json() as { csrfToken: string };
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const authHeaders = {
      host: '127.0.0.1:41973',
      cookie: sessionCookie,
      'x-csrf-token': bootJson.csrfToken,
    };

    const snap = ctx.buildSnapshot();
    const targetOptId = snap.activeChain?.strikes.find((s) => s.call !== null)?.call?.optionId;

    // 1. POST /api/v1/quotes/focus pins optionId as slot #1 in fast background tick batch
    const focusRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/quotes/focus',
      headers: authHeaders,
      payload: { optionId: targetOptId },
    });
    expect(focusRes.statusCode).toBe(200);
    expect(focusRes.json()).toEqual({ ok: true, optionId: targetOptId, optionIds: [targetOptId] });

    // Unpin with null works cleanly
    const unfocusRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/quotes/focus',
      headers: authHeaders,
      payload: { optionId: null },
    });
    expect(unfocusRes.statusCode).toBe(200);
    expect(unfocusRes.json()).toEqual({ ok: true, optionId: null, optionIds: [] });

    // Re-pin targetOptId and advance past 5s pollInterval to verify slot #1
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/quotes/focus',
      headers: authHeaders,
      payload: { optionId: targetOptId },
    });
    sim.clearCallLog();
    const isFocusedTickCall = (c: { toolName: string; args: Record<string, unknown> }) => {
      if (c.toolName !== 'get_option_quotes') return false;
      const ids = (c.args.instrument_ids ?? c.args.option_ids) as string[] | undefined;
      return Array.isArray(ids) && ids.length > 0 && ids[0] === targetOptId;
    };
    await clock.advance(5_050);
    for (let i = 0; i < 60 && !sim.getCallLog().some(isFocusedTickCall); i++) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(100);
    }
    const tickQuoteCall = sim.getCallLog().find(isFocusedTickCall);
    expect(tickQuoteCall).toBeDefined();
    const batchIds = (tickQuoteCall?.args.instrument_ids ?? tickQuoteCall?.args.option_ids) as string[];
    expect(batchIds[0]).toBe(targetOptId);

    // 2. POST /api/v1/quotes/warm deduplicates concurrent fetches & serves fresh (<750ms) cache hits with 0 calls
    // Let the background tick response settle into quoteCache before advancing clock past 750ms TTL
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    await clock.advance(2_000); // make cache >750ms old
    sim.clearCallLog();
    const isWarmQuoteCall = (c: { toolName: string; args: Record<string, unknown> }) => {
      if (c.toolName !== 'get_option_quotes') return false;
      const ids = (c.args.instrument_ids ?? c.args.option_ids) as string[] | undefined;
      return Array.isArray(ids) && ids.length === 1 && ids[0] === targetOptId;
    };
    const [warm1, warm2] = await settleClock(
      Promise.all([
        ctx.app.inject({
          method: 'POST',
          url: '/api/v1/quotes/warm',
          headers: authHeaders,
          payload: { optionId: targetOptId },
        }),
        ctx.app.inject({
          method: 'POST',
          url: '/api/v1/quotes/warm',
          headers: authHeaders,
          payload: { optionId: targetOptId },
        }),
      ]),
    );
    expect(warm1.statusCode).toBe(200);
    expect(warm2.statusCode).toBe(200);
    expect((warm1.json() as { ok: boolean; quote: { optionId: string } | null }).quote?.optionId).toBe(targetOptId);
    expect(sim.getCallLog().filter(isWarmQuoteCall)).toHaveLength(1);

    // Within 750ms -> 0 additional MCP calls
    await clock.advance(200);
    const warmCached = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/quotes/warm',
      headers: authHeaders,
      payload: { optionId: targetOptId },
    });
    expect(warmCached.statusCode).toBe(200);
    expect(sim.getCallLog().filter(isWarmQuoteCall)).toHaveLength(1);

    // Unavailable contract never returns 500
    const warmMissing = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/quotes/warm',
        headers: authHeaders,
        payload: { optionId: 'nonexistent-contract-9999' },
      }),
    );
    expect(warmMissing.statusCode).toBe(200);
    expect((warmMissing.json() as { ok: boolean; quote: unknown }).ok).toBe(true);

    // 3. 750ms fast trigger quote tick polls ONLY armed trigger symbols (and skips when urgent saga active)
    const longPos = snap.optionPositions.find((p) => p.symbol === 'QQQ' && p.positionType === 'long')!;
    const createTrigRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/triggers',
      headers: authHeaders,
      payload: {
        accountNumber: snap.activeAccountNumber!,
        optionId: longPos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'LTE',
        targetUnderlyingSubCents: 100_000, // far below spot so it stays armed
        allowImmediateTrigger: false,
      },
    });
    expect(createTrigRes.statusCode).toBe(201);

    // Urgent saga active -> 750ms trigger tick is skipped!
    sim.clearCallLog();
    ctx.rateGovernor.beginUrgentSaga();
    await clock.advance(800);
    expect(sim.getCallLog().filter((c) => c.toolName === 'get_equity_quotes')).toHaveLength(0);
    ctx.rateGovernor.endUrgentSaga();

    // Urgent saga ended -> next 750ms tick polls ONLY ['QQQ'] AND pre-warms its option contract NBBO in parallel!
    const createdTrigId = (createTrigRes.json() as { triggers: Array<{ id: string }> }).triggers[0]?.id;
    sim.clearCallLog();
    await clock.advance(750);
    for (
      let i = 0;
      i < 60 &&
      (!sim.getCallLog().some((c) => c.toolName === 'get_equity_quotes') ||
        !sim.getCallLog().some((c) => c.toolName === 'get_option_quotes'));
      i++
    ) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }
    const trigEqCalls = sim.getCallLog().filter((c) => c.toolName === 'get_equity_quotes');
    expect(trigEqCalls.length).toBeGreaterThanOrEqual(1);
    expect(trigEqCalls[0]?.args.symbols).toEqual(['QQQ']);
    const trigOptCalls = sim.getCallLog().filter((c) => c.toolName === 'get_option_quotes');
    expect(trigOptCalls.length).toBeGreaterThanOrEqual(1);
    expect(trigOptCalls[0]?.args.instrument_ids ?? trigOptCalls[0]?.args.option_ids).toEqual([
      longPos.optionId,
    ]);

    // Disarm the step-3 trigger before step 5 isolates a single 50-contract getOptionQuotes batch
    const cancelTrigRes = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/triggers/${createdTrigId}`,
      headers: authHeaders,
    });
    expect(cancelTrigRes.statusCode).toBe(200);

    // 4. Invalid settlement query parameter returns 400 VALIDATION_ERROR
    const badSettle = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/chain?symbol=SPY&settlement=invalid',
      headers: { host: '127.0.0.1:41973', cookie: sessionCookie },
    });
    expect(badSettle.statusCode).toBe(400);

    // 5. getOptionQuotes maxChunkSize=50 fetches >20 IDs (up to 50) in ONE single MCP call!
    const allChainIds = snap.activeChain?.strikes
      .flatMap((s) => [s.call?.optionId, s.put?.optionId])
      .filter((id): id is string => Boolean(id));
    expect(allChainIds.length).toBeGreaterThan(20);
    expect(allChainIds.length).toBeLessThanOrEqual(50);

    sim.clearCallLog();
    const singleBatchQuotes = await settleClock(
      ctx.mcpClient.getOptionQuotes(allChainIds, RequestLane.INTERACTIVE, undefined, undefined, 50),
    );
    expect(singleBatchQuotes.size).toBe(allChainIds.length);
    expect(sim.getCallLog().filter((c) => c.toolName === 'get_option_quotes')).toHaveLength(1);

    // 6. getOptionInstrumentsPaged invokes onPage incrementally so partial progress is preserved on mid-pagination abort!
    const partialPages: Array<{ count: number; nextCursor: string | null; complete: boolean }> = [];
    const abortCtrl = new AbortController();
    const mcpInternal = ctx.mcpClient as unknown as {
      toolSchemasByName: Map<string, Record<string, unknown>>;
      callToolRaw: (toolName: string, args: Record<string, unknown>, opts: unknown) => Promise<unknown>;
    };
    const origCallToolRaw = mcpInternal.callToolRaw.bind(ctx.mcpClient);
    const origInstSchema = mcpInternal.toolSchemasByName.get('get_option_instruments');
    mcpInternal.toolSchemasByName.set('get_option_instruments', {
      chain_id: { type: 'string' },
      expiration_dates: { type: 'string' },
      state: { type: 'string' },
      cursor: { type: 'string' },
    });
    let pageCalls = 0;
    mcpInternal.callToolRaw = async (toolName, args, opts) => {
      if (toolName === 'get_option_instruments') {
        pageCalls += 1;
        if (pageCalls === 1) {
          return {
            data: {
              instruments: [
                { id: 'opt-p1-1', chain_id: 'ch-p', chain_symbol: 'SPX', expiration_date: '2026-12-21', strike_price: '6000', type: 'call', state: 'active' },
              ],
              next: 'cursor-page-2',
            },
          };
        }
        throw new Error('should not reach page 2 after abort');
      }
      return origCallToolRaw(toolName, args, opts);
    };
    try {
      await expect(
        ctx.mcpClient.getOptionInstrumentsPaged(
          {
            symbol: 'SPX',
            chainId: 'ch-p',
            expirationDate: '2026-12-21',
            onPage: (st) => {
              partialPages.push({ count: st.instruments.length, nextCursor: st.nextCursor, complete: st.complete });
              abortCtrl.abort(); // Abort right after page 1 is received!
            },
          },
          RequestLane.INTERACTIVE,
          abortCtrl.signal,
        ),
      ).rejects.toThrow(/aborted/i);
      expect(partialPages).toEqual([{ count: 1, nextCursor: 'cursor-page-2', complete: false }]);
    } finally {
      mcpInternal.callToolRaw = origCallToolRaw;
      if (origInstSchema) mcpInternal.toolSchemasByName.set('get_option_instruments', origInstSchema);
    }
  });

  it('Round 1 audit: live ±12 (50-contract) chain updates in 1 background tick preserving priorCloseSubCents and focused slot #1', async () => {
    const fixedNow = Date.UTC(2026, 11, 17, 16, 0, 0); // 11:00 AM ET RTH
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: fixedNow, devBypassToken: 'live-chain-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    // Ensure SPY first expiration has at least 25 strikes (50 contracts) so ±12 chain has 50 contracts!
    const seedState = sim.getSeedBrokerState();
    const spyChain = [...seedState.chains.values()].find((c) => c.symbol === 'SPY')!;
    const firstExp = spyChain.expirationDates[0]!;
    const existingSpyInsts = [...seedState.instruments.values()].filter(
      (i) => i.symbol === 'SPY' && i.expirationDate === firstExp,
    );
    const existingStrikes = new Set(existingSpyInsts.map((i) => i.strikeSubCents));
    const baseStrike = [...existingStrikes].sort((a, b) => a - b)[0] ?? 5_800_000;
    let nextSyntheticStrike = baseStrike - 10_000;
    let syntheticIdx = 1;
    while (existingStrikes.size < 25) {
      while (existingStrikes.has(nextSyntheticStrike) || nextSyntheticStrike <= 10_000) {
        nextSyntheticStrike += 10_000;
      }
      existingStrikes.add(nextSyntheticStrike);
      for (const optType of ['call', 'put'] as const) {
        const oid = `opt-spy-live-${syntheticIdx++}-${optType}`;
        seedState.instruments.set(oid, {
          optionId: oid,
          chainId: spyChain.chainId,
          symbol: 'SPY',
          expirationDate: firstExp,
          strikeSubCents: nextSyntheticStrike,
          optionType: optType,
          multiplier: 100,
          minTicks: spyChain.minTicks,
          state: 'active',
          tradability: 'tradable',
        });
        seedState.quotes.set(oid, {
          optionId: oid,
          bidSubCents: 15_000,
          askSubCents: 15_500,
          markSubCents: 15_250,
          lastTradeSubCents: 15_200,
          priorCloseSubCents: 14_800,
          bidSize: 50,
          askSize: 60,
          delta: optType === 'call' ? 0.5 : -0.5,
          gamma: 0.04,
          theta: -0.08,
          vega: 0.12,
          impliedVolatility: 0.22,
          openInterest: 1000,
          volume: 250,
          updatedAtMs: fixedNow,
        });
      }
      nextSyntheticStrike -= 10_000;
    }

    // Clear seed positions so all 50 slots in the 50-contract batch belong to the ±12 activeChain
    seedState.optionPositions.clear();

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'live-chain-tok',
      refreshToken: null,
      expiresAtMs: fixedNow + 3_600_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(fixedNow);
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 5_000,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());
    await clock.advance(2_000);

    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    const bootJson = bootRes.json() as { csrfToken: string };
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const authHeaders = {
      host: '127.0.0.1:41973',
      cookie: sessionCookie,
      'x-csrf-token': bootJson.csrfToken,
    };

    const initialChain = ctx.buildSnapshot().activeChain!;
    const allChainIds = initialChain.strikes
      .flatMap((s) => [s.call?.optionId, s.put?.optionId])
      .filter((id): id is string => Boolean(id));
    expect(initialChain.strikes.length).toBe(25);
    expect(allChainIds.length).toBe(50);

    // Seed priorCloseSubCents on an outer contract via /api/v1/quotes/warm (single-contract <=20 returns closes)
    const outerContractId = initialChain.strikes[0]?.call?.optionId;
    await clock.advance(1_000);
    const warmRes = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/quotes/warm',
        headers: authHeaders,
        payload: { optionId: outerContractId },
      }),
    );
    expect(warmRes.statusCode).toBe(200);
    const warmedQuote = (warmRes.json() as { quote: { priorCloseSubCents: number } }).quote;
    expect(warmedQuote.priorCloseSubCents).toBeGreaterThan(0);

    // Pin the outermost contract as focusedOptionId and mutate ALL 50 quotes on the simulated broker
    const focusRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/quotes/focus',
      headers: authHeaders,
      payload: { optionId: outerContractId },
    });
    expect(focusRes.statusCode).toBe(200);
    // Drain any in-flight background tick from initializeConnection before measuring the clean tick
    await clock.advance(2_000);
    for (let i = 0; i < 20; i++) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }

    for (const id of allChainIds) {
      const q = seedState.quotes.get(id)!;
      q.bidSubCents += 1_000;
      q.askSubCents += 1_000;
      q.markSubCents += 1_000;
    }
    const expectedOuterMark = seedState.quotes.get(outerContractId)?.markSubCents;
    const lastContractId = initialChain.strikes[24]?.put?.optionId;
    const expectedLastMark = seedState.quotes.get(lastContractId)?.markSubCents;

    // Trigger 1 clean background tick and verify ALL 50 contracts updated in ONE single MCP call!
    const beforeAsOfMs = ctx.buildSnapshot().activeChain?.asOfMs;
    sim.clearCallLog();
    await clock.advance(5_050);
    for (
      let i = 0;
      i < 80 &&
      (!sim.getCallLog().some((c) => c.toolName === 'get_option_quotes') ||
        ctx.buildSnapshot().activeChain?.asOfMs === beforeAsOfMs);
      i++
    ) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }

    const quoteCalls = sim.getCallLog().filter((c) => c.toolName === 'get_option_quotes');
    expect(quoteCalls).toHaveLength(1);
    const sentIds = (quoteCalls[0]?.args.instrument_ids ?? quoteCalls[0]?.args.option_ids) as string[];
    expect(sentIds).toHaveLength(50);
    expect(sentIds[0]).toBe(outerContractId);
    expect(new Set(sentIds).size).toBe(50);

    const updatedChain = ctx.buildSnapshot().activeChain!;
    const updatedOuter = updatedChain.strikes[0]?.call!;
    const updatedLast = updatedChain.strikes[24]?.put!;
    expect(updatedOuter.markSubCents).toBe(expectedOuterMark);
    expect(updatedLast.markSubCents).toBe(expectedLastMark);
    // Critical: >20 batch omitted closes, yet cached priorCloseSubCents MUST be preserved!
    expect(updatedOuter.priorCloseSubCents).toBe(warmedQuote.priorCloseSubCents);
  });

  it('Round 1 audit: descending/unsorted pagination disables early-stop, cursor loops terminate, day index historicals omit end_time, RateGovernor lease/dispose/AIMD, TokenStore read safety', async () => {
    // 1. EncryptedFileTokenStore.load() must NEVER overwrite a corrupted key file on read
    const dir = mkdtempSync(join(tmpdir(), 'rh-token-corrupt-'));
    tempDirs.push(dir);
    const store = new EncryptedFileTokenStore({ dataDir: dir });
    await store.save({
      accessToken: 'tok-abc',
      refreshToken: 'ref-abc',
      expiresAtMs: 1_800_000_000_000,
      clientId: 'client-1',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: 'http://127.0.0.1:41999',
    });
    const keyPath = join(dir, '.session.key');
    writeFileSync(keyPath, 'corrupt-short-key', 'utf8');
    expect(await store.load()).toBeNull();
    expect(readFileSync(keyPath, 'utf8')).toBe('corrupt-short-key');

    // 2. RateGovernor: urgent saga safety lease auto-expires with ZERO hanging timers, dispose cancels retry sleep, repeat 429 backs off multiplicatively
    const clock = new FakeClock(Date.UTC(2026, 11, 20, 19, 0, 0)); // Sunday 14:00 ET
    const gov = new RateGovernor({ clock, urgentSagaMaxMs: 10_000 });
    stopCallbacks.push(async () => gov.dispose());

    gov.beginUrgentSaga();
    let bgRanAfterLease = false;
    const bgLeasePromise = gov.schedule({ lane: RequestLane.BACKGROUND }, async () => {
      bgRanAfterLease = true;
      return 'recovered';
    });
    await Promise.resolve();
    expect(bgRanAfterLease).toBe(false);
    expect(clock.pendingCount()).toBe(1); // Lease-expiry wake timer scheduled

    // Advance past 10s lease -> lease wake timer automatically expires stuck saga and drains Lane 2
    await clock.advance(10_001);
    expect(await bgLeasePromise).toBe('recovered');
    expect(bgRanAfterLease).toBe(true);
    expect(gov.isUrgentSagaActive()).toBe(false);
    expect(clock.pendingCount()).toBe(0);

    // Repeat 429 drops 3.6 -> 2.5 -> 1.88 (true multiplicative AIMD decrease)
    gov.notifyRateLimit();
    expect(gov.getEffectiveTotalRatePerSec()).toBe(2.5);
    gov.notifyRateLimit();
    expect(gov.getEffectiveTotalRatePerSec()).toBe(1.88);

    // Dispose cancels in-flight retry sleep cleanly and resets urgentSagaDepth
    const gov2 = new RateGovernor({ clock, urgentRetryBackoffsMs: [5_000] });
    gov2.beginUrgentSaga();
    const retryPromise = gov2.schedule({ lane: RequestLane.URGENT_TRADING, retryOnRateLimit: true }, async () => {
      throw new RateLimitError('429', { source: 'http_429' });
    });
    await Promise.resolve();
    await Promise.resolve();
    gov2.dispose();
    await expect(retryPromise).rejects.toThrow();
    expect(gov2.getMetrics().urgentSagaDepth).toBe(0);

    // 3. OfficialRobinhoodMcpClient: descending strikes never early-stop, A->B->A cursor loop stops, SPXW fallback, day index historicals omit end_time, empty executions[] falls back to legs[0].executions
    const ordWithEmptyTopExecs = normalizeBrokerOrder(
      {
        id: 'ord-leg-exec',
        account_number: 'A1',
        chain_symbol: 'SPX',
        quantity: '2',
        processed_quantity: '2',
        price: '12.50',
        state: 'filled',
        executions: [],
        legs: [
          {
            option_id: 'opt-spx-1',
            side: 'buy',
            position_effect: 'open',
            executions: [{ price: '12.40', quantity: '2' }],
          },
        ],
      },
      'A1',
      clock.now(),
    );
    expect(ordWithEmptyTopExecs?.averageFillPriceSubCents).toBe(124_000);

    const tokenStore = new InMemoryTokenStore();
    const oauthManager = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      clock,
    });
    const fastGov = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });
    stopCallbacks.push(async () => fastGov.dispose());
    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      oauthManager,
      rateGovernor: fastGov,
      clock,
    });
    const internal = client as unknown as {
      availableToolNames: Set<string>;
      toolSchemasByName: Map<string, Record<string, unknown>>;
      client: object;
      callToolRaw: (toolName: string, args: Record<string, unknown>, opts: unknown) => Promise<unknown>;
    };
    internal.client = {};
    for (const [name, props] of [
      ['get_option_chains', { underlying_symbol: { type: 'string' } }],
      ['get_option_instruments', { chain_id: { type: 'string' }, expiration_dates: { type: 'string' }, state: { type: 'string' }, cursor: { type: 'string' } }],
      ['get_index_quotes', { symbols: { type: ['null', 'array'] } }],
      ['get_indexes', { symbols: { type: 'string' } }],
      ['get_index_historicals', { instrument_ids: { type: ['null', 'array'] }, start_time: { type: 'string' }, end_time: { type: 'string' }, interval: { type: 'string' } }],
    ] as const) {
      internal.availableToolNames.add(name);
      internal.toolSchemasByName.set(name, props as Record<string, unknown>);
    }

    const calls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
    internal.callToolRaw = async (toolName, args) => {
      calls.push({ toolName, args });
      if (toolName === 'get_option_chains') {
        if (args.underlying_symbol === 'SPXW') {
          return { data: { chains: [] } };
        }
        return {
          data: {
            chains: [
              { id: 'chain-spxw', symbol: 'SPXW', expiration_dates: ['2026-12-18'], underlying_instruments: [], settle_on_open: false },
            ],
          },
        };
      }
      if (toolName === 'get_option_instruments') {
        if (args.chain_id === 'desc-chain') {
          if (!args.cursor) {
            return {
              data: {
                instruments: [
                  { id: 'd-8000', chain_id: 'desc-chain', chain_symbol: 'SPXW', expiration_date: '2026-12-18', strike_price: '8000', type: 'call', state: 'active' },
                  { id: 'd-7900', chain_id: 'desc-chain', chain_symbol: 'SPXW', expiration_date: '2026-12-18', strike_price: '7900', type: 'call', state: 'active' },
                  { id: 'd-7800', chain_id: 'desc-chain', chain_symbol: 'SPXW', expiration_date: '2026-12-18', strike_price: '7800', type: 'call', state: 'active' },
                ],
                next: 'desc-page-2',
              },
            };
          }
          return {
            data: {
              instruments: [
                { id: 'd-6975', chain_id: 'desc-chain', chain_symbol: 'SPXW', expiration_date: '2026-12-18', strike_price: '6975', type: 'call', state: 'active' },
              ],
              next: null,
            },
          };
        }
        if (args.chain_id === 'loop-chain') {
          if (!args.cursor) {
            return { data: { instruments: [{ id: 'l-1', chain_id: 'loop-chain', chain_symbol: 'SPY', expiration_date: '2026-12-18', strike_price: '600', type: 'call', state: 'active' }], next: 'cur-A' } };
          }
          if (args.cursor === 'cur-A') {
            return { data: { instruments: [{ id: 'l-2', chain_id: 'loop-chain', chain_symbol: 'SPY', expiration_date: '2026-12-18', strike_price: '605', type: 'call', state: 'active' }], next: 'cur-B' } };
          }
          return { data: { instruments: [], next: 'cur-A' } }; // Cycle back to cur-A!
        }
      }
      if (toolName === 'get_indexes') {
        return { data: { indexes: [{ id: 'idx-SPX', symbol: 'SPX' }] } };
      }
      if (toolName === 'get_index_quotes') {
        return {
          data: {
            quotes: [
              {
                instrument_id: 'idx-SPX',
                symbol: 'SPX',
                value: '6975.00',
                previous_close: '6950.00',
                value_timestamp: '2026-12-18T21:00:00Z',
              },
            ],
          },
        };
      }
      if (toolName === 'get_index_historicals') {
        return {
          data: {
            results: [
              {
                instrument_id: 'idx-SPX',
                symbol: 'SPX',
                bars: [{ begins_at: '2026-12-18T00:00:00Z', open_value: '6950', high_value: '6980', low_value: '6940', close_value: '6975', interpolated: false }],
              },
            ],
          },
        };
      }
      return { data: {} };
    };

    // SPXW alias falls back to SPX when direct get_option_chains('SPXW') returns empty
    const spxwMeta = await client.getOptionChains('SPXW', RequestLane.INTERACTIVE);
    expect(spxwMeta?.chainId).toBe('chain-spxw');

    // Descending page 1 (all > spot 6974) MUST NOT early-stop before reaching ATM 6975 on page 2!
    const descRes = await client.getOptionInstrumentsPaged({
      symbol: 'SPX',
      chainId: 'desc-chain',
      expirationDate: '2026-12-18',
      stopAboveStrikeSubCents: 69_740_000,
      minStrikesAboveSpot: 2,
    });
    expect(descRes.complete).toBe(true);
    expect(descRes.ascendingOrdered).toBe(false);
    expect(descRes.instruments.map((i) => i.optionId)).toContain('d-6975');

    // Cursor cycle (null -> cur-A -> cur-B -> cur-A) terminates cleanly as complete after 3 pages
    const loopRes = await client.getOptionInstrumentsPaged({
      symbol: 'SPY',
      chainId: 'loop-chain',
      expirationDate: '2026-12-18',
    });
    expect(loopRes.complete).toBe(true);
    expect(loopRes.nextCursor).toBeNull();
    expect(loopRes.instruments.map((i) => i.optionId)).toEqual(['l-1', 'l-2']);

    // getIndexQuotes parses value_timestamp cleanly
    const idxPulses = await client.getIndexQuotes(['SPX'], RequestLane.INTERACTIVE);
    expect(idxPulses[0]?.updatedAtMs).toBe(Date.parse('2026-12-18T21:00:00Z'));

    // Outside RTH (Sunday), getIndexHistoricals with interval='day' MUST omit end_time so Friday's daily bar isn't truncated!
    await client.getIndexHistoricals({ symbols: ['SPX'], interval: 'day' }, RequestLane.INTERACTIVE);
    const dayCall = calls.find((c) => c.toolName === 'get_index_historicals')!;
    expect(dayCall.args.end_time).toBeUndefined();
  });

  it('Round 2 audit: cursor pagination for option positions, option orders, and equity positions (dedup, cycle break, abort, single-page fast filters)', async () => {
    const fixedNow = Date.UTC(2026, 11, 17, 16, 0, 0);
    const clock = new FakeClock(fixedNow);
    const tokenStore = new InMemoryTokenStore();
    const oauthManager = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      clock,
    });
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });
    stopCallbacks.push(async () => rateGovernor.dispose());

    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      oauthManager,
      rateGovernor,
      clock,
    });
    const internal = client as unknown as {
      availableToolNames: Set<string>;
      toolSchemasByName: Map<string, Record<string, unknown>>;
      client: object;
      callToolRaw: (toolName: string, args: Record<string, unknown>, opts: { signal?: AbortSignal }) => Promise<unknown>;
    };
    internal.client = {};
    for (const [name, props] of [
      ['get_option_positions', { account_number: { type: 'string' }, nonzero: { type: 'boolean' }, option_ids: { type: 'string' }, cursor: { type: 'string' } }],
      ['get_option_orders', { account_number: { type: 'string' }, order_id: { type: 'string' }, state_group: { type: 'string' }, cursor: { type: 'string' } }],
      ['get_equity_positions', { account_number: { type: 'string' }, nonzero: { type: 'boolean' }, cursor: { type: 'string' } }],
    ] as const) {
      internal.availableToolNames.add(name);
      internal.toolSchemasByName.set(name, props as Record<string, unknown>);
    }

    const calls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
    internal.callToolRaw = async (toolName, args, opts) => {
      if (opts?.signal?.aborted) {
        throw new Error('aborted');
      }
      calls.push({ toolName, args });

      if (toolName === 'get_option_positions') {
        if (args.account_number === 'ACCT-LOOP') {
          if (!args.cursor) {
            return {
              data: {
                positions: [{ option_id: 'opt-loop-1', chain_symbol: 'SPY', quantity: '1', type: 'long', average_price: '100' }],
                next: '  cur-A  ',
              },
            };
          }
          if (args.cursor === 'cur-A') {
            return {
              data: {
                positions: [{ option_id: 'opt-loop-2', chain_symbol: 'SPY', quantity: '2', type: 'long', average_price: '120' }],
                next: 'cur-B',
              },
            };
          }
          return {
            data: {
              positions: [{ option_id: 'opt-loop-1', chain_symbol: 'SPY', quantity: '1', type: 'long', average_price: '100' }],
              next: 'cur-A', // Cycle back to cur-A!
            },
          };
        }
        // Filtered option_ids MUST stay single-page fast even if next is returned
        if (args.option_ids) {
          return {
            data: {
              positions: [{ option_id: 'opt-filtered', chain_symbol: 'SPY', quantity: '3', type: 'long', average_price: '150' }],
              next: 'should-not-follow',
            },
          };
        }
        // Multi-page positions with overlap + outer { data: [...], next } envelope on page 2
        if (!args.cursor) {
          return {
            data: {
              positions: [
                { option_id: 'opt-p1', chain_symbol: 'SPY', quantity: '2', type: 'long', average_price: '200' },
                { option_id: 'opt-dup', chain_symbol: 'QQQ', quantity: '1', type: 'short', average_price: '-150' },
              ],
              next: 'pos-cur-2',
            },
          };
        }
        if (args.cursor === 'pos-cur-2') {
          return {
            data: [
              { option_id: 'opt-dup', chain_symbol: 'QQQ', quantity: '1', type: 'short', average_price: '-150' },
              { option_id: 'opt-p2', chain_symbol: 'NVDA', quantity: '4', type: 'long', average_price: '300' },
            ],
            next: 'pos-cur-3',
          };
        }
        return {
          data: {
            positions: [{ option_id: 'opt-p3', chain_symbol: 'SPX', quantity: '1', type: 'long', average_price: '1200' }],
            next: null,
          },
        };
      }

      if (toolName === 'get_option_orders') {
        if (args.order_id) {
          return {
            data: {
              orders: [{ id: String(args.order_id), account_number: 'ACCT-1', chain_symbol: 'SPY', quantity: '1', price: '1.50', state: 'confirmed', legs: [{ option_id: 'opt-1', side: 'buy', position_effect: 'open' }] }],
              next: 'must-ignore-for-single-id',
            },
          };
        }
        if (args.account_number === 'ACCT-ORD-LOOP') {
          if (!args.cursor) {
            return {
              orders: [{ id: 'ord-l1', account_number: 'ACCT-ORD-LOOP', chain_symbol: 'SPY', quantity: '1', price: '1.00', state: 'filled', legs: [{ option_id: 'opt-1', side: 'buy', position_effect: 'open' }] }],
              next: 'ord-A',
            };
          }
          return {
            orders: [{ id: 'ord-l2', account_number: 'ACCT-ORD-LOOP', chain_symbol: 'SPY', quantity: '1', price: '1.10', state: 'confirmed', legs: [{ option_id: 'opt-2', side: 'sell', position_effect: 'close' }] }],
            next: 'ord-A', // Cycle!
          };
        }
        if (!args.cursor) {
          return {
            data: {
              orders: [
                { id: 'ord-1', account_number: 'ACCT-1', chain_symbol: 'SPY', quantity: '1', price: '2.00', state: 'filled', legs: [{ option_id: 'opt-1', side: 'buy', position_effect: 'open' }] },
                { id: 'ord-dup', account_number: 'ACCT-1', chain_symbol: 'SPY', quantity: '1', price: '2.10', state: 'cancelled', legs: [{ option_id: 'opt-1', side: 'buy', position_effect: 'open' }] },
              ],
              next: 'ord-cur-2',
            },
          };
        }
        return {
          data: {
            orders: [
              { id: 'ord-dup', account_number: 'ACCT-1', chain_symbol: 'SPY', quantity: '1', price: '2.10', state: 'cancelled', legs: [{ option_id: 'opt-1', side: 'buy', position_effect: 'open' }] },
              { id: 'ord-gtc-working', account_number: 'ACCT-1', chain_symbol: 'SPX', quantity: '2', price: '15.00', state: 'confirmed', legs: [{ option_id: 'opt-spx', side: 'sell', position_effect: 'close' }] },
            ],
            next: null,
          },
        };
      }

      if (toolName === 'get_equity_positions') {
        if (!args.cursor) {
          return {
            data: {
              positions: [
                { symbol: 'AAPL', quantity: '10', average_buy_price: '190.00' },
                { symbol: 'MSFT', quantity: '5', average_buy_price: '400.00' },
              ],
              next: 'eq-cur-2',
            },
          };
        }
        if (args.cursor === 'eq-cur-2') {
          return {
            data: {
              positions: [
                { symbol: 'msft', quantity: '5', average_buy_price: '400.00' }, // duplicate across pages
                { symbol: 'NVDA', quantity: '20', average_buy_price: '120.00' },
              ],
              next: 'eq-cur-2', // self-loop!
            },
          };
        }
        throw new Error('should never loop past seen cursor');
      }

      return { data: {} };
    };

    // 1. Multi-page getOptionPositions collects all 4 unique positions across 3 pages (including outer { data: [...], next })
    const allOptPos = await client.getOptionPositions('ACCT-1', RequestLane.INTERACTIVE);
    expect(allOptPos.map((p) => p.optionId)).toEqual(['opt-p1', 'opt-dup', 'opt-p2', 'opt-p3']);

    // 2. Cursor cycle guard terminates cleanly on trimmed repeated cursor
    const loopPos = await client.getOptionPositions('ACCT-LOOP', RequestLane.INTERACTIVE);
    expect(loopPos.map((p) => p.optionId)).toEqual(['opt-loop-1', 'opt-loop-2']);

    // 3. Filtered optionIds stays strictly single-page fast (1 call, ignores next)
    calls.length = 0;
    const filteredPos = await client.getOptionPositions('ACCT-1', RequestLane.URGENT_TRADING, undefined, ['opt-filtered']);
    expect(filteredPos.map((p) => p.optionId)).toEqual(['opt-filtered']);
    expect(calls.filter((c) => c.toolName === 'get_option_positions')).toHaveLength(1);

    // 4. Multi-page getOptionOrders retrieves page-2 working GTC order & deduplicates by brokerOrderId
    const allOrders = await client.getOptionOrders('ACCT-1', RequestLane.INTERACTIVE);
    expect(allOrders.map((o) => o.brokerOrderId)).toEqual(['ord-1', 'ord-dup', 'ord-gtc-working']);

    // 5. getOptionOrders cycle guard terminates cleanly
    const loopOrders = await client.getOptionOrders('ACCT-ORD-LOOP', RequestLane.INTERACTIVE);
    expect(loopOrders.map((o) => o.brokerOrderId)).toEqual(['ord-l1', 'ord-l2']);

    // 6. getOptionOrderById stays single-page fast
    calls.length = 0;
    const singleOrd = await client.getOptionOrderById('ord-1', 'ACCT-1', RequestLane.URGENT_TRADING);
    expect(singleOrd?.brokerOrderId).toBe('ord-1');
    expect(calls.filter((c) => c.toolName === 'get_option_orders')).toHaveLength(1);

    // 7. Multi-page getEquityPositions deduplicates case-insensitively and stops on self-loop cursor
    const eqPos = await client.getEquityPositions('ACCT-1', RequestLane.INTERACTIVE);
    expect(eqPos.map((p) => p.symbol)).toEqual(['AAPL', 'MSFT', 'NVDA']);

    // 8. Aborted signal rejects before invoking callToolRaw
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    await expect(client.getOptionPositions('ACCT-1', RequestLane.INTERACTIVE, undefined, undefined, abortedCtrl.signal)).rejects.toThrow(/aborted/i);
    await expect(client.getOptionOrders('ACCT-1', RequestLane.INTERACTIVE, { signal: abortedCtrl.signal })).rejects.toThrow(/aborted/i);
    await expect(client.getEquityPositions('ACCT-1', RequestLane.INTERACTIVE, abortedCtrl.signal)).rejects.toThrow(/aborted/i);

    // 9. When tool schema omits `cursor`, pagination cleanly stops after page 1
    internal.toolSchemasByName.set('get_option_positions', { account_number: { type: 'string' }, nonzero: { type: 'boolean' } });
    calls.length = 0;
    const noCursorPos = await client.getOptionPositions('ACCT-1', RequestLane.INTERACTIVE);
    expect(noCursorPos.map((p) => p.optionId)).toEqual(['opt-p1', 'opt-dup']);
    expect(calls.filter((c) => c.toolName === 'get_option_positions')).toHaveLength(1);

    // 10. normalizeOptionPosition preserves previous_close_price when quoteOverride.priorCloseSubCents === 0
    const posWithZeroOverrideClose = normalizeOptionPosition(
      {
        option_id: 'opt-keep-close',
        chain_symbol: 'SPY',
        quantity: '1',
        type: 'long',
        average_price: '200.00',
        previous_close_price: '2.15',
      },
      'ACCT-1',
      fixedNow,
      {
        optionId: 'opt-keep-close',
        chainId: 'c1',
        symbol: 'SPY',
        expirationDate: '2026-12-18',
        strikeSubCents: 6_000_000,
        optionType: 'call',
        multiplier: 100,
        minTicks: { belowTickSubCents: 100, aboveTickSubCents: 100, cutoffPriceSubCents: 0 },
        bidSubCents: 22_000,
        askSubCents: 22_500,
        markSubCents: 22_250,
        lastTradeSubCents: 22_200,
        priorCloseSubCents: 0, // from >20 batch
        bidSize: 10,
        askSize: 10,
        delta: 0.5,
        gamma: 0.02,
        theta: -0.05,
        vega: 0.1,
        impliedVolatility: 0.2,
        openInterest: 100,
        volume: 50,
        quoteAsOfMs: fixedNow,
      },
    );
    expect(posWithZeroOverrideClose?.priorCloseSubCents).toBe(21_500);
  });

  it('Round 2 audit: marketPulse mirrors VIX/SPX/NDX into underlyingQuotesCache without clobbering fresher quotes, ATM priorCloseSubCents cold-start backfill runs once per ET day, and real HTTP POST /api/v1/chain/select succeeds without spurious abort', async () => {
    const fixedNow = Date.UTC(2026, 11, 18, 4, 58, 0); // 2026-12-17 23:58:00 ET (120s before ET midnight rollover!)
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: fixedNow, devBypassToken: 'r2-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    // Ensure SPY first expiration has 25 strikes (50 contracts) so loadChain triggers a >20 batch (omitting closes)
    const seedState = sim.getSeedBrokerState();
    const spyChain = [...seedState.chains.values()].find((c) => c.symbol === 'SPY')!;
    const firstExp = spyChain.expirationDates[0]!;
    const existingStrikes = new Set(
      [...seedState.instruments.values()]
        .filter((i) => i.symbol === 'SPY' && i.expirationDate === firstExp)
        .map((i) => i.strikeSubCents),
    );
    const baseStrike = [...existingStrikes].sort((a, b) => a - b)[0] ?? 5_800_000;
    let nextStrike = baseStrike - 10_000;
    let synIdx = 1;
    while (existingStrikes.size < 25) {
      while (existingStrikes.has(nextStrike) || nextStrike <= 10_000) {
        nextStrike += 10_000;
      }
      existingStrikes.add(nextStrike);
      for (const optType of ['call', 'put'] as const) {
        const oid = `opt-r2-spy-${synIdx++}-${optType}`;
        seedState.instruments.set(oid, {
          optionId: oid,
          chainId: spyChain.chainId,
          symbol: 'SPY',
          expirationDate: firstExp,
          strikeSubCents: nextStrike,
          optionType: optType,
          multiplier: 100,
          minTicks: spyChain.minTicks,
          state: 'active',
          tradability: 'tradable',
        });
        seedState.quotes.set(oid, {
          optionId: oid,
          bidSubCents: 14_000,
          askSubCents: 14_500,
          markSubCents: 14_250,
          lastTradeSubCents: 14_200,
          priorCloseSubCents: 13_750,
          bidSize: 40,
          askSize: 45,
          delta: optType === 'call' ? 0.5 : -0.5,
          gamma: 0.03,
          theta: -0.07,
          vega: 0.11,
          impliedVolatility: 0.21,
          openInterest: 500,
          volume: 120,
          updatedAtMs: fixedNow,
        });
      }
      nextStrike -= 10_000;
    }
    seedState.optionPositions.clear();

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'r2-tok',
      refreshToken: null,
      expiresAtMs: fixedNow + 86_400_000 * 5,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(fixedNow);
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 30_000, // Keep periodic ticks out of the way while testing loadChain + enrichment
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    // Stub getIndexQuotes on mcpClient so we deterministically control VIX/SPX/NDX pulse prices and timestamps
    const mcpClientAny = ctx.mcpClient as unknown as {
      getIndexQuotes: (symbols: string[], lane?: RequestLane, signal?: AbortSignal) => Promise<Array<{
        symbol: string;
        priceSubCents: number;
        prevCloseSubCents: number;
        changePct: number;
        updatedAtMs?: number;
      }>>;
    };
    let indexPulsePrices = { VIX: 185_000, SPX: 60_100_000, NDX: 215_000_000 };
    let indexPulseUpdatedAtMs = fixedNow;
    mcpClientAny.getIndexQuotes = async (symbols) =>
      symbols.map((s) => {
        const upper = s.toUpperCase() as keyof typeof indexPulsePrices;
        const price = indexPulsePrices[upper] ?? 100_000;
        return {
          symbol: upper,
          priceSubCents: price,
          prevCloseSubCents: price - 10_000,
          changePct: 0.5,
          updatedAtMs: indexPulseUpdatedAtMs,
        };
      });

    await settleClock(ctx.initializeConnection());
    // Drain background follow-ups (ATM priorClose backfill + marketPulse enrichment)
    for (let i = 0; i < 60; i++) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }

    // 1. Verify marketPulse mirrored VIX, SPX, NDX into snapshot.underlyingQuotes!
    const snapAfterInit = ctx.buildSnapshot();
    expect(snapAfterInit.underlyingQuotes.VIX).toBe(185_000);
    expect(snapAfterInit.underlyingQuotes.SPX).toBe(60_100_000);
    expect(snapAfterInit.underlyingQuotes.NDX).toBe(215_000_000);

    // 2. Verify ATM priorCloseSubCents cold-start backfill populated the closest 20 contracts via a single <=20 call!
    const quoteCallsInit = sim.getCallLog().filter((c) => c.toolName === 'get_option_quotes');
    const fiftyBatchCall = quoteCallsInit.find((c) => {
      const ids = (c.args.instrument_ids ?? c.args.option_ids) as string[];
      return ids.length === 50;
    });
    const atmBackfillCall = quoteCallsInit.find((c) => {
      const ids = (c.args.instrument_ids ?? c.args.option_ids) as string[];
      return ids.length > 0 && ids.length <= 20;
    });
    expect(fiftyBatchCall).toBeDefined();
    expect(atmBackfillCall).toBeDefined();
    const backfilledIds = (atmBackfillCall?.args.instrument_ids ?? atmBackfillCall?.args.option_ids) as string[];
    expect(backfilledIds).toHaveLength(20);

    const chainAfterBackfill = snapAfterInit.activeChain!;
    const byOptId = new Map<string, number>();
    for (const row of chainAfterBackfill.strikes) {
      if (row.call) byOptId.set(row.call.optionId, row.call.priorCloseSubCents);
      if (row.put) byOptId.set(row.put.optionId, row.put.priorCloseSubCents);
    }
    for (const id of backfilledIds) {
      expect(byOptId.get(id)).toBeGreaterThan(0);
    }

    // 3. Real HTTP POST /api/v1/chain/select (proves reply.raw close handler NEVER spuriously aborts with 409!)
    // Also verifies radius alias, expiration: null, and case-insensitive settlement: 'PM'
    const listenInfo = await ctx.listen(0);
    const realBootRes = await fetch(`${listenInfo.url}/api/v1/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: ctx.getInitialBootCode() }),
    });
    expect(realBootRes.status).toBe(200);
    const realBootJson = (await realBootRes.json()) as { csrfToken: string };
    const setCookieHeader = realBootRes.headers.get('set-cookie')!;
    const cookiePair = setCookieHeader.split(';')[0]!;

    sim.clearCallLog();
    const realPostChainRes = await fetch(`${listenInfo.url}/api/v1/chain/select`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
        'x-csrf-token': realBootJson.csrfToken,
      },
      body: JSON.stringify({
        symbol: 'SPY',
        expiration: null,
        radius: 12,
        settlement: 'PM',
      }),
    });
    expect(realPostChainRes.status).toBe(200);
    const realPostChainJson = (await realPostChainRes.json()) as { ok: boolean; activeChain: { symbol: string; strikes: unknown[] } };
    expect(realPostChainJson.ok).toBe(true);
    expect(realPostChainJson.activeChain.symbol).toBe('SPY');
    expect(realPostChainJson.activeChain.strikes).toHaveLength(25);

    // Same ET day reload MUST NOT trigger a redundant <=20 ATM priorClose backfill call!
    for (let i = 0; i < 30; i++) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }
    const postReloadQuoteCalls = sim.getCallLog().filter((c) => c.toolName === 'get_option_quotes');
    expect(postReloadQuoteCalls).toHaveLength(1);
    const postReloadIds = (postReloadQuoteCalls[0]?.args.instrument_ids ?? postReloadQuoteCalls[0]?.args.option_ids) as string[];
    expect(postReloadIds).toHaveLength(50);

    // 4. Verify marketPulse does NOT clobber a fresher underlying quote when pulse broker timestamp is older
    // Advance 25s (> 20s MARKET_PULSE_TTL_MS), push a fresher SPX quote via getEquityQuotes-style write, then let older pulse run
    await clock.advance(25_000);
    const newerSpxPrice = 60_555_000;
    indexPulsePrices = { VIX: 190_000, SPX: newerSpxPrice, NDX: 216_000_000 };
    indexPulseUpdatedAtMs = clock.now();
    await settleClock(ctx.refreshAll(RequestLane.INTERACTIVE));
    for (let i = 0; i < 30; i++) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }
    expect(ctx.buildSnapshot().underlyingQuotes.SPX).toBe(newerSpxPrice);

    // Now advance 25s and return an OLDER broker updatedAtMs for SPX -> must NOT clobber newerSpxPrice!
    await clock.advance(25_000);
    indexPulsePrices = { VIX: 195_000, SPX: 59_000_000, NDX: 217_000_000 };
    indexPulseUpdatedAtMs = fixedNow - 60_000; // Strictly older broker timestamp!
    await settleClock(ctx.refreshAll(RequestLane.INTERACTIVE));
    for (let i = 0; i < 30; i++) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }
    expect(ctx.buildSnapshot().underlyingQuotes.SPX).toBe(newerSpxPrice);

    // 5. Cross ET midnight (+90s -> 2026-12-18 00:00:xx ET):
    //    First verify urgent saga pauses ATM backfill; then after urgent saga ends, next reload runs ATM backfill once for the new ET date!
    await clock.advance(90_000);
    sim.clearCallLog();
    ctx.rateGovernor.beginUrgentSaga();
    const sagaChainRes = await settleClock(
      fetch(`${listenInfo.url}/api/v1/chain/select`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: cookiePair,
          'x-csrf-token': realBootJson.csrfToken,
        },
        body: JSON.stringify({ symbol: 'SPY', strikeRadius: 12 }),
      }),
    );
    expect(sagaChainRes.status).toBe(200);
    for (let i = 0; i < 10; i++) {
      await new Promise<void>((r) => setImmediate(r));
    }
    // During active urgent saga, ZERO <=20 ATM backfill calls should be issued
    expect(
      sim.getCallLog().filter((c) => {
        if (c.toolName !== 'get_option_quotes') return false;
        const ids = (c.args.instrument_ids ?? c.args.option_ids) as string[];
        return ids.length <= 20;
      }),
    ).toHaveLength(0);
    ctx.rateGovernor.endUrgentSaga();

    // Now reload with no urgent saga on the new ET date -> yesterday's priorClose is NOT carried over AND ATM backfill runs once!
    sim.clearCallLog();
    const nextDayRes = await settleClock(
      fetch(`${listenInfo.url}/api/v1/chain/select`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: cookiePair,
          'x-csrf-token': realBootJson.csrfToken,
        },
        body: JSON.stringify({ symbol: 'SPY', strikeRadius: 12 }),
      }),
    );
    expect(nextDayRes.status).toBe(200);
    for (let i = 0; i < 60; i++) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }
    const nextDayQuoteCalls = sim.getCallLog().filter((c) => c.toolName === 'get_option_quotes');
    const nextDayBackfill = nextDayQuoteCalls.find((c) => {
      const ids = (c.args.instrument_ids ?? c.args.option_ids) as string[];
      return ids.length === 20;
    });
    expect(nextDayBackfill).toBeDefined();
  });

  it('Round-3 #4: OAuthManager serializes saveBundle/logout via storeMutex and revokes tokens from concurrent refresh or callback', async () => {
    const sim = new FakeRobinhoodMcpServer({ port: 0 });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const revokedTokens: string[] = [];
    let holdTokenPost = false;
    let releaseTokenPost: (() => void) | null = null;
    let tokenPostEntered: (() => void) | null = null;

    const interceptingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/oauth2/revoke')) {
        if (init?.body) {
          const params = new URLSearchParams(String(init.body));
          const tok = params.get('token');
          if (tok) revokedTokens.push(tok);
        }
        return new Response(null, { status: 200 });
      }
      if (url.includes('/oauth2/token') && holdTokenPost) {
        tokenPostEntered?.();
        await new Promise<void>((resolve) => {
          releaseTokenPost = resolve;
        });
      }
      const res = await fetch(input, init);
      if (url.includes('/.well-known/oauth-authorization-server') && res.ok) {
        const json = (await res.json()) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ ...json, revocation_endpoint: `${addr.baseUrl}/oauth2/revoke/` }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return res;
    };

    // Wrap tokenStore so we can also pause inside tokenStore.save() to test mutex serialization!
    let holdSave = false;
    let releaseSave: (() => void) | null = null;
    let saveEntered: (() => void) | null = null;
    const innerStore = new InMemoryTokenStore();
    const racingStore: TokenStore = {
      backendName: 'memory-racing',
      async load() {
        return innerStore.load();
      },
      async save(bundle) {
        if (holdSave) {
          saveEntered?.();
          await new Promise<void>((resolve) => {
            releaseSave = resolve;
          });
        }
        await innerStore.save(bundle);
      },
      async clear() {
        await innerStore.clear();
      },
    };

    const oauth = new OAuthManager({
      mcpUrl: addr.mcpUrl,
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore: racingStore,
      fetchFn: interceptingFetch,
    });

    // Initial login
    const { authorizeUrl, state } = await oauth.startAuth();
    const authRes = await fetch(authorizeUrl, { redirect: 'manual' });
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    await oauth.handleCallback(code, state);
    const initialBundle = (await innerStore.load())!;
    expect(initialBundle.accessToken).toBeTruthy();

    // --- Race A: logout() runs while refresh HTTP POST /oauth/token is in flight ---
    holdTokenPost = true;
    const refreshEnteredP = new Promise<void>((r) => {
      tokenPostEntered = r;
    });
    const refreshPromise = oauth.getValidAccessToken({
      forceRefresh: true,
      failedToken: initialBundle.accessToken,
    });
    await refreshEnteredP;

    // Logout runs while refresh is awaiting /oauth/token
    await oauth.logout();
    holdTokenPost = false;
    releaseTokenPost?.();

    await expect(refreshPromise).rejects.toBeInstanceOf(AuthRequiredError);
    // Token store and cached status MUST stay logged out, and the newly minted refresh token MUST be revoked!
    expect(await innerStore.load()).toBeNull();
    expect((await oauth.getAuthStatus()).authenticated).toBe(false);
    // Revoked both the old token during logout AND the newly issued token from the superseded refresh!
    expect(revokedTokens.length).toBeGreaterThanOrEqual(2);

    // --- Race B: logout() runs while handleCallback() POST /oauth/token is in flight ---
    revokedTokens.length = 0;
    const login2 = await oauth.startAuth();
    const authRes2 = await fetch(login2.authorizeUrl, { redirect: 'manual' });
    const code2 = new URL(authRes2.headers.get('location')!).searchParams.get('code')!;

    holdTokenPost = true;
    const cbEnteredP = new Promise<void>((r) => {
      tokenPostEntered = r;
    });
    const cbPromise = oauth.handleCallback(code2, login2.state);
    await cbEnteredP;

    await oauth.logout();
    holdTokenPost = false;
    releaseTokenPost?.();

    await expect(cbPromise).rejects.toBeInstanceOf(AuthRequiredError);
    expect(await innerStore.load()).toBeNull();
    expect((await oauth.getAuthStatus()).authenticated).toBe(false);
    // Newly obtained callback token was revoked instead of saved!
    expect(revokedTokens.length).toBeGreaterThanOrEqual(1);

    // --- Race C: logout() invoked while tokenStore.save() is mid-flight inside storeMutex ---
    revokedTokens.length = 0;
    const login3 = await oauth.startAuth();
    const authRes3 = await fetch(login3.authorizeUrl, { redirect: 'manual' });
    const code3 = new URL(authRes3.headers.get('location')!).searchParams.get('code')!;

    holdSave = true;
    const saveEnteredP = new Promise<void>((r) => {
      saveEntered = r;
    });
    const cb3Promise = oauth.handleCallback(code3, login3.state);
    await saveEnteredP;

    // Kick off logout while tokenStore.save() is paused; storeMutex ensures clear() runs strictly AFTER save()!
    const logout3Promise = oauth.logout();
    await new Promise<void>((r) => setImmediate(r));
    holdSave = false;
    releaseSave?.();

    await expect(cb3Promise).rejects.toBeInstanceOf(AuthRequiredError);
    await logout3Promise;
    expect(await innerStore.load()).toBeNull();
    expect((await oauth.getAuthStatus()).authenticated).toBe(false);
    expect(revokedTokens.length).toBeGreaterThanOrEqual(1);
  });

  it('Round-3 #6/#9: KeychainTokenStore distinguishes transient errors (TemporaryTokenStoreError) vs not-found, retries failed deletion, writes 0600 .logged-out marker, and surfaces logout warning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rh-kc-r3-'));
    tempDirs.push(dir);
    let fakeNow = 1_780_000_000_000;

    let keychainRaw: string | undefined;
    let getPasswordMode: 'ok' | 'not_found' | 'locked' = 'not_found';
    let deleteFailCountRemaining = 0;
    let deleteAttempts = 0;

    const fakeEntry: KeyringEntryLike = {
      async getPassword() {
        if (getPasswordMode === 'not_found') {
          throw new Error('errSecItemNotFound (-25300): No matching entry found');
        }
        if (getPasswordMode === 'locked') {
          throw new Error('errSecInteractionNotAllowed (-25308): Keychain is locked');
        }
        return keychainRaw;
      },
      async setPassword(pw: string) {
        keychainRaw = pw;
      },
      async deleteCredential() {
        deleteAttempts += 1;
        if (deleteFailCountRemaining > 0) {
          deleteFailCountRemaining -= 1;
          throw new Error('errSecAuthFailed (-25293): Keychain busy');
        }
        keychainRaw = undefined;
        return true;
      },
    };

    const store = new KeychainTokenStore({
      dataDir: dir,
      entryFactory: async () => fakeEntry,
      now: () => fakeNow,
    });

    // 1. Item not found -> normal null (NOT TemporaryTokenStoreError)
    getPasswordMode = 'not_found';
    expect(await store.load()).toBeNull();

    // 2. Seed a valid bundle in Keychain, then lock Keychain -> throws TemporaryTokenStoreError!
    const seededBundle: StoredTokenBundle = {
      accessToken: 'kc-access-1',
      refreshToken: 'kc-refresh-1',
      expiresAtMs: fakeNow + 3_600_000,
      savedAtMs: fakeNow,
      clientId: 'kc-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: 'https://agent.robinhood.com',
    };
    await store.save(seededBundle);
    getPasswordMode = 'locked';

    const authRequiredReasons: string[] = [];
    const warnings: string[] = [];
    const oauth = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore: store,
      clock: new FakeClock(fakeNow),
      onAuthRequired: (r) => authRequiredReasons.push(r),
      onWarning: (w) => warnings.push(w),
    });

    // First call while locked throws TemporaryTokenStoreError and MUST NOT poison bundleLoaded=true or emit AUTH_REQUIRED!
    await expect(oauth.getValidAccessToken()).rejects.toBeInstanceOf(TemporaryTokenStoreError);
    expect(authRequiredReasons).toHaveLength(0);

    // Unlock Keychain -> next call retries load() and succeeds immediately!
    getPasswordMode = 'ok';
    expect(await oauth.getValidAccessToken()).toBe('kc-access-1');

    // 3. Finding #9: First delete fails, retry succeeds -> clean logout with no warning and no .logged-out marker
    deleteAttempts = 0;
    deleteFailCountRemaining = 1;
    const cleanLogoutRes = await oauth.logout();
    expect(deleteAttempts).toBe(2);
    expect(cleanLogoutRes.warning).toBeUndefined();
    expect(warnings).toHaveLength(0);

    // 4. Finding #9: Both delete attempts fail -> atomic 0600 .logged-out marker written, stale Keychain bundle ignored, warning surfaced!
    fakeNow += 10_000;
    await store.save({ ...seededBundle, accessToken: 'kc-access-2', savedAtMs: fakeNow });
    const oauth2 = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore: store,
      clock: new FakeClock(fakeNow),
      onWarning: (w) => warnings.push(w),
    });
    expect(await oauth2.getValidAccessToken()).toBe('kc-access-2');

    fakeNow += 5_000;
    deleteAttempts = 0;
    deleteFailCountRemaining = 5; // Both attempts fail!
    const failedDelLogoutRes = await oauth2.logout();
    expect(deleteAttempts).toBe(2);
    expect(failedDelLogoutRes.warning).toMatch(/Keychain deletion failed/i);
    expect(warnings.some((w) => /Keychain deletion failed/i.test(w))).toBe(true);

    // .logged-out marker exists with 0600 permissions (on POSIX) and valid JSON timestamp
    const markerStat = statSync(store.loggedOutMarkerPath);
    expect(markerStat.size).toBeGreaterThan(0);
    if (process.platform !== 'win32') {
      expect(markerStat.mode & 0o777).toBe(0o600);
    }
    const markerJson = JSON.parse(readFileSync(store.loggedOutMarkerPath, 'utf8')) as { loggedOutAtMs: number };
    expect(markerJson.loggedOutAtMs).toBe(fakeNow);

    // Even though Keychain still holds stale 'kc-access-2', a fresh load() MUST ignore it and return null!
    expect(keychainRaw).toContain('kc-access-2');
    expect(await store.load()).toBeNull();

    // Next successful save() clears .logged-out marker and restores loading!
    fakeNow += 5_000;
    await store.save({ ...seededBundle, accessToken: 'kc-access-3', savedAtMs: fakeNow });
    expect((await store.load())?.accessToken).toBe('kc-access-3');
  });

  it('Round-3 #7: POST /api/v1/orders/flatten returns HTTP 422 and ok:false when flatten order is REJECTED', async () => {
    const sim = new FakeRobinhoodMcpServer({ port: 0 });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const fixedNow = Date.UTC(2026, 5, 16, 15, 0, 0);
    const tokenStore = new InMemoryTokenStore({
      accessToken: 'r3-flatten-tok',
      refreshToken: null,
      expiresAtMs: fixedNow + 86_400_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock: new FakeClock(fixedNow),
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    await ctx.initializeConnection();
    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      payload: { code: ctx.getInitialBootCode() },
    });
    expect(bootRes.statusCode).toBe(200);
    const bootJson = bootRes.json() as { csrfToken: string };
    const cookie = bootRes.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!;
    const authHeaders = {
      cookie: `${SESSION_COOKIE_NAME}=${cookie.value}`,
      'x-csrf-token': bootJson.csrfToken,
    };

    // Switch to LIVE mode
    const policyRes = await ctx.app.inject({
      method: 'PUT',
      url: '/api/v1/policy',
      headers: authHeaders,
      payload: { mode: 'LIVE' },
    });
    expect(policyRes.statusCode).toBe(200);

    const snap = ctx.buildSnapshot();
    const accountNumber = snap.activeAccountNumber ?? 'SIM-ACC-1';
    const optionId = snap.optionPositions[0]?.optionId ?? 'opt-r3-rej';

    // Stub executionEngine.flattenPosition to return a broker-REJECTED flatten order
    ctx.executionEngine.flattenPosition = async () => ({
      sagaId: 'saga-r3-rej',
      alreadyFlat: false,
      cancelledOrderIds: [],
      haltedForManual: false,
      qtyClosed: 0,
      order: {
        id: 'ord-r3-rej',
        refId: randomUUID(),
        payloadHash: 'hash',
        brokerOrderId: 'brk-r3-rej',
        parentOrderId: null,
        sagaId: 'saga-r3-rej',
        accountNumber,
        optionId,
        contractLabel: 'SPY 550C',
        action: 'STC',
        orderType: 'limit',
        side: 'sell',
        positionEffect: 'close',
        quantity: 2,
        filledQuantity: 0,
        limitPriceSubCents: 10_000,
        multiplier: 100,
        state: 'REJECTED',
        rejectReason: 'Broker rejected close order',
        createdAtMs: fixedNow,
        updatedAtMs: fixedNow,
      },
    });

    const flattenRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/orders/flatten',
      headers: authHeaders,
      payload: {
        accountNumber,
        optionId,
        aggressionTicks: 0,
      },
    });
    expect(flattenRes.statusCode).toBe(422);
    const flattenJson = flattenRes.json() as { ok: boolean; error?: string; order?: { state: string } };
    expect(flattenJson.ok).toBe(false);
    expect(flattenJson.error).toContain('Broker rejected close order');
    expect(flattenJson.order?.state).toBe('REJECTED');

    // NOT_FOUND_EXPIRED and zero-fill CANCELLED also return 422 + ok: false + error reason!
    for (const badState of ['NOT_FOUND_EXPIRED', 'CANCELLED'] as const) {
      ctx.executionEngine.flattenPosition = async () => ({
        sagaId: `saga-r3-${badState}`,
        alreadyFlat: false,
        cancelledOrderIds: [],
        haltedForManual: false,
        qtyClosed: 0,
        reason: `Flatten ended in ${badState}`,
        order: {
          id: `ord-r3-${badState}`,
          refId: randomUUID(),
          payloadHash: 'hash',
          brokerOrderId: null,
          parentOrderId: null,
          sagaId: `saga-r3-${badState}`,
          accountNumber,
          optionId,
          contractLabel: 'SPY 550C',
          action: 'STC',
          orderType: 'limit',
          side: 'sell',
          positionEffect: 'close',
          quantity: 2,
          filledQuantity: 0,
          limitPriceSubCents: 10_000,
          multiplier: 100,
          state: badState,
          rejectReason: null,
          createdAtMs: fixedNow,
          updatedAtMs: fixedNow,
        },
      });
      const r = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/flatten',
        headers: authHeaders,
        payload: { accountNumber, optionId, aggressionTicks: 0 },
      });
      expect(r.statusCode).toBe(422);
      const j = r.json() as { ok: boolean; error?: string };
      expect(j.ok).toBe(false);
      expect(j.error).toContain(`Flatten ended in ${badState}`);
    }
  });

  it('Round-4/5 xreview fixes: held AM-settled SPX position resolves settleOnOpen from chain metadata at startup (SPY active) and RateGovernor honors backgroundRatePerSec=2.0', async () => {
    // 1. RateGovernor honors explicit backgroundRatePerSec: 2.0 (not silently clamped to 1.6)
    const govClock = new FakeClock(Date.UTC(2026, 11, 18, 15, 0, 0));
    const gov = new RateGovernor({ clock: govClock, backgroundRatePerSec: 2.0, backgroundBurst: 3 });
    stopCallbacks.push(async () => gov.dispose());

    let completed = 0;
    const tasks: Promise<number>[] = [];
    // Queue 5 Lane-2 tasks (3 burst + 2 refilled at 2.0 req/s = 1,000ms total; at 1.6 req/s would take 1,250ms!)
    for (let i = 0; i < 5; i++) {
      tasks.push(
        gov.schedule({ lane: RequestLane.BACKGROUND }, async () => {
          completed += 1;
          return completed;
        }),
      );
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toBe(3); // 3 burst consumed immediately
    await govClock.advance(500); // +1.0 token at 2.0 req/s -> 4th executes
    await Promise.resolve();
    expect(completed).toBe(4);
    await govClock.advance(500); // +1.0 token -> 5th executes (would still be waiting at 1.6 req/s!)
    await Promise.resolve();
    expect(completed).toBe(5);
    await Promise.all(tasks);

    // 2. Startup with held AM-settled SPX monthly position while SPY is active chain & settle_on_open is ONLY on chain record
    const friMorning = Date.UTC(2026, 11, 18, 15, 0, 0); // Fri 2026-12-18 10:00 ET
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: friMorning, devBypassToken: 'am-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const clock = new FakeClock(friMorning);
    const tokenStore = new InMemoryTokenStore({
      accessToken: 'am-tok',
      refreshToken: null,
      expiresAtMs: friMorning + 3_600_000,
      clientId: 'am-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: false,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const origGetPositions = ctx.mcpClient.getOptionPositions.bind(ctx.mcpClient);
    const origGetInstByIds = ctx.mcpClient.getOptionInstrumentsByIds.bind(ctx.mcpClient);
    const origGetChains = ctx.mcpClient.getOptionChains.bind(ctx.mcpClient);
    const amOptionId = 'opt-spx-am-20261218-6975c';
    const amChainId = 'chain-spx-am-uuid';

    ctx.mcpClient.getOptionPositions = async (acct, lane, qCache, optIds, sig) => {
      const base = await origGetPositions(acct, lane, qCache, optIds, sig);
      if (optIds && !optIds.includes(amOptionId)) return base;
      return [
        ...base,
        {
          optionId: amOptionId,
          chainId: amChainId,
          accountNumber: acct,
          symbol: 'SPX',
          strikeSubCents: 69_750_000,
          expirationDate: '2026-12-18',
          optionType: 'call',
          positionType: 'long',
          quantity: 1,
          availableQty: 1,
          workingCloseQty: 0,
          collateralHeldQty: 0,
          pendingExerciseQty: 0,
          averageCostPerShareSubCents: 350_000,
          multiplier: 100,
          minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1000, cutoffPriceSubCents: 30_000 },
          bidSubCents: 360_000,
          askSubCents: 365_000,
          markSubCents: 362_500,
          lastTradeSubCents: 362_500,
          priorCloseSubCents: 350_000,
          dte: 0,
          marketValueCents: 362_500,
          unrealizedPnlCents: 12_500,
          unrealizedPnlPct: 3.57,
          quoteAsOfMs: friMorning,
          tradable: true,
        },
      ];
    };
    ctx.mcpClient.getOptionChains = async (symbol, lane, sig) => {
      if (symbol.toUpperCase() === 'SPX') {
        return {
          chainId: 'chain-spxw-pm-uuid',
          symbol: 'SPX',
          expirations: ['2026-12-18'],
          multiplier: 100,
          minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1000, cutoffPriceSubCents: 30_000 },
          isIndex: true,
          chainIdByExpiration: { '2026-12-18': 'chain-spxw-pm-uuid' },
          chainIdsByExpiration: {
            '2026-12-18': [
              { chainId: 'chain-spxw-pm-uuid', chainSymbol: 'SPXW', settleOnOpen: false },
              { chainId: amChainId, chainSymbol: 'SPX', settleOnOpen: true },
            ],
          },
        };
      }
      return origGetChains(symbol, lane, sig);
    };
    ctx.mcpClient.getOptionInstrumentsByIds = async (ids, lane) => {
      const rest = ids.filter((id) => id !== amOptionId);
      const base = rest.length > 0 ? await origGetInstByIds(rest, lane) : [];
      if (ids.includes(amOptionId)) {
        // Instrument payload omits settle_on_open — must be resolved from chainIdsByExpiration!
        base.push({
          optionId: amOptionId,
          chainId: amChainId,
          symbol: 'SPX',
          expirationDate: '2026-12-18',
          strikeSubCents: 69_750_000,
          optionType: 'call',
          multiplier: 100,
          minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1000, cutoffPriceSubCents: 30_000 },
          tradable: true,
          state: 'active',
        });
      }
      return base;
    };

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());
    const snap = ctx.buildSnapshot();
    expect(snap.activeChain?.symbol).toBe('SPY');
    const heldAm = snap.optionPositions.find((p) => p.optionId === amOptionId);
    expect(heldAm).toBeDefined();
    expect(heldAm?.settleOnOpen).toBe(true);
    expect(
      getMarketSessionStatus(friMorning, heldAm?.symbol, heldAm?.expirationDate, heldAm?.settleOnOpen).state,
    ).toBe('CLOSED');
  });

  it('Watchlist CRUD/cap/validation, removed external logo proxy, and SPX GTH vs SPY closed order submit at 08:50 ET', async () => {
    // Wednesday 2026-06-17 08:50 ET (EDT = UTC-4 -> 12:50 UTC): Morning Cboe GTH live for SPX, closed for SPY
    const gthNow = Date.UTC(2026, 5, 17, 12, 50, 0);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: gthNow, devBypassToken: 'gth-wl-tok' });
    const seed = sim.getSeedBrokerState();

    // Seed PLTR + 30 synthetic tickers + OVERFLOW into fake-mcp equityQuotes for watchlist tests
    const extraSymbols = [
      'PLTR',
      'OVERFLOW',
      ...Array.from({ length: 30 }, (_, i) => `T${String(i + 1).padStart(2, '0')}`),
    ];
    for (const sym of extraSymbols) {
      seed.equityQuotes.set(sym, {
        symbol: sym,
        lastPriceSubCents: 1_000_000,
        bidSubCents: 999_900,
        askSubCents: 1_000_100,
        previousCloseSubCents: 990_000,
        sparkline: [99, 100],
        updatedAtMs: gthNow,
      });
    }

    // Seed a non-0DTE SPX option chain/instrument/quote for Morning GTH order submission
    const spxExp = '2026-06-19';
    const spxOptionId = 'opt-spx-gth-20260619-5850c';
    seed.chains.set('chain-spx', {
      chainId: 'chain-spx',
      symbol: 'SPX',
      multiplier: 100,
      minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1000, cutoffPriceSubCents: 30_000 },
      expirationDates: [spxExp],
      baseIv: 0.16,
    });
    seed.instruments.set(spxOptionId, {
      optionId: spxOptionId,
      chainId: 'chain-spx',
      symbol: 'SPX',
      expirationDate: spxExp,
      strikeSubCents: 58_500_000,
      optionType: 'call',
      multiplier: 100,
      minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1000, cutoffPriceSubCents: 30_000 },
      state: 'active',
      tradability: 'tradable',
    });
    seed.quotes.set(spxOptionId, {
      optionId: spxOptionId,
      bidSubCents: 200_000,
      askSubCents: 202_000,
      markSubCents: 201_000,
      lastTradeSubCents: 201_000,
      priorCloseSubCents: 198_000,
      bidSize: 25,
      askSize: 25,
      delta: 0.48,
      gamma: 0.01,
      theta: -2.1,
      vega: 1.8,
      impliedVolatility: 0.16,
      openInterest: 4200,
      volume: 850,
      updatedAtMs: gthNow,
    });

    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const clock = new FakeClock(gthNow);
    const tokenStore = new InMemoryTokenStore({
      accessToken: 'gth-wl-tok',
      refreshToken: null,
      expiresAtMs: gthNow + 86_400_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: false,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());
    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      payload: { code: ctx.getInitialBootCode() },
    });
    expect(bootRes.statusCode).toBe(200);
    const bootJson = bootRes.json() as { csrfToken: string };
    const cookie = bootRes.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!;
    const authHeaders = {
      cookie: `${SESSION_COOKIE_NAME}=${cookie.value}`,
      'x-csrf-token': bootJson.csrfToken,
    };

    // 1. POST /api/v1/watchlist/symbols adds valid ticker PLTR
    const addPltr = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/watchlist/symbols',
        headers: authHeaders,
        payload: { symbol: 'PLTR' },
      }),
    );
    expect(addPltr.statusCode).toBe(200);
    const addPltrJson = addPltr.json() as { ok: boolean; symbol: string; watchlistSymbols: string[] };
    expect(addPltrJson.ok).toBe(true);
    expect(addPltrJson.watchlistSymbols).toContain('PLTR');

    // 2. Nonexistent typo ticker ZZZZZ returns 422 UNKNOWN_SYMBOL and is not saved
    const addBad = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/watchlist/symbols',
        headers: authHeaders,
        payload: { symbol: 'ZZZZZ' },
      }),
    );
    expect(addBad.statusCode).toBe(422);
    expect((addBad.json() as { code: string }).code).toBe('UNKNOWN_SYMBOL');
    expect(ctx.buildSnapshot().watchlistSymbols).not.toContain('ZZZZZ');

    // 3. DELETE /api/v1/watchlist/symbols/IWM removes default ticker and stays removed on GET /api/v1/session
    const delIwm = await ctx.app.inject({
      method: 'DELETE',
      url: '/api/v1/watchlist/symbols/IWM',
      headers: authHeaders,
    });
    expect(delIwm.statusCode).toBe(200);
    expect((delIwm.json() as { watchlistSymbols: string[] }).watchlistSymbols).not.toContain('IWM');

    const sessionAfterDel = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie.value}` },
    });
    expect(sessionAfterDel.statusCode).toBe(200);
    const sessionSnap = (sessionAfterDel.json() as { snapshot: { watchlistSymbols: string[] } }).snapshot;
    expect(sessionSnap.watchlistSymbols).not.toContain('IWM');
    expect(sessionSnap.watchlistSymbols).toContain('PLTR');

    // 4. Fill watchlist to cap (32) and confirm 33rd returns 409 WATCHLIST_FULL
    let currentCount = sessionSnap.watchlistSymbols.length;
    for (let i = 1; currentCount < 32 && i <= 30; i++) {
      const sym = `T${String(i).padStart(2, '0')}`;
      const r = await settleClock(
        ctx.app.inject({
          method: 'POST',
          url: '/api/v1/watchlist/symbols',
          headers: authHeaders,
          payload: { symbol: sym },
        }),
      );
      expect(r.statusCode).toBe(200);
      currentCount = (r.json() as { watchlistSymbols: string[] }).watchlistSymbols.length;
    }
    expect(currentCount).toBe(32);

    const addOverflow = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/watchlist/symbols',
        headers: authHeaders,
        payload: { symbol: 'OVERFLOW' },
      }),
    );
    expect(addOverflow.statusCode).toBe(409);
    expect((addOverflow.json() as { code: string }).code).toBe('WATCHLIST_FULL');

    // 5. External logo proxy route is completely removed (404)
    const logoRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/logos/NVDA',
      headers: authHeaders,
    });
    expect(logoRes.statusCode).toBe(404);

    // 6. Switch to LIVE mode, warm SPX quote, and submit SPX limit order during Morning GTH (08:50 ET)
    const liveRes = await ctx.app.inject({
      method: 'PUT',
      url: '/api/v1/policy',
      headers: authHeaders,
      payload: {
        mode: 'LIVE',
        maxOrderNotionalCents: 10_000_000,
        maxDailyOpenNotionalCents: 20_000_000,
      },
    });
    expect(liveRes.statusCode).toBe(200);

    const snap = ctx.buildSnapshot();
    const activeAcct = snap.activeAccountNumber!;
    expect(activeAcct).toBeTruthy();

    // Warm SPX option quote into server quoteCache
    const warmSpx = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/quotes/warm',
        headers: authHeaders,
        payload: { optionId: spxOptionId },
      }),
    );
    expect(warmSpx.statusCode).toBe(200);

    const spxSubmit = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: {
          refId: randomUUID(),
          intent: {
            accountNumber: activeAcct,
            optionId: spxOptionId,
            symbol: 'SPX',
            expirationDate: spxExp,
            strikeSubCents: 58_500_000,
            optionType: 'call',
            action: 'BTO',
            orderType: 'limit',
            quantity: 1,
            limitPriceSubCents: 201_000,
            timeInForce: 'gfd',
          },
        },
      }),
    );
    expect([200, 201]).toContain(spxSubmit.statusCode);
    const spxPlaceCalls = sim
      .getCallLog()
      .filter((c) => c.toolName === 'place_option_order');
    const spxCall = spxPlaceCalls.find((c) => {
      const args = c.args as Record<string, unknown>;
      const legs = args.legs as Array<Record<string, unknown>> | undefined;
      return args.option_id === spxOptionId || legs?.[0]?.option_id === spxOptionId;
    });
    expect(spxCall).toBeDefined();
    expect(['regular_curb_overnight_hours', 'regular_curb_hours']).toContain(
      (spxCall?.args as Record<string, unknown> | undefined)?.market_hours,
    );

    // 7. SPY at 08:50 ET with ignoreMarketClosed: false returns 422 MARKET_CLOSED
    const spyRow = snap.activeChain?.strikes.find((s) => s.call != null);
    expect(spyRow?.call).toBeDefined();
    const spyCallOpt = spyRow?.call!;
    const spySubmit = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: {
          refId: randomUUID(),
          intent: {
            accountNumber: activeAcct,
            optionId: spyCallOpt.optionId,
            symbol: spyCallOpt.symbol,
            expirationDate: spyCallOpt.expirationDate,
            strikeSubCents: spyCallOpt.strikeSubCents,
            optionType: spyCallOpt.optionType,
            action: 'BTO',
            orderType: 'limit',
            quantity: 1,
            limitPriceSubCents: spyCallOpt.askSubCents,
            timeInForce: 'gfd',
            acknowledge0Dte: true,
            acknowledgeWideSpread: true,
          },
        },
      }),
    );
    expect(spySubmit.statusCode).toBe(422);
    const spyErrJson = spySubmit.json() as {
      error?: string;
      code?: string;
      details?: { checks?: Array<{ code: string }> };
      evaluation?: { checks?: Array<{ code: string }> };
    };
    const spyChecks = spyErrJson.details?.checks ?? spyErrJson.evaluation?.checks ?? [];
    expect(
      spyErrJson.code === 'MARKET_CLOSED' ||
        spyChecks.some((c) => c.code === 'MARKET_CLOSED') ||
        /MARKET_CLOSED|market.*closed/i.test(JSON.stringify(spyErrJson)),
    ).toBe(true);
  });

  it('GET/PATCH /api/v1/preferences shallow-merges keys, persists across GETs, and rejects invalid or oversized payloads with 400', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rh-prefs-test-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'cockpit.sqlite');
    const fixedNow = Date.UTC(2026, 11, 17, 16, 0, 0);
    const clock = new FakeClock(fixedNow);

    const ctx = createApp({
      port: 0,
      mcpUrl: 'http://127.0.0.1:1/mcp/trading',
      isSimServer: true,
      disablePg: true,
      dbPath,
      tokenStore: new InMemoryTokenStore(),
      clock,
      staticDir: null,
      disableBackgroundPolling: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    // Unauthenticated request rejected with 401
    const unauth = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/preferences',
      headers: { host: '127.0.0.1:41973' },
    });
    expect(unauth.statusCode).toBe(401);

    // Bootstrap authenticated session
    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    expect(bootRes.statusCode).toBe(200);
    const { csrfToken } = bootRes.json() as { csrfToken: string };
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const getHeaders = { host: '127.0.0.1:41973', cookie: sessionCookie };
    const authHeaders = { ...getHeaders, 'x-csrf-token': csrfToken };

    // Initial GET returns empty preferences with sqlite storage
    const initialGet = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/preferences',
      headers: getHeaders,
    });
    expect(initialGet.statusCode).toBe(200);
    expect(initialGet.json()).toEqual({
      ok: true,
      storage: 'sqlite',
      preferences: {},
    });

    // Missing CSRF header on PATCH rejected with 403
    const noCsrf = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: getHeaders,
      payload: { safetyMode: 'ARMED_HOLD' },
    });
    expect(noCsrf.statusCode).toBe(403);

    // First PATCH writes safetyMode and deskLayout
    const patch1 = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: authHeaders,
      payload: { safetyMode: 'ARMED_HOLD', deskLayout: 4 },
    });
    expect(patch1.statusCode).toBe(200);
    expect(patch1.json()).toEqual({
      ok: true,
      storage: 'sqlite',
      preferences: { safetyMode: 'ARMED_HOLD', deskLayout: 4 },
    });

    // Second PATCH merges watchlistSort and smartFastPace without clobbering existing keys
    const patch2 = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: authHeaders,
      payload: { watchlistSort: 'asc', smartFastPace: true },
    });
    expect(patch2.statusCode).toBe(200);
    expect(patch2.json()).toEqual({
      ok: true,
      storage: 'sqlite',
      preferences: {
        safetyMode: 'ARMED_HOLD',
        deskLayout: 4,
        watchlistSort: 'asc',
        smartFastPace: true,
      },
    });

    // Subsequent GET confirms persistence
    const afterGet = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/preferences',
      headers: getHeaders,
    });
    expect(afterGet.statusCode).toBe(200);
    expect(afterGet.json()).toEqual({
      ok: true,
      storage: 'sqlite',
      preferences: {
        safetyMode: 'ARMED_HOLD',
        deskLayout: 4,
        watchlistSort: 'asc',
        smartFastPace: true,
      },
    });

    // Rejects invalid payloads (non-object array, empty key, overlong key) with 400
    const badArray = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      payload: JSON.stringify(['not', 'an', 'object']),
    });
    expect(badArray.statusCode).toBe(400);

    const badEmptyKey = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: authHeaders,
      payload: { '': 'empty' },
    });
    expect(badEmptyKey.statusCode).toBe(400);

    const badLongKey = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: authHeaders,
      payload: { ['k'.repeat(65)]: true },
    });
    expect(badLongKey.statusCode).toBe(400);

    // Rejects oversized payload (> 32,768 bytes) with 400
    const oversized = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: authHeaders,
      payload: { blob: 'x'.repeat(33_000) },
    });
    expect(oversized.statusCode).toBe(400);
    expect((oversized.json() as { code: string }).code).toBe('PREFERENCES_TOO_LARGE');

    // Valid preferences remain intact after rejected patches
    const finalGet = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/preferences',
      headers: getHeaders,
    });
    expect(finalGet.statusCode).toBe(200);
    expect((finalGet.json() as { preferences: Record<string, unknown> }).preferences).toEqual({
      safetyMode: 'ARMED_HOLD',
      deskLayout: 4,
      watchlistSort: 'asc',
      smartFastPace: true,
    });
  });

  it('PgSettingsStore persists and atomically merges JSONB settings in local PostgreSQL and degrades cleanly when unreachable', async () => {
    // 1. Unreachable PG degrades gracefully without throwing
    const warnings: string[] = [];
    const badStore = new PgSettingsStore({
      connectionString: 'postgresql://postgres@127.0.0.1:1/nonexistent_better_robinhood',
      logger: { warn: (msg) => warnings.push(msg) },
    });
    expect(await badStore.init()).toBe(false);
    expect(badStore.isReady()).toBe(false);
    expect(await badStore.get('missing')).toBeNull();
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    await badStore.close();

    // 2. Real local PostgreSQL roundtrip (skips cleanly if local PG is unreachable)
    const store = new PgSettingsStore({
      logger: { warn: () => undefined },
    });
    const ready = await store.init();
    if (!ready) {
      await store.close();
      return;
    }

    const testKey = `test_pref_roundtrip_${randomUUID()}`;
    try {
      expect(store.isReady()).toBe(true);
      expect(await store.get(testKey)).toBeNull();

      await store.set(testKey, { safetyMode: 'ARMED_HOLD', deskLayout: 4 });
      expect(await store.get<Record<string, unknown>>(testKey)).toEqual({
        safetyMode: 'ARMED_HOLD',
        deskLayout: 4,
      });

      const merged = await store.mergeJsonObject(testKey, {
        watchlistSort: 'asc',
        smartFastPace: true,
        deskLayout: 2,
      });
      expect(merged).toEqual({
        safetyMode: 'ARMED_HOLD',
        deskLayout: 2,
        watchlistSort: 'asc',
        smartFastPace: true,
      });

      // Verify roundtrip read from PostgreSQL
      const reloaded = await store.get<Record<string, unknown>>(testKey);
      expect(reloaded).toEqual({
        safetyMode: 'ARMED_HOLD',
        deskLayout: 2,
        watchlistSort: 'asc',
        smartFastPace: true,
      });
    } finally {
      await store.delete(testKey);
      await store.close();
    }
  });

  it('WebSocket /ws emits initial SNAPSHOT and broadcasts QUOTE_DELTA frames on fast quote ticks without UNKNOWN placeholders', async () => {
    const fixedNow = Date.UTC(2026, 11, 17, 16, 0, 0);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: fixedNow, devBypassToken: 'ws-sim-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'ws-sim-tok',
      refreshToken: null,
      expiresAtMs: fixedNow + 3_600_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(fixedNow);

    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      disablePg: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 1_500,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());
    await clock.advance(2_000);

    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    expect(bootRes.statusCode).toBe(200);
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;

    const frames: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (frame: Record<string, unknown>) => boolean;
      resolve: (frame: Record<string, unknown>) => void;
    }> = [];

    const waitForFrame = (predicate: (frame: Record<string, unknown>) => boolean) => {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<Record<string, unknown>>((resolve) => {
        waiters.push({ predicate, resolve });
      });
    };

    const ws = await ctx.app.injectWS(
      '/ws',
      {
        headers: {
          host: '127.0.0.1:41973',
          origin: 'http://127.0.0.1:41973',
          cookie: sessionCookie,
        },
      },
      {
        onInit: (sock) => {
          sock.on('message', (raw: unknown) => {
            const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
            frames.push(parsed);
            for (let i = waiters.length - 1; i >= 0; i -= 1) {
              const w = waiters[i]!;
              if (w.predicate(parsed)) {
                waiters.splice(i, 1);
                w.resolve(parsed);
              }
            }
          });
        },
      },
    );
    stopCallbacks.push(async () => {
      ws.close();
    });

    // 1. Initial SNAPSHOT frame arrives immediately upon /ws connect
    const snapFrame = await waitForFrame((f) => f.type === 'SNAPSHOT');
    const snapData = snapFrame.data as { activeAccountNumber?: string; activeChain?: { symbol: string } };
    expect(snapData.activeAccountNumber).toBeTruthy();
    expect(snapData.activeChain?.symbol).toBeTruthy();

    // 2. Advance FakeClock deterministically until runFastBackgroundTick completes -> QUOTE_DELTA frame
    const deltaFrame = await settleClock(waitForFrame((f) => f.type === 'QUOTE_DELTA'));
    const deltaData = deltaFrame.data as {
      serverNowMs: number;
      activeAccountNumber?: string;
      optionQuotes: Array<{ optionId: string; symbol: string; strikeSubCents: number }>;
    };

    expect(deltaData.serverNowMs).toBeGreaterThanOrEqual(fixedNow);
    expect(deltaData.activeAccountNumber).toBe(snapData.activeAccountNumber);
    expect(deltaData.optionQuotes.length).toBeGreaterThan(0);
    for (const q of deltaData.optionQuotes) {
      expect(q.symbol).not.toBe('UNKNOWN');
      expect(q.strikeSubCents).toBeGreaterThan(0);
    }
  });

  it('SqliteLedger.computeExecutionScorecard aggregates SMART Step-1 fill rate, avg chase hops, slippage vs mid, and ACK p50/p95 per account', () => {
    const ledger = new SqliteLedger(':memory:');
    stopCallbacks.push(async () => ledger.close());

    expect(ledger.computeExecutionScorecard('ACCT-1')).toEqual({
      sampleCount: 0,
      smartFillCount: 0,
      step1FillRatePct: null,
      avgChaseSteps: null,
      avgSlippageVsMidSubCents: null,
      p50AckMs: null,
      p95AckMs: null,
    });

    const insertOrderAndTelemetry = (
      id: string,
      accountNumber: string,
      orderType: 'smart_chase' | 'limit' | 'market',
      ackMs: number,
      chaseSteps: number,
      slippageSubCents: number,
      executionStyle?: 'smart_chase' | 'limit' | 'market',
    ) => {
      ledger.insertOrder(
        {
          id,
          refId: `ref-${id}`,
          payloadHash: `hash-${id}`,
          brokerOrderId: `brk-${id}`,
          parentOrderId: null,
          sagaId: null,
          accountNumber,
          optionId: 'opt-1',
          contractLabel: 'SPY 600C',
          action: 'BTO',
          orderType,
          side: 'buy',
          positionEffect: 'open',
          quantity: 1,
          filledQuantity: 1,
          limitPriceSubCents: 20_000,
          multiplier: 100,
          state: 'FILLED',
          rejectReason: null,
          createdAtMs: 1_776_000_000_000,
          updatedAtMs: 1_776_000_000_000,
        },
        { orderType },
      );
      ledger.appendAuditEvent({
        tsMs: 1_776_000_000_100,
        eventType: 'ORDER_FILLED',
        correlationId: `corr-${id}`,
        orderId: id,
        payload: {
          timeToFirstAckMs: ackMs,
          chaseSteps,
          slippageVsMidSubCents: slippageSubCents,
          ...(executionStyle ? { executionStyle } : {}),
        },
      });
    };

    // 4 orders in ACCT-1: 2 SMART (1 step-1, 1 2-hop), 1 market-fallback child carrying executionStyle:'smart_chase' (3 hops), 1 limit
    insertOrderAndTelemetry('o1', 'ACCT-1', 'smart_chase', 120, 0, -200);
    insertOrderAndTelemetry('o2', 'ACCT-1', 'smart_chase', 260, 2, 100);
    insertOrderAndTelemetry('o2-fb', 'ACCT-1', 'market', 300, 3, 250, 'smart_chase');
    insertOrderAndTelemetry('o3', 'ACCT-1', 'limit', 180, 0, -50);
    insertOrderAndTelemetry('o4', 'ACCT-2', 'smart_chase', 900, 3, 500);

    const sc = ledger.computeExecutionScorecard('ACCT-1');
    expect(sc).toEqual({
      sampleCount: 4,
      smartFillCount: 3,
      step1FillRatePct: 33.3,
      avgChaseSteps: 1.67,
      avgSlippageVsMidSubCents: 25,
      p50AckMs: 180,
      p95AckMs: 300,
    });
  });

  it('RateGovernor raises interactive reserve during beginUrgentSaga() to protect Lane-0 headroom and respects retryAfterMs (capped at 2000ms) on Lane-0 retries', async () => {
    // Part 1: Dynamic interactive reserve during urgent saga (default totalBurst=6 -> reserve=4 so >=3 tokens stay ready for Lane 0)
    const clock = new FakeClock(1_000_000);
    const gov = new RateGovernor({
      clock,
      totalBurst: 6,
      totalRatePerSec: 3.6,
      backgroundBurst: 2,
      backgroundRatePerSec: 1.6,
    });
    stopCallbacks.push(async () => gov.dispose());

    gov.beginUrgentSaga();

    // Consume 3 tokens via Lane 0 (6 -> 3 tokens remaining)
    const l0Runs: string[] = [];
    await Promise.all([
      gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => {
        l0Runs.push('u1');
        return 'u1';
      }),
      gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => {
        l0Runs.push('u2');
        return 'u2';
      }),
      gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => {
        l0Runs.push('u3');
        return 'u3';
      }),
    ]);
    expect(l0Runs).toEqual(['u1', 'u2', 'u3']);
    expect(gov.getAvailableTotalTokens()).toBe(3);

    // With 3 tokens left and urgent saga active, Lane 1 requires >=4 tokens so it MUST defer
    let interactiveRan = false;
    const interactivePromise = gov.schedule({ lane: RequestLane.INTERACTIVE }, async () => {
      interactiveRan = true;
      return 'i1';
    });
    await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
    expect(interactiveRan).toBe(false);

    // Meanwhile a Lane 0 urgent call executes IMMEDIATELY from the protected headroom (3 -> 2 tokens)
    const urgentBurst = await gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => 'u4');
    expect(urgentBurst).toBe('u4');
    expect(interactiveRan).toBe(false);
    expect(gov.getAvailableTotalTokens()).toBe(2);

    // Ending the urgent saga drops interactive reserve from 4 back to baseInteractiveReserveMin=3 (for totalBurst>=6):
    // at 2 tokens Lane 1 still defers so Lane-0 headroom stays protected, then runs as soon as tokens refill to >=3 (<4)!
    gov.endUrgentSaga();
    await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
    expect(interactiveRan).toBe(false);

    await clock.advance(280); // 2 + 0.28 * 3.6 = 3.008 >= 3 (still < 4 urgent reserve)
    expect(await interactivePromise).toBe('i1');
    expect(interactiveRan).toBe(true);

    // Part 2: Lane-0 idempotent retries honor err.retryAfterMs (clamped to <=2000ms)
    const retryClock = new FakeClock(2_000_000);
    const retryGov = new RateGovernor({
      clock: retryClock,
      totalBurst: 6,
      totalRatePerSec: 3.6,
      urgentRetryBackoffsMs: [250, 500],
    });
    stopCallbacks.push(async () => retryGov.dispose());

    let attempts = 0;
    const retryPromise = retryGov.schedule(
      { lane: RequestLane.URGENT_TRADING, retryOnRateLimit: true },
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new RateLimitError('429 first', { retryAfterMs: 1_200 });
        }
        if (attempts === 2) {
          throw new RateLimitError('429 huge retry-after', { retryAfterMs: 10_000 });
        }
        return 'ok-after-retries';
      },
    );

    // Attempt 1 runs immediately
    await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
    expect(attempts).toBe(1);

    // 1100ms is well past default 250ms backoff but < 1200ms retryAfterMs -> must NOT retry yet
    await retryClock.advance(1_100);
    expect(attempts).toBe(1);

    // Reaching 1200ms fires attempt 2 (which throws retryAfterMs: 10_000 -> capped at 2_000ms)
    await retryClock.advance(100);
    await new Promise<void>((r) => setImmediate(r));
    expect(attempts).toBe(2);

    // 1900ms < 2000ms cap -> still waiting
    await retryClock.advance(1_900);
    expect(attempts).toBe(2);

    // Reaching 2000ms cap fires attempt 3 and resolves
    await retryClock.advance(100);
    expect(await retryPromise).toBe('ok-after-retries');
    expect(attempts).toBe(3);
  });

  it('runFastTriggerQuoteTick polls armed SPX OPTION_MARK triggers during live Cboe GTH (20:20 ET EXTENDED_CURB) while skipping closed SPY triggers', async () => {
    const thu2020Et = Date.UTC(2026, 11, 18, 1, 20, 0); // Thu 2026-12-17 20:20 ET (live Cboe GTH!)
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: thu2020Et, devBypassToken: 'gth-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const seedState = sim.getSeedBrokerState();
    const agenticAcct = [...seedState.accounts.values()].find((a) => a.agenticAllowed)!;

    // Seed a live PM-settled SPX option contract & long position (next trading day expiration = 2026-12-18)
    const spxChainId = 'chain-spx-gth-test';
    const spxOptId = 'opt-spx-gth-20261218-6000c';
    seedState.chains.set(spxChainId, {
      chainId: spxChainId,
      symbol: 'SPX',
      multiplier: 100,
      minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1_000, cutoffPriceSubCents: 30_000 },
      expirationDates: ['2026-12-18'],
      baseIv: 0.16,
    });
    seedState.instruments.set(spxOptId, {
      optionId: spxOptId,
      chainId: spxChainId,
      symbol: 'SPX',
      expirationDate: '2026-12-18',
      strikeSubCents: 60_000_000,
      optionType: 'call',
      multiplier: 100,
      minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1_000, cutoffPriceSubCents: 30_000 },
      state: 'active',
      tradability: 'tradable',
    });
    seedState.quotes.set(spxOptId, {
      optionId: spxOptId,
      bidSubCents: 195_000,
      askSubCents: 205_000,
      markSubCents: 200_000,
      lastTradeSubCents: 200_000,
      priorCloseSubCents: 190_000,
      bidSize: 20,
      askSize: 20,
      delta: 0.5,
      gamma: 0.01,
      theta: -0.5,
      vega: 0.4,
      impliedVolatility: 0.16,
      openInterest: 500,
      volume: 100,
      updatedAtMs: thu2020Et,
    });
    seedState.optionPositions.set(`${agenticAcct.accountNumber}:${spxOptId}`, {
      id: 'pos-spx-gth-1',
      accountNumber: agenticAcct.accountNumber,
      optionId: spxOptId,
      chainId: spxChainId,
      symbol: 'SPX',
      type: 'long',
      quantity: 1,
      averageCostPerShareSubCents: 195_000,
      multiplier: 100,
      collateralHeldQty: 0,
      pendingExerciseQty: 0,
    });

    // Also seed a non-GTH SPY position expiring 2026-12-18 (CLOSED at 20:20 ET)
    const spyChain = [...seedState.chains.values()].find((c) => c.symbol === 'SPY')!;
    const spyOptId = 'opt-spy-gth-closed-600c';
    seedState.instruments.set(spyOptId, {
      optionId: spyOptId,
      chainId: spyChain.chainId,
      symbol: 'SPY',
      expirationDate: '2026-12-18',
      strikeSubCents: 6_000_000,
      optionType: 'call',
      multiplier: 100,
      minTicks: spyChain.minTicks,
      state: 'active',
      tradability: 'tradable',
    });
    seedState.quotes.set(spyOptId, {
      optionId: spyOptId,
      bidSubCents: 20_000,
      askSubCents: 20_400,
      markSubCents: 20_200,
      lastTradeSubCents: 20_200,
      priorCloseSubCents: 19_800,
      bidSize: 50,
      askSize: 50,
      delta: 0.5,
      gamma: 0.03,
      theta: -0.08,
      vega: 0.1,
      impliedVolatility: 0.18,
      openInterest: 1000,
      volume: 200,
      updatedAtMs: thu2020Et,
    });
    seedState.optionPositions.set(`${agenticAcct.accountNumber}:${spyOptId}`, {
      id: 'pos-spy-gth-1',
      accountNumber: agenticAcct.accountNumber,
      optionId: spyOptId,
      chainId: spyChain.chainId,
      symbol: 'SPY',
      type: 'long',
      quantity: 1,
      averageCostPerShareSubCents: 20_000,
      multiplier: 100,
      collateralHeldQty: 0,
      pendingExerciseQty: 0,
    });

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'gth-tok',
      refreshToken: null,
      expiresAtMs: thu2020Et + 86_400_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(thu2020Et);
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 30_000, // Isolate the 750ms runFastTriggerQuoteTick!
      ignoreMarketClosed: false,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());
    await clock.advance(500);

    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    const bootJson = bootRes.json() as { csrfToken: string };
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const authHeaders = {
      host: '127.0.0.1:41973',
      cookie: sessionCookie,
      'x-csrf-token': bootJson.csrfToken,
    };

    // Arm OPTION_MARK SMART exit triggers on BOTH SPX (GTH-live) and SPY (closed overnight)
    const spxTrigRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/triggers',
      headers: authHeaders,
      payload: {
        accountNumber: agenticAcct.accountNumber,
        optionId: spxOptId,
        priceBasis: 'OPTION_MARK',
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'LTE',
        targetUnderlyingSubCents: 180_000, // $18.00 (below $20.00 mark -> stays armed)
        allowImmediateTrigger: false,
      },
    });
    expect(spxTrigRes.statusCode).toBe(201);

    const spyTrigRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/triggers',
      headers: authHeaders,
      payload: {
        accountNumber: agenticAcct.accountNumber,
        optionId: spyOptId,
        priceBasis: 'OPTION_MARK',
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'LTE',
        targetUnderlyingSubCents: 15_000,
        allowImmediateTrigger: false,
      },
    });
    expect(spyTrigRes.statusCode).toBe(201);

    // Advance 750ms to fire runFastTriggerQuoteTick during live GTH (20:20 ET)
    sim.clearCallLog();
    await clock.advance(750);
    for (let i = 0; i < 60 && !sim.getCallLog().some((c) => c.toolName === 'get_option_quotes'); i++) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }

    const optQuoteCalls = sim.getCallLog().filter((c) => c.toolName === 'get_option_quotes');
    expect(optQuoteCalls.length).toBeGreaterThanOrEqual(1);
    const polledIds = (optQuoteCalls[0]?.args.instrument_ids ??
      optQuoteCalls[0]?.args.option_ids) as string[];
    expect(polledIds).toContain(spxOptId);
    expect(polledIds).not.toContain(spyOptId);
  });

  it('OfficialRobinhoodMcpClient enriches stale RTH SPX/SPXW quotes during Cboe GTH overnight via 15s 24_5 get_option_historicals (with 5s TTL cache, ignoring interpolated bars, and no-op when fresh)', async () => {
    // Thu 2026-12-17 23:33:25 ET (live Cboe GTH overnight EXTENDED_CURB)
    const gthNowMs = Date.UTC(2026, 11, 18, 4, 33, 25);
    const clock = new FakeClock(gthNowMs);
    const tokenStore = new InMemoryTokenStore();
    const oauthManager = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      clock,
    });
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });
    stopCallbacks.push(async () => rateGovernor.dispose());

    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      oauthManager,
      rateGovernor,
      clock,
    });

    const internal = client as unknown as {
      availableToolNames: Set<string>;
      toolSchemasByName: Map<string, Record<string, unknown>>;
      client: object;
      callToolRaw: (toolName: string, args: Record<string, unknown>, opts: unknown) => Promise<unknown>;
    };
    internal.client = {};
    internal.availableToolNames.add('get_option_quotes');
    internal.toolSchemasByName.set('get_option_quotes', { instrument_ids: { type: 'array' } });
    internal.availableToolNames.add('get_option_historicals');
    internal.toolSchemasByName.set('get_option_historicals', {
      instrument_ids: { type: 'array' },
      start_time: { type: 'string' },
      end_time: { type: 'string' },
      interval: { type: 'string' },
      bounds: { type: 'string' },
    });

    const spxOptId = 'opt-spx-7015p-gth';
    const spyOptId = 'opt-spy-598p-gth';
    let quoteUpdatedAtIso = '2026-12-17T21:14:59.903Z'; // Frozen 4:14:59 PM ET RTH close
    let liveOvernightClose = '3.000000';
    const calls: Array<{ toolName: string; args: Record<string, unknown> }> = [];

    internal.callToolRaw = async (toolName, args) => {
      calls.push({ toolName, args });
      if (toolName === 'get_option_quotes') {
        const ids = (args.instrument_ids as string[]) ?? [];
        return {
          data: {
            results: ids.map((id) =>
              id === spxOptId
                ? {
                    quote: {
                      instrument_id: spxOptId,
                      ask_price: '5.000000',
                      ask_size: 17,
                      bid_price: '4.800000',
                      bid_size: 32,
                      adjusted_mark_price: '4.900000',
                      mark_price: '4.900000',
                      high_fill_rate_buy_price: '4.933000',
                      high_fill_rate_sell_price: '4.866000',
                      updated_at: quoteUpdatedAtIso,
                    },
                    close: { instrument_id: spxOptId, symbol: 'SPXW', date: '2026-12-16', price: '74.70' },
                  }
                : {
                    quote: {
                      instrument_id: spyOptId,
                      ask_price: '2.100000',
                      ask_size: 40,
                      bid_price: '2.000000',
                      bid_size: 50,
                      adjusted_mark_price: '2.050000',
                      updated_at: quoteUpdatedAtIso,
                    },
                    close: { instrument_id: spyOptId, symbol: 'SPY', date: '2026-12-16', price: '2.00' },
                  },
            ),
          },
        };
      }
      if (toolName === 'get_option_historicals') {
        return {
          data: {
            results: [
              {
                instrument_id: spxOptId,
                symbol: 'SPXW',
                interval: '15second',
                bounds: '24_5',
                bars: [
                  {
                    begins_at: '2026-12-18T04:33:00Z',
                    close_price: '2.950000',
                    session: 'overnight',
                  },
                  {
                    begins_at: '2026-12-18T04:33:15Z',
                    close_price: liveOvernightClose,
                    session: 'overnight',
                  },
                  {
                    begins_at: '2026-12-18T04:33:30Z',
                    close_price: '9.990000',
                    interpolated: true,
                    session: 'overnight',
                  },
                ],
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected tool ${toolName}`);
    };

    const hints = new Map([
      [
        spxOptId,
        {
          optionId: spxOptId,
          chainId: 'chain-spxw',
          symbol: 'SPXW',
          strikeSubCents: 70_150_000,
          expirationDate: '2026-12-18',
          optionType: 'put' as const,
          multiplier: 100,
          minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1000, cutoffPriceSubCents: 30_000 },
          settleOnOpen: false,
          state: 'active',
          tradable: true,
        },
      ],
      [
        spyOptId,
        {
          optionId: spyOptId,
          chainId: 'chain-spy',
          symbol: 'SPY',
          strikeSubCents: 5_980_000,
          expirationDate: '2026-12-18',
          optionType: 'put' as const,
          multiplier: 100,
          minTicks: { belowTickSubCents: 100, aboveTickSubCents: 100, cutoffPriceSubCents: 30_000 },
          state: 'active',
          tradable: true,
        },
      ],
    ]);

    // 1. Stale RTH SPXW quote during GTH overnight is enriched with live 15s 24_5 mark ($3.00), ignoring interpolated bar,
    //    while non-GTH SPY keeps its base quote untouched (not queried in get_option_historicals).
    const first = await client.getOptionQuotes([spxOptId, spyOptId], RequestLane.BACKGROUND, hints);
    const histCalls1 = calls.filter((c) => c.toolName === 'get_option_historicals');
    expect(histCalls1).toHaveLength(1);
    expect(histCalls1[0]?.args.instrument_ids).toEqual([spxOptId]);
    expect(histCalls1[0]?.args.bounds).toBe('24_5');
    expect(histCalls1[0]?.args.interval).toBe('15second');

    const spxQuote = first.get(spxOptId)!;
    expect(spxQuote.markSubCents).toBe(30_000);
    expect(spxQuote.bidSubCents).toBe(0);
    expect(spxQuote.askSubCents).toBe(0);
    expect(spxQuote.bidSize).toBeNull();
    expect(spxQuote.askSize).toBeNull();
    expect(spxQuote.highFillRateBuySubCents).toBeNull();
    expect(spxQuote.highFillRateSellSubCents).toBeNull();
    expect(spxQuote.overnightMarkOnly).toBe(true);
    expect(spxQuote.overnightStaleRth).toBeUndefined();
    expect(spxQuote.quoteUpdatedAtMs).toBe(Date.parse('2026-12-18T04:33:15Z'));

    const spyQuote = first.get(spyOptId)!;
    expect(spyQuote.markSubCents).toBe(20_500);
    expect(spyQuote.overnightMarkOnly).toBeUndefined();

    // 2. Within 5s TTL cache, second poll reuses cached overnight mark with 0 extra get_option_historicals calls
    await clock.advance(2_000);
    const second = await client.getOptionQuotes([spxOptId], RequestLane.BACKGROUND, hints);
    expect(calls.filter((c) => c.toolName === 'get_option_historicals')).toHaveLength(1);
    expect(second.get(spxOptId)?.markSubCents).toBe(30_000);
    expect(second.get(spxOptId)?.overnightMarkOnly).toBe(true);

    // 3. After 5s TTL expires, next poll refreshes live overnight mark ($3.10)
    await clock.advance(4_000);
    liveOvernightClose = '3.100000';
    const third = await client.getOptionQuotes([spxOptId], RequestLane.BACKGROUND, hints);
    expect(calls.filter((c) => c.toolName === 'get_option_historicals')).toHaveLength(2);
    expect(third.get(spxOptId)?.markSubCents).toBe(31_000);

    // 4. When broker get_option_quotes updated_at is fresh (< 5m), enrichment steps aside cleanly with 0 historicals calls
    await clock.advance(6_000);
    quoteUpdatedAtIso = new Date(clock.now() - 10_000).toISOString();
    const fresh = await client.getOptionQuotes([spxOptId], RequestLane.BACKGROUND, hints);
    expect(calls.filter((c) => c.toolName === 'get_option_historicals')).toHaveLength(2);
    const freshSpx = fresh.get(spxOptId)!;
    expect(freshSpx.markSubCents).toBe(49_000);
    expect(freshSpx.bidSubCents).toBe(48_000);
    expect(freshSpx.askSubCents).toBe(50_000);
    expect(freshSpx.bidSize).toBe(32);
    expect(freshSpx.overnightMarkOnly).toBeUndefined();

    // 5. Broker-reordered >50-ID response still prioritizes caller's front-of-batch IDs under the 50-ID cap
    //    (chunked in <=25-ID historicals calls) and uses a 30-minute lookback window + interpolated fallback.
    await clock.advance(6_000);
    quoteUpdatedAtIso = '2026-12-17T21:14:59.903Z';
    const quietOtmId = 'opt-spx-quiet-otm';
    const fillerIds = Array.from({ length: 52 }, (_, idx) => `opt-spx-filler-${idx}`);
    hints.set(quietOtmId, {
      ...hints.get(spxOptId)!,
      optionId: quietOtmId,
    });
    for (const fid of fillerIds) {
      hints.set(fid, {
        ...hints.get(spxOptId)!,
        optionId: fid,
      });
    }
    const prevImpl = internal.callToolRaw;
    internal.callToolRaw = async (toolName, args, opts) => {
      if (toolName === 'get_option_quotes') {
        calls.push({ toolName, args });
        // Return broker array in REVERSE order so fillerIds appear before priority spxOptId
        const reversed = [...((args.instrument_ids as string[]) ?? [])].reverse();
        return {
          data: {
            results: reversed.map((id) => ({
              quote: {
                instrument_id: id,
                ask_price: '5.000000',
                bid_price: '4.800000',
                adjusted_mark_price: '4.900000',
                updated_at: quoteUpdatedAtIso,
              },
              close: { instrument_id: id, symbol: 'SPXW', date: '2026-12-16', price: '74.70' },
            })),
          },
        };
      }
      if (toolName === 'get_option_historicals') {
        calls.push({ toolName, args });
        return {
          data: {
            results: [
              {
                instrument_id: spxOptId,
                symbol: 'SPXW',
                interval: '15second',
                bounds: '24_5',
                bars: [
                  {
                    begins_at: '2026-12-18T04:33:15Z',
                    close_price: liveOvernightClose,
                    session: 'overnight',
                  },
                  {
                    begins_at: '2026-12-18T04:33:30Z',
                    close_price: '9.990000',
                    interpolated: true,
                    session: 'overnight',
                  },
                ],
              },
              {
                instrument_id: quietOtmId,
                symbol: 'SPXW',
                interval: '15second',
                bounds: '24_5',
                bars: [
                  // Regular-session interpolated bar even if newer than quoteUpdatedAtMs must be ignored
                  {
                    begins_at: '2026-12-18T04:20:00Z',
                    close_price: '4.900000',
                    interpolated: true,
                    session: 'regular',
                  },
                  // Missing/empty session interpolated bar must also be ignored
                  {
                    begins_at: '2026-12-18T04:25:00Z',
                    close_price: '4.950000',
                    interpolated: true,
                  },
                  // Overnight interpolated bar older than 30m window (> 30m before 04:34Z) must be ignored
                  {
                    begins_at: '2026-12-18T03:50:00Z',
                    close_price: '4.800000',
                    interpolated: true,
                    session: 'overnight',
                  },
                  // Only interpolated overnight bars strictly newer than RTH close and within 30m -> fallback allowed!
                  {
                    begins_at: '2026-12-18T04:15:00Z',
                    close_price: '1.450000',
                    interpolated: true,
                    session: 'overnight',
                  },
                ],
              },
            ],
          },
        };
      }
      return prevImpl(toolName, args, opts);
    };
    const prioritizedBatch = [spxOptId, spxOptId, quietOtmId, ...fillerIds];
    const histCallsBefore = calls.filter((c) => c.toolName === 'get_option_historicals').length;
    const reorderedRes = await client.getOptionQuotes(prioritizedBatch, RequestLane.BACKGROUND, hints);
    const newHistCalls = calls
      .filter((c) => c.toolName === 'get_option_historicals')
      .slice(histCallsBefore);
    expect(newHistCalls).toHaveLength(2);
    const requestedHistIds = newHistCalls.flatMap((c) => c.args.instrument_ids as string[]);
    expect(requestedHistIds).toHaveLength(50);
    expect(new Set(requestedHistIds).size).toBe(50);
    expect(requestedHistIds[0]).toBe(spxOptId);
    expect(requestedHistIds[1]).toBe(quietOtmId);
    expect(Date.parse(String(newHistCalls[0]!.args.start_time))).toBe(clock.now() - 30 * 60_000);
    expect(reorderedRes.get(spxOptId)?.overnightMarkOnly).toBe(true);
    expect(reorderedRes.get(spxOptId)?.overnightStaleRth).toBeUndefined();
    expect(reorderedRes.get(spxOptId)?.markSubCents).toBe(31_000);
    expect(reorderedRes.get(spxOptId)?.bidSubCents).toBe(0);
    expect(reorderedRes.get(spxOptId)?.askSubCents).toBe(0);
    // Quiet OTM contract with only interpolated bars newer than RTH close enriches cleanly
    const quietQuote = reorderedRes.get(quietOtmId)!;
    expect(quietQuote.overnightMarkOnly).toBe(true);
    expect(quietQuote.overnightStaleRth).toBeUndefined();
    expect(quietQuote.markSubCents).toBe(14_500);
    expect(quietQuote.quoteUpdatedAtMs).toBe(Date.parse('2026-12-18T04:15:00Z'));
    // Overflow contracts past the 25-ID cap are STILL marked overnightMarkOnly + overnightStaleRth with cleared NBBO
    const overflowQuote = reorderedRes.get(fillerIds[fillerIds.length - 1]!)!;
    expect(overflowQuote.overnightMarkOnly).toBe(true);
    expect(overflowQuote.overnightStaleRth).toBe(true);
    expect(overflowQuote.bidSubCents).toBe(0);
    expect(overflowQuote.askSubCents).toBe(0);
  });

  it('RateGovernor.endUrgentSaga() wakes queued Lane 0 URGENT_TRADING tasks when Lanes 1 & 2 are empty', async () => {
    const clock = new FakeClock(1_776_000_000_000);
    const gov = new RateGovernor({
      clock,
      totalBurst: 2,
      totalRatePerSec: 2.0,
      backgroundBurst: 1,
      backgroundRatePerSec: 1.0,
    });
    stopCallbacks.push(async () => gov.dispose());

    gov.beginUrgentSaga();

    // Exhaust both burst tokens with Lane 0 tasks
    const [b1, b2] = await Promise.all([
      gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => 'burst-1'),
      gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => 'burst-2'),
    ]);
    expect([b1, b2]).toEqual(['burst-1', 'burst-2']);

    // Queue a Lane 0 task with Lanes 1 & 2 completely empty so pump() arms wakeTimer for token refill
    let lane0Resolved = false;
    const queuedLane0 = gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => {
      lane0Resolved = true;
      return 'lane0-woke';
    });

    // Flush microtasks so pump() runs and arms wakeTimer
    await Promise.resolve();
    await Promise.resolve();
    expect(lane0Resolved).toBe(false);
    expect(gov.getMetrics().queueDepth).toEqual({
      [RequestLane.URGENT_TRADING]: 1,
      [RequestLane.INTERACTIVE]: 0,
      [RequestLane.BACKGROUND]: 0,
    });

    // Ending the urgent saga cancels wakeTimer and MUST re-schedule pump() for Lane 0
    gov.endUrgentSaga();
    await Promise.resolve();
    await Promise.resolve();

    // Advance FakeClock past the 500ms token refill interval
    await clock.advance(600);
    expect(await queuedLane0).toBe('lane0-woke');
    expect(lane0Resolved).toBe(true);
  });

  it('OfficialRobinhoodMcpClient concurrent connect() callers sharing connectInFlight notify RateGovernor at most once on a single 429', async () => {
    const clock = new FakeClock(1_776_000_000_000);
    const rateGovernor = new RateGovernor({
      clock,
      totalRatePerSec: 3.6,
      totalBurst: 6,
    });
    stopCallbacks.push(async () => rateGovernor.dispose());

    const oauth = new OAuthManager({
      mcpUrl: 'http://127.0.0.1:1/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore: new InMemoryTokenStore(),
    });
    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'http://127.0.0.1:1/mcp/trading',
      oauthManager: oauth,
      rateGovernor,
      clock,
    });
    stopCallbacks.push(() => client.disconnect());

    let rejectConnect!: (err: Error) => void;
    let connectInternalCalls = 0;
    const internal = client as unknown as {
      connectInternal: () => Promise<unknown>;
    };
    internal.connectInternal = () => {
      connectInternalCalls += 1;
      return new Promise((_, reject) => {
        rejectConnect = reject;
      });
    };

    const p1 = client.connect();
    const p2 = client.connect();
    expect(connectInternalCalls).toBe(1);

    rejectConnect(new RateLimitError('429', { source: 'http_429' }));
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    expect(r1.status === 'rejected' ? r1.reason : null).toBeInstanceOf(RateLimitError);
    expect(r2.status === 'rejected' ? r2.reason : null).toBeInstanceOf(RateLimitError);

    expect(rateGovernor.getMetrics().rateLimitEvents).toBe(1);
    expect(rateGovernor.getEffectiveTotalRatePerSec()).toBe(2.5);
  });

  it('createApp monotonic equity quote guard prevents stale out-of-order quotes from regressing underlyingQuotes or activeChain.underlyingPriceSubCents', async () => {
    const fixedNow = Date.UTC(2026, 11, 17, 16, 0, 0);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: fixedNow, devBypassToken: 'eq-mono-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'eq-mono-tok',
      refreshToken: null,
      expiresAtMs: fixedNow + 3_600_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(fixedNow);

    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 5_000,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());
    expect(ctx.buildSnapshot().activeChain?.symbol).toBe('SPY');

    const baseAsOfMs = clock.now();
    // Stub option & equity quote polls so we feed exact controlled timestamps deterministically
    const spyFreshQuote = {
      symbol: 'SPY',
      lastPriceSubCents: 6_150_000,
      bidSubCents: 6_149_900,
      askSubCents: 6_150_100,
      priorCloseSubCents: 6_100_000,
      changePct: 0.82,
      sparkline: [610, 615],
      quoteAsOfMs: baseAsOfMs + 20_000,
    };
    const spyStaleQuote = {
      symbol: 'SPY',
      lastPriceSubCents: 6_010_000,
      bidSubCents: 6_009_900,
      askSubCents: 6_010_100,
      priorCloseSubCents: 6_100_000,
      changePct: -1.48,
      sparkline: [610, 601],
      quoteAsOfMs: baseAsOfMs + 10_000, // older than spyFreshQuote!
    };

    let eqCallCount = 0;
    const mcpInternal = ctx.mcpClient as unknown as {
      getOptionQuotes: () => Promise<Map<string, unknown>>;
      getEquityQuotes: () => Promise<Map<string, typeof spyFreshQuote>>;
    };
    mcpInternal.getOptionQuotes = async () => new Map();
    mcpInternal.getEquityQuotes = async () => {
      eqCallCount += 1;
      return new Map([['SPY', eqCallCount === 1 ? spyFreshQuote : spyStaleQuote]]);
    };

    const advanceUntilEqCalls = async (targetCalls: number): Promise<void> => {
      for (let step = 0; step < 30 && eqCallCount < targetCalls; step += 1) {
        await clock.advance(500);
        for (let i = 0; i < 4; i += 1) {
          await new Promise<void>((r) => setImmediate(r));
        }
      }
      // Let trailing calls in the tick complete so fastTickInFlight clears before the next tick
      for (let step = 0; step < 4; step += 1) {
        await clock.advance(500);
        for (let i = 0; i < 4; i += 1) {
          await new Promise<void>((r) => setImmediate(r));
        }
      }
    };

    // Tick 1: fresher SPY quote ($615.00 @ +20s) updates both underlyingQuotes and activeChain
    await advanceUntilEqCalls(1);
    expect(eqCallCount).toBe(1);
    expect(ctx.buildSnapshot().underlyingQuotes.SPY).toBe(6_150_000);
    expect(ctx.buildSnapshot().activeChain?.underlyingPriceSubCents).toBe(6_150_000);

    // Tick 2: older out-of-order SPY quote ($601.00 @ +10s) must NOT regress either field
    await advanceUntilEqCalls(2);
    expect(eqCallCount).toBe(2);
    expect(ctx.buildSnapshot().underlyingQuotes.SPY).toBe(6_150_000);
    expect(ctx.buildSnapshot().activeChain?.underlyingPriceSubCents).toBe(6_150_000);
  });

  it('Track 2: RateGovernor reserves baseInteractiveReserveMin=3 for cap>=6, exposes accurate getAvailableTotalTokens(), and Nyquist 500ms/350ms focused warming gates on >=3.5 tokens', async () => {
    // 1. RateGovernor: cap >= 6 raises baseInteractiveReserveMin to 3; cap < 6 keeps scaled reserve 2
    const clock = new FakeClock(Date.UTC(2026, 11, 18, 15, 0, 0));
    const gov = new RateGovernor({
      clock,
      totalBurst: 6,
      totalRatePerSec: 3.6,
      backgroundBurst: 2,
      backgroundRatePerSec: 1.6,
    });
    stopCallbacks.push(async () => gov.dispose());

    expect(gov.getAvailableTotalTokens()).toBe(6);

    // 4 interactive calls consume 6->5->4->3->2 immediately; 5th MUST defer at 2 tokens (< 3 reserve)
    let interactiveCompleted = 0;
    const i1To4 = Array.from({ length: 4 }, () =>
      gov.schedule({ lane: RequestLane.INTERACTIVE }, async () => {
        interactiveCompleted += 1;
        return interactiveCompleted;
      }),
    );
    const i5 = gov.schedule({ lane: RequestLane.INTERACTIVE }, async () => {
      interactiveCompleted += 1;
      return interactiveCompleted;
    });

    await Promise.all(i1To4);
    await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
    expect(interactiveCompleted).toBe(4);
    expect(gov.getAvailableTotalTokens()).toBe(2);

    // Lane 0 can immediately consume both reserved tokens without waiting!
    const urgentPair = await Promise.all([
      gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => 'u1'),
      gov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => 'u2'),
    ]);
    expect(urgentPair).toEqual(['u1', 'u2']);
    expect(gov.getAvailableTotalTokens()).toBe(0);
    expect(interactiveCompleted).toBe(4);

    // Refilling 500ms -> 1.8 tokens synchronously via getAvailableTotalTokens() without waking i5 (< 3)
    clock.setNow(clock.now() + 500);
    expect(gov.getAvailableTotalTokens()).toBeCloseTo(1.8, 5);
    expect(interactiveCompleted).toBe(4);

    // Advancing enough to reach >= 3 tokens wakes i5 cleanly
    await clock.advance(350);
    expect(await i5).toBe(5);

    // Tiny test capacity (< 6) keeps baseInteractiveReserveMin = 2
    const smallClock = new FakeClock(Date.UTC(2026, 11, 18, 15, 0, 0));
    const smallGov = new RateGovernor({
      clock: smallClock,
      totalBurst: 4,
      totalRatePerSec: 2.0,
    });
    stopCallbacks.push(async () => smallGov.dispose());
    const smallDone = await Promise.all([
      smallGov.schedule({ lane: RequestLane.INTERACTIVE }, async () => 1),
      smallGov.schedule({ lane: RequestLane.INTERACTIVE }, async () => 2),
      smallGov.schedule({ lane: RequestLane.INTERACTIVE }, async () => 3),
    ]);
    expect(smallDone).toEqual([1, 2, 3]); // 4->3->2->1 (base reserve = 2 for cap < 6)
    expect(smallGov.getAvailableTotalTokens()).toBe(1);

    // 2. Nyquist 500ms triggerTimer + 350ms focused-quote warmth gated on >= 3.5 tokens
    const rthStartMs = Date.UTC(2026, 11, 18, 15, 0, 0); // Fri 10:00 ET
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: rthStartMs, devBypassToken: 'nyquist-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const appClock = new FakeClock(rthStartMs);
    const tokenStore = new InMemoryTokenStore({
      accessToken: 'nyquist-tok',
      refreshToken: null,
      expiresAtMs: rthStartMs + 3_600_000,
      clientId: 'nyquist-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      disablePg: true,
      dbPath: ':memory:',
      tokenStore,
      clock: appClock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 60_000, // isolate the 500ms triggerTimer from background pollTimer
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T,>(promise: Promise<T>): Promise<T> => settleWithFakeClock(appClock, promise);

    await settleClock(ctx.initializeConnection());
    await appClock.advance(2_000);

    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    expect(bootRes.statusCode).toBe(200);
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const csrfToken = (bootRes.json() as { csrfToken: string }).csrfToken;
    const authHeaders = {
      host: '127.0.0.1:41973',
      origin: 'http://127.0.0.1:41973',
      cookie: sessionCookie,
      'x-csrf-token': csrfToken,
    };

    const wsMessages: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const ws = await ctx.app.injectWS(
      '/ws',
      {
        headers: {
          host: '127.0.0.1:41973',
          origin: 'http://127.0.0.1:41973',
          cookie: sessionCookie,
        },
      },
      {
        onInit: (sock) => {
          sock.on('message', (raw: unknown) => {
            wsMessages.push(JSON.parse(String(raw)) as { type: string; data?: Record<string, unknown> });
          });
        },
      },
    );
    stopCallbacks.push(async () => ws.terminate());

    const focusedQuote = ctx.buildSnapshot().activeChain?.strikes[0]?.call!;
    const focusedId = focusedQuote.optionId;
    const focusRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/quotes/focus',
      headers: authHeaders,
      payload: { optionId: focusedId },
    });
    expect(focusRes.statusCode).toBe(200);

    // Intercept getOptionQuotes deterministically so FakeClock ticks resolve in-process without loopback timing noise
    const polledOptionBatches: string[][] = [];
    const mcpInternal = ctx.mcpClient as unknown as {
      getOptionQuotes: (ids: string[]) => Promise<Map<string, typeof focusedQuote>>;
    };
    mcpInternal.getOptionQuotes = async (ids: string[]) => {
      polledOptionBatches.push([...ids]);
      const now = appClock.now();
      return new Map(ids.map((id) => [id, { ...focusedQuote, optionId: id, quoteAsOfMs: now }]));
    };

    // Align & refill governor (>= 3.5 tokens), then advance 500ms -> focused contract MUST warm (age >= 350ms; would have skipped under old 650ms Nyquist gap!)
    await appClock.advance(2_000);
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
    }
    polledOptionBatches.length = 0;

    await appClock.advance(500);
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
    }
    expect(polledOptionBatches.length).toBeGreaterThanOrEqual(1);
    expect(polledOptionBatches[0]).toContain(focusedId);

    // Drain governor to < 1 token so even after a 500ms tick refill (+1.8 tokens), total remains < 3.5 -> focused warming MUST defer
    const appGov = ctx.rateGovernor;
    const drainCalls: Promise<string>[] = [];
    const tokensToDrain = Math.floor(appGov.getAvailableTotalTokens());
    for (let i = 0; i < tokensToDrain; i += 1) {
      drainCalls.push(appGov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => `d${i}`));
    }
    await Promise.all(drainCalls);
    expect(appGov.getAvailableTotalTokens()).toBeLessThan(1);
    polledOptionBatches.length = 0;

    await appClock.advance(500); // refills by +1.8 tokens (< 3.5)
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
    }
    expect(polledOptionBatches).toHaveLength(0);

    // Verify onOptimisticStateChanged pushes lightweight ORDER_STATE_DELTA (NOT full SNAPSHOT) with 0 MCP calls
    const wsSnapshotCountBefore = wsMessages.filter((m) => m.type === 'SNAPSHOT').length;
    const wsDeltaCountBefore = wsMessages.filter((m) => m.type === 'ORDER_STATE_DELTA').length;
    sim.clearCallLog();
    const engineWithHook = ctx.executionEngine as unknown as {
      onOptimisticStateChanged?: () => void;
    };
    expect(typeof engineWithHook.onOptimisticStateChanged).toBe('function');
    engineWithHook.onOptimisticStateChanged?.();
    for (
      let i = 0;
      i < 6 && wsMessages.filter((m) => m.type === 'ORDER_STATE_DELTA').length === wsDeltaCountBefore;
      i += 1
    ) {
      await new Promise<void>((r) => setImmediate(r));
    }
    const orderStateDeltas = wsMessages.filter((m) => m.type === 'ORDER_STATE_DELTA');
    expect(orderStateDeltas.length).toBeGreaterThan(wsDeltaCountBefore);
    expect(wsMessages.filter((m) => m.type === 'SNAPSHOT').length).toBe(wsSnapshotCountBefore);
    const lastDelta = orderStateDeltas[orderStateDeltas.length - 1]?.data as {
      activeAccountNumber: string | null;
      brokerOrders: unknown[];
      optionPositions: unknown[];
    };
    expect(lastDelta.activeAccountNumber).toBe(ctx.buildSnapshot().activeAccountNumber);
    expect(Array.isArray(lastDelta.brokerOrders)).toBe(true);
    expect(Array.isArray(lastDelta.optionPositions)).toBe(true);
    expect(sim.getCallLog()).toHaveLength(0);

    // 3. Round-2 P0 #1: Multi-pod focus pinning via POST /api/v1/quotes/focus { optionIds } batches all pods in 1 call
    const podId1 = ctx.buildSnapshot().activeChain?.strikes[0]?.call?.optionId;
    const podId2 = ctx.buildSnapshot().activeChain?.strikes[1]?.put?.optionId;
    const podId3 = ctx.buildSnapshot().activeChain?.strikes[2]?.call?.optionId;
    const multiFocusRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/quotes/focus',
      headers: authHeaders,
      payload: { optionIds: [podId1, podId2, podId3, podId1] },
    });
    expect(multiFocusRes.statusCode).toBe(200);
    expect(multiFocusRes.json()).toEqual({
      ok: true,
      optionId: podId1,
      optionIds: [podId1, podId2, podId3],
    });

    // Refill governor >= 4.0 tokens (draining any delayed startup enrichment callbacks) and verify next 500ms tick fetches all 3 pinned pods in ONE batched call
    for (let attempt = 0; attempt < 6 && appGov.getAvailableTotalTokens() < 4.0; attempt += 1) {
      await appClock.advance(1_000);
      for (let i = 0; i < 4; i += 1) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }
    expect(appGov.getAvailableTotalTokens()).toBeGreaterThanOrEqual(4.0);
    polledOptionBatches.length = 0;
    await appClock.advance(500);
    for (let i = 0; i < 6; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
    }
    expect(polledOptionBatches).toHaveLength(1);
    expect(polledOptionBatches[0]).toEqual(expect.arrayContaining([podId1, podId2, podId3]));

    // 4. Review High #2: POST /api/v1/quotes/warm with source='hover' skips when tokens < 3.5 (even on cache miss) or urgent saga active
    const uncachedHoverId = 'opt-uncached-hover-9999';
    polledOptionBatches.length = 0;
    // (a) Active urgent saga -> hover warm MUST skip
    appGov.beginUrgentSaga();
    const hoverSagaRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/quotes/warm',
      headers: authHeaders,
      payload: { optionId: uncachedHoverId, source: 'hover' },
    });
    expect(hoverSagaRes.statusCode).toBe(200);
    expect(polledOptionBatches).toHaveLength(0);
    appGov.endUrgentSaga();

    // (b) Low tokens (< 3.5) -> hover warm MUST skip even on cache miss
    const hoverDrain: Promise<string>[] = [];
    const curAvail = appGov.getAvailableTotalTokens();
    const toConsume = Math.max(0, Math.ceil(curAvail - 3.0));
    for (let i = 0; i < toConsume; i += 1) {
      hoverDrain.push(appGov.schedule({ lane: RequestLane.URGENT_TRADING }, async () => `hd${i}`));
    }
    await Promise.all(hoverDrain);
    expect(appGov.getAvailableTotalTokens()).toBeLessThan(3.5);
    polledOptionBatches.length = 0;
    const hoverLowTokRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/quotes/warm',
      headers: authHeaders,
      payload: { optionId: uncachedHoverId, source: 'hover' },
    });
    expect(hoverLowTokRes.statusCode).toBe(200);
    expect(polledOptionBatches).toHaveLength(0);

    // (c) Refilled (>= 3.5 tokens, no saga) -> hover warm executes cleanly
    await appClock.advance(2_000);
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
    }
    polledOptionBatches.length = 0;
    const hoverReadyRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/quotes/warm',
      headers: authHeaders,
      payload: { optionId: uncachedHoverId, source: 'hover' },
    });
    expect(hoverReadyRes.statusCode).toBe(200);
    expect(polledOptionBatches).toHaveLength(1);
    expect(polledOptionBatches[0]).toEqual([uncachedHoverId]);

    // 5. Round-2 P1 #3: refreshAfterTrade uses maxPages: 1 and preserves older still-open GTC orders not on page 1
    const snapBeforeRefresh = ctx.buildSnapshot();
    const activeAcct = snapBeforeRefresh.activeAccountNumber!;
    const olderGtcOrder = {
      brokerOrderId: 'brk-older-gtc-page2',
      refId: null,
      accountNumber: activeAcct,
      chainSymbol: 'SPY',
      legs: [
        {
          optionId: podId1,
          side: 'sell' as const,
          positionEffect: 'close' as const,
          ratioQuantity: 1,
        },
      ],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 30_000,
      orderType: 'limit',
      timeInForce: 'gtc',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: rthStartMs - 86_400_000,
      updatedAtMs: rthStartMs - 86_400_000,
    };
    const page1Order = {
      ...olderGtcOrder,
      brokerOrderId: 'brk-fresh-page1',
      limitPriceSubCents: 25_000,
      createdAtMs: appClock.now(),
      updatedAtMs: appClock.now(),
    };
    // Seed olderGtcOrder into prior brokerOrders cache via stateProvider
    const stateProviderInternal = (ctx.executionEngine as unknown as {
      stateProvider: { updateBrokerOrders: (orders: typeof olderGtcOrder[], acct?: string) => void };
    }).stateProvider;
    stateProviderInternal.updateBrokerOrders([olderGtcOrder], activeAcct);

    const observedGetOrdersOpts: Array<{ maxPages?: number } | undefined> = [];
    const origGetOptionOrders = ctx.mcpClient.getOptionOrders.bind(ctx.mcpClient);
    (ctx.mcpClient as unknown as {
      getOptionOrders: (
        acct: string,
        lane?: RequestLane,
        opts?: { maxPages?: number },
      ) => Promise<Array<typeof page1Order>>;
    }).getOptionOrders = async (_acct, _lane, o) => {
      observedGetOrdersOpts.push(o);
      return [page1Order];
    };

    const onStateMutatedHook = (ctx.executionEngine as unknown as { onStateMutated?: () => void }).onStateMutated;
    expect(typeof onStateMutatedHook).toBe('function');
    onStateMutatedHook?.();
    for (let i = 0; i < 30 && observedGetOrdersOpts.length === 0; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
      await appClock.advance(50);
    }
    // Wait for executeRefreshAfterTradeOnce promise to settle and update brokerOrders
    for (let i = 0; i < 30 && !ctx.buildSnapshot().brokerOrders.some((o) => o.brokerOrderId === 'brk-fresh-page1'); i += 1) {
      await new Promise<void>((r) => setImmediate(r));
      await appClock.advance(50);
    }
    expect(observedGetOrdersOpts[0]).toMatchObject({ maxPages: 1 });
    const mergedOrderIds = ctx.buildSnapshot().brokerOrders.map((o) => o.brokerOrderId);
    expect(mergedOrderIds).toContain('brk-fresh-page1');
    expect(mergedOrderIds).toContain('brk-older-gtc-page2');
    // Restore original method cleanly
    (ctx.mcpClient as unknown as { getOptionOrders: typeof origGetOptionOrders }).getOptionOrders = origGetOptionOrders;
  });

  it('Watchlist deletion removes the symbol without backfilling a previously hidden broker watchlist ticker', async () => {
    const startMs = Date.UTC(2026, 11, 18, 15, 0, 0);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: startMs, devBypassToken: 'wl-nobackfill-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const clock = new FakeClock(startMs);
    const tokenStore = new InMemoryTokenStore({
      accessToken: 'wl-nobackfill-tok',
      refreshToken: null,
      expiresAtMs: startMs + 3_600_000,
      clientId: 'wl-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      disablePg: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 1_500,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    // Simulate a Robinhood account with 22 watchlist tickers (more than the 16 live import slots)
    const brokerTickers = Array.from({ length: 22 }, (_, i) => `LIVE${String(i + 1).padStart(2, '0')}`);
    (ctx.mcpClient as unknown as { getWatchlistSymbols: () => Promise<string[]> }).getWatchlistSymbols =
      async () => brokerTickers;

    await settleWithFakeClock(clock, ctx.initializeConnection());

    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    expect(bootRes.statusCode).toBe(200);
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const csrfToken = (bootRes.json() as { csrfToken: string }).csrfToken;
    const authHeaders = {
      host: '127.0.0.1:41973',
      origin: 'http://127.0.0.1:41973',
      cookie: sessionCookie,
      'x-csrf-token': csrfToken,
    };

    // Wait for background enrichment poll to hydrate liveWatchlistSymbols
    for (
      let i = 0;
      i < 40 && !(ctx.buildSnapshot().watchlistSymbols ?? []).includes('LIVE01');
      i += 1
    ) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(500);
    }

    const before = ctx.buildSnapshot().watchlistSymbols ?? [];
    expect(before).toContain('LIVE01');
    expect(before).toContain('LIVE16');
    expect(before).not.toContain('LIVE17');

    // Removing LIVE02 must strictly shrink the list by 1 and NOT pull LIVE17 into the watchlist
    const delRes = await ctx.app.inject({
      method: 'DELETE',
      url: '/api/v1/watchlist/symbols/LIVE02',
      headers: authHeaders,
    });
    expect(delRes.statusCode).toBe(200);
    const after = (delRes.json() as { watchlistSymbols: string[] }).watchlistSymbols;
    expect(after).not.toContain('LIVE02');
    expect(after).not.toContain('LIVE17');
    expect(after.length).toBe(before.length - 1);
  });

  it('PgCandleCache and 20-trading-day history planner cover >=20 trading days and merge/dedupe bars cleanly', async () => {
    const nowMs = Date.UTC(2026, 11, 18, 15, 0, 0); // Fri 10:00 ET
    const target5mSec = getTargetHistoryStartSec(nowMs, '5minute', '24_5');
    // 22 weekdays back is >= 28 calendar days (>= 20 actual trading days even with holidays)
    expect((Math.floor(nowMs / 1000) - target5mSec) / 86_400).toBeGreaterThanOrEqual(28);
    expect(getMaxReturnedBars('5minute', '24_5')).toBeGreaterThanOrEqual(6_000);

    // 5m & 15m (fetched as 5m upstream) 24_5 equity use 2 sync chunks so full 20+ trading days stay under 5,000-bar cap; RTH uses 1 chunk
    const plan5m24 = getHistoryChunkPlan(false, '5minute', '24_5');
    expect(plan5m24.maxSyncChunks).toBe(2);
    const plan15m24 = getHistoryChunkPlan(false, '15minute', '24_5');
    expect(plan15m24.maxSyncChunks).toBe(2);
    expect(getTargetHistoryStartSec(nowMs, '15minute', '24_5') % 900).toBe(0);
    const plan5mReg = getHistoryChunkPlan(false, '5minute', 'regular');
    expect(plan5mReg.maxSyncChunks).toBe(1);
    const plan15mReg = getHistoryChunkPlan(false, '15minute', 'regular');
    expect(plan15mReg.maxSyncChunks).toBe(1);
    const planIdx5m = getHistoryChunkPlan(true, '5minute', 'regular');
    expect(planIdx5m.maxSyncChunks).toBe(1);
    expect(planIdx5m.maxTotalChunks).toBeGreaterThanOrEqual(7);

    // mergeCandleBars deduplicates, sorts ascending, and lets newer incoming bars overwrite same timestamp
    const merged = mergeCandleBars(
      [
        { timeSec: 1000, open: 10, high: 11, low: 9, close: 10.5, volume: 100 },
        { timeSec: 1300, open: 10.5, high: 12, low: 10, close: 11, volume: 200 },
      ],
      [
        { timeSec: 1300, open: 10.5, high: 12.5, low: 10, close: 12.2, volume: 250 },
        { timeSec: 1600, open: 12.2, high: 13, low: 12, close: 12.8, volume: 180 },
      ],
      10,
    );
    expect(merged).toHaveLength(3);
    expect(merged[1]?.close).toBe(12.2);
    expect(merged[2]?.timeSec).toBe(1600);

    // PgCandleCache safely no-ops when PG store is disabled
    const disabledStore = new PgSettingsStore({ enabled: false });
    const cache = new PgCandleCache(disabledStore);
    expect(cache.isReady()).toBe(false);
    await cache.upsertBars('QQQ', '5minute', '24_5', merged, 1000, 1600);
    const empty = await cache.getSeries('QQQ', '5minute', '24_5', 0, 500);
    expect(empty).toEqual({ bars: [], coverage: null });
  });

  it('keeps equity historical lookbacks and chunk steps under Robinhood MCP 5,000-bar wall-clock cap on Mondays and weekends', () => {
    const intervals = ['15second', '30second', 'minute', '5minute', '10minute', '15minute'] as const;
    const boundsList = ['regular', 'extended', '24_5'] as const;
    const stepSecByUpstream: Record<(typeof intervals)[number], number> = {
      '15second': 15,
      '30second': 30,
      minute: 60,
      '5minute': 300,
      '10minute': 600,
      '15minute': 300, // fetched upstream as 5minute and aggregated 3:1
    };
    const hoursPerDayByBounds: Record<(typeof boundsList)[number], number> = {
      regular: 6.5,
      extended: 16,
      '24_5': 24,
    };

    // Test every day of the week including Mon Dec 21 2026 08:55 ET (pre-market after weekend)
    for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
      const nowMs = Date.UTC(2026, 11, 21 + dayOffset, 13, 55, 0);
      for (const interval of intervals) {
        const upstreamStepSec = stepSecByUpstream[interval];
        for (const bounds of boundsList) {
          const barsPerCalendarDay = (hoursPerDayByBounds[bounds] * 3600) / upstreamStepSec;

          const startIso = computeHistoricalStartIso(nowMs, interval, bounds);
          const isoSpanDays = (nowMs - Date.parse(startIso)) / 86_400_000;
          const isoEstBars = isoSpanDays * barsPerCalendarDay;
          expect(
            isoEstBars,
            `computeHistoricalStartIso(${interval}, ${bounds}, day+${dayOffset}) estimated ${isoEstBars} bars`,
          ).toBeLessThan(4_900);

          const plan = getHistoryChunkPlan(false, interval, bounds);
          const chunkStartMs = plan.stepBackFrom(nowMs);
          const chunkSpanDays = (nowMs - chunkStartMs) / 86_400_000;
          const chunkEstBars = chunkSpanDays * barsPerCalendarDay;
          expect(
            chunkEstBars,
            `getHistoryChunkPlan(${interval}, ${bounds}, day+${dayOffset}) estimated ${chunkEstBars} bars`,
          ).toBeLessThan(4_900);

          // Verify cold backfill converges to getEffectiveTargetHistoryStartSec within maxTotalChunks
          let cursorMs = getHistoryAnchorEndMs(nowMs, false, interval, bounds);
          for (let i = 0; i < plan.maxTotalChunks; i++) {
            cursorMs = plan.stepBackFrom(cursorMs);
          }
          const effectiveTargetSec = getEffectiveTargetHistoryStartSec(nowMs, false, interval, bounds);
          expect(
            Math.floor(cursorMs / 1000),
            `convergence for (${interval}, ${bounds}, day+${dayOffset})`,
          ).toBeLessThanOrEqual(effectiveTargetSec + INTERVAL_STEP_SEC[interval]);
        }
      }
    }
  });

  it('GET /api/v1/charts/option-candles supports bounds, falls back to regular when non-regular returns empty, and stitches live mark', async () => {
    const fixedNow = Date.UTC(2026, 11, 18, 15, 0, 0); // Fri 10:00 ET (RTH)
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: fixedNow, devBypassToken: 'opt-candle-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'opt-candle-tok',
      refreshToken: null,
      expiresAtMs: fixedNow + 86_400_000 * 5,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(fixedNow);
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const liveMarkDollars = 19.75;
    const seedPos = [...sim.getSeedBrokerState().optionPositions.values()][0]!;
    expect(seedPos).toBeTruthy();
    const seedQuote = sim.getSeedBrokerState().quotes.get(seedPos.optionId);
    if (seedQuote) {
      seedQuote.markSubCents = Math.round(liveMarkDollars * 10_000);
      seedQuote.bidSubCents = Math.round((liveMarkDollars - 0.1) * 10_000);
      seedQuote.askSubCents = Math.round((liveMarkDollars + 0.1) * 10_000);
      seedQuote.updatedAtMs = fixedNow;
    }

    await settleWithFakeClock(clock, ctx.initializeConnection());
    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    expect(bootRes.statusCode).toBe(200);
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const csrfToken = (bootRes.json() as { csrfToken: string }).csrfToken;
    const authHeaders = {
      host: '127.0.0.1:41973',
      origin: 'http://127.0.0.1:41973',
      cookie: sessionCookie,
      'x-csrf-token': csrfToken,
    };

    const snap = ctx.buildSnapshot();
    const firstOpt = snap.optionPositions.find((p) => p.optionId === seedPos.optionId)!;
    expect(firstOpt).toBeTruthy();

    // Intercept get_option_historicals to return empty on bounds='24_5' and bars on fallback bounds='regular'
    const rawHistCalls: Array<Record<string, unknown>> = [];
    const internalClient = ctx.mcpClient as unknown as {
      callToolRaw: (
        name: string,
        args: Record<string, unknown>,
        opts?: Record<string, unknown>,
      ) => Promise<unknown>;
    };
    const origCallToolRaw = internalClient.callToolRaw.bind(internalClient);
    internalClient.callToolRaw = async (name, args, opts) => {
      if (name === 'get_option_historicals') {
        rawHistCalls.push({ ...args });
        if (args.bounds === '24_5') {
          return { results: [{ id: firstOpt.optionId, data_points: [] }] };
        }
        const bucketSec = Math.floor(Math.floor(fixedNow / 1000) / 300) * 300;
        return {
          results: [
            {
              id: firstOpt.optionId,
              data_points: [
                {
                  begins_at: new Date((bucketSec - 300) * 1000).toISOString(),
                  open_price: '12.00',
                  high_price: '12.50',
                  low_price: '11.80',
                  close_price: '12.20',
                  volume: 42,
                },
                {
                  begins_at: new Date(bucketSec * 1000).toISOString(),
                  open_price: '12.20',
                  high_price: '12.60',
                  low_price: '12.10',
                  close_price: '12.40',
                  volume: 55,
                },
              ],
            },
          ],
        };
      }
      return origCallToolRaw(name, args, opts);
    };

    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/charts/option-candles?optionId=${encodeURIComponent(firstOpt.optionId)}&interval=5minute&bounds=24_5`,
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      optionId: string;
      interval: string;
      bounds: string;
      bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }>;
    };
    expect(body.ok).toBe(true);
    // SPY is a non-GTH option underlying: effectiveBounds clamps to 'regular' BEFORE getOptionHistoricals (single MCP call!)
    expect(body.bounds).toBe('regular');
    expect(body.bars).toHaveLength(2);
    expect(rawHistCalls.map((c) => c.bounds)).toEqual(['regular']);
    // Latest bar close & high stitched from live quoteCache mark ($19.75)
    expect(body.bars[1]?.close).toBeCloseTo(liveMarkDollars, 2);
    expect(body.bars[1]?.high).toBeCloseTo(liveMarkDollars, 2);

    // GTH-eligible option (or unknown underlying not yet cached) still tries bounds='24_5' then falls back to 'regular'
    rawHistCalls.length = 0;
    const gthRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/charts/option-candles?optionId=${encodeURIComponent('opt-spx-gth-fallback-001')}&interval=5minute&bounds=24_5`,
      headers: authHeaders,
    });
    expect(gthRes.statusCode).toBe(200);
    const gthBody = gthRes.json() as { ok: boolean; bounds: string; bars: Array<{ timeSec: number }> };
    expect(gthBody.ok).toBe(true);
    expect(gthBody.bounds).toBe('24_5');
    expect(gthBody.bars).toHaveLength(2);
    expect(rawHistCalls.map((c) => c.bounds)).toEqual(['24_5', 'regular']);
  });

  it('Live Pricing Safety (CRITICAL #2, HIGH #4/#5/#6, MEDIUM #7/#8/#9/#10): overnight stale-RTH fallback, two-sided pagination + truncated flag, binary bisection, bounded caches, stale trigger quote re-fetch, lastQuotePollSuccessMs separation, and timestamp-bucketed synthetic candles', async () => {
    // --- A. OfficialRobinhoodMcpClient: calls-only page 1 does NOT early-stop, binary bisection, overnight failure marking, timeouts & bounded caches ---
    const gthNow = Date.UTC(2026, 11, 18, 4, 35, 0); // Thu 23:35 ET (EXTENDED_CURB for SPX)
    const clock = new FakeClock(gthNow);
    const rateGovernor = new RateGovernor({ clock, totalBurst: 30, totalRatePerSec: 30 });
    stopCallbacks.push(async () => rateGovernor.dispose());

    const oauthStub = {
      getValidAccessToken: async () => 'tok-live-safety',
    } as unknown as OAuthManager;
    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://mcp.robinhood.com/mcp',
      oauthManager: oauthStub,
      rateGovernor,
      clock,
    });

    const internal = client as unknown as {
      toolSchemasByName: Map<string, Record<string, unknown>>;
      availableToolNames: Set<string>;
      callToolRaw: (
        toolName: string,
        args: Record<string, unknown>,
        opts?: Record<string, unknown>,
      ) => Promise<unknown>;
      getToolTimeoutMs: (toolName: string, lane: RequestLane, mutation?: boolean) => number;
      chainSettleOnOpenById: Map<string, boolean>;
      indexPriorCloseCache: Map<string, unknown>;
    };
    for (const tool of [
      'get_option_instruments',
      'get_option_quotes',
      'get_option_historicals',
      'get_equity_quotes',
      'get_option_chains',
    ]) {
      internal.availableToolNames.add(tool);
      internal.toolSchemasByName.set(
        tool,
        tool === 'get_option_instruments'
          ? { chain_id: {}, expiration_dates: {}, cursor: {} }
          : { instrument_ids: {}, symbols: {} },
      );
    }

    // A1. Lane-scoped timeouts (10s fast quotes vs 25s orders/chains)
    expect(internal.getToolTimeoutMs('get_option_quotes', RequestLane.URGENT_TRADING, false)).toBe(10_000);
    expect(internal.getToolTimeoutMs('get_equity_quotes', RequestLane.BACKGROUND, false)).toBe(10_000);
    expect(internal.getToolTimeoutMs('get_option_instruments', RequestLane.INTERACTIVE, false)).toBe(25_000);
    expect(internal.getToolTimeoutMs('place_option_order', RequestLane.URGENT_TRADING, true)).toBe(25_000);

    // A2. Calls-only page 1 MUST NOT early-stop when !params.optionType (HIGH #4)
    const eqCalls: string[][] = [];
    let instPageCalls = 0;
    internal.callToolRaw = async (toolName, args) => {
      if (toolName === 'get_option_instruments') {
        instPageCalls += 1;
        if (!args.cursor) {
          return {
            data: {
              instruments: [
                { id: 'c-1', chain_id: 'ch-1', chain_symbol: 'SPY', expiration_date: '2026-12-18', strike_price: '600', type: 'call', state: 'active' },
                { id: 'c-2', chain_id: 'ch-1', chain_symbol: 'SPY', expiration_date: '2026-12-18', strike_price: '605', type: 'call', state: 'active' },
                { id: 'c-3', chain_id: 'ch-1', chain_symbol: 'SPY', expiration_date: '2026-12-18', strike_price: '610', type: 'call', state: 'active' },
              ],
              next: 'cursor-puts-page',
            },
          };
        }
        return {
          data: {
            instruments: [
              { id: 'p-1', chain_id: 'ch-1', chain_symbol: 'SPY', expiration_date: '2026-12-18', strike_price: '610', type: 'put', state: 'active' },
              { id: 'p-2', chain_id: 'ch-1', chain_symbol: 'SPY', expiration_date: '2026-12-18', strike_price: '615', type: 'put', state: 'active' },
            ],
            next: 'cursor-far-otm',
          },
        };
      }
      if (toolName === 'get_option_quotes') {
        return {
          data: {
            results: [
              {
                quote: {
                  instrument_id: 'opt-spx-err',
                  ask_price: '5.00',
                  bid_price: '4.80',
                  adjusted_mark_price: '4.90',
                  updated_at: '2026-12-17T21:14:59Z', // >7h stale RTH close!
                },
              },
            ],
          },
        };
      }
      if (toolName === 'get_option_historicals') {
        throw new Error('Upstream 503 historicals unavailable');
      }
      if (toolName === 'get_equity_quotes') {
        const syms = (args.symbols as string[]) ?? [];
        eqCalls.push([...syms]);
        if (syms.includes('BADSYM')) {
          throw new Error('HTTP 400: unknown ticker symbol not found');
        }
        return {
          data: {
            quotes: syms.map((s) => ({
              symbol: s,
              quote: { last_trade_price: '100.00', previous_close: '99.00' },
            })),
          },
        };
      }
      return { data: {} };
    };

    const pagedBothSides = await client.getOptionInstrumentsPaged({
      symbol: 'SPY',
      chainId: 'ch-1',
      expirationDate: '2026-12-18',
      stopAboveStrikeSubCents: 6_000_000,
      minStrikesAboveSpot: 2,
    });
    expect(instPageCalls).toBe(2);
    expect(pagedBothSides.instruments.some((i) => i.optionType === 'call')).toBe(true);
    expect(pagedBothSides.instruments.some((i) => i.optionType === 'put')).toBe(true);
    expect(pagedBothSides.complete).toBe(false);
    expect(pagedBothSides.nextCursor).toBe('cursor-far-otm');

    // A3. Overnight stale RTH quote when get_option_historicals throws STILL marks overnightMarkOnly + overnightStaleRth + clears NBBO (CRITICAL #2)
    const hints = new Map([
      [
        'opt-spx-err',
        {
          optionId: 'opt-spx-err',
          chainId: 'ch-spxw',
          symbol: 'SPXW',
          strikeSubCents: 69_000_000,
          expirationDate: '2026-12-18',
          optionType: 'call' as const,
          multiplier: 100,
          minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1000, cutoffPriceSubCents: 30_000 },
          settleOnOpen: false,
          state: 'active',
          tradable: true,
        },
      ],
    ]);
    const errRes = await client.getOptionQuotes(['opt-spx-err'], RequestLane.BACKGROUND, hints);
    const failedOvernight = errRes.get('opt-spx-err')!;
    expect(failedOvernight.overnightMarkOnly).toBe(true);
    expect(failedOvernight.overnightStaleRth).toBe(true);
    expect(failedOvernight.bidSubCents).toBe(0);
    expect(failedOvernight.askSubCents).toBe(0);

    // A4. Binary bisection on unknown equity symbol isolates BADSYM in O(log N) calls (<< N=16 fanout) (MEDIUM #8)
    const sixteenSymbols = [
      'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8',
      'S9', 'S10', 'S11', 'BADSYM', 'S13', 'S14', 'S15', 'S16',
    ];
    const eqRes = await client.getEquityQuotes(sixteenSymbols, RequestLane.BACKGROUND);
    expect(eqRes.size).toBe(15);
    expect(eqRes.has('BADSYM')).toBe(false);
    // 1 initial 16-sym call + 2*4 bisection calls = 9 calls total (vs 1 + 16 = 17 for N-way fanout!)
    expect(eqCalls.length).toBeLessThanOrEqual(9);

    // A5. clearSessionState clears chainSettleOnOpenById & indexPriorCloseCache (MEDIUM #10)
    internal.chainSettleOnOpenById.set('ch-temp', true);
    internal.indexPriorCloseCache.set('SPX', { prevCloseSubCents: 60_000_000, etDate: '2026-12-18', fetchedAtMs: gthNow });
    client.clearSessionState();
    expect(internal.chainSettleOnOpenById.size).toBe(0);
    expect(internal.indexPriorCloseCache.size).toBe(0);

    // --- B. End-to-end BFF tests: ChainSnapshot.truncated, stale trigger quote live re-fetch, lastQuotePollSuccessMs separation, and synthetic candle timestamp bucketing ---
    const rthNow = Date.UTC(2026, 11, 14, 16, 12, 0); // Mon 2026-12-14 11:12 ET (RTH open)
    const appClock = new FakeClock(rthNow);
    const mcp = new FakeRobinhoodMcpServer({ port: 0, nowMs: rthNow, devBypassToken: 'live-safety-tok' });
    const mcpInfo = await mcp.start();
    stopCallbacks.push(() => mcp.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'live-safety-tok',
      refreshToken: null,
      expiresAtMs: rthNow + 86_400_000 * 5,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: mcpInfo.baseUrl,
    });
    const ctx = createApp({
      port: 0,
      mcpUrl: mcpInfo.mcpUrl,
      isSimServer: false,
      dbPath: ':memory:',
      tokenStore,
      clock: appClock,
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: false,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const runWithClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(appClock, promise, 250);

    await runWithClock(ctx.initializeConnection());
    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const csrfToken = (bootRes.json() as { csrfToken: string }).csrfToken;
    const authHeaders = {
      host: '127.0.0.1:41973',
      origin: 'http://127.0.0.1:41973',
      cookie: sessionCookie,
      'x-csrf-token': csrfToken,
    };

    // B1. ChainSnapshot propagates truncated=false when pagination complete (HIGH #4) and lastQuotePollSuccessMs is populated (HIGH #6)
    const snap1 = ctx.buildSnapshot();
    expect(snap1.activeChain).not.toBeNull();
    expect(snap1.activeChain?.truncated).toBe(false);
    expect(snap1.lastQuotePollSuccessMs).toBeGreaterThan(0);

    // B2. Stale cached underlying quote on POST & PATCH /api/v1/triggers triggers live MCP getEquityQuotes fetch (HIGH #5)
    const appMcp = ctx.mcpClient as unknown as {
      getEquityQuotes: typeof ctx.mcpClient.getEquityQuotes;
      getOptionQuotes: typeof ctx.mcpClient.getOptionQuotes;
      getOptionInstrumentsPaged: typeof ctx.mcpClient.getOptionInstrumentsPaged;
    };
    const origGetEquityQuotes = appMcp.getEquityQuotes.bind(ctx.mcpClient);
    let liveEqFetchCount = 0;
    appMcp.getEquityQuotes = async (...args) => {
      liveEqFetchCount += 1;
      return origGetEquityQuotes(...args);
    };

    // Advance clock past staleQuoteWarningMs (5s) so cached underlying quote is stale!
    await appClock.advance(8_000);
    const heldPos = snap1.optionPositions[0]!;
    const createTrigRes = await runWithClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/triggers',
        headers: authHeaders,
        payload: {
          accountNumber: heldPos.accountNumber,
          optionId: heldPos.optionId,
          priceBasis: 'UNDERLYING',
          triggerRole: 'EXIT',
          condition: 'LTE',
          targetUnderlyingSubCents: 100_000, // $10.00 (far below spot so not already breached)
          exitPercent: 100,
          exitStyle: 'SMART',
        },
      }),
    );
    expect(createTrigRes.statusCode).toBe(201);
    expect(liveEqFetchCount).toBe(1);
    const createdTriggerId = (createTrigRes.json() as { triggers: Array<{ id: string }> }).triggers[0]?.id;

    // Advance another 8s -> PATCH /api/v1/triggers/:id MUST ALSO re-fetch live equity quote instead of trusting stale cache!
    await appClock.advance(8_000);
    const patchTrigRes = await runWithClock(
      ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/triggers/${encodeURIComponent(createdTriggerId)}`,
        headers: authHeaders,
        payload: {
          targetUnderlyingSubCents: 110_000,
          allowImmediateTrigger: false,
        },
      }),
    );
    expect(patchTrigRes.statusCode).toBe(200);
    expect(liveEqFetchCount).toBe(2);

    // B3. ChainSnapshot.truncated=true when getOptionInstrumentsPaged stops with complete=false (HIGH #4)
    const origGetInstPaged = appMcp.getOptionInstrumentsPaged.bind(ctx.mcpClient);
    appMcp.getOptionInstrumentsPaged = async (...args) => {
      const res = await origGetInstPaged(...args);
      return { ...res, complete: false, nextCursor: 'more-strikes' };
    };
    const chainRes = await runWithClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/chain/select',
        headers: authHeaders,
        payload: { symbol: 'QQQ', strikeRadius: 6 },
      }),
    );
    expect(chainRes.statusCode).toBe(200);
    const chainBody = chainRes.json() as { activeChain?: { truncated?: boolean }; chain?: { truncated?: boolean } };
    const selectedChain = chainBody.activeChain ?? chainBody.chain ?? ctx.buildSnapshot().activeChain;
    expect(selectedChain?.truncated).toBe(true);
    appMcp.getOptionInstrumentsPaged = origGetInstPaged;

    // B4. Synthetic equity candle uses lastTradeAtMs (not poll wall-clock), so a stale trade from a prior bar
    //     NEVER stamps a bogus synthetic candle in the current poll-time bucket (MEDIUM #9)
    const barBucketSec = Math.floor(Math.floor(appClock.now() / 1000) / 300) * 300;
    const prevBucketSec = barBucketSec - 300;
    const appClientRaw = ctx.mcpClient as unknown as {
      callToolRaw: (
        name: string,
        args: Record<string, unknown>,
        opts?: Record<string, unknown>,
      ) => Promise<unknown>;
    };
    const origAppCallRaw = appClientRaw.callToolRaw.bind(ctx.mcpClient);
    appClientRaw.callToolRaw = async (name, args, opts) => {
      if (name === 'get_equity_historicals') {
        return {
          data: {
            results: [
              {
                symbol: 'AAPL',
                bars: [
                  {
                    begins_at: new Date(prevBucketSec * 1000).toISOString(),
                    open_price: '220.00',
                    high_price: '221.00',
                    low_price: '219.50',
                    close_price: '220.50',
                    volume: 1000,
                  },
                ],
              },
            ],
          },
        };
      }
      return origAppCallRaw(name, args, opts);
    };
    // Seed AAPL equity quote with fresh poll quoteAsOfMs in current bucket, but stale lastTradeAtMs in prevBucketSec
    appMcp.getEquityQuotes = async () =>
      new Map([
        [
          'AAPL',
          {
            symbol: 'AAPL',
            lastPriceSubCents: 2_250_000, // $225.00
            bidSubCents: 2_249_900,
            askSubCents: 2_250_100,
            priorCloseSubCents: 2_200_000,
            changePct: 2.27,
            sparkline: [],
            quoteAsOfMs: appClock.now() + 2_000,
            lastTradeAtMs: (prevBucketSec - 60) * 1000, // older than last bar!
          },
        ],
      ]);
    await runWithClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/chain/select',
        headers: authHeaders,
        payload: { symbol: 'AAPL', strikeRadius: 6 },
      }),
    );
    const staleCandleRes = await runWithClock(
      ctx.app.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=AAPL&interval=5minute&bounds=regular',
        headers: authHeaders,
      }),
    );
    expect(staleCandleRes.statusCode).toBe(200);
    const staleAaplBars = (
      staleCandleRes.json() as { charts: Record<string, { bars: Array<{ timeSec: number; close: number }> }> }
    ).charts.AAPL?.bars;
    // Stale lastTradeAtMs (< prevBucketSec) MUST NOT append a synthetic bar in barBucketSec!
    expect(staleAaplBars).toHaveLength(1);
    expect(staleAaplBars[0]?.timeSec).toBe(prevBucketSec);
    expect(staleAaplBars[0]?.close).toBeCloseTo(220.5, 2);

    // B5. Separate lastQuotePollSuccessMs: refreshAccountOnly (orders/positions only, quotes already cached)
    //     advances lastPollSuccessMs WITHOUT falsely advancing lastQuotePollSuccessMs (HIGH #6)
    const beforeOrdersOnly = ctx.buildSnapshot();
    const prevQuoteTs = beforeOrdersOnly.lastQuotePollSuccessMs ?? 0;
    await appClock.advance(4_000);
    const refreshAfterRes = await runWithClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/account/select',
        headers: authHeaders,
        payload: { accountNumber: heldPos.accountNumber },
      }),
    );
    expect(refreshAfterRes.statusCode).toBe(200);
    // All positions & equities are already cached -> 0 new quote fetches -> lastPollSuccessMs advances, lastQuotePollSuccessMs stays at prevQuoteTs!
    const afterOrdersOnly = ctx.buildSnapshot();
    expect(afterOrdersOnly.lastPollSuccessMs).toBeGreaterThan(prevQuoteTs);
    expect(afterOrdersOnly.lastQuotePollSuccessMs).toBe(prevQuoteTs);
  });

  it('Track 1 Charting Backend: closed-session anchoring, SPX Mon 09:30 PG read lower bound, parseToolResult regex, session gating, live equity/option stitching, and batch resilience', async () => {
    // --- 1. Finding #10: Weekend/holiday closed-session anchoring for equity short intraday intervals ---
    const satAfternoonEt = Date.UTC(2026, 11, 19, 19, 0, 0); // Sat Dec 19 2026 14:00 ET
    const fri1600Et = Date.UTC(2026, 11, 18, 21, 0, 0); // Fri Dec 18 2026 16:00 ET
    const fri2000Et = Date.UTC(2026, 11, 19, 1, 0, 0); // Fri Dec 18 2026 20:00 ET
    expect(getEquityHistoryAnchorEndMs(satAfternoonEt, '15second', 'regular')).toBe(fri1600Et);
    expect(getEquityHistoryAnchorEndMs(satAfternoonEt, '15second', 'extended')).toBe(fri2000Et);
    expect(getEquityHistoryAnchorEndMs(satAfternoonEt, '15second', '24_5')).toBe(fri2000Et);
    expect(getEquityHistoryAnchorEndMs(satAfternoonEt, '30second', '24_5')).toBe(fri2000Et);
    expect(getHistoryAnchorEndMs(satAfternoonEt, false, '15second', '24_5')).toBe(fri2000Et);
    expect(getHistoryAnchorEndMs(satAfternoonEt, false, 'day', '24_5')).toBe(satAfternoonEt);

    // Christmas holiday Fri Dec 25 2026 12:00 ET -> prior trading day is Thu Dec 24 early close (13:00 ET regular, 20:00 ET extended/24_5)
    const xmasNoonEt = Date.UTC(2026, 11, 25, 17, 0, 0); // Fri Dec 25 2026 12:00 ET
    const thuDec24_1300Et = Date.UTC(2026, 11, 24, 18, 0, 0); // Thu Dec 24 2026 13:00 ET
    const thuDec24_2000Et = Date.UTC(2026, 11, 25, 1, 0, 0); // Thu Dec 24 2026 20:00 ET
    expect(getEquityHistoryAnchorEndMs(xmasNoonEt, '15second', 'regular')).toBe(thuDec24_1300Et);
    expect(getEquityHistoryAnchorEndMs(xmasNoonEt, '30second', 'regular')).toBe(thuDec24_1300Et);
    expect(getEquityHistoryAnchorEndMs(xmasNoonEt, '15second', 'extended')).toBe(thuDec24_2000Et);
    expect(getEquityHistoryAnchorEndMs(xmasNoonEt, '15second', '24_5')).toBe(thuDec24_2000Et);

    // Pre-market Mon Dec 21 2026 08:55 ET: regular anchored to Fri 16:00 ET; extended & 24_5 are open (stay at nowMs)
    const monPreMarketEt = Date.UTC(2026, 11, 21, 13, 55, 0);
    expect(getEquityHistoryAnchorEndMs(monPreMarketEt, '15second', 'regular')).toBe(fri1600Et);
    expect(getEquityHistoryAnchorEndMs(monPreMarketEt, '15second', 'extended')).toBe(monPreMarketEt);
    expect(getEquityHistoryAnchorEndMs(monPreMarketEt, '15second', '24_5')).toBe(monPreMarketEt);

    // Verify getEquityHistoricals sends anchored end_time + cap-safe span on weekend & holiday
    const anchorClock = new FakeClock(satAfternoonEt);
    const anchorGov = new RateGovernor({ clock: anchorClock, totalBurst: 30, totalRatePerSec: 30 });
    stopCallbacks.push(async () => anchorGov.dispose());
    const stubOauth = {
      getValidAccessToken: async () => 'tok-track1',
      getAuthState: () => ({ status: 'CONNECTED' as const, expiresAtMs: satAfternoonEt + 86_400_000 }),
    } as unknown as OAuthManager;
    const mcpClient = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      oauthManager: stubOauth,
      rateGovernor: anchorGov,
      clock: anchorClock,
    });
    const histCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const internalMcp = mcpClient as unknown as {
      client: { callTool: (req: { name: string; arguments?: Record<string, unknown> }) => Promise<unknown> };
      availableToolNames: Set<string>;
      indexIdBySymbol: Map<string, string>;
      callToolRaw: OfficialRobinhoodMcpClient['callToolRaw'];
    };
    internalMcp.availableToolNames = new Set([
      'get_equity_historicals',
      'get_index_historicals',
      'get_indexes',
    ]);
    internalMcp.indexIdBySymbol.set('MYIDX', 'idx-uuid-myidx');
    internalMcp.client = {
      callTool: async (req) => {
        const args = req.arguments ?? {};
        histCalls.push({ name: req.name, args });
        if (req.name === 'get_equity_historicals') {
          const syms = (args.symbols as string[] | undefined) ?? [];
          if (syms.includes('MYIDX')) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: "Symbol 'MYIDX' is a market index; use get_index_historicals(['MYIDX'])",
                },
              ],
            };
          }
          if (syms.includes('BADSYM')) {
            return {
              isError: true,
              content: [{ type: 'text', text: 'Unknown symbol in request batch' }],
            };
          }
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: syms.map((s) => ({
                    symbol: s,
                    bars: [
                      {
                        begins_at: new Date(fri1600Et - 60_000).toISOString(),
                        open_price: '100.00',
                        high_price: '101.00',
                        low_price: '99.50',
                        close_price: '100.50',
                        volume: 500,
                      },
                    ],
                  })),
                }),
              },
            ],
          };
        }
        if (req.name === 'get_index_historicals') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [
                    {
                      instrument_id: 'idx-uuid-myidx',
                      symbol: 'MYIDX',
                      data_points: [
                        {
                          begins_at: new Date(fri1600Et - 60_000).toISOString(),
                          open_value: '5800.00',
                          high_value: '5810.00',
                          low_value: '5795.00',
                          close_value: '5805.00',
                        },
                      ],
                    },
                  ],
                }),
              },
            ],
          };
        }
        return { content: [{ type: 'text', text: '{}' }] };
      },
    };

    const sat15s = await mcpClient.getEquityHistoricals({
      symbols: ['SPY'],
      interval: '15second',
      bounds: '24_5',
    });
    expect(sat15s.get('SPY')?.bars).toHaveLength(1);
    const satCall = histCalls[0]!;
    expect(Date.parse(String(satCall.args.end_time))).toBe(fri2000Et);
    expect(
      Date.parse(String(satCall.args.end_time)) - Date.parse(String(satCall.args.start_time)),
    ).toBeLessThanOrEqual(getMaxSafeEquityLookbackMs('15second', '24_5'));

    histCalls.length = 0;
    anchorClock.setNow(xmasNoonEt);
    await mcpClient.getEquityHistoricals({
      symbols: ['SPY'],
      interval: '30second',
      bounds: 'regular',
    });
    const xmasCall = histCalls[0]!;
    expect(Date.parse(String(xmasCall.args.end_time))).toBe(thuDec24_1300Et);
    expect(
      Date.parse(String(xmasCall.args.end_time)) - Date.parse(String(xmasCall.args.start_time)),
    ).toBeLessThanOrEqual(getMaxSafeEquityLookbackMs('30second', 'regular'));

    // --- 2. Finding #2: getEquityHistoricals unknown-symbol bisection + negative cache + index fallback ---
    histCalls.length = 0;
    const bisected = await mcpClient.getEquityHistoricals({
      symbols: ['SPY', 'QQQ', 'BADSYM'],
      interval: '5minute',
      bounds: 'regular',
    });
    expect([...bisected.keys()].sort()).toEqual(['QQQ', 'SPY']);

    // Second batch call skips negatively-cached BADSYM immediately in 1 MCP call
    histCalls.length = 0;
    const cachedSkip = await mcpClient.getEquityHistoricals({
      symbols: ['SPY', 'BADSYM'],
      interval: '5minute',
      bounds: 'regular',
    });
    expect([...cachedSkip.keys()]).toEqual(['SPY']);
    expect(histCalls).toHaveLength(1);
    expect(histCalls[0]?.args.symbols).toEqual(['SPY']);

    // Index fallback inside getEquityHistoricals discovers MYIDX and fetches SPY + MYIDX
    histCalls.length = 0;
    const withIdxFallback = await mcpClient.getEquityHistoricals({
      symbols: ['SPY', 'MYIDX'],
      interval: '5minute',
      bounds: 'regular',
    });
    expect([...withIdxFallback.keys()].sort()).toEqual(['MYIDX', 'SPY']);
    expect(mcpClient.isKnownIndexSymbol('MYIDX')).toBe(true);

    // --- 3. Finding #23: parseToolResult deterministic reject regex ---
    const runParseErrorCase = async (errorPayload: string): Promise<McpToolError> => {
      internalMcp.client = {
        callTool: async () => ({
          isError: true,
          content: [{ type: 'text', text: errorPayload }],
        }),
      };
      try {
        await mcpClient.callToolRaw('place_option_order', {}, { lane: RequestLane.INTERACTIVE });
        throw new Error('Expected McpToolError');
      } catch (err) {
        expect(err).toBeInstanceOf(McpToolError);
        return err as McpToolError;
      }
    };

    // Bare 400/404 in echoed request metadata MUST NOT be treated as deterministic reject
    expect(
      (await runParseErrorCase(JSON.stringify({ quantity: 400, detail: 'upstream retry' })))
        .isDeterministicReject,
    ).toBe(false);
    expect(
      (await runParseErrorCase(JSON.stringify({ strike: 400, message: 'temporary issue' })))
        .isDeterministicReject,
    ).toBe(false);
    expect(
      (
        await runParseErrorCase(
          JSON.stringify({ option_id: '11111111-404-4000-8000-111111111111', detail: 'reset' }),
        )
      ).isDeterministicReject,
    ).toBe(false);

    // Explicit HTTP/status/error 4xx MUST remain deterministic reject
    expect((await runParseErrorCase('HTTP 400 Bad Request')).isDeterministicReject).toBe(true);
    expect(
      (await runParseErrorCase(JSON.stringify({ status_code: 422, detail: 'bad payload' })))
        .isDeterministicReject,
    ).toBe(true);
    expect((await runParseErrorCase('status: 404')).isDeterministicReject).toBe(true);
    expect((await runParseErrorCase('error=403')).isDeterministicReject).toBe(true);
    expect((await runParseErrorCase('HTTP 400 request timeout')).isDeterministicReject).toBe(false);

    // --- 4. Finding #6: Session gating in isMarketOpenForChartBounds ---
    const wed1555Et = Date.UTC(2026, 11, 16, 20, 55, 0); // Wed 15:55 ET
    const wed1605Et = Date.UTC(2026, 11, 16, 21, 5, 0); // Wed 16:05 ET
    const wed1630Et = Date.UTC(2026, 11, 16, 21, 30, 0); // Wed 16:30 ET (Cboe Curb)
    const thu2335Et = Date.UTC(2026, 11, 18, 4, 35, 0); // Thu 23:35 ET (Cboe GTH + 24/5)
    const earlyClose1305Et = Date.UTC(2026, 11, 24, 18, 5, 0); // Thu Dec 24 13:05 ET (after 13:00 early close)

    // Non-option equity: RTH ends at 16:00 ET (13:00 ET early close), NOT 16:15 ET for SPY/QQQ/IWM
    expect(isMarketOpenForChartBounds(wed1555Et, 'regular', 'SPY', { isOption: false })).toBe(true);
    expect(isMarketOpenForChartBounds(wed1605Et, 'regular', 'SPY', { isOption: false })).toBe(false);
    expect(isMarketOpenForChartBounds(wed1605Et, 'regular', 'QQQ', { isOption: false })).toBe(false);
    expect(isMarketOpenForChartBounds(wed1605Et, 'extended', 'SPY', { isOption: false })).toBe(true);
    expect(isMarketOpenForChartBounds(earlyClose1305Et, 'regular', 'SPY', { isOption: false })).toBe(false);
    expect(isMarketOpenForChartBounds(thu2335Et, '24_5', 'SPY', { isOption: false })).toBe(true);

    // Cash indexes: live stitching ONLY during RTH even on extended / 24_5
    expect(isMarketOpenForChartBounds(wed1555Et, '24_5', 'SPX', { isOption: false, isIndex: true })).toBe(true);
    expect(isMarketOpenForChartBounds(wed1605Et, '24_5', 'SPX', { isOption: false, isIndex: true })).toBe(false);
    expect(isMarketOpenForChartBounds(wed1605Et, 'extended', 'SPX', { isOption: false, isIndex: true })).toBe(false);
    expect(isMarketOpenForChartBounds(thu2335Et, '24_5', 'SPX', { isOption: false, isIndex: true })).toBe(false);
    expect(isMarketOpenForChartBounds(thu2335Et, 'extended', 'CUSTOMIDX', { isOption: false, isIndex: true })).toBe(false);

    // EXTENDED_CURB: ONLY allowed when isOption && bounds !== 'regular'
    expect(isMarketOpenForChartBounds(thu2335Et, 'regular', 'SPX', { isOption: true })).toBe(false);
    expect(isMarketOpenForChartBounds(thu2335Et, '24_5', 'SPX', { isOption: true })).toBe(true);
    expect(isMarketOpenForChartBounds(wed1630Et, 'regular', 'SPX', { isOption: true })).toBe(false);
    expect(isMarketOpenForChartBounds(wed1630Et, 'extended', 'SPX', { isOption: true })).toBe(true);
    // SPY options still trade until 16:15 ET in regular session
    expect(isMarketOpenForChartBounds(wed1605Et, 'regular', 'SPY', { isOption: true })).toBe(true);

    // --- 5. Findings #2, #7, #8, #10 via registerMarketDataRoutes ---
    const mon0935Et = Date.UTC(2026, 11, 21, 14, 35, 0); // Mon Dec 21 2026 09:35:00 ET (RTH)
    const routeClock = new FakeClock(mon0935Et);
    const fri1559Sec = Math.floor(Date.UTC(2026, 11, 18, 20, 59, 45) / 1000); // Fri 15:59:45 ET
    const mon0934Sec = Math.floor(Date.UTC(2026, 11, 21, 14, 34, 45) / 1000); // Mon 09:34:45 ET
    const pgReadFromSecCalls: Array<{ sym: string; interval: string; fromTimeSec: number }> = [];

    const mockPgCandleCache = {
      isReady: () => true,
      getSeries: async (
        sym: string,
        interval: string,
        _bounds: string,
        fromTimeSec: number,
        _maxBars: number,
      ) => {
        pgReadFromSecCalls.push({ sym, interval, fromTimeSec });
        if (sym === 'SPX') {
          const friBar = {
            timeSec: fri1559Sec,
            open: 5900,
            high: 5905,
            low: 5898,
            close: 5902,
            volume: 0,
          };
          return {
            bars: friBar.timeSec >= fromTimeSec ? [friBar] : [],
            coverage: {
              earliestFetchedSec: fri1559Sec - 3600,
              latestFetchedSec: fri1559Sec,
            },
          };
        }
        return { bars: [], coverage: null };
      },
      upsertBars: async () => undefined,
    } as unknown as PgCandleCache;

    const chartCandlesCache = new Map<string, { data: { symbol: string; interval: '15second' | '30second' | 'minute' | '5minute' | '10minute' | '15minute' | '30minute' | 'hour' | '4hour' | 'day' | 'week' | 'month'; bounds: 'regular' | 'extended' | '24_5'; bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }>; asOfMs: number }; fetchedAtMs: number }>();
    const chartCandlesInFlight = new Map<string, Promise<typeof chartCandlesCache extends Map<string, { data: infer T; fetchedAtMs: number }> ? T | null : never>>();
    const underlyingQuotesCache = new Map<string, number>();
    const underlyingQuoteAsOfCache = new Map<string, number>();
    const equityQuoteCache = new Map<string, { symbol: string; lastPriceSubCents: number; bidSubCents: number; askSubCents: number; priorCloseSubCents: number; changePct: number; sparkline: number[]; quoteAsOfMs: number; lastTradeAtMs?: number }>();
    const optionCandlesCache = new Map<string, { bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }>; fetchedAtMs: number }>();
    const optionCandlesInFlight = new Map<string, Promise<Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }>>>();
    const quoteCache = new Map<string, { optionId: string; chainId: string; symbol: string; expirationDate: string; strikeSubCents: number; optionType: 'call' | 'put'; multiplier: number; minTicks: { aboveTick: number; belowTick: number; cutoffPrice: number }; bidSubCents: number; askSubCents: number; markSubCents: number; lastTradeSubCents: number; priorCloseSubCents: number; quoteAsOfMs: number; quoteUpdatedAtMs?: number; delta: number | null; gamma: number | null; theta: number | null; vega: number | null; impliedVolatility: number | null; openInterest: number; volume: number; changePct: number | null; overnightMarkOnly?: boolean; overnightStaleRth?: boolean }>();
    const instrumentCache = new Map();

    const optHistCalls: Array<{ optionId: string; interval: string; bounds: string }> = [];
    let failNextEquityHist: Error | null = null;
    const mockMcp = {
      getTransportState: () => 'READY',
      isKnownIndexSymbol: (sym: string) => sym.toUpperCase() === 'SPX',
      getEquityHistoricals: async (params: { symbols: string[]; interval: '15second' | '30second' | 'minute' | '5minute'; bounds?: 'regular' | 'extended' | '24_5' }) => {
        if (failNextEquityHist) {
          const err = failNextEquityHist;
          failNextEquityHist = null;
          throw err;
        }
        const m = new Map();
        for (const sym of params.symbols) {
          if (sym === 'SPX') {
            m.set('SPX', {
              symbol: 'SPX',
              interval: params.interval,
              bounds: params.bounds ?? 'regular',
              bars: [
                {
                  timeSec: mon0934Sec,
                  open: 5910,
                  high: 5912,
                  low: 5909,
                  close: 5911,
                  volume: 0,
                },
              ],
              asOfMs: routeClock.now(),
            });
          } else if (sym === 'NVDA') {
            const barSec = Math.floor(routeClock.now() / 1000 / 300) * 300 - 300;
            m.set('NVDA', {
              symbol: 'NVDA',
              interval: params.interval,
              bounds: params.bounds ?? 'regular',
              bars: [
                {
                  timeSec: barSec,
                  open: 140,
                  high: 141,
                  low: 139.5,
                  close: 140.5,
                  volume: 1000,
                },
              ],
              // Intentionally equal to routeClock.now() (>= liveAsOfMs) to verify Finding #7
              asOfMs: routeClock.now(),
            });
          }
        }
        return m;
      },
      getOptionHistoricals: async (
        optionId: string,
        interval: string,
        _startTime: string,
        _lane: RequestLane,
        bounds: string,
      ) => {
        optHistCalls.push({ optionId, interval, bounds });
        const step = INTERVAL_STEP_SEC[interval as keyof typeof INTERVAL_STEP_SEC] ?? 60;
        const nowBucket = Math.floor(Math.floor(routeClock.now() / 1000) / step) * step;
        // Sparse contract: last historical bar is 4 buckets behind current bucket!
        return [
          {
            timeSec: nowBucket - 4 * step,
            open: 3.1,
            high: 3.25,
            low: 3.05,
            close: 3.2,
            volume: 10,
          },
        ];
      },
    } as unknown as OfficialRobinhoodMcpClient;

    const routeApp = Fastify({ logger: false });
    registerMarketDataRoutes(routeApp, {
      mcpClient: mockMcp,
      pgCandleCache: mockPgCandleCache,
      clock: routeClock,
      isSimServer: false,
      ignoreMarketClosed: false,
      validSymbolRe: /^[A-Z0-9.\-^]{1,12}$/,
      safeOptionIdRe: /^[A-Za-z0-9_-]{3,64}$/,
      l2BookTtlMs: 3_000,
      optionCandlesTtlMs: 10_000,
      maxConcurrentQuoteWarms: 4,
      chartCandlesCache,
      chartCandlesInFlight,
      underlyingQuotesCache,
      underlyingQuoteAsOfCache,
      equityQuoteCache,
      priceBookCache: new Map(),
      priceBookInFlight: new Map(),
      optionCandlesCache,
      optionCandlesInFlight,
      quoteCache,
      instrumentCache,
      quoteWarmInFlight: new Map(),
      getSelectedChainSymbol: () => 'SPY',
      getSelectedStrikeRadius: () => 12,
      getChartCacheEpoch: () => 1,
      getEnrichmentEpoch: () => 1,
      getAuthSessionEpoch: () => 1,
      getIsClosing: () => false,
      getFocusedOptionId: () => null,
      setFocusedOptionId: () => undefined,
      getFocusedOptionIds: () => [],
      setFocusedOptionIds: () => undefined,
      getOptionPositions: () => [],
      setOptionPositions: () => undefined,
      getActiveChain: () => null,
      setActiveChain: () => undefined,
      loadChain: async () => null,
      setChartCandlesCacheEntry: (k, d, t) => chartCandlesCache.set(k, { data: d, fetchedAtMs: t }),
      setPriceBookCacheEntry: () => undefined,
      setOptionCandlesCacheEntry: (k, b, t) => optionCandlesCache.set(k, { bars: b, fetchedAtMs: t }),
      upsertQuoteRaceSafe: (q) => q,
      mergeQuotesIntoOptionPositions: (p) => p,
      broadcastSnapshot: () => undefined,
      broadcastQuoteDelta: () => undefined,
      sendDomainError: (reply, err) => {
        if (err instanceof AuthRequiredError) {
          return reply.code(401).send({ error: err.message, code: 'AUTH_REQUIRED' });
        }
        return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
      },
    });
    stopCallbacks.push(() => routeApp.close());

    // 5a. SPX Mon 09:35 ET 15second PG read lower bound preserves Friday's cached PG bars!
    const spxMonRes = await routeApp.inject({
      method: 'GET',
      url: '/api/v1/charts/candles?symbols=SPX&interval=15second&bounds=regular',
    });
    expect(spxMonRes.statusCode).toBe(200);
    const spxMonBars = (
      spxMonRes.json() as { charts: Record<string, { bars: Array<{ timeSec: number }> }> }
    ).charts.SPX?.bars ?? [];
    expect(pgReadFromSecCalls[0]?.fromTimeSec).toBeLessThanOrEqual(fri1559Sec);
    expect(spxMonBars.map((b) => b.timeSec)).toEqual([fri1559Sec, mon0934Sec]);

    // 5b. Finding #7: live equity quote stitches onto fresh historical series even when series.asOfMs >= liveAsOfMs
    const nvdaTradeMs = mon0935Et - 2_000; // 2s earlier than fresh fetch series.asOfMs!
    underlyingQuotesCache.set('NVDA', 1_425_000); // $142.50
    underlyingQuoteAsOfCache.set('NVDA', nvdaTradeMs);
    equityQuoteCache.set('NVDA', {
      symbol: 'NVDA',
      lastPriceSubCents: 1_425_000,
      bidSubCents: 1_424_900,
      askSubCents: 1_425_100,
      priorCloseSubCents: 1_400_000,
      changePct: 1.79,
      sparkline: [],
      quoteAsOfMs: nvdaTradeMs,
      lastTradeAtMs: nvdaTradeMs,
    });
    const nvdaRes = await routeApp.inject({
      method: 'GET',
      url: '/api/v1/charts/candles?symbols=NVDA&interval=5minute&bounds=regular',
    });
    expect(nvdaRes.statusCode).toBe(200);
    const nvdaBars = (
      nvdaRes.json() as { charts: Record<string, { bars: Array<{ timeSec: number; close: number }> }> }
    ).charts.NVDA?.bars ?? [];
    // Opened the next 5m bucket (09:35:00 -> trade at 09:34:58 is in 09:30 bucket! Wait: 09:34:58 is same bucket as 09:30 bar!)
    expect(nvdaBars[nvdaBars.length - 1]?.close).toBeCloseTo(142.5, 2);

    // Advance into next 5m bucket (09:35:10 ET) with trade at 09:35:08 ET while series.asOfMs = 09:35:10 ET -> appends new bar!
    await routeClock.advance(10_000);
    chartCandlesCache.clear();
    const nextBucketTradeMs = routeClock.now() - 2_000; // 09:35:08 ET (in 09:35 bucket > 09:30 lastBar)
    underlyingQuotesCache.set('NVDA', 1_430_000); // $143.00
    underlyingQuoteAsOfCache.set('NVDA', nextBucketTradeMs);
    equityQuoteCache.set('NVDA', {
      ...equityQuoteCache.get('NVDA')!,
      lastPriceSubCents: 1_430_000,
      quoteAsOfMs: nextBucketTradeMs,
      lastTradeAtMs: nextBucketTradeMs,
    });
    const nvdaNextBucketRes = await routeApp.inject({
      method: 'GET',
      url: '/api/v1/charts/candles?symbols=NVDA&interval=5minute&bounds=regular',
    });
    expect(nvdaNextBucketRes.statusCode).toBe(200);
    const nvdaNextBars = (
      nvdaNextBucketRes.json() as { charts: Record<string, { bars: Array<{ timeSec: number; close: number }> }> }
    ).charts.NVDA?.bars ?? [];
    expect(nvdaNextBars).toHaveLength(2);
    expect(nvdaNextBars[1]?.close).toBeCloseTo(143.0, 2);

    // 5c. Finding #2: Partial failure tolerance in /api/v1/charts/candles + stale cache fallback
    const staleFailData = {
      symbol: 'FAILSYM',
      interval: '5minute' as const,
      bounds: 'regular' as const,
      bars: [{ timeSec: mon0934Sec, open: 50, high: 51, low: 49, close: 50.5, volume: 100 }],
      asOfMs: routeClock.now() - 60_000,
    };
    // Stale entry (older than 18s TTL) for FAILSYM, fresh entry already cached for NVDA
    chartCandlesCache.set('FAILSYM:5minute:regular', {
      data: staleFailData,
      fetchedAtMs: routeClock.now() - 60_000,
    });
    // Attach a rejecting in-flight promise for FAILSYM and an uncached rejecting promise for NOSYM
    const rejectedFail = Promise.reject(new Error('Upstream transient 502'));
    rejectedFail.catch(() => undefined);
    chartCandlesInFlight.set('FAILSYM:5minute:regular', rejectedFail);
    const rejectedNoCache = Promise.reject(new Error('Upstream transient 502'));
    rejectedNoCache.catch(() => undefined);
    chartCandlesInFlight.set('NOSYM:5minute:regular', rejectedNoCache);

    const partialTolRes = await routeApp.inject({
      method: 'GET',
      url: '/api/v1/charts/candles?symbols=NVDA,FAILSYM,NOSYM&interval=5minute&bounds=regular',
    });
    expect(partialTolRes.statusCode).toBe(200);
    const partialCharts = (
      partialTolRes.json() as { charts: Record<string, { bars: Array<{ close: number }> }> }
    ).charts;
    // Preserved fresh NVDA AND fell back to stale cache for FAILSYM while tolerating NOSYM failure
    expect(partialCharts.NVDA?.bars.length).toBeGreaterThan(0);
    expect(partialCharts.FAILSYM?.bars[0]?.close).toBe(50.5);
    expect(partialCharts.NOSYM).toBeUndefined();

    // When ALL requested symbols fail with no stale fallback, error still propagates
    const rejectedOnly = Promise.reject(new Error('Upstream down'));
    rejectedOnly.catch(() => undefined);
    chartCandlesInFlight.set('ONLYFAIL:5minute:regular', rejectedOnly);
    const allFailRes = await routeApp.inject({
      method: 'GET',
      url: '/api/v1/charts/candles?symbols=ONLYFAIL&interval=5minute&bounds=regular',
    });
    expect(allFailRes.statusCode).toBe(502);

    // AuthRequiredError always propagates even when another symbol is cached!
    const rejectedAuth = Promise.reject(new AuthRequiredError('re-auth needed'));
    rejectedAuth.catch(() => undefined);
    chartCandlesInFlight.set('AUTHSYM:5minute:regular', rejectedAuth);
    const authFailRes = await routeApp.inject({
      method: 'GET',
      url: '/api/v1/charts/candles?symbols=NVDA,AUTHSYM&interval=5minute&bounds=regular',
    });
    expect(authFailRes.statusCode).toBe(401);

    // 5d. Finding #8: non-GTH option bounds clamp, sparse stitchLiveOptionMark (> last.timeSec), and 15s TTL
    const spyOptId = 'opt-spy-sparse-001';
    quoteCache.set(spyOptId, {
      optionId: spyOptId,
      chainId: 'chain-spy',
      symbol: 'SPY',
      expirationDate: '2026-12-24',
      strikeSubCents: 6_000_000,
      optionType: 'call',
      multiplier: 100,
      minTicks: { aboveTick: 0.05, belowTick: 0.01, cutoffPrice: 3 },
      bidSubCents: 38_000,
      askSubCents: 40_000,
      markSubCents: 39_000, // $3.90
      lastTradeSubCents: 39_000,
      priorCloseSubCents: 32_000,
      quoteAsOfMs: routeClock.now(),
      quoteUpdatedAtMs: routeClock.now() - 1_000,
      delta: 0.5,
      gamma: 0.02,
      theta: -0.05,
      vega: 0.1,
      impliedVolatility: 0.2,
      openInterest: 1000,
      volume: 50,
      changePct: 21.8,
    });
    const optRes1 = await routeApp.inject({
      method: 'GET',
      url: `/api/v1/charts/option-candles?optionId=${spyOptId}&interval=15second&bounds=24_5`,
    });
    expect(optRes1.statusCode).toBe(200);
    const optBody1 = optRes1.json() as {
      ok: boolean;
      bounds: string;
      bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number }>;
    };
    // Clamped non-GTH SPY option to 'regular' before cache lookup and getOptionHistoricals
    expect(optBody1.bounds).toBe('regular');
    expect(optHistCalls).toHaveLength(1);
    expect(optHistCalls[0]?.bounds).toBe('regular');
    // Sparse contract skipped 4 buckets (bucketSec = last.timeSec + 4*15 > last.timeSec) -> STILL appends live candle!
    expect(optBody1.bars).toHaveLength(2);
    expect(optBody1.bars[1]?.timeSec).toBe(optBody1.bars[0]!.timeSec + 60);
    expect(optBody1.bars[1]?.close).toBeCloseTo(3.9, 2);

    // Cache hit within 4_500ms 15s TTL -> 0 new calls
    await routeClock.advance(2_000);
    await routeApp.inject({
      method: 'GET',
      url: `/api/v1/charts/option-candles?optionId=${spyOptId}&interval=15second&bounds=24_5`,
    });
    expect(optHistCalls).toHaveLength(1);

    // Advance past 4_500ms 15s interval TTL (still < 10_000ms flat optionCandlesTtlMs) -> refreshes!
    await routeClock.advance(3_000);
    await routeApp.inject({
      method: 'GET',
      url: `/api/v1/charts/option-candles?optionId=${spyOptId}&interval=15second&bounds=24_5`,
    });
    expect(optHistCalls).toHaveLength(2);
  });

  it('OfficialRobinhoodMcpClient resolves regular_curb_hours -> regular_curb_overnight_hours across enum, anyOf, and oneOf schemas for both single-leg and multi-leg orders', async () => {
    const clock = new FakeClock(Date.UTC(2026, 11, 18, 4, 30, 0));
    const tokenStore = new InMemoryTokenStore();
    const oauthManager = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      clock,
    });
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });
    stopCallbacks.push(async () => rateGovernor.dispose());

    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      oauthManager,
      rateGovernor,
      clock,
    });

    const internal = client as unknown as {
      availableToolNames: Set<string>;
      toolSchemasByName: Map<string, Record<string, unknown>>;
      capabilities: Record<string, unknown>;
      client: object;
      callToolRaw: (toolName: string, args: Record<string, unknown>, opts: unknown) => Promise<unknown>;
    };
    internal.client = {};
    internal.capabilities = {
      hasPlaceMultiLegOptionOrder: true,
      hasReviewOptionOrder: true,
      hasMarketOptionOrders: true,
    };
    internal.availableToolNames.add('place_option_order');
    internal.availableToolNames.add('place_multi_leg_option_order');

    const sentCalls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
    internal.callToolRaw = async (toolName, args) => {
      sentCalls.push({ toolName, args });
      return {
        data: {
          order: {
            id: `brk-${sentCalls.length}`,
            ref_id: args['ref_id'],
            state: 'confirmed',
            direction: 'debit',
            quantity: '1',
            processed_quantity: '0',
            price: '2.00',
            legs: [],
          },
        },
      };
    };

    // 1. Nested anyOf schema advertising regular_curb_overnight_hours resolves regular_curb_hours -> regular_curb_overnight_hours on BOTH tools
    const anyOfSchema = {
      account_number: { type: 'string' },
      ref_id: { type: 'string' },
      direction: { type: 'string' },
      price: { type: 'string' },
      quantity: { type: 'number' },
      order_type: { type: 'string' },
      time_in_force: { type: 'string' },
      market_hours: {
        anyOf: [
          { type: 'string', enum: ['regular_hours', 'regular_curb_overnight_hours'] },
          { type: 'null' },
        ],
      },
      legs: { type: 'array' },
    };
    internal.toolSchemasByName.set('place_option_order', anyOfSchema);
    internal.toolSchemasByName.set('place_multi_leg_option_order', anyOfSchema);

    await client.placeOptionOrder({
      accountNumber: 'ACCT-1',
      refId: '88888888-8888-4888-8888-888888888881',
      optionId: 'opt-spx-1',
      symbol: 'SPX',
      side: 'buy',
      positionEffect: 'open',
      orderType: 'limit',
      quantity: 1,
      limitPriceDecimal: '2.00',
      direction: 'debit',
      timeInForce: 'gfd',
      marketHours: 'regular_curb_hours',
    });
    await client.placeMultiLegOptionOrder({
      accountNumber: 'ACCT-1',
      refId: '88888888-8888-4888-8888-888888888882',
      symbol: 'SPX',
      direction: 'debit',
      quantity: 1,
      limitPriceDecimal: '2.00',
      timeInForce: 'gfd',
      marketHours: 'regular_curb_hours',
      legs: [
        { optionId: 'opt-spx-1', side: 'buy', positionEffect: 'open', ratioQuantity: 1 },
        { optionId: 'opt-spx-2', side: 'sell', positionEffect: 'open', ratioQuantity: 1 },
      ],
    });
    expect(sentCalls[0]?.args['market_hours']).toBe('regular_curb_overnight_hours');
    expect(sentCalls[1]?.args['market_hours']).toBe('regular_curb_overnight_hours');

    // 2. Nested oneOf schema explicitly enumerating ONLY regular_curb_hours preserves regular_curb_hours
    const oneOfCurbOnlySchema = {
      ...anyOfSchema,
      market_hours: {
        oneOf: [
          { type: 'string', enum: ['regular_hours', 'regular_curb_hours'] },
          { type: 'null' },
        ],
      },
    };
    internal.toolSchemasByName.set('place_multi_leg_option_order', oneOfCurbOnlySchema);
    await client.placeMultiLegOptionOrder({
      accountNumber: 'ACCT-1',
      refId: '88888888-8888-4888-8888-888888888883',
      symbol: 'SPX',
      direction: 'debit',
      quantity: 1,
      limitPriceDecimal: '2.00',
      timeInForce: 'gfd',
      marketHours: 'regular_curb_hours',
      legs: [
        { optionId: 'opt-spx-1', side: 'buy', positionEffect: 'open', ratioQuantity: 1 },
        { optionId: 'opt-spx-2', side: 'sell', positionEffect: 'open', ratioQuantity: 1 },
      ],
    });
    expect(sentCalls[2]?.args['market_hours']).toBe('regular_curb_hours');

    // 3. Market orders always resolve to regular_hours
    await client.placeOptionOrder({
      accountNumber: 'ACCT-1',
      refId: '88888888-8888-4888-8888-888888888884',
      optionId: 'opt-spx-1',
      symbol: 'SPX',
      side: 'buy',
      positionEffect: 'open',
      orderType: 'market',
      quantity: 1,
      direction: 'debit',
      timeInForce: 'gfd',
      marketHours: 'regular_curb_hours',
    });
    expect(sentCalls[3]?.args['market_hours']).toBe('regular_hours');

    // 4. Schema explicitly disallowing both extended/overnight market_hours fails deterministically
    internal.toolSchemasByName.set('place_option_order', {
      ...anyOfSchema,
      market_hours: { type: 'string', enum: ['regular_hours'] },
    });
    await expect(
      client.placeOptionOrder({
        accountNumber: 'ACCT-1',
        refId: '88888888-8888-4888-8888-888888888885',
        optionId: 'opt-spx-1',
        symbol: 'SPX',
        side: 'buy',
        positionEffect: 'open',
        orderType: 'limit',
        quantity: 1,
        limitPriceDecimal: '2.00',
        direction: 'debit',
        timeInForce: 'gfd',
        marketHours: 'regular_curb_hours',
      }),
    ).rejects.toThrow(/does not allow extended\/overnight option market_hours/i);
  });

  it('auto-removes excess stop triggers immediately on manual partial STC sell and disarms remaining on full sell', async () => {
    const rthNow = Date.UTC(2026, 11, 14, 16, 12, 0); // Mon 2026-12-14 11:12 ET (RTH open)
    const appClock = new FakeClock(rthNow);
    const mcp = new FakeRobinhoodMcpServer({ port: 0, nowMs: rthNow, devBypassToken: 'trim-stop-tok' });
    const mcpInfo = await mcp.start();
    stopCallbacks.push(() => mcp.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'trim-stop-tok',
      refreshToken: null,
      expiresAtMs: rthNow + 86_400_000 * 5,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: mcpInfo.baseUrl,
    });
    const ctx = createApp({
      port: 0,
      mcpUrl: mcpInfo.mcpUrl,
      isSimServer: false,
      dbPath: ':memory:',
      tokenStore,
      clock: appClock,
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const runWithClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(appClock, promise, 250);

    await runWithClock(ctx.initializeConnection());
    const bootCode = ctx.getInitialBootCode();
    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: bootCode },
    });
    expect(bootRes.statusCode).toBe(200);
    const bootJson = bootRes.json() as { csrfToken: string };
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const authHeaders = {
      host: '127.0.0.1:41973',
      origin: 'http://127.0.0.1:41973',
      cookie: sessionCookie,
      'x-csrf-token': bootJson.csrfToken,
    };

    // Switch to LIVE mode
    const liveRes = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/policy',
      headers: authHeaders,
      payload: { mode: 'LIVE', allowMarketOrders: true },
    });
    expect(liveRes.statusCode).toBe(200);

    // Cancel any seeded working orders so all contracts on the position are unencumbered
    await runWithClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/cancel-all',
        headers: authHeaders,
        payload: {},
      }),
    );
    await runWithClock(ctx.refreshAll());

    const snap = ctx.buildSnapshot();
    const longPos = snap.optionPositions.find(
      (p) => p.positionType === 'long' && p.quantity >= 3 && p.availableQty === p.quantity,
    );
    expect(longPos).toBeDefined();
    const initQty = longPos!.quantity;
    const stopTarget = Math.max(500, Math.floor((longPos!.markSubCents * 0.5) / 100) * 100);

    // Arm `initQty` separate 1x stop triggers (matching the 3x STP 1 ladder setup)
    const armedIds: string[] = [];
    for (let i = 0; i < initQty; i++) {
      appClock.setNow(appClock.now() + 50);
      const createRes = await runWithClock(
        ctx.app.inject({
          method: 'POST',
          url: '/api/v1/triggers',
          headers: authHeaders,
          payload: {
            accountNumber: snap.activeAccountNumber!,
            optionId: longPos!.optionId,
            priceBasis: 'OPTION_MARK',
            triggerRole: 'EXIT',
            quantity: 1,
            exitPercent: Math.max(1, Math.round(100 / initQty)),
            exitStyle: 'SMART',
            confirmTicks: 1,
            condition: 'LTE',
            targetUnderlyingSubCents: stopTarget,
          },
        }),
      );
      expect(createRes.statusCode).toBe(201);
      const createdJson = createRes.json() as { triggers: Array<{ id: string }> };
      armedIds.push(createdJson.triggers[0]!.id);
    }

    // Manually sell 1x (marketable limit at bid -> fills immediately)
    const partialSellRes = await runWithClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: {
          refId: '99999999-9999-4999-8999-999999999901',
          intent: {
            accountNumber: snap.activeAccountNumber!,
            optionId: longPos!.optionId,
            symbol: longPos!.symbol,
            expirationDate: longPos!.expirationDate,
            strikeSubCents: longPos!.strikeSubCents,
            optionType: longPos!.optionType,
            action: 'STC',
            orderType: 'limit',
            quantity: 1,
            limitPriceSubCents: longPos!.bidSubCents,
            timeInForce: 'gfd',
          },
        },
      }),
    );
    expect(partialSellRes.statusCode).toBe(201);

    // Immediately check GET /api/v1/triggers -> 1 excess stop was auto-cancelled, (initQty - 1) stay ARMED!
    const afterPartial = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/triggers',
      headers: authHeaders,
    });
    expect(afterPartial.statusCode).toBe(200);
    const triggersAfterPartial = (afterPartial.json() as { triggers: Array<{ id: string; status: string }> }).triggers;
    const armedAfterPartial = triggersAfterPartial.filter((t) => armedIds.includes(t.id) && t.status === 'ARMED');
    const cancelledAfterPartial = triggersAfterPartial.filter((t) => armedIds.includes(t.id) && t.status === 'CANCELLED');
    expect(armedAfterPartial).toHaveLength(initQty - 1);
    expect(cancelledAfterPartial).toHaveLength(1);

    // Manually sell remaining (initQty - 1) contracts -> ALL remaining stops immediately CANCELLED_FLAT!
    const fullSellRes = await runWithClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: {
          refId: '99999999-9999-4999-8999-999999999902',
          intent: {
            accountNumber: snap.activeAccountNumber!,
            optionId: longPos!.optionId,
            symbol: longPos!.symbol,
            expirationDate: longPos!.expirationDate,
            strikeSubCents: longPos!.strikeSubCents,
            optionType: longPos!.optionType,
            action: 'STC',
            orderType: 'limit',
            quantity: initQty - 1,
            limitPriceSubCents: longPos!.bidSubCents,
            timeInForce: 'gfd',
          },
        },
      }),
    );
    expect(fullSellRes.statusCode).toBe(201);

    const afterFull = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/triggers',
      headers: authHeaders,
    });
    expect(afterFull.statusCode).toBe(200);
    const triggersAfterFull = (afterFull.json() as { triggers: Array<{ id: string; status: string }> }).triggers;
    expect(triggersAfterFull.filter((t) => armedIds.includes(t.id) && t.status === 'ARMED')).toHaveLength(0);
    expect(triggersAfterFull.filter((t) => armedIds.includes(t.id) && t.status === 'CANCELLED_FLAT')).toHaveLength(initQty - 1);
  });

  it('GET /api/v1/charts/candles synthesizes today developing RTH daily/weekly candle when upstream omits today, reuses warm intraday cache, and blocks pre-market/after-hours contamination', async () => {
    // Tue Dec 22, 2026 13:48 EST (during RTH: 18:48 UTC)
    const tue1348Est = Date.UTC(2026, 11, 22, 18, 48, 0);
    const tue0845Est = Date.UTC(2026, 11, 22, 13, 45, 0);
    const tue1630Est = Date.UTC(2026, 11, 22, 21, 30, 0);
    const monDailySec = Date.UTC(2026, 11, 21, 0, 0, 0) / 1000;
    const tueDailySec = Date.UTC(2026, 11, 22, 0, 0, 0) / 1000;
    const monWeekSec = Date.UTC(2026, 11, 21, 0, 0, 0) / 1000;
    const tue0925Sec = Date.UTC(2026, 11, 22, 14, 25, 0) / 1000; // Pre-market (must be excluded)
    const tue0930Sec = Date.UTC(2026, 11, 22, 14, 30, 0) / 1000; // RTH open
    const tue1345Sec = Date.UTC(2026, 11, 22, 18, 45, 0) / 1000; // RTH mid-day
    const tue1555Sec = Date.UTC(2026, 11, 22, 20, 55, 0) / 1000; // Final RTH 5m bar
    const tue1600Sec = Date.UTC(2026, 11, 22, 21, 0, 0) / 1000;  // After-hours (must be excluded)

    let clockNowMs = tue1348Est;
    const routeClock = { now: () => clockNowMs };
    const routeApp = Fastify({ logger: false });
    const chartCandlesCache = new Map<string, { data: { symbol: string; interval: '15second' | '30second' | 'minute' | '5minute' | '10minute' | '15minute' | '30minute' | 'hour' | '4hour' | 'day' | 'week' | 'month'; bounds: 'regular' | 'extended' | '24_5'; bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }>; asOfMs: number }; fetchedAtMs: number }>();
    const chartCandlesInFlight = new Map<string, Promise<typeof chartCandlesCache extends Map<string, { data: infer T; fetchedAtMs: number }> ? T | null : never>>();
    const underlyingQuotesCache = new Map<string, number>();
    const underlyingQuoteAsOfCache = new Map<string, number>();
    const equityQuoteCache = new Map<string, { symbol: string; lastPriceSubCents: number; bidSubCents: number; askSubCents: number; priorCloseSubCents: number; changePct: number; sparkline: number[]; quoteAsOfMs: number; lastTradeAtMs?: number }>();
    const optionCandlesCache = new Map<string, { bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }>; fetchedAtMs: number }>();
    const optionCandlesInFlight = new Map<string, Promise<Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }>>>();
    const quoteCache = new Map<string, { optionId: string; chainId: string; symbol: string; expirationDate: string; strikeSubCents: number; optionType: 'call' | 'put'; multiplier: number; minTicks: { aboveTick: number; belowTick: number; cutoffPrice: number }; bidSubCents: number; askSubCents: number; markSubCents: number; lastTradeSubCents: number; priorCloseSubCents: number; quoteAsOfMs: number; quoteUpdatedAtMs?: number; delta: number | null; gamma: number | null; theta: number | null; vega: number | null; impliedVolatility: number | null; openInterest: number; volume: number; changePct: number | null; overnightMarkOnly?: boolean; overnightStaleRth?: boolean }>();

    const histCalls: Array<{ symbols: string[]; interval: string; bounds: string; startTimeIso?: string; endTimeIso?: string }> = [];
    let returnEmpty5m = false;
    let pending5mDeferred: { resolve: () => void; reject: (err: Error) => void; started: Promise<void> } | null = null;
    let markPending5mStarted: (() => void) | null = null;

    const mockMcp = {
      getTransportState: () => 'READY',
      isKnownIndexSymbol: () => false,
      getEquityHistoricals: async (params: {
        symbols: string[];
        interval: '5minute' | 'day' | 'week' | 'month';
        bounds?: 'regular' | 'extended' | '24_5';
        startTimeIso?: string;
        endTimeIso?: string;
      }) => {
        histCalls.push({
          symbols: [...params.symbols],
          interval: params.interval,
          bounds: params.bounds ?? 'regular',
          startTimeIso: params.startTimeIso,
          endTimeIso: params.endTimeIso,
        });
        const out = new Map();
        for (const sym of params.symbols) {
          if (params.interval === 'day') {
            // Simulates real Robinhood MCP omitting today (Dec 22) during RTH -> ends on yesterday (Dec 21)
            out.set(sym, {
              symbol: sym,
              interval: 'day',
              bounds: params.bounds ?? 'regular',
              bars: [
                { timeSec: monDailySec, open: 585, high: 590, low: 584, close: 589, volume: 42_000_000 },
              ],
              asOfMs: routeClock.now(),
            });
          } else if (params.interval === 'week') {
            out.set(sym, {
              symbol: sym,
              interval: 'week',
              bounds: params.bounds ?? 'regular',
              bars: [
                { timeSec: monWeekSec, open: 585, high: 590, low: 584, close: 589, volume: 42_000_000 },
              ],
              asOfMs: routeClock.now(),
            });
          } else if (params.interval === '5minute') {
            if (pending5mDeferred) {
              const gate = pending5mDeferred;
              pending5mDeferred = null;
              markPending5mStarted?.();
              await new Promise<void>((res, rej) => {
                gate.resolve = res;
                gate.reject = rej;
              });
            }
            const bars = returnEmpty5m
              ? []
              : [
                  // Pre-market bar should be ignored by RTH aggregation
                  { timeSec: tue0925Sec, open: 580, high: 582, low: 579, close: 581, volume: 100_000 },
                  // RTH open bar
                  { timeSec: tue0930Sec, open: 591.2, high: 593.0, low: 589.5, close: 592.4, volume: 2_000_000 },
                  // RTH mid-day bar
                  { timeSec: tue1345Sec, open: 592.4, high: 594.8, low: 591.0, close: 593.4, volume: 1_500_000 },
                  ...(routeClock.now() >= Date.UTC(2026, 11, 22, 21, 0, 0)
                    ? [
                        { timeSec: tue1555Sec, open: 593.4, high: 595.2, low: 593.0, close: 594.9, volume: 900_000 },
                        // After-hours bar should be ignored by RTH aggregation
                        { timeSec: tue1600Sec, open: 605, high: 612, low: 604, close: 610, volume: 500_000 },
                      ]
                    : []),
                ];
            out.set(sym, {
              symbol: sym,
              interval: '5minute',
              bounds: params.bounds ?? 'regular',
              bars,
              asOfMs: routeClock.now(),
            });
          }
        }
        return out;
      },
      getOptionHistoricals: async () => [
        { timeSec: monDailySec, open: 3.1, high: 3.4, low: 3.0, close: 3.25, volume: 500 },
      ],
    } as unknown as OfficialRobinhoodMcpClient;

    let chartEpoch = 1;
    registerMarketDataRoutes(routeApp, {
      mcpClient: mockMcp,
      clock: routeClock,
      isSimServer: false,
      ignoreMarketClosed: false,
      validSymbolRe: /^[A-Z0-9.\-^]{1,12}$/,
      safeOptionIdRe: /^[A-Za-z0-9._:-]{1,96}$/,
      l2BookTtlMs: 5_000,
      optionCandlesTtlMs: 30_000,
      maxConcurrentQuoteWarms: 4,
      chartCandlesCache,
      chartCandlesInFlight,
      underlyingQuotesCache,
      underlyingQuoteAsOfCache,
      equityQuoteCache,
      priceBookCache: new Map(),
      priceBookInFlight: new Map(),
      optionCandlesCache,
      optionCandlesInFlight,
      quoteCache,
      instrumentCache: new Map(),
      quoteWarmInFlight: new Map(),
      getSelectedChainSymbol: () => 'SPY',
      getSelectedStrikeRadius: () => 20,
      getChartCacheEpoch: () => chartEpoch,
      getEnrichmentEpoch: () => 1,
      getAuthSessionEpoch: () => 1,
      getIsClosing: () => false,
      getFocusedOptionId: () => null,
      setFocusedOptionId: () => undefined,
      getFocusedOptionIds: () => [],
      setFocusedOptionIds: () => undefined,
      getOptionPositions: () => [],
      setOptionPositions: () => undefined,
      getActiveChain: () => null,
      setActiveChain: () => undefined,
      loadChain: async () => null,
      setChartCandlesCacheEntry: (k, data, fetchedAtMs) => {
        chartCandlesCache.set(k, { data, fetchedAtMs });
      },
      setPriceBookCacheEntry: () => undefined,
      setOptionCandlesCacheEntry: (k, bars, fetchedAtMs) => {
        optionCandlesCache.set(k, { bars, fetchedAtMs });
      },
      upsertQuoteRaceSafe: (q) => q,
      mergeQuotesIntoOptionPositions: (p) => p,
      broadcastSnapshot: () => undefined,
      broadcastQuoteDelta: () => undefined,
      sendDomainError: (reply, err) =>
        reply.code(502).send({ error: err instanceof Error ? err.message : String(err) }),
    });
    await routeApp.ready();

    try {
      // 1. Live RTH quote at 13:48 EST ($595.50 — sets a new intraday high above 5m bar's $594.80)
      underlyingQuotesCache.set('SPY', 5_955_000);
      underlyingQuoteAsOfCache.set('SPY', tue1348Est);
      equityQuoteCache.set('SPY', {
        symbol: 'SPY',
        lastPriceSubCents: 5_955_000,
        bidSubCents: 5_954_900,
        askSubCents: 5_955_100,
        priorCloseSubCents: 5_890_000,
        changePct: 1.1,
        sparkline: [],
        quoteAsOfMs: tue1348Est,
        lastTradeAtMs: tue1348Est - 1_000,
      });

      const dayRes = await routeApp.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=SPY&interval=day&bounds=regular',
      });
      expect(dayRes.statusCode).toBe(200);
      const spyDayBars = (
        dayRes.json() as { charts: { SPY: { bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }> } } }
      ).charts.SPY.bars;
      // Yesterday's bar + synthesized today bar with exact RTH open/low/volume + live quote high/close
      expect(spyDayBars).toHaveLength(2);
      expect(spyDayBars[0]?.timeSec).toBe(monDailySec);
      expect(spyDayBars[1]).toEqual({
        timeSec: tueDailySec,
        open: 591.2,
        high: 595.5,
        low: 589.5,
        close: 595.5,
        volume: 3_500_000,
      });
      // Underlying chartCandlesCache stays pure (unpolluted by synthetic today bar)
      expect(chartCandlesCache.get('SPY:day:regular')?.data.bars).toHaveLength(1);

      // 2. Weekly chart reuses todaySessionBarCache (0 extra 5m calls!) and updates week high/close
      const callsBeforeWeek = histCalls.filter((c) => c.interval === '5minute').length;
      const weekRes = await routeApp.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=SPY&interval=week&bounds=regular',
      });
      expect(weekRes.statusCode).toBe(200);
      expect(histCalls.filter((c) => c.interval === '5minute').length).toBe(callsBeforeWeek);
      const spyWeekBars = (
        weekRes.json() as { charts: { SPY: { bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number }> } } }
      ).charts.SPY.bars;
      expect(spyWeekBars).toHaveLength(1);
      expect(spyWeekBars[0]?.high).toBe(595.5);
      expect(spyWeekBars[0]?.close).toBe(595.5);

      // 3. 0-MCP-call reuse from warm chartCandlesCache (`5minute:extended`) for a fresh symbol (NVDA)
      chartCandlesCache.set('NVDA:5minute:extended', {
        data: {
          symbol: 'NVDA',
          interval: '5minute',
          bounds: 'extended',
          bars: [
            { timeSec: tue0925Sec, open: 130, high: 131, low: 129, close: 130.5, volume: 50_000 },
            { timeSec: tue0930Sec, open: 135, high: 137.5, low: 134.2, close: 136.8, volume: 4_000_000 },
          ],
          asOfMs: tue1348Est,
        },
        fetchedAtMs: tue1348Est,
      });
      const callsBeforeNvda = histCalls.filter((c) => c.interval === '5minute').length;
      const nvdaDayRes = await routeApp.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=NVDA&interval=day&bounds=regular',
      });
      expect(nvdaDayRes.statusCode).toBe(200);
      expect(histCalls.filter((c) => c.interval === '5minute').length).toBe(callsBeforeNvda);
      const nvdaBars = (
        nvdaDayRes.json() as { charts: { NVDA: { bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }> } } }
      ).charts.NVDA.bars;
      expect(nvdaBars).toHaveLength(2);
      expect(nvdaBars[1]).toEqual({
        timeSec: tueDailySec,
        open: 135,
        high: 137.5,
        low: 134.2,
        close: 136.8,
        volume: 4_000_000,
      });

      // 4. Fallback to live RTH quote when 5m bars are empty (e.g. right after 09:30 open)
      returnEmpty5m = true;
      underlyingQuotesCache.set('QQQ', 5_210_000);
      underlyingQuoteAsOfCache.set('QQQ', tue1348Est);
      equityQuoteCache.set('QQQ', {
        symbol: 'QQQ',
        lastPriceSubCents: 5_210_000,
        bidSubCents: 5_209_900,
        askSubCents: 5_210_100,
        priorCloseSubCents: 5_180_000,
        changePct: 0.58,
        sparkline: [],
        quoteAsOfMs: tue1348Est,
        lastTradeAtMs: tue1348Est - 1_000,
      });
      const qqqDayRes = await routeApp.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=QQQ&interval=day&bounds=regular',
      });
      expect(qqqDayRes.statusCode).toBe(200);
      const qqqBars = (
        qqqDayRes.json() as { charts: { QQQ: { bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number }> } } }
      ).charts.QQQ.bars;
      expect(qqqBars).toHaveLength(2);
      expect(qqqBars[1]?.timeSec).toBe(tueDailySec);
      expect(qqqBars[1]?.close).toBe(521);
      returnEmpty5m = false;

      // 5. Option contract daily chart appends today's live mark bar when upstream ends on yesterday
      const spyOptId = 'opt-spy-daily-001';
      quoteCache.set(spyOptId, {
        optionId: spyOptId,
        chainId: 'chain-spy',
        symbol: 'SPY',
        expirationDate: '2026-12-24',
        strikeSubCents: 5_950_000,
        optionType: 'call',
        multiplier: 100,
        minTicks: { aboveTick: 0.05, belowTick: 0.01, cutoffPrice: 3 },
        bidSubCents: 41_000,
        askSubCents: 43_000,
        markSubCents: 42_000, // $4.20
        lastTradeSubCents: 42_000,
        priorCloseSubCents: 32_500,
        quoteAsOfMs: tue1348Est,
        quoteUpdatedAtMs: tue1348Est - 1_000,
        delta: 0.5,
        gamma: 0.02,
        theta: -0.05,
        vega: 0.1,
        impliedVolatility: 0.2,
        openInterest: 1000,
        volume: 50,
        changePct: 29.2,
      });
      const optDayRes = await routeApp.inject({
        method: 'GET',
        url: `/api/v1/charts/option-candles?optionId=${spyOptId}&interval=day&bounds=regular`,
      });
      expect(optDayRes.statusCode).toBe(200);
      const optDayBars = (
        optDayRes.json() as { bars: Array<{ timeSec: number; close: number }> }
      ).bars;
      expect(optDayBars).toHaveLength(2);
      expect(optDayBars[1]).toMatchObject({ timeSec: tueDailySec, close: 4.2 });

      // 6. Post-close pre-settlement (16:30 EST): uses completed 09:30–16:00 RTH 5m bars ONLY and ignores after-hours quote ($610)
      chartEpoch += 1;
      chartCandlesCache.clear();
      clockNowMs = tue1630Est;
      underlyingQuotesCache.set('SPY', 6_100_000);
      underlyingQuoteAsOfCache.set('SPY', tue1630Est);
      equityQuoteCache.set('SPY', {
        symbol: 'SPY',
        lastPriceSubCents: 6_100_000,
        bidSubCents: 6_099_000,
        askSubCents: 6_101_000,
        priorCloseSubCents: 5_890_000,
        changePct: 3.57,
        sparkline: [],
        quoteAsOfMs: tue1630Est,
        lastTradeAtMs: tue1630Est - 1_000,
      });
      const postCloseRes = await routeApp.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=SPY&interval=day&bounds=regular',
      });
      expect(postCloseRes.statusCode).toBe(200);
      const postCloseBars = (
        postCloseRes.json() as { charts: { SPY: { bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }> } } }
      ).charts.SPY.bars;
      expect(postCloseBars).toHaveLength(2);
      expect(postCloseBars[1]).toEqual({
        timeSec: tueDailySec,
        open: 591.2,
        high: 595.2,
        low: 589.5,
        close: 594.9,
        volume: 4_400_000,
      });

      // 7. Pre-market (08:45 EST): NEVER fabricates today's daily candle before 09:30 ET RTH open
      chartEpoch += 1;
      chartCandlesCache.clear();
      clockNowMs = tue0845Est;
      const preMktRes = await routeApp.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=SPY&interval=day&bounds=regular',
      });
      expect(preMktRes.statusCode).toBe(200);
      const preMktBars = (
        preMktRes.json() as { charts: { SPY: { bars: Array<{ timeSec: number }> } } }
      ).charts.SPY.bars;
      expect(preMktBars).toHaveLength(1);
      expect(preMktBars[0]?.timeSec).toBe(monDailySec);

      // 8. Logout/re-auth epoch isolation: a pending pre-logout 5m fetch rejecting with AuthRequiredError
      // MUST NOT be inherited by a post-reauth request on the bumped chartCacheEpoch
      chartEpoch += 1;
      chartCandlesCache.clear();
      clockNowMs = tue1348Est;
      const startedPromise = new Promise<void>((res) => {
        markPending5mStarted = res;
      });
      const gate = {
        resolve: () => undefined,
        reject: (_err: Error) => undefined,
        started: startedPromise,
      };
      pending5mDeferred = gate;
      const session1Req = routeApp.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=AAPL&interval=day&bounds=regular',
      });
      await gate.started;
      // Simulate logout + re-auth: bump chartCacheEpoch and clear top-level caches
      chartEpoch += 1;
      chartCandlesCache.clear();
      chartCandlesInFlight.clear();
      const session2Res = await routeApp.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=AAPL&interval=day&bounds=regular',
      });
      // Reject Session 1's stale pre-logout 5m fetch with AuthRequiredError
      gate.reject(new AuthRequiredError('session 1 revoked'));
      const session1Res = await session1Req;
      expect(session2Res.statusCode).toBe(200);
      const aaplBars = (
        session2Res.json() as { charts: { AAPL: { bars: Array<{ timeSec: number }> } } }
      ).charts.AAPL.bars;
      expect(aaplBars).toHaveLength(2);
      expect(aaplBars[1]?.timeSec).toBe(tueDailySec);
      expect(session1Res.statusCode).toBe(502);
    } finally {
      await routeApp.close();
    }
  });

  it('isTodayRthEntryFresh keeps settled post-close RTH bars fresh all evening and weekly merge never overwrites fresher upstream close after RTH', async () => {
    const rthCloseMs = Date.parse('2026-12-22T16:00:00-05:00');
    const settledAtMs = rthCloseMs + 30_000;

    // During RTH: respects rthTtlMs
    expect(isTodayRthEntryFresh(rthCloseMs - 20_000, true, rthCloseMs - 5_000, rthCloseMs, 30_000)).toBe(true);
    expect(isTodayRthEntryFresh(rthCloseMs - 45_000, true, rthCloseMs - 5_000, rthCloseMs, 30_000)).toBe(false);

    // After settlement: pre-settlement fetch is stale; post-settlement fetch stays fresh even 4 hours later!
    expect(isTodayRthEntryFresh(rthCloseMs + 5_000, true, rthCloseMs + 60_000, rthCloseMs, 30_000)).toBe(false);
    expect(isTodayRthEntryFresh(settledAtMs, true, settledAtMs + 4 * 3_600_000, rthCloseMs, 30_000)).toBe(true);

    // Empty (!hasBar) still expires after 10s
    expect(isTodayRthEntryFresh(settledAtMs, false, settledAtMs + 9_000, rthCloseMs, 30_000)).toBe(true);
    expect(isTodayRthEntryFresh(settledAtMs, false, settledAtMs + 11_000, rthCloseMs, 30_000)).toBe(false);

    // Verify post-close weekly merge does NOT overwrite fresher upstream close when todayAsOfMs < series.asOfMs - 15_000,
    // AND /api/v1/charts/candles returns transportReady: false when !pgReady && transportState !== 'READY'.
    const routeApp = Fastify({ logger: false });
    const tue1700Est = Date.parse('2026-12-22T17:00:00-05:00');
    const tue0930Sec = Math.floor(Date.parse('2026-12-22T09:30:00-05:00') / 1000);
    const monWeekSec = Math.floor(Date.parse('2026-12-21T00:00:00Z') / 1000);
    let transportState: 'READY' | 'CONNECTING' = 'READY';
    const chartCandlesCache = new Map<
      string,
      { data: { symbol: string; interval: '5minute' | 'week'; bounds: 'regular'; bars: Array<{ timeSec: number; open: number; high: number; low: number; close: number; volume: number }>; asOfMs: number }; fetchedAtMs: number }
    >();
    // Pre-seed warm 5m bar fetched at 16:05 EST (older than weekly series.asOfMs at 17:00 EST by >15s)
    const fetched5mAt = Date.parse('2026-12-22T16:05:00-05:00');
    chartCandlesCache.set('SPY:5minute:regular', {
      fetchedAtMs: fetched5mAt,
      data: {
        symbol: 'SPY',
        interval: '5minute',
        bounds: 'regular',
        asOfMs: fetched5mAt,
        bars: [{ timeSec: tue0930Sec, open: 590, high: 595, low: 589, close: 592.1, volume: 1_000_000 }],
      },
    });
    const fakeMcp = {
      getTransportState: () => transportState,
      isKnownIndexSymbol: () => false,
      getEquityHistoricals: async () =>
        new Map([
          [
            'SPY',
            {
              symbol: 'SPY',
              interval: 'week' as const,
              bounds: 'regular' as const,
              asOfMs: tue1700Est,
              bars: [{ timeSec: monWeekSec, open: 588, high: 594, low: 587, close: 593.75, volume: 2_000_000 }],
            },
          ],
        ]),
    };
    registerMarketDataRoutes(routeApp, {
      mcpClient: fakeMcp as never,
      clock: { now: () => tue1700Est },
      isSimServer: false,
      ignoreMarketClosed: false,
      validSymbolRe: /^[A-Z0-9.\-^]{1,12}$/,
      safeOptionIdRe: /^[a-zA-Z0-9_-]{4,128}$/,
      l2BookTtlMs: 3_000,
      optionCandlesTtlMs: 10_000,
      maxConcurrentQuoteWarms: 8,
      chartCandlesCache: chartCandlesCache as never,
      chartCandlesInFlight: new Map(),
      underlyingQuotesCache: new Map(),
      underlyingQuoteAsOfCache: new Map(),
      equityQuoteCache: new Map(),
      priceBookCache: new Map(),
      priceBookInFlight: new Map(),
      optionCandlesCache: new Map(),
      optionCandlesInFlight: new Map(),
      quoteCache: new Map(),
      instrumentCache: new Map(),
      quoteWarmInFlight: new Map(),
      getSelectedChainSymbol: () => 'SPY',
      getSelectedStrikeRadius: () => 12,
      getChartCacheEpoch: () => 1,
      getEnrichmentEpoch: () => 1,
      getAuthSessionEpoch: () => 1,
      getIsClosing: () => false,
      getFocusedOptionId: () => null,
      setFocusedOptionId: () => undefined,
      getFocusedOptionIds: () => [],
      setFocusedOptionIds: () => undefined,
      getOptionPositions: () => [],
      setOptionPositions: () => undefined,
      getActiveChain: () => null,
      setActiveChain: () => undefined,
      loadChain: async () => null,
      setChartCandlesCacheEntry: (k, d, ts) => chartCandlesCache.set(k, { data: d as never, fetchedAtMs: ts }),
      setPriceBookCacheEntry: () => undefined,
      setOptionCandlesCacheEntry: () => undefined,
      upsertQuoteRaceSafe: (q) => q,
      mergeQuotesIntoOptionPositions: (p) => p,
      broadcastSnapshot: () => undefined,
      broadcastQuoteDelta: () => undefined,
      sendDomainError: (reply, err) =>
        reply.code(500).send({ error: err instanceof Error ? err.message : String(err) }),
    });

    try {
      const wkRes = await routeApp.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=SPY&interval=week&bounds=regular',
      });
      expect(wkRes.statusCode).toBe(200);
      const wkJson = wkRes.json() as {
        transportReady?: boolean;
        charts: { SPY: { bars: Array<{ high: number; close: number }> } };
      };
      expect(wkJson.transportReady).toBeUndefined();
      // High widened from 594 -> 595, but fresher upstream close (593.75) was NOT overwritten by older 5m close (592.1)!
      expect(wkJson.charts.SPY.bars[0]?.high).toBe(595);
      expect(wkJson.charts.SPY.bars[0]?.close).toBe(593.75);

      // Cold boot !READY without PG returns transportReady: false
      chartCandlesCache.clear();
      transportState = 'CONNECTING';
      const unreadyRes = await routeApp.inject({
        method: 'GET',
        url: '/api/v1/charts/candles?symbols=QQQ&interval=5minute&bounds=regular',
      });
      expect(unreadyRes.statusCode).toBe(200);
      const unreadyJson = ChartsCandlesResponseSchema.parse(unreadyRes.json());
      expect(unreadyJson.transportReady).toBe(false);
      expect(unreadyJson.charts).toEqual({});
    } finally {
      await routeApp.close();
    }
  });

  it('POST /api/v1/chain/select returns 503 TRANSPORT_NOT_READY (recording target symbol/radius) when !READY, and startup hydrates selectedChainSymbol from ui_preferences', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'brh-chain-boot-'));
    const dbPath1 = join(dir, 'cockpit-pref.db');
    const dbPath2 = join(dir, 'cockpit-503.db');
    const nowMs = Date.now();
    const mcp = new FakeRobinhoodMcpServer({ port: 0, nowMs, devBypassToken: 'boot-tok' });
    const mcpInfo = await mcp.start();
    try {
      const makeTokenStore = () =>
        new InMemoryTokenStore({
          accessToken: 'boot-tok',
          refreshToken: null,
          expiresAtMs: nowMs + 86_400_000,
          clientId: 'sim-client',
          redirectUri: 'http://127.0.0.1:41973/oauth/callback',
          issuer: mcpInfo.baseUrl,
        });

      // 1. Pre-seed SQLite ui_preferences with activeSymbol=QQQ -> initializeConnection() loads QQQ, NOT hardcoded SPY!
      const seedLedger = new SqliteLedger(dbPath1);
      seedLedger.mergeUiPreferences({ activeSymbol: 'QQQ', strikeRadius: 6 }, nowMs);
      seedLedger.close();

      const clock1 = new FakeClock(nowMs);
      const ctx1 = createApp({
        port: 0,
        mcpUrl: mcpInfo.mcpUrl,
        dbPath: dbPath1,
        isSimServer: true,
        disablePg: true,
        disableBackgroundPolling: true,
        clock: clock1,
        tokenStore: makeTokenStore(),
      });
      try {
        await settleWithFakeClock(clock1, ctx1.initializeConnection());
        expect(ctx1.buildSnapshot().activeChain?.symbol).toBe('QQQ');
        expect(ctx1.buildSnapshot().activeChain?.strikeRadius).toBe(6);
      } finally {
        await ctx1.close();
      }

      // 2. While MCP transport is NOT READY, POST /api/v1/chain/select returns 503 TRANSPORT_NOT_READY
      //    AND records target symbol/radius so once transport connects, initial refresh loads NVDA!
      const clock2 = new FakeClock(nowMs);
      const ctx2 = createApp({
        port: 0,
        mcpUrl: mcpInfo.mcpUrl,
        dbPath: dbPath2,
        isSimServer: true,
        disablePg: true,
        disableBackgroundPolling: true,
        clock: clock2,
        tokenStore: makeTokenStore(),
      });
      try {
        const bootCode = ctx2.getInitialBootCode();
        const bootRes = await ctx2.app.inject({
          method: 'POST',
          url: '/api/v1/bootstrap',
          headers: { host: '127.0.0.1:41973' },
          payload: { code: bootCode },
        });
        expect(bootRes.statusCode).toBe(200);
        const cookie = String(bootRes.headers['set-cookie'] ?? '').split(';')[0] ?? '';
        const csrfToken = (bootRes.json() as { csrfToken: string }).csrfToken;

        expect(ctx2.mcpClient.getTransportState()).not.toBe('READY');
        const selectRes = await ctx2.app.inject({
          method: 'POST',
          url: '/api/v1/chain/select',
          headers: {
            host: '127.0.0.1:41973',
            origin: 'http://127.0.0.1:41973',
            cookie,
            'x-csrf-token': csrfToken,
          },
          payload: { symbol: 'NVDA', strikeRadius: 6 },
        });
        expect(selectRes.statusCode).toBe(503);
        expect((selectRes.json() as { code: string }).code).toBe('TRANSPORT_NOT_READY');

        // previewOnly while !READY returns 404 without overwriting recorded NVDA target
        const previewRes = await ctx2.app.inject({
          method: 'POST',
          url: '/api/v1/chain/select',
          headers: {
            host: '127.0.0.1:41973',
            origin: 'http://127.0.0.1:41973',
            cookie,
            'x-csrf-token': csrfToken,
          },
          payload: { symbol: 'AAPL', previewOnly: true },
        });
        expect(previewRes.statusCode).toBe(404);

        // Once transport connects, initial refreshAll loads the recorded NVDA target (not SPY)!
        await settleWithFakeClock(clock2, ctx2.initializeConnection());
        expect(ctx2.buildSnapshot().activeChain?.symbol).toBe('NVDA');
      } finally {
        await ctx2.close();
      }
    } finally {
      await mcp.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Round-2 P1: POST /api/v1/orders/unlock delegates eq:<SYMBOL> to equityExecutionEngine.unlockSymbol and rejects invalid optionIds', async () => {
    const nowMs = Date.now();
    const mcp = new FakeRobinhoodMcpServer({ port: 0, nowMs, devBypassToken: 'tok-unlock-r2' });
    const addr = await mcp.start();
    const clock = new FakeClock(nowMs);
    const ctx = createApp({
      mcpUrl: addr.mcpUrl,
      dbPath: ':memory:',
      clock,
      tokenStore: new InMemoryTokenStore({
        accessToken: 'tok-unlock-r2',
        refreshToken: null,
        expiresAtMs: nowMs + 3_600_000,
        clientId: 'test-client',
        redirectUri: 'http://127.0.0.1:41973/oauth/callback',
        issuer: addr.baseUrl,
        scope: 'trading',
        tokenType: 'Bearer',
      }),
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
    });
    try {
      await settleWithFakeClock(clock, ctx.initializeConnection());
      const bootRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/bootstrap',
        headers: { host: '127.0.0.1:41973' },
        payload: { code: ctx.getInitialBootCode() },
      });
      expect(bootRes.statusCode).toBe(200);
      const cookie = String(bootRes.headers['set-cookie'] ?? '').split(';')[0] ?? '';
      const csrfToken = (bootRes.json() as { csrfToken: string }).csrfToken;
      const acct = ctx.buildSnapshot().activeAccountNumber!;
      const now = Date.now();
      ctx.ledger.insertOrder({
        id: 'eq-stuck-unlock-1',
        refId: '33333333-3333-4333-8333-333333333333',
        payloadHash: 'hash-eq-stuck-1',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: acct,
        assetClass: 'equity',
        symbol: 'AAPL',
        optionId: 'eq:AAPL',
        contractLabel: 'AAPL 5sh',
        action: 'BTO',
        orderType: 'limit',
        side: 'buy',
        positionEffect: 'open',
        quantity: 5,
        filledQuantity: 0,
        limitPriceSubCents: 2_000_000,
        multiplier: 1,
        state: 'RECONCILING',
        rejectReason: 'Timeout awaiting broker ack',
        createdAtMs: now,
        updatedAtMs: now,
      });

      // Defense-in-depth: POST /api/v1/orders/unlock with eq:AAPL unlocks the stuck equity order!
      const okRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/unlock',
        headers: {
          host: '127.0.0.1:41973',
          origin: 'http://127.0.0.1:41973',
          cookie,
          'x-csrf-token': csrfToken,
        },
        payload: { optionId: 'eq:aapl', orderId: 'eq-stuck-unlock-1', reason: 'Verified in RH' },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toMatchObject({ ok: true, unlockedCount: 1 });
      expect(ctx.ledger.findOrderById('eq-stuck-unlock-1')?.state).toBe('NOT_FOUND_EXPIRED');

      // Malformed eq: prefix still rejected with 400
      const badRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/unlock',
        headers: {
          host: '127.0.0.1:41973',
          origin: 'http://127.0.0.1:41973',
          cookie,
          'x-csrf-token': csrfToken,
        },
        payload: { optionId: 'eq:../bad' },
      });
      expect(badRes.statusCode).toBe(400);

      // POST /api/v1/equity-orders/unlock forwards orderId + reason without unlocking sibling locking orders
      ctx.ledger.insertOrder({
        id: 'eq-stuck-unlock-2a',
        refId: '44444444-4444-4444-8444-444444444444',
        payloadHash: 'hash-eq-stuck-2a',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: acct,
        assetClass: 'equity',
        symbol: 'NVDA',
        optionId: 'eq:NVDA',
        contractLabel: 'NVDA 5sh',
        action: 'BTO',
        orderType: 'limit',
        side: 'buy',
        positionEffect: 'open',
        quantity: 5,
        filledQuantity: 0,
        limitPriceSubCents: 1_200_000,
        multiplier: 1,
        state: 'RECONCILING',
        rejectReason: 'Timeout A',
        createdAtMs: now,
        updatedAtMs: now,
      });
      ctx.ledger.insertOrder({
        id: 'eq-stuck-unlock-2b',
        refId: '55555555-5555-4555-8555-555555555555',
        payloadHash: 'hash-eq-stuck-2b',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: acct,
        assetClass: 'equity',
        symbol: 'NVDA',
        optionId: 'eq:NVDA',
        contractLabel: 'NVDA 5sh',
        action: 'BTO',
        orderType: 'limit',
        side: 'buy',
        positionEffect: 'open',
        quantity: 5,
        filledQuantity: 0,
        limitPriceSubCents: 1_200_000,
        multiplier: 1,
        state: 'RECONCILING',
        rejectReason: 'Timeout B',
        createdAtMs: now,
        updatedAtMs: now,
      });
      const eqUnlockRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/equity-orders/unlock',
        headers: {
          host: '127.0.0.1:41973',
          origin: 'http://127.0.0.1:41973',
          cookie,
          'x-csrf-token': csrfToken,
        },
        payload: { symbol: 'NVDA', orderId: 'eq-stuck-unlock-2a', reason: 'Verified A in RH' },
      });
      expect(eqUnlockRes.statusCode).toBe(200);
      expect(eqUnlockRes.json()).toMatchObject({ ok: true, unlockedCount: 1 });
      expect(ctx.ledger.findOrderById('eq-stuck-unlock-2a')?.state).toBe('NOT_FOUND_EXPIRED');
      expect(ctx.ledger.findOrderById('eq-stuck-unlock-2a')?.rejectReason).toBe('Verified A in RH');
      expect(ctx.ledger.findOrderById('eq-stuck-unlock-2b')?.state).toBe('RECONCILING');
    } finally {
      await ctx.close();
      await mcp.stop();
    }
  });

  it('Round-2 P1: BFF listens and serves /healthz while MCP initializeConnection is hung, gates both option and equity orders with 503 STARTUP_RECONCILING, clears connectInFlight on disconnect, and awaits reconnectInFlight before closing SQLite', async () => {
    const hungFetch = vi.fn(
      (_input: unknown, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );

    const ctx = createApp({
      mcpUrl: 'https://127.0.0.1:1/mcp/trading',
      dbPath: ':memory:',
      fetchFn: hungFetch as unknown as typeof fetch,
      tokenStore: new InMemoryTokenStore({
        accessToken: 'tok-cold-start',
        refreshToken: null,
        expiresAtMs: Date.now() + 3_600_000,
        clientId: 'test-client',
        redirectUri: 'http://127.0.0.1:41973/oauth/callback',
        issuer: 'https://127.0.0.1:1',
        scope: 'trading',
        tokenType: 'Bearer',
      }),
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
      isDesktopApp: true,
    });

    try {
      await ctx.initPersistence();
      const bound = await ctx.listen(0);
      // Kick off initializeConnection in background (mirrors index.ts)
      const bgInit = ctx.initializeConnection();
      await Promise.resolve();

      // HTTP /healthz responds immediately even though MCP connect is hung!
      const healthRes = await fetch(`${bound.url}/healthz`);
      expect(healthRes.status).toBe(200);
      expect(ctx.buildSnapshot().transportState).toBe('CONNECTING');

      // BOTH option and equity order engines are locked with 503 STARTUP_RECONCILING while initializeConnection is active
      await expect(
        ctx.executionEngine.submitOrder({
          refId: '66666666-6666-4666-8666-666666666666',
          intent: {
            accountNumber: 'ACCT-1',
            optionId: 'opt-spy-1',
            symbol: 'SPY',
            strikeSubCents: 6_000_000,
            expirationDate: '2026-12-18',
            optionType: 'call',
            action: 'BTO',
            orderType: 'limit',
            quantity: 1,
            limitPriceSubCents: 10_000,
            timeInForce: 'gfd',
            marketHours: 'regular_hours',
            skipBrokerReview: true,
            ack0dte: true,
            ackWideSpread: true,
            ackCollarOverride: true,
          },
        }),
      ).rejects.toMatchObject({ code: 'STARTUP_RECONCILING', statusCode: 503 });

      await expect(
        ctx.equityExecutionEngine.submitEquityOrder({
          refId: '77777777-7777-4777-8777-777777777777',
          intent: {
            accountNumber: 'ACCT-1',
            symbol: 'AAPL',
            side: 'buy',
            orderType: 'limit',
            quantity: 1,
            limitPriceSubCents: 2_000_000,
            timeInForce: 'gfd',
            marketHours: 'regular_hours',
            skipBrokerReview: true,
            ackWideSpread: true,
            ackCollarOverride: true,
          },
        }),
      ).rejects.toMatchObject({ code: 'STARTUP_RECONCILING', statusCode: 503 });

      // Closing while background initializeConnection is still pending aborts connect, awaits reconnectInFlight,
      // and shuts down cleanly without touching a closed SQLite ledger.
      await ctx.close();
      await bgInit;
    } finally {
      // already closed above
    }

    // Verify disconnect() clears connectInFlight so a new connect() right after disconnect starts a fresh attempt
    const mcp = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'tok-relogin-r2' });
    const addr = await mcp.start();
    let allowRealFetch = false;
    const switchFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!allowRealFetch) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted-before-relogin')));
        });
      }
      return fetch(input, init);
    });
    const ctxRelogin = createApp({
      mcpUrl: addr.mcpUrl,
      dbPath: ':memory:',
      fetchFn: switchFetch as unknown as typeof fetch,
      tokenStore: new InMemoryTokenStore({
        accessToken: 'tok-relogin-r2',
        refreshToken: null,
        expiresAtMs: Date.now() + 3_600_000,
        clientId: 'test-client',
        redirectUri: 'http://127.0.0.1:41973/oauth/callback',
        issuer: addr.baseUrl,
        scope: 'trading',
        tokenType: 'Bearer',
      }),
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
    });
    try {
      const firstConnect = ctxRelogin.mcpClient.connect().catch(() => null);
      await Promise.resolve();
      await ctxRelogin.mcpClient.disconnect();
      allowRealFetch = true;
      const secondConnect = await ctxRelogin.mcpClient.connect();
      expect(secondConnect.valid).toBe(true);
      expect(ctxRelogin.mcpClient.getTransportState()).toBe('READY');
      await firstConnect;
    } finally {
      await ctxRelogin.close();
      await mcp.stop();
    }

    // Verify index.ts emits BETTER_ROBINHOOD_READY before calling initializeConnection (no await before READY)
    const indexSrc = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    const readyIdx = indexSrc.indexOf("type: 'BETTER_ROBINHOOD_READY'");
    const initConnIdx = indexSrc.indexOf('ctx.initializeConnection()');
    const initPersistIdx = indexSrc.indexOf('await ctx.initPersistence()');
    expect(initPersistIdx).toBeGreaterThan(-1);
    expect(readyIdx).toBeGreaterThan(initPersistIdx);
    expect(initConnIdx).toBeGreaterThan(readyIdx);
    expect(indexSrc).not.toContain('await ctx.initializeConnection()');
  });

  it('Round-3 P1 #2 & #3 end-to-end in createApp: reconciles polled stale availableQty and executes non-active equity triggers without clobbering active account UI', async () => {
    const mcp = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'tok-r3-e2e' });
    const addr = await mcp.start();
    const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0));
    const ctx = createApp({
      mcpUrl: addr.mcpUrl,
      dbPath: ':memory:',
      clock,
      tokenStore: new InMemoryTokenStore({
        accessToken: 'tok-r3-e2e',
        refreshToken: null,
        expiresAtMs: clock.now() + 3_600_000,
        clientId: 'test-client',
        redirectUri: 'http://127.0.0.1:41973/oauth/callback',
        issuer: addr.baseUrl,
        scope: 'trading',
        tokenType: 'Bearer',
      }),
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
    });

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    try {
      await settleClock(ctx.initializeConnection());
      const bootRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/bootstrap',
        headers: { host: '127.0.0.1:41973' },
        payload: { code: ctx.getInitialBootCode() },
      });
      const bootJson = bootRes.json() as { csrfToken: string };
      const setCookie = bootRes.headers['set-cookie'];
      const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
      const authHeaders = {
        host: '127.0.0.1:41973',
        cookie: sessionCookie,
        'x-csrf-token': bootJson.csrfToken,
      };
      const liveRes = await settleClock(
        ctx.app.inject({
          method: 'POST',
          url: '/api/v1/policy',
          headers: authHeaders,
          payload: { mode: 'LIVE' },
        }),
      );
      expect(liveRes.statusCode).toBe(200);

      const initialSnap = ctx.buildSnapshot();
      const acctA = initialSnap.accounts.find((a) => a.agenticAllowed)!.accountNumber;
      const acctB = initialSnap.accounts.find((a) => a.accountNumber !== acctA)!.accountNumber;

      // Stub mcpClient.getEquityPositions and getEquityOrders to simulate Robinhood omitting shares_held_for_sells
      // while an open working sell order of 10 shares exists on acctA!
      const rawStaleEqPos = {
        accountNumber: acctA,
        symbol: 'AAPL',
        quantity: 10,
        availableQty: 10,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingOptionsEventsQty: 0,
        averageCostSubCents: 2_000_000,
        lastPriceSubCents: 2_100_000,
        bidSubCents: 2_099_500,
        askSubCents: 2_100_500,
        dayPnlCents: 0,
        totalPnlCents: 100_000,
        totalPnlPct: 5,
        marketValueCents: 210_000,
        tradable: true,
      };
      const openSellOrder = {
        brokerOrderId: 'eq-stale-open-sell-1',
        refId: '55555555-5555-4555-8555-555555555551',
        accountNumber: acctA,
        symbol: 'AAPL',
        side: 'sell' as const,
        orderType: 'limit' as const,
        quantity: 10,
        processedQuantity: 0,
        remainingQuantity: 10,
        limitPriceSubCents: 2_250_000,
        timeInForce: 'gfd' as const,
        marketHours: 'regular_hours' as const,
        state: 'confirmed',
        isReplaceable: true,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      };

      const origGetEqPos = ctx.mcpClient.getEquityPositions.bind(ctx.mcpClient);
      const origGetEqOrders = ctx.mcpClient.getEquityOrders.bind(ctx.mcpClient);
      const origGetEqQuotes = ctx.mcpClient.getEquityQuotes.bind(ctx.mcpClient);
      let openSellCancelled = false;
      let positionSold = false;
      vi.spyOn(ctx.mcpClient, 'getEquityPositions').mockImplementation(async (acct, lane, signal) => {
        if (acct === acctA) {
          return positionSold ? [] : [{ ...rawStaleEqPos }];
        }
        return origGetEqPos(acct, lane, signal);
      });
      vi.spyOn(ctx.mcpClient, 'getEquityOrders').mockImplementation(async (acct, lane, opts) => {
        if (acct === acctA) {
          return [
            openSellCancelled
              ? { ...openSellOrder, state: 'cancelled', remainingQuantity: 0 }
              : { ...openSellOrder },
          ];
        }
        return origGetEqOrders(acct, lane, opts);
      });
      vi.spyOn(ctx.mcpClient, 'getEquityQuotes').mockImplementation(async (syms, lane, signal) => {
        const res = await origGetEqQuotes(syms, lane, signal);
        res.set('AAPL', {
          symbol: 'AAPL',
          lastPriceSubCents: 1_950_000,
          bidSubCents: 1_949_500,
          askSubCents: 1_950_500,
          priorCloseSubCents: 2_000_000,
          quoteAsOfMs: clock.now(),
        });
        return res;
      });
      const cancelEqSpy = vi.spyOn(ctx.mcpClient, 'cancelEquityOrder').mockImplementation(async () => {
        openSellCancelled = true;
        return { ...openSellOrder, state: 'cancelled', remainingQuantity: 0 };
      });
      const placeEqSpy = vi
        .spyOn(ctx.mcpClient, 'placeEquityOrder')
        .mockImplementation(async (req) => {
          positionSold = true;
          return {
            ...openSellOrder,
            brokerOrderId: 'eq-r3-flat-executed-1',
            refId: req.refId,
            accountNumber: req.accountNumber,
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity ?? 10,
            processedQuantity: req.quantity ?? 10,
            remainingQuantity: 0,
            state: 'filled',
          };
        });

      // 1. Poll acctA: reconcileEquityPositionsWorkingClose MUST deduct the open 10sh working sell!
      await settleClock(ctx.refreshAll(RequestLane.INTERACTIVE));
      const polledSnapA = ctx.buildSnapshot();
      const reconciledAapl = polledSnapA.equityPositions.find((p) => p.symbol === 'AAPL');
      expect(reconciledAapl?.workingCloseQty).toBe(10);
      expect(reconciledAapl?.availableQty).toBe(0);

      // 2. Arm an equity stop-loss trigger on acctA, then switch the active UI to acctB!
      const [slTrigger] = ctx.triggerEngine.createTriggers(
        {
          accountNumber: acctA,
          assetClass: 'equity',
          symbol: 'AAPL',
          exitStyle: 'SMART',
          quantity: 10,
          exitPercent: 100,
          confirmTicks: 1,
          stopLossUnderlyingSubCents: 2_000_000,
        },
        [],
        2_100_000,
      );
      expect(slTrigger?.status).toBe('ARMED');

      const switchRes = await settleClock(
        ctx.app.inject({
          method: 'POST',
          url: '/api/v1/account/select',
          headers: authHeaders,
          payload: { accountNumber: acctB },
        }),
      );
      expect(switchRes.statusCode).toBe(200);
      const snapB = ctx.buildSnapshot();
      expect(snapB.activeAccountNumber).toBe(acctB);
      const acctBPortfolioBefore = snapB.portfolio?.accountNumber;

      // 3. Evaluate tick targeting non-active acctA while user is viewing acctB:
      //    Must use acctA's cached position/orders/portfolio, route to flatten (cancelling open sell),
      //    execute cleanly, and NOT clobber active acctB UI snapshot!
      await settleClock(
        ctx.triggerEngine.evaluateTick(
          new Map([['AAPL', 1_950_000]]),
          null,
          ctx.ledger.getRiskPolicy(),
          acctA,
          'tick-r3-multi-acct-e2e',
        ),
      );

      expect(cancelEqSpy).toHaveBeenCalledTimes(1);
      expect(placeEqSpy).toHaveBeenCalledTimes(1);
      expect(placeEqSpy.mock.calls[0]?.[0]?.accountNumber).toBe(acctA);
      expect(ctx.ledger.findPriceTriggerById(slTrigger!.id)?.status).toBe('EXECUTED');

      // 4. Also fire a non-active equity ENTRY_BUY trigger on acctA while still viewing acctB:
      //    Must resolve acctA's portfolio buyingPower from accountDataCache without clobbering acctB!
      const [entryTrigger] = ctx.triggerEngine.createTriggers(
        {
          accountNumber: acctA,
          assetClass: 'equity',
          symbol: 'AAPL',
          triggerRole: 'ENTRY_BUY',
          condition: 'GTE',
          targetUnderlyingSubCents: 1_940_000,
          exitStyle: 'SMART',
          quantity: 1,
          exitPercent: 100,
          confirmTicks: 1,
          allowImmediateTrigger: true,
        },
        [],
        1_930_000,
      );
      await settleClock(
        ctx.triggerEngine.evaluateTick(
          new Map([['AAPL', 1_950_000]]),
          null,
          ctx.ledger.getRiskPolicy(),
          acctA,
          'tick-r3-multi-acct-entry-e2e',
        ),
      );
      expect(placeEqSpy).toHaveBeenCalledTimes(2);
      expect(placeEqSpy.mock.calls[1]?.[0]?.accountNumber).toBe(acctA);
      expect(placeEqSpy.mock.calls[1]?.[0]?.side).toBe('buy');
      expect(ctx.ledger.findPriceTriggerById(entryTrigger!.id)?.status).toBe('EXECUTED');

      const snapBAfter = ctx.buildSnapshot();
      expect(snapBAfter.activeAccountNumber).toBe(acctB);
      expect(snapBAfter.portfolio?.accountNumber).toBe(acctBPortfolioBefore);
      expect(snapBAfter.equityPositions.every((p) => p.accountNumber === acctB)).toBe(true);
    } finally {
      await ctx.close();
      await mcp.stop();
    }
  });

  it('Round-3 review P1 regression: Path-B walkOrder after sibling STC fill refreshes reconciled optionPositions before replacement submit (zero EXCEEDS_AVAILABLE_LONG_QTY)', async () => {
    const mcp = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'tok-r3-sibling-walk' });
    const addr = await mcp.start();
    const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0));
    const ctx = createApp({
      mcpUrl: addr.mcpUrl,
      dbPath: ':memory:',
      clock,
      tokenStore: new InMemoryTokenStore({
        accessToken: 'tok-r3-sibling-walk',
        refreshToken: null,
        expiresAtMs: clock.now() + 3_600_000,
        clientId: 'test-client',
        redirectUri: 'http://127.0.0.1:41973/oauth/callback',
        issuer: addr.baseUrl,
        scope: 'trading',
        tokenType: 'Bearer',
      }),
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
    });

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    try {
      await settleClock(ctx.initializeConnection());
      const bootRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/bootstrap',
        headers: { host: '127.0.0.1:41973' },
        payload: { code: ctx.getInitialBootCode() },
      });
      const bootJson = bootRes.json() as { csrfToken: string };
      const setCookie = bootRes.headers['set-cookie'];
      const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
      const authHeaders = {
        host: '127.0.0.1:41973',
        cookie: sessionCookie,
        'x-csrf-token': bootJson.csrfToken,
      };
      const liveRes = await settleClock(
        ctx.app.inject({
          method: 'POST',
          url: '/api/v1/policy',
          headers: authHeaders,
          payload: { mode: 'LIVE' },
        }),
      );
      expect(liveRes.statusCode).toBe(200);

      const snap = ctx.buildSnapshot();
      const acct = snap.activeAccountNumber!;
      const basePos = snap.optionPositions.find((p) => p.positionType === 'long')!;
      expect(basePos).toBeDefined();

      const targetPos = {
        ...basePos,
        accountNumber: acct,
        quantity: 2,
        availableQty: 0,
        workingCloseQty: 2,
      };
      const orderA = {
        brokerOrderId: 'brk-r3-sib-a',
        refId: '88888888-8888-4888-8888-888888888881',
        accountNumber: acct,
        chainSymbol: targetPos.symbol,
        legs: [{ optionId: targetPos.optionId, side: 'sell' as const, positionEffect: 'close' as const, ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 1,
        processedQuantity: 0,
        remainingQuantity: 1,
        limitPriceSubCents: targetPos.askSubCents > 0 ? targetPos.askSubCents : 20_000,
        orderType: 'limit' as const,
        timeInForce: 'gfd' as const,
        state: 'confirmed',
        isReplaceable: false,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      };
      const orderB = {
        ...orderA,
        brokerOrderId: 'brk-r3-sib-b',
        refId: '88888888-8888-4888-8888-888888888882',
        isReplaceable: false,
      };

      // Seed active cache with 2x long and BOTH 1x STC orders (A & B) working
      let siblingAFilledAtBroker = false;
      let orderBCancelledAtBroker = false;
      vi.spyOn(ctx.mcpClient, 'getOptionPositions').mockImplementation(async () => [
        siblingAFilledAtBroker
          ? {
              ...targetPos,
              quantity: 1,
              availableQty: orderBCancelledAtBroker ? 1 : 0,
              workingCloseQty: orderBCancelledAtBroker ? 0 : 1,
            }
          : { ...targetPos },
      ]);
      vi.spyOn(ctx.mcpClient, 'getOptionOrders').mockImplementation(async () => [
        siblingAFilledAtBroker
          ? { ...orderA, state: 'filled', processedQuantity: 1, remainingQuantity: 0 }
          : { ...orderA },
        orderBCancelledAtBroker
          ? { ...orderB, state: 'cancelled', remainingQuantity: 0 }
          : { ...orderB },
      ]);

      await settleClock(ctx.refreshAll(RequestLane.INTERACTIVE));
      const seededPos = ctx
        .buildSnapshot()
        .optionPositions.find((p) => p.optionId === targetPos.optionId)!;
      expect(seededPos.quantity).toBe(2);
      expect(seededPos.workingCloseQty).toBe(2);
      expect(seededPos.availableQty).toBe(0);

      // Now Order A fills at broker, while local brokerOrders cache STILL lists Order A as confirmed!
      siblingAFilledAtBroker = true;
      vi.spyOn(ctx.mcpClient, 'cancelOptionOrder').mockImplementation(async (brokerOrderId) => {
        if (brokerOrderId === orderB.brokerOrderId) {
          orderBCancelledAtBroker = true;
          return { ...orderB, state: 'cancelled', remainingQuantity: 0 };
        }
        return { cancelled: true as const, brokerOrderId };
      });
      const walkPriceSubCents =
        targetPos.bidSubCents > 0
          ? targetPos.bidSubCents
          : stepPriceByTicks(orderB.limitPriceSubCents, -1, targetPos.minTicks);
      const placeOptSpy = vi
        .spyOn(ctx.mcpClient, 'placeOptionOrder')
        .mockImplementation(async (req) => ({
          ...orderB,
          brokerOrderId: 'brk-r3-sib-b-replaced',
          refId: req.refId,
          limitPriceSubCents: walkPriceSubCents,
          state: 'confirmed',
        }));

      // Path-B walkOrder cancels Order B, calls refreshPositionsAfterCancel, reconciles Order A's fill,
      // re-reconciles cached optionPositions so availableQty=1 (NOT poisoned 0!), and submits replacement 1x STC!
      const walkRes = await settleClock(
        ctx.executionEngine.walkOrder({
          brokerOrderId: orderB.brokerOrderId,
          newLimitPriceSubCents: walkPriceSubCents,
          ackCollarOverride: true,
        }),
      );

      expect(walkRes.aborted).toBe(false);
      expect(walkRes.order?.brokerOrderId).toBe('brk-r3-sib-b-replaced');
      expect(placeOptSpy).toHaveBeenCalledTimes(1);
      expect(placeOptSpy.mock.calls[0]?.[0]?.quantity).toBe(1);
    } finally {
      await ctx.close();
      await mcp.stop();
    }
  });

  it('updateOptionPositions on an unloaded non-active account preserves optionPositionsLoaded=false and does not cancel sibling EXIT triggers as CANCELLED_FLAT', async () => {
    const clock = new FakeClock(Date.UTC(2026, 2, 16, 15, 0, 0));
    const mcp = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'r4-nonactive-opt-tok' });
    const started = await mcp.start();
    const tokenStore = new InMemoryTokenStore({
      accessToken: 'r4-nonactive-opt-tok',
      refreshToken: null,
      expiresAtMs: clock.now() + 3_600_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: started.baseUrl,
    });
    const ctx = createApp({
      port: 0,
      mcpUrl: started.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });

    const settleClock = <T>(p: Promise<T>): Promise<T> => settleWithFakeClock(clock, p);

    try {
      await settleClock(ctx.initializeConnection());
      const snap = ctx.buildSnapshot();
      const nonActiveAcct = 'ACCT-UNLOADED-R4';
      expect(nonActiveAcct).not.toBe(snap.activeAccountNumber);

      // Arm an option EXIT stop-loss on contract X in an unloaded non-active account.
      const contractX = 'opt-r4-contract-x';
      const contractY = 'opt-r4-contract-y';
      const now = clock.now();
      ctx.ledger.insertPriceTrigger({
        id: 'trig-r4-nonactive-x',
        ocoGroupId: null,
        accountNumber: nonActiveAcct,
        assetClass: 'option',
        optionId: contractX,
        contractLabel: 'SPY 600C 03/20',
        underlyingSymbol: 'SPY',
        positionType: 'long',
        priceBasis: 'OPTION_MARK',
        triggerRole: 'EXIT',
        quantity: 2,
        condition: 'STOP_LOSS_BELOW',
        targetUnderlyingSubCents: 40_000,
        trailOffsetSubCents: null,
        trailPercentBps: null,
        trailWatermarkSubCents: null,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        consecutiveHits: 0,
        lastObservedUnderlyingSubCents: null,
        status: 'ARMED',
        firedOrderId: null,
        firedRefId: null,
        statusReason: null,
        createdAtMs: now,
        updatedAtMs: now,
      });

      // Simulate a single-contract execution callback updating ONLY contract Y on the unloaded non-active account.
      const engineStateProvider = (
        ctx.executionEngine as unknown as {
          stateProvider: {
            updateOptionPositions: (positions: unknown[], accountNumber?: string) => void;
          };
        }
      ).stateProvider;
      const basePos = snap.optionPositions[0]!;
      engineStateProvider.updateOptionPositions(
        [
          {
            ...basePos,
            optionId: contractY,
            accountNumber: nonActiveAcct,
            quantity: 1,
            availableQty: 1,
            workingCloseQty: 0,
          },
        ],
        nonActiveAcct,
      );

      // Contract X's armed stop-loss MUST remain ARMED (never CANCELLED_FLAT from a partial unloaded write!).
      const afterFirst = ctx.ledger.findPriceTriggerById('trig-r4-nonactive-x');
      expect(afterFirst?.status).toBe('ARMED');

      // A second single-contract update MUST STILL see optionPositionsLoaded === false and keep Contract X ARMED!
      engineStateProvider.updateOptionPositions(
        [
          {
            ...basePos,
            optionId: contractY,
            accountNumber: nonActiveAcct,
            quantity: 2,
            availableQty: 2,
            workingCloseQty: 0,
          },
        ],
        nonActiveAcct,
      );
      const afterSecond = ctx.ledger.findPriceTriggerById('trig-r4-nonactive-x');
      expect(afterSecond?.status).toBe('ARMED');
    } finally {
      await ctx.close();
      await mcp.stop();
    }
  });

  it('mergeCandleBars tail-merge fast path handles overlaps, gaps, maxBars cap, and unsorted fallback identically', () => {
    const mk = (timeSec: number, close: number) => ({
      timeSec,
      open: close - 0.5,
      high: close + 0.5,
      low: close - 1,
      close,
      volume: 100,
    });

    // Pure tail overlap + append + maxBars trim
    const existing = [mk(100, 10), mk(200, 11), mk(300, 12), mk(400, 13)];
    const incoming = [mk(300, 12.5), mk(400, 13.5), mk(500, 14)];
    const merged = mergeCandleBars(existing, incoming, 4);
    expect(merged.map((b) => [b.timeSec, b.close])).toEqual([
      [200, 11],
      [300, 12.5],
      [400, 13.5],
      [500, 14],
    ]);

    // Gap preservation inside overlap region (existing has 350 not present in incoming)
    const existingWithGap = [mk(100, 10), mk(300, 12), mk(350, 12.2), mk(400, 13)];
    const incomingGap = [mk(300, 12.1), mk(400, 13.1), mk(500, 14.1)];
    const mergedGap = mergeCandleBars(existingWithGap, incomingGap, 10);
    expect(mergedGap.map((b) => [b.timeSec, b.close])).toEqual([
      [100, 10],
      [300, 12.1],
      [350, 12.2],
      [400, 13.1],
      [500, 14.1],
    ]);

    // Unsorted existing falls back cleanly to Map + sort
    const unsorted = [mk(400, 13), mk(100, 10), mk(300, 12)];
    const mergedFallback = mergeCandleBars(unsorted, [mk(300, 12.9), mk(500, 15)], 10);
    expect(mergedFallback.map((b) => [b.timeSec, b.close])).toEqual([
      [100, 10],
      [300, 12.9],
      [400, 13],
      [500, 15],
    ]);
  });

  it('SqliteLedger.getWatchlistOverrides caches reads, isolates returned copies, and invalidates on mutations', () => {
    const ledger = new SqliteLedger(':memory:');
    try {
      const v0 = ledger.getWatchlistOverridesVersion();
      const first = ledger.getWatchlistOverrides();
      expect(first).toEqual({ added: [], removed: [] });

      // Mutating caller-returned arrays must not pollute the internal cache
      first.added.push('MUTATED');
      expect(ledger.getWatchlistOverrides()).toEqual({ added: [], removed: [] });

      ledger.addWatchlistSymbol('pltr', 1_000);
      expect(ledger.getWatchlistOverridesVersion()).toBeGreaterThan(v0);
      expect(ledger.getWatchlistOverridesWithMeta()).toEqual({
        added: ['PLTR'],
        removed: [],
        updatedAtMs: 1_000,
      });

      ledger.removeWatchlistSymbol('spy', 2_000);
      expect(ledger.getWatchlistOverridesWithMeta()).toEqual({
        added: ['PLTR'],
        removed: ['SPY'],
        updatedAtMs: 2_000,
      });

      ledger.setWatchlistOverrides(['msft', 'meta'], ['iwm'], 3_000);
      expect(ledger.getWatchlistOverridesWithMeta()).toEqual({
        added: ['MSFT', 'META'],
        removed: ['IWM'],
        updatedAtMs: 3_000,
      });
    } finally {
      ledger.close();
    }
  });

  it('applyActiveChainOptionQuotesPure preserves activeChain identity on quoteAsOfMs-only no-ops and updates on real changes', () => {
    const baseCall = {
      optionId: 'opt-c-600',
      chainId: 'chain-spy',
      symbol: 'SPY',
      expirationDate: '2026-12-24',
      strikeSubCents: 6_000_000,
      optionType: 'call' as const,
      multiplier: 100,
      minTicks: { belowTickSubCents: 100, aboveTickSubCents: 100, cutoffPriceSubCents: 30_000 },
      bidSubCents: 21_000,
      askSubCents: 21_500,
      markSubCents: 21_250,
      lastTradeSubCents: 21_200,
      priorCloseSubCents: 20_000,
      delta: 0.51,
      gamma: 0.04,
      theta: -0.12,
      vega: 0.09,
      impliedVolatility: 0.18,
      openInterest: 1500,
      volume: 420,
      quoteAsOfMs: 10_000,
    };
    const chain = {
      symbol: 'SPY',
      chainId: 'chain-spy',
      underlyingPriceSubCents: 6_000_000,
      underlyingChangePct: 0.42,
      underlyingSparkline: [599, 600],
      expirations: ['2026-12-24'],
      selectedExpiration: '2026-12-24',
      strikes: [
        {
          strikeSubCents: 6_000_000,
          call: baseCall,
          put: null,
          heldCallQty: 2,
          heldPutQty: 0,
        },
      ],
      asOfMs: 10_000,
    };

    // Quote identical in every field except quoteAsOfMs -> NO-OP (exact same chain reference)
    const sameDataQuote = { ...baseCall, quoteAsOfMs: 25_000 };
    expect(isOptionQuoteDataEqual(baseCall, sameDataQuote)).toBe(true);
    const noopRes = applyActiveChainOptionQuotesPure(
      chain,
      new Map([[baseCall.optionId, sameDataQuote]]),
      new Map([[baseCall.optionId, 2]]),
      25_000,
    );
    expect(noopRes.changed).toBe(false);
    expect(noopRes.nextChain).toBe(chain);

    // Real bid/mark change -> clones chain with updated quote & asOfMs
    const updatedQuote = { ...baseCall, bidSubCents: 21_100, markSubCents: 21_300, quoteAsOfMs: 30_000 };
    expect(isOptionQuoteDataEqual(baseCall, updatedQuote)).toBe(false);
    const changedRes = applyActiveChainOptionQuotesPure(
      chain,
      new Map([[baseCall.optionId, updatedQuote]]),
      new Map([[baseCall.optionId, 2]]),
      30_000,
    );
    expect(changedRes.changed).toBe(true);
    expect(changedRes.nextChain).not.toBe(chain);
    expect(changedRes.nextChain.asOfMs).toBe(30_000);
    expect(changedRes.nextChain.strikes[0]?.call?.bidSubCents).toBe(21_100);
  });

  it('OfficialRobinhoodMcpClient uses 1.5s interactive GTH TTL and direct 1-RTT refreshOvernightIndexOptionMarks without redundant get_option_quotes', async () => {
    // Thu 2026-12-17 23:33:25 ET (live Cboe GTH overnight EXTENDED_CURB)
    const gthNowMs = Date.UTC(2026, 11, 18, 4, 33, 25);
    const clock = new FakeClock(gthNowMs);
    const tokenStore = new InMemoryTokenStore();
    const oauthManager = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      clock,
    });
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });
    stopCallbacks.push(async () => rateGovernor.dispose());

    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      oauthManager,
      rateGovernor,
      clock,
    });
    const internal = client as unknown as {
      availableToolNames: Set<string>;
      toolSchemasByName: Map<string, Record<string, unknown>>;
      client: object;
      callToolRaw: (toolName: string, args: Record<string, unknown>, opts: unknown) => Promise<unknown>;
    };
    internal.client = {};
    internal.availableToolNames.add('get_option_quotes');
    internal.toolSchemasByName.set('get_option_quotes', { instrument_ids: { type: 'array' } });
    internal.availableToolNames.add('get_option_historicals');
    internal.toolSchemasByName.set('get_option_historicals', {
      instrument_ids: { type: 'array' },
      start_time: { type: 'string' },
      end_time: { type: 'string' },
      interval: { type: 'string' },
      bounds: { type: 'string' },
    });

    const xspOptId = 'opt-xsp-728p-gth-fast';
    let barClose = '0.680000';
    let barBeginsAt = '2026-12-18T04:33:15Z';
    const calls: string[] = [];

    internal.callToolRaw = async (toolName) => {
      calls.push(toolName);
      if (toolName === 'get_option_quotes') {
        return {
          data: {
            results: [
              {
                quote: {
                  instrument_id: xspOptId,
                  ask_price: '0.900000',
                  bid_price: '0.850000',
                  adjusted_mark_price: '0.875000',
                  updated_at: '2026-12-17T21:14:59.903Z',
                },
                close: { instrument_id: xspOptId, symbol: 'XSP', date: '2026-12-16', price: '0.875' },
              },
            ],
          },
        };
      }
      if (toolName === 'get_option_historicals') {
        return {
          data: {
            results: [
              {
                instrument_id: xspOptId,
                symbol: 'XSP',
                interval: '15second',
                bounds: '24_5',
                bars: [{ begins_at: barBeginsAt, close_price: barClose, session: 'overnight' }],
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected tool ${toolName}`);
    };

    const hints = new Map([
      [
        xspOptId,
        {
          optionId: xspOptId,
          chainId: 'chain-xsp',
          symbol: 'XSP',
          strikeSubCents: 7_280_000,
          expirationDate: '2026-12-18',
          optionType: 'put' as const,
          multiplier: 100,
          minTicks: { belowTickSubCents: 100, aboveTickSubCents: 500, cutoffPriceSubCents: 30_000 },
          settleOnOpen: false,
          state: 'active',
          tradable: true,
        },
      ],
    ]);

    // Initial discovery via getOptionQuotes enriches $0.68 overnightMarkOnly
    const first = await client.getOptionQuotes([xspOptId], RequestLane.INTERACTIVE, hints);
    const baseQuote = first.get(xspOptId)!;
    expect(baseQuote.markSubCents).toBe(6_800);
    expect(baseQuote.overnightMarkOnly).toBe(true);
    expect(calls).toEqual(['get_option_quotes', 'get_option_historicals']);

    // Direct 1-RTT refresh within 1.5s TTL hits cache with 0 MCP calls
    calls.length = 0;
    await clock.advance(1_000);
    const cachedRes = await client.refreshOvernightIndexOptionMarks([baseQuote], RequestLane.INTERACTIVE);
    expect(calls).toEqual([]);
    expect(cachedRes.get(xspOptId)?.markSubCents).toBe(6_800);

    // After 1.5s interactive TTL expires (still < 5s background TTL!), direct refresh calls ONLY get_option_historicals (0 get_option_quotes!)
    await clock.advance(600);
    barClose = '0.670000';
    barBeginsAt = '2026-12-18T04:33:30Z';
    const liveRes = await client.refreshOvernightIndexOptionMarks([baseQuote], RequestLane.INTERACTIVE);
    expect(calls).toEqual(['get_option_historicals']);
    expect(liveRes.get(xspOptId)?.markSubCents).toBe(6_700);
    expect(liveRes.get(xspOptId)?.quoteUpdatedAtMs).toBe(Date.parse('2026-12-18T04:33:30Z'));

    // Never regresses to an older bar timestamp AND never poisons cached GTH mark to {0, 0} / overnightStaleRth
    calls.length = 0;
    await clock.advance(1_600);
    barClose = '0.990000';
    barBeginsAt = '2026-12-18T04:33:15Z'; // older than 04:33:30Z!
    const regRes = await client.refreshOvernightIndexOptionMarks([liveRes.get(xspOptId)!], RequestLane.INTERACTIVE);
    expect(calls).toEqual(['get_option_historicals']);
    expect(regRes.has(xspOptId)).toBe(false);

    // Subsequent getOptionQuotes within TTL MUST still receive the valid $0.67 mark (NOT overnightStaleRth!)
    calls.length = 0;
    const afterRegQuote = await client.getOptionQuotes([xspOptId], RequestLane.URGENT_TRADING, hints);
    expect(calls).toEqual(['get_option_quotes']);
    expect(afterRegQuote.get(xspOptId)?.markSubCents).toBe(6_700);
    expect(afterRegQuote.get(xspOptId)?.overnightMarkOnly).toBe(true);
    expect(afterRegQuote.get(xspOptId)?.overnightStaleRth).toBeUndefined();

    // Post-await timestamp check: if clock advances during in-flight get_option_historicals,
    // quoteAsOfMs MUST equal the completion timestamp (not pre-await startNowMs)
    await clock.advance(1_600);
    barClose = '0.660000';
    barBeginsAt = '2026-12-18T04:33:45Z';
    const prevCallTool = internal.callToolRaw;
    internal.callToolRaw = async (toolName, args, opts) => {
      await clock.advance(250); // simulate 250ms MCP RTT
      return prevCallTool(toolName, args, opts);
    };
    const rttStartMs = clock.now();
    const rttRes = await client.refreshOvernightIndexOptionMarks([liveRes.get(xspOptId)!], RequestLane.INTERACTIVE);
    expect(rttRes.get(xspOptId)?.markSubCents).toBe(6_600);
    expect(rttRes.get(xspOptId)?.quoteAsOfMs).toBe(rttStartMs + 250);
  });

  it('runFastTriggerQuoteTick polls all live held option positions (even unfocused, no armed triggers) when a WS client is connected and pushes updated Holdings P&L in 500ms', async () => {
    const rthMs = Date.UTC(2026, 11, 17, 15, 30, 0); // Thu 10:30 ET RTH
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: rthMs, devBypassToken: 'fast-held-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'fast-held-tok',
      refreshToken: null,
      expiresAtMs: rthMs + 86_400_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(rthMs);
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 30_000, // Isolate 500ms runFastTriggerQuoteTick
      ignoreMarketClosed: false,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);

    await settleClock(ctx.initializeConnection());
    await clock.advance(500);

    // Connect a live WebSocket client to receive QUOTE_DELTA frames without focusing any contract or arming any trigger
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const listenAddr = ctx.app.server.address();
    const port = typeof listenAddr === 'object' && listenAddr ? listenAddr.port : 0;

    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: `127.0.0.1:${port}` },
      payload: { code: ctx.getInitialBootCode() },
    });
    const bootJson = bootRes.json() as { snapshot: CockpitSnapshot };
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    const heldPos = bootJson.snapshot.optionPositions[0]!;
    expect(heldPos).toBeDefined();

    const { WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { cookie: sessionCookie, origin: `http://127.0.0.1:${port}` },
    });
    stopCallbacks.push(async () => {
      ws.terminate();
    });

    const receivedDeltas: Array<{ type: string; data: { optionPositions?: Array<{ optionId: string; markSubCents: number }> } }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      const parsed = JSON.parse(String(raw)) as {
        type: string;
        data: { optionPositions?: Array<{ optionId: string; markSubCents: number }> };
      };
      if (parsed.type === 'QUOTE_DELTA') receivedDeltas.push(parsed);
    });

    // Bump the held position's quote in the sim broker and advance only 500ms (background poll is 30s!)
    const seedQuote = sim.getSeedBrokerState().quotes.get(heldPos.optionId)!;
    const bumpedMark = seedQuote.markSubCents + 15_000;
    seedQuote.bidSubCents = bumpedMark - 500;
    seedQuote.askSubCents = bumpedMark + 500;
    seedQuote.markSubCents = bumpedMark;
    seedQuote.lastTradeSubCents = bumpedMark;
    seedQuote.updatedAtMs = clock.now() + 500;

    sim.clearCallLog();
    await clock.advance(500);
    for (
      let i = 0;
      i < 80 &&
      !receivedDeltas.some((d) =>
        d.data.optionPositions?.some(
          (p) => p.optionId === heldPos.optionId && p.markSubCents === bumpedMark,
        ),
      );
      i++
    ) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }

    const optCalls = sim.getCallLog().filter((c) => c.toolName === 'get_option_quotes');
    expect(optCalls.length).toBeGreaterThanOrEqual(1);
    const matchingDelta = receivedDeltas.find((d) =>
      d.data.optionPositions?.some(
        (p) => p.optionId === heldPos.optionId && p.markSubCents === bumpedMark,
      ),
    );
    expect(matchingDelta).toBeDefined();
  });

  it('overnight GTH empty historical fetches never advance verifiedAtMs or mask staleness past frozenQuoteBlockMs', async () => {
    // Thu 2026-12-17 23:33:25 ET (live Cboe GTH overnight EXTENDED_CURB)
    const t0 = Date.UTC(2026, 11, 18, 4, 33, 25);
    const clock = new FakeClock(t0);
    const tokenStore = new InMemoryTokenStore();
    const oauthManager = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      clock,
    });
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });
    stopCallbacks.push(async () => rateGovernor.dispose());

    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      oauthManager,
      rateGovernor,
      clock,
    });
    const internal = client as unknown as {
      availableToolNames: Set<string>;
      toolSchemasByName: Map<string, Record<string, unknown>>;
      client: object;
      callToolRaw: (toolName: string, args: Record<string, unknown>, opts: unknown) => Promise<unknown>;
    };
    internal.client = {};
    internal.availableToolNames.add('get_option_quotes');
    internal.toolSchemasByName.set('get_option_quotes', { instrument_ids: { type: 'array' } });
    internal.availableToolNames.add('get_option_historicals');
    internal.toolSchemasByName.set('get_option_historicals', {
      instrument_ids: { type: 'array' },
      start_time: { type: 'string' },
      end_time: { type: 'string' },
      interval: { type: 'string' },
      bounds: { type: 'string' },
    });

    const spxOptId = 'opt-spx-6000c-gth-stale';
    let returnEmptyBars = false;
    internal.callToolRaw = async (toolName) => {
      if (toolName === 'get_option_quotes') {
        return {
          data: {
            results: [
              {
                quote: {
                  instrument_id: spxOptId,
                  ask_price: '25.000000',
                  bid_price: '24.500000',
                  adjusted_mark_price: '24.750000',
                  updated_at: '2026-12-17T21:14:59.903Z',
                },
                close: { instrument_id: spxOptId, symbol: 'SPX', date: '2026-12-17', price: '24.75' },
              },
            ],
          },
        };
      }
      if (toolName === 'get_option_historicals') {
        return {
          data: {
            results: returnEmptyBars
              ? [{ instrument_id: spxOptId, symbol: 'SPX', interval: '15second', bounds: '24_5', bars: [] }]
              : [
                  {
                    instrument_id: spxOptId,
                    symbol: 'SPX',
                    interval: '15second',
                    bounds: '24_5',
                    bars: [{ begins_at: '2026-12-18T04:33:15Z', close_price: '25.100000', session: 'overnight' }],
                  },
                ],
          },
        };
      }
      throw new Error(`Unexpected tool ${toolName}`);
    };

    const hints = new Map([
      [
        spxOptId,
        {
          optionId: spxOptId,
          chainId: 'chain-spx',
          symbol: 'SPX',
          strikeSubCents: 60_000_000,
          expirationDate: '2026-12-18',
          optionType: 'call' as const,
          multiplier: 100,
          minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1_000, cutoffPriceSubCents: 30_000 },
          settleOnOpen: false,
          state: 'active',
          tradable: true,
        },
      ],
    ]);

    // t=0: seed live GTH mark
    const seededMap = await client.getOptionQuotes([spxOptId], RequestLane.INTERACTIVE, hints);
    let latestQuote = seededMap.get(spxOptId)!;
    expect(latestQuote.markSubCents).toBe(251_000);
    expect(latestQuote.quoteAsOfMs).toBe(t0);

    // Return empty bars at t=2s, t=10s, t=35s (plus cached hit inside cooldown)
    returnEmptyBars = true;
    for (const targetOffsetMs of [2_000, 10_000, 35_000]) {
      await clock.advance(t0 + targetOffsetMs - clock.now());
      const res = await client.refreshOvernightIndexOptionMarks([latestQuote], RequestLane.INTERACTIVE);
      if (res.has(spxOptId)) {
        latestQuote = res.get(spxOptId)!;
      }
      expect(latestQuote.quoteAsOfMs).toBe(t0);

      // Even a cache-hit call 100ms later (inside the 1.5s checkedAtMs cooldown) must stay anchored at t0!
      await clock.advance(100);
      const cachedHit = await client.refreshOvernightIndexOptionMarks([latestQuote], RequestLane.INTERACTIVE);
      if (cachedHit.has(spxOptId)) {
        latestQuote = cachedHit.get(spxOptId)!;
      }
      expect(latestQuote.quoteAsOfMs).toBe(t0);
    }

    // At t=35.1s (> 15s frozenQuoteBlockMs), evaluateOrderGuards MUST block with QUOTE_FROZEN
    const evalRes = evaluateOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        optionId: spxOptId,
        symbol: 'SPX',
        strikeSubCents: 60_000_000,
        expirationDate: '2026-12-18',
        optionType: 'call',
        action: 'BTO',
        orderType: 'limit',
        quantity: 1,
        limitPriceSubCents: 251_000,
        timeInForce: 'gfd',
        ackWideSpread: true,
        ack0dte: true,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE', frozenQuoteBlockMs: 15_000, staleQuoteWarningMs: 5_000 },
      transportState: 'READY',
      account: {
        accountNumber: 'RH-AG-4821',
        accountType: 'margin',
        agenticAllowed: true,
        optionsApproved: true,
        status: 'active',
      },
      portfolio: {
        accountNumber: 'RH-AG-4821',
        equityCents: 10_000_000,
        buyingPowerCents: 10_000_000,
        optionsBuyingPowerCents: 10_000_000,
        cashCents: 10_000_000,
        asOfMs: clock.now(),
      },
      quote: latestQuote,
      position: null,
      brokerOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: clock.now(),
    });
    expect(evalRes.allowed).toBe(false);
    expect(evalRes.quoteAgeMs).toBe(35_100);
    expect(evalRes.checks.some((c) => c.code === 'QUOTE_FROZEN' && !c.allowed)).toBe(true);
  });

  it('POST /api/v1/quotes/warm during EXTENDED_CURB at age=2000ms uses 1-RTT refreshOvernightIndexOptionMarks (0 get_option_quotes) and broadcasts QUOTE_DELTA', async () => {
    // Thu 2026-12-17 23:33:25 ET (live Cboe GTH overnight EXTENDED_CURB)
    const gthNowMs = Date.UTC(2026, 11, 18, 4, 33, 25);
    const routeClock = new FakeClock(gthNowMs);
    const tokenStore = new InMemoryTokenStore();
    const oauthManager = new OAuthManager({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      clock: routeClock,
    });
    const rateGovernor = new RateGovernor({ clock: routeClock, totalRatePerSec: 100, totalBurst: 100 });
    stopCallbacks.push(async () => rateGovernor.dispose());

    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: 'https://agent.robinhood.com/mcp/trading',
      oauthManager,
      rateGovernor,
      clock: routeClock,
    });
    const internal = client as unknown as {
      availableToolNames: Set<string>;
      toolSchemasByName: Map<string, Record<string, unknown>>;
      client: object;
      transportState: string;
      callToolRaw: (toolName: string, args: Record<string, unknown>, opts: unknown) => Promise<unknown>;
    };
    internal.client = {};
    internal.transportState = 'READY';
    internal.availableToolNames.add('get_option_quotes');
    internal.toolSchemasByName.set('get_option_quotes', { instrument_ids: { type: 'array' } });
    internal.availableToolNames.add('get_option_historicals');
    internal.toolSchemasByName.set('get_option_historicals', {
      instrument_ids: { type: 'array' },
      start_time: { type: 'string' },
      end_time: { type: 'string' },
      interval: { type: 'string' },
      bounds: { type: 'string' },
    });

    const optId = 'opt-xsp-728p-warm-gth';
    const toolCalls: string[] = [];
    internal.callToolRaw = async (toolName) => {
      toolCalls.push(toolName);
      if (toolName === 'get_option_historicals') {
        return {
          data: {
            results: [
              {
                instrument_id: optId,
                symbol: 'XSP',
                interval: '15second',
                bounds: '24_5',
                bars: [{ begins_at: '2026-12-18T04:33:15Z', close_price: '0.720000', session: 'overnight' }],
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected tool ${toolName}`);
    };

    const existingQuote = {
      optionId: optId,
      chainId: 'chain-xsp',
      symbol: 'XSP',
      expirationDate: '2026-12-18',
      strikeSubCents: 7_280_000,
      optionType: 'put' as const,
      multiplier: 100,
      minTicks: { belowTickSubCents: 100, aboveTickSubCents: 500, cutoffPriceSubCents: 30_000 },
      settleOnOpen: false,
      bidSubCents: 0,
      askSubCents: 0,
      markSubCents: 6_800,
      lastTradeSubCents: 6_800,
      bidSize: null,
      askSize: null,
      highFillRateBuySubCents: null,
      highFillRateSellSubCents: null,
      quoteAsOfMs: gthNowMs - 2_000, // age = 2,000ms (> 1,500ms cooldown, < old 4,500ms cooldown!)
      quoteUpdatedAtMs: Date.parse('2026-12-18T04:33:00Z'),
      overnightMarkOnly: true,
    };

    const quoteCache = new Map([[optId, existingQuote]]);
    let activeChain = {
      symbol: 'XSP',
      expirationDate: '2026-12-18',
      expirations: ['2026-12-18'],
      underlyingPriceSubCents: 7_280_000,
      asOfMs: gthNowMs - 2_000,
      strikes: [{ strikeSubCents: 7_280_000, call: null, put: existingQuote }],
    };
    const broadcastQuoteDeltaSpy = vi.fn();

    const routeApp = Fastify({ logger: false });
    stopCallbacks.push(async () => routeApp.close());
    registerMarketDataRoutes(routeApp, {
      mcpClient: client,
      clock: routeClock,
      isSimServer: false,
      ignoreMarketClosed: false,
      validSymbolRe: /^[A-Z0-9.\-^]{1,12}$/,
      safeOptionIdRe: /^[A-Za-z0-9._:-]{1,96}$/,
      l2BookTtlMs: 5_000,
      optionCandlesTtlMs: 30_000,
      maxConcurrentQuoteWarms: 4,
      chartCandlesCache: new Map(),
      chartCandlesInFlight: new Map(),
      underlyingQuotesCache: new Map(),
      underlyingQuoteAsOfCache: new Map(),
      equityQuoteCache: new Map(),
      priceBookCache: new Map(),
      priceBookInFlight: new Map(),
      optionCandlesCache: new Map(),
      optionCandlesInFlight: new Map(),
      quoteCache,
      instrumentCache: new Map(),
      quoteWarmInFlight: new Map(),
      getSelectedChainSymbol: () => 'XSP',
      getSelectedStrikeRadius: () => 20,
      getChartCacheEpoch: () => 1,
      getEnrichmentEpoch: () => 1,
      getAuthSessionEpoch: () => 1,
      getIsClosing: () => false,
      getFocusedOptionId: () => null,
      setFocusedOptionId: () => undefined,
      getFocusedOptionIds: () => [],
      setFocusedOptionIds: () => undefined,
      getOptionPositions: () => [],
      setOptionPositions: () => undefined,
      getActiveChain: () => activeChain,
      setActiveChain: (next) => {
        activeChain = next;
      },
      loadChain: async () => null,
      setChartCandlesCacheEntry: () => undefined,
      setPriceBookCacheEntry: () => undefined,
      setOptionCandlesCacheEntry: () => undefined,
      upsertQuoteRaceSafe: (q) => {
        quoteCache.set(q.optionId, q);
        return q;
      },
      mergeQuotesIntoOptionPositions: (p) => p,
      broadcastSnapshot: () => undefined,
      broadcastQuoteDelta: broadcastQuoteDeltaSpy,
      sendDomainError: (reply, err) =>
        reply.code(502).send({ error: err instanceof Error ? err.message : String(err) }),
    });
    await routeApp.ready();

    const warmRes = await routeApp.inject({
      method: 'POST',
      url: '/api/v1/quotes/warm',
      payload: { optionId: optId, source: 'intent' },
    });
    expect(warmRes.statusCode).toBe(200);
    const body = warmRes.json() as { ok: boolean; quote: { markSubCents: number; overnightMarkOnly?: boolean } };
    expect(body.ok).toBe(true);
    expect(body.quote.markSubCents).toBe(7_200);
    expect(body.quote.overnightMarkOnly).toBe(true);
    expect(toolCalls).toEqual(['get_option_historicals']);
    expect(broadcastQuoteDeltaSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        optionIds: [optId],
        touchedChain: true,
      }),
    );
  });

  it('P0-3: proactive getValidAccessToken() AuthRequiredError transitions transportState to AUTH_REQUIRED and stops pollTimer auth-spam', async () => {
    const startMs = Date.UTC(2026, 11, 18, 15, 0, 0);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: startMs, devBypassToken: 'p03-unused' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const clock = new FakeClock(startMs);
    let tokenEndpointCalls = 0;
    const baseFetch = globalThis.fetch.bind(globalThis);
    const customFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/oauth2/token')) {
        tokenEndpointCalls += 1;
        return new Response(
          JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token revoked' }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return baseFetch(input, init);
    };

    // Token initially valid (expires in 125s, just outside 120s proactive refresh window) so connect() succeeds without refreshing
    const tokenStore = new InMemoryTokenStore({
      accessToken: 'p03-unused',
      refreshToken: 'p03-refresh-token',
      expiresAtMs: startMs + 125_000,
      clientId: 'p03-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });

    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      fetchFn: customFetch,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 1_500,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    await settleWithFakeClock(clock, ctx.initializeConnection());
    expect(ctx.mcpClient.getTransportState()).toBe('READY');
    expect(tokenEndpointCalls).toBe(0);

    // Advance into the 120s proactive refresh window (10s elapsed -> 115s remaining)
    await clock.advance(10_000);
    await expect(ctx.mcpClient.getAccounts(RequestLane.URGENT_TRADING)).rejects.toBeInstanceOf(
      AuthRequiredError,
    );
    expect(ctx.mcpClient.getTransportState()).toBe('AUTH_REQUIRED');
    const callsAfterTransition = tokenEndpointCalls;
    expect(callsAfterTransition).toBeGreaterThanOrEqual(1);

    // Subsequent pollTimer ticks MUST NOT retry getValidAccessToken() or spam auth errors
    const getValidSpy = vi.spyOn(ctx.oauthManager, 'getValidAccessToken');
    for (let i = 0; i < 6; i += 1) {
      await clock.advance(1_500);
      await new Promise<void>((r) => setImmediate(r));
    }
    expect(getValidSpy).not.toHaveBeenCalled();
    expect(tokenEndpointCalls).toBe(callsAfterTransition);
    expect(ctx.mcpClient.getTransportState()).toBe('AUTH_REQUIRED');
  });

  it('P1-S8: periodic poll and executeRefreshAfterTradeOnce fetch open orders and preserve page-3+ GTC option & equity orders and workingCloseQty', async () => {
    const startMs = Date.UTC(2026, 11, 18, 15, 0, 0);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: startMs, devBypassToken: 'p1s8-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const clock = new FakeClock(startMs);
    const tokenStore = new InMemoryTokenStore({
      accessToken: 'p1s8-tok',
      refreshToken: null,
      expiresAtMs: startMs + 3_600_000,
      clientId: 'p1s8-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });

    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 1_500,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    await settleWithFakeClock(clock, ctx.initializeConnection());
    const initSnap = ctx.buildSnapshot();
    const acct = initSnap.activeAccountNumber!;
    const heldOptPos = initSnap.optionPositions[0]!;
    expect(heldOptPos).toBeDefined();

    const gtcOptOrder = {
      brokerOrderId: 'opt-gtc-page3',
      refId: '11111111-1111-4111-8111-111111111101',
      accountNumber: acct,
      optionId: heldOptPos.optionId,
      symbol: heldOptPos.symbol,
      strikeSubCents: heldOptPos.strikeSubCents,
      expirationDate: heldOptPos.expirationDate,
      optionType: heldOptPos.optionType,
      side: 'sell' as const,
      positionEffect: 'close' as const,
      orderType: 'limit' as const,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 35_000,
      timeInForce: 'gtc' as const,
      marketHours: 'regular_hours' as const,
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: startMs - 86_400_000,
      updatedAtMs: startMs - 86_400_000,
      legs: [
        {
          optionId: heldOptPos.optionId,
          symbol: heldOptPos.symbol,
          strikeSubCents: heldOptPos.strikeSubCents,
          expirationDate: heldOptPos.expirationDate,
          optionType: heldOptPos.optionType,
          side: 'sell' as const,
          positionEffect: 'close' as const,
          ratioQuantity: 1,
        },
      ],
    };
    const closedOptOrder = {
      ...gtcOptOrder,
      brokerOrderId: 'opt-closed-page1',
      refId: '11111111-1111-4111-8111-111111111102',
      remainingQuantity: 0,
      state: 'cancelled',
      createdAtMs: startMs,
      updatedAtMs: startMs,
    };

    const gtcEqOrder = {
      brokerOrderId: 'eq-gtc-page3',
      refId: '22222222-2222-4222-8222-222222222201',
      accountNumber: acct,
      symbol: 'AAPL',
      side: 'sell' as const,
      orderType: 'limit' as const,
      quantity: 4,
      processedQuantity: 0,
      remainingQuantity: 4,
      limitPriceSubCents: 2_500_000,
      timeInForce: 'gtc' as const,
      marketHours: 'regular_hours' as const,
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: startMs - 86_400_000,
      updatedAtMs: startMs - 86_400_000,
    };
    const closedEqOrder = {
      ...gtcEqOrder,
      brokerOrderId: 'eq-closed-page1',
      refId: '22222222-2222-4222-8222-222222222202',
      remainingQuantity: 0,
      state: 'cancelled',
      createdAtMs: startMs,
      updatedAtMs: startMs,
    };

    // Simulate broker position payloads omitting pending_sell_quantity / shares_held_for_sells
    vi.spyOn(ctx.mcpClient, 'getOptionPositions').mockImplementation(async () => [
      { ...heldOptPos, quantity: 5, workingCloseQty: 0, availableQty: 5 },
    ]);
    vi.spyOn(ctx.mcpClient, 'getEquityPositions').mockImplementation(async () => [
      {
        accountNumber: acct,
        symbol: 'AAPL',
        quantity: 10,
        availableQty: 10,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingOptionsEventsQty: 0,
        averageCostSubCents: 2_000_000,
        lastPriceSubCents: 2_100_000,
        bidSubCents: 2_099_500,
        askSubCents: 2_100_500,
        dayPnlCents: 0,
        totalPnlCents: 100_000,
        totalPnlPct: 5,
        marketValueCents: 210_000,
        tradable: true,
      },
    ]);

    // Mixed-state pages 1-2 only contain closed orders; stateGroup:'open' / status:'open' returns page-3 GTC order
    const seenOptOpts: Array<{ stateGroup?: string; maxPages?: number } | undefined> = [];
    vi.spyOn(ctx.mcpClient, 'getOptionOrders').mockImplementation(async (_a, _lane, o) => {
      seenOptOpts.push(o);
      if (o?.stateGroup === 'open') return [gtcOptOrder];
      return [closedOptOrder];
    });
    const seenEqOpts: Array<{ status?: string; maxPages?: number } | undefined> = [];
    vi.spyOn(ctx.mcpClient, 'getEquityOrders').mockImplementation(async (_a, _lane, o) => {
      seenEqOpts.push(o);
      if (o?.status === 'open') return [gtcEqOrder];
      return [closedEqOrder];
    });

    // 1. refreshAll preserves both page-3 GTC orders and reconciles workingCloseQty/availableQty
    await settleWithFakeClock(clock, ctx.refreshAll(RequestLane.INTERACTIVE));
    const snapAfterRefresh = ctx.buildSnapshot();
    expect(snapAfterRefresh.brokerOrders.map((o) => o.brokerOrderId)).toEqual(
      expect.arrayContaining(['opt-closed-page1', 'opt-gtc-page3']),
    );
    expect(snapAfterRefresh.equityOrders.map((o) => o.brokerOrderId)).toEqual(
      expect.arrayContaining(['eq-closed-page1', 'eq-gtc-page3']),
    );
    expect(snapAfterRefresh.optionPositions[0]?.workingCloseQty).toBe(2);
    expect(snapAfterRefresh.optionPositions[0]?.availableQty).toBe(3);
    expect(snapAfterRefresh.equityPositions.find((p) => p.symbol === 'AAPL')?.workingCloseQty).toBe(4);
    expect(snapAfterRefresh.equityPositions.find((p) => p.symbol === 'AAPL')?.availableQty).toBe(6);

    // 2. Periodic runFastBackgroundTick (>15s cadence) keeps both page-3 GTC orders without dropping them
    seenOptOpts.length = 0;
    seenEqOpts.length = 0;
    await clock.advance(16_000);
    for (let i = 0; i < 40; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }
    expect(seenOptOpts.some((o) => o?.stateGroup === 'open')).toBe(true);
    expect(seenEqOpts.some((o) => o?.status === 'open')).toBe(true);
    const snapAfterPoll = ctx.buildSnapshot();
    expect(snapAfterPoll.brokerOrders.filter((o) => o.brokerOrderId === 'opt-gtc-page3')).toHaveLength(1);
    expect(snapAfterPoll.equityOrders.filter((o) => o.brokerOrderId === 'eq-gtc-page3')).toHaveLength(1);
    expect(snapAfterPoll.optionPositions[0]?.workingCloseQty).toBe(2);
    expect(snapAfterPoll.optionPositions[0]?.availableQty).toBe(3);
    expect(snapAfterPoll.equityPositions.find((p) => p.symbol === 'AAPL')?.workingCloseQty).toBe(4);
    expect(snapAfterPoll.equityPositions.find((p) => p.symbol === 'AAPL')?.availableQty).toBe(6);

    // 3. executeRefreshAfterTradeOnce for equities also fetches status:'open' and preserves page-3 GTC equity order
    seenEqOpts.length = 0;
    const eqMutHook = (ctx.equityExecutionEngine as unknown as { onStateMutated?: () => void })
      .onStateMutated;
    eqMutHook?.();
    for (let i = 0; i < 40 && !seenEqOpts.some((o) => o?.status === 'open'); i += 1) {
      await new Promise<void>((r) => setImmediate(r));
      await clock.advance(50);
    }
    expect(seenEqOpts.some((o) => o?.status === 'open')).toBe(true);
    const snapAfterEqTrade = ctx.buildSnapshot();
    expect(snapAfterEqTrade.equityOrders.some((o) => o.brokerOrderId === 'eq-gtc-page3')).toBe(true);
    expect(snapAfterEqTrade.equityPositions.find((p) => p.symbol === 'AAPL')?.workingCloseQty).toBe(4);
    expect(snapAfterEqTrade.equityPositions.find((p) => p.symbol === 'AAPL')?.availableQty).toBe(6);
  });

  it('P1-S9: handleAuthLogout tears down MCP, caches, WS, and local session immediately before slow remote revocation and never clobbers a concurrent re-login', async () => {
    const startMs = Date.UTC(2026, 11, 18, 15, 0, 0);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: startMs, devBypassToken: 'p1s9-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    // --- Part A: Web mode (isDesktopApp: false) ---
    {
      const clock = new FakeClock(startMs);
      let revokeEntered!: () => void;
      const revokeEnteredP = new Promise<void>((r) => {
        revokeEntered = r;
      });
      let releaseRevoke!: () => void;
      const revokeGateP = new Promise<void>((r) => {
        releaseRevoke = r;
      });
      const baseFetch = globalThis.fetch.bind(globalThis);
      const deferredRevokeFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/.well-known/oauth-authorization-server')) {
          const res = await baseFetch(input, init);
          const meta = (await res.json()) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ ...meta, revocation_endpoint: `${addr.baseUrl}/oauth2/revoke` }),
            { status: res.status, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/oauth2/revoke')) {
          revokeEntered();
          await revokeGateP;
          return new Response('', { status: 200 });
        }
        return baseFetch(input, init);
      };

      const tokenStore = new InMemoryTokenStore({
        accessToken: 'p1s9-tok',
        refreshToken: 'p1s9-refresh',
        expiresAtMs: startMs + 3_600_000,
        clientId: 'p1s9-client',
        redirectUri: 'http://127.0.0.1:41973/oauth/callback',
        issuer: addr.baseUrl,
      });

      const ctx = createApp({
        port: 0,
        mcpUrl: addr.mcpUrl,
        isSimServer: true,
        isDesktopApp: false,
        dbPath: ':memory:',
        tokenStore,
        clock,
        fetchFn: deferredRevokeFetch,
        staticDir: null,
        disableBackgroundPolling: true,
        ignoreMarketClosed: true,
        logLevel: 'silent',
      });
      stopCallbacks.push(() => ctx.close());

      await settleWithFakeClock(clock, ctx.initializeConnection());
      const listenInfo = await ctx.listen(0);
      const bootRes = await fetch(`${listenInfo.url}/api/v1/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: ctx.getInitialBootCode() }),
      });
      const bootJson = (await bootRes.json()) as { csrfToken: string };
      const cookiePair = bootRes.headers.get('set-cookie')!.split(';')[0]!;

      const { WebSocket } = await import('ws');
      const ws = new WebSocket(`ws://127.0.0.1:${listenInfo.port}/ws`, {
        headers: {
          origin: listenInfo.url,
          cookie: cookiePair,
          'sec-fetch-site': 'same-origin',
        },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      const wsCloseCodeP = new Promise<number>((resolve) => {
        ws.once('close', (code) => resolve(code));
      });

      // Start logout; revocation stays pending
      const logoutPromise = fetch(`${listenInfo.url}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          origin: listenInfo.url,
          cookie: cookiePair,
          'x-csrf-token': bootJson.csrfToken,
          'sec-fetch-site': 'same-origin',
        },
      });
      await revokeEnteredP;

      // BEFORE revocation resolves: transport is DISCONNECTED, WS got 4001, and /api/v1/snapshot is 401!
      expect(ctx.mcpClient.getTransportState()).toBe('DISCONNECTED');
      expect(await wsCloseCodeP).toBe(4001);
      const snapWhileRevoking = await fetch(`${listenInfo.url}/api/v1/snapshot`, {
        headers: { cookie: cookiePair, 'sec-fetch-site': 'same-origin' },
      });
      expect(snapWhileRevoking.status).toBe(401);

      releaseRevoke();
      const logoutRes = await logoutPromise;
      expect(logoutRes.status).toBe(200);
    }

    // --- Part B: Desktop mode (isDesktopApp: true) concurrent re-login during slow revocation ---
    {
      const clock = new FakeClock(startMs);
      let revokeEntered!: () => void;
      const revokeEnteredP = new Promise<void>((r) => {
        revokeEntered = r;
      });
      let releaseRevoke!: () => void;
      const revokeGateP = new Promise<void>((r) => {
        releaseRevoke = r;
      });
      const baseFetch = globalThis.fetch.bind(globalThis);
      const deferredRevokeFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/.well-known/oauth-authorization-server')) {
          const res = await baseFetch(input, init);
          const meta = (await res.json()) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ ...meta, revocation_endpoint: `${addr.baseUrl}/oauth2/revoke` }),
            { status: res.status, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/oauth2/revoke')) {
          revokeEntered();
          await revokeGateP;
          return new Response('', { status: 200 });
        }
        return baseFetch(input, init);
      };

      const tokenStore = new InMemoryTokenStore({
        accessToken: 'p1s9-tok',
        refreshToken: 'p1s9-refresh',
        expiresAtMs: startMs + 3_600_000,
        clientId: 'p1s9-client',
        redirectUri: 'http://127.0.0.1:41973/oauth/callback',
        issuer: addr.baseUrl,
      });

      const ctx = createApp({
        port: 0,
        mcpUrl: addr.mcpUrl,
        isSimServer: true,
        isDesktopApp: true,
        dbPath: ':memory:',
        tokenStore,
        clock,
        fetchFn: deferredRevokeFetch,
        staticDir: null,
        disableBackgroundPolling: true,
        ignoreMarketClosed: true,
        logLevel: 'silent',
      });
      stopCallbacks.push(() => ctx.close());

      await settleWithFakeClock(clock, ctx.initializeConnection());
      const listenInfo = await ctx.listen(0);
      const bootRes = await fetch(`${listenInfo.url}/api/v1/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: ctx.getInitialBootCode() }),
      });
      const bootJson = (await bootRes.json()) as { csrfToken: string };
      const cookiePair = bootRes.headers.get('set-cookie')!.split(';')[0]!;

      const logoutPromise = fetch(`${listenInfo.url}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          origin: listenInfo.url,
          cookie: cookiePair,
          'x-csrf-token': bootJson.csrfToken,
          'sec-fetch-site': 'same-origin',
        },
      });
      await revokeEnteredP;

      // Immediately cleared while revocation is still pending
      expect(ctx.mcpClient.getTransportState()).toBe('DISCONNECTED');
      const snapCleared = await fetch(`${listenInfo.url}/api/v1/snapshot`, {
        headers: { cookie: cookiePair, 'sec-fetch-site': 'same-origin' },
      });
      expect(snapCleared.status).toBe(200);
      const snapClearedJson = (await snapCleared.json()) as {
        accounts: unknown[];
        optionPositions: unknown[];
        brokerOrders: unknown[];
      };
      expect(snapClearedJson.accounts).toEqual([]);
      expect(snapClearedJson.optionPositions).toEqual([]);
      expect(snapClearedJson.brokerOrders).toEqual([]);

      // Complete a fresh OAuth login WHILE old revocation is still in flight
      const startRes = await ctx.oauthManager.startAuth();
      const authRedirect = await fetch(startRes.authorizeUrl, { redirect: 'manual' });
      const cbUrl = new URL(authRedirect.headers.get('location')!);
      const code = cbUrl.searchParams.get('code')!;
      const state = cbUrl.searchParams.get('state')!;
      await ctx.oauthManager.handleCallback(code, state);
      await settleWithFakeClock(clock, ctx.mcpClient.connect());
      await settleWithFakeClock(clock, ctx.refreshAll(RequestLane.INTERACTIVE));
      expect(ctx.mcpClient.getTransportState()).toBe('READY');
      expect(ctx.buildSnapshot().accounts.length).toBeGreaterThan(0);

      // Now let the old slow revocation finish -> MUST NOT disconnect or wipe the new login!
      releaseRevoke();
      const logoutRes = await logoutPromise;
      expect(logoutRes.status).toBe(200);
      expect(ctx.mcpClient.getTransportState()).toBe('READY');
      expect(ctx.buildSnapshot().accounts.length).toBeGreaterThan(0);
    }
  });

  it('P1-S10: pollTimer initializeConnection() and triggerTimer runFastTriggerQuoteTick() catch non-TemporaryTokenStoreError and SQLite errors without unhandledRejection', async () => {
    const startMs = Date.UTC(2026, 11, 18, 15, 0, 0);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: startMs, devBypassToken: 'p1s10-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1. pollTimer DEGRADED reconnect hitting non-TemporaryTokenStoreError
      const clock1 = new FakeClock(startMs);
      const loadSpy = vi.fn(async () => {
        throw new Error('EACCES: permission denied');
      });
      const failingStore: TokenStore = {
        backendName: 'failing-test-store',
        load: loadSpy,
        save: async () => undefined,
        clear: async () => undefined,
      };
      const ctx1 = createApp({
        port: 0,
        mcpUrl: addr.mcpUrl,
        isSimServer: true,
        dbPath: ':memory:',
        tokenStore: failingStore,
        clock: clock1,
        staticDir: null,
        disableBackgroundPolling: false,
        pollIntervalMs: 1_500,
        ignoreMarketClosed: true,
        logLevel: 'silent',
      });
      stopCallbacks.push(() => ctx1.close());
      ctx1.mcpClient.setTransportState('DEGRADED', 'test degraded');
      await clock1.advance(1_500);
      for (let i = 0; i < 10; i += 1) {
        await new Promise<void>((r) => setImmediate(r));
      }
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);

      // 2. triggerTimer hitting SQLite throw inside runFastTriggerQuoteTick() before inner fetch
      const clock2 = new FakeClock(startMs);
      const okStore = new InMemoryTokenStore({
        accessToken: 'p1s10-tok',
        refreshToken: null,
        expiresAtMs: startMs + 3_600_000,
        clientId: 'p1s10-client',
        redirectUri: 'http://127.0.0.1:41973/oauth/callback',
        issuer: addr.baseUrl,
      });
      const ctx2 = createApp({
        port: 0,
        mcpUrl: addr.mcpUrl,
        isSimServer: true,
        dbPath: ':memory:',
        tokenStore: okStore,
        clock: clock2,
        staticDir: null,
        disableBackgroundPolling: false,
        pollIntervalMs: 30_000,
        ignoreMarketClosed: true,
        logLevel: 'silent',
      });
      stopCallbacks.push(() => ctx2.close());
      await settleWithFakeClock(clock2, ctx2.initializeConnection());
      expect(ctx2.mcpClient.getTransportState()).toBe('READY');

      const findSpy = vi.spyOn(ctx2.ledger, 'findArmedPriceTriggers').mockImplementation(() => {
        throw new Error('SQLITE_BUSY: database is locked');
      });
      await clock2.advance(500);
      for (let i = 0; i < 10; i += 1) {
        await new Promise<void>((r) => setImmediate(r));
      }
      expect(findSpy).toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('P1-D1: server index.ts shuts down cleanly on parent IPC disconnect (PARENT_DISCONNECT)', async () => {
    const { spawn } = await import('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'rh-p1d1-ipc-'));
    tempDirs.push(dir);
    const indexTsPath = join(process.cwd(), 'packages/server/src/index.ts');

    const child = spawn(process.execPath, ['--import', 'tsx', indexTsPath], {
      env: {
        ...process.env,
        RH_START_SERVER: '1',
        RH_DESKTOP_IPC: '1',
        RH_SIM_MODE: '0',
        RH_PG_DISABLED: '1',
        RH_HOST: '127.0.0.1',
        RH_PORT: '0',
        RH_DATA_DIR: dir,
        RH_DB_PATH: join(dir, 'ipc.sqlite'),
      },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    child.stdin?.end();

    let stdoutAll = '';
    const readyPromise = new Promise<void>((resolve, reject) => {
      let readySettled = false;
      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutAll += chunk.toString('utf8');
        if (!readySettled && stdoutAll.includes('"type":"BETTER_ROBINHOOD_READY"')) {
          readySettled = true;
          resolve();
        }
      });
      child.once('exit', (code, signal) => {
        if (!readySettled) {
          readySettled = true;
          reject(new Error(`Child exited before ready (code=${code}, signal=${signal}): ${stdoutAll}`));
        }
      });
    });

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );

    try {
      await readyPromise;
      // Simulate parent Electron crash / force-quit closing the IPC pipe
      child.disconnect();
      const exitInfo = await exitPromise;
      expect(exitInfo.code).toBe(0);
      expect(stdoutAll).toContain('PARENT_DISCONNECT');
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });

  it('P1-F1: OfficialRobinhoodMcpClient.getOptionInstrumentsByIds() hydrates real instruments from FakeRobinhoodMcpServer without monkey-patching', async () => {
    const startMs = Date.UTC(2026, 11, 18, 15, 0, 0);
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: startMs, devBypassToken: 'p1f1-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const clock = new FakeClock(startMs);
    const tokenStore = new InMemoryTokenStore({
      accessToken: 'p1f1-tok',
      refreshToken: null,
      expiresAtMs: startMs + 3_600_000,
      clientId: 'p1f1-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const oauthManager = new OAuthManager({
      mcpUrl: addr.mcpUrl,
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      tokenStore,
      clock,
    });
    const rateGovernor = new RateGovernor({ clock });
    const client = new OfficialRobinhoodMcpClient({
      mcpUrl: addr.mcpUrl,
      oauthManager,
      rateGovernor,
      clock,
    });
    stopCallbacks.push(() => client.disconnect());

    const schema = await client.connect();
    expect(schema.valid).toBe(true);

    const seedInsts = [...sim.getSeedBrokerState().instruments.values()].slice(0, 2);
    expect(seedInsts).toHaveLength(2);
    const targetIds = seedInsts.map((i) => i.optionId);

    const hydrated = await client.getOptionInstrumentsByIds(targetIds, RequestLane.INTERACTIVE);
    expect(hydrated).toHaveLength(2);
    expect(hydrated.map((i) => i.optionId).sort()).toEqual([...targetIds].sort());
    for (const inst of hydrated) {
      expect(inst.symbol).not.toBe('UNKNOWN');
      expect(inst.strikeSubCents).toBeGreaterThan(0);
    }
  });

  it('P0/P1: headless rotation clears/restores account cache without cross-account leakage and restores persisted account on WS reconnect', async () => {
    const rthMs = Date.UTC(2026, 11, 17, 15, 30, 0); // Thu 10:30 ET RTH
    const sim = new FakeRobinhoodMcpServer({ port: 0, nowMs: rthMs, devBypassToken: 'rot-leak-tok' });
    const addr = await sim.start();
    stopCallbacks.push(() => sim.stop());

    const tokenStore = new InMemoryTokenStore({
      accessToken: 'rot-leak-tok',
      refreshToken: null,
      expiresAtMs: rthMs + 86_400_000,
      clientId: 'sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: addr.baseUrl,
    });
    const clock = new FakeClock(rthMs);
    const ctx = createApp({
      port: 0,
      mcpUrl: addr.mcpUrl,
      isSimServer: true,
      dbPath: ':memory:',
      tokenStore,
      clock,
      staticDir: null,
      disableBackgroundPolling: false,
      pollIntervalMs: 1_500,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx.close());

    const settleClock = <T>(promise: Promise<T>): Promise<T> => settleWithFakeClock(clock, promise);
    await settleClock(ctx.initializeConnection());

    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const listenAddr = ctx.app.server.address();
    const port = typeof listenAddr === 'object' && listenAddr ? listenAddr.port : 0;

    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: `127.0.0.1:${port}` },
      payload: { code: ctx.getInitialBootCode() },
    });
    const bootJson = bootRes.json() as {
      csrfToken: string;
      snapshot: {
        accounts: Array<{ accountNumber: string }>;
        activeAccountNumber: string;
        optionPositions: Array<{ accountNumber: string; optionId: string }>;
        equityPositions: Array<{ accountNumber: string; symbol: string }>;
      };
    };
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
    expect(bootJson.snapshot.accounts.length).toBeGreaterThanOrEqual(2);

    const acct1 = bootJson.snapshot.accounts[0]!.accountNumber;
    const acct2 = bootJson.snapshot.accounts[1]!.accountNumber;

    // 1. Explicitly select acct1 so ui_preferences.activeAccountNumber is persisted as acct1
    const sel1 = await settleClock(
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/account/select',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          cookie: sessionCookie,
          'x-csrf-token': bootJson.csrfToken,
        },
        payload: { accountNumber: acct1 },
      }),
    );
    expect(sel1.statusCode).toBe(200);
    expect(ctx.ledger.getUiPreferences().activeAccountNumber).toBe(acct1);

    // 2. Seed an armed trigger on acct2 (while wsClients.size === 0, headless)
    const now = clock.now();
    ctx.ledger.insertPriceTrigger({
      id: 'trig-acct2-headless',
      accountNumber: acct2,
      assetClass: 'equity',
      optionId: 'eq:AAPL',
      underlyingSymbol: 'AAPL',
      contractLabel: 'AAPL Shares',
      positionType: 'long',
      triggerRole: 'EXIT',
      priceBasis: 'UNDERLYING',
      condition: 'LTE',
      targetUnderlyingSubCents: 100_000, // far below market so it stays ARMED
      trailOffsetSubCents: null,
      trailPercentBps: null,
      trailWatermarkSubCents: null,
      exitPercent: 100,
      quantity: null,
      exitStyle: 'SMART',
      confirmTicks: 1,
      consecutiveHits: 0,
      lastObservedUnderlyingSubCents: null,
      ocoGroupId: null,
      status: 'ARMED',
      firedOrderId: null,
      firedRefId: null,
      statusReason: null,
      createdAtMs: now,
      updatedAtMs: now,
    });

    // 3. Advance clock to trigger headless maybeRotateToArmedAccount() -> switches to acct2
    for (let step = 0; step < 40; step++) {
      await clock.advance(250);
      await new Promise<void>((r) => setImmediate(r));
      const snap = ctx.buildSnapshot();
      if (snap.activeAccountNumber === acct2) break;
    }

    const snapAfterRotRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/snapshot',
      headers: { host: `127.0.0.1:${port}`, cookie: sessionCookie },
    });
    const snapAfterRot = snapAfterRotRes.json() as {
      activeAccountNumber: string;
      optionPositions: Array<{ accountNumber: string }>;
      equityPositions: Array<{ accountNumber: string }>;
    };
    expect(snapAfterRot.activeAccountNumber).toBe(acct2);
    // Zero cross-account position leakage from acct1 into acct2!
    for (const op of snapAfterRot.optionPositions) {
      expect(op.accountNumber).toBe(acct2);
    }
    for (const ep of snapAfterRot.equityPositions) {
      expect(ep.accountNumber).toBe(acct2);
    }

    // 4. Connect a browser WebSocket client (wsClients.size: 0 -> 1):
    // must immediately restore persisted acct1 from ui_preferences without acct2 position leakage!
    const { WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { cookie: sessionCookie, origin: `http://127.0.0.1:${port}` },
    });
    stopCallbacks.push(async () => {
      ws.terminate();
    });

    const firstSnapshot = await new Promise<{
      activeAccountNumber: string;
      optionPositions: Array<{ accountNumber: string }>;
      equityPositions: Array<{ accountNumber: string }>;
    }>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as {
          type: string;
          data: {
            activeAccountNumber: string;
            optionPositions: Array<{ accountNumber: string }>;
            equityPositions: Array<{ accountNumber: string }>;
          };
        };
        if (msg.type === 'SNAPSHOT') {
          resolve(msg.data);
        }
      });
    });

    expect(firstSnapshot.activeAccountNumber).toBe(acct1);
    for (const op of firstSnapshot.optionPositions) {
      expect(op.accountNumber).toBe(acct1);
    }
    for (const ep of firstSnapshot.equityPositions) {
      expect(ep.accountNumber).toBe(acct1);
    }
  });
});
