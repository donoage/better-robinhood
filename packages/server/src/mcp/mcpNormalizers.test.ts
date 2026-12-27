import { describe, expect, it } from 'vitest';
import { normalizeBrokerOrder, normalizeEquityBrokerOrder } from './mcpNormalizers.js';

const NOW_MS = 1_700_000_000_000;

describe('mcpNormalizers remainingQuantity fallback', () => {
  it('normalizeBrokerOrder falls back to quantity - processedQuantity when remaining_quantity is null and pending_quantity is empty', () => {
    const order = normalizeBrokerOrder(
      {
        id: 'opt-ord-1',
        account_number: 'ACCT-1',
        chain_symbol: 'SPY',
        quantity: '5.0000',
        processed_quantity: '2.0000',
        remaining_quantity: null,
        pending_quantity: '',
        price: '1.25',
        state: 'partially_filled',
        legs: [{ option_id: 'opt-1', side: 'buy', position_effect: 'open' }],
      },
      'ACCT-1',
      NOW_MS,
    );

    expect(order).not.toBeNull();
    expect(order?.quantity).toBe(5);
    expect(order?.processedQuantity).toBe(2);
    expect(order?.remainingQuantity).toBe(3);
  });

  it('normalizeBrokerOrder respects explicit zero and explicit positive remaining_quantity', () => {
    const zeroOrder = normalizeBrokerOrder(
      {
        id: 'opt-ord-zero',
        account_number: 'ACCT-1',
        chain_symbol: 'SPY',
        quantity: '5.0000',
        processed_quantity: '2.0000',
        remaining_quantity: '0',
        price: '1.25',
        state: 'cancelled',
        legs: [{ option_id: 'opt-1', side: 'buy', position_effect: 'open' }],
      },
      'ACCT-1',
      NOW_MS,
    );
    expect(zeroOrder?.remainingQuantity).toBe(0);

    const explicitOrder = normalizeBrokerOrder(
      {
        id: 'opt-ord-explicit',
        account_number: 'ACCT-1',
        chain_symbol: 'SPY',
        quantity: '5.0000',
        processed_quantity: '1.0000',
        remaining_quantity: null,
        pending_quantity: '2.0000',
        price: '1.25',
        state: 'partially_filled',
        legs: [{ option_id: 'opt-1', side: 'buy', position_effect: 'open' }],
      },
      'ACCT-1',
      NOW_MS,
    );
    expect(explicitOrder?.remainingQuantity).toBe(2);
  });

  it('normalizeEquityBrokerOrder falls back to quantity - processedQuantity when remaining_quantity is null and pending_quantity is empty', () => {
    const order = normalizeEquityBrokerOrder(
      {
        id: 'eq-ord-1',
        account_number: 'ACCT-1',
        symbol: 'AAPL',
        side: 'sell',
        quantity: '5.0000',
        processed_quantity: '2.0000',
        remaining_quantity: null,
        pending_quantity: '',
        price: '200.00',
        state: 'partially_filled',
      },
      'ACCT-1',
      NOW_MS,
    );

    expect(order).not.toBeNull();
    expect(order?.quantity).toBe(5);
    expect(order?.processedQuantity).toBe(2);
    expect(order?.remainingQuantity).toBe(3);
  });

  it('normalizeEquityBrokerOrder handles fractional fallback, whitespace strings, and explicit zero', () => {
    const fractionalOrder = normalizeEquityBrokerOrder(
      {
        id: 'eq-ord-frac',
        account_number: 'ACCT-1',
        symbol: 'NVDA',
        side: 'buy',
        quantity: '5.2500',
        processed_quantity: '2.1000',
        remaining_quantity: '   ',
        price: '120.50',
        state: 'partially_filled',
      },
      'ACCT-1',
      NOW_MS,
    );
    expect(fractionalOrder?.remainingQuantity).toBe(3.15);

    const zeroOrder = normalizeEquityBrokerOrder(
      {
        id: 'eq-ord-zero',
        account_number: 'ACCT-1',
        symbol: 'NVDA',
        side: 'buy',
        quantity: '5.0000',
        processed_quantity: '2.0000',
        remaining_quantity: '0.0000',
        price: '120.50',
        state: 'cancelled',
      },
      'ACCT-1',
      NOW_MS,
    );
    expect(zeroOrder?.remainingQuantity).toBe(0);
  });
});
