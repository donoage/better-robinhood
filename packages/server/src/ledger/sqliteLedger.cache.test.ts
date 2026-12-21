import { describe, expect, it } from 'vitest';
import { SqliteLedger } from './sqliteLedger.js';

describe('SqliteLedger prepared-statement & hot-read caches', () => {
  it('invalidates order and trigger caches on insert, update, atomic OCO fire, and rollback', () => {
    const ledger = new SqliteLedger(':memory:');
    try {
      expect(ledger.findReconcilingOrSubmittingOrders()).toHaveLength(0);
      expect(ledger.findArmedPriceTriggers()).toHaveLength(0);
      expect(ledger.findTriggeredPriceTriggers()).toHaveLength(0);
      expect(ledger.listRecentOrders(10, 'ACCT-1')).toHaveLength(0);
      expect(ledger.computeDailyOpenNotionalUsedCents(0, 'ACCT-1')).toBe(0);

      // Insert SUBMITTING order -> cache must immediately reflect it
      ledger.insertOrder({
        id: 'ord-1',
        refId: '11111111-1111-4111-8111-111111111111',
        payloadHash: 'hash-1',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: 'ACCT-1',
        optionId: 'opt-1',
        contractLabel: 'SPY 12/20 $600C',
        action: 'BTO',
        side: 'buy',
        positionEffect: 'open',
        quantity: 2,
        filledQuantity: 0,
        limitPriceSubCents: 10_000,
        multiplier: 100,
        state: 'SUBMITTING',
        rejectReason: null,
        createdAtMs: 1_000,
        updatedAtMs: 1_000,
      });

      expect(ledger.findReconcilingOrSubmittingOrders().map((o) => o.id)).toEqual(['ord-1']);
      expect(ledger.listRecentOrders(10, 'ACCT-1').map((o) => o.id)).toEqual(['ord-1']);
      expect(ledger.computeDailyOpenNotionalUsedCents(0, 'ACCT-1')).toBe(20_000);

      // Update order to FILLED -> reconciling cache clears, recent orders & notional stay accurate
      ledger.updateOrder('ord-1', { state: 'FILLED', filledQuantity: 2, updatedAtMs: 2_000 });
      expect(ledger.findReconcilingOrSubmittingOrders()).toHaveLength(0);
      expect(ledger.listRecentOrders(10, 'ACCT-1')[0]?.state).toBe('FILLED');

      // Insert OCO pair of ARMED triggers -> armed cache reflects both
      ledger.insertPriceTrigger({
        id: 'trig-a',
        ocoGroupId: 'oco-1',
        accountNumber: 'ACCT-1',
        optionId: 'opt-1',
        contractLabel: 'SPY 12/20 $600C',
        underlyingSymbol: 'SPY',
        positionType: 'long',
        priceBasis: 'UNDERLYING',
        triggerRole: 'EXIT',
        quantity: null,
        condition: 'GTE',
        targetUnderlyingSubCents: 6_100_000,
        trailOffsetSubCents: null,
        trailPercentBps: null,
        trailWatermarkSubCents: null,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        consecutiveHits: 0,
        lastObservedUnderlyingSubCents: 6_000_000,
        status: 'ARMED',
        firedOrderId: null,
        statusReason: null,
        createdAtMs: 1_000,
        updatedAtMs: 1_000,
      });
      ledger.insertPriceTrigger({
        id: 'trig-b',
        ocoGroupId: 'oco-1',
        accountNumber: 'ACCT-1',
        optionId: 'opt-1',
        contractLabel: 'SPY 12/20 $600C',
        underlyingSymbol: 'SPY',
        positionType: 'long',
        priceBasis: 'UNDERLYING',
        triggerRole: 'EXIT',
        quantity: null,
        condition: 'LTE',
        targetUnderlyingSubCents: 5_900_000,
        trailOffsetSubCents: null,
        trailPercentBps: null,
        trailWatermarkSubCents: null,
        exitPercent: 100,
        exitStyle: 'SMART',
        confirmTicks: 1,
        consecutiveHits: 0,
        lastObservedUnderlyingSubCents: 6_000_000,
        status: 'ARMED',
        firedOrderId: null,
        statusReason: null,
        createdAtMs: 1_001,
        updatedAtMs: 1_001,
      });

      expect(ledger.findArmedPriceTriggers().map((t) => t.id)).toEqual(['trig-a', 'trig-b']);
      expect(ledger.listPriceTriggers(10, 'ACCT-1')).toHaveLength(2);

      // Atomic OCO fire must invalidate armed & triggered caches immediately
      const fired = ledger.tryFirePriceTriggerWithSiblings('trig-a', 'oco-1', 6_110_000, 3_000);
      expect(fired?.trigger.status).toBe('TRIGGERED');
      expect(fired?.cancelledSiblingIds).toEqual(['trig-b']);
      expect(ledger.findArmedPriceTriggers()).toHaveLength(0);
      expect(ledger.findTriggeredPriceTriggers().map((t) => t.id)).toEqual(['trig-a']);

      // Rollback must invalidate caches so uncommitted writes never linger
      const verBeforeRollback = ledger.getPriceTriggersVersion();
      expect(() =>
        ledger.runImmediateTransaction(() => {
          ledger.updatePriceTrigger('trig-a', { status: 'EXECUTED', updatedAtMs: 4_000 });
          expect(ledger.findTriggeredPriceTriggers()).toHaveLength(0);
          throw new Error('force rollback');
        }),
      ).toThrow('force rollback');
      expect(ledger.findTriggeredPriceTriggers().map((t) => t.id)).toEqual(['trig-a']);
      expect(ledger.getPriceTriggersVersion()).toBeGreaterThan(verBeforeRollback);

      // Nested SAVEPOINT rollback must invalidate inner writes while preserving outer committed writes
      ledger.runImmediateTransaction(() => {
        ledger.updateOrderWithAudit(
          'ord-1',
          { state: 'RECONCILING', updatedAtMs: 5_000 },
          {
            tsMs: 5_000,
            eventType: 'ORDER_RECONCILING',
            correlationId: 'corr-1',
            orderId: 'ord-1',
            payload: {},
          },
        );
        expect(ledger.findReconcilingOrSubmittingOrders().map((o) => o.id)).toEqual(['ord-1']);
        expect(() =>
          ledger.runImmediateTransaction(() => {
            ledger.updatePriceTrigger('trig-a', { status: 'CANCELLED', updatedAtMs: 5_100 });
            expect(ledger.findTriggeredPriceTriggers()).toHaveLength(0);
            throw new Error('inner savepoint rollback');
          }),
        ).toThrow('inner savepoint rollback');
        // After inner savepoint rollback, trig-a is still TRIGGERED and outer ord-1 stays RECONCILING
        expect(ledger.findTriggeredPriceTriggers().map((t) => t.id)).toEqual(['trig-a']);
        expect(ledger.findReconcilingOrSubmittingOrders().map((o) => o.id)).toEqual(['ord-1']);
      });
      expect(ledger.findReconcilingOrSubmittingOrders().map((o) => o.id)).toEqual(['ord-1']);
      expect(ledger.findTriggeredPriceTriggers().map((t) => t.id)).toEqual(['trig-a']);

      // Exceeding 16 distinct cache keys evicts safely and continues returning accurate results
      for (let i = 1; i <= 20; i += 1) {
        expect(ledger.listRecentOrders(10, `ACCT-${i}`)).toHaveLength(i === 1 ? 1 : 0);
        expect(ledger.listPriceTriggers(10, `ACCT-${i}`)).toHaveLength(i === 1 ? 2 : 0);
      }
      expect(ledger.listRecentOrders(10, 'ACCT-1').map((o) => o.id)).toEqual(['ord-1']);
      expect(ledger.listPriceTriggers(10, 'ACCT-1')).toHaveLength(2);
    } finally {
      ledger.close();
    }
  });
});
