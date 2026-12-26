import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeRobinhoodMcpServer } from '@better-robinhood/fake-mcp';
import {
  DEFAULT_RISK_POLICY,
  type Account,
  type CockpitSnapshot,
  type EquityBrokerOrder,
  type EquityPosition,
  type LocalOrderRecord,
  type OptionPosition,
  type PortfolioSummary,
} from '@better-robinhood/shared';
import { createApp } from './api/createApp.js';
import { registerAuthRoutes } from './api/routes/authRoutes.js';
import { registerOrderRoutes } from './api/routes/orderRoutes.js';
import { InMemoryTokenStore } from './auth/tokenStore.js';
import { FakeClock } from './clock.js';
import { EquityExecutionEngine } from './execution/equityExecutionEngine.js';
import type { EquityQuoteSnapshot } from './execution/equityGuardrails.js';
import { ExecutionError } from './execution/executionEngine.js';
import { TriggerEngine } from './execution/triggerEngine.js';
import { SqliteLedger } from './ledger/sqliteLedger.js';
import { McpToolError, type OfficialRobinhoodMcpClient } from './mcp/officialMcpClient.js';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const TEST_ACCOUNT: Account = {
  accountNumber: 'ACCT-AUDIT-1',
  type: 'margin',
  brokerageAccountType: 'individual',
  agenticAllowed: true,
  optionLevel: 'option_level_3',
  state: 'active',
};

const TEST_PORTFOLIO: PortfolioSummary = {
  accountNumber: 'ACCT-AUDIT-1',
  totalValueCents: 10_000_000,
  equityValueCents: 5_000_000,
  optionsValueCents: 0,
  cashCents: 5_000_000,
  buyingPowerCents: 10_000_000,
  optionsBuyingPowerCents: 10_000_000,
  dayPnlCents: 0,
  dayPnlPct: 0,
  asOfMs: 1_700_000_000_000,
};

function makeBrokerOrder(overrides: Partial<EquityBrokerOrder> = {}): EquityBrokerOrder {
  return {
    brokerOrderId: 'eq-brk-1',
    refId: randomUUID(),
    accountNumber: TEST_ACCOUNT.accountNumber,
    symbol: 'AAPL',
    side: 'buy',
    orderType: 'limit',
    quantity: 10,
    processedQuantity: 0,
    remainingQuantity: 10,
    limitPriceSubCents: 2_000_000,
    timeInForce: 'gfd',
    marketHours: 'regular_hours',
    state: 'confirmed',
    isReplaceable: false,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeEquityPosition(overrides: Partial<EquityPosition> = {}): EquityPosition {
  return {
    accountNumber: TEST_ACCOUNT.accountNumber,
    symbol: 'AAPL',
    quantity: 20,
    availableQty: 20,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingOptionsEventsQty: 0,
    averageCostSubCents: 1_900_000,
    lastPriceSubCents: 2_000_000,
    bidSubCents: 1_999_500,
    askSubCents: 2_000_500,
    dayPnlCents: 0,
    totalPnlCents: 20_000,
    totalPnlPct: 5,
    marketValueCents: 400_000,
    tradable: true,
    ...overrides,
  };
}

function createLiveLedger(nowMs: number, overrides: Partial<typeof DEFAULT_RISK_POLICY> = {}): SqliteLedger {
  const ledger = new SqliteLedger(':memory:');
  ledger.saveRiskPolicy(
    {
      ...DEFAULT_RISK_POLICY,
      mode: 'LIVE',
      allowMarketOrders: true,
      maxNotionalPerOrderCents: 5_000_000,
      ...overrides,
    },
    nowMs,
  );
  return ledger;
}

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!;
    await fn();
  }
});

describe('Execution, Triggers & Auth Audit Fixes', () => {
  // ---------------------------------------------------------------------------
  // Finding #20: Logout aborts active EquityExecutionEngine SMART chase loops
  // ---------------------------------------------------------------------------
  it('Finding #20: equityExecutionEngine.abortAllActiveChases() bumps globalCancelEpoch and aborts chase controllers without closing the engine', () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    cleanupCallbacks.push(() => ledger.close());

    const engine = new EquityExecutionEngine({
      mcpClient: {} as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => null,
      fetchFreshEquityQuote: async () => null,
      getEquityPositions: () => [],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });
    cleanupCallbacks.push(() => engine.close());

    const internal = engine as unknown as {
      globalCancelEpoch: number;
      isClosed: boolean;
      activeChaseControllers: Map<string, Set<AbortController>>;
    };

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    internal.activeChaseControllers.set('AAPL', new Set([ctrlA]));
    internal.activeChaseControllers.set('NVDA', new Set([ctrlB]));
    const epochBefore = internal.globalCancelEpoch;

    engine.abortAllActiveChases();

    expect(internal.globalCancelEpoch).toBe(epochBefore + 1);
    expect(ctrlA.signal.aborted).toBe(true);
    expect(ctrlB.signal.aborted).toBe(true);
    expect(internal.activeChaseControllers.size).toBe(0);
    // Engine must stay open so re-login can run new SMART chases
    expect(internal.isClosed).toBe(false);
  });

  it('Finding #20: POST /api/v1/auth/logout calls equityExecutionEngine.abortAllActiveChases() via invalidateInFlightForLogout', async () => {
    const sim = new FakeRobinhoodMcpServer({ port: 0 });
    const addr = await sim.start();
    cleanupCallbacks.push(() => sim.stop());

    const clock = new FakeClock(Date.UTC(2026, 11, 17, 15, 0, 0));
    const tokenStore = new InMemoryTokenStore();
    await tokenStore.save({
      accessToken: 'sim-access',
      refreshToken: 'sim-refresh',
      expiresAtMs: clock.now() + 3_600_000,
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
      ignoreMarketClosed: true,
      logLevel: 'silent',
    });
    cleanupCallbacks.push(() => ctx.close());

    const abortSpy = vi.spyOn(ctx.equityExecutionEngine, 'abortAllActiveChases');

    const bootRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: '127.0.0.1:41973' },
      payload: { code: ctx.getInitialBootCode() },
    });
    const { csrfToken } = bootRes.json() as { csrfToken: string };
    const setCookie = bootRes.headers['set-cookie'];
    const sessionCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;

    const logoutRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {
        host: '127.0.0.1:41973',
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
      },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(abortSpy).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // Finding #21: startupReconciling lock + reconcileEquityOrder cancel preemption
  // ---------------------------------------------------------------------------
  it('Finding #21: submitEquityOrder rejects with 503 STARTUP_RECONCILING while startupReconciling is true', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    cleanupCallbacks.push(() => ledger.close());

    // Seed a SUBMITTING equity order so reconcileOnStartup enters startupReconciling = true
    const seededRefId = randomUUID();
    const seededOrder: LocalOrderRecord = {
      id: randomUUID(),
      refId: seededRefId,
      payloadHash: 'hash-seed',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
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
      stopPriceSubCents: null,
      notionalCents: null,
      marketHours: 'regular_hours',
      multiplier: 1,
      state: 'SUBMITTING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    ledger.insertOrder(seededOrder, { orderType: 'limit', openingExposureCents: 100_000 });

    const reconcileGate = createDeferred<EquityBrokerOrder[]>();
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasGetEquityOrders: true,
        hasPlaceEquityOrder: true,
        hasCancelEquityOrder: true,
      }),
      getEquityOrders: vi.fn(async () => reconcileGate.promise),
      placeEquityOrder: vi.fn(),
    } as unknown as OfficialRobinhoodMcpClient;

    const quote: EquityQuoteSnapshot = {
      symbol: 'MSFT',
      lastPriceSubCents: 4_000_000,
      bidSubCents: 3_999_500,
      askSubCents: 4_000_500,
      quoteAsOfMs: clock.now(),
    };

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => [],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });
    cleanupCallbacks.push(() => engine.close());

    const reconcilePromise = engine.reconcileOnStartup();
    // Flush microtasks so reconcileOnStartup reaches getEquityOrders
    await new Promise<void>((r) => setImmediate(r));

    let caughtErr: unknown;
    try {
      await engine.submitEquityOrder({
        refId: randomUUID(),
        intent: {
          accountNumber: TEST_ACCOUNT.accountNumber,
          symbol: 'MSFT',
          side: 'buy',
          orderType: 'limit',
          quantity: 1,
          limitPriceSubCents: 4_000_000,
          timeInForce: 'gfd',
          marketHours: 'regular_hours',
          skipBrokerReview: true,
          ackWideSpread: false,
          ackCollarOverride: false,
        },
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(ExecutionError);
    expect((caughtErr as ExecutionError).statusCode).toBe(503);
    expect((caughtErr as ExecutionError).code).toBe('STARTUP_RECONCILING');

    // Release startup reconciliation and confirm lock clears
    reconcileGate.resolve([
      makeBrokerOrder({
        brokerOrderId: 'eq-seed-1',
        refId: seededRefId,
        symbol: 'AAPL',
        quantity: 5,
        state: 'filled',
        processedQuantity: 5,
        remainingQuantity: 0,
      }),
    ]);
    await reconcilePromise;
    expect(ledger.findOrderById(seededOrder.id)?.state).toBe('FILLED');
  });

  it('Finding #21: reconcileEquityOrder cancels a matched working broker order if cancelAllEquityOrders bumped cancelEpoch during reconciliation', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    cleanupCallbacks.push(() => ledger.close());

    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };

    const refId = randomUUID();
    const workingBrokerOrder = makeBrokerOrder({
      brokerOrderId: 'eq-preempt-1',
      refId,
      symbol: 'AAPL',
      side: 'buy',
      quantity: 10,
      limitPriceSubCents: 2_000_000,
      state: 'confirmed',
    });
    const cancelledBrokerOrder: EquityBrokerOrder = {
      ...workingBrokerOrder,
      state: 'cancelled',
      remainingQuantity: 0,
    };

    let cachedOrders: EquityBrokerOrder[] = [];
    let brokerOrdersToReturn: EquityBrokerOrder[] = [];
    const cancelEquityOrderMock = vi.fn(async () => cancelledBrokerOrder);
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasGetEquityOrders: true,
        hasPlaceEquityOrder: true,
        hasCancelEquityOrder: true,
      }),
      placeEquityOrder: vi.fn(async () => {
        // Ambiguous timeout -> puts order in RECONCILING
        throw new McpToolError('Gateway timeout', 'TIMEOUT', 504, false);
      }),
      getEquityOrders: vi.fn(async () => brokerOrdersToReturn),
      cancelEquityOrder: cancelEquityOrderMock,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      reconcilePollDelayMs: 10,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => [],
      getEquityOrders: () => cachedOrders,
      setEquityOrders: (o) => {
        cachedOrders = o;
      },
      setEquityPositions: () => {},
    });
    cleanupCallbacks.push(() => engine.close());

    await expect(
      engine.submitEquityOrder({
        refId,
        intent: {
          accountNumber: TEST_ACCOUNT.accountNumber,
          symbol: 'AAPL',
          side: 'buy',
          orderType: 'limit',
          quantity: 10,
          limitPriceSubCents: 2_000_000,
          timeInForce: 'gfd',
          marketHours: 'regular_hours',
          skipBrokerReview: true,
          ackWideSpread: false,
          ackCollarOverride: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'BROKER_RECONCILING', statusCode: 502 });

    const localOrder = ledger.findOrderByRefId(refId)!;
    expect(localOrder.state).toBe('RECONCILING');

    // Operator hits Cancel All while the order is still reconciling (broker doesn't show it yet)
    await engine.cancelAllEquityOrders(TEST_ACCOUNT.accountNumber);
    expect(cancelEquityOrderMock).not.toHaveBeenCalled();

    // Now the broker surfaces the working order on reconciliation!
    brokerOrdersToReturn = [workingBrokerOrder];
    const reconciled = await engine.reconcileEquityOrder(localOrder.id, { maxAttempts: 1 });

    expect(cancelEquityOrderMock).toHaveBeenCalledTimes(1);
    expect(cancelEquityOrderMock).toHaveBeenCalledWith('eq-preempt-1', TEST_ACCOUNT.accountNumber);
    expect(reconciled?.state).toBe('CANCELLED');
    expect(reconciled?.brokerOrderId).toBe('eq-preempt-1');

    // Audit trail must record preemption cancel and epoch map must be cleaned up after terminal transition
    const auditEvents = ledger.listAuditEvents(20, 0);
    expect(auditEvents.some((e) => e.eventType === 'EQUITY_ORDER_RECONCILED_PREEMPTED_CANCEL')).toBe(
      true,
    );
    const epochMap = (
      engine as unknown as { orderSubmitCancelEpoch: Map<string, number> }
    ).orderSubmitCancelEpoch;
    expect(epochMap.has(localOrder.id)).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Finding #22: GET /oauth/callback calls equityExecutionEngine.reconcileOnStartup()
  // ---------------------------------------------------------------------------
  it('Finding #22: GET /oauth/callback invokes equityExecutionEngine.reconcileOnStartup() alongside executionEngine and triggerEngine', async () => {
    const app = Fastify({ logger: false });
    cleanupCallbacks.push(() => app.close());

    const callOrder: string[] = [];
    const executionEngine = {
      reconcileOnStartup: vi.fn(async () => {
        callOrder.push('options');
      }),
    };
    const equityExecutionEngine = {
      reconcileOnStartup: vi.fn(async () => {
        callOrder.push('equity');
      }),
    };
    const triggerEngine = {
      reconcileOnStartup: vi.fn(() => {
        callOrder.push('triggers');
        return [];
      }),
    };

    registerAuthRoutes(app, {
      oauthManager: {
        startAuth: vi.fn(),
        handleCallback: vi.fn(async () => ({ authenticated: true })),
        logout: vi.fn(async () => ({})),
        clearCachedClient: vi.fn(),
      } as never,
      mcpClient: {
        connect: vi.fn(async () => ({ valid: true })),
        getTransportState: () => 'READY',
        disconnect: vi.fn(async () => {}),
      } as never,
      executionEngine: executionEngine as never,
      equityExecutionEngine: equityExecutionEngine as never,
      triggerEngine: triggerEngine as never,
      clock: new FakeClock(1_700_000_000_000),
      isSimServer: true,
      allowLoopbackAutoSession: true,
      configuredPublicUrl: '',
      sessionCookieName: 'rh_session',
      initPersistence: async () => {},
      consumeBootCode: () => true,
      createSessionAndSetCookie: () => ({ id: 's1', csrfToken: 'c1', createdAtMs: 0 }),
      getRequestSession: () => null,
      normalizeHttpHost: (h) => h,
      buildSnapshot: () => ({}) as CockpitSnapshot,
      refreshAll: vi.fn(async () => {
        callOrder.push('refreshAll');
        return {} as CockpitSnapshot;
      }),
      broadcastToast: () => {},
      invalidateInFlightForLogout: () => {},
      clearSessionsOnLogout: () => {},
      closeWsClientsAndClearCachesOnLogout: () => {},
      sendDomainError: (reply, err) =>
        reply.code(500).send({ error: err instanceof Error ? err.message : String(err) }),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/oauth/callback?code=auth-code-123&state=state-xyz',
      headers: { accept: 'application/json', host: '127.0.0.1:41973' },
    });

    expect(res.statusCode).toBe(200);
    expect(executionEngine.reconcileOnStartup).toHaveBeenCalledTimes(1);
    expect(equityExecutionEngine.reconcileOnStartup).toHaveBeenCalledTimes(1);
    expect(triggerEngine.reconcileOnStartup).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['options', 'equity', 'triggers', 'refreshAll']);
  });

  // ---------------------------------------------------------------------------
  // Finding #19: POST /api/v1/equity-orders/flatten pre-cancel trigger disarm + non-200 failure status
  // ---------------------------------------------------------------------------
  it('Finding #19: POST /api/v1/equity-orders/flatten disarms equity triggers BEFORE cancelling resting orders and returns non-200 (422/409) when flatten order fails', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    cleanupCallbacks.push(() => ledger.close());

    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };
    const heldPos = makeEquityPosition({ symbol: 'AAPL', quantity: 20, availableQty: 20 });
    const restingOrder = makeBrokerOrder({
      brokerOrderId: 'eq-rest-1',
      symbol: 'AAPL',
      side: 'sell',
      quantity: 10,
      state: 'confirmed',
    });

    const events: string[] = [];
    let cachedOrders: EquityBrokerOrder[] = [restingOrder];
    let nextFlattenBrokerState: 'rejected' | 'filled' = 'rejected';

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasGetEquityOrders: true,
        hasPlaceEquityOrder: true,
        hasCancelEquityOrder: true,
      }),
      getEquityOrders: vi.fn(async () => cachedOrders),
      cancelEquityOrder: vi.fn(async (brokerOrderId: string) => {
        events.push(`cancelBrokerOrder:${brokerOrderId}`);
        // Assert equity trigger is ALREADY disarmed before cancelEquityOrder fires!
        const armedNow = ledger
          .findArmedPriceTriggers()
          .filter((t) => t.optionId.toLowerCase() === 'eq:aapl');
        expect(armedNow).toHaveLength(0);
        const cancelled: EquityBrokerOrder = {
          ...restingOrder,
          state: 'cancelled',
          remainingQuantity: 0,
        };
        cachedOrders = [cancelled];
        return cancelled;
      }),
      placeEquityOrder: vi.fn(async (params: { refId: string; quantity?: number }) => {
        events.push(`placeFlattenOrder:${nextFlattenBrokerState}`);
        if (nextFlattenBrokerState === 'rejected') {
          return makeBrokerOrder({
            brokerOrderId: 'eq-flat-rej',
            refId: params.refId,
            symbol: 'AAPL',
            side: 'sell',
            quantity: params.quantity ?? 20,
            processedQuantity: 0,
            remainingQuantity: 0,
            state: 'rejected',
            rejectReason: 'Broker rejected flatten sell',
          });
        }
        return makeBrokerOrder({
          brokerOrderId: 'eq-flat-ok',
          refId: params.refId,
          symbol: 'AAPL',
          side: 'sell',
          quantity: params.quantity ?? 20,
          processedQuantity: params.quantity ?? 20,
          remainingQuantity: 0,
          state: 'filled',
        });
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const equityExecutionEngine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => [heldPos],
      getEquityOrders: () => cachedOrders,
      setEquityOrders: (o) => {
        cachedOrders = o;
      },
      setEquityPositions: () => {},
    });
    cleanupCallbacks.push(() => equityExecutionEngine.close());

    const triggerEngine = new TriggerEngine({
      ledger,
      executionEngine: {} as never,
      equityExecutionEngine,
      clock,
      ignoreMarketClosed: true,
      getEquityPositions: () => [heldPos],
      getAccount: () => TEST_ACCOUNT,
    });

    // Arm an equity stop-loss trigger on AAPL
    const [armedTrigger] = triggerEngine.createTriggers(
      {
        accountNumber: TEST_ACCOUNT.accountNumber,
        assetClass: 'equity',
        symbol: 'AAPL',
        condition: 'LTE',
        targetUnderlyingSubCents: 1_900_000,
        exitPercent: 100,
        exitStyle: 'MKT',
        confirmTicks: 1,
      },
      [],
      2_000_000,
    );
    expect(armedTrigger?.status).toBe('ARMED');

    const cancelTriggersSpy = vi.spyOn(triggerEngine, 'cancelTriggersForContract');
    cancelTriggersSpy.mockImplementation((acct, optId, onlyEntry) => {
      events.push(`disarmTriggers:${optId}`);
      return TriggerEngine.prototype.cancelTriggersForContract.call(
        triggerEngine,
        acct,
        optId,
        onlyEntry,
      );
    });

    const app = Fastify({ logger: false });
    cleanupCallbacks.push(() => app.close());

    registerOrderRoutes(app, {
      ledger,
      executionEngine: {} as never,
      equityExecutionEngine,
      triggerEngine,
      safeOptionIdRe: /^[A-Za-z0-9:_-]+$/,
      getActiveAccountNumber: () => TEST_ACCOUNT.accountNumber,
      sendDomainError: (reply, err) => {
        if (err instanceof ExecutionError) {
          return reply.code(err.statusCode).send({ error: err.message, code: err.code });
        }
        return reply.code(500).send({ error: err instanceof Error ? err.message : String(err) });
      },
    });

    // 1) Flatten fails with broker REJECTED -> must disarm BEFORE cancelEquityOrder AND return 422 with error!
    const rejRes = await app.inject({
      method: 'POST',
      url: '/api/v1/equity-orders/flatten',
      payload: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AAPL',
        aggressionTicks: 1,
      },
    });

    expect(rejRes.statusCode).toBe(422);
    const rejBody = rejRes.json() as {
      ok: boolean;
      error: string;
      cancelledTriggersCount: number;
      order: LocalOrderRecord;
    };
    expect(rejBody.ok).toBe(false);
    expect(rejBody.error).toContain('Broker rejected flatten sell');
    expect(rejBody.cancelledTriggersCount).toBe(1);
    expect(rejBody.order.state).toBe('REJECTED');
    expect(events[0]).toBe('disarmTriggers:eq:AAPL');
    expect(events[1]).toBe('cancelBrokerOrder:eq-rest-1');
    expect(events[2]).toBe('placeFlattenOrder:rejected');

    // 2) NEEDS_MANUAL_INTERVENTION maps to HTTP 409 with ok: false + error
    vi.spyOn(equityExecutionEngine, 'flattenEquityPosition').mockResolvedValueOnce({
      order: {
        ...rejBody.order,
        state: 'NEEDS_MANUAL_INTERVENTION',
        rejectReason: null,
      },
      brokerOrder: null,
      cancelledWorkingCount: 0,
    });
    const manualRes = await app.inject({
      method: 'POST',
      url: '/api/v1/equity-orders/flatten',
      payload: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AAPL',
        aggressionTicks: 1,
      },
    });
    expect(manualRes.statusCode).toBe(409);
    const manualBody = manualRes.json() as { ok: boolean; error: string };
    expect(manualBody.ok).toBe(false);
    expect(manualBody.error).toContain('Equity flatten failed (NEEDS_MANUAL_INTERVENTION)');
  });

  // ---------------------------------------------------------------------------
  // Finding #27: runFastTriggerQuoteTick() equity extended / 24h session gating
  // ---------------------------------------------------------------------------
  it('Finding #27: TriggerEngine separates armed equity vs option-underlying symbols and runFastTriggerQuoteTick polls equity symbols during Pre-Market / After-Hours / 24H only when policy allows', async () => {
    // 1. Unit check on TriggerEngine helper separation
    const unitClock = new FakeClock(Date.UTC(2026, 11, 17, 15, 0, 0));
    const unitLedger = createLiveLedger(unitClock.now());
    cleanupCallbacks.push(() => unitLedger.close());

    const heldEq = makeEquityPosition({ symbol: 'NVDA', quantity: 10, availableQty: 10 });
    const heldOpt: OptionPosition = {
      accountNumber: TEST_ACCOUNT.accountNumber,
      optionId: 'opt-spy-1',
      symbol: 'SPY',
      expirationDate: '2026-12-31',
      strikeSubCents: 6_000_000,
      optionType: 'call',
      positionType: 'long',
      quantity: 1,
      availableQty: 1,
      workingCloseQty: 0,
      averageCostSubCents: 20_000,
      markSubCents: 25_000,
      bidSubCents: 24_500,
      askSubCents: 25_500,
      lastTradeSubCents: 25_000,
      multiplier: 100,
      dayPnlCents: 0,
      totalPnlCents: 500,
      totalPnlPct: 25,
      marketValueCents: 2_500,
      tradable: true,
    };

    const unitTriggers = new TriggerEngine({
      ledger: unitLedger,
      executionEngine: {} as never,
      clock: unitClock,
      ignoreMarketClosed: true,
      getEquityPositions: () => [heldEq],
      getAccount: () => TEST_ACCOUNT,
    });
    unitTriggers.createTriggers(
      {
        accountNumber: TEST_ACCOUNT.accountNumber,
        assetClass: 'equity',
        symbol: 'NVDA',
        condition: 'LTE',
        targetUnderlyingSubCents: 1_000_000,
        exitPercent: 100,
        exitStyle: 'MKT',
        confirmTicks: 1,
      },
      [],
      1_500_000,
    );
    unitTriggers.createTriggers(
      {
        accountNumber: TEST_ACCOUNT.accountNumber,
        optionId: heldOpt.optionId,
        priceBasis: 'UNDERLYING',
        condition: 'LTE',
        targetUnderlyingSubCents: 5_800_000,
        exitPercent: 100,
        exitStyle: 'MKT',
        confirmTicks: 1,
      },
      [heldOpt],
      6_000_000,
    );

    expect(unitTriggers.getArmedEquitySymbols(TEST_ACCOUNT.accountNumber)).toEqual(['NVDA']);
    expect(unitTriggers.getArmedOptionUnderlyingSymbols(TEST_ACCOUNT.accountNumber)).toEqual(['SPY']);
    expect(unitTriggers.getArmedUnderlyingSymbols(TEST_ACCOUNT.accountNumber).sort()).toEqual([
      'NVDA',
      'SPY',
    ]);

    // 2. End-to-end runFastTriggerQuoteTick gating across PRE_MARKET (07:30 ET), AFTER_HOURS (17:30 ET), and OVERNIGHT_24H (21:30 ET)
    const runSessionProbe = async (params: {
      nowMs: number;
      allowEquityExtendedHours: boolean;
      allow24HourMarket: boolean;
    }): Promise<string[]> => {
      const sim = new FakeRobinhoodMcpServer({
        port: 0,
        nowMs: params.nowMs,
        devBypassToken: 'sim-access',
      });
      const addr = await sim.start();
      try {
        const tokenStore = new InMemoryTokenStore({
          accessToken: 'sim-access',
          refreshToken: null,
          expiresAtMs: params.nowMs + 86_400_000,
          clientId: 'sim-client',
          redirectUri: 'http://127.0.0.1:41973/oauth/callback',
          issuer: addr.baseUrl,
        });

        const clock = new FakeClock(params.nowMs);
        const ctx = createApp({
          port: 0,
          mcpUrl: addr.mcpUrl,
          isSimServer: true,
          dbPath: ':memory:',
          tokenStore,
          clock,
          staticDir: null,
          disableBackgroundPolling: false,
          pollIntervalMs: 30_000, // Isolate the 500ms runFastTriggerQuoteTick
          ignoreMarketClosed: false,
          logLevel: 'silent',
        });
        try {
          const settleClock = async <T>(promise: Promise<T>): Promise<T> => {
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
            const deadlineMs = performance.now() + 15_000;
            while (!done) {
              await new Promise<void>((r) => setImmediate(r));
              if (!done && clock.pendingCount() > 0) {
                await clock.advance(50);
              }
              if (!done && performance.now() > deadlineMs) {
                throw new Error('settleClock exceeded 15000ms wall-clock budget');
              }
            }
            if (failed) throw err;
            return val;
          };

          await settleClock(ctx.initializeConnection());
          await clock.advance(100);

          const bootRes = await ctx.app.inject({
            method: 'POST',
            url: '/api/v1/bootstrap',
            headers: { host: '127.0.0.1:41973' },
            payload: { code: ctx.getInitialBootCode() },
          });
          const bootJson = bootRes.json() as { csrfToken: string; snapshot: CockpitSnapshot };
          const setCookie = bootRes.headers['set-cookie'];
          const sessionCookie = (
            Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)
          ).split(';')[0]!;
          const authHeaders = {
            host: '127.0.0.1:41973',
            cookie: sessionCookie,
            'x-csrf-token': bootJson.csrfToken,
          };

          const activeAcct = bootJson.snapshot.activeAccountNumber!;
          const existingPolicy = ctx.ledger.getRiskPolicy();
          ctx.ledger.saveRiskPolicy(
            {
              ...existingPolicy,
              mode: 'LIVE',
              allowEquityExtendedHours: params.allowEquityExtendedHours,
              allow24HourMarket: params.allow24HourMarket,
            },
            clock.now(),
          );

          // Arm an EQUITY ENTRY_BUY trigger on AAPL (works regardless of existing share holdings)
          const eqTrigRes = await ctx.app.inject({
            method: 'POST',
            url: '/api/v1/triggers',
            headers: authHeaders,
            payload: {
              accountNumber: activeAcct,
              assetClass: 'equity',
              symbol: 'AAPL',
              triggerRole: 'ENTRY_BUY',
              quantity: 5,
              condition: 'GTE',
              targetUnderlyingSubCents: 99_990_000, // Far above spot so it stays ARMED
              exitStyle: 'SMART',
              confirmTicks: 1,
              allowImmediateTrigger: false,
            },
          });
          expect(eqTrigRes.statusCode).toBe(201);

          // Also arm an OPTION UNDERLYING trigger on SPY (if an option position exists in sim) to confirm
          // option-underlying triggers stay gated off outside RTH
          const optPos = bootJson.snapshot.optionPositions.find((p) => p.symbol === 'SPY' && p.tradable);
          if (optPos) {
            const optTrigRes = await ctx.app.inject({
              method: 'POST',
              url: '/api/v1/triggers',
              headers: authHeaders,
              payload: {
                accountNumber: activeAcct,
                optionId: optPos.optionId,
                priceBasis: 'UNDERLYING',
                condition: 'LTE',
                targetUnderlyingSubCents: 10_000,
                exitPercent: 100,
                exitStyle: 'SMART',
                confirmTicks: 1,
                allowImmediateTrigger: false,
              },
            });
            expect(optTrigRes.statusCode).toBe(201);
          }

          const polled: string[] = [];
          vi.spyOn(ctx.mcpClient, 'getEquityQuotes').mockImplementation(async (symbols) => {
            for (const s of symbols) polled.push(String(s).trim().toUpperCase());
            return new Map();
          });

          await clock.advance(500);
          await new Promise<void>((r) => setImmediate(r));

          return [...new Set(polled)];
        } finally {
          await ctx.close();
        }
      } finally {
        await sim.stop();
      }
    };

    // Thu 2026-12-17 07:30 ET (EST = UTC-5 -> 12:30 UTC) => PRE_MARKET
    const thuPreMarket = Date.UTC(2026, 11, 17, 12, 30, 0);
    // Thu 2026-12-17 17:30 ET (EST = UTC-5 -> 22:30 UTC) => AFTER_HOURS
    const thuAfterHours = Date.UTC(2026, 11, 17, 22, 30, 0);
    // Thu 2026-12-17 21:30 ET (EST = UTC-5 -> Fri 02:30 UTC) => OVERNIGHT_24H
    const thuOvernight24h = Date.UTC(2026, 11, 18, 2, 30, 0);

    // Pre-Market: polled when allowEquityExtendedHours=true, skipped when false
    const preAllowed = await runSessionProbe({
      nowMs: thuPreMarket,
      allowEquityExtendedHours: true,
      allow24HourMarket: false,
    });
    expect(preAllowed).toContain('AAPL');
    expect(preAllowed).not.toContain('SPY');

    const preBlocked = await runSessionProbe({
      nowMs: thuPreMarket,
      allowEquityExtendedHours: false,
      allow24HourMarket: false,
    });
    expect(preBlocked).not.toContain('AAPL');

    // After-Hours: polled when allowEquityExtendedHours=true
    const ahAllowed = await runSessionProbe({
      nowMs: thuAfterHours,
      allowEquityExtendedHours: true,
      allow24HourMarket: false,
    });
    expect(ahAllowed).toContain('AAPL');
    expect(ahAllowed).not.toContain('SPY');

    // 24H Overnight: polled when allow24HourMarket=true, skipped when false
    const ovAllowed = await runSessionProbe({
      nowMs: thuOvernight24h,
      allowEquityExtendedHours: false,
      allow24HourMarket: true,
    });
    expect(ovAllowed).toContain('AAPL');
    expect(ovAllowed).not.toContain('SPY');

    const ovBlocked = await runSessionProbe({
      nowMs: thuOvernight24h,
      allowEquityExtendedHours: true,
      allow24HourMarket: false,
    });
    expect(ovBlocked).not.toContain('AAPL');
  });
});
