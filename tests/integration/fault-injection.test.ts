import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeRobinhoodMcpServer } from '@better-robinhood/fake-mcp';
import {
  FakeClock,
  InMemoryTokenStore,
  RequestLane,
  SqliteLedger,
  computeIntentPayloadHash,
  createApp,
  type CockpitAppContext,
} from '@better-robinhood/server';
import { stepPriceByTicks, type LocalOrderRecord, type SingleLegOrderIntent } from '@better-robinhood/shared';
import { afterEach, describe, expect, it } from 'vitest';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Deterministically drives a FakeClock while real loopback HTTP I/O settles,
 * using zero real-time sleeps (only FakeClock virtual advances + setImmediate I/O yields).
 */
async function settleWithFakeClock<T>(
  clock: FakeClock,
  promise: Promise<T>,
  stepMs = 50,
  maxWallMs = 15_000,
): Promise<T> {
  let settled = false;
  let value!: T;
  let error: unknown;
  let failed = false;

  promise.then(
    (v) => {
      value = v;
      settled = true;
    },
    (e) => {
      error = e;
      failed = true;
      settled = true;
    },
  );

  const deadlineMs = performance.now() + maxWallMs;
  while (!settled) {
    if (clock.pendingCount() > 0) {
      await clock.advance(stepMs);
    } else {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (!settled && performance.now() > deadlineMs) {
      throw new Error(`settleWithFakeClock exceeded ${maxWallMs}ms wall-clock budget`);
    }
  }

  if (failed) throw error;
  return value;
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

interface TestHarness {
  sim: FakeRobinhoodMcpServer;
  ctx: CockpitAppContext;
  clock: FakeClock;
  dbPath: string;
  baseUrl: string;
  mcpUrl: string;
  authHeaders: Record<string, string>;
  activeAccountNumber: string;
}

async function bootLiveHarness(opts?: {
  dbPath?: string;
  fetchFn?: typeof fetch;
}): Promise<TestHarness> {
  const nowMs = Date.now();
  const clock = new FakeClock(nowMs);
  const devBypassToken = 'fault-test-sim-token';

  const sim = new FakeRobinhoodMcpServer({
    host: '127.0.0.1',
    port: 0,
    nowMs,
    devBypassToken,
  });
  const simAddr = await sim.start();
  stopCallbacks.push(() => sim.stop());

  let dbPath = opts?.dbPath;
  if (!dbPath) {
    const dir = mkdtempSync(join(tmpdir(), 'rh-fault-int-'));
    tempDirs.push(dir);
    dbPath = join(dir, 'cockpit.sqlite');
  }

  const tokenStore = new InMemoryTokenStore({
    accessToken: devBypassToken,
    refreshToken: null,
    expiresAtMs: nowMs + 86_400_000,
    clientId: 'fault-test-client',
    redirectUri: 'http://127.0.0.1:41973/oauth/callback',
    issuer: simAddr.baseUrl,
  });

  const ctx = createApp({
    host: '127.0.0.1',
    port: 0,
    mcpUrl: simAddr.mcpUrl,
    isSimServer: true,
    dbPath,
    tokenStore,
    clock,
    fetchFn: opts?.fetchFn,
    staticDir: null,
    disableBackgroundPolling: true,
    ignoreMarketClosed: true,
    logLevel: 'silent',
  });
  // Push ctx.close AFTER sim.stop so LIFO cleanup closes ctx before stopping sim
  stopCallbacks.push(() => ctx.close());

  const bound = await ctx.listen(0);
  await settleWithFakeClock(clock, ctx.initializeConnection());

  // Bootstrap session cookie + CSRF token against the real bound port
  const bootCode = ctx.getInitialBootCode();
  const bootRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/bootstrap',
    headers: { host: `127.0.0.1:${bound.port}` },
    payload: { code: bootCode },
  });
  expect(bootRes.statusCode).toBe(200);
  const bootJson = bootRes.json() as { authenticated: boolean; csrfToken: string };
  const setCookie = bootRes.headers['set-cookie'];
  const cookieStr = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie);
  const sessionCookie = cookieStr.split(';')[0]!;

  const authHeaders: Record<string, string> = {
    host: `127.0.0.1:${bound.port}`,
    cookie: sessionCookie,
    'x-csrf-token': bootJson.csrfToken,
  };

  // Switch policy to LIVE mode
  const liveRes = await ctx.app.inject({
    method: 'PATCH',
    url: '/api/v1/policy',
    headers: authHeaders,
    payload: { mode: 'LIVE' },
  });
  expect(liveRes.statusCode).toBe(200);

  // Refill totalBucket burst cleanly while keeping initial quotes fresh (< 5s stale threshold)
  await clock.advance(1_700);

  const snap = ctx.buildSnapshot();
  expect(snap.transportState).toBe('READY');
  expect(snap.activeAccountNumber).toBeTruthy();

  return {
    sim,
    ctx,
    clock,
    dbPath,
    baseUrl: bound.url,
    mcpUrl: simAddr.mcpUrl,
    authHeaders,
    activeAccountNumber: snap.activeAccountNumber!,
  };
}

function buildRestingBtoCallIntent(ctx: CockpitAppContext, accountNumber: string): SingleLegOrderIntent {
  const snap = ctx.buildSnapshot();
  const chain = snap.activeChain!;
  const callQuote = chain.strikes.find(
    (s) => s.call !== null && s.call.bidSubCents > 0 && s.call.askSubCents > s.call.bidSubCents,
  )!.call!;

  return {
    accountNumber,
    optionId: callQuote.optionId,
    symbol: callQuote.symbol,
    strikeSubCents: callQuote.strikeSubCents,
    expirationDate: callQuote.expirationDate,
    optionType: callQuote.optionType,
    action: 'BTO',
    quantity: 1,
    // Rest at BID (below ASK) so broker keeps it as confirmed working instead of immediately crossing
    limitPriceSubCents: callQuote.bidSubCents,
    timeInForce: 'gfd',
    marketHours: 'regular_hours',
    skipBrokerReview: true,
    ack0dte: true,
    ackWideSpread: true,
    ackCollarOverride: false,
  };
}

function parseRpcToolCallName(init?: RequestInit): string | null {
  if (typeof init?.body !== 'string') return null;
  try {
    const parsed = JSON.parse(init.body) as { method?: unknown; params?: { name?: unknown } };
    if (parsed.method === 'tools/call' && typeof parsed.params?.name === 'string') {
      return parsed.params.name;
    }
  } catch {
    // ignore non-JSON bodies
  }
  return null;
}

describe('Fault-Injection & Execution Resilience Integration Suite', () => {
  it('1. ACCEPT_THEN_DROP reconciles once without retry, enforces hard contract lock while RECONCILING, and recovers SUBMITTING rows on startup crash recovery', async () => {
    let holdNextGetOrders = false;
    const reconcileEntered = createDeferred<void>();
    const releaseReconcile = createDeferred<void>();

    const gatedFetch: typeof fetch = async (input, init) => {
      const toolName = parseRpcToolCallName(init);
      if (holdNextGetOrders && toolName === 'get_option_orders') {
        holdNextGetOrders = false;
        reconcileEntered.resolve();
        await releaseReconcile.promise;
      }
      return globalThis.fetch(input, init);
    };

    const { sim, ctx, clock, dbPath, authHeaders, activeAccountNumber } = await bootLiveHarness({
      fetchFn: gatedFetch,
    });

    const initialBrokerOrders = sim.getSeedBrokerState().orders.size;
    const intent = buildRestingBtoCallIntent(ctx, activeAccountNumber);
    const refId = randomUUID();

    sim.clearCallLog();
    sim.injectNextCallFault('place_option_order', { type: 'ACCEPT_THEN_DROP', mode: 'http_502' });
    holdNextGetOrders = true;

    // Fire order submission — broker accepts & books it, then drops HTTP 502; reconcile pauses on gate
    const submit1Promise = ctx.app.inject({
      method: 'POST',
      url: '/api/v1/orders/submit',
      headers: authHeaders,
      payload: { refId, intent },
    });

    await settleWithFakeClock(clock, reconcileEntered.promise);

    // Order MUST be in RECONCILING state in SQLite and booked exactly once at broker
    const midOrder = ctx.ledger.findOrderByRefId(refId);
    expect(midOrder?.state).toBe('RECONCILING');
    expect(sim.getCallLog().filter((c) => c.toolName === 'place_option_order')).toHaveLength(1);
    expect(sim.getSeedBrokerState().orders.size).toBe(initialBrokerOrders + 1);

    // Hard contract lock check: a second order on the SAME optionId MUST be blocked (422 CONTRACT_LOCKED)
    const concurrentBlocked = await settleWithFakeClock(
      clock,
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: { refId: randomUUID(), intent },
      }),
    );
    expect(concurrentBlocked.statusCode).toBe(422);
    const blockedJson = concurrentBlocked.json() as {
      code: string;
      evaluation: { checks: Array<{ code: string; severity: string }> };
    };
    expect(blockedJson.code).toBe('GUARD_REJECTED');
    expect(blockedJson.evaluation.checks.some((c) => c.code === 'CONTRACT_LOCKED' && c.severity === 'BLOCK')).toBe(
      true,
    );
    // Still NEVER retried place_option_order!
    expect(sim.getCallLog().filter((c) => c.toolName === 'place_option_order')).toHaveLength(1);

    // Release reconcile gate and let first submit finish reconciling to broker state
    releaseReconcile.resolve();
    const submit1Res = await settleWithFakeClock(clock, submit1Promise);
    expect(submit1Res.statusCode).toBe(201);
    const submit1Json = submit1Res.json() as { order: LocalOrderRecord; idempotentReplay: boolean };
    expect(submit1Json.idempotentReplay).toBe(false);
    expect(submit1Json.order.state).toBe('ACCEPTED_WORKING');
    expect(submit1Json.order.brokerOrderId).toBeTruthy();

    // Verify broker saw EXACTLY ONE place_option_order call and EXACTLY ONE new order
    const placeCalls = sim.getCallLog().filter((c) => c.toolName === 'place_option_order');
    expect(placeCalls).toHaveLength(1);
    expect(placeCalls[0]?.faultApplied).toBe('ACCEPT_THEN_DROP');
    expect(sim.getSeedBrokerState().orders.size).toBe(initialBrokerOrders + 1);

    // --- Part 2: Mid-flight Crash Recovery (`SUBMITTING` row -> fresh createApp -> reconcileOnStartup) ---
    // Close first BFF cleanly while keeping the same SQLite file + same FakeRobinhoodMcpServer running
    await ctx.close();
    // Remove ctx.close from stopCallbacks since we already closed it
    stopCallbacks.pop();

    const seedWorkingOrder = sim.getSeedBrokerState().orders.get('ord-sim-0002')!;
    expect(seedWorkingOrder).toBeDefined();
    const seedLeg = seedWorkingOrder.legs[0]!;

    const crashBookedId = randomUUID();
    const crashLostId = randomUUID();
    const crashLostRefId = randomUUID();
    const crashNow = clock.now();

    const rawLedger = new SqliteLedger(dbPath);
    try {
      // Simulated crash #1: order reached broker (`ord-sim-0002` with matching refId) before process died
      rawLedger.insertOrder({
        id: crashBookedId,
        refId: seedWorkingOrder.refId,
        payloadHash: computeIntentPayloadHash({
          accountNumber: seedWorkingOrder.accountNumber,
          optionId: seedLeg.optionId,
          symbol: seedLeg.symbol,
          strikeSubCents: seedLeg.strikeSubCents,
          expirationDate: seedLeg.expirationDate,
          optionType: seedLeg.optionType,
          action: 'BTO',
          quantity: seedWorkingOrder.quantity,
          limitPriceSubCents: seedWorkingOrder.limitPriceSubCents,
          timeInForce: 'gfd',
          marketHours: 'regular_hours',
          skipBrokerReview: true,
          ack0dte: true,
          ackWideSpread: true,
          ackCollarOverride: false,
        }),
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: seedWorkingOrder.accountNumber,
        optionId: seedLeg.optionId,
        contractLabel: `${seedLeg.symbol} ${seedLeg.expirationDate} $${seedLeg.strikeSubCents / 10_000}C`,
        action: 'BTO',
        side: 'buy',
        positionEffect: 'open',
        quantity: seedWorkingOrder.quantity,
        filledQuantity: 0,
        limitPriceSubCents: seedWorkingOrder.limitPriceSubCents,
        multiplier: 100,
        state: 'SUBMITTING',
        rejectReason: null,
        createdAtMs: crashNow,
        updatedAtMs: crashNow,
      });

      // Simulated crash #2: order died before ever reaching broker -> should expire cleanly to NOT_FOUND_EXPIRED
      rawLedger.insertOrder({
        id: crashLostId,
        refId: crashLostRefId,
        payloadHash: 'lost-crash-hash',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: activeAccountNumber,
        optionId: intent.optionId,
        contractLabel: 'SPY Crash Test',
        action: 'BTO',
        side: 'buy',
        positionEffect: 'open',
        quantity: 1,
        filledQuantity: 0,
        limitPriceSubCents: intent.limitPriceSubCents,
        multiplier: 100,
        state: 'SUBMITTING',
        rejectReason: null,
        createdAtMs: crashNow,
        updatedAtMs: crashNow,
      });
      // Simulated crash #3: stale RUNNING FLATTEN saga left behind across restart must abort cleanly on startup
      rawLedger.insertSaga({
        id: 'crash-stale-flatten-saga',
        sagaType: 'FLATTEN',
        accountNumber: activeAccountNumber,
        optionId: intent.optionId,
        state: 'RUNNING',
        context: { aggressionTicks: 1 },
        createdAtMs: crashNow,
        updatedAtMs: crashNow,
      });
    } finally {
      rawLedger.close();
    }

    sim.clearCallLog();
    const clock2 = new FakeClock(crashNow + 500);
    const tokenStore2 = new InMemoryTokenStore({
      accessToken: 'fault-test-sim-token',
      refreshToken: null,
      expiresAtMs: crashNow + 86_400_000,
      clientId: 'fault-test-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: sim.getBaseUrl(),
    });

    const ctx2 = createApp({
      host: '127.0.0.1',
      port: 0,
      mcpUrl: sim.getMcpUrl(),
      isSimServer: true,
      dbPath,
      tokenStore: tokenStore2,
      clock: clock2,
      staticDir: null,
      disableBackgroundPolling: true,
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    stopCallbacks.push(() => ctx2.close());

    await settleWithFakeClock(clock2, ctx2.mcpClient.connect());
    await settleWithFakeClock(clock2, ctx2.executionEngine.reconcileOnStartup());

    const recoveredBooked = ctx2.ledger.findOrderById(crashBookedId);
    expect(recoveredBooked?.state).toBe('ACCEPTED_WORKING');
    expect(recoveredBooked?.brokerOrderId).toBe('ord-sim-0002');

    const recoveredLost = ctx2.ledger.findOrderById(crashLostId);
    expect(recoveredLost?.state).toBe('NOT_FOUND_EXPIRED');
    expect(recoveredLost?.brokerOrderId).toBeNull();

    // Verify audit trail proves SUBMITTING -> RECONCILING -> reconciled/expired and stale RUNNING sagas abort cleanly
    expect(ctx2.ledger.hasRunningSaga(intent.optionId)).toBe(false);
    expect(ctx2.ledger.getSaga('crash-stale-flatten-saga')?.state).toBe('ABORTED');
    const auditTypes = ctx2.ledger.listAuditEvents(50).map((e) => e.eventType);
    expect(auditTypes).toContain('STARTUP_RECOVERY_SAGA_ABORTED');
    expect(auditTypes).toContain('STARTUP_RECOVERY_RECONCILING');
    expect(auditTypes).toContain('ORDER_RECONCILED');
    expect(auditTypes).toContain('ORDER_NOT_FOUND_EXPIRED');
    expect(sim.getCallLog().filter((c) => c.toolName === 'place_option_order')).toHaveLength(0);
  });

  it('2. DROP_BEFORE_ACCEPT reconciles to NOT_FOUND_EXPIRED without blind retry', async () => {
    const { sim, ctx, clock, authHeaders, activeAccountNumber } = await bootLiveHarness();

    const initialBrokerOrders = sim.getSeedBrokerState().orders.size;
    const intent = buildRestingBtoCallIntent(ctx, activeAccountNumber);
    const refId = randomUUID();

    sim.clearCallLog();
    sim.injectNextCallFault('place_option_order', { type: 'DROP_BEFORE_ACCEPT', mode: 'http_502' });

    const submitRes = await settleWithFakeClock(
      clock,
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/submit',
        headers: authHeaders,
        payload: { refId, intent },
      }),
    );

    expect(submitRes.statusCode).toBe(201);
    const body = submitRes.json() as { order: LocalOrderRecord };
    expect(body.order.state).toBe('NOT_FOUND_EXPIRED');
    expect(body.order.brokerOrderId).toBeNull();

    // place_option_order MUST have been called ONLY ONCE (never blindly retried!)
    const placeCalls = sim.getCallLog().filter((c) => c.toolName === 'place_option_order');
    expect(placeCalls).toHaveLength(1);
    expect(placeCalls[0]?.faultApplied).toBe('DROP_BEFORE_ACCEPT');

    // Reconciler polled get_option_orders 3 times before expiring
    const orderPolls = sim.getCallLog().filter((c) => c.toolName === 'get_option_orders');
    expect(orderPolls.length).toBe(3);

    // Fake broker MUST have zero newly created orders
    expect(sim.getSeedBrokerState().orders.size).toBe(initialBrokerOrders);

    // SQLite ledger persisted NOT_FOUND_EXPIRED + audit events
    const stored = ctx.ledger.findOrderByRefId(refId);
    expect(stored?.state).toBe('NOT_FOUND_EXPIRED');
    const eventTypes = ctx.ledger.listAuditEvents(20).map((e) => e.eventType);
    expect(eventTypes).toContain('ORDER_RECONCILING');
    expect(eventTypes).toContain('ORDER_NOT_FOUND_EXPIRED');
  });

  it('3. CANCEL_ALL preempts in-flight ReplaceSaga via CancelEpoch and NEVER submits replacement order', async () => {
    let armedWalkGate = false;
    let sawWalkCancel = false;
    let waitingForCancelAll = false;
    const walkMidSaga = createDeferred<void>();
    const cancelAllStarted = createDeferred<void>();
    const releaseWalkPoll = createDeferred<void>();

    const gatedFetch: typeof fetch = async (input, init) => {
      const toolName = parseRpcToolCallName(init);
      if (waitingForCancelAll && toolName === 'cancel_option_order') {
        waitingForCancelAll = false;
        cancelAllStarted.resolve();
      }
      if (armedWalkGate && toolName === 'cancel_option_order') {
        sawWalkCancel = true;
      } else if (
        armedWalkGate &&
        sawWalkCancel &&
        (toolName === 'get_option_orders' || toolName === 'get_option_positions')
      ) {
        // Hold ReplaceSaga's post-cancel step AFTER executing the HTTP call so CANCEL_ALL preempts it mid-saga
        armedWalkGate = false;
        const response = await globalThis.fetch(input, init);
        walkMidSaga.resolve();
        await releaseWalkPoll.promise;
        return response;
      }
      return globalThis.fetch(input, init);
    };

    const { sim, ctx, clock, authHeaders, activeAccountNumber } = await bootLiveHarness({
      fetchFn: gatedFetch,
    });

    const targetOrder = ctx
      .buildSnapshot()
      .brokerOrders.find((o) => o.brokerOrderId === 'ord-sim-0001')!;
    expect(targetOrder).toBeDefined();
    const targetOptionId = targetOrder.legs[0]!.optionId;
    const spyPos = ctx.buildSnapshot().optionPositions.find((p) => p.optionId === targetOptionId)!;

    // Load SPY's weekly expiration into activeChain so quoteCache carries SPY's penny minTicks
    // (Note: without loading this expiration, createApp.ts:760 + executionEngine.ts:449 fall back to
    // STANDARD_MIN_TICKS for held positions — reported separately as a real server bug.)
    const selectChainRes = await settleWithFakeClock(
      clock,
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/chain/select',
        headers: authHeaders,
        payload: { symbol: 'SPY', expiration: spyPos.expirationDate },
      }),
    );
    expect(selectChainRes.statusCode).toBe(200);
    await clock.advance(1_700);

    const newLimitPriceSubCents = stepPriceByTicks(targetOrder.limitPriceSubCents, -1, spyPos.minTicks);

    sim.clearCallLog();
    armedWalkGate = true;

    // Launch walkOrder (ReplaceSaga) — pauses cleanly mid-saga right before replacement submission
    const walkPromise = ctx.app.inject({
      method: 'POST',
      url: '/api/v1/orders/walk',
      headers: authHeaders,
      payload: {
        brokerOrderId: targetOrder.brokerOrderId,
        newLimitPriceSubCents,
        ackCollarOverride: false,
      },
    });
    // Fail fast if walkPromise settles early instead of reaching the mid-saga poll gate
    walkPromise.then(
      (earlyRes) => {
        if (armedWalkGate) {
          walkMidSaga.reject(
            new Error(
              `walkOrder settled before mid-saga gate (status=${earlyRes.statusCode}): ${earlyRes.body}`,
            ),
          );
        }
      },
      (err) => walkMidSaga.reject(err),
    );

    await settleWithFakeClock(clock, walkMidSaga.promise);

    // Concurrently fire CANCEL_ALL — immediately bumps global CancelEpoch & aborts ReplaceSaga's controller
    waitingForCancelAll = true;
    const cancelAllPromise = ctx.app.inject({
      method: 'POST',
      url: '/api/v1/orders/cancel-all',
      headers: authHeaders,
      payload: { accountNumber: activeAccountNumber },
    });

    // Wait until CANCEL_ALL has bumped CancelEpoch and dispatched cancel_option_order on the wire,
    // then release the held get_option_orders response (shared via RateGovernor single-flight coalescing)
    await settleWithFakeClock(clock, cancelAllStarted.promise);
    releaseWalkPoll.resolve();

    const [cancelAllRes, walkRes] = await settleWithFakeClock(
      clock,
      Promise.all([cancelAllPromise, walkPromise]),
    );
    expect(cancelAllRes.statusCode).toBe(200);
    expect(walkRes.statusCode).toBe(200);
    const walkJson = walkRes.json() as { ok: boolean; aborted: boolean; sagaId: string; reason?: string };
    expect(walkJson.aborted).toBe(true);
    expect(walkJson.ok).toBe(false);

    // ZERO replacement orders placed!
    expect(sim.getCallLog().filter((c) => c.toolName === 'place_option_order')).toHaveLength(0);

    // Saga persisted as ABORTED and audit trail captured SAGA_REPLACE_ABORTED + ORDER_CANCEL_ALL
    expect(ctx.ledger.getSaga(walkJson.sagaId)?.state).toBe('ABORTED');
    const auditTypes = ctx.ledger.listAuditEvents(30).map((e) => e.eventType);
    expect(auditTypes).toContain('SAGA_REPLACE_ABORTED');
    expect(auditTypes).toContain('ORDER_CANCEL_ALL');

    // Zero working orders left open on broker
    const remainingOpen = Array.from(sim.getSeedBrokerState().orders.values()).filter(
      (o) => o.state === 'queued' || o.state === 'confirmed' || o.state === 'partially_filled',
    );
    expect(remainingOpen).toHaveLength(0);
  });

  it('4. FlattenSaga converges across PARTIAL_FILL_ON_CANCEL + 2-read position lag (Long STC) and flattens Short NVDA 140P via BTC', async () => {
    const { sim, ctx, clock, authHeaders, activeAccountNumber } = await bootLiveHarness();

    // --- Part A: Long SPY 600C (qty 5, working STC 2x `ord-sim-0001`) with 1 partial fill on cancel + 2 lagged reads ---
    const spyPos = ctx
      .buildSnapshot()
      .optionPositions.find((p) => p.symbol === 'SPY' && p.positionType === 'long')!;
    expect(spyPos).toBeDefined();
    expect(spyPos.quantity).toBe(5);

    const spyWorkingOrder = ctx
      .buildSnapshot()
      .brokerOrders.find((o) => o.brokerOrderId === 'ord-sim-0001')!;
    expect(spyWorkingOrder).toBeDefined();

    // Inject 1 contract partial fill during cancel + 2 stale position ledger reads
    sim.setPartialFillOnCancel(spyWorkingOrder.brokerOrderId, 1, 2);
    sim.clearCallLog();

    const flattenLongRes = await settleWithFakeClock(
      clock,
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/flatten',
        headers: authHeaders,
        payload: {
          accountNumber: activeAccountNumber,
          optionId: spyPos.optionId,
          aggressionTicks: 1,
        },
      }),
    );

    expect(flattenLongRes.statusCode).toBe(200);
    const flattenLongJson = flattenLongRes.json() as {
      ok: boolean;
      alreadyFlat: boolean;
      haltedForManual: boolean;
      qtyClosed: number;
      order?: LocalOrderRecord;
    };
    expect(flattenLongJson.ok).toBe(true);
    expect(flattenLongJson.alreadyFlat).toBe(false);
    expect(flattenLongJson.haltedForManual).toBe(false);
    // 5 initial - 1 partial fill on cancel = EXACTLY 4 remaining closed (zero insufficient-contract error, zero flip!)
    expect(flattenLongJson.qtyClosed).toBe(4);
    expect(flattenLongJson.order?.action).toBe('STC');
    expect(flattenLongJson.order?.side).toBe('sell');
    expect(flattenLongJson.order?.positionEffect).toBe('close');
    expect(flattenLongJson.order?.quantity).toBe(4);
    expect(flattenLongJson.order?.state).toBe('FILLED');

    // Verify convergence waited past the 2 lagged reads (1 pre-cancel + 3 convergence reads >= 4 calls)
    const posReads = sim.getCallLog().filter((c) => c.toolName === 'get_option_positions');
    expect(posReads.length).toBeGreaterThanOrEqual(4);

    // Verify broker SPY 600C position is completely flat (0 contracts, not flipped short!)
    const brokerSpyAfter = sim
      .getSeedBrokerState()
      .optionPositions.get(`${activeAccountNumber}:${spyPos.optionId}`);
    expect(brokerSpyAfter).toBeUndefined();

    // --- Part B: Short NVDA 140P (positionType: 'short', qty 3) -> places BTC (buy + close) and flattens to 0 ---
    await clock.advance(2_000);
    sim.clearCallLog();

    const nvdaShortPos = ctx
      .buildSnapshot()
      .optionPositions.find((p) => p.symbol === 'NVDA' && p.positionType === 'short')!;
    expect(nvdaShortPos).toBeDefined();
    expect(nvdaShortPos.quantity).toBe(3);

    const flattenShortRes = await settleWithFakeClock(
      clock,
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/flatten',
        headers: authHeaders,
        payload: {
          accountNumber: activeAccountNumber,
          optionId: nvdaShortPos.optionId,
          aggressionTicks: 1,
        },
      }),
    );

    expect(flattenShortRes.statusCode).toBe(200);
    const flattenShortJson = flattenShortRes.json() as {
      ok: boolean;
      alreadyFlat: boolean;
      haltedForManual: boolean;
      qtyClosed: number;
      order?: LocalOrderRecord;
    };
    expect(flattenShortJson.ok).toBe(true);
    expect(flattenShortJson.haltedForManual).toBe(false);
    expect(flattenShortJson.qtyClosed).toBe(3);
    expect(flattenShortJson.order?.action).toBe('BTC');
    expect(flattenShortJson.order?.side).toBe('buy');
    expect(flattenShortJson.order?.positionEffect).toBe('close');
    expect(flattenShortJson.order?.quantity).toBe(3);
    expect(flattenShortJson.order?.state).toBe('FILLED');

    // Verify wire call used buy + close for exact qty 3
    const btcWireCalls = sim
      .getCallLog()
      .filter((c) => c.toolName === 'place_option_order' && c.args['option_id'] === nvdaShortPos.optionId);
    expect(btcWireCalls).toHaveLength(1);
    expect(btcWireCalls[0]?.args['side']).toBe('buy');
    expect(btcWireCalls[0]?.args['position_effect']).toBe('close');
    expect(btcWireCalls[0]?.args['quantity']).toBe(3);

    // Verify broker NVDA 140P short position flattened to 0
    const brokerNvdaAfter = sim
      .getSeedBrokerState()
      .optionPositions.get(`${activeAccountNumber}:${nvdaShortPos.optionId}`);
    expect(brokerNvdaAfter).toBeUndefined();
  });

  it('5. RATE_LIMIT_MCP_IS_ERROR pauses background polling while Lane 0 retries idempotent cancel and succeeds', async () => {
    const { sim, ctx, clock, authHeaders } = await bootLiveHarness();

    sim.clearCallLog();
    sim.injectNextCallFault('cancel_option_order', {
      type: 'RATE_LIMIT_MCP_IS_ERROR',
      retryAfterSeconds: 5,
    });

    const cancelRes = await settleWithFakeClock(
      clock,
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/orders/cancel',
        headers: authHeaders,
        payload: { brokerOrderId: 'ord-sim-0002' },
      }),
    );

    expect(cancelRes.statusCode).toBe(200);
    const cancelJson = cancelRes.json() as { ok: boolean; brokerOrderId: string };
    expect(cancelJson.ok).toBe(true);
    expect(cancelJson.brokerOrderId).toBe('ord-sim-0002');

    // Verify cancel_option_order was attempted twice: first hit RATE_LIMIT_MCP_IS_ERROR, second succeeded
    const cancelCalls = sim.getCallLog().filter((c) => c.toolName === 'cancel_option_order');
    expect(cancelCalls).toHaveLength(2);
    expect(cancelCalls[0]?.faultApplied).toBe('RATE_LIMIT_MCP_IS_ERROR');
    expect(cancelCalls[1]?.faultApplied).toBeNull();
    expect(sim.getSeedBrokerState().orders.get('ord-sim-0002')?.state).toBe('cancelled');

    // Background polling MUST be in cooldown (`rateLimitedUntilMs !== null`)
    const snap = ctx.buildSnapshot();
    expect(snap.rateLimitedUntilMs).not.toBeNull();
    expect(ctx.rateGovernor.getRateLimitedUntilMs()).not.toBeNull();

    // Prove Lane 2 BACKGROUND tasks remain paused inside the cooldown window and resume after 5s
    let bgExecuted = false;
    const bgTask = ctx.rateGovernor.schedule({ lane: RequestLane.BACKGROUND }, async () => {
      bgExecuted = true;
      return 'resumed';
    });

    await clock.advance(2_000);
    expect(bgExecuted).toBe(false);

    const bgResult = await settleWithFakeClock(clock, bgTask);
    expect(bgResult).toBe('resumed');
    expect(bgExecuted).toBe(true);
    expect(ctx.rateGovernor.getRateLimitedUntilMs()).toBeNull();
  });

  it('6. SCHEMA_MUTATION locks mutations fail-closed (SCHEMA_MISMATCH) and rejects order submit with 503', async () => {
    const { sim, ctx, clock, authHeaders, activeAccountNumber } = await bootLiveHarness();

    const intent = buildRestingBtoCallIntent(ctx, activeAccountNumber);

    // Mutate broker schema by removing required `price` property from place_option_order
    sim.mutateToolSchema('place_option_order', (schema) => {
      delete schema.inputSchema.properties['price'];
    });

    // Invalidate MCP sessions to force HTTP 404 session recovery -> automatic reconnect + tools/list SchemaGuard check
    sim.invalidateSessions();
    sim.clearCallLog();

    await settleWithFakeClock(
      clock,
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/refresh',
        headers: authHeaders,
      }),
    );

    expect(ctx.mcpClient.getTransportState()).toBe('SCHEMA_MISMATCH');
    expect(ctx.buildSnapshot().transportState).toBe('SCHEMA_MISMATCH');

    // Submitting an order MUST fail closed with HTTP 503 and NEVER call place_option_order
    const submitRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/orders/submit',
      headers: authHeaders,
      payload: { refId: randomUUID(), intent },
    });

    expect(submitRes.statusCode).toBe(503);
    const errJson = submitRes.json() as { code: string; error: string };
    expect(errJson.code).toBe('SCHEMA_MISMATCH');
    expect(sim.getCallLog().filter((c) => c.toolName === 'place_option_order')).toHaveLength(0);

    // Audit ledger recorded SCHEMA_DRIFT event
    expect(ctx.ledger.listAuditEvents(20).some((e) => e.eventType === 'SCHEMA_DRIFT')).toBe(true);
  });

  it('7. Execution hot-path latency check completes cleanly with latencyMs >= 1 and < 500ms', async () => {
    const { ctx, authHeaders, activeAccountNumber } = await bootLiveHarness();
    const intent = buildRestingBtoCallIntent(ctx, activeAccountNumber);

    const wallStart = performance.now();
    const submitRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/orders/submit',
      headers: authHeaders,
      payload: { refId: randomUUID(), intent },
    });
    const wallElapsedMs = performance.now() - wallStart;

    expect(submitRes.statusCode).toBe(201);
    const json = submitRes.json() as {
      ok: boolean;
      idempotentReplay: boolean;
      latencyMs: number;
      order: LocalOrderRecord;
    };
    expect(json.ok).toBe(true);
    expect(json.idempotentReplay).toBe(false);
    expect(json.order.brokerOrderId).toBeTruthy();
    expect(json.latencyMs).toBeGreaterThanOrEqual(1);
    expect(json.latencyMs).toBeLessThan(500);
    expect(wallElapsedMs).toBeLessThan(500);
  });
});
