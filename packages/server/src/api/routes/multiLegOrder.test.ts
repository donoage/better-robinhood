import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeRobinhoodMcpServer, buildExpirations, buildOptionId } from '@better-robinhood/fake-mcp';
import { createApp, SESSION_COOKIE_NAME } from '../createApp.js';
import { InMemoryTokenStore } from '../../auth/tokenStore.js';
import { FakeClock } from '../../clock.js';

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

const tempDirs: string[] = [];
const stopCallbacks: Array<() => Promise<void>> = [];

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

async function setupConnectedApp(fixedNowMs: number) {
  const sim = new FakeRobinhoodMcpServer({
    port: 0,
    nowMs: fixedNowMs,
    devBypassToken: 'rh-dev-sim-bypass-token',
  });
  const simAddr = await sim.start();
  stopCallbacks.push(() => sim.stop());

  const dir = mkdtempSync(join(tmpdir(), 'rh-multileg-test-'));
  tempDirs.push(dir);
  const tokenStore = new InMemoryTokenStore();
  await tokenStore.save({
    accessToken: 'rh-dev-sim-bypass-token',
    refreshToken: 'rh-dev-sim-bypass-refresh',
    expiresAtMs: fixedNowMs + 86_400_000,
    clientId: 'dev-bypass-client',
    redirectUri: 'http://127.0.0.1:41973/oauth/callback',
    issuer: simAddr.baseUrl,
  });

  const clock = new FakeClock(fixedNowMs);
  const ctx = createApp({
    mcpUrl: simAddr.mcpUrl,
    isSimServer: true,
    dbPath: join(dir, 'ledger.sqlite'),
    dataDir: dir,
    tokenStore,
    clock,
    staticDir: null,
    disableBackgroundPolling: true,
    disablePg: true,
    ignoreMarketClosed: true,
    logLevel: 'silent',
  });
  stopCallbacks.push(() => ctx.close());

  const settle = <T>(p: Promise<T>) => settleWithFakeClock(clock, p);
  await settle(ctx.initializeConnection());
  await settle(ctx.refreshAll());

  const bootCode = ctx.getInitialBootCode();
  const bootRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/bootstrap',
    headers: {
      host: '127.0.0.1:41973',
      origin: 'http://127.0.0.1:41973',
      'sec-fetch-site': 'same-origin',
    },
    payload: { code: bootCode },
  });
  expect(bootRes.statusCode).toBe(200);
  const bootBody = bootRes.json() as { csrfToken: string };
  const sessionCookie = bootRes.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
  expect(sessionCookie?.value).toBeTruthy();

  const authHeaders = {
    host: '127.0.0.1:41973',
    origin: 'http://127.0.0.1:41973',
    'sec-fetch-site': 'same-origin',
    cookie: `${SESSION_COOKIE_NAME}=${sessionCookie!.value}`,
    'x-csrf-token': bootBody.csrfToken,
  };

  return { ctx, sim, authHeaders, clock, settle };
}

describe('POST /api/orders/multi-leg', () => {
  const fixedNow = Date.now();

  it('rejects invalid schema payloads with 400', async () => {
    const { ctx, authHeaders } = await setupConnectedApp(fixedNow);
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders/multi-leg',
      headers: authHeaders,
      payload: {
        refId: randomUUID(),
        intent: {
          accountNumber: 'RH-AG-4821',
          symbol: 'SPY',
          direction: 'debit',
          quantity: 1,
          limitPriceSubCents: 10_000,
          legs: [
            {
              optionId: 'only-one-leg',
              symbol: 'SPY',
              strikeSubCents: 5_980_000,
              expirationDate: '2026-12-18',
              optionType: 'call',
              action: 'BTO',
            },
          ],
        },
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('blocks multi-leg submission in READ_ONLY mode, warns non-blockingly on 0DTE, and enforces contract caps in LIVE mode', async () => {
    const { ctx, authHeaders, settle } = await setupConnectedApp(fixedNow);
    const [exp0, exp1] = buildExpirations(fixedNow);
    const long0dte = buildOptionId('SPY', exp0, 598, 'call');
    const short0dte = buildOptionId('SPY', exp0, 602, 'call');

    // 1. Default READ_ONLY blocks
    const roRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders/multi-leg',
      headers: authHeaders,
      payload: {
        refId: randomUUID(),
        intent: {
          accountNumber: 'RH-AG-4821',
          symbol: 'SPY',
          strategy: 'bull_call_spread',
          direction: 'debit',
          quantity: 1,
          limitPriceSubCents: 15_000,
          legs: [
            {
              optionId: long0dte,
              symbol: 'SPY',
              strikeSubCents: 5_980_000,
              expirationDate: exp0,
              optionType: 'call',
              action: 'BTO',
              ratioQuantity: 1,
            },
            {
              optionId: short0dte,
              symbol: 'SPY',
              strikeSubCents: 6_020_000,
              expirationDate: exp0,
              optionType: 'call',
              action: 'STO',
              ratioQuantity: 1,
            },
          ],
        },
      },
    });
    expect(roRes.statusCode).toBe(422);
    expect(JSON.stringify(roRes.json())).toContain('READ_ONLY_MODE');

    // 2. Arm LIVE mode with maxContractsPerOrder = 3
    ctx.ledger.saveRiskPolicy(
      { ...ctx.ledger.getRiskPolicy(), mode: 'LIVE', maxContractsPerOrder: 3, require0dteAck: true },
      Date.now(),
    );

    // 0DTE without ack0dte -> allowed with non-blocking WARN (no checkbox gate)
    const ackRes = await settle(
      ctx.app.inject({
        method: 'POST',
        url: '/api/orders/multi-leg',
        headers: authHeaders,
        payload: {
          refId: randomUUID(),
          intent: {
            accountNumber: 'RH-AG-4821',
            symbol: 'SPY',
            strategy: 'bull_call_spread',
            direction: 'debit',
            quantity: 1,
            limitPriceSubCents: 15_000,
            ack0dte: false,
            legs: [
              {
                optionId: long0dte,
                symbol: 'SPY',
                strikeSubCents: 5_980_000,
                expirationDate: exp0,
                optionType: 'call',
                action: 'BTO',
              },
              {
                optionId: short0dte,
                symbol: 'SPY',
                strikeSubCents: 6_020_000,
                expirationDate: exp0,
                optionType: 'call',
                action: 'STO',
              },
            ],
          },
        },
      }),
    );
    expect(ackRes.statusCode).toBe(201);
    expect(JSON.stringify(ackRes.json())).not.toContain('ZERO_DTE_ACK_REQUIRED');

    // Exceeds maxContractsPerOrder -> blocked
    const long1 = buildOptionId('SPY', exp1, 598, 'call');
    const short1 = buildOptionId('SPY', exp1, 602, 'call');
    const capRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders/multi-leg',
      headers: authHeaders,
      payload: {
        refId: randomUUID(),
        intent: {
          accountNumber: 'RH-AG-4821',
          symbol: 'SPY',
          strategy: 'bull_call_spread',
          direction: 'debit',
          quantity: 5,
          limitPriceSubCents: 5_000,
          legs: [
            {
              optionId: long1,
              symbol: 'SPY',
              strikeSubCents: 5_980_000,
              expirationDate: exp1,
              optionType: 'call',
              action: 'BTO',
            },
            {
              optionId: short1,
              symbol: 'SPY',
              strikeSubCents: 6_020_000,
              expirationDate: exp1,
              optionType: 'call',
              action: 'STO',
            },
          ],
        },
      },
    });
    expect(capRes.statusCode).toBe(422);
    expect(JSON.stringify(capRes.json())).toContain('MAX_CONTRACTS_EXCEEDED');
  });

  it('submits a multi-leg spread order, replays idempotently, and surfaces it in brokerOrders', async () => {
    const { ctx, authHeaders, settle } = await setupConnectedApp(fixedNow);
    ctx.ledger.saveRiskPolicy({ ...ctx.ledger.getRiskPolicy(), mode: 'LIVE' }, Date.now());

    const [, exp1] = buildExpirations(fixedNow);
    const longCall = buildOptionId('SPY', exp1, 598, 'call');
    const shortCall = buildOptionId('SPY', exp1, 602, 'call');
    const refId = randomUUID();

    const payload = {
      refId,
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'SPY',
        strategy: 'bull_call_spread',
        direction: 'debit',
        quantity: 2,
        limitPriceSubCents: 2_500, // $0.25 passive limit -> working order
        timeInForce: 'gfd',
        legs: [
          {
            optionId: longCall,
            symbol: 'SPY',
            strikeSubCents: 5_980_000,
            expirationDate: exp1,
            optionType: 'call',
            action: 'BTO',
            ratioQuantity: 1,
          },
          {
            optionId: shortCall,
            symbol: 'SPY',
            strikeSubCents: 6_020_000,
            expirationDate: exp1,
            optionType: 'call',
            action: 'STO',
            ratioQuantity: 1,
          },
        ],
      },
    };

    const submitRes = await settle(
      ctx.app.inject({
        method: 'POST',
        url: '/api/orders/multi-leg',
        headers: authHeaders,
        payload,
      }),
    );
    expect(submitRes.statusCode).toBe(201);
    const body = submitRes.json() as {
      ok: boolean;
      idempotentReplay: boolean;
      order: { brokerOrderId: string; state: string };
      brokerOrder: { brokerOrderId: string; isMultiLeg: boolean; legs: unknown[] };
    };
    expect(body.ok).toBe(true);
    expect(body.idempotentReplay).toBe(false);
    expect(body.order.state).toBe('ACCEPTED_WORKING');
    expect(body.brokerOrder.isMultiLeg).toBe(true);
    expect(body.brokerOrder.legs).toHaveLength(2);

    // Idempotent replay returns 200 with same order
    const replayRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders/multi-leg',
      headers: authHeaders,
      payload,
    });
    expect(replayRes.statusCode).toBe(200);
    const replayBody = replayRes.json() as { idempotentReplay: boolean; order: { brokerOrderId: string } };
    expect(replayBody.idempotentReplay).toBe(true);
    expect(replayBody.order.brokerOrderId).toBe(body.order.brokerOrderId);

    // Refresh snapshot and verify brokerOrders contains the new multi-leg order
    const snap = await settle(ctx.refreshAll());
    const found = snap.brokerOrders.find((o) => o.brokerOrderId === body.brokerOrder.brokerOrderId);
    expect(found).toBeDefined();
    expect(found?.isMultiLeg).toBe(true);
    expect(found?.legs).toHaveLength(2);
  });

  it('blocks crossed leg quotes, refreshes stale legs pre-submit, blocks frozen legs, and reports true max leg quoteAgeMs', async () => {
    const { ctx, authHeaders, clock, settle } = await setupConnectedApp(fixedNow);
    ctx.ledger.saveRiskPolicy(
      { ...ctx.ledger.getRiskPolicy(), mode: 'LIVE', staleQuoteWarningMs: 5_000, frozenQuoteBlockMs: 15_000 },
      clock.now(),
    );

    const [, exp1] = buildExpirations(fixedNow);
    const longCall = buildOptionId('SPY', exp1, 598, 'call');
    const shortCall = buildOptionId('SPY', exp1, 602, 'call');

    const baseIntent = {
      accountNumber: 'RH-AG-4821',
      symbol: 'SPY',
      strategy: 'bull_call_spread' as const,
      direction: 'debit' as const,
      quantity: 1,
      limitPriceSubCents: 15_000,
      timeInForce: 'gfd' as const,
      marketHours: 'regular_hours' as const,
      legs: [
        {
          optionId: longCall,
          symbol: 'SPY',
          strikeSubCents: 5_980_000,
          expirationDate: exp1,
          optionType: 'call' as const,
          action: 'BTO' as const,
          ratioQuantity: 1,
        },
        {
          optionId: shortCall,
          symbol: 'SPY',
          strikeSubCents: 6_020_000,
          expirationDate: exp1,
          optionType: 'call' as const,
          action: 'STO' as const,
          ratioQuantity: 1,
        },
      ],
    };

    const internalExec = ctx.executionEngine as unknown as {
      stateProvider: {
        getQuote: (id: string) => Record<string, unknown> | null;
        upsertQuote: (q: Record<string, unknown>) => void;
      };
      mcpClient: {
        getOptionQuotes: (ids: string[], lane: unknown, hints?: unknown) => Promise<Map<string, Record<string, unknown>>>;
      };
    };

    // 1. No leg quotes cached -> quoteAgeMs is -1
    const noQuoteEval = ctx.executionEngine.evaluateMultiLegGuards(baseIntent, undefined, clock.now());
    expect(noQuoteEval.quoteAgeMs).toBe(-1);

    // 2. Seed fresh quotes with one leg crossed -> blocks with CROSSED_QUOTE and reports true max leg quoteAgeMs
    const now0 = clock.now();
    const makeLegQuote = (optionId: string, strikeSubCents: number, bidSubCents: number, askSubCents: number, quoteAsOfMs: number) => ({
      optionId,
      chainId: 'chain-spy',
      symbol: 'SPY',
      expirationDate: exp1,
      strikeSubCents,
      optionType: 'call',
      multiplier: 100,
      minTicks: { belowTickSubCents: 100, aboveTickSubCents: 500, cutoffPriceSubCents: 30_000 },
      bidSubCents,
      askSubCents,
      markSubCents: Math.round((bidSubCents + askSubCents) / 2),
      lastTradeSubCents: Math.round((bidSubCents + askSubCents) / 2),
      bidSize: 10,
      askSize: 10,
      highFillRateBuySubCents: null,
      highFillRateSellSubCents: null,
      quoteAsOfMs,
      quoteUpdatedAtMs: quoteAsOfMs,
    });

    internalExec.stateProvider.upsertQuote(makeLegQuote(longCall, 5_980_000, 35_000, 36_000, now0 - 1_000));
    internalExec.stateProvider.upsertQuote(makeLegQuote(shortCall, 6_020_000, 22_000, 20_000, now0 - 2_500)); // crossed!

    const crossedEval = ctx.executionEngine.evaluateMultiLegGuards(baseIntent, undefined, now0);
    expect(crossedEval.allowed).toBe(false);
    expect(crossedEval.checks.some((c) => c.code === 'CROSSED_QUOTE' && !c.allowed)).toBe(true);
    expect(crossedEval.quoteAgeMs).toBe(2_500);

    // 3. Seed valid non-crossed quotes at now0, then advance FakeClock by 20s so both legs become frozen,
    //    and force getOptionQuotes failure -> pre-submit refresh attempted, then blocked with QUOTE_FROZEN
    internalExec.stateProvider.upsertQuote(makeLegQuote(longCall, 5_980_000, 35_000, 36_000, now0));
    internalExec.stateProvider.upsertQuote(makeLegQuote(shortCall, 6_020_000, 19_000, 21_000, now0));
    await clock.advance(20_000);

    const origGetOptionQuotes = internalExec.mcpClient.getOptionQuotes.bind(internalExec.mcpClient);
    let refreshBatches: string[][] = [];
    internalExec.mcpClient.getOptionQuotes = async (ids) => {
      refreshBatches.push([...ids]);
      throw new Error('transient MCP timeout');
    };

    const frozenRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders/multi-leg',
      headers: authHeaders,
      payload: { refId: randomUUID(), intent: baseIntent },
    });
    expect(frozenRes.statusCode).toBe(422);
    expect(refreshBatches).toEqual([[longCall, shortCall]]);
    const frozenBody = frozenRes.json() as { details?: { quoteAgeMs?: number; checks?: Array<{ code: string }> } };
    expect(JSON.stringify(frozenBody)).toContain('QUOTE_FROZEN');

    // 4. Restore live refresh -> pre-submit 1-call batch refresh updates stale legs and allows submission with fresh quoteAgeMs
    refreshBatches = [];
    internalExec.mcpClient.getOptionQuotes = async (ids, lane, hints) => {
      refreshBatches.push([...ids]);
      return origGetOptionQuotes(ids, lane, hints);
    };
    const okRes = await settle(
      ctx.app.inject({
        method: 'POST',
        url: '/api/orders/multi-leg',
        headers: authHeaders,
        payload: { refId: randomUUID(), intent: baseIntent },
      }),
    );
    expect(okRes.statusCode).toBe(201);
    expect(refreshBatches).toEqual([[longCall, shortCall]]);
    const okBody = okRes.json() as { evaluation: { quoteAgeMs: number } };
    expect(okBody.evaluation.quoteAgeMs).toBeGreaterThanOrEqual(0);
    expect(okBody.evaluation.quoteAgeMs).toBeLessThan(5_000);
  });
});
