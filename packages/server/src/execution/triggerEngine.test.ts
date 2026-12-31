import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_RISK_POLICY,
  GUARD_CHECK_CODES,
  PENNY_MIN_TICKS,
  type BrokerOrder,
  type EquityBrokerOrder,
  type OptionContractQuote,
  type OptionPosition,
  type RiskPolicy,
} from '@better-robinhood/shared';
import { FakeClock } from '../clock.js';
import { OAuthFlowError } from '../auth/oauthManager.js';
import { SqliteLedger } from '../ledger/sqliteLedger.js';
import { McpToolError } from '../mcp/officialMcpClient.js';
import { RateLimitError } from '../mcp/rateGovernor.js';
import { TriggerEngine } from './triggerEngine.js';
import {
  deriveDeterministicUuidV4,
  ExecutionError,
  GuardRejectedError,
  type ExecutionEngine,
} from './executionEngine.js';

function makePosition(overrides: Partial<OptionPosition> = {}): OptionPosition {
  return {
    optionId: 'opt-spy-600c',
    chainId: 'chain-spy',
    accountNumber: 'RH-AG-4821',
    symbol: 'SPY',
    strikeSubCents: 6_000_000,
    expirationDate: '2026-12-18',
    optionType: 'call',
    positionType: 'long',
    quantity: 5,
    availableQty: 5,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingExerciseQty: 0,
    averageCostPerShareSubCents: 21_000,
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents: 26_000,
    askSubCents: 26_400,
    markSubCents: 26_200,
    lastTradeSubCents: 26_200,
    priorCloseSubCents: 22_000,
    unrealizedPnlCents: 26_000,
    unrealizedPnlPct: 24.8,
    marketValueCents: 131_000,
    quoteAsOfMs: 1_797_270_000_000,
    dte: 4,
    tradable: true,
    ...overrides,
  };
}

function makeMockExec() {
  const submitOrder = vi.fn(async () => ({
    order: { id: 'local-ord-1' },
    evaluation: { allowed: true },
    idempotentReplay: false,
    latencyMs: 12,
  }));
  const flattenPosition = vi.fn(async () => ({
    sagaId: 'saga-1',
    alreadyFlat: false,
    haltedForManual: false,
    qtyClosed: 5,
    order: { id: 'local-flat-1' },
  }));
  return {
    engine: { submitOrder, flattenPosition } as unknown as ExecutionEngine,
    submitOrder,
    flattenPosition,
  };
}

describe('TriggerEngine (Underlying Price Exits & OCO Brackets)', () => {
  const livePolicy: RiskPolicy = { ...DEFAULT_RISK_POLICY, mode: 'LIVE' };

  it('creates an OCO bracket, fires Take Profit atomically once, and auto-cancels Stop Loss sibling', async () => {
    const clock = new FakeClock(1_797_270_000_000);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(livePolicy, clock.now());
    const mock = makeMockExec();
    const te = new TriggerEngine({ ledger, executionEngine: mock.engine, clock });
    const pos = makePosition();

    const created = te.createTriggers(
      {
        accountNumber: 'RH-AG-4821',
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        takeProfitUnderlyingSubCents: 6_020_000, // $602.00
        stopLossUnderlyingSubCents: 5_950_000,   // $595.00
        allowImmediateTrigger: false,
      },
      [pos],
      5_990_000, // SPY $599.00
    );

    expect(created).toHaveLength(2);
    expect(created[0]!.ocoGroupId).toBeTruthy();
    expect(created[0]!.ocoGroupId).toBe(created[1]!.ocoGroupId);
    expect(created.find((t) => t.condition === 'GTE')?.targetUnderlyingSubCents).toBe(6_020_000);
    expect(created.find((t) => t.condition === 'LTE')?.targetUnderlyingSubCents).toBe(5_950_000);

    // Tick below TP & above SL -> no fire
    await te.evaluateTick(new Map([['SPY', 6_005_000]]), [pos], livePolicy);
    expect(mock.submitOrder).not.toHaveBeenCalled();

    // Tick hits SPY $602.10 -> fires TP once and cancels SL OCO sibling
    await te.evaluateTick(new Map([['SPY', 6_021_000]]), [pos], livePolicy);
    expect(mock.submitOrder).toHaveBeenCalledTimes(1);
    const callArg = (mock.submitOrder.mock.calls[0] as unknown as Array<{ intent: { action: string; orderType: string; quantity: number } }>)[0]!;
    expect(callArg.intent.action).toBe('STC');
    expect(callArg.intent.orderType).toBe('smart_chase');
    expect(callArg.intent.quantity).toBe(5);

    const all = te.listTriggers();
    expect(all.find((t) => t.condition === 'GTE')?.status).toBe('EXECUTED');
    expect(all.find((t) => t.condition === 'LTE')?.status).toBe('CANCELLED_OCO');

    // Second tick at $603 cannot double-fire!
    await te.evaluateTick(new Map([['SPY', 6_030_000]]), [pos], livePolicy);
    expect(mock.submitOrder).toHaveBeenCalledTimes(1);
    ledger.close();
  });

  it('enforces confirmTicks anti-wick, READ_ONLY safety, already-breached rejection, and flat auto-disarm', async () => {
    const clock = new FakeClock(1_797_270_000_000);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(livePolicy, clock.now());
    const mock = makeMockExec();
    const te = new TriggerEngine({ ledger, executionEngine: mock.engine, clock });
    const shortPos = makePosition({ optionId: 'opt-nvda-140p', symbol: 'NVDA', positionType: 'short', optionType: 'put', quantity: 3, availableQty: 3 });

    // Rejects already-breached stop loss
    expect(() =>
      te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          optionId: shortPos.optionId,
          exitPercent: 100,
          exitStyle: 'MKT',
          confirmTicks: 2,
          condition: 'LTE',
          targetUnderlyingSubCents: 1_450_000, // $145 <= current $142 already breached!
          allowImmediateTrigger: false,
        },
        [shortPos],
        1_420_000,
      ),
    ).toThrow(/already met/i);

    const [trig] = te.createTriggers(
      {
        accountNumber: 'RH-AG-4821',
        optionId: shortPos.optionId,
        exitPercent: 100,
        exitStyle: 'MKT',
        confirmTicks: 2,
        condition: 'LTE',
        targetUnderlyingSubCents: 1_390_000, // $139.00
        allowImmediateTrigger: false,
      },
      [shortPos],
      1_420_000,
    );

    // Hit 1 -> waits for 2nd consecutive tick
    await te.evaluateTick(new Map([['NVDA', 1_388_000]]), [shortPos], livePolicy);
    expect(mock.submitOrder).not.toHaveBeenCalled();

    // Pullback -> resets consecutiveHits to 0
    await te.evaluateTick(new Map([['NVDA', 1_400_000]]), [shortPos], livePolicy);
    expect(te.listTriggers()[0]!.consecutiveHits).toBe(0);

    // 2 hits in READ_ONLY -> must NEVER fire
    const roPolicy: RiskPolicy = { ...DEFAULT_RISK_POLICY, mode: 'READ_ONLY' };
    await te.evaluateTick(new Map([['NVDA', 1_385_000]]), [shortPos], roPolicy);
    await te.evaluateTick(new Map([['NVDA', 1_384_000]]), [shortPos], roPolicy);
    expect(mock.submitOrder).not.toHaveBeenCalled();

    // Position closed manually -> auto-disarms to CANCELLED_FLAT
    await te.evaluateTick(new Map([['NVDA', 1_380_000]]), [], livePolicy);
    expect(te.listTriggers().find((t) => t.id === trig!.id)?.status).toBe('CANCELLED_FLAT');
    ledger.close();
  });

  it('C6: scopes evaluation and auto-disarm strictly to activeAccountNumber', async () => {
    const clock = new FakeClock(1_797_270_000_000);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(livePolicy, clock.now());
    const mock = makeMockExec();
    const te = new TriggerEngine({ ledger, executionEngine: mock.engine, clock });

    const acctAPos = makePosition({ accountNumber: 'RH-ACCT-A', optionId: 'opt-spy-600c' });
    const acctBPos = makePosition({ accountNumber: 'RH-ACCT-B', optionId: 'opt-qqq-520p', symbol: 'QQQ' });

    const [trigA] = te.createTriggers(
      {
        accountNumber: 'RH-ACCT-A',
        optionId: acctAPos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_020_000,
        allowImmediateTrigger: false,
      },
      [acctAPos],
      5_990_000,
    );

    // Switch active account to RH-ACCT-B (whose positions do NOT include acctAPos) and send SPY price above trigger
    await te.evaluateTick(new Map([['SPY', 6_050_000]]), [acctBPos], livePolicy, 'RH-ACCT-B', 'poll-1');

    // Account A's trigger MUST remain ARMED (neither fired nor disarmed as CANCELLED_FLAT!)
    expect(mock.submitOrder).not.toHaveBeenCalled();
    expect(te.listTriggers().find((t) => t.id === trigA!.id)?.status).toBe('ARMED');

    // Switching back to RH-ACCT-A fires cleanly
    await te.evaluateTick(new Map([['SPY', 6_050_000]]), [acctAPos], livePolicy, 'RH-ACCT-A', 'poll-2');
    expect(mock.submitOrder).toHaveBeenCalledTimes(1);
    expect(te.listTriggers().find((t) => t.id === trigA!.id)?.status).toBe('EXECUTED');
    ledger.close();
  });

  it('C7/H3/M2: skips firing during closed market hours, validates allowMarketOrders, honors partial FLATTEN maxQuantity, and deduplicates concurrent ticks', async () => {
    // Saturday 2026-12-12 12:00 ET -> US options market CLOSED
    const closedClock = new FakeClock(Date.UTC(2026, 11, 12, 17, 0, 0));
    const ledger = new SqliteLedger(':memory:');
    const mock = makeMockExec();
    const toasts: Array<{ level: string; title: string }> = [];
    const te = new TriggerEngine({
      ledger,
      executionEngine: mock.engine,
      clock: closedClock,
      ignoreMarketClosed: false,
      onToast: (t) => toasts.push({ level: t.level, title: t.title }),
    });
    const pos = makePosition({ quantity: 5, availableQty: 5 });

    // C7: Arming MKT trigger blocked when allowMarketOrders is false
    ledger.saveRiskPolicy({ ...livePolicy, allowMarketOrders: false }, closedClock.now());
    expect(() =>
      te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          exitPercent: 100,
          exitStyle: 'MKT',
          confirmTicks: 1,
          condition: 'GTE',
          targetUnderlyingSubCents: 6_020_000,
          allowImmediateTrigger: false,
        },
        [pos],
        5_990_000,
      ),
    ).toThrow(/Market Orders are disabled/i);

    // Re-enable allowMarketOrders to arm an OCO bracket + partial FLATTEN trigger
    ledger.saveRiskPolicy({ ...livePolicy, allowMarketOrders: true }, closedClock.now());
    const oco = te.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'MKT',
        confirmTicks: 2,
        takeProfitUnderlyingSubCents: 6_020_000,
        stopLossUnderlyingSubCents: 5_950_000,
        allowImmediateTrigger: false,
      },
      [pos],
      5_990_000,
    );

    // Closed market hours: breaching tick must NOT increment hits, fire, or burn OCO!
    await te.evaluateTick(new Map([['SPY', 6_050_000]]), [pos], livePolicy, pos.accountNumber, 'closed-1');
    await te.evaluateTick(new Map([['SPY', 6_060_000]]), [pos], livePolicy, pos.accountNumber, 'closed-2');
    expect(mock.submitOrder).not.toHaveBeenCalled();
    expect(te.listTriggers().filter((t) => t.ocoGroupId === oco[0]!.ocoGroupId && t.status === 'ARMED')).toHaveLength(2);

    // Advance to Monday regular market hours (2026-12-14 12:40 ET)
    closedClock.setNow(1_797_270_000_000);

    // M2: Two concurrent calls with the SAME poll token must only count as ONE hit (confirmTicks=2)
    await Promise.all([
      te.evaluateTick(new Map([['SPY', 6_030_000]]), [pos], livePolicy, pos.accountNumber, 'same-token'),
      te.evaluateTick(new Map([['SPY', 6_030_000]]), [pos], livePolicy, pos.accountNumber, 'same-token'),
    ]);
    expect(mock.submitOrder).not.toHaveBeenCalled();
    expect(te.listTriggers().find((t) => t.condition === 'GTE')?.consecutiveHits).toBe(1);

    // C7: Disable allowMarketOrders before 2nd hit -> skips with warning toast instead of burning OCO!
    const noMktPolicy = { ...livePolicy, allowMarketOrders: false };
    ledger.saveRiskPolicy(noMktPolicy, closedClock.now());
    await te.evaluateTick(new Map([['SPY', 6_031_000]]), [pos], noMktPolicy, pos.accountNumber, 'tok-2');
    expect(mock.submitOrder).not.toHaveBeenCalled();
    expect(te.listTriggers().filter((t) => t.ocoGroupId === oco[0]!.ocoGroupId && t.status === 'ARMED')).toHaveLength(2);
    expect(toasts.some((t) => t.level === 'warning' && /Paused/i.test(t.title))).toBe(true);

    // Cancel OCO and test H3 partial FLATTEN passes maxQuantity=2 (40% of 5)
    te.cancelTrigger(oco[0]!.id, true);
    ledger.saveRiskPolicy(livePolicy, closedClock.now());
    te.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 40,
        exitStyle: 'FLATTEN',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_025_000,
        allowImmediateTrigger: false,
      },
      [pos],
      6_000_000,
    );
    await te.evaluateTick(new Map([['SPY', 6_035_000]]), [pos], livePolicy, pos.accountNumber, 'tok-flat');
    expect(mock.flattenPosition).toHaveBeenCalledWith(
      expect.objectContaining({
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        maxQuantity: 2,
      }),
    );

    // Stored READ_ONLY policy prevents firing even if evalPolicy snapshot was stale LIVE (never burns OCO)
    const ocoReadOnly = te.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        takeProfitUnderlyingSubCents: 6_040_000,
        stopLossUnderlyingSubCents: 5_900_000,
        allowImmediateTrigger: false,
      },
      [pos],
      6_000_000,
    );
    ledger.saveRiskPolicy({ ...livePolicy, mode: 'READ_ONLY' }, closedClock.now());
    mock.submitOrder.mockClear();
    await te.evaluateTick(new Map([['SPY', 6_060_000]]), [pos], livePolicy, pos.accountNumber, 'tok-ro');
    expect(mock.submitOrder).not.toHaveBeenCalled();
    expect(
      te.listTriggers(100, pos.accountNumber).filter((t) => t.ocoGroupId === ocoReadOnly[0]!.ocoGroupId && t.status === 'ARMED'),
    ).toHaveLength(2);
    expect(te.listTriggers(100, 'RH-OTHER-ACCT')).toHaveLength(0);

    ledger.close();
  });

  it('Pass-1: skips frozen quotes, never increments hits in READ_ONLY, skips flat-check when getPositions returns null, and reconciles orphaned TRIGGERED rows on startup', async () => {
    const clock = new FakeClock(1_797_270_000_000);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(livePolicy, clock.now());
    const mock = makeMockExec();

    const posA = makePosition({ accountNumber: 'RH-ACCT-A', optionId: 'opt-spy-600c' });
    let loadedA: OptionPosition[] | null = [posA];
    const te = new TriggerEngine({
      ledger,
      executionEngine: mock.engine,
      clock,
      getPositions: (acct) => (acct === 'RH-ACCT-A' ? loadedA : null),
    });

    const [trig] = te.createTriggers(
      {
        accountNumber: 'RH-ACCT-A',
        optionId: posA.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 2,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_020_000,
        allowImmediateTrigger: false,
      },
      [posA],
      5_990_000,
    );

    // 1. Frozen quote (asOfMs > frozenQuoteBlockMs old) must NOT fire or increment consecutiveHits
    await te.evaluateTick(
      new Map([['SPY', { priceSubCents: 6_050_000, asOfMs: clock.now() - 30_000 }]]),
      [posA],
      livePolicy,
      'RH-ACCT-A',
      'frozen-1',
    );
    expect(mock.submitOrder).not.toHaveBeenCalled();
    expect(te.listTriggers().find((t) => t.id === trig!.id)?.consecutiveHits).toBe(0);

    // 2. READ_ONLY mode must NOT increment consecutiveHits (so switching to LIVE cannot fire on 1st tick)
    const roPolicy: RiskPolicy = { ...livePolicy, mode: 'READ_ONLY' };
    ledger.saveRiskPolicy(roPolicy, clock.now());
    await te.evaluateTick(
      new Map([['SPY', { priceSubCents: 6_050_000, asOfMs: clock.now() }]]),
      [posA],
      roPolicy,
      'RH-ACCT-A',
      'ro-1',
    );
    expect(te.listTriggers().find((t) => t.id === trig!.id)?.consecutiveHits).toBe(0);

    // Switch back to LIVE: 1st tick only increments hits to 1 (does NOT fire immediately!)
    ledger.saveRiskPolicy(livePolicy, clock.now());
    await te.evaluateTick(
      new Map([['SPY', { priceSubCents: 6_050_000, asOfMs: clock.now() }]]),
      [posA],
      livePolicy,
      'RH-ACCT-A',
      'live-1',
    );
    expect(mock.submitOrder).not.toHaveBeenCalled();
    expect(te.listTriggers().find((t) => t.id === trig!.id)?.consecutiveHits).toBe(1);

    // 3. Unloaded account positions (getPositions returns null) must NEVER declare CANCELLED_FLAT!
    loadedA = null;
    await te.evaluateTick(
      new Map([['SPY', { priceSubCents: 6_060_000, asOfMs: clock.now() }]]),
      [],
      livePolicy,
      'RH-ACCT-A',
      'unloaded-1',
    );
    expect(te.listTriggers().find((t) => t.id === trig!.id)?.status).toBe('ARMED');
    expect(mock.submitOrder).not.toHaveBeenCalled();

    // 4. Startup crash recovery reconciles orphaned TRIGGERED rows cleanly
    const [orphanNoOrder] = te.createTriggers(
      {
        accountNumber: 'RH-ACCT-A',
        optionId: posA.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_100_000,
        allowImmediateTrigger: false,
      },
      [posA],
      5_990_000,
    );
    const [orphanWithOrder] = te.createTriggers(
      {
        accountNumber: 'RH-ACCT-A',
        optionId: posA.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_120_000,
        allowImmediateTrigger: false,
      },
      [posA],
      5_990_000,
    );
    ledger.tryFirePriceTrigger(orphanNoOrder!.id, null, 6_105_000, clock.now());
    ledger.tryFirePriceTrigger(orphanWithOrder!.id, null, 6_125_000, clock.now());
    ledger.insertOrder({
      id: 'ord-recovered-1',
      refId: deriveDeterministicUuidV4(`price-trigger:${orphanWithOrder!.id}`),
      payloadHash: 'hash',
      brokerOrderId: 'brk-rec-1',
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'RH-ACCT-A',
      optionId: posA.optionId,
      contractLabel: 'SPY $600C',
      action: 'STC',
      orderType: 'smart_chase',
      side: 'sell',
      positionEffect: 'close',
      quantity: 5,
      filledQuantity: 5,
      limitPriceSubCents: 26_000,
      multiplier: 100,
      state: 'FILLED',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    const recovered = te.reconcileOnStartup();
    expect(recovered).toHaveLength(2);
    expect(ledger.findPriceTriggerById(orphanNoOrder!.id)?.status).toBe('FAILED');
    expect(ledger.findPriceTriggerById(orphanWithOrder!.id)?.status).toBe('EXECUTED');
    expect(ledger.findPriceTriggerById(orphanWithOrder!.id)?.firedOrderId).toBe('ord-recovered-1');

    ledger.close();
  });

  it('Pass-2 + Opus #4/#5: skips in-flight/RECONCILING in reconcileOnStartup, passes deterministic refId to flatten, handles rejected exits, and re-arms on CONTRACT_LOCKED', async () => {
    const clock = new FakeClock(1_797_270_000_000);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(livePolicy, clock.now());
    const pos = makePosition();

    // 1. reconcileOnStartup leaves triggers untouched when linked order is RECONCILING / SUBMITTING / NEEDS_MANUAL_INTERVENTION
    //    or while the trigger is actively executing inside executingTriggerIds
    let resolveInFlightSubmit!: () => void;
    const inFlightSubmitDone = new Promise<void>((r) => {
      resolveInFlightSubmit = r;
    });
    const slowSubmitOrder = vi.fn(async () => {
      await inFlightSubmitDone;
      return {
        order: { id: 'local-slow-1', state: 'ACCEPTED_WORKING' },
        evaluation: { allowed: true },
        idempotentReplay: false,
        latencyMs: 5,
      };
    });
    const mockSlowEngine = {
      submitOrder: slowSubmitOrder,
      flattenPosition: vi.fn(),
    } as unknown as ExecutionEngine;
    const te = new TriggerEngine({ ledger, executionEngine: mockSlowEngine, clock });

    const [reconcilingTrig] = te.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_150_000,
        allowImmediateTrigger: false,
      },
      [pos],
      5_990_000,
    );
    ledger.tryFirePriceTrigger(reconcilingTrig!.id, null, 6_155_000, clock.now());
    ledger.insertOrder({
      id: 'ord-reconciling-1',
      refId: deriveDeterministicUuidV4(`price-trigger:${reconcilingTrig!.id}`),
      payloadHash: 'hash',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: pos.accountNumber,
      optionId: pos.optionId,
      contractLabel: 'SPY $600C',
      action: 'STC',
      orderType: 'smart_chase',
      side: 'sell',
      positionEffect: 'close',
      quantity: 5,
      filledQuantity: 0,
      limitPriceSubCents: 26_000,
      multiplier: 100,
      state: 'RECONCILING',
      rejectReason: 'timeout',
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    const [executingTrig] = te.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_020_000,
        allowImmediateTrigger: false,
      },
      [pos],
      5_990_000,
    );

    const evalPromise = te.evaluateTick(new Map([['SPY', 6_025_000]]), [pos], livePolicy, pos.accountNumber, 't1');
    await Promise.resolve();
    await Promise.resolve();

    // While executingTrig is in-flight & reconcilingTrig is linked to RECONCILING order, neither is marked FAILED!
    const rec = te.reconcileOnStartup();
    expect(rec).toHaveLength(0);
    expect(ledger.findPriceTriggerById(reconcilingTrig!.id)?.status).toBe('TRIGGERED');
    expect(ledger.findPriceTriggerById(executingTrig!.id)?.status).toBe('TRIGGERED');

    resolveInFlightSubmit();
    await evalPromise;
    expect(ledger.findPriceTriggerById(executingTrig!.id)?.status).toBe('EXECUTED');

    // 2. Opus #4: Rejected submitOrder marks trigger FAILED (not EXECUTED) & restores cancelled OCO sibling
    const rejectMock = makeMockExec();
    rejectMock.submitOrder.mockResolvedValueOnce({
      order: { id: 'local-rej-1', state: 'REJECTED', rejectReason: 'Insufficient contracts' } as unknown as { id: string },
      evaluation: { allowed: true },
      idempotentReplay: false,
      latencyMs: 8,
    });
    const teRej = new TriggerEngine({ ledger, executionEngine: rejectMock.engine, clock });
    const ocoRej = teRej.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        takeProfitUnderlyingSubCents: 6_030_000,
        stopLossUnderlyingSubCents: 5_900_000,
        allowImmediateTrigger: false,
      },
      [pos],
      5_990_000,
    );
    const tpRej = ocoRej.find((t) => t.condition === 'GTE')!;
    const slRej = ocoRej.find((t) => t.condition === 'LTE')!;
    await teRej.evaluateTick(new Map([['SPY', 6_035_000]]), [pos], livePolicy, pos.accountNumber, 'rej-1');
    expect(ledger.findPriceTriggerById(tpRej.id)?.status).toBe('FAILED');
    expect(ledger.findPriceTriggerById(slRej.id)?.status).toBe('ARMED');
    teRej.cancelTrigger(slRej.id, false);

    // 3. Opus #5: Pre-submit CONTRACT_LOCKED ExecutionError re-arms BOTH trigger and its OCO sibling + deterministic refId on flatten
    const lockMock = makeMockExec();
    lockMock.flattenPosition.mockRejectedValueOnce(
      new ExecutionError('Contract locked by active saga', 'CONTRACT_LOCKED', 409),
    );
    const teLock = new TriggerEngine({ ledger, executionEngine: lockMock.engine, clock });
    const ocoLock = teLock.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'FLATTEN',
        confirmTicks: 1,
        takeProfitUnderlyingSubCents: 6_040_000,
        stopLossUnderlyingSubCents: 5_880_000,
        allowImmediateTrigger: false,
      },
      [pos],
      5_990_000,
    );
    const tpLock = ocoLock.find((t) => t.condition === 'GTE')!;
    const slLock = ocoLock.find((t) => t.condition === 'LTE')!;
    await teLock.evaluateTick(new Map([['SPY', 6_045_000]]), [pos], livePolicy, pos.accountNumber, 'lock-1');
    expect(lockMock.flattenPosition).toHaveBeenCalledWith(
      expect.objectContaining({
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        refId: deriveDeterministicUuidV4(`price-trigger:${tpLock.id}`),
      }),
    );
    expect(ledger.findPriceTriggerById(tpLock.id)?.status).toBe('ARMED');
    expect(ledger.findPriceTriggerById(slLock.id)?.status).toBe('ARMED');

    ledger.close();
  });

  it('Pass-3 #4/#5: keeps TRIGGERED while exit order is RECONCILING/SUBMITTING and restores CANCELLED_OCO sibling on reconcileOnStartup failure recovery', async () => {
    const clock = new FakeClock(1_797_270_000_000);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(livePolicy, clock.now());
    const pos = makePosition();

    const toasts: Array<{ level: string; title: string; detail?: string }> = [];
    const mock = makeMockExec();
    const te = new TriggerEngine({
      ledger,
      executionEngine: mock.engine,
      clock,
      onToast: (t) => toasts.push(t),
    });

    // --- Finding #4 (case A): crash before any order was submitted -> FAILED + restores CANCELLED_OCO sibling + warning toast ---
    const ocoCrash = te.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        takeProfitUnderlyingSubCents: 6_100_000,
        stopLossUnderlyingSubCents: 5_900_000,
        allowImmediateTrigger: false,
      },
      [pos],
      5_990_000,
    );
    const tpCrash = ocoCrash.find((t) => t.condition === 'GTE')!;
    const slCrash = ocoCrash.find((t) => t.condition === 'LTE')!;
    // Simulate crash right after tryFirePriceTrigger (tpCrash=TRIGGERED, slCrash=CANCELLED_OCO, no order in DB)
    ledger.tryFirePriceTrigger(tpCrash.id, tpCrash.ocoGroupId, 6_105_000, clock.now());
    expect(ledger.findPriceTriggerById(slCrash.id)?.status).toBe('CANCELLED_OCO');

    const crashRecovered = te.reconcileOnStartup();
    expect(crashRecovered).toHaveLength(1);
    expect(ledger.findPriceTriggerById(tpCrash.id)?.status).toBe('FAILED');
    expect(ledger.findPriceTriggerById(slCrash.id)?.status).toBe('ARMED');
    expect(toasts.some((t) => t.level === 'warning' && /OCO Sibling Restored/i.test(t.title))).toBe(true);
    te.cancelTrigger(slCrash.id, false);
    toasts.length = 0;

    // --- Finding #5 + #4 (case B): submitOrder returns RECONCILING -> trigger stays TRIGGERED; when order resolves to REJECTED, reconcileOnStartup marks FAILED & restores OCO sibling ---
    const ocoRec = te.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        takeProfitUnderlyingSubCents: 6_120_000,
        stopLossUnderlyingSubCents: 5_880_000,
        allowImmediateTrigger: false,
      },
      [pos],
      5_990_000,
    );
    const tpRec = ocoRec.find((t) => t.condition === 'GTE')!;
    const slRec = ocoRec.find((t) => t.condition === 'LTE')!;
    const recOrderId = 'ord-trig-rec-1';
    ledger.insertOrder({
      id: recOrderId,
      refId: deriveDeterministicUuidV4(`price-trigger:${tpRec.id}`),
      payloadHash: 'h-trig-rec',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: pos.accountNumber,
      optionId: pos.optionId,
      contractLabel: 'SPY $600C',
      action: 'STC',
      orderType: 'smart_chase',
      side: 'sell',
      positionEffect: 'close',
      quantity: 5,
      filledQuantity: 0,
      limitPriceSubCents: 26_000,
      multiplier: 100,
      state: 'RECONCILING',
      rejectReason: 'submit timeout',
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    mock.submitOrder.mockResolvedValueOnce({
      order: { id: recOrderId, state: 'RECONCILING' } as unknown as { id: string },
      evaluation: { allowed: true },
      idempotentReplay: false,
      latencyMs: 12,
    });

    await te.evaluateTick(new Map([['SPY', 6_125_000]]), [pos], livePolicy, pos.accountNumber, 'rec-tick-1');
    expect(ledger.findPriceTriggerById(tpRec.id)?.status).toBe('TRIGGERED');
    expect(ledger.findPriceTriggerById(tpRec.id)?.firedOrderId).toBe(recOrderId);
    expect(ledger.findPriceTriggerById(slRec.id)?.status).toBe('CANCELLED_OCO');
    expect(toasts.some((t) => /Trigger Exit Reconciling/i.test(t.title))).toBe(true);

    // While order is still RECONCILING, reconcileOnStartup leaves it TRIGGERED
    expect(te.reconcileOnStartup()).toHaveLength(0);
    expect(ledger.findPriceTriggerById(tpRec.id)?.status).toBe('TRIGGERED');

    // Once background retryStuckReconcilingOrders resolves order to NOT_FOUND_EXPIRED, reconcileOnStartup re-arms exit trigger (bounded retry) + restores OCO sibling!
    ledger.updateOrder(recOrderId, {
      state: 'NOT_FOUND_EXPIRED',
      rejectReason: 'Order not found at broker after reconciliation window',
      updatedAtMs: clock.now() + 15_000,
    });
    toasts.length = 0;
    const finalized = te.reconcileOnStartup();
    expect(finalized).toHaveLength(1);
    expect(ledger.findPriceTriggerById(tpRec.id)?.status).toBe('ARMED');
    expect(ledger.findPriceTriggerById(tpRec.id)?.firedOrderId).toBeNull();
    expect(ledger.findPriceTriggerById(slRec.id)?.status).toBe('ARMED');
    expect(toasts.some((t) => t.level === 'warning' && /OCO Sibling Restored/i.test(t.title))).toBe(true);
    te.cancelTrigger(tpRec.id, true);
    toasts.length = 0;

    // --- Finding #5 (FLATTEN path): flattenPosition returning RECONCILING keeps trigger TRIGGERED until order fills ---
    const [flatRecTrig] = te.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'FLATTEN',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_140_000,
        allowImmediateTrigger: false,
      },
      [pos],
      5_990_000,
    );
    const flatRecOrderId = 'ord-flat-rec-1';
    ledger.insertOrder({
      id: flatRecOrderId,
      refId: deriveDeterministicUuidV4(`price-trigger:${flatRecTrig!.id}`),
      payloadHash: 'h-flat-rec',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: pos.accountNumber,
      optionId: pos.optionId,
      contractLabel: 'SPY $600C',
      action: 'STC',
      orderType: 'limit',
      side: 'sell',
      positionEffect: 'close',
      quantity: 5,
      filledQuantity: 0,
      limitPriceSubCents: 25_900,
      multiplier: 100,
      state: 'RECONCILING',
      rejectReason: 'timeout',
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    mock.flattenPosition.mockResolvedValueOnce({
      sagaId: 'saga-flat-rec',
      alreadyFlat: false,
      haltedForManual: false,
      qtyClosed: 0,
      order: { id: flatRecOrderId, state: 'RECONCILING' } as unknown as { id: string },
    });

    await te.evaluateTick(new Map([['SPY', 6_145_000]]), [pos], livePolicy, pos.accountNumber, 'rec-flat-1');
    expect(ledger.findPriceTriggerById(flatRecTrig!.id)?.status).toBe('TRIGGERED');
    expect(ledger.findPriceTriggerById(flatRecTrig!.id)?.firedOrderId).toBe(flatRecOrderId);
    expect(toasts.some((t) => /Trigger Exit Reconciling/i.test(t.title))).toBe(true);

    // Order resolves to FILLED -> reconcileOnStartup finalizes trigger to EXECUTED
    ledger.updateOrder(flatRecOrderId, {
      state: 'FILLED',
      filledQuantity: 5,
      updatedAtMs: clock.now() + 20_000,
    });
    const flatFinalized = te.reconcileOnStartup();
    expect(flatFinalized).toHaveLength(1);
    expect(ledger.findPriceTriggerById(flatRecTrig!.id)?.status).toBe('EXECUTED');

    ledger.close();
  });

  it('uses faster 2x200ms SMART pace on stop-loss exits (3x300ms on take-profit) and respects 4:00 PM ET close on 0DTE index contracts', async () => {
    // 2026-12-17 16:05 PM ET (21:05 UTC): 0DTE SPXW is CLOSED (4:00 PM ET), while 0DTE SPY & non-0DTE SPXW remain OPEN (4:15 PM ET)
    const clock = new FakeClock(Date.UTC(2026, 11, 17, 21, 5, 0));
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(livePolicy, clock.now());
    const mock = makeMockExec();
    const te = new TriggerEngine({
      ledger,
      executionEngine: mock.engine,
      clock,
      ignoreMarketClosed: false,
    });

    // 1. 0DTE SPXW (expirationDate = 2026-12-17) must NOT fire at 4:05 PM ET
    const spxw0dte = makePosition({
      optionId: 'opt-spxw-0dte',
      symbol: 'SPXW',
      expirationDate: '2026-12-17',
      positionType: 'long',
      optionType: 'call',
      quoteAsOfMs: clock.now(),
    });
    te.createTriggers(
      {
        accountNumber: spxw0dte.accountNumber,
        optionId: spxw0dte.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'LTE',
        targetUnderlyingSubCents: 69_000_000,
        allowImmediateTrigger: false,
      },
      [spxw0dte],
      69_500_000,
    );
    await te.evaluateTick(new Map([['SPXW', 68_900_000]]), [spxw0dte], livePolicy, spxw0dte.accountNumber, 't-closed');
    expect(mock.submitOrder).not.toHaveBeenCalled();

    // 2. Non-0DTE SPXW stop-loss (LTE on Long Call) DOES fire at 4:05 PM ET with 2x200ms + smartFastPace: true!
    const spxwNextDay = makePosition({
      optionId: 'opt-spxw-1dte',
      symbol: 'SPXW',
      expirationDate: '2026-12-18',
      positionType: 'long',
      optionType: 'call',
      quoteAsOfMs: clock.now(),
    });
    te.createTriggers(
      {
        accountNumber: spxwNextDay.accountNumber,
        optionId: spxwNextDay.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'LTE',
        targetUnderlyingSubCents: 69_000_000,
        allowImmediateTrigger: false,
      },
      [spxwNextDay],
      69_500_000,
    );
    await te.evaluateTick(new Map([['SPXW', 68_900_000]]), [spxwNextDay], livePolicy, spxwNextDay.accountNumber, 't-sl-call');
    expect(mock.submitOrder).toHaveBeenCalledTimes(1);
    const slCallIntent = (
      mock.submitOrder.mock.calls[0] as unknown as Array<{
        intent: {
          smartMaxSteps?: number;
          smartStepIntervalMs?: number;
          smartFastPace?: boolean;
          smartFallbackToMarket?: boolean;
        };
      }>
    )[0]!.intent;
    expect(slCallIntent.smartMaxSteps).toBe(2);
    expect(slCallIntent.smartStepIntervalMs).toBeUndefined();
    expect(slCallIntent.smartFastPace).toBe(true);
    expect(slCallIntent.smartFallbackToMarket).toBe(true);

    // 3. Long Put stop-loss (GTE) also uses 2x200ms + smartFastPace, while Take-Profit (LTE) keeps 3x300ms
    const spyPut = makePosition({
      optionId: 'opt-spy-0dte-p',
      symbol: 'SPY',
      expirationDate: '2026-12-17',
      positionType: 'long',
      optionType: 'put',
      quoteAsOfMs: clock.now(),
    });
    te.createTriggers(
      {
        accountNumber: spyPut.accountNumber,
        optionId: spyPut.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_050_000,
        allowImmediateTrigger: false,
      },
      [spyPut],
      6_000_000,
    );
    await te.evaluateTick(new Map([['SPY', 6_060_000]]), [spyPut], livePolicy, spyPut.accountNumber, 't-sl-put');
    expect(mock.submitOrder).toHaveBeenCalledTimes(2);
    const slPutIntent = (
      mock.submitOrder.mock.calls[1] as unknown as Array<{
        intent: {
          smartMaxSteps?: number;
          smartStepIntervalMs?: number;
          smartFastPace?: boolean;
          smartFallbackToMarket?: boolean;
        };
      }>
    )[0]!.intent;
    expect(slPutIntent.smartMaxSteps).toBe(2);
    expect(slPutIntent.smartStepIntervalMs).toBeUndefined();
    expect(slPutIntent.smartFastPace).toBe(true);
    expect(slPutIntent.smartFallbackToMarket).toBe(true);

    // Take-Profit (LTE on Long Put) keeps 3x300ms without smartFastPace
    te.createTriggers(
      {
        accountNumber: spyPut.accountNumber,
        optionId: spyPut.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'LTE',
        targetUnderlyingSubCents: 5_950_000,
        allowImmediateTrigger: false,
      },
      [spyPut],
      6_000_000,
    );
    await te.evaluateTick(new Map([['SPY', 5_940_000]]), [spyPut], livePolicy, spyPut.accountNumber, 't-tp-put');
    expect(mock.submitOrder).toHaveBeenCalledTimes(3);
    const tpPutIntent = (
      mock.submitOrder.mock.calls[2] as unknown as Array<{
        intent: {
          smartMaxSteps?: number;
          smartStepIntervalMs?: number;
          smartFastPace?: boolean;
          smartFallbackToMarket?: boolean;
        };
      }>
    )[0]!.intent;
    expect(tpPutIntent.smartMaxSteps).toBe(3);
    expect(tpPutIntent.smartStepIntervalMs).toBeUndefined();
    expect(tpPutIntent.smartFastPace).toBeUndefined();
    expect(tpPutIntent.smartFallbackToMarket).toBe(false);

    ledger.close();
  });

  it('Round-1 audit: preserves CANCELLED_OCO on same-tick OCO fill, disarms expired contracts without spin-loop, handles NEEDS_MANUAL_INTERVENTION & unfilled CANCELLED, and holds REPLACING in reconcileOnStartup', async () => {
    const clock = new FakeClock(1_797_270_000_000); // Mon 2026-12-14 12:40 ET
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(livePolicy, clock.now());

    // 1. OCO race: both triggers hit on the SAME tick (via allowImmediateTrigger), leg A fills & flattens position ->
    //    leg B MUST remain CANCELLED_OCO (NOT overwritten to CANCELLED_FLAT!)
    const pos = makePosition({ quantity: 5, availableQty: 5 });
    let livePositions: OptionPosition[] = [pos];
    const mock = makeMockExec();
    mock.submitOrder.mockImplementationOnce(async () => {
      livePositions = []; // simulates immediate fill flattening the position
      return {
        order: { id: 'ord-oco-fill', state: 'FILLED', filledQuantity: 5 } as unknown as { id: string },
        evaluation: { allowed: true },
        idempotentReplay: false,
        latencyMs: 10,
      };
    });
    const te = new TriggerEngine({
      ledger,
      executionEngine: mock.engine,
      clock,
      getPositions: () => livePositions,
    });
    const ocoBoth = te.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        takeProfitUnderlyingSubCents: 5_900_000, // GTE $590 (met at $600)
        stopLossUnderlyingSubCents: 6_100_000,   // LTE $610 (also met at $600)
        allowImmediateTrigger: true,
      },
      [pos],
      6_000_000,
    );
    await te.evaluateTick(new Map([['SPY', 6_000_000]]), livePositions, livePolicy, pos.accountNumber, 'oco-both');
    expect(mock.submitOrder).toHaveBeenCalledTimes(1);
    const legA = ledger.findPriceTriggerById(ocoBoth[0]!.id)!;
    const legB = ledger.findPriceTriggerById(ocoBoth[1]!.id)!;
    expect(legA.status).toBe('EXECUTED');
    expect(legB.status).toBe('CANCELLED_OCO');

    // 2. Expired contract (dte < 0) auto-disarms cleanly to FAILED without firing or re-arming infinitely
    const expiredPos = makePosition({
      optionId: 'opt-spy-expired',
      expirationDate: '2026-12-10', // 4 days in the past
    });
    livePositions = [expiredPos];
    const [expTrig] = te.createTriggers(
      {
        accountNumber: expiredPos.accountNumber,
        optionId: expiredPos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_020_000,
        allowImmediateTrigger: false,
      },
      [expiredPos],
      5_990_000,
    );
    await te.evaluateTick(new Map([['SPY', 6_050_000]]), livePositions, livePolicy, expiredPos.accountNumber, 'exp-1');
    expect(mock.submitOrder).toHaveBeenCalledTimes(1); // still 1 (never called for expired)
    expect(ledger.findPriceTriggerById(expTrig!.id)?.status).toBe('FAILED');
    expect(ledger.findPriceTriggerById(expTrig!.id)?.statusReason).toMatch(/expired/i);

    // 3. Permanent GuardRejectedError (CONTRACT_EXPIRED) marks FAILED instead of re-arming
    const activePos = makePosition({ optionId: 'opt-spy-active', expirationDate: '2026-12-18' });
    livePositions = [activePos];
    mock.submitOrder.mockRejectedValueOnce(
      new GuardRejectedError({
        allowed: false,
        checks: [{ allowed: false, code: 'CONTRACT_EXPIRED', severity: 'BLOCK', message: 'Expired' }],
        estimatedNotionalCents: 0,
        estimatedCollateralCents: 0,
        spreadBps: 0,
        quoteAgeMs: 0,
        effectiveMaxOrderNotionalCents: 100_000,
      }),
    );
    const [permTrig] = te.createTriggers(
      {
        accountNumber: activePos.accountNumber,
        optionId: activePos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_020_000,
        allowImmediateTrigger: false,
      },
      [activePos],
      5_990_000,
    );
    await te.evaluateTick(new Map([['SPY', 6_050_000]]), livePositions, livePolicy, activePos.accountNumber, 'perm-1');
    expect(ledger.findPriceTriggerById(permTrig!.id)?.status).toBe('FAILED');

    // 4. NEEDS_MANUAL_INTERVENTION holds trigger in TRIGGERED; CANCELLED with 0 fills marks FAILED & restores OCO sibling
    mock.submitOrder.mockResolvedValueOnce({
      order: { id: 'ord-manual-1', state: 'NEEDS_MANUAL_INTERVENTION', filledQuantity: 0 } as unknown as { id: string },
      evaluation: { allowed: true },
      idempotentReplay: false,
      latencyMs: 12,
    });
    const [manualTrig] = te.createTriggers(
      {
        accountNumber: activePos.accountNumber,
        optionId: activePos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_030_000,
        allowImmediateTrigger: false,
      },
      [activePos],
      5_990_000,
    );
    await te.evaluateTick(new Map([['SPY', 6_060_000]]), livePositions, livePolicy, activePos.accountNumber, 'man-1');
    expect(ledger.findPriceTriggerById(manualTrig!.id)?.status).toBe('TRIGGERED');

    mock.submitOrder.mockResolvedValueOnce({
      order: {
        id: 'ord-cancelled-0',
        state: 'CANCELLED',
        filledQuantity: 0,
        rejectReason: 'Preempted by Cancel All',
      } as unknown as { id: string },
      evaluation: { allowed: true },
      idempotentReplay: false,
      latencyMs: 9,
    });
    const ocoCancel = te.createTriggers(
      {
        accountNumber: activePos.accountNumber,
        optionId: activePos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        takeProfitUnderlyingSubCents: 6_040_000,
        stopLossUnderlyingSubCents: 5_900_000,
        allowImmediateTrigger: false,
      },
      [activePos],
      5_990_000,
    );
    const tpCancel = ocoCancel.find((t) => t.condition === 'GTE')!;
    const slCancel = ocoCancel.find((t) => t.condition === 'LTE')!;
    await te.evaluateTick(new Map([['SPY', 6_070_000]]), livePositions, livePolicy, activePos.accountNumber, 'canc-1');
    expect(ledger.findPriceTriggerById(tpCancel.id)?.status).toBe('FAILED');
    expect(ledger.findPriceTriggerById(slCancel.id)?.status).toBe('ARMED');
    te.cancelTrigger(slCancel.id, false);

    // 5. reconcileOnStartup holds TRIGGERED when linked order is in REPLACING / CANCEL_REQUESTED
    const [repTrig] = te.createTriggers(
      {
        accountNumber: activePos.accountNumber,
        optionId: activePos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_090_000,
        allowImmediateTrigger: false,
      },
      [activePos],
      5_990_000,
    );
    ledger.tryFirePriceTrigger(repTrig!.id, null, 6_095_000, clock.now());
    ledger.insertOrder({
      id: 'ord-replacing-1',
      refId: deriveDeterministicUuidV4(`price-trigger:${repTrig!.id}`),
      payloadHash: 'h-rep',
      brokerOrderId: 'brk-rep-1',
      parentOrderId: null,
      sagaId: null,
      accountNumber: activePos.accountNumber,
      optionId: activePos.optionId,
      contractLabel: 'SPY $600C',
      action: 'STC',
      orderType: 'smart_chase',
      side: 'sell',
      positionEffect: 'close',
      quantity: 5,
      filledQuantity: 0,
      limitPriceSubCents: 26_000,
      multiplier: 100,
      state: 'REPLACING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    expect(te.reconcileOnStartup().some((t) => t.id === repTrig!.id)).toBe(false);
    expect(ledger.findPriceTriggerById(repTrig!.id)?.status).toBe('TRIGGERED');

    ledger.close();
  });

  it('Round-2 audit: holds CANCEL_REQUESTED/REPLACING exits in TRIGGERED, supports SPXW->SPX quote alias, and toasts on 0 available qty', async () => {
    const clock = new FakeClock(1_797_270_000_000); // Mon 2026-12-14 12:40 ET
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(livePolicy, clock.now());

    const toasts: Array<{ level: string; title: string; detail?: string }> = [];
    const mock = makeMockExec();
    const pos = makePosition({ optionId: 'opt-spy-r2', quantity: 5, availableQty: 5 });
    let livePositions: OptionPosition[] = [pos];

    const te = new TriggerEngine({
      ledger,
      executionEngine: mock.engine,
      clock,
      getPositions: () => livePositions,
      onToast: (t) => toasts.push(t),
    });

    // 1. Preempted submitOrder returning CANCEL_REQUESTED holds trigger in TRIGGERED (NOT EXECUTED!)
    const ocoPreempt = te.createTriggers(
      {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        takeProfitUnderlyingSubCents: 6_020_000,
        stopLossUnderlyingSubCents: 5_900_000,
        allowImmediateTrigger: false,
      },
      [pos],
      5_990_000,
    );
    const tpPreempt = ocoPreempt.find((t) => t.condition === 'GTE')!;
    const slPreempt = ocoPreempt.find((t) => t.condition === 'LTE')!;
    const preemptOrdId = 'ord-cancel-req-1';
    ledger.insertOrder({
      id: preemptOrdId,
      refId: deriveDeterministicUuidV4(`price-trigger:${tpPreempt.id}`),
      payloadHash: 'h-cr',
      brokerOrderId: 'brk-cr-1',
      parentOrderId: null,
      sagaId: null,
      accountNumber: pos.accountNumber,
      optionId: pos.optionId,
      contractLabel: 'SPY $600C',
      action: 'STC',
      orderType: 'smart_chase',
      side: 'sell',
      positionEffect: 'close',
      quantity: 5,
      filledQuantity: 0,
      limitPriceSubCents: 26_000,
      multiplier: 100,
      state: 'CANCEL_REQUESTED',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    mock.submitOrder.mockResolvedValueOnce({
      order: { id: preemptOrdId, state: 'CANCEL_REQUESTED', filledQuantity: 0 } as unknown as { id: string },
      evaluation: { allowed: true },
      idempotentReplay: false,
      latencyMs: 6,
    });

    await te.evaluateTick(new Map([['SPY', 6_025_000]]), livePositions, livePolicy, pos.accountNumber, 'cr-1');
    expect(ledger.findPriceTriggerById(tpPreempt.id)?.status).toBe('TRIGGERED');
    expect(ledger.findPriceTriggerById(slPreempt.id)?.status).toBe('CANCELLED_OCO');

    // Once broker confirms CANCELLED (0 fills), reconcileOnStartup marks FAILED and restores OCO sibling!
    ledger.updateOrder(preemptOrdId, { state: 'CANCELLED', filledQuantity: 0, updatedAtMs: clock.now() + 1_000 });
    const recovered = te.reconcileOnStartup();
    expect(recovered.some((t) => t.id === tpPreempt.id && t.status === 'FAILED')).toBe(true);
    expect(ledger.findPriceTriggerById(slPreempt.id)?.status).toBe('ARMED');
    te.cancelTrigger(slPreempt.id, false);

    // 2. SPXW trigger evaluates cleanly when underlyingPricesSubCents is keyed by canonical SPX quote
    const spxwPos = makePosition({
      optionId: 'opt-spxw-r2',
      symbol: 'SPXW',
      expirationDate: '2026-12-18',
      positionType: 'long',
      optionType: 'call',
      quantity: 2,
      availableQty: 2,
    });
    livePositions = [pos, spxwPos];
    const [spxwTrig] = te.createTriggers(
      {
        accountNumber: spxwPos.accountNumber,
        optionId: spxwPos.optionId,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        condition: 'GTE',
        targetUnderlyingSubCents: 60_500_000,
        allowImmediateTrigger: false,
      },
      livePositions,
      60_000_000,
    );
    mock.submitOrder.mockResolvedValueOnce({
      order: { id: 'ord-spxw-ok', state: 'ACCEPTED_WORKING', filledQuantity: 0 } as unknown as { id: string },
      evaluation: { allowed: true },
      idempotentReplay: false,
      latencyMs: 8,
    });
    await te.evaluateTick(new Map([['SPX', 60_600_000]]), livePositions, livePolicy, spxwPos.accountNumber, 'spx-alias-1');
    expect(ledger.findPriceTriggerById(spxwTrig!.id)?.status).toBe('EXECUTED');

    // 3. Partial SMART exit with availableQty=0 routes through flattenPosition(maxQuantity=3) so locked contracts are freed and closed
    const lockedPos = makePosition({ optionId: 'opt-locked-r2', quantity: 5, availableQty: 0, workingCloseQty: 5 });
    livePositions = [lockedPos];
    toasts.length = 0;
    mock.flattenPosition.mockClear();
    const ocoZeroAvail = te.createTriggers(
      {
        accountNumber: lockedPos.accountNumber,
        optionId: lockedPos.optionId,
        exitPercent: 50,
        exitStyle: 'SMART',
        confirmTicks: 1,
        takeProfitUnderlyingSubCents: 6_030_000,
        stopLossUnderlyingSubCents: 5_900_000,
        allowImmediateTrigger: false,
      },
      livePositions,
      5_990_000,
    );
    const tpZero = ocoZeroAvail.find((t) => t.condition === 'GTE')!;
    const slZero = ocoZeroAvail.find((t) => t.condition === 'LTE')!;
    // First simulate flatten halting for manual verification -> marks FAILED and restores OCO sibling
    mock.flattenPosition.mockResolvedValueOnce({
      sagaId: 'saga-flat-halt',
      alreadyFlat: false,
      qtyClosed: 0,
      order: { id: 'ord-halt' },
      haltedForManual: true,
    });
    await te.evaluateTick(new Map([['SPY', 6_040_000]]), livePositions, livePolicy, lockedPos.accountNumber, 'zero-avail-1');
    expect(mock.flattenPosition).toHaveBeenCalledWith(
      expect.objectContaining({ optionId: lockedPos.optionId, maxQuantity: 3 }),
    );
    expect(ledger.findPriceTriggerById(tpZero.id)?.status).toBe('FAILED');
    expect(ledger.findPriceTriggerById(slZero.id)?.status).toBe('ARMED');

    // Now test successful partial flatten on locked contracts via SL hit
    mock.flattenPosition.mockResolvedValueOnce({
      sagaId: 'saga-flat-ok',
      alreadyFlat: false,
      qtyClosed: 3,
      order: { id: 'ord-partial-flat' },
      haltedForManual: false,
    });
    await te.evaluateTick(new Map([['SPY', 5_890_000]]), livePositions, livePolicy, lockedPos.accountNumber, 'zero-avail-2');
    expect(mock.flattenPosition).toHaveBeenLastCalledWith(
      expect.objectContaining({ optionId: lockedPos.optionId, maxQuantity: 3 }),
    );
    expect(ledger.findPriceTriggerById(slZero.id)?.status).toBe('EXECUTED');

    ledger.close();
  });

  describe('OPTION_MARK Triggers (Active Trader Price Ladder Stops, OCO Brackets & Stop Entries)', () => {
    function makeQuote(overrides: Partial<OptionContractQuote> = {}): OptionContractQuote {
      return {
        optionId: 'opt-spy-600c',
        chainId: 'chain-spy',
        symbol: 'SPY',
        expirationDate: '2026-12-18',
        strikeSubCents: 6_000_000,
        optionType: 'call',
        multiplier: 100,
        minTicks: PENNY_MIN_TICKS,
        bidSubCents: 16_000,
        askSubCents: 16_400,
        markSubCents: 16_200,
        lastTradeSubCents: 16_200,
        priorCloseSubCents: 15_000,
        quoteAsOfMs: 1_797_270_000_000,
        ...overrides,
      };
    }

    it('OPTION_MARK Sell Stop-Loss: LTE $1.45 on held long option fires SMART exit when live option mark hits $1.44', async () => {
      const clock = new FakeClock(1_797_270_000_000); // Mon 2026-12-14 12:40 ET
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mock = makeMockExec();

      const quotes = new Map<string, OptionContractQuote>([
        ['opt-spy-600c', makeQuote({ bidSubCents: 16_000, askSubCents: 16_400, markSubCents: 16_200 })],
      ]);
      const pos = makePosition({
        optionId: 'opt-spy-600c',
        quantity: 4,
        availableQty: 4,
        bidSubCents: 16_000,
        askSubCents: 16_400,
        markSubCents: 16_200,
      });

      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        getQuote: (id) => quotes.get(id) ?? null,
      });

      // Immediate-trigger guard validates against live OPTION mark ($1.62), NOT underlying price
      expect(() =>
        te.createTriggers(
          {
            accountNumber: pos.accountNumber,
            optionId: pos.optionId,
            priceBasis: 'OPTION_MARK',
            triggerRole: 'EXIT',
            exitPercent: 100,
            exitStyle: 'SMART',
            confirmTicks: 1,
            condition: 'LTE',
            targetUnderlyingSubCents: 17_000, // $1.70 already met at mark $1.62
            allowImmediateTrigger: false,
          },
          [pos],
          6_000_000,
        ),
      ).toThrow(/already met/i);

      const [sl] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          condition: 'LTE',
          targetUnderlyingSubCents: 14_500, // $1.45
          allowImmediateTrigger: false,
        },
        [pos],
        6_000_000,
      );

      expect(sl!.priceBasis).toBe('OPTION_MARK');
      expect(sl!.triggerRole).toBe('EXIT');
      expect(sl!.quantity).toBeNull();
      expect(te.getArmedOptionIds(pos.accountNumber)).toEqual([pos.optionId]);
      expect(te.getArmedUnderlyingSymbols(pos.accountNumber)).toEqual([]);

      // Option mark ticks to $1.50 -> stays ARMED
      quotes.set(
        pos.optionId,
        makeQuote({ bidSubCents: 14_800, askSubCents: 15_200, markSubCents: 15_000, quoteAsOfMs: clock.now() + 500 }),
      );
      await te.evaluateTick(new Map(), [pos], livePolicy, pos.accountNumber, 'opt-tick-1');
      expect(mock.submitOrder).not.toHaveBeenCalled();

      // Option mark drops to $1.44 -> fires SMART STC exit (fast stop-loss pace)
      clock.advance(1_000);
      quotes.set(
        pos.optionId,
        makeQuote({ bidSubCents: 14_200, askSubCents: 14_600, markSubCents: 14_400, quoteAsOfMs: clock.now() }),
      );
      await te.evaluateTick(new Map(), [pos], livePolicy, pos.accountNumber, 'opt-tick-2');

      expect(mock.submitOrder).toHaveBeenCalledTimes(1);
      const callArg = (
        mock.submitOrder.mock.calls[0] as unknown as Array<{
          intent: {
            action: string;
            orderType: string;
            quantity: number;
            limitPriceSubCents: number;
            smartFastPace?: boolean;
          };
        }>
      )[0]!;
      expect(callArg.intent.action).toBe('STC');
      expect(callArg.intent.orderType).toBe('smart_chase');
      expect(callArg.intent.quantity).toBe(4);
      expect(callArg.intent.limitPriceSubCents).toBe(14_400);
      expect(callArg.intent.smartFastPace).toBe(true);

      const persisted = ledger.findPriceTriggerById(sl!.id)!;
      expect(persisted.status).toBe('EXECUTED');
      expect(persisted.priceBasis).toBe('OPTION_MARK');
      expect(persisted.triggerRole).toBe('EXIT');
      expect(te.getArmedOptionIds(pos.accountNumber)).toEqual([]);

      ledger.close();
    });

    it('OPTION_MARK OCO Bracket: TP GTE $2.20 + SL LTE $1.45 fires exit on TP and cancels SL (plus atomic drag-to-move target)', async () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mock = makeMockExec();

      // Use a Long PUT to verify OPTION_MARK OCO defaults TP=GTE and SL=LTE even for puts!
      const quotes = new Map<string, OptionContractQuote>([
        [
          'opt-spy-600p',
          makeQuote({
            optionId: 'opt-spy-600p',
            optionType: 'put',
            bidSubCents: 17_800,
            askSubCents: 18_200,
            markSubCents: 18_000,
          }),
        ],
      ]);
      const putPos = makePosition({
        optionId: 'opt-spy-600p',
        optionType: 'put',
        positionType: 'long',
        quantity: 3,
        availableQty: 3,
        bidSubCents: 17_800,
        askSubCents: 18_200,
        markSubCents: 18_000,
      });

      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        getQuote: (id) => quotes.get(id) ?? null,
      });

      const created = te.createTriggers(
        {
          accountNumber: putPos.accountNumber,
          optionId: putPos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 22_000, // $2.20 (GTE)
          stopLossUnderlyingSubCents: 14_500, // $1.45 (LTE)
          allowImmediateTrigger: false,
        },
        [putPos],
        6_000_000,
      );

      expect(created).toHaveLength(2);
      const tp = created.find((t) => t.condition === 'GTE')!;
      const sl = created.find((t) => t.condition === 'LTE')!;
      expect(tp.targetUnderlyingSubCents).toBe(22_000);
      expect(sl.targetUnderlyingSubCents).toBe(14_500);
      expect(tp.ocoGroupId).toBeTruthy();
      expect(tp.ocoGroupId).toBe(sl.ocoGroupId);

      // Drag-to-move SL from $1.45 to $1.55 via updateTriggerTarget
      const movedSl = te.updateTriggerTarget(sl.id, 15_500, false);
      expect(movedSl.targetUnderlyingSubCents).toBe(15_500);
      expect(ledger.findPriceTriggerById(sl.id)?.targetUnderlyingSubCents).toBe(15_500);

      // Mark ticks to $2.05 -> neither leg fires
      clock.advance(500);
      quotes.set(
        putPos.optionId,
        makeQuote({
          optionId: putPos.optionId,
          optionType: 'put',
          bidSubCents: 20_300,
          askSubCents: 20_700,
          markSubCents: 20_500,
          quoteAsOfMs: clock.now(),
        }),
      );
      await te.evaluateTick(new Map(), [putPos], livePolicy, putPos.accountNumber, 'oco-opt-1');
      expect(mock.submitOrder).not.toHaveBeenCalled();

      // Mark rallies to $2.21 -> fires TP exit & auto-cancels SL sibling as CANCELLED_OCO!
      clock.advance(500);
      quotes.set(
        putPos.optionId,
        makeQuote({
          optionId: putPos.optionId,
          optionType: 'put',
          bidSubCents: 21_900,
          askSubCents: 22_300,
          markSubCents: 22_100,
          quoteAsOfMs: clock.now(),
        }),
      );
      await te.evaluateTick(new Map(), [putPos], livePolicy, putPos.accountNumber, 'oco-opt-2');

      expect(mock.submitOrder).toHaveBeenCalledTimes(1);
      const callArg = (
        mock.submitOrder.mock.calls[0] as unknown as Array<{
          intent: { action: string; orderType: string; quantity: number; smartFastPace?: boolean };
        }>
      )[0]!;
      expect(callArg.intent.action).toBe('STC');
      expect(callArg.intent.orderType).toBe('smart_chase');
      expect(callArg.intent.quantity).toBe(3);
      expect(callArg.intent.smartFastPace).toBeUndefined(); // TP uses standard 3x300ms pace

      expect(ledger.findPriceTriggerById(tp.id)?.status).toBe('EXECUTED');
      expect(ledger.findPriceTriggerById(sl.id)?.status).toBe('CANCELLED_OCO');

      ledger.close();
    });

    it('OPTION_MARK Buy Stop-Entry: ENTRY_BUY GTE $1.85 when flat fires BTO when live option mark hits $1.86', async () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mock = makeMockExec();

      const quotes = new Map<string, OptionContractQuote>();
      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        getQuote: (id) => quotes.get(id) ?? null,
      });

      // Missing quote throws 422 QUOTE_UNAVAILABLE
      expect(() =>
        te.createTriggers(
          {
            accountNumber: 'RH-AG-4821',
            optionId: 'opt-spy-605c',
            priceBasis: 'OPTION_MARK',
            triggerRole: 'ENTRY_BUY',
            quantity: 2,
            exitStyle: 'SMART',
            confirmTicks: 1,
            condition: 'GTE',
            targetUnderlyingSubCents: 18_500,
            allowImmediateTrigger: false,
          },
          [], // flat!
          null,
        ),
      ).toThrow(/quote unavailable/i);

      // Populate live option quote at mark $1.65 (bid $1.64 / ask $1.66)
      quotes.set(
        'opt-spy-605c',
        makeQuote({
          optionId: 'opt-spy-605c',
          strikeSubCents: 6_050_000,
          bidSubCents: 16_400,
          askSubCents: 16_600,
          markSubCents: 16_500,
          quoteAsOfMs: clock.now(),
        }),
      );

      const [entryTrig] = te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          optionId: 'opt-spy-605c',
          priceBasis: 'OPTION_MARK',
          triggerRole: 'ENTRY_BUY',
          quantity: 2,
          exitStyle: 'SMART',
          confirmTicks: 1,
          condition: 'GTE',
          targetUnderlyingSubCents: 18_500, // $1.85 breakout stop entry
          allowImmediateTrigger: false,
        },
        [], // flat!
        null,
      );

      expect(entryTrig!.priceBasis).toBe('OPTION_MARK');
      expect(entryTrig!.triggerRole).toBe('ENTRY_BUY');
      expect(entryTrig!.quantity).toBe(2);
      expect(te.getArmedOptionIds('RH-AG-4821')).toEqual(['opt-spy-605c']);

      // Mark at $1.75 while flat -> MUST NOT disarm as CANCELLED_FLAT and must not fire yet
      clock.advance(500);
      quotes.set(
        'opt-spy-605c',
        makeQuote({
          optionId: 'opt-spy-605c',
          strikeSubCents: 6_050_000,
          bidSubCents: 17_400,
          askSubCents: 17_600,
          markSubCents: 17_500,
          quoteAsOfMs: clock.now(),
        }),
      );
      await te.evaluateTick(new Map(), [], livePolicy, 'RH-AG-4821', 'entry-tick-1');
      expect(mock.submitOrder).not.toHaveBeenCalled();
      expect(ledger.findPriceTriggerById(entryTrig!.id)?.status).toBe('ARMED');

      // Mark breaks above $1.85 to $1.86 (ask $1.87) -> fires BTO 2x smart_chase with 0DTE & wide-spread acks!
      clock.advance(500);
      quotes.set(
        'opt-spy-605c',
        makeQuote({
          optionId: 'opt-spy-605c',
          strikeSubCents: 6_050_000,
          bidSubCents: 18_500,
          askSubCents: 18_700,
          markSubCents: 18_600,
          quoteAsOfMs: clock.now(),
        }),
      );
      await te.evaluateTick(new Map(), [], livePolicy, 'RH-AG-4821', 'entry-tick-2');

      expect(mock.submitOrder).toHaveBeenCalledTimes(1);
      const callArg = (
        mock.submitOrder.mock.calls[0] as unknown as Array<{
          intent: {
            action: string;
            orderType: string;
            quantity: number;
            limitPriceSubCents: number;
            ack0dte: boolean;
            ackWideSpread: boolean;
            ackCollarOverride: boolean;
          };
        }>
      )[0]!;
      expect(callArg.intent.action).toBe('BTO');
      expect(callArg.intent.orderType).toBe('smart_chase');
      expect(callArg.intent.quantity).toBe(2);
      expect(callArg.intent.limitPriceSubCents).toBe(18_700); // live ask
      expect(callArg.intent.ack0dte).toBe(true);
      expect(callArg.intent.ackWideSpread).toBe(false);
      expect(callArg.intent.ackCollarOverride).toBe(false);

      const persisted = ledger.findPriceTriggerById(entryTrig!.id)!;
      expect(persisted.status).toBe('EXECUTED');
      expect(persisted.quantity).toBe(2);
      expect(persisted.triggerRole).toBe('ENTRY_BUY');
      expect(persisted.priceBasis).toBe('OPTION_MARK');

      // Also verify ENTRY_BUY chooses BTC when holding sufficient short position, and ENTRY_SELL chooses STC vs STO
      const shortPos = makePosition({
        optionId: 'opt-spy-605c',
        positionType: 'short',
        quantity: 3,
        availableQty: 3,
      });
      const [btcTrig] = te.createTriggers(
        {
          accountNumber: shortPos.accountNumber,
          optionId: shortPos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'ENTRY_BUY',
          quantity: 2,
          exitStyle: 'MKT',
          confirmTicks: 1,
          condition: 'GTE',
          targetUnderlyingSubCents: 19_500,
          allowImmediateTrigger: false,
        },
        [shortPos],
        null,
      );
      clock.advance(500);
      quotes.set(
        'opt-spy-605c',
        makeQuote({
          optionId: 'opt-spy-605c',
          strikeSubCents: 6_050_000,
          bidSubCents: 19_500,
          askSubCents: 19_700,
          markSubCents: 19_600,
          quoteAsOfMs: clock.now(),
        }),
      );
      await te.evaluateTick(new Map(), [shortPos], livePolicy, shortPos.accountNumber, 'entry-btc-1');
      expect(mock.submitOrder).toHaveBeenCalledTimes(2);
      const btcCall = (
        mock.submitOrder.mock.calls[1] as unknown as Array<{
          intent: { action: string; orderType: string; quantity: number };
        }>
      )[0]!;
      expect(btcCall.intent.action).toBe('BTC');
      expect(btcCall.intent.orderType).toBe('market');
      expect(btcCall.intent.quantity).toBe(2);
      expect(ledger.findPriceTriggerById(btcTrig!.id)?.status).toBe('EXECUTED');

      // Review fix regressions:
      // (a) ENTRY_SELL with qty > availableQty while holding long fails cleanly instead of flipping to STO
      const longPartial = makePosition({
        optionId: 'opt-spy-605c',
        positionType: 'long',
        quantity: 5,
        availableQty: 2,
      });
      const [conflictTrig] = te.createTriggers(
        {
          accountNumber: longPartial.accountNumber,
          optionId: longPartial.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'ENTRY_SELL',
          quantity: 5,
          exitStyle: 'SMART',
          confirmTicks: 1,
          condition: 'LTE',
          targetUnderlyingSubCents: 19_000,
          allowImmediateTrigger: false,
        },
        [longPartial],
        null,
      );
      clock.advance(500);
      quotes.set(
        'opt-spy-605c',
        makeQuote({
          optionId: 'opt-spy-605c',
          strikeSubCents: 6_050_000,
          bidSubCents: 18_800,
          askSubCents: 19_000,
          markSubCents: 18_900,
          quoteAsOfMs: clock.now(),
        }),
      );
      await te.evaluateTick(new Map(), [longPartial], livePolicy, longPartial.accountNumber, 'entry-conflict-1');
      expect(mock.submitOrder).toHaveBeenCalledTimes(2); // NOT called!
      expect(ledger.findPriceTriggerById(conflictTrig!.id)?.status).toBe('FAILED');

      // (b) Opening risk-guard rejection (INSUFFICIENT_OPTIONS_BUYING_POWER) marks ENTRY_BUY FAILED (no spam re-arm)
      mock.submitOrder.mockRejectedValueOnce(
        new GuardRejectedError({
          allowed: false,
          checks: [
            {
              allowed: false,
              code: 'INSUFFICIENT_OPTIONS_BUYING_POWER',
              severity: 'BLOCK',
              message: 'Insufficient BP',
            },
          ],
          estimatedNotionalCents: 50_000,
          estimatedCollateralCents: 0,
          spreadBps: 50,
          quoteAgeMs: 100,
          effectiveMaxOrderNotionalCents: 10_000,
        }),
      );
      const [bpTrig] = te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          optionId: 'opt-spy-605c',
          priceBasis: 'OPTION_MARK',
          triggerRole: 'ENTRY_BUY',
          quantity: 1,
          exitStyle: 'SMART',
          confirmTicks: 1,
          condition: 'GTE',
          targetUnderlyingSubCents: 19_500,
          allowImmediateTrigger: false,
        },
        [],
        null,
      );
      clock.advance(500);
      quotes.set(
        'opt-spy-605c',
        makeQuote({
          optionId: 'opt-spy-605c',
          strikeSubCents: 6_050_000,
          bidSubCents: 19_500,
          askSubCents: 19_700,
          markSubCents: 19_600,
          quoteAsOfMs: clock.now(),
        }),
      );
      await te.evaluateTick(new Map(), [], livePolicy, 'RH-AG-4821', 'entry-bp-1');
      expect(ledger.findPriceTriggerById(bpTrig!.id)?.status).toBe('FAILED');

      ledger.close();
    });

    it('Trailing Stop ($ fixed offset & % bps): ratchets watermark and stop target in SQLite on new peaks/troughs and fires on pullback', async () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mock = makeMockExec();

      const quotes = new Map<string, OptionContractQuote>([
        [
          'opt-spy-trail-dol',
          makeQuote({
            optionId: 'opt-spy-trail-dol',
            bidSubCents: 19_900,
            askSubCents: 20_100,
            markSubCents: 20_000, // $2.00
            quoteAsOfMs: clock.now(),
          }),
        ],
        [
          'opt-spy-trail-pct',
          makeQuote({
            optionId: 'opt-spy-trail-pct',
            bidSubCents: 19_900,
            askSubCents: 20_100,
            markSubCents: 20_000, // $2.00
            quoteAsOfMs: clock.now(),
          }),
        ],
        [
          'opt-spy-trail-short',
          makeQuote({
            optionId: 'opt-spy-trail-short',
            bidSubCents: 29_900,
            askSubCents: 30_100,
            markSubCents: 30_000, // $3.00
            quoteAsOfMs: clock.now(),
          }),
        ],
      ]);

      const posDol = makePosition({
        optionId: 'opt-spy-trail-dol',
        positionType: 'long',
        quantity: 2,
        availableQty: 2,
        markSubCents: 20_000,
      });
      const posPct = makePosition({
        optionId: 'opt-spy-trail-pct',
        positionType: 'long',
        quantity: 3,
        availableQty: 3,
        markSubCents: 20_000,
      });
      const posShort = makePosition({
        optionId: 'opt-spy-trail-short',
        positionType: 'short',
        quantity: 1,
        availableQty: 1,
        markSubCents: 30_000,
      });
      const positions = [posDol, posPct, posShort];

      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        getQuote: (id) => quotes.get(id) ?? null,
      });

      // 1. Fixed $0.20 (2_000 sub-cents) trailing stop on Long option at $2.00 -> initial stop $1.80
      const [dolTrail] = te.createTriggers(
        {
          accountNumber: posDol.accountNumber,
          optionId: posDol.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          trailOffsetSubCents: 2_000, // $0.20
          allowImmediateTrigger: false,
        },
        positions,
        6_000_000,
      );
      expect(dolTrail!.condition).toBe('LTE');
      expect(dolTrail!.trailOffsetSubCents).toBe(2_000);
      expect(dolTrail!.trailPercentBps).toBeNull();
      expect(dolTrail!.trailWatermarkSubCents).toBe(20_000);
      expect(dolTrail!.targetUnderlyingSubCents).toBe(18_000); // $1.80

      // 2. Percentage 10% (1_000 bps) trailing stop on Long option at $2.00 -> initial stop $1.80
      const [pctTrail] = te.createTriggers(
        {
          accountNumber: posPct.accountNumber,
          optionId: posPct.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          trailPercentBps: 1_000, // 10%
          allowImmediateTrigger: false,
        },
        positions,
        6_000_000,
      );
      expect(pctTrail!.condition).toBe('LTE');
      expect(pctTrail!.trailOffsetSubCents).toBeNull();
      expect(pctTrail!.trailPercentBps).toBe(1_000);
      expect(pctTrail!.trailWatermarkSubCents).toBe(20_000);
      expect(pctTrail!.targetUnderlyingSubCents).toBe(18_000); // $1.80

      // 3. Percentage 10% trailing stop on Short option at $3.00 -> initial stop $3.30 (GTE)
      const [shortTrail] = te.createTriggers(
        {
          accountNumber: posShort.accountNumber,
          optionId: posShort.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          trailPercentBps: 1_000, // 10%
          allowImmediateTrigger: false,
        },
        positions,
        6_000_000,
      );
      expect(shortTrail!.condition).toBe('GTE');
      expect(shortTrail!.trailWatermarkSubCents).toBe(30_000);
      expect(shortTrail!.targetUnderlyingSubCents).toBe(33_000); // $3.30

      // Tick 1: Long $ climbs $2.00 -> $2.50 (stop ratchets $1.80 -> $2.30),
      //         Long % climbs $2.00 -> $3.00 (stop ratchets $1.80 -> $2.70),
      //         Short % drops $3.00 -> $2.00 (stop ratchets down $3.30 -> $2.20)
      clock.advance(500);
      quotes.set(posDol.optionId, makeQuote({ optionId: posDol.optionId, markSubCents: 25_000, bidSubCents: 24_900, askSubCents: 25_100, quoteAsOfMs: clock.now() }));
      quotes.set(posPct.optionId, makeQuote({ optionId: posPct.optionId, markSubCents: 30_000, bidSubCents: 29_900, askSubCents: 30_100, quoteAsOfMs: clock.now() }));
      quotes.set(posShort.optionId, makeQuote({ optionId: posShort.optionId, markSubCents: 20_000, bidSubCents: 19_900, askSubCents: 20_100, quoteAsOfMs: clock.now() }));
      await te.evaluateTick(new Map(), positions, livePolicy, posDol.accountNumber, 'trail-1');

      expect(mock.submitOrder).not.toHaveBeenCalled();
      const dolAfterClimb = ledger.findPriceTriggerById(dolTrail!.id)!;
      expect(dolAfterClimb.trailWatermarkSubCents).toBe(25_000);
      expect(dolAfterClimb.targetUnderlyingSubCents).toBe(23_000); // $2.30

      const pctAfterClimb = ledger.findPriceTriggerById(pctTrail!.id)!;
      expect(pctAfterClimb.trailWatermarkSubCents).toBe(30_000);
      expect(pctAfterClimb.targetUnderlyingSubCents).toBe(27_000); // $2.70

      const shortAfterDrop = ledger.findPriceTriggerById(shortTrail!.id)!;
      expect(shortAfterDrop.trailWatermarkSubCents).toBe(20_000);
      expect(shortAfterDrop.targetUnderlyingSubCents).toBe(22_000); // $2.20

      // Tick 2: Mild pullback (still above $2.30 / $2.70, below $2.20) -> watermarks & stops MUST NOT loosen!
      clock.advance(500);
      quotes.set(posDol.optionId, makeQuote({ optionId: posDol.optionId, markSubCents: 23_500, bidSubCents: 23_400, askSubCents: 23_600, quoteAsOfMs: clock.now() }));
      quotes.set(posPct.optionId, makeQuote({ optionId: posPct.optionId, markSubCents: 27_500, bidSubCents: 27_400, askSubCents: 27_600, quoteAsOfMs: clock.now() }));
      quotes.set(posShort.optionId, makeQuote({ optionId: posShort.optionId, markSubCents: 21_500, bidSubCents: 21_400, askSubCents: 21_600, quoteAsOfMs: clock.now() }));
      await te.evaluateTick(new Map(), positions, livePolicy, posDol.accountNumber, 'trail-2');

      expect(mock.submitOrder).not.toHaveBeenCalled();
      expect(ledger.findPriceTriggerById(dolTrail!.id)?.targetUnderlyingSubCents).toBe(23_000);
      expect(ledger.findPriceTriggerById(pctTrail!.id)?.targetUnderlyingSubCents).toBe(27_000);
      expect(ledger.findPriceTriggerById(shortTrail!.id)?.targetUnderlyingSubCents).toBe(22_000);

      // Tick 3: Breach! Long $ hits $2.29 (<= $2.30), Long % hits $2.69 (<= $2.70), Short % bounces to $2.21 (>= $2.20)
      clock.advance(500);
      quotes.set(posDol.optionId, makeQuote({ optionId: posDol.optionId, markSubCents: 22_900, bidSubCents: 22_800, askSubCents: 23_000, quoteAsOfMs: clock.now() }));
      quotes.set(posPct.optionId, makeQuote({ optionId: posPct.optionId, markSubCents: 26_900, bidSubCents: 26_800, askSubCents: 27_000, quoteAsOfMs: clock.now() }));
      quotes.set(posShort.optionId, makeQuote({ optionId: posShort.optionId, markSubCents: 22_100, bidSubCents: 22_000, askSubCents: 22_200, quoteAsOfMs: clock.now() }));
      await te.evaluateTick(new Map(), positions, livePolicy, posDol.accountNumber, 'trail-3');

      expect(mock.submitOrder).toHaveBeenCalledTimes(3);
      const calls = mock.submitOrder.mock.calls as unknown as Array<
        Array<{ intent: { optionId: string; action: string; quantity: number } }>
      >;
      expect(calls.find((c) => c[0]!.intent.optionId === posDol.optionId)?.[0]!.intent.action).toBe('STC');
      expect(calls.find((c) => c[0]!.intent.optionId === posPct.optionId)?.[0]!.intent.action).toBe('STC');
      expect(calls.find((c) => c[0]!.intent.optionId === posShort.optionId)?.[0]!.intent.action).toBe('BTC');

      expect(ledger.findPriceTriggerById(dolTrail!.id)?.status).toBe('EXECUTED');
      expect(ledger.findPriceTriggerById(pctTrail!.id)?.status).toBe('EXECUTED');
      expect(ledger.findPriceTriggerById(shortTrail!.id)?.status).toBe('EXECUTED');

      ledger.close();
    });

    it('updateTriggerTarget on a trailing stop updates trailOffsetSubCents / trailPercentBps so widening is preserved across new highs/lows', async () => {
      const clock = new FakeClock(1_797_280_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mock = makeMockExec();

      const posLongDol = makePosition({ optionId: 'opt-trail-mod-dol', positionType: 'long', quantity: 2, availableQty: 2 });
      const posLongPct = makePosition({ optionId: 'opt-trail-mod-pct', positionType: 'long', quantity: 2, availableQty: 2 });
      const posShort = makePosition({ optionId: 'opt-trail-mod-short', positionType: 'short', quantity: 2, availableQty: 2 });
      const positions = [posLongDol, posLongPct, posShort];

      const quotes = new Map<string, OptionContractQuote>([
        [posLongDol.optionId, makeQuote({ optionId: posLongDol.optionId, markSubCents: 20_000, bidSubCents: 19_900, askSubCents: 20_100, quoteAsOfMs: clock.now() })],
        [posLongPct.optionId, makeQuote({ optionId: posLongPct.optionId, markSubCents: 20_000, bidSubCents: 19_900, askSubCents: 20_100, quoteAsOfMs: clock.now() })],
        [posShort.optionId, makeQuote({ optionId: posShort.optionId, markSubCents: 20_000, bidSubCents: 19_900, askSubCents: 20_100, quoteAsOfMs: clock.now() })],
      ]);

      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        getQuote: (id) => quotes.get(id) ?? null,
      });

      const [dolTrail] = te.createTriggers(
        {
          accountNumber: posLongDol.accountNumber,
          optionId: posLongDol.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          trailOffsetSubCents: 2_000, // $0.20 below $2.00 -> $1.80
        },
        positions,
        6_000_000,
      );
      const [pctTrail] = te.createTriggers(
        {
          accountNumber: posLongPct.accountNumber,
          optionId: posLongPct.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          trailPercentBps: 1_000, // 10% below $2.00 -> $1.80
        },
        positions,
        6_000_000,
      );
      const [shortTrail] = te.createTriggers(
        {
          accountNumber: posShort.accountNumber,
          optionId: posShort.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          trailOffsetSubCents: 2_000, // $0.20 above $2.00 -> $2.20
        },
        positions,
        6_000_000,
      );

      // Widen all 3 stops via PATCH: Long $ -> $1.60 ($0.40 trail), Long % -> $1.60 (20% trail), Short $ -> $2.40 ($0.40 trail)
      const movedDol = te.updateTriggerTarget(dolTrail!.id, 16_000);
      expect(movedDol.targetUnderlyingSubCents).toBe(16_000);
      expect(movedDol.trailOffsetSubCents).toBe(4_000);

      const movedPct = te.updateTriggerTarget(pctTrail!.id, 16_000);
      expect(movedPct.targetUnderlyingSubCents).toBe(16_000);
      expect(movedPct.trailPercentBps).toBe(2_000);

      const movedShort = te.updateTriggerTarget(shortTrail!.id, 24_000);
      expect(movedShort.targetUnderlyingSubCents).toBe(24_000);
      expect(movedShort.trailOffsetSubCents).toBe(4_000);

      // Next tick hits a tiny new favorable extreme: Long $2.01, Short $1.99
      // Must ratchet from the NEW widened offset ($1.61 / $1.61 / $2.39), NOT snap back to $1.81 / $2.19!
      clock.advance(500);
      quotes.set(posLongDol.optionId, makeQuote({ optionId: posLongDol.optionId, markSubCents: 20_100, bidSubCents: 20_000, askSubCents: 20_200, quoteAsOfMs: clock.now() }));
      quotes.set(posLongPct.optionId, makeQuote({ optionId: posLongPct.optionId, markSubCents: 20_100, bidSubCents: 20_000, askSubCents: 20_200, quoteAsOfMs: clock.now() }));
      quotes.set(posShort.optionId, makeQuote({ optionId: posShort.optionId, markSubCents: 19_900, bidSubCents: 19_800, askSubCents: 20_000, quoteAsOfMs: clock.now() }));
      await te.evaluateTick(new Map(), positions, livePolicy, posLongDol.accountNumber, 'trail-mod-1');

      expect(ledger.findPriceTriggerById(dolTrail!.id)?.targetUnderlyingSubCents).toBe(16_100);
      expect(ledger.findPriceTriggerById(pctTrail!.id)?.targetUnderlyingSubCents).toBe(16_080);
      expect(ledger.findPriceTriggerById(shortTrail!.id)?.targetUnderlyingSubCents).toBe(23_900);

      ledger.close();
    });

    it('enables smartFallbackToMarket automatically on stop-loss SMART exits (when allowMarketOrders=true) while keeping take-profit fallback off', async () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const mock = makeMockExec();
      const pos = makePosition({ optionId: 'opt-sl-fb', quantity: 2, availableQty: 2 });
      const quotes = new Map<string, OptionContractQuote>([
        [pos.optionId, makeQuote({ optionId: pos.optionId, markSubCents: 20_000, bidSubCents: 19_800, askSubCents: 20_200, quoteAsOfMs: clock.now() })],
      ]);

      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        getPositions: () => [pos],
        getQuote: (id) => quotes.get(id) ?? null,
      });

      // 1. Stop-loss exit (OPTION_MARK LTE) -> smartFallbackToMarket: true, no hardcoded smartStepIntervalMs
      te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 18_000,
          confirmTicks: 1,
        },
        [pos],
        6_000_000,
      );
      quotes.set(pos.optionId, makeQuote({ optionId: pos.optionId, markSubCents: 17_500, bidSubCents: 17_300, askSubCents: 17_700, quoteAsOfMs: clock.now() }));
      await te.evaluateTick(new Map(), [pos], livePolicy, pos.accountNumber, 'sl-fb-1');
      expect(mock.submitOrder).toHaveBeenCalledTimes(1);
      const slIntent = (
        (mock.submitOrder.mock.calls as unknown[][])[0]![0] as {
          intent: { smartFallbackToMarket?: boolean; smartStepIntervalMs?: number; smartFastPace?: boolean };
        }
      ).intent;
      expect(slIntent.smartFallbackToMarket).toBe(true);
      expect(slIntent.smartFastPace).toBe(true);
      expect(slIntent.smartStepIntervalMs).toBeUndefined();

      // 2. Take-profit exit (OPTION_MARK GTE) -> smartFallbackToMarket: false
      quotes.set(pos.optionId, makeQuote({ optionId: pos.optionId, markSubCents: 20_000, bidSubCents: 19_800, askSubCents: 20_200, quoteAsOfMs: clock.now() }));
      te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitStyle: 'SMART',
          condition: 'GTE',
          targetUnderlyingSubCents: 24_000,
          confirmTicks: 1,
        },
        [pos],
        6_000_000,
      );
      quotes.set(pos.optionId, makeQuote({ optionId: pos.optionId, markSubCents: 24_500, bidSubCents: 24_300, askSubCents: 24_700, quoteAsOfMs: clock.now() }));
      await te.evaluateTick(new Map(), [pos], livePolicy, pos.accountNumber, 'tp-fb-1');
      expect(mock.submitOrder).toHaveBeenCalledTimes(2);
      const tpIntent = (
        (mock.submitOrder.mock.calls as unknown[][])[1]![0] as {
          intent: { smartFallbackToMarket?: boolean; smartStepIntervalMs?: number };
        }
      ).intent;
      expect(tpIntent.smartFallbackToMarket).toBe(false);
      expect(tpIntent.smartStepIntervalMs).toBeUndefined();

      ledger.close();
    });

    it('fires SPX SMART exit triggers during live Cboe GTH (20:20 ET) while skipping MKT triggers and non-GTH SPY triggers', async () => {
      const thu2020Et = Date.UTC(2026, 11, 18, 1, 20, 0); // Thu 2026-12-17 20:20 ET (live GTH!)
      const clock = new FakeClock(thu2020Et);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const mock = makeMockExec();
      const spxPos = makePosition({
        optionId: 'opt-spx-gth',
        symbol: 'SPX',
        expirationDate: '2026-12-18',
        quantity: 2,
        availableQty: 2,
        quoteAsOfMs: clock.now(),
      });
      const spyPos = makePosition({
        optionId: 'opt-spy-gth',
        symbol: 'SPY',
        expirationDate: '2026-12-18',
        quantity: 2,
        availableQty: 2,
        quoteAsOfMs: clock.now(),
      });
      const quotes = new Map<string, OptionContractQuote>([
        [spxPos.optionId, makeQuote({ optionId: spxPos.optionId, symbol: 'SPX', expirationDate: '2026-12-18', markSubCents: 20_000, bidSubCents: 19_500, askSubCents: 20_500, quoteAsOfMs: clock.now() })],
        [spyPos.optionId, makeQuote({ optionId: spyPos.optionId, symbol: 'SPY', expirationDate: '2026-12-18', markSubCents: 20_000, bidSubCents: 19_800, askSubCents: 20_200, quoteAsOfMs: clock.now() })],
      ]);

      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        ignoreMarketClosed: false,
        getPositions: () => [spxPos, spyPos],
        getQuote: (id) => quotes.get(id) ?? null,
      });

      const [spxSmartTrig] = te.createTriggers(
        {
          accountNumber: spxPos.accountNumber,
          optionId: spxPos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 18_000,
          confirmTicks: 1,
        },
        [spxPos, spyPos],
        69_000_000,
      );
      const [spxMktTrig] = te.createTriggers(
        {
          accountNumber: spxPos.accountNumber,
          optionId: spxPos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitStyle: 'MKT',
          condition: 'LTE',
          targetUnderlyingSubCents: 18_000,
          confirmTicks: 1,
        },
        [spxPos, spyPos],
        69_000_000,
      );
      const [spySmartTrig] = te.createTriggers(
        {
          accountNumber: spyPos.accountNumber,
          optionId: spyPos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 18_000,
          confirmTicks: 1,
        },
        [spxPos, spyPos],
        6_000_000,
      );
      const [spxUnderlyingTrig] = te.createTriggers(
        {
          accountNumber: spxPos.accountNumber,
          optionId: spxPos.optionId,
          priceBasis: 'UNDERLYING',
          triggerRole: 'EXIT',
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 68_500_000,
          confirmTicks: 1,
        },
        [spxPos, spyPos],
        69_000_000,
      );

      // Both marks drop to $1.75 AND underlying drops below 6850 during GTH (20:20 ET)
      quotes.set(spxPos.optionId, makeQuote({ optionId: spxPos.optionId, symbol: 'SPX', expirationDate: '2026-12-18', markSubCents: 17_500, bidSubCents: 17_000, askSubCents: 18_000, quoteAsOfMs: clock.now() }));
      quotes.set(spyPos.optionId, makeQuote({ optionId: spyPos.optionId, symbol: 'SPY', expirationDate: '2026-12-18', markSubCents: 17_500, bidSubCents: 17_300, askSubCents: 17_700, quoteAsOfMs: clock.now() }));

      await te.evaluateTick(new Map([['SPX', 68_000_000]]), [spxPos, spyPos], livePolicy, spxPos.accountNumber, 'gth-trig-1');

      expect(mock.submitOrder).toHaveBeenCalledTimes(1);
      expect(ledger.findPriceTriggerById(spxSmartTrig!.id)?.status).toBe('EXECUTED');
      expect(ledger.findPriceTriggerById(spxMktTrig!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(spxUnderlyingTrig!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(spySmartTrig!.id)?.status).toBe('ARMED');

      ledger.close();
    });

    it('fires distinct-optionId correlated stop-loss triggers concurrently while keeping same-optionId triggers sequential, and exposes UNDERLYING exit optionIds via getArmedOptionIdsForWarmth', async () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const posA = makePosition({
        optionId: 'opt-spy-corr-a',
        symbol: 'SPY',
        strikeSubCents: 6_000_000,
        quantity: 2,
        availableQty: 2,
      });
      const posB = makePosition({
        optionId: 'opt-spy-corr-b',
        symbol: 'SPY',
        strikeSubCents: 6_050_000,
        quantity: 2,
        availableQty: 2,
      });

      const startedOptionIds: string[] = [];
      const resolvers = new Map<string, () => void>();
      const makeOrderResult = (optId: string) => ({
        order: {
          id: `ord-${optId}`,
          refId: `ref-${optId}`,
          payloadHash: 'h',
          brokerOrderId: `brk-${optId}`,
          parentOrderId: null,
          sagaId: null,
          accountNumber: posA.accountNumber,
          optionId: optId,
          contractLabel: optId,
          action: 'STC' as const,
          orderType: 'smart_chase' as const,
          side: 'sell' as const,
          positionEffect: 'close' as const,
          quantity: 2,
          filledQuantity: 2,
          limitPriceSubCents: 18_000,
          multiplier: 100,
          state: 'FILLED' as const,
          rejectReason: null,
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        },
        replayed: false,
        latencyMs: 25,
      });

      const submitOrder = vi.fn(
        (arg: { intent: { optionId: string } }) =>
          new Promise((resolve) => {
            const optId = arg.intent.optionId;
            startedOptionIds.push(optId);
            resolvers.set(optId, () => resolve(makeOrderResult(optId)));
          }),
      );
      const engine = { submitOrder } as unknown as ExecutionEngine;

      const te = new TriggerEngine({
        ledger,
        executionEngine: engine,
        clock,
        ignoreMarketClosed: true,
        getPositions: () => [posA, posB],
        getQuote: (id) =>
          makeQuote({
            optionId: id,
            markSubCents: 18_000,
            bidSubCents: 17_800,
            askSubCents: 18_200,
            quoteAsOfMs: clock.now(),
          }),
      });

      const [trigA] = te.createTriggers(
        {
          accountNumber: posA.accountNumber,
          optionId: posA.optionId,
          priceBasis: 'UNDERLYING',
          triggerRole: 'EXIT',
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 5_950_000,
          confirmTicks: 1,
        },
        [posA, posB],
        6_000_000,
      );
      const [trigB] = te.createTriggers(
        {
          accountNumber: posB.accountNumber,
          optionId: posB.optionId,
          priceBasis: 'UNDERLYING',
          triggerRole: 'EXIT',
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 5_950_000,
          confirmTicks: 1,
        },
        [posA, posB],
        6_000_000,
      );

      // getArmedOptionIds keeps UNDERLYING exits out while getArmedOptionIdsForWarmth includes them
      expect(te.getArmedOptionIds(posA.accountNumber)).toEqual([]);
      expect(te.getArmedOptionIdsForWarmth(posA.accountNumber).sort()).toEqual(
        [posA.optionId, posB.optionId].sort(),
      );

      // Correlated SPY drop breaches BOTH contracts on the same tick
      const evalPromise = te.evaluateTick(
        new Map([['SPY', 5_900_000]]),
        [posA, posB],
        livePolicy,
        posA.accountNumber,
        'corr-tick-1',
      );

      // Flush microtasks without resolving either deferred promise
      await Promise.resolve();
      await new Promise<void>((r) => setImmediate(r));

      // BOTH distinct contracts must have started submitting concurrently before the first resolves!
      expect(startedOptionIds.sort()).toEqual([posA.optionId, posB.optionId].sort());
      expect(resolvers.size).toBe(2);

      // Resolve second first, then first, and verify both finalize cleanly
      resolvers.get(posB.optionId)!();
      resolvers.get(posA.optionId)!();
      await evalPromise;

      expect(ledger.findPriceTriggerById(trigA!.id)?.status).toBe('EXECUTED');
      expect(ledger.findPriceTriggerById(trigB!.id)?.status).toBe('EXECUTED');

      ledger.close();
    });

    it('cancelTriggersForContract(onlyEntry=false) cancels ARMED + pre-order TRIGGERED EXIT and ENTRY triggers case-insensitively without touching sibling contracts', () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mock = makeMockExec();

      const posA = makePosition({ optionId: 'OPT-FLAT-AAA', symbol: 'SPXW', quantity: 2, availableQty: 2 });
      const posB = makePosition({ optionId: 'OPT-SIBLING-BBB', symbol: 'SPXW', quantity: 1, availableQty: 1 });
      const quotes = new Map<string, OptionContractQuote>([
        [posA.optionId, makeQuote({ optionId: posA.optionId, symbol: 'SPXW', markSubCents: 50_000, quoteAsOfMs: clock.now() })],
        [posB.optionId, makeQuote({ optionId: posB.optionId, symbol: 'SPXW', markSubCents: 40_000, quoteAsOfMs: clock.now() })],
      ]);
      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        getQuote: (id) => quotes.get(id) ?? null,
      });

      // Armed EXIT stop + armed trailing stop + pre-order TRIGGERED exit on posA, plus an armed EXIT on sibling posB
      const [exitStop] = te.createTriggers(
        {
          accountNumber: posA.accountNumber,
          optionId: posA.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 50,
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 45_000,
          confirmTicks: 1,
        },
        [posA, posB],
        7_000_000,
      );
      const [trailStop] = te.createTriggers(
        {
          accountNumber: posA.accountNumber,
          optionId: posA.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 100,
          exitStyle: 'SMART',
          condition: 'LTE',
          trailPercentBps: 1500,
          confirmTicks: 1,
        },
        [posA, posB],
        7_000_000,
      );
      const [triggeredExit] = te.createTriggers(
        {
          accountNumber: posA.accountNumber,
          optionId: posA.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 50,
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 44_000,
          confirmTicks: 1,
        },
        [posA, posB],
        7_000_000,
      );
      ledger.updatePriceTrigger(triggeredExit!.id, {
        status: 'TRIGGERED',
        updatedAtMs: clock.now(),
      });
      const [siblingStop] = te.createTriggers(
        {
          accountNumber: posB.accountNumber,
          optionId: posB.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 100,
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 35_000,
          confirmTicks: 1,
        },
        [posA, posB],
        7_000_000,
      );

      // Call with lowercase optionId to verify case-insensitive match
      const cancelled = te.cancelTriggersForContract(posA.accountNumber, 'opt-flat-aaa', false);
      expect(cancelled).toHaveLength(3);
      expect(ledger.findPriceTriggerById(exitStop!.id)?.status).toBe('CANCELLED');
      expect(ledger.findPriceTriggerById(trailStop!.id)?.status).toBe('CANCELLED');
      expect(ledger.findPriceTriggerById(triggeredExit!.id)?.status).toBe('CANCELLED');
      // Sibling contract on the same chain remains protected!
      expect(ledger.findPriceTriggerById(siblingStop!.id)?.status).toBe('ARMED');

      ledger.close();
    });

    it('cancelTriggersForContract during an in-flight OCO trigger exit does NOT resurrect the cancelled OCO sibling when submitOrder returns CANCELLED', async () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const pos = makePosition({ optionId: 'opt-oco-race-flat', symbol: 'SPXW', quantity: 2, availableQty: 2 });
      const quote = makeQuote({
        optionId: pos.optionId,
        symbol: 'SPXW',
        bidSubCents: 49_000,
        askSubCents: 51_000,
        markSubCents: 50_000,
        quoteAsOfMs: clock.now(),
      });

      let resolveSubmit!: () => void;
      const submitOrder = vi.fn(
        () =>
          new Promise((resolve) => {
            resolveSubmit = () =>
              resolve({
                order: {
                  id: 'ord-preempted-oco',
                  refId: 'ref-preempted-oco',
                  payloadHash: 'h',
                  brokerOrderId: 'brk-preempted-oco',
                  parentOrderId: null,
                  sagaId: null,
                  accountNumber: pos.accountNumber,
                  optionId: pos.optionId,
                  contractLabel: 'SPXW',
                  action: 'STC' as const,
                  orderType: 'smart_chase' as const,
                  side: 'sell' as const,
                  positionEffect: 'close' as const,
                  quantity: 2,
                  filledQuantity: 0,
                  limitPriceSubCents: 49_000,
                  multiplier: 100,
                  state: 'CANCELLED' as const,
                  rejectReason: null,
                  createdAtMs: clock.now(),
                  updatedAtMs: clock.now(),
                },
                replayed: false,
                latencyMs: 15,
              });
          }),
      );
      const te = new TriggerEngine({
        ledger,
        executionEngine: { submitOrder } as unknown as ExecutionEngine,
        clock,
        ignoreMarketClosed: true,
        getPositions: () => [pos],
        getQuote: () => quote,
      });

      // Arm OCO bracket (TP + SL)
      const created = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 60_000,
          stopLossUnderlyingSubCents: 45_000,
        },
        [pos],
        7_000_000,
      );
      expect(created).toHaveLength(2);
      const tp = created.find((t) => t.condition === 'GTE')!;
      const sl = created.find((t) => t.condition === 'LTE')!;

      // Mark drops to $4.40 -> SL fires (TRIGGERED, firedOrderId=null) and TP moves to CANCELLED_OCO
      quote.markSubCents = 44_000;
      const evalPromise = te.evaluateTick(new Map(), [pos], livePolicy, pos.accountNumber, 'oco-race-1');
      await Promise.resolve();
      await new Promise<void>((r) => setImmediate(r));
      expect(ledger.findPriceTriggerById(sl.id)?.status).toBe('TRIGGERED');
      expect(ledger.findPriceTriggerById(tp.id)?.status).toBe('CANCELLED_OCO');

      // Concurrent Flatten disarms all triggers on the contract while SL's submitOrder is in flight
      const disarmed = te.cancelTriggersForContract(pos.accountNumber, pos.optionId, false);
      expect(disarmed.map((d) => d.id)).toContain(sl.id);
      expect(ledger.findPriceTriggerById(sl.id)?.status).toBe('CANCELLED');

      // Now preempted submitOrder resolves with CANCELLED -> SL stays CANCELLED and TP MUST NOT resurrect to ARMED!
      resolveSubmit();
      await evalPromise;
      expect(ledger.findPriceTriggerById(sl.id)?.status).toBe('CANCELLED');
      expect(ledger.findPriceTriggerById(tp.id)?.status).toBe('CANCELLED');

      // Also verify reconcileOnStartup cannot resurrect a CANCELLED_OCO sibling whose firing leg had firedOrderId set
      quote.markSubCents = 50_000;
      const created2 = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 60_000,
          stopLossUnderlyingSubCents: 45_000,
        },
        [pos],
        7_000_000,
      );
      const tp2 = created2.find((t) => t.condition === 'GTE')!;
      const sl2 = created2.find((t) => t.condition === 'LTE')!;
      ledger.insertOrder({
        id: 'ord-fired-oco-2',
        refId: 'ref-fired-oco-2',
        payloadHash: 'h2',
        brokerOrderId: 'brk-fired-oco-2',
        parentOrderId: null,
        sagaId: null,
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        contractLabel: 'SPXW',
        action: 'STC',
        orderType: 'limit',
        side: 'sell',
        positionEffect: 'close',
        quantity: 2,
        filledQuantity: 0,
        limitPriceSubCents: 44_000,
        multiplier: 100,
        state: 'CANCELLED',
        rejectReason: null,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      });
      ledger.updatePriceTrigger(sl2.id, {
        status: 'TRIGGERED',
        firedOrderId: 'ord-fired-oco-2',
        updatedAtMs: clock.now(),
      });
      ledger.updatePriceTrigger(tp2.id, { status: 'CANCELLED_OCO', updatedAtMs: clock.now() });

      // Flatten seals tp2 from CANCELLED_OCO -> CANCELLED (without counting it in armed disarm count)
      const sealedRes = te.cancelTriggersForContract(pos.accountNumber, pos.optionId, false);
      expect(sealedRes).toHaveLength(0);
      expect(ledger.findPriceTriggerById(tp2.id)?.status).toBe('CANCELLED');

      // reconcileOnStartup finalizes sl2 -> FAILED, and tp2 MUST remain CANCELLED (never resurrected to ARMED!)
      te.reconcileOnStartup();
      expect(ledger.findPriceTriggerById(sl2.id)?.status).toBe('FAILED');
      expect(ledger.findPriceTriggerById(tp2.id)?.status).toBe('CANCELLED');

      ledger.close();
    });

    it('Live Pricing Safety (CRITICAL #2 & HIGH #5): skips unenriched overnightStaleRth quotes during EXTENDED_CURB and preserves position quoteAsOfMs when OPTION_MARK falls back to position mark', async () => {
      const thu2020Et = Date.UTC(2026, 11, 18, 1, 20, 0); // Thu 20:20 ET (live GTH EXTENDED_CURB)
      const clock = new FakeClock(thu2020Et);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const mock = makeMockExec();
      const spxPos = makePosition({
        optionId: 'opt-spx-gth-stale',
        symbol: 'SPX',
        expirationDate: '2026-12-18',
        quantity: 2,
        availableQty: 2,
        markSubCents: 20_000,
        quoteAsOfMs: clock.now(),
      });
      const quotes = new Map<string, OptionContractQuote>([
        [
          spxPos.optionId,
          makeQuote({
            optionId: spxPos.optionId,
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            markSubCents: 20_000,
            bidSubCents: 19_500,
            askSubCents: 20_500,
            quoteAsOfMs: clock.now(),
          }),
        ],
      ]);

      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        ignoreMarketClosed: false,
        getPositions: () => [spxPos],
        getQuote: (id) => quotes.get(id) ?? null,
      });

      const [gthExitTrig] = te.createTriggers(
        {
          accountNumber: spxPos.accountNumber,
          optionId: spxPos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitStyle: 'FLATTEN',
          condition: 'LTE',
          targetUnderlyingSubCents: 18_000,
          confirmTicks: 1,
        },
        [spxPos],
        69_000_000,
      );

      // 1. Unenriched stale RTH quote (overnightStaleRth=true) with mark <= target MUST be skipped!
      quotes.set(
        spxPos.optionId,
        makeQuote({
          optionId: spxPos.optionId,
          symbol: 'SPX',
          expirationDate: '2026-12-18',
          markSubCents: 17_000,
          bidSubCents: 0,
          askSubCents: 0,
          overnightMarkOnly: true,
          overnightStaleRth: true,
          quoteAsOfMs: clock.now(),
        }),
      );
      await te.evaluateTick(
        new Map([['SPX', 69_000_000]]),
        [spxPos],
        livePolicy,
        spxPos.accountNumber,
        'stale-rth-tick-1',
      );
      expect(mock.flattenPosition).not.toHaveBeenCalled();
      expect(ledger.findPriceTriggerById(gthExitTrig!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(gthExitTrig!.id)?.consecutiveHits).toBe(0);

      // 2. OPTION_MARK fallback timestamp attribution (HIGH #5):
      //    When optQuote has fresh poll quoteAsOfMs=now but $0 prices, and pos has a breached mark
      //    with FROZEN pos.quoteAsOfMs (now - 60s), TriggerEngine MUST attribute quoteAsOfMs=pos.quoteAsOfMs
      //    and SKIP firing instead of stamping fresh optQuote.quoteAsOfMs onto the stale position mark!
      const frozenPos: OptionPosition = {
        ...spxPos,
        markSubCents: 17_000,
        bidSubCents: 0,
        askSubCents: 0,
        lastTradeSubCents: 17_000,
        quoteAsOfMs: clock.now() - 60_000, // 60s old > 15s frozenQuoteBlockMs
      };
      quotes.set(
        spxPos.optionId,
        makeQuote({
          optionId: spxPos.optionId,
          symbol: 'SPX',
          expirationDate: '2026-12-18',
          markSubCents: 0,
          bidSubCents: 0,
          askSubCents: 0,
          lastTradeSubCents: 0,
          quoteAsOfMs: clock.now(), // fresh poll timestamp, but zero prices!
        }),
      );
      await te.evaluateTick(
        new Map([['SPX', 69_000_000]]),
        [frozenPos],
        livePolicy,
        spxPos.accountNumber,
        'frozen-pos-fallback-tick',
      );
      expect(mock.flattenPosition).not.toHaveBeenCalled();
      expect(ledger.findPriceTriggerById(gthExitTrig!.id)?.status).toBe('ARMED');

      // 3. Once live 24/5 enrichment succeeds (overnightMarkOnly=true, overnightStaleRth cleared, bid=0, ask=0, mark=$1.75),
      //    BOTH FLATTEN and default SMART exit triggers route via flattenPosition cleanly (no SMART_CHASE_NO_VALID_QUOTE re-arm loop)!
      const [gthSmartExitTrig] = te.createTriggers(
        {
          accountNumber: spxPos.accountNumber,
          optionId: spxPos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 18_000,
          confirmTicks: 1,
          allowImmediateTrigger: true,
        },
        [spxPos],
        69_000_000,
      );
      quotes.set(
        spxPos.optionId,
        makeQuote({
          optionId: spxPos.optionId,
          symbol: 'SPX',
          expirationDate: '2026-12-18',
          markSubCents: 17_500,
          bidSubCents: 0,
          askSubCents: 0,
          overnightMarkOnly: true,
          quoteAsOfMs: clock.now(),
        }),
      );
      await te.evaluateTick(
        new Map([['SPX', 69_000_000]]),
        [spxPos],
        livePolicy,
        spxPos.accountNumber,
        'enriched-gth-tick-1',
      );
      expect(mock.flattenPosition).toHaveBeenCalledTimes(2);
      expect(mock.submitOrder).not.toHaveBeenCalled();
      expect(ledger.findPriceTriggerById(gthExitTrig!.id)?.status).toBe('EXECUTED');
      expect(ledger.findPriceTriggerById(gthSmartExitTrig!.id)?.status).toBe('EXECUTED');

      // 4. Stale cached OPTION_MARK (> staleQuoteWarningMs) is NOT trusted by createTriggers trailing stop
      //    or updateTriggerTarget when live refresh fails and passes null reference
      await clock.advance(10_000); // > 5s staleQuoteWarningMs while quotes keep old quoteAsOfMs
      expect(() =>
        te.createTriggers(
          {
            accountNumber: spxPos.accountNumber,
            optionId: spxPos.optionId,
            priceBasis: 'OPTION_MARK',
            triggerRole: 'EXIT',
            exitStyle: 'SMART',
            trailOffsetSubCents: 1_000,
            confirmTicks: 1,
          },
          [{ ...spxPos, quoteAsOfMs: clock.now() - 10_000 }],
          null,
        ),
      ).toThrow(/live option mark unavailable/i);

      ledger.close();
    });
  });

  describe('Equity Trigger OCO Safety & Parity (Round-1 audit fixes)', () => {
    const makeEqPos = (overrides: Record<string, unknown> = {}) => ({
      accountNumber: 'RH-AG-4821',
      symbol: 'AAPL',
      quantity: 10,
      availableQty: 10,
      workingCloseQty: 0,
      collateralHeldQty: 0,
      pendingOptionsEventsQty: 0,
      averageCostSubCents: 2_000_000,
      lastPriceSubCents: 2_050_000,
      bidSubCents: 2_049_500,
      askSubCents: 2_050_500,
      dayPnlCents: 0,
      totalPnlCents: 50_000,
      totalPnlPct: 2.5,
      marketValueCents: 205_000,
      tradable: true,
      ...overrides,
    });

    it('keeps equity OCO trigger TRIGGERED (and NEVER restores cancelled sibling) when submitEquityOrder throws with RECONCILING order or resolves in CONTRACT_LOCKING_STATES', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0)); // Tue 11:00 ET
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const eqPos = makeEqPos();

      const submitEquityOrder = vi.fn(async (req: { refId: string }) => {
        // Simulate EquityExecutionEngine inserting a RECONCILING order on ambiguous timeout then throwing!
        ledger.insertOrder({
          id: 'eq-ord-rec-1',
          refId: req.refId,
          payloadHash: 'hash-eq-1',
          brokerOrderId: null,
          parentOrderId: null,
          sagaId: null,
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'AAPL',
          optionId: 'eq:AAPL',
          contractLabel: 'AAPL 10sh',
          action: 'STC',
          orderType: 'smart_chase',
          side: 'sell',
          positionEffect: 'close',
          quantity: 10,
          filledQuantity: 0,
          limitPriceSubCents: 2_050_000,
          multiplier: 1,
          state: 'RECONCILING',
          rejectReason: '504 timeout',
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        });
        throw new ExecutionError('504 timeout', 'BROKER_RECONCILING', 502);
      });
      const flattenEquityPosition = vi.fn();

      const te = new TriggerEngine({
        ledger,
        executionEngine: makeMockExec().engine,
        equityExecutionEngine: { submitEquityOrder, flattenEquityPosition } as never,
        clock,
        ignoreMarketClosed: true,
        getEquityPositions: () => [eqPos],
      });

      const [tp, sl] = te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'AAPL',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 2_100_000,
          stopLossUnderlyingSubCents: 1_950_000,
        },
        [],
        2_050_000,
      );
      expect(tp!.ocoGroupId).toBe(sl!.ocoGroupId);

      await te.evaluateTick(new Map([['AAPL', 2_110_000]]), [], livePolicy, 'RH-AG-4821', 'tick-1');
      const tpAfter = ledger.findPriceTriggerById(tp!.id);
      const slAfter = ledger.findPriceTriggerById(sl!.id);
      expect(tpAfter?.status).toBe('TRIGGERED');
      expect(tpAfter?.firedOrderId).toBe('eq-ord-rec-1');
      // Sibling MUST stay CANCELLED_OCO so it can NEVER double-sell!
      expect(slAfter?.status).toBe('CANCELLED_OCO');

      // Case 2: Deterministic rejection (order state REJECTED) DOES mark FAILED and restores OCO sibling!
      const [tp2, sl2] = te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'AAPL',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 2_200_000,
          stopLossUnderlyingSubCents: 1_900_000,
        },
        [],
        2_050_000,
      );
      submitEquityOrder.mockResolvedValueOnce({
        order: {
          id: 'eq-ord-rej-2',
          state: 'REJECTED',
          filledQuantity: 0,
          rejectReason: 'Insufficient shares',
        },
      } as never);

      await te.evaluateTick(new Map([['AAPL', 2_210_000]]), [], livePolicy, 'RH-AG-4821', 'tick-2');
      expect(ledger.findPriceTriggerById(tp2!.id)?.status).toBe('FAILED');
      expect(ledger.findPriceTriggerById(sl2!.id)?.status).toBe('ARMED');

      ledger.close();
    });

    it('enforces equity trigger parity: pollToken dedup, READ_ONLY/agenticAllowed pre-ratchet guard, MKT pause, and flatten routing when targetQty > availableQty', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0));
      const ledger = new SqliteLedger(':memory:');
      const readOnlyPolicy: RiskPolicy = { ...DEFAULT_RISK_POLICY, mode: 'READ_ONLY' };
      ledger.saveRiskPolicy(readOnlyPolicy, clock.now());

      let eqPos = makeEqPos({ quantity: 10, availableQty: 10 });
      let agenticAllowed = true;
      const submitEquityOrder = vi.fn(async () => ({
        order: { id: 'eq-sub-1', state: 'ACCEPTED_WORKING', filledQuantity: 0 },
      }));
      const flattenEquityPosition = vi.fn(async () => ({
        order: { id: 'eq-flat-1', state: 'FILLED', filledQuantity: 10 },
      }));

      const te = new TriggerEngine({
        ledger,
        executionEngine: makeMockExec().engine,
        equityExecutionEngine: { submitEquityOrder, flattenEquityPosition } as never,
        clock,
        ignoreMarketClosed: true,
        getEquityPositions: () => [eqPos],
        getAccount: () => ({
          accountNumber: 'RH-AG-4821',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed,
          optionLevel: 'level_3',
          state: 'active',
        }),
      });

      // 1. Trailing stop MUST NOT ratchet in READ_ONLY mode or when agenticAllowed=false
      const [trail] = te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'AAPL',
          exitPercent: 100,
          exitStyle: 'SMART',
          trailOffsetSubCents: 50_000, // $5 trail
          confirmTicks: 2,
        },
        [],
        2_050_000, // initial stop = $200.00
      );
      await te.evaluateTick(new Map([['AAPL', 2_200_000]]), [], readOnlyPolicy, 'RH-AG-4821', 'ro-1');
      expect(ledger.findPriceTriggerById(trail!.id)?.targetUnderlyingSubCents).toBe(2_000_000);

      // Switch to LIVE with agenticAllowed=false -> still must NOT ratchet or increment consecutiveHits
      ledger.saveRiskPolicy(livePolicy, clock.now());
      agenticAllowed = false;
      await te.evaluateTick(new Map([['AAPL', 2_250_000]]), [], livePolicy, 'RH-AG-4821', 'no-agent-1');
      expect(ledger.findPriceTriggerById(trail!.id)?.targetUnderlyingSubCents).toBe(2_000_000);
      await te.evaluateTick(new Map([['AAPL', 1_990_000]]), [], livePolicy, 'RH-AG-4821', 'no-agent-2');
      expect(ledger.findPriceTriggerById(trail!.id)?.consecutiveHits).toBe(0);

      // 2. Re-enable agenticAllowed -> pollToken deduplicates duplicate ticks so confirmTicks=2 requires 2 distinct polls
      agenticAllowed = true;
      await te.evaluateTick(new Map([['AAPL', 1_990_000]]), [], livePolicy, 'RH-AG-4821', 'dup-tok');
      expect(ledger.findPriceTriggerById(trail!.id)?.consecutiveHits).toBe(1);
      await te.evaluateTick(new Map([['AAPL', 1_990_000]]), [], livePolicy, 'RH-AG-4821', 'dup-tok');
      expect(ledger.findPriceTriggerById(trail!.id)?.consecutiveHits).toBe(1);
      expect(submitEquityOrder).not.toHaveBeenCalled();

      // 3. MKT trigger with allowMarketOrders=false pauses (remains ARMED, does NOT fail)
      const [mktTrig] = te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'AAPL',
          exitPercent: 100,
          exitStyle: 'MKT',
          condition: 'GTE',
          targetUnderlyingSubCents: 2_300_000,
          confirmTicks: 1,
        },
        [],
        2_050_000,
      );
      const noMktPolicy: RiskPolicy = { ...livePolicy, allowMarketOrders: false };
      ledger.saveRiskPolicy(noMktPolicy, clock.now());
      await te.evaluateTick(new Map([['AAPL', 2_310_000]]), [], noMktPolicy, 'RH-AG-4821', 'mkt-pause-1');
      expect(ledger.findPriceTriggerById(mktTrig!.id)?.status).toBe('ARMED');
      expect(submitEquityOrder).not.toHaveBeenCalled();

      // 4. targetQty > availableQty routes through flattenEquityPosition instead of submitEquityOrder
      ledger.saveRiskPolicy(livePolicy, clock.now());
      te.cancelTrigger(mktTrig!.id);
      eqPos = makeEqPos({ quantity: 10, availableQty: 4, workingCloseQty: 6 });
      // Note: step 3's $231 tick ratcheted trail stop & reset consecutiveHits=0, so confirmTicks=2 needs 2 distinct breach ticks
      await te.evaluateTick(new Map([['AAPL', 1_980_000]]), [], livePolicy, 'RH-AG-4821', 'distinct-tok-2');
      await te.evaluateTick(new Map([['AAPL', 1_975_000]]), [], livePolicy, 'RH-AG-4821', 'distinct-tok-3');
      expect(flattenEquityPosition).toHaveBeenCalledTimes(1);
      expect(submitEquityOrder).not.toHaveBeenCalled();
      expect(ledger.findPriceTriggerById(trail!.id)?.status).toBe('EXECUTED');

      ledger.close();
    });

    it('Round-2 M-1 & M-4: re-arms equity triggers on transient pre-submit errors, floors fractional qty outside RTH, uses regular_hours under ignoreMarketClosed, matches option catch OCO/RECONCILING rules, and supports sub-$1 equity trailing stops', async () => {
      // Wed Dec 16 2026 17:30 ET (After-Hours)
      const AFTER_HOURS_MS = Date.UTC(2026, 11, 16, 22, 30, 0);
      const clock = new FakeClock(AFTER_HOURS_MS);
      const ledger = new SqliteLedger(':memory:');
      const extLivePolicy: RiskPolicy = {
        ...livePolicy,
        allowMarketOrders: true,
        allowEquityExtendedHours: true,
      };
      ledger.saveRiskPolicy(extLivePolicy, clock.now());

      // 1. M-4: Sub-$1.00 equity trailing stop uses minFloor=1 (not 100!) in createTriggers & updateTriggerTarget
      const subDollarPos = makeEqPos({
        symbol: 'PENNY',
        quantity: 100,
        availableQty: 100,
        lastPriceSubCents: 5_000, // $0.5000
      });
      const submitEq = vi.fn(async () => ({
        order: { id: 'eq-ok-1', state: 'ACCEPTED_WORKING', filledQuantity: 0 },
      }));
      const flattenEq = vi.fn();
      const teSub = new TriggerEngine({
        ledger,
        executionEngine: makeMockExec().engine,
        equityExecutionEngine: { submitEquityOrder: submitEq, flattenEquityPosition: flattenEq } as never,
        clock,
        ignoreMarketClosed: true,
        getEquityPositions: () => [subDollarPos],
      });
      // $0.50 with 1% (100 bps) trail -> offset = 50 sub-cents ($0.0050), target = 4_950 ($0.4950), NOT floored to 100!
      const [subTrail] = teSub.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'PENNY',
          exitPercent: 100,
          exitStyle: 'SMART',
          trailPercentBps: 100, // 1% of $0.50 = $0.0050 = 50 sub-cents
          confirmTicks: 1,
        },
        [],
        5_000,
      );
      expect(subTrail?.targetUnderlyingSubCents).toBe(4_950);

      // Explicit $0.0025 (25 sub-cent) offset & updateTriggerTarget preserves <100 offset
      const [subTrailOffset] = teSub.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'PENNY',
          exitPercent: 100,
          exitStyle: 'SMART',
          trailOffsetSubCents: 25,
          confirmTicks: 1,
        },
        [],
        5_000,
      );
      expect(subTrailOffset?.targetUnderlyingSubCents).toBe(4_975);
      const patchedSub = teSub.updateTriggerTarget(subTrailOffset!.id, 4_980, false, 5_000);
      expect(patchedSub.trailOffsetSubCents).toBe(20); // NOT clamped to 100!

      // 2. M-1: ignoreMarketClosed=true sends marketHours='regular_hours' even during after-hours clock for MKT trigger
      const [mktSimTrig] = teSub.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'PENNY',
          exitPercent: 100,
          exitStyle: 'MKT',
          condition: 'GTE',
          targetUnderlyingSubCents: 6_000,
          confirmTicks: 1,
        },
        [],
        5_000,
      );
      await teSub.evaluateTick(new Map([['PENNY', 6_100]]), [], extLivePolicy, 'RH-AG-4821', 'sim-mkt-1');
      expect(submitEq).toHaveBeenCalledTimes(1);
      expect((submitEq.mock.calls[0]![0] as { intent: { marketHours: string; orderType: string } }).intent).toMatchObject({
        marketHours: 'regular_hours',
        orderType: 'market',
      });
      expect(ledger.findPriceTriggerById(mktSimTrig!.id)?.status).toBe('EXECUTED');

      // 3. M-1: Transient pre-submit error (CONTRACT_LOCKED) re-arms equity trigger & restores OCO sibling
      submitEq.mockClear();
      submitEq.mockRejectedValueOnce(new ExecutionError('Symbol locked', 'CONTRACT_LOCKED', 409));
      const [eqTp, eqSl] = teSub.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'PENNY',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 7_000,
          stopLossUnderlyingSubCents: 4_000,
        },
        [],
        5_000,
      );
      await teSub.evaluateTick(new Map([['PENNY', 7_100]]), [], extLivePolicy, 'RH-AG-4821', 'transient-1');
      expect(ledger.findPriceTriggerById(eqTp!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(eqSl!.id)?.status).toBe('ARMED');

      // 4. M-1: Outside RTH (ignoreMarketClosed=false), fractional qty floors to whole shares, and < 1 pauses cleanly
      let extPos = makeEqPos({ symbol: 'AAPL', quantity: 10.5, availableQty: 10.5 });
      const extSubmitEq = vi.fn(async () => ({
        order: { id: 'eq-ext-1', state: 'ACCEPTED_WORKING', filledQuantity: 0 },
      }));
      const teExt = new TriggerEngine({
        ledger,
        executionEngine: makeMockExec().engine,
        equityExecutionEngine: { submitEquityOrder: extSubmitEq, flattenEquityPosition: vi.fn() } as never,
        clock,
        ignoreMarketClosed: false,
        getEquityPositions: () => [extPos],
      });
      const [fracWholeTrig] = teExt.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'AAPL',
          exitPercent: 100,
          exitStyle: 'SMART',
          condition: 'GTE',
          targetUnderlyingSubCents: 2_100_000,
          confirmTicks: 1,
        },
        [],
        2_050_000,
      );
      await teExt.evaluateTick(new Map([['AAPL', 2_110_000]]), [], extLivePolicy, 'RH-AG-4821', 'ext-1');
      expect(extSubmitEq).toHaveBeenCalledTimes(1);
      expect((extSubmitEq.mock.calls[0]![0] as { intent: { quantity: number; marketHours: string } }).intent).toMatchObject({
        quantity: 10, // floored from 10.5!
        marketHours: 'extended_hours',
      });
      expect(ledger.findPriceTriggerById(fracWholeTrig!.id)?.status).toBe('EXECUTED');

      // Sub-1 fractional position (0.5 sh) outside RTH -> pauses cleanly (stays ARMED, no order submitted!)
      extSubmitEq.mockClear();
      extPos = makeEqPos({ symbol: 'AAPL', quantity: 0.5, availableQty: 0.5 });
      const [subOneTrig] = teExt.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'AAPL',
          exitPercent: 100,
          exitStyle: 'SMART',
          condition: 'GTE',
          targetUnderlyingSubCents: 2_200_000,
          confirmTicks: 1,
        },
        [],
        2_050_000,
      );
      await teExt.evaluateTick(new Map([['AAPL', 2_210_000]]), [], extLivePolicy, 'RH-AG-4821', 'ext-2');
      expect(extSubmitEq).not.toHaveBeenCalled();
      expect(ledger.findPriceTriggerById(subOneTrig!.id)?.status).toBe('ARMED');

      // 5. M-1: Option executeTriggeredExit & executeTriggeredEntry catch blocks match executeEquityTrigger
      const optPos: OptionPosition = {
        optionId: 'opt-m1-catch',
        chainId: 'chain-spy',
        accountNumber: 'RH-AG-4821',
        symbol: 'SPY',
        strikeSubCents: 5_500_000,
        expirationDate: '2026-12-26',
        optionType: 'call',
        positionType: 'long',
        quantity: 2,
        availableQty: 2,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        averagePriceSubCents: 20_000,
        markSubCents: 22_000,
        bidSubCents: 21_500,
        askSubCents: 22_500,
        lastTradeSubCents: 22_000,
        multiplier: 100,
        tradable: true,
        quoteAsOfMs: clock.now(),
      };
      const mockOptSubmit = vi.fn();
      const mockExec = {
        ...makeMockExec().engine,
        submitOrder: mockOptSubmit,
        getOptionPositions: () => [optPos],
      } as unknown as ExecutionEngine;
      const teOpt = new TriggerEngine({
        ledger,
        executionEngine: mockExec,
        clock,
        ignoreMarketClosed: true,
        getPositions: () => [optPos],
      });

      // (a) Option exit catch with existing RECONCILING order -> stays TRIGGERED with firedOrderId & OCO sibling stays CANCELLED_OCO
      const [optTp1, optSl1] = teOpt.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          optionId: optPos.optionId,
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 5_600_000,
          stopLossUnderlyingSubCents: 5_400_000,
        },
        [optPos],
        5_500_000,
      );
      mockOptSubmit.mockImplementationOnce(async (req: { refId: string }) => {
        ledger.insertOrder({
          id: 'opt-rec-ord-1',
          refId: req.refId,
          payloadHash: 'h-opt-rec',
          brokerOrderId: null,
          parentOrderId: null,
          sagaId: null,
          accountNumber: 'RH-AG-4821',
          assetClass: 'option',
          symbol: 'SPY',
          optionId: optPos.optionId,
          contractLabel: 'SPY $550C',
          action: 'STC',
          orderType: 'smart_chase',
          side: 'sell',
          positionEffect: 'close',
          quantity: 2,
          filledQuantity: 0,
          limitPriceSubCents: 22_000,
          multiplier: 100,
          state: 'RECONCILING',
          rejectReason: '504 timeout',
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        });
        throw new Error('504 timeout');
      });
      await teOpt.evaluateTick(new Map([['SPY', 5_650_000]]), [optPos], extLivePolicy, 'RH-AG-4821', 'opt-rec-1');
      expect(ledger.findPriceTriggerById(optTp1!.id)?.status).toBe('TRIGGERED');
      expect(ledger.findPriceTriggerById(optTp1!.id)?.firedOrderId).toBe('opt-rec-ord-1');
      expect(ledger.findPriceTriggerById(optSl1!.id)?.status).toBe('CANCELLED_OCO');

      // (b) Option exit catch with existing deterministically REJECTED order -> marks FAILED AND restores OCO sibling!
      const [optTp2, optSl2] = teOpt.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          optionId: optPos.optionId,
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 5_700_000,
          stopLossUnderlyingSubCents: 5_300_000,
        },
        [optPos],
        5_500_000,
      );
      mockOptSubmit.mockImplementationOnce(async (req: { refId: string }) => {
        ledger.insertOrder({
          id: 'opt-rej-ord-2',
          refId: req.refId,
          payloadHash: 'h-opt-rej',
          brokerOrderId: null,
          parentOrderId: null,
          sagaId: null,
          accountNumber: 'RH-AG-4821',
          assetClass: 'option',
          symbol: 'SPY',
          optionId: optPos.optionId,
          contractLabel: 'SPY $550C',
          action: 'STC',
          orderType: 'smart_chase',
          side: 'sell',
          positionEffect: 'close',
          quantity: 2,
          filledQuantity: 0,
          limitPriceSubCents: 22_000,
          multiplier: 100,
          state: 'REJECTED',
          rejectReason: 'Broker rejected',
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        });
        throw new Error('Broker rejected');
      });
      await teOpt.evaluateTick(new Map([['SPY', 5_750_000]]), [optPos], extLivePolicy, 'RH-AG-4821', 'opt-rej-1');
      expect(ledger.findPriceTriggerById(optTp2!.id)?.status).toBe('FAILED');
      expect(ledger.findPriceTriggerById(optTp2!.id)?.firedOrderId).toBe('opt-rej-ord-2');
      expect(ledger.findPriceTriggerById(optSl2!.id)?.status).toBe('ARMED');

      ledger.close();
    });

    it('coalesces simultaneous same-contract EXIT triggers into a single combined exit order (prevents XSP 4x1 lock/workingClose race)', async () => {
      const clock = new FakeClock(1_797_270_000_000); // Mon 2026-12-14 12:40 ET
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const xspPos = makePosition({
        optionId: 'opt-xsp-730p',
        symbol: 'XSP',
        optionType: 'put',
        strikeSubCents: 7_300_000,
        quantity: 4,
        availableQty: 4,
        bidSubCents: 9_400,
        askSubCents: 9_500,
        markSubCents: 9_500,
      });
      const mock = makeMockExec();
      let liveMarkSubCents = 11_500;
      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        getOptionPositions: () => [{ ...xspPos, markSubCents: liveMarkSubCents }],
        getQuote: () => ({
          optionId: xspPos.optionId,
          chainId: xspPos.chainId,
          symbol: 'XSP',
          expirationDate: xspPos.expirationDate,
          strikeSubCents: xspPos.strikeSubCents,
          optionType: 'put',
          multiplier: 100,
          minTicks: PENNY_MIN_TICKS,
          bidSubCents: liveMarkSubCents,
          askSubCents: liveMarkSubCents + 100,
          markSubCents: liveMarkSubCents,
          lastTradeSubCents: liveMarkSubCents,
          priorCloseSubCents: 12_000,
          bidSize: 20,
          askSize: 10,
          volume: 100,
          openInterest: 500,
          delta: -0.5,
          gamma: 0.02,
          theta: -0.05,
          vega: 0.1,
          impliedVolatility: 0.2,
          quoteAsOfMs: clock.now(),
        }),
      });

      // Arm 4 separate 1x stop triggers at Mark <= $0.96 on a 4x position (while Mark is $1.15)
      const createdIds: string[] = [];
      for (let i = 0; i < 4; i++) {
        const [trig] = te.createTriggers(
          {
            accountNumber: xspPos.accountNumber,
            optionId: xspPos.optionId,
            priceBasis: 'OPTION_MARK',
            triggerRole: 'EXIT',
            quantity: 1,
            exitPercent: 25,
            exitStyle: 'SMART',
            confirmTicks: 1,
            condition: 'LTE',
            targetUnderlyingSubCents: 9_600,
            allowImmediateTrigger: false,
          },
          [{ ...xspPos, markSubCents: liveMarkSubCents }],
          11_500,
        );
        createdIds.push(trig!.id);
      }

      // Single tick drops Mark to $0.94 -> all 4 coalesce into ONE STC 4x order
      liveMarkSubCents = 9_400;
      await te.evaluateTick(
        new Map([['XSP', 7_295_900]]),
        [{ ...xspPos, markSubCents: 9_400 }],
        livePolicy,
        xspPos.accountNumber,
        'xsp-coal-1',
      );

      expect(mock.submitOrder).toHaveBeenCalledTimes(1);
      const submitCall = mock.submitOrder.mock.calls[0]?.[0] as {
        intent: { action: string; quantity: number };
      };
      expect(submitCall.intent.action).toBe('STC');
      expect(submitCall.intent.quantity).toBe(4);

      for (const id of createdIds) {
        const row = ledger.findPriceTriggerById(id);
        expect(row?.status).toBe('EXECUTED');
        expect(row?.firedOrderId).toBe('local-ord-1');
      }

      ledger.close();
    });

    it('auto-trims and removes excess fixed-qty stops on partial & full sells while preserving OCO symmetry, resting unfilled limits, percent exits, and entries', async () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const mock = makeMockExec();
      let livePos: OptionPosition | null = makePosition({
        optionId: 'opt-spxw-7295p',
        symbol: 'SPXW',
        optionType: 'put',
        strikeSubCents: 72_950_000,
        quantity: 3,
        availableQty: 3,
        bidSubCents: 11_000,
        askSubCents: 11_500,
        markSubCents: 11_300,
      });
      const makeLiveQuote = (mark: number): OptionContractQuote => ({
        optionId: 'opt-spxw-7295p',
        chainId: 'chain-spy',
        symbol: 'SPXW',
        expirationDate: '2026-12-18',
        strikeSubCents: 72_950_000,
        optionType: 'put',
        multiplier: 100,
        minTicks: PENNY_MIN_TICKS,
        bidSubCents: mark - 100,
        askSubCents: mark + 100,
        markSubCents: mark,
        lastTradeSubCents: mark,
        priorCloseSubCents: 12_000,
        bidSize: 50,
        askSize: 50,
        volume: 100,
        openInterest: 500,
        delta: -0.15,
        gamma: 0.01,
        theta: -0.05,
        vega: 0.1,
        impliedVolatility: 0.14,
        quoteAsOfMs: clock.now(),
      });
      let liveMark = 11_300;
      const toasts: Array<{ level: string; title: string; detail?: string }> = [];
      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        getPositions: () => (livePos ? [livePos] : []),
        getQuote: () => makeLiveQuote(liveMark),
        onToast: (t) => toasts.push(t),
      });

      // 1. Exact screenshot scenario: 3 separate 1x stop triggers at Mark <= $0.45 on 3x position
      const stpIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        clock.setNow(clock.now() + 100);
        const [tr] = te.createTriggers(
          {
            accountNumber: livePos.accountNumber,
            optionId: livePos.optionId,
            priceBasis: 'OPTION_MARK',
            triggerRole: 'EXIT',
            quantity: 1,
            exitPercent: 33,
            exitStyle: 'SMART',
            confirmTicks: 1,
            condition: 'LTE',
            targetUnderlyingSubCents: 4_500,
            allowImmediateTrigger: false,
          },
          [livePos],
          73_100_000,
        );
        stpIds.push(tr!.id);
      }

      // Resting UNFILLED limit sell (workingCloseQty=1, availableQty=2, quantity still 3) -> MUST NOT trim stops!
      livePos = { ...livePos, workingCloseQty: 1, availableQty: 2, quantity: 3 };
      const restingRes = te.reconcileOptionExitTriggers(livePos.accountNumber, [livePos]);
      expect(restingRes.cancelledExcessIds).toEqual([]);
      expect(restingRes.trimmed).toEqual([]);
      expect(stpIds.map((id) => ledger.findPriceTriggerById(id)?.status)).toEqual([
        'ARMED',
        'ARMED',
        'ARMED',
      ]);

      // Manual partial sell of 1x fills -> position drops 3 -> 2 -> newest 1x stop is auto-cancelled!
      livePos = { ...livePos, workingCloseQty: 0, availableQty: 2, quantity: 2 };
      const partialRes = te.reconcileOptionExitTriggers(livePos.accountNumber, [livePos]);
      expect(partialRes.cancelledExcessIds).toEqual([stpIds[2]!]);
      expect(partialRes.trimmed).toEqual([]);
      expect(ledger.findPriceTriggerById(stpIds[0]!)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(stpIds[1]!)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(stpIds[2]!)?.status).toBe('CANCELLED');
      expect(ledger.findPriceTriggerById(stpIds[2]!)?.statusReason).toMatch(/Auto-trimmed.*2x/i);

      // Manual full sell of remaining 2x -> position flat -> remaining 2 stops immediately CANCELLED_FLAT!
      livePos = null;
      const flatRes = te.reconcileOptionExitTriggers('RH-AG-4821', []);
      expect(flatRes.cancelledFlatIds).toHaveLength(2);
      expect(ledger.findPriceTriggerById(stpIds[0]!)?.status).toBe('CANCELLED_FLAT');
      expect(ledger.findPriceTriggerById(stpIds[1]!)?.status).toBe('CANCELLED_FLAT');

      // 2. Single 3x OCO bracket + percent-based exit + ENTRY trigger:
      //    partial sell 3 -> 2 trims BOTH OCO legs from 3x -> 2x, keeps percent exit & entry untouched!
      livePos = makePosition({
        optionId: 'opt-spxw-7295p',
        symbol: 'SPXW',
        optionType: 'put',
        strikeSubCents: 72_950_000,
        quantity: 3,
        availableQty: 3,
        bidSubCents: 11_000,
        askSubCents: 11_500,
        markSubCents: 11_300,
      });
      clock.setNow(clock.now() + 100);
      const ocoPair = te.createTriggers(
        {
          accountNumber: livePos.accountNumber,
          optionId: livePos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          quantity: 3,
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 20_000,
          stopLossUnderlyingSubCents: 4_500,
          allowImmediateTrigger: false,
        },
        [livePos],
        73_100_000,
      );
      expect(ocoPair).toHaveLength(2);
      const [pctStop] = te.createTriggers(
        {
          accountNumber: livePos.accountNumber,
          optionId: livePos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          condition: 'LTE',
          targetUnderlyingSubCents: 4_000,
          allowImmediateTrigger: false,
        },
        [livePos],
        73_100_000,
      );
      const [entryBuy] = te.createTriggers(
        {
          accountNumber: livePos.accountNumber,
          optionId: livePos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'ENTRY_BUY',
          quantity: 2,
          exitPercent: 100,
          exitStyle: 'SMART',
          confirmTicks: 1,
          condition: 'GTE',
          targetUnderlyingSubCents: 15_000,
          allowImmediateTrigger: false,
        },
        [livePos],
        73_100_000,
      );

      // Partial sell 3 -> 2 via evaluateTick (also proves pre-fire trim works on same tick!)
      livePos = { ...livePos, quantity: 2, availableQty: 2 };
      clock.setNow(clock.now() + 500);
      await te.evaluateTick(new Map([['SPXW', 73_100_000]]), [livePos], livePolicy, livePos.accountNumber, 'trim-oco-1');
      expect(mock.submitOrder).not.toHaveBeenCalled();

      // Both TP and SL OCO legs trimmed from 3 -> 2 (independent sides, NOT wiped as 6 > 2!)
      for (const leg of ocoPair) {
        const updated = ledger.findPriceTriggerById(leg.id)!;
        expect(updated.status).toBe('ARMED');
        expect(updated.quantity).toBe(2);
        expect(updated.exitPercent).toBe(100);
      }
      // Percent-based stop (quantity: null) & ENTRY_BUY remain untouched
      expect(ledger.findPriceTriggerById(pctStop!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(pctStop!.id)?.quantity).toBeNull();
      expect(ledger.findPriceTriggerById(entryBuy!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(entryBuy!.id)?.quantity).toBe(2);

      // Now verify stacked mixed quantities (2x + 1x on 3x -> sell 2x leaving 1x: cancels 1x, trims 2x -> 1x)
      te.cancelTrigger(ocoPair[0]!.id, true);
      te.cancelTrigger(pctStop!.id, false);
      livePos = { ...livePos, quantity: 3, availableQty: 3 };
      clock.setNow(clock.now() + 100);
      const [stp2] = te.createTriggers(
        {
          accountNumber: livePos.accountNumber,
          optionId: livePos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          quantity: 2,
          exitPercent: 67,
          exitStyle: 'SMART',
          confirmTicks: 1,
          condition: 'LTE',
          targetUnderlyingSubCents: 5_000,
          allowImmediateTrigger: false,
        },
        [livePos],
        73_100_000,
      );
      clock.setNow(clock.now() + 100);
      const [stp1] = te.createTriggers(
        {
          accountNumber: livePos.accountNumber,
          optionId: livePos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          quantity: 1,
          exitPercent: 33,
          exitStyle: 'SMART',
          confirmTicks: 1,
          condition: 'LTE',
          targetUnderlyingSubCents: 4_500,
          allowImmediateTrigger: false,
        },
        [livePos],
        73_100_000,
      );
      livePos = { ...livePos, quantity: 1, availableQty: 1 };
      const stackRes = te.reconcileOptionExitTriggers(livePos.accountNumber, [livePos]);
      expect(stackRes.cancelledExcessIds).toEqual([stp1!.id]);
      expect(stackRes.trimmed).toEqual([{ id: stp2!.id, previousQty: 2, nextQty: 1 }]);
      expect(ledger.findPriceTriggerById(stp1!.id)?.status).toBe('CANCELLED');
      expect(ledger.findPriceTriggerById(stp2!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(stp2!.id)?.quantity).toBe(1);

      // Drop mark to $0.49 -> fires trimmed 1x stop cleanly (not 2x!)
      liveMark = 4_900;
      clock.setNow(clock.now() + 500);
      await te.evaluateTick(new Map([['SPXW', 73_100_000]]), [livePos], livePolicy, livePos.accountNumber, 'trim-fire-1');
      expect(mock.submitOrder).toHaveBeenCalledTimes(1);
      const fireCall = mock.submitOrder.mock.calls[0]?.[0] as { intent: { quantity: number } };
      expect(fireCall.intent.quantity).toBe(1);
      // Entry trigger STILL armed even if position goes flat
      te.reconcileOptionExitTriggers('RH-AG-4821', []);
      expect(ledger.findPriceTriggerById(entryBuy!.id)?.status).toBe('ARMED');

      ledger.close();
    });

    it('auto-trims excess fixed-qty equity stop triggers on partial share sale and disarms on full close', () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mock = makeMockExec();

      let eqPos = {
        accountNumber: 'RH-AG-4821',
        symbol: 'NVDA',
        quantity: 10,
        availableQty: 10,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingOptionsEventsQty: 0,
        averageCostSubCents: 1_200_000,
        lastPriceSubCents: 1_300_000,
        bidSubCents: 1_299_900,
        askSubCents: 1_300_100,
        dayPnlCents: 0,
        totalPnlCents: 10_000,
        totalPnlPct: 8.33,
        marketValueCents: 130_000,
        tradable: true,
      };
      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        getEquityPositions: () => (eqPos.quantity > 0 ? [eqPos] : []),
      });

      const [sl1] = te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'NVDA',
          quantity: 5,
          exitPercent: 50,
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 1_250_000,
        },
        [],
        1_300_000,
      );
      clock.setNow(clock.now() + 100);
      const [sl2] = te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'NVDA',
          quantity: 5,
          exitPercent: 50,
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 1_200_000,
        },
        [],
        1_300_000,
      );

      // Sell 4 shares -> 6 remaining -> newest 5-share SL trimmed to 1 share (5 + 1 = 6)
      eqPos = { ...eqPos, quantity: 6, availableQty: 6 };
      const res1 = te.reconcileEquityExitTriggers('RH-AG-4821', [eqPos]);
      expect(res1.cancelledExcessIds).toEqual([]);
      expect(res1.trimmed).toEqual([{ id: sl2!.id, previousQty: 5, nextQty: 1 }]);
      expect(ledger.findPriceTriggerById(sl1!.id)?.quantity).toBe(5);
      expect(ledger.findPriceTriggerById(sl2!.id)?.quantity).toBe(1);

      // Sell remaining 6 shares -> both disarmed as CANCELLED_FLAT
      eqPos = { ...eqPos, quantity: 0, availableQty: 0 };
      const res2 = te.reconcileEquityExitTriggers('RH-AG-4821', []);
      expect(res2.cancelledFlatIds).toHaveLength(2);
      expect(ledger.findPriceTriggerById(sl1!.id)?.status).toBe('CANCELLED_FLAT');
      expect(ledger.findPriceTriggerById(sl2!.id)?.status).toBe('CANCELLED_FLAT');

      ledger.close();
    });

    it('preserves dual-mechanism stops (hard stop + trailing stop) when position is unchanged, trims both independently on reduction, and honors concurrent trims during sequential fire', async () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      let livePos = makePosition({
        optionId: 'opt-dual-spxw',
        symbol: 'SPXW',
        optionType: 'put',
        strikeSubCents: 72_950_000,
        quantity: 3,
        availableQty: 3,
        bidSubCents: 11_000,
        askSubCents: 11_500,
        markSubCents: 11_300,
      });
      let liveMark = 11_300;
      const makeQ = (m: number): OptionContractQuote => ({
        optionId: 'opt-dual-spxw',
        chainId: 'chain-spy',
        symbol: 'SPXW',
        expirationDate: '2026-12-18',
        strikeSubCents: 72_950_000,
        optionType: 'put',
        multiplier: 100,
        minTicks: PENNY_MIN_TICKS,
        bidSubCents: m - 100,
        askSubCents: m + 100,
        markSubCents: m,
        lastTradeSubCents: m,
        priorCloseSubCents: 12_000,
        bidSize: 50,
        askSize: 50,
        volume: 100,
        openInterest: 500,
        delta: -0.15,
        gamma: 0.01,
        theta: -0.05,
        vega: 0.1,
        impliedVolatility: 0.14,
        quoteAsOfMs: clock.now(),
      });

      const submittedQtys: number[] = [];
      let teRef!: TriggerEngine;
      const submitOrder = vi.fn(async (req: { intent: { quantity: number } }) => {
        submittedQtys.push(req.intent.quantity);
        // Simulate: when the first MKT trigger (1x) fills, a manual 1x sell also lands -> pos drops 4 -> 2,
        // concurrently trimming the second queued SMART trigger from 2x -> 1x before it fires!
        if (submittedQtys.length === 1 && livePos.quantity === 4) {
          livePos = { ...livePos, quantity: 2, availableQty: 2 };
          teRef.reconcileOptionExitTriggers(livePos.accountNumber, [livePos]);
        }
        return {
          order: { id: `ord-${submittedQtys.length}`, state: 'FILLED', filledQuantity: req.intent.quantity },
          evaluation: { allowed: true },
          idempotentReplay: false,
          latencyMs: 5,
        };
      });
      const te = new TriggerEngine({
        ledger,
        executionEngine: { ...makeMockExec().engine, submitOrder } as unknown as ExecutionEngine,
        clock,
        getPositions: () => [livePos],
        getQuote: () => makeQ(liveMark),
      });
      teRef = te;

      // 1. Dual-mechanism stops on 3x position: 3x hard floor + 3x trailing stop
      const [hardStop] = te.createTriggers(
        {
          accountNumber: livePos.accountNumber,
          optionId: livePos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          quantity: 3,
          exitPercent: 100,
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 4_500,
        },
        [livePos],
        73_100_000,
      );
      clock.setNow(clock.now() + 100);
      const [trailStop] = te.createTriggers(
        {
          accountNumber: livePos.accountNumber,
          optionId: livePos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          quantity: 3,
          exitPercent: 100,
          exitStyle: 'SMART',
          trailOffsetSubCents: 2_000,
        },
        [livePos],
        73_100_000,
      );

      // Tick with unchanged quantity=3 -> BOTH hard floor & trailing stop MUST remain ARMED at 3x!
      clock.setNow(clock.now() + 500);
      await te.evaluateTick(new Map([['SPXW', 73_100_000]]), [livePos], livePolicy, livePos.accountNumber, 'dual-1');
      expect(ledger.findPriceTriggerById(hardStop!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(hardStop!.id)?.quantity).toBe(3);
      expect(ledger.findPriceTriggerById(trailStop!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(trailStop!.id)?.quantity).toBe(3);

      // Sell 1x (3 -> 2) -> BOTH hard floor & trailing stop independently trim from 3x -> 2x!
      livePos = { ...livePos, quantity: 2, availableQty: 2 };
      const trimRes = te.reconcileOptionExitTriggers(livePos.accountNumber, [livePos]);
      expect(trimRes.cancelledExcessIds).toEqual([]);
      expect(trimRes.trimmed).toHaveLength(2);
      expect(ledger.findPriceTriggerById(hardStop!.id)?.quantity).toBe(2);
      expect(ledger.findPriceTriggerById(trailStop!.id)?.quantity).toBe(2);

      // 2. Concurrent trim during sequential fire of distinct exitStyles (MKT 1x + SMART 2x + SMART 1x on 4x)
      te.cancelTrigger(hardStop!.id, false);
      te.cancelTrigger(trailStop!.id, false);
      livePos = { ...livePos, quantity: 4, availableQty: 4 };
      const mktPolicy: RiskPolicy = { ...livePolicy, allowMarketOrders: true };
      ledger.saveRiskPolicy(mktPolicy, clock.now());

      te.createTriggers(
        {
          accountNumber: livePos.accountNumber,
          optionId: livePos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          quantity: 1,
          exitPercent: 25,
          exitStyle: 'MKT',
          condition: 'LTE',
          targetUnderlyingSubCents: 5_000,
        },
        [livePos],
        73_100_000,
      );
      clock.setNow(clock.now() + 100);
      const [smartLower] = te.createTriggers(
        {
          accountNumber: livePos.accountNumber,
          optionId: livePos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          quantity: 1,
          exitPercent: 25,
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 3_000,
        },
        [livePos],
        73_100_000,
      );
      clock.setNow(clock.now() + 100);
      const [smartMid] = te.createTriggers(
        {
          accountNumber: livePos.accountNumber,
          optionId: livePos.optionId,
          priceBasis: 'OPTION_MARK',
          triggerRole: 'EXIT',
          quantity: 2,
          exitPercent: 50,
          exitStyle: 'SMART',
          condition: 'LTE',
          targetUnderlyingSubCents: 4_500,
        },
        [livePos],
        73_100_000,
      );

      // Mark drops to $0.44 -> both MKT (1x) and SMART mid (2x) enter toFire sequentially.
      // During MKT's submitOrder, pos drops 4 -> 2, trimming smartMid from 2x -> 1x (preserving smartLower 1x).
      // smartMid MUST fire 1x (from fresh SQLite row), NOT stale 2x!
      liveMark = 4_400;
      clock.setNow(clock.now() + 500);
      await te.evaluateTick(new Map([['SPXW', 73_100_000]]), [livePos], mktPolicy, livePos.accountNumber, 'seq-trim-1');

      expect(submittedQtys).toEqual([1, 1]);
      expect(ledger.findPriceTriggerById(smartMid!.id)?.status).toBe('EXECUTED');
      expect(ledger.findPriceTriggerById(smartLower!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(smartLower!.id)?.quantity).toBe(1);

      ledger.close();
    });

    it('persists shared coalesced refId atomically before submitOrder so startup crash recovery resolves T2..Tn to EXECUTED/TRIGGERED without re-arming OCO siblings', async () => {
      const clock = new FakeClock(1_797_270_000_000); // Mon 2026-12-14 12:40 ET
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const pos = makePosition({
        optionId: 'opt-coal-crash',
        symbol: 'SPY',
        quantity: 2,
        availableQty: 2,
        markSubCents: 12_000,
      });

      // Simulate a crash mid-submitOrder right after the order row is inserted into SQLite
      let capturedRefId = '';
      let crashOnSubmit = true;
      const crashingExec = {
        submitOrder: vi.fn(async (req: { refId: string }) => {
          capturedRefId = req.refId;
          ledger.insertOrder({
            id: 'ord-coalesced-crash-1',
            refId: req.refId,
            payloadHash: 'hash-coal-1',
            brokerOrderId: 'brk-coal-1',
            parentOrderId: null,
            sagaId: null,
            accountNumber: pos.accountNumber,
            assetClass: 'option',
            symbol: pos.symbol,
            optionId: pos.optionId,
            contractLabel: 'SPY $580C',
            action: 'STC',
            orderType: 'smart_chase',
            side: 'sell',
            positionEffect: 'close',
            quantity: 2,
            filledQuantity: 2,
            limitPriceSubCents: 12_000,
            multiplier: 100,
            state: 'FILLED',
            rejectReason: null,
            createdAtMs: clock.now(),
            updatedAtMs: clock.now(),
          });
          if (crashOnSubmit) {
            // Never resolves — simulates hard process crash before finalizeAllClaimedTriggers runs
            await new Promise<never>(() => {});
          }
          return { order: ledger.findOrderById('ord-coalesced-crash-1')!, latencyMs: 12 };
        }),
        flattenPosition: vi.fn(),
        getOptionPositions: () => [pos],
      } as unknown as ExecutionEngine;

      const te1 = new TriggerEngine({
        ledger,
        executionEngine: crashingExec,
        clock,
        ignoreMarketClosed: true,
        getPositions: () => [pos],
      });

      // Arm two OCO brackets (T1 SL+TP, T2 SL+TP) on the same contract with identical SL target
      const [t1Tp, t1Sl] = te1.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          exitStyle: 'SMART',
          quantity: 1,
          exitPercent: 50,
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 6_200_000,
          stopLossUnderlyingSubCents: 5_700_000,
        },
        [pos],
        5_900_000,
      );
      const [t2Tp, t2Sl] = te1.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          exitStyle: 'SMART',
          quantity: 1,
          exitPercent: 50,
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 6_250_000,
          stopLossUnderlyingSubCents: 5_700_000,
        },
        [pos],
        5_900_000,
      );

      // Fire both stops simultaneously -> coalesced into 1 order; hangs inside submitOrder (simulated crash)
      void te1.evaluateTick(new Map([['SPY', 5_650_000]]), [pos], livePolicy, pos.accountNumber, 'crash-1');
      // Wait one microtask flush for synchronous claim transaction + submitOrder insertion
      await Promise.resolve();
      await Promise.resolve();

      expect(capturedRefId).toBeTruthy();
      expect(ledger.findPriceTriggerById(t1Sl!.id)?.status).toBe('TRIGGERED');
      expect(ledger.findPriceTriggerById(t2Sl!.id)?.status).toBe('TRIGGERED');
      expect(ledger.findPriceTriggerById(t1Sl!.id)?.firedRefId).toBe(capturedRefId);
      expect(ledger.findPriceTriggerById(t2Sl!.id)?.firedRefId).toBe(capturedRefId);
      expect(ledger.findPriceTriggerById(t1Tp!.id)?.status).toBe('CANCELLED_OCO');
      expect(ledger.findPriceTriggerById(t2Tp!.id)?.status).toBe('CANCELLED_OCO');

      // Simulate fresh server restart with a new TriggerEngine instance
      crashOnSubmit = false;
      const teRestarted = new TriggerEngine({
        ledger,
        executionEngine: makeMockExec().engine,
        clock,
        ignoreMarketClosed: true,
        getPositions: () => [],
      });

      const recovered = teRestarted.reconcileOnStartup();
      expect(recovered.map((r) => r.id).sort()).toEqual([t1Sl!.id, t2Sl!.id].sort());
      // BOTH primary T1 and coalesced T2 recover as EXECUTED with linked orderId!
      expect(ledger.findPriceTriggerById(t1Sl!.id)?.status).toBe('EXECUTED');
      expect(ledger.findPriceTriggerById(t1Sl!.id)?.firedOrderId).toBe('ord-coalesced-crash-1');
      expect(ledger.findPriceTriggerById(t2Sl!.id)?.status).toBe('EXECUTED');
      expect(ledger.findPriceTriggerById(t2Sl!.id)?.firedOrderId).toBe('ord-coalesced-crash-1');
      // Neither OCO take-profit sibling was re-armed!
      expect(ledger.findPriceTriggerById(t1Tp!.id)?.status).toBe('CANCELLED_OCO');
      expect(ledger.findPriceTriggerById(t2Tp!.id)?.status).toBe('CANCELLED_OCO');

      // Also verify CONTRACT_LOCKING_STATES (RECONCILING): keeps coalesced T2 TRIGGERED (never FAILED / re-armed OCO)
      const [t3Tp, t3Sl] = teRestarted.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          exitStyle: 'SMART',
          quantity: 1,
          exitPercent: 50,
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 6_300_000,
          stopLossUnderlyingSubCents: 5_600_000,
        },
        [pos],
        5_900_000,
      );
      const sharedRecRef = deriveDeterministicUuidV4('price-trigger:primary-rec-case');
      ledger.insertOrder({
        id: 'ord-coalesced-rec-2',
        refId: sharedRecRef,
        payloadHash: 'hash-coal-rec-2',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: pos.accountNumber,
        assetClass: 'option',
        symbol: pos.symbol,
        optionId: pos.optionId,
        contractLabel: 'SPY $580C',
        action: 'STC',
        orderType: 'smart_chase',
        side: 'sell',
        positionEffect: 'close',
        quantity: 2,
        filledQuantity: 0,
        limitPriceSubCents: 12_000,
        multiplier: 100,
        state: 'RECONCILING',
        rejectReason: null,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      });
      ledger.tryFirePriceTriggerWithSiblings(
        t3Sl!.id,
        t3Sl!.ocoGroupId,
        5_550_000,
        clock.now(),
        sharedRecRef,
      );
      const recRes = teRestarted.reconcileOnStartup();
      expect(recRes).toHaveLength(0);
      expect(ledger.findPriceTriggerById(t3Sl!.id)?.status).toBe('TRIGGERED');
      expect(ledger.findPriceTriggerById(t3Tp!.id)?.status).toBe('CANCELLED_OCO');

      ledger.close();
    });

    it('auto-trims oversized individual fixed-qty option & equity EXIT triggers on cold start even when prevQty is undefined', () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const optPosBefore = makePosition({
        optionId: 'opt-cold-trim',
        symbol: 'NVDA',
        quantity: 5,
        availableQty: 5,
      });
      const eqPosBefore = {
        accountNumber: optPosBefore.accountNumber,
        symbol: 'NVDA',
        quantity: 100,
        availableQty: 100,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingOptionsEventsQty: 0,
        averageCostSubCents: 1_200_000,
        lastPriceSubCents: 1_250_000,
        bidSubCents: 1_249_500,
        askSubCents: 1_250_500,
        dayPnlCents: 0,
        totalPnlCents: 500_000,
        totalPnlPct: 4.17,
        marketValueCents: 1_250_000,
        tradable: true,
      };

      const teBeforeRestart = new TriggerEngine({
        ledger,
        executionEngine: makeMockExec().engine,
        clock,
        getPositions: () => [optPosBefore],
        getEquityPositions: () => [eqPosBefore],
      });

      const [optSlOversized] = teBeforeRestart.createTriggers(
        {
          accountNumber: optPosBefore.accountNumber,
          optionId: optPosBefore.optionId,
          exitStyle: 'SMART',
          quantity: 5,
          exitPercent: 100,
          confirmTicks: 1,
          condition: 'LTE',
          targetUnderlyingSubCents: 1_150_000,
        },
        [optPosBefore],
        1_250_000,
      );
      const [optSlValid] = teBeforeRestart.createTriggers(
        {
          accountNumber: optPosBefore.accountNumber,
          optionId: optPosBefore.optionId,
          exitStyle: 'SMART',
          quantity: 2,
          exitPercent: 40,
          confirmTicks: 1,
          condition: 'LTE',
          targetUnderlyingSubCents: 1_120_000,
        },
        [optPosBefore],
        1_250_000,
      );
      const [eqSlOversized] = teBeforeRestart.createTriggers(
        {
          accountNumber: eqPosBefore.accountNumber,
          assetClass: 'equity',
          symbol: 'NVDA',
          exitStyle: 'SMART',
          quantity: 100,
          exitPercent: 100,
          confirmTicks: 1,
          condition: 'LTE',
          targetUnderlyingSubCents: 1_180_000,
        },
        [],
        1_250_000,
      );

      // Fresh TriggerEngine instance simulates server restart where prevQty maps are empty (prevQty === undefined)
      // while external partial sells reduced option pos 5 -> 2 and equity pos 100 -> 40!
      const teColdStart = new TriggerEngine({
        ledger,
        executionEngine: makeMockExec().engine,
        clock,
      });

      const optRes = teColdStart.reconcileOptionExitTriggers(optPosBefore.accountNumber, [
        { ...optPosBefore, quantity: 2, availableQty: 2 },
      ]);
      expect(optRes.trimmed).toEqual([
        { id: optSlOversized!.id, previousQty: 5, nextQty: 2 },
      ]);
      expect(ledger.findPriceTriggerById(optSlOversized!.id)?.quantity).toBe(2);
      expect(ledger.findPriceTriggerById(optSlOversized!.id)?.exitPercent).toBe(100);
      // Individual trigger with quantity <= pos.quantity remains untouched
      expect(ledger.findPriceTriggerById(optSlValid!.id)?.quantity).toBe(2);

      const eqRes = teColdStart.reconcileEquityExitTriggers(eqPosBefore.accountNumber, [
        { ...eqPosBefore, quantity: 40, availableQty: 40 },
      ]);
      expect(eqRes.trimmed).toEqual([
        { id: eqSlOversized!.id, previousQty: 100, nextQty: 40 },
      ]);
      expect(ledger.findPriceTriggerById(eqSlOversized!.id)?.quantity).toBe(40);
      expect(ledger.findPriceTriggerById(eqSlOversized!.id)?.exitPercent).toBe(100);

      ledger.close();
    });

    it('coalesces simultaneous same-symbol same-account same-style equity EXIT triggers into ONE combined order with atomic firedRefId and OCO sibling cancellation', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0)); // Tue 11:00 ET
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const eqPos = {
        accountNumber: 'RH-AG-4821',
        symbol: 'NVDA',
        quantity: 100,
        availableQty: 100,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingOptionsEventsQty: 0,
        averageCostSubCents: 1_200_000,
        lastPriceSubCents: 1_250_000,
        bidSubCents: 1_249_500,
        askSubCents: 1_250_500,
        dayPnlCents: 0,
        totalPnlCents: 500_000,
        totalPnlPct: 4.17,
        marketValueCents: 1_250_000,
        tradable: true,
      };

      const submitEquityOrder = vi.fn(
        async (req: { refId: string; intent: { quantity: number; symbol: string } }) => ({
          order: {
            id: 'eq-coalesced-ord-1',
            refId: req.refId,
            payloadHash: 'hash-eq-coal-1',
            brokerOrderId: 'brk-eq-coal-1',
            parentOrderId: null,
            sagaId: null,
            accountNumber: 'RH-AG-4821',
            assetClass: 'equity' as const,
            symbol: req.intent.symbol,
            optionId: `eq:${req.intent.symbol}`,
            contractLabel: `${req.intent.symbol} ${req.intent.quantity}sh`,
            action: 'STC' as const,
            orderType: 'smart_chase' as const,
            side: 'sell' as const,
            positionEffect: 'close' as const,
            quantity: req.intent.quantity,
            filledQuantity: req.intent.quantity,
            limitPriceSubCents: 1_100_000,
            multiplier: 1,
            state: 'FILLED' as const,
            rejectReason: null,
            createdAtMs: clock.now(),
            updatedAtMs: clock.now(),
          },
          brokerOrder: null,
          evaluation: { allowed: true, checks: [] },
          idempotentReplay: false,
          latencyMs: 12,
        }),
      );
      const flattenEquityPosition = vi.fn();

      const te = new TriggerEngine({
        ledger,
        executionEngine: makeMockExec().engine,
        equityExecutionEngine: { submitEquityOrder, flattenEquityPosition } as never,
        clock,
        ignoreMarketClosed: true,
        getEquityPositions: () => [eqPos],
      });

      // Two separate OCO brackets on NVDA (40sh stop @ $120 + TP @ $140, and 60sh stop @ $118 + TP @ $145)
      const [tp1, sl1] = te.createTriggers(
        {
          accountNumber: eqPos.accountNumber,
          assetClass: 'equity',
          symbol: 'NVDA',
          exitStyle: 'SMART',
          quantity: 40,
          exitPercent: 40,
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 1_400_000,
          stopLossUnderlyingSubCents: 1_200_000,
        },
        [],
        1_250_000,
      );
      const [tp2, sl2] = te.createTriggers(
        {
          accountNumber: eqPos.accountNumber,
          assetClass: 'equity',
          symbol: 'NVDA',
          exitStyle: 'SMART',
          quantity: 60,
          exitPercent: 60,
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 1_450_000,
          stopLossUnderlyingSubCents: 1_180_000,
        },
        [],
        1_250_000,
      );

      // Gap-down to $110 breaches BOTH stops simultaneously
      await te.evaluateTick(new Map([['NVDA', 1_100_000]]), [], livePolicy, eqPos.accountNumber, 'tick-gap-1');

      // Executed as ONE combined 100-share exit order (never two racing orders / never 2nd FAILED)
      expect(submitEquityOrder).toHaveBeenCalledTimes(1);
      expect(flattenEquityPosition).not.toHaveBeenCalled();
      expect(submitEquityOrder.mock.calls[0]![0].intent.quantity).toBe(100);

      const finalSl1 = ledger.findPriceTriggerById(sl1!.id)!;
      const finalSl2 = ledger.findPriceTriggerById(sl2!.id)!;
      const finalTp1 = ledger.findPriceTriggerById(tp1!.id)!;
      const finalTp2 = ledger.findPriceTriggerById(tp2!.id)!;

      expect(finalSl1.status).toBe('EXECUTED');
      expect(finalSl2.status).toBe('EXECUTED');
      expect(finalSl1.firedOrderId).toBe('eq-coalesced-ord-1');
      expect(finalSl2.firedOrderId).toBe('eq-coalesced-ord-1');
      // Shared firedRefId persisted atomically on both coalesced triggers
      expect(finalSl1.firedRefId).toBeTruthy();
      expect(finalSl2.firedRefId).toBe(finalSl1.firedRefId);
      // Both OCO take-profit siblings cancelled atomically
      expect(finalTp1.status).toBe('CANCELLED_OCO');
      expect(finalTp2.status).toBe('CANCELLED_OCO');

      ledger.close();
    });

    it('re-arms ALL coalesced equity EXIT triggers and restores ALL cancelled OCO siblings on transient pre-submit error', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0));
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const eqPos = {
        accountNumber: 'RH-AG-4821',
        symbol: 'NVDA',
        quantity: 50,
        availableQty: 50,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingOptionsEventsQty: 0,
        averageCostSubCents: 1_200_000,
        lastPriceSubCents: 1_250_000,
        bidSubCents: 1_249_500,
        askSubCents: 1_250_500,
        dayPnlCents: 0,
        totalPnlCents: 250_000,
        totalPnlPct: 4.17,
        marketValueCents: 625_000,
        tradable: true,
      };

      const submitEquityOrder = vi.fn(async () => {
        throw new ExecutionError('Quote temporarily stale', 'QUOTE_STALE', 503);
      });

      const te = new TriggerEngine({
        ledger,
        executionEngine: makeMockExec().engine,
        equityExecutionEngine: { submitEquityOrder, flattenEquityPosition: vi.fn() } as never,
        clock,
        ignoreMarketClosed: true,
        getEquityPositions: () => [eqPos],
      });

      const [tp1, sl1] = te.createTriggers(
        {
          accountNumber: eqPos.accountNumber,
          assetClass: 'equity',
          symbol: 'NVDA',
          exitStyle: 'SMART',
          quantity: 20,
          exitPercent: 40,
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 1_400_000,
          stopLossUnderlyingSubCents: 1_200_000,
        },
        [],
        1_250_000,
      );
      const [tp2, sl2] = te.createTriggers(
        {
          accountNumber: eqPos.accountNumber,
          assetClass: 'equity',
          symbol: 'NVDA',
          exitStyle: 'SMART',
          quantity: 30,
          exitPercent: 60,
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 1_450_000,
          stopLossUnderlyingSubCents: 1_180_000,
        },
        [],
        1_250_000,
      );

      await te.evaluateTick(new Map([['NVDA', 1_100_000]]), [], livePolicy, eqPos.accountNumber, 'tick-gap-2');

      expect(submitEquityOrder).toHaveBeenCalledTimes(1);
      expect(ledger.findPriceTriggerById(sl1!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(sl2!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(sl1!.id)?.firedRefId ?? null).toBeNull();
      expect(ledger.findPriceTriggerById(sl2!.id)?.firedRefId ?? null).toBeNull();
      expect(ledger.findPriceTriggerById(tp1!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(tp2!.id)?.status).toBe('ARMED');

      ledger.close();
    });

    it('Round-3 P1 #1: re-arms equity EXIT trigger and restores OCO sibling on 503 STARTUP_RECONCILING', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0));
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const eqPos = {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        quantity: 30,
        availableQty: 30,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingOptionsEventsQty: 0,
        averageCostSubCents: 2_000_000,
        lastPriceSubCents: 2_050_000,
        bidSubCents: 2_049_500,
        askSubCents: 2_050_500,
        dayPnlCents: 0,
        totalPnlCents: 150_000,
        totalPnlPct: 2.5,
        marketValueCents: 615_000,
        tradable: true,
      };

      const submitEquityOrder = vi.fn(async () => {
        throw new ExecutionError(
          'Startup reconciliation in progress; trading temporarily locked until complete',
          'STARTUP_RECONCILING',
          503,
        );
      });

      const te = new TriggerEngine({
        ledger,
        executionEngine: makeMockExec().engine,
        equityExecutionEngine: { submitEquityOrder, flattenEquityPosition: vi.fn() } as never,
        clock,
        ignoreMarketClosed: true,
        getEquityPositions: () => [eqPos],
      });

      const [tp, sl] = te.createTriggers(
        {
          accountNumber: eqPos.accountNumber,
          assetClass: 'equity',
          symbol: 'AAPL',
          exitStyle: 'SMART',
          quantity: 30,
          exitPercent: 100,
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 2_200_000,
          stopLossUnderlyingSubCents: 1_950_000,
        },
        [],
        2_050_000,
      );

      await te.evaluateTick(new Map([['AAPL', 1_900_000]]), [], livePolicy, eqPos.accountNumber, 'tick-r3-reconcile');

      expect(submitEquityOrder).toHaveBeenCalledTimes(1);
      expect(ledger.findPriceTriggerById(sl!.id)?.status).toBe('ARMED');
      expect(ledger.findPriceTriggerById(sl!.id)?.firedRefId ?? null).toBeNull();
      expect(ledger.findPriceTriggerById(tp!.id)?.status).toBe('ARMED');

      ledger.close();
    });

    it('Round-3 P1 #3: routes stale polled availableQty with open working sell/close orders directly to flatten for both equity and option EXIT triggers', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0));
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      // Stale polled equity position reports availableQty=50, workingCloseQty=0 despite an open working sell of 50sh!
      const staleEqPos = {
        accountNumber: 'RH-AG-4821',
        symbol: 'NVDA',
        quantity: 50,
        availableQty: 50,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingOptionsEventsQty: 0,
        averageCostSubCents: 1_200_000,
        lastPriceSubCents: 1_250_000,
        bidSubCents: 1_249_500,
        askSubCents: 1_250_500,
        dayPnlCents: 0,
        totalPnlCents: 250_000,
        totalPnlPct: 4.17,
        marketValueCents: 625_000,
        tradable: true,
      };
      const openEqSell: EquityBrokerOrder = {
        brokerOrderId: 'eq-working-sell-50',
        refId: '44444444-4444-4444-8444-444444444441',
        accountNumber: staleEqPos.accountNumber,
        symbol: 'NVDA',
        side: 'sell',
        orderType: 'limit',
        quantity: 50,
        processedQuantity: 0,
        remainingQuantity: 50,
        limitPriceSubCents: 1_400_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        state: 'confirmed',
        isReplaceable: true,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      };

      // Stale polled option position reports availableQty=3, workingCloseQty=0 despite an open working STC of 3x!
      const staleOptPos = makePosition({
        optionId: 'opt-r3-stale-avail',
        symbol: 'SPY',
        quantity: 3,
        availableQty: 3,
        workingCloseQty: 0,
      });
      const openOptClose: BrokerOrder = {
        brokerOrderId: 'opt-working-stc-3',
        refId: '44444444-4444-4444-8444-444444444442',
        accountNumber: staleOptPos.accountNumber,
        chainSymbol: 'SPY',
        legs: [{ optionId: staleOptPos.optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 3,
        processedQuantity: 0,
        remainingQuantity: 3,
        limitPriceSubCents: 30_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'confirmed',
        isReplaceable: true,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      };

      const submitEquityOrder = vi.fn();
      const flattenEquityPosition = vi.fn(async () => ({
        order: { id: 'eq-flat-ord-1', state: 'FILLED', filledQuantity: 50 },
        brokerOrder: null,
        cancelledWorkingCount: 1,
      }));
      const mockExec = makeMockExec();

      const te = new TriggerEngine({
        ledger,
        executionEngine: mockExec.engine,
        equityExecutionEngine: { submitEquityOrder, flattenEquityPosition } as never,
        clock,
        ignoreMarketClosed: true,
        getPositions: () => [staleOptPos],
        getEquityPositions: () => [staleEqPos],
        getEquityOrders: () => [openEqSell],
        getBrokerOrders: () => [openOptClose],
      });

      const [eqSl] = te.createTriggers(
        {
          accountNumber: staleEqPos.accountNumber,
          assetClass: 'equity',
          symbol: 'NVDA',
          exitStyle: 'SMART',
          quantity: 50,
          exitPercent: 100,
          confirmTicks: 1,
          stopLossUnderlyingSubCents: 1_200_000,
        },
        [],
        1_250_000,
      );
      const [optSl] = te.createTriggers(
        {
          accountNumber: staleOptPos.accountNumber,
          optionId: staleOptPos.optionId,
          exitStyle: 'SMART',
          quantity: 3,
          exitPercent: 100,
          confirmTicks: 1,
          stopLossUnderlyingSubCents: 5_900_000,
        },
        [staleOptPos],
        6_000_000,
      );

      await te.evaluateTick(
        new Map([
          ['NVDA', 1_150_000],
          ['SPY', 5_850_000],
        ]),
        [staleOptPos],
        livePolicy,
        staleEqPos.accountNumber,
        'tick-r3-stale-avail',
      );

      // Both routed directly to flatten (never submitOrder/submitEquityOrder) and succeeded!
      expect(submitEquityOrder).not.toHaveBeenCalled();
      expect(flattenEquityPosition).toHaveBeenCalledTimes(1);
      expect(ledger.findPriceTriggerById(eqSl!.id)?.status).toBe('EXECUTED');

      expect(mockExec.submitOrder).not.toHaveBeenCalled();
      expect(mockExec.flattenPosition).toHaveBeenCalledTimes(1);
      expect(ledger.findPriceTriggerById(optSl!.id)?.status).toBe('EXECUTED');

      ledger.close();
    });

    it('Round-3 P1 #3 defense-in-depth: falls back ONCE to flatten on sole EXCEEDS_AVAILABLE_* GuardRejectedError for EXIT triggers only', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0));
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const eqPos = {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        quantity: 20,
        availableQty: 20,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingOptionsEventsQty: 0,
        averageCostSubCents: 2_000_000,
        lastPriceSubCents: 2_050_000,
        bidSubCents: 2_049_500,
        askSubCents: 2_050_500,
        dayPnlCents: 0,
        totalPnlCents: 100_000,
        totalPnlPct: 2.5,
        marketValueCents: 410_000,
        tradable: true,
      };
      const optPos = makePosition({
        optionId: 'opt-r3-fallback',
        symbol: 'SPY',
        quantity: 2,
        availableQty: 2,
        workingCloseQty: 0,
      });

      const makeGuardErr = (codes: string[]) =>
        new GuardRejectedError({
          allowed: false,
          checks: codes.map((code) => ({
            allowed: false,
            code,
            severity: 'BLOCK' as const,
            message: `Blocked by ${code}`,
          })),
          estimatedNotionalCents: 0,
          estimatedCollateralCents: 0,
          spreadBps: 0,
          quoteAgeMs: 0,
          effectiveMaxOrderNotionalCents: 1_000_000,
        });

      const submitEquityOrder = vi
        .fn()
        // 1st call (EXIT trigger): mid-flight working sell appeared -> EXCEEDS_AVAILABLE_SHARES -> falls back to flatten!
        .mockRejectedValueOnce(makeGuardErr([GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHARES]))
        // 2nd call (ENTRY_SELL trigger): must NEVER fall back to flatten!
        .mockRejectedValueOnce(makeGuardErr([GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHARES]))
        // 3rd call (EXIT trigger with collateral block): must NEVER fall back to flatten!
        .mockRejectedValueOnce(makeGuardErr([GUARD_CHECK_CODES.SHARES_LOCKED_FOR_COLLATERAL]));

      const flattenEquityPosition = vi.fn(async () => ({
        order: { id: 'eq-fallback-flat-1', state: 'FILLED', filledQuantity: 20 },
        brokerOrder: null,
        cancelledWorkingCount: 1,
      }));

      const mockExec = makeMockExec();
      mockExec.submitOrder.mockRejectedValueOnce(
        makeGuardErr([GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_LONG_QTY]),
      );

      const te = new TriggerEngine({
        ledger,
        executionEngine: mockExec.engine,
        equityExecutionEngine: { submitEquityOrder, flattenEquityPosition } as never,
        clock,
        ignoreMarketClosed: true,
        getPositions: () => [optPos],
        getEquityPositions: () => [eqPos],
      });

      // 1. Equity EXIT + Option EXIT: both reject with EXCEEDS_AVAILABLE_* -> fall back ONCE to flatten -> EXECUTED!
      const [eqExit] = te.createTriggers(
        {
          accountNumber: eqPos.accountNumber,
          assetClass: 'equity',
          symbol: 'AAPL',
          exitStyle: 'SMART',
          quantity: 20,
          exitPercent: 100,
          confirmTicks: 1,
          stopLossUnderlyingSubCents: 2_000_000,
        },
        [],
        2_050_000,
      );
      const [optExit] = te.createTriggers(
        {
          accountNumber: optPos.accountNumber,
          optionId: optPos.optionId,
          exitStyle: 'SMART',
          quantity: 2,
          exitPercent: 100,
          confirmTicks: 1,
          stopLossUnderlyingSubCents: 5_900_000,
        },
        [optPos],
        6_000_000,
      );

      await te.evaluateTick(
        new Map([
          ['AAPL', 1_950_000],
          ['SPY', 5_850_000],
        ]),
        [optPos],
        livePolicy,
        eqPos.accountNumber,
        'tick-r3-fallback-1',
      );

      expect(submitEquityOrder).toHaveBeenCalledTimes(1);
      expect(flattenEquityPosition).toHaveBeenCalledTimes(1);
      expect(ledger.findPriceTriggerById(eqExit!.id)?.status).toBe('EXECUTED');

      expect(mockExec.submitOrder).toHaveBeenCalledTimes(1);
      expect(mockExec.flattenPosition).toHaveBeenCalledTimes(1);
      expect(ledger.findPriceTriggerById(optExit!.id)?.status).toBe('EXECUTED');

      // 2. Non-EXIT equity trigger (ENTRY_SELL) must NEVER fall back to flattenEquityPosition!
      const [eqEntrySell] = te.createTriggers(
        {
          accountNumber: eqPos.accountNumber,
          assetClass: 'equity',
          symbol: 'AAPL',
          triggerRole: 'ENTRY_SELL',
          condition: 'LTE',
          targetUnderlyingSubCents: 1_950_000,
          exitStyle: 'SMART',
          quantity: 5,
          exitPercent: 100,
          confirmTicks: 1,
        },
        [],
        2_050_000,
      );
      await te.evaluateTick(new Map([['AAPL', 1_900_000]]), [], livePolicy, eqPos.accountNumber, 'tick-r3-fallback-2');
      expect(submitEquityOrder).toHaveBeenCalledTimes(2);
      expect(flattenEquityPosition).toHaveBeenCalledTimes(1); // unchanged!
      expect(ledger.findPriceTriggerById(eqEntrySell!.id)?.status).toBe('FAILED');

      // 3. Collateral-locked EXIT trigger must NOT fall back to flattenEquityPosition!
      const [eqCollateralExit] = te.createTriggers(
        {
          accountNumber: eqPos.accountNumber,
          assetClass: 'equity',
          symbol: 'AAPL',
          exitStyle: 'SMART',
          quantity: 20,
          exitPercent: 100,
          confirmTicks: 1,
          stopLossUnderlyingSubCents: 1_900_000,
        },
        [],
        1_950_000,
      );
      await te.evaluateTick(new Map([['AAPL', 1_850_000]]), [], livePolicy, eqPos.accountNumber, 'tick-r3-fallback-3');
      expect(submitEquityOrder).toHaveBeenCalledTimes(3);
      expect(flattenEquityPosition).toHaveBeenCalledTimes(1); // unchanged!
      expect(ledger.findPriceTriggerById(eqCollateralExit!.id)?.status).toBe('FAILED');

      ledger.close();
    });

    it('ignores crossed option quotes (bid > ask) so OPTION_MARK triggers and trailing stops never fire or ratchet', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 10, 15, 0, 0));
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mockExec = makeMockExec();

      const pos = makePosition({
        optionId: 'opt-crossed-1',
        symbol: 'SPY',
        optionType: 'call',
        strikeSubCents: 5_000_000,
        quantity: 2,
        availableQty: 2,
        bidSubCents: 20_000,
        askSubCents: 20_500,
        markSubCents: 20_250,
        quoteAsOfMs: clock.now(),
      });

      let currentQuote: OptionContractQuote = {
        optionId: 'opt-crossed-1',
        chainId: 'chain-spy',
        symbol: 'SPY',
        expirationDate: '2026-12-18',
        strikeSubCents: 5_000_000,
        optionType: 'call',
        multiplier: 100,
        minTicks: PENNY_MIN_TICKS,
        bidSubCents: 20_000,
        askSubCents: 20_500,
        markSubCents: 20_250,
        lastTradeSubCents: 20_250,
        priorCloseSubCents: 19_000,
        bidSize: 10,
        askSize: 10,
        volume: 100,
        openInterest: 500,
        quoteAsOfMs: clock.now(),
      };

      const te = new TriggerEngine({
        ledger,
        executionEngine: mockExec.engine,
        clock,
        ignoreMarketClosed: true,
        getOptionQuote: () => currentQuote,
      });

      const [trailTrigger] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          priceBasis: 'OPTION_MARK',
          exitStyle: 'SMART',
          quantity: 2,
          exitPercent: 100,
          confirmTicks: 1,
          trailPercentBps: 1_000,
        },
        [pos],
        5_000_000,
      );
      const initialHwm = ledger.findPriceTriggerById(trailTrigger!.id)!.highWaterMarkSubCents;
      const initialStop = ledger.findPriceTriggerById(trailTrigger!.id)!.targetUnderlyingSubCents;

      // Crossed quote with inflated mark (bid 35_000 > ask 10_000) must be ignored completely
      clock.setNow(clock.now() + 1_000);
      currentQuote = {
        ...currentQuote,
        bidSubCents: 35_000,
        askSubCents: 10_000,
        markSubCents: 30_000,
        quoteAsOfMs: clock.now(),
      };
      await te.evaluateTick(new Map([['SPY', 5_000_000]]), [pos], livePolicy, pos.accountNumber, 'tick-crossed-1');

      const afterCrossedHigh = ledger.findPriceTriggerById(trailTrigger!.id)!;
      expect(afterCrossedHigh.status).toBe('ARMED');
      expect(afterCrossedHigh.highWaterMarkSubCents).toBe(initialHwm);
      expect(afterCrossedHigh.targetUnderlyingSubCents).toBe(initialStop);
      expect(mockExec.submitOrder).not.toHaveBeenCalled();

      // Crossed quote with crashed mark (bid 15_000 > ask 5_000, mark 10_000 < stop) must NOT fire!
      clock.setNow(clock.now() + 1_000);
      currentQuote = {
        ...currentQuote,
        bidSubCents: 15_000,
        askSubCents: 5_000,
        markSubCents: 10_000,
        quoteAsOfMs: clock.now(),
      };
      await te.evaluateTick(new Map([['SPY', 5_000_000]]), [pos], livePolicy, pos.accountNumber, 'tick-crossed-2');

      expect(ledger.findPriceTriggerById(trailTrigger!.id)?.status).toBe('ARMED');
      expect(mockExec.submitOrder).not.toHaveBeenCalled();

      ledger.close();
    });

    it('sets ackWideSpread: false and ackCollarOverride: false on equity ENTRY triggers', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 10, 15, 0, 0));
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mockExec = makeMockExec();

      const submitEquityOrder = vi.fn(async (req: { refId: string; intent: Record<string, unknown> }) => ({
        order: {
          id: `eq-ord-${req.refId}`,
          refId: req.refId,
          payloadHash: 'h',
          brokerOrderId: `brk-${req.refId}`,
          parentOrderId: null,
          sagaId: null,
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity' as const,
          symbol: 'AAPL',
          optionId: 'eq:AAPL',
          contractLabel: 'AAPL 5sh',
          action: 'BTO' as const,
          orderType: 'smart_chase' as const,
          side: 'buy' as const,
          positionEffect: 'open' as const,
          quantity: 5,
          filledQuantity: 5,
          limitPriceSubCents: 2_000_000,
          multiplier: 1,
          state: 'FILLED' as const,
          rejectReason: null,
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        },
        evaluation: { allowed: true, checks: [] },
        idempotentReplay: false,
      }));

      const te = new TriggerEngine({
        ledger,
        executionEngine: mockExec.engine,
        equityExecutionEngine: {
          submitEquityOrder,
          flattenEquityPosition: vi.fn(),
        } as unknown as EquityExecutionEngine,
        clock,
        ignoreMarketClosed: true,
        getEquityPositions: () => [],
      });

      const [entryBuy] = te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          assetClass: 'equity',
          symbol: 'AAPL',
          triggerRole: 'ENTRY_BUY',
          condition: 'LTE',
          targetUnderlyingSubCents: 1_950_000,
          exitStyle: 'SMART',
          quantity: 5,
          exitPercent: 100,
          confirmTicks: 1,
        },
        [],
        2_000_000,
      );

      await te.evaluateTick(new Map([['AAPL', 1_940_000]]), [], livePolicy, 'RH-AG-4821', 'tick-eq-entry-guard');

      expect(submitEquityOrder).toHaveBeenCalledTimes(1);
      const calledIntent = submitEquityOrder.mock.calls[0]![0].intent;
      expect(calledIntent.ackWideSpread).toBe(false);
      expect(calledIntent.ackCollarOverride).toBe(false);
      expect(ledger.findPriceTriggerById(entryBuy!.id)?.status).toBe('EXECUTED');

      ledger.close();
    });

    it('P1-S6: re-arms equity EXIT and option ENTRY triggers on transient CROSSED_QUOTE / session-boundary rejections with deduplicated warning toasts', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0));
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const eqPos = {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        quantity: 20,
        availableQty: 20,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingOptionsEventsQty: 0,
        averageCostSubCents: 2_000_000,
        lastPriceSubCents: 2_050_000,
        bidSubCents: 2_049_500,
        askSubCents: 2_050_500,
        dayPnlCents: 0,
        totalPnlCents: 100_000,
        totalPnlPct: 2.5,
        marketValueCents: 410_000,
        tradable: true,
      };

      const makeGuardErr = (code: string) =>
        new GuardRejectedError({
          allowed: false,
          checks: [
            {
              allowed: false,
              code,
              severity: 'BLOCK',
              message: `Transient reject: ${code}`,
            },
          ],
          estimatedNotionalCents: 0,
          estimatedCollateralCents: 0,
          spreadBps: 0,
          quoteAgeMs: 0,
          effectiveMaxOrderNotionalCents: 1_000_000,
        });

      const toasts: Array<{ level: string; title: string; detail?: string }> = [];
      const submitEquityOrder = vi.fn();
      const mockExec = makeMockExec();

      const te = new TriggerEngine({
        ledger,
        executionEngine: mockExec.engine,
        equityExecutionEngine: {
          submitEquityOrder,
          flattenEquityPosition: vi.fn(),
        } as unknown as EquityExecutionEngine,
        clock,
        ignoreMarketClosed: true,
        getEquityPositions: () => [eqPos],
        getQuote: () => ({
          optionId: 'opt-entry-crossed',
          chainId: 'chain-spy',
          symbol: 'SPY',
          expirationDate: '2026-12-18',
          strikeSubCents: 6_000_000,
          optionType: 'call',
          multiplier: 100,
          minTicks: PENNY_MIN_TICKS,
          bidSubCents: 20_000,
          askSubCents: 20_500,
          markSubCents: 20_250,
          lastTradeSubCents: 20_250,
          priorCloseSubCents: 20_000,
          quoteAsOfMs: clock.now(),
        }),
        onToast: (t) => toasts.push({ level: t.level, title: t.title, detail: t.detail }),
      });

      const [eqTp, eqSl] = te.createTriggers(
        {
          accountNumber: eqPos.accountNumber,
          assetClass: 'equity',
          symbol: 'AAPL',
          exitStyle: 'SMART',
          quantity: 20,
          exitPercent: 100,
          confirmTicks: 1,
          takeProfitUnderlyingSubCents: 2_200_000,
          stopLossUnderlyingSubCents: 1_950_000,
        },
        [],
        2_050_000,
      );

      // 1. Equity EXIT: CROSSED_QUOTE twice in a row -> re-arms + restores OCO sibling BOTH times,
      //    but emits only ONE deduplicated warning toast!
      submitEquityOrder
        .mockRejectedValueOnce(makeGuardErr('CROSSED_QUOTE'))
        .mockRejectedValueOnce(makeGuardErr('CROSSED_QUOTE'))
        .mockRejectedValueOnce(new ExecutionError('Crossed quote', 'CROSSED_QUOTE', 422))
        .mockRejectedValueOnce(makeGuardErr('EQUITY_MARKET_CLOSED'))
        .mockRejectedValueOnce(makeGuardErr('EXTENDED_HOURS_LIMIT_ONLY'))
        .mockRejectedValueOnce(makeGuardErr('FRACTIONAL_EXTENDED_HOURS_BLOCKED'));

      for (let i = 0; i < 6; i++) {
        await te.evaluateTick(
          new Map([['AAPL', 1_900_000]]),
          [],
          livePolicy,
          eqPos.accountNumber,
          `tick-eq-transient-${i}`,
        );
        expect(ledger.findPriceTriggerById(eqSl!.id)?.status).toBe('ARMED');
        expect(ledger.findPriceTriggerById(eqSl!.id)?.firedRefId ?? null).toBeNull();
        expect(ledger.findPriceTriggerById(eqTp!.id)?.status).toBe('ARMED');
      }

      const eqRearmToasts = toasts.filter((t) => t.title.includes('Equity Trigger Re-Armed'));
      // 3 consecutive CROSSED_QUOTE hits deduplicated to 1 toast + 3 distinct session codes = 4 total toasts (not 6!)
      expect(eqRearmToasts).toHaveLength(4);

      // 2. Option ENTRY_BUY: re-arms on option transient codes with deduplicated warning toasts
      const [optEntry] = te.createTriggers(
        {
          accountNumber: eqPos.accountNumber,
          optionId: 'opt-entry-crossed',
          triggerRole: 'ENTRY_BUY',
          condition: 'LTE',
          targetUnderlyingSubCents: 5_900_000,
          exitStyle: 'SMART',
          quantity: 1,
          exitPercent: 100,
          confirmTicks: 1,
          contract: {
            symbol: 'SPY',
            expirationDate: '2026-12-18',
            strikeSubCents: 6_000_000,
            optionType: 'call',
          },
        },
        [],
        6_000_000,
      );

      mockExec.submitOrder
        .mockRejectedValueOnce(makeGuardErr('CROSSED_QUOTE'))
        .mockRejectedValueOnce(makeGuardErr('CROSSED_QUOTE'))
        .mockRejectedValueOnce(makeGuardErr('MARKET_CLOSED'))
        .mockRejectedValueOnce(makeGuardErr('EXTENDED_HOURS_MARKET_ORDER_BLOCKED'));

      for (let i = 0; i < 4; i++) {
        await te.evaluateTick(
          new Map([['SPY', 5_850_000]]),
          [],
          livePolicy,
          eqPos.accountNumber,
          `tick-opt-entry-transient-${i}`,
        );
        expect(ledger.findPriceTriggerById(optEntry!.id)?.status).toBe('ARMED');
        expect(ledger.findPriceTriggerById(optEntry!.id)?.firedRefId ?? null).toBeNull();
      }

      const optRearmToasts = toasts.filter((t) => t.title.startsWith('Trigger Re-Armed'));
      // 2 consecutive CROSSED_QUOTE hits deduplicated to 1 + 2 distinct option session codes = 3 total toasts (not 4!)
      expect(optRearmToasts).toHaveLength(3);

      ledger.close();
    });

    it('S4: re-arms option ENTRY trigger on MARKET_CLOSED and EXTENDED_HOURS_MARKET_ORDER_BLOCKED (guard and execution errors)', async () => {
      const clock = new FakeClock(Date.UTC(2026, 5, 16, 15, 0, 0));
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const makeGuardErr = (code: string) =>
        new GuardRejectedError({
          allowed: false,
          checks: [{ allowed: false, code, severity: 'BLOCK', message: `Transient: ${code}` }],
          estimatedNotionalCents: 0,
          estimatedCollateralCents: 0,
          spreadBps: 0,
          quoteAgeMs: 0,
          effectiveMaxOrderNotionalCents: 1_000_000,
        });

      const mockExec = makeMockExec();
      const te = new TriggerEngine({
        ledger,
        executionEngine: mockExec.engine,
        clock,
        ignoreMarketClosed: true,
        getQuote: () => ({
          optionId: 'opt-s4-entry',
          chainId: 'chain-spy',
          symbol: 'SPY',
          expirationDate: '2026-12-18',
          strikeSubCents: 6_000_000,
          optionType: 'call',
          multiplier: 100,
          minTicks: PENNY_MIN_TICKS,
          bidSubCents: 20_000,
          askSubCents: 20_500,
          markSubCents: 20_250,
          lastTradeSubCents: 20_250,
          priorCloseSubCents: 20_000,
          quoteAsOfMs: clock.now(),
        }),
      });

      const [entryTrigger] = te.createTriggers(
        {
          accountNumber: 'RH-AG-4821',
          optionId: 'opt-s4-entry',
          triggerRole: 'ENTRY_BUY',
          condition: 'LTE',
          targetUnderlyingSubCents: 5_900_000,
          exitStyle: 'SMART',
          quantity: 1,
          exitPercent: 100,
          confirmTicks: 1,
          contract: {
            symbol: 'SPY',
            expirationDate: '2026-12-18',
            strikeSubCents: 6_000_000,
            optionType: 'call',
          },
        },
        [],
        6_000_000,
      );

      mockExec.submitOrder
        .mockRejectedValueOnce(makeGuardErr('MARKET_CLOSED'))
        .mockRejectedValueOnce(makeGuardErr('EXTENDED_HOURS_MARKET_ORDER_BLOCKED'))
        .mockRejectedValueOnce(new ExecutionError('Market closed', 'MARKET_CLOSED', 422))
        .mockRejectedValueOnce(
          new ExecutionError('Extended hours market order blocked', 'EXTENDED_HOURS_MARKET_ORDER_BLOCKED', 422),
        );

      for (let i = 0; i < 4; i++) {
        await te.evaluateTick(
          new Map([['SPY', 5_850_000]]),
          [],
          livePolicy,
          'RH-AG-4821',
          `tick-s4-opt-entry-${i}`,
        );
        const persisted = ledger.findPriceTriggerById(entryTrigger!.id);
        expect(persisted?.status).toBe('ARMED');
        expect(persisted?.firedRefId ?? null).toBeNull();
      }

      ledger.close();
    });

    it('cancelTrigger cancels TRIGGERED rows without firedOrderId and throws 409 TRIGGER_ALREADY_FIRED when firedOrderId is set', () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());

      const pos = makePosition({
        optionId: 'opt-cancel-trig-1',
        symbol: 'SPY',
        quantity: 2,
        availableQty: 2,
      });
      const te = new TriggerEngine({
        ledger,
        clock,
        executionEngine: {
          submitOrder: vi.fn(),
        } as unknown as ExecutionEngine,
      });

      // 1. TRIGGERED with firedOrderId === null -> cancellable via cancelTrigger()
      const [preOrderTrig] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          condition: 'LTE',
          targetUnderlyingSubCents: 5_800_000,
          exitStyle: 'SMART',
          exitPercent: 100,
          confirmTicks: 1,
        },
        [pos],
        5_900_000,
      );
      ledger.updatePriceTrigger(preOrderTrig!.id, {
        status: 'TRIGGERED',
        firedOrderId: null,
        updatedAtMs: clock.now(),
      });

      const cancelled = te.cancelTrigger(preOrderTrig!.id, false);
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]!.id).toBe(preOrderTrig!.id);
      expect(cancelled[0]!.status).toBe('CANCELLED');
      expect(ledger.findPriceTriggerById(preOrderTrig!.id)?.status).toBe('CANCELLED');

      // 2. OCO group: TRIGGERED with firedOrderId === null -> cancellable via cancelTrigger(id, true)
      const [ocoTp, ocoSl] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          takeProfitUnderlyingSubCents: 6_200_000,
          stopLossUnderlyingSubCents: 5_700_000,
          exitStyle: 'SMART',
          exitPercent: 100,
          confirmTicks: 1,
        },
        [pos],
        5_900_000,
      );
      ledger.updatePriceTrigger(ocoSl!.id, {
        status: 'TRIGGERED',
        firedOrderId: null,
        updatedAtMs: clock.now(),
      });
      ledger.updatePriceTrigger(ocoTp!.id, {
        status: 'CANCELLED_OCO',
        updatedAtMs: clock.now(),
      });
      const cancelledGroup = te.cancelTrigger(ocoSl!.id, true);
      expect(cancelledGroup.map((t) => t.id)).toEqual([ocoSl!.id]);
      expect(ledger.findPriceTriggerById(ocoSl!.id)?.status).toBe('CANCELLED');
      // Sibling in CANCELLED_OCO must also be sealed to CANCELLED so in-flight recovery cannot resurrect it
      expect(ledger.findPriceTriggerById(ocoTp!.id)?.status).toBe('CANCELLED');

      // 3. TRIGGERED with firedOrderId set -> throws 409 TRIGGER_ALREADY_FIRED (single and group)
      const [firedTrig] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          condition: 'LTE',
          targetUnderlyingSubCents: 5_750_000,
          exitStyle: 'SMART',
          exitPercent: 100,
          confirmTicks: 1,
        },
        [pos],
        5_900_000,
      );
      ledger.updatePriceTrigger(firedTrig!.id, {
        status: 'TRIGGERED',
        firedOrderId: 'ord-in-flight-999',
        updatedAtMs: clock.now(),
      });

      let caughtErr: unknown;
      try {
        te.cancelTrigger(firedTrig!.id, false);
      } catch (err) {
        caughtErr = err;
      }
      expect(caughtErr).toBeInstanceOf(ExecutionError);
      expect((caughtErr as ExecutionError).code).toBe('TRIGGER_ALREADY_FIRED');
      expect((caughtErr as ExecutionError).statusCode).toBe(409);
      expect(ledger.findPriceTriggerById(firedTrig!.id)?.status).toBe('TRIGGERED');

      let caughtGroupErr: unknown;
      try {
        te.cancelTrigger(firedTrig!.id, true);
      } catch (err) {
        caughtGroupErr = err;
      }
      expect(caughtGroupErr).toBeInstanceOf(ExecutionError);
      expect((caughtGroupErr as ExecutionError).code).toBe('TRIGGER_ALREADY_FIRED');
      expect((caughtGroupErr as ExecutionError).statusCode).toBe(409);

      ledger.close();
    });

    it('P0: transient RateLimitError, OAuthFlowError, and non-deterministic McpToolError re-arm triggers & restore OCO siblings across option exit, equity exit, and option entry', async () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mock = makeMockExec();
      const equitySubmit = vi.fn(async () => ({
        order: { id: 'eq-ord-1', state: 'ACCEPTED_WORKING' },
        evaluation: { allowed: true },
        idempotentReplay: false,
        latencyMs: 10,
      }));
      const mockEqExec = {
        submitEquityOrder: equitySubmit,
        flattenEquityPosition: vi.fn(),
      } as unknown as import('./equityExecutionEngine.js').EquityExecutionEngine;

      const pos = makePosition();
      const eqPos = {
        accountNumber: pos.accountNumber,
        symbol: 'AAPL',
        quantity: 10,
        availableQty: 10,
        workingCloseQty: 0,
        averageCostSubCents: 2_000_000,
        lastPriceSubCents: 2_050_000,
        bidSubCents: 2_049_000,
        askSubCents: 2_051_000,
        priorCloseSubCents: 2_000_000,
        marketValueCents: 205_000,
        unrealizedPnlCents: 5_000,
        unrealizedPnlPct: 2.5,
        quoteAsOfMs: clock.now(),
        tradable: true,
      };
      const quote: OptionContractQuote = {
        optionId: pos.optionId,
        symbol: pos.symbol,
        strikeSubCents: pos.strikeSubCents,
        expirationDate: pos.expirationDate,
        optionType: pos.optionType,
        bidSubCents: 26_000,
        askSubCents: 26_400,
        markSubCents: 26_200,
        lastTradeSubCents: 26_200,
        priorCloseSubCents: 22_000,
        impliedVolatility: 0.25,
        delta: 0.5,
        gamma: 0.02,
        theta: -0.05,
        vega: 0.1,
        openInterest: 1000,
        volume: 500,
        minTicks: PENNY_MIN_TICKS,
        asOfMs: clock.now(),
      };
      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        equityExecutionEngine: mockEqExec,
        clock,
        ignoreMarketClosed: true,
        getPositions: () => [pos],
        getEquityPositions: () => [eqPos],
        getQuote: () => quote,
      });

      // 1. Option exit OCO bracket: RateLimitError, OAuthFlowError, non-deterministic McpToolError re-arm + restore OCO
      const [optTp, optSl] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          takeProfitUnderlyingSubCents: 6_050_000,
          stopLossUnderlyingSubCents: 5_950_000,
          exitStyle: 'SMART',
          exitPercent: 100,
          confirmTicks: 1,
        },
        [pos],
        6_000_000,
      );

      const transientErrors: Error[] = [
        new RateLimitError('429 rate limited', 2_000),
        new OAuthFlowError('token refresh transiently unavailable'),
        new McpToolError('place_option_order', 'upstream 503 timeout', {
          isDeterministicReject: false,
          statusCode: 503,
        }),
      ];

      for (let i = 0; i < transientErrors.length; i++) {
        mock.submitOrder.mockRejectedValueOnce(transientErrors[i]);
        await clock.advance(1_000);
        await te.evaluateTick(new Map([['SPY', 5_940_000]]), [pos], livePolicy, pos.accountNumber, `opt-transient-${i}`);
        expect(ledger.findPriceTriggerById(optSl!.id)?.status).toBe('ARMED');
        expect(ledger.findPriceTriggerById(optSl!.id)?.firedRefId).toBeFalsy();
        expect(ledger.findPriceTriggerById(optTp!.id)?.status).toBe('ARMED');
      }

      // Deterministic McpToolError still fails permanently and restores OCO sibling
      mock.submitOrder.mockRejectedValueOnce(
        new McpToolError('place_option_order', 'Invalid contract', {
          isDeterministicReject: true,
          statusCode: 400,
        }),
      );
      await clock.advance(1_000);
      await te.evaluateTick(new Map([['SPY', 5_940_000]]), [pos], livePolicy, pos.accountNumber, 'opt-det-reject');
      expect(ledger.findPriceTriggerById(optSl!.id)?.status).toBe('FAILED');
      expect(ledger.findPriceTriggerById(optTp!.id)?.status).toBe('ARMED');
      te.cancelTrigger(optTp!.id, false);

      // 2. Equity exit OCO bracket: transient errors re-arm + restore OCO
      const [eqTp, eqSl] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          assetClass: 'equity',
          symbol: 'AAPL',
          takeProfitUnderlyingSubCents: 2_200_000,
          stopLossUnderlyingSubCents: 1_980_000,
          exitStyle: 'SMART',
          exitPercent: 100,
          confirmTicks: 1,
        },
        [],
        2_050_000,
      );

      for (let i = 0; i < transientErrors.length; i++) {
        equitySubmit.mockRejectedValueOnce(transientErrors[i]);
        await clock.advance(1_000);
        await te.evaluateTick(new Map([['AAPL', 1_970_000]]), [pos], livePolicy, pos.accountNumber, `eq-transient-${i}`);
        expect(ledger.findPriceTriggerById(eqSl!.id)?.status).toBe('ARMED');
        expect(ledger.findPriceTriggerById(eqSl!.id)?.firedRefId).toBeFalsy();
        expect(ledger.findPriceTriggerById(eqTp!.id)?.status).toBe('ARMED');
      }

      equitySubmit.mockRejectedValueOnce(
        new McpToolError('place_stock_order', 'Account restricted', {
          isDeterministicReject: true,
          statusCode: 400,
        }),
      );
      await clock.advance(1_000);
      await te.evaluateTick(new Map([['AAPL', 1_970_000]]), [pos], livePolicy, pos.accountNumber, 'eq-det-reject');
      expect(ledger.findPriceTriggerById(eqSl!.id)?.status).toBe('FAILED');
      expect(ledger.findPriceTriggerById(eqTp!.id)?.status).toBe('ARMED');
      te.cancelTrigger(eqTp!.id, false);

      // 3. Option entry trigger: transient errors re-arm; deterministic McpToolError fails
      const [entryTrig] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          triggerRole: 'ENTRY_BUY',
          quantity: 1,
          exitStyle: 'SMART',
          confirmTicks: 1,
          condition: 'LTE',
          targetUnderlyingSubCents: 5_950_000,
        },
        [pos],
        6_000_000,
      );

      for (let i = 0; i < transientErrors.length; i++) {
        mock.submitOrder.mockRejectedValueOnce(transientErrors[i]);
        await clock.advance(1_000);
        await te.evaluateTick(new Map([['SPY', 5_940_000]]), [pos], livePolicy, pos.accountNumber, `entry-transient-${i}`);
        expect(ledger.findPriceTriggerById(entryTrig!.id)?.status).toBe('ARMED');
        expect(ledger.findPriceTriggerById(entryTrig!.id)?.firedRefId).toBeFalsy();
      }

      mock.submitOrder.mockRejectedValueOnce(
        new McpToolError('place_option_order', 'Insufficient buying power', {
          isDeterministicReject: true,
          statusCode: 400,
        }),
      );
      await clock.advance(1_000);
      await te.evaluateTick(new Map([['SPY', 5_940_000]]), [pos], livePolicy, pos.accountNumber, 'entry-det-reject');
      expect(ledger.findPriceTriggerById(entryTrig!.id)?.status).toBe('FAILED');

      ledger.close();
    });

    it('P0: NOT_FOUND_EXPIRED exit order re-arms with fresh retry refId up to max 3 retries in both executeTriggeredExit and reconcileOnStartup', async () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const mock = makeMockExec();
      const pos = makePosition();
      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        ignoreMarketClosed: true,
        getPositions: () => [pos],
      });

      // Part A: executeTriggeredExit path
      const [tpA, slA] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          takeProfitUnderlyingSubCents: 6_100_000,
          stopLossUnderlyingSubCents: 5_950_000,
          exitStyle: 'SMART',
          exitPercent: 100,
          confirmTicks: 1,
        },
        [pos],
        6_000_000,
      );

      const seenRefIds: string[] = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        mock.submitOrder.mockResolvedValueOnce({
          order: { id: `ord-nfe-${attempt}`, state: 'NOT_FOUND_EXPIRED' } as unknown as { id: string },
          evaluation: { allowed: true },
          idempotentReplay: false,
          latencyMs: 12,
        });
        await clock.advance(1_000);
        await te.evaluateTick(new Map([['SPY', 5_940_000]]), [pos], livePolicy, pos.accountNumber, `nfe-tick-${attempt}`);
        const callArg = (mock.submitOrder.mock.calls[attempt] as unknown as Array<{ refId: string }>)[0]!;
        seenRefIds.push(callArg.refId);
        if (attempt < 3) {
          expect(ledger.findPriceTriggerById(slA!.id)?.status).toBe('ARMED');
          expect(ledger.findPriceTriggerById(slA!.id)?.firedRefId).toBeFalsy();
          expect(ledger.findPriceTriggerById(tpA!.id)?.status).toBe('ARMED');
        } else {
          // 4th total attempt (after 3 retries exhausted) permanently marks FAILED
          expect(ledger.findPriceTriggerById(slA!.id)?.status).toBe('FAILED');
          expect(ledger.findPriceTriggerById(tpA!.id)?.status).toBe('ARMED');
        }
      }

      // All 4 attempts used distinct deterministic refIds
      expect(new Set(seenRefIds).size).toBe(4);
      expect(seenRefIds[0]).toBe(deriveDeterministicUuidV4(`price-trigger:${slA!.id}`));
      expect(seenRefIds[1]).toBe(deriveDeterministicUuidV4(`price-trigger:${slA!.id}:retry:1`));
      expect(seenRefIds[2]).toBe(deriveDeterministicUuidV4(`price-trigger:${slA!.id}:retry:2`));
      expect(seenRefIds[3]).toBe(deriveDeterministicUuidV4(`price-trigger:${slA!.id}:retry:3`));
      te.cancelTrigger(tpA!.id, false);

      // Part B: reconcileOnStartup path across restarts with ledger NOT_FOUND_EXPIRED rows
      const [tpB, slB] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          takeProfitUnderlyingSubCents: 6_100_000,
          stopLossUnderlyingSubCents: 5_950_000,
          exitStyle: 'SMART',
          exitPercent: 100,
          confirmTicks: 1,
        },
        [pos],
        6_000_000,
      );

      for (let attempt = 0; attempt < 4; attempt++) {
        const expectedRefId =
          attempt === 0
            ? deriveDeterministicUuidV4(`price-trigger:${slB!.id}`)
            : deriveDeterministicUuidV4(`price-trigger:${slB!.id}:retry:${attempt}`);
        const ordId = `ord-startup-nfe-${attempt}`;
        ledger.insertOrder({
          id: ordId,
          refId: expectedRefId,
          payloadHash: `h-nfe-${attempt}`,
          brokerOrderId: null,
          parentOrderId: null,
          sagaId: null,
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          contractLabel: 'SPY $600C',
          action: 'STC',
          orderType: 'smart_chase',
          side: 'sell',
          positionEffect: 'close',
          quantity: 5,
          filledQuantity: 0,
          limitPriceSubCents: 26_000,
          multiplier: 100,
          state: 'NOT_FOUND_EXPIRED',
          rejectReason: 'Order not found at broker',
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        });
        ledger.updatePriceTrigger(slB!.id, {
          status: 'TRIGGERED',
          firedOrderId: ordId,
          firedRefId: expectedRefId,
          updatedAtMs: clock.now(),
        });
        ledger.updatePriceTrigger(tpB!.id, {
          status: 'CANCELLED_OCO',
          updatedAtMs: clock.now(),
        });

        // Fresh TriggerEngine instance simulates a server restart (empty in-memory retry map)
        const restartedTe = new TriggerEngine({
          ledger,
          executionEngine: mock.engine,
          clock,
          ignoreMarketClosed: true,
        });
        const recovered = restartedTe.reconcileOnStartup();
        expect(recovered).toHaveLength(1);
        if (attempt < 3) {
          expect(ledger.findPriceTriggerById(slB!.id)?.status).toBe('ARMED');
          expect(ledger.findPriceTriggerById(slB!.id)?.firedOrderId).toBeNull();
          expect(ledger.findPriceTriggerById(tpB!.id)?.status).toBe('ARMED');
        } else {
          expect(ledger.findPriceTriggerById(slB!.id)?.status).toBe('FAILED');
          expect(ledger.findPriceTriggerById(tpB!.id)?.status).toBe('ARMED');
        }
      }

      ledger.close();
    });

    it('cancelTrigger rejects TRIGGERED trigger with in-flight firedRefId order (409) and restores OCO sibling on single-leg pre-order cancel', () => {
      const clock = new FakeClock(1_797_270_000_000);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(livePolicy, clock.now());
      const pos = makePosition();
      const mock = makeMockExec();
      const te = new TriggerEngine({
        ledger,
        executionEngine: mock.engine,
        clock,
        ignoreMarketClosed: true,
        getPositions: () => [pos],
      });

      const [tp, sl] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          exitPercent: 100,
          exitStyle: 'SMART',
          takeProfitUnderlyingSubCents: 6_200_000,
          takeProfitCondition: 'GTE',
          stopLossUnderlyingSubCents: 5_800_000,
          stopLossCondition: 'LTE',
          confirmTicks: 1,
        },
        [pos],
        6_000_000,
      );

      // Case 1: TRIGGERED with firedOrderId === null BUT a ledger order exists for firedRefId -> must throw 409
      const inFlightRef = deriveDeterministicUuidV4(`price-trigger:${sl!.id}`);
      ledger.insertOrder({
        id: 'ord-inflight-1',
        refId: inFlightRef,
        payloadHash: 'h-inflight-1',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        contractLabel: 'SPY $600C',
        action: 'STC',
        orderType: 'smart_chase',
        side: 'sell',
        positionEffect: 'close',
        quantity: 5,
        filledQuantity: 0,
        limitPriceSubCents: 26_000,
        multiplier: 100,
        state: 'SUBMITTING',
        rejectReason: null,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      });
      ledger.updatePriceTrigger(sl!.id, {
        status: 'TRIGGERED',
        firedOrderId: null,
        firedRefId: inFlightRef,
        updatedAtMs: clock.now(),
      });
      ledger.updatePriceTrigger(tp!.id, {
        status: 'CANCELLED_OCO',
        updatedAtMs: clock.now(),
      });

      expect(() => te.cancelTrigger(sl!.id, false)).toThrow(/already fired/i);
      expect(ledger.findPriceTriggerById(sl!.id)?.status).toBe('TRIGGERED');

      // Case 2: Pre-order TRIGGERED leg (no order row, not executing) cancelled with cancelGroup=false restores OCO sibling to ARMED
      const [tp2, sl2] = te.createTriggers(
        {
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          exitPercent: 100,
          exitStyle: 'SMART',
          takeProfitUnderlyingSubCents: 6_300_000,
          takeProfitCondition: 'GTE',
          stopLossUnderlyingSubCents: 5_700_000,
          stopLossCondition: 'LTE',
          confirmTicks: 1,
        },
        [pos],
        6_000_000,
      );
      ledger.updatePriceTrigger(sl2!.id, {
        status: 'TRIGGERED',
        firedOrderId: null,
        firedRefId: null,
        updatedAtMs: clock.now(),
      });
      ledger.updatePriceTrigger(tp2!.id, {
        status: 'CANCELLED_OCO',
        updatedAtMs: clock.now(),
      });

      const cancelled = te.cancelTrigger(sl2!.id, false);
      expect(cancelled).toHaveLength(1);
      expect(ledger.findPriceTriggerById(sl2!.id)?.status).toBe('CANCELLED');
      expect(ledger.findPriceTriggerById(tp2!.id)?.status).toBe('ARMED');

      ledger.close();
    });
  });
});
