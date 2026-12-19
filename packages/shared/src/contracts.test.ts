import { describe, expect, it } from 'vitest';
import {
  MultiLegOrderIntentSchema,
  MultiLegOrderSubmitRequestSchema,
  SPREAD_STRATEGY_TEMPLATES,
} from './contracts.js';

describe('MultiLegOrder contracts', () => {
  const validIntent = {
    accountNumber: 'RH-SIM-MARGIN-01',
    symbol: 'spy',
    strategy: 'bull_call_spread' as const,
    direction: 'debit' as const,
    quantity: 2,
    limitPriceSubCents: 18_500,
    timeInForce: 'gfd' as const,
    legs: [
      {
        optionId: 'opt-spy-580c',
        symbol: 'SPY',
        strikeSubCents: 5_800_000,
        expirationDate: '2026-12-25',
        optionType: 'call' as const,
        action: 'BTO' as const,
        ratioQuantity: 1,
      },
      {
        optionId: 'opt-spy-585c',
        symbol: 'spy',
        strikeSubCents: 5_850_000,
        expirationDate: '2026-12-25',
        optionType: 'call' as const,
        action: 'STO' as const,
        ratioQuantity: 1,
      },
    ],
  };

  it('parses a valid multi-leg order intent and normalizes symbol casing', () => {
    const parsed = MultiLegOrderIntentSchema.parse(validIntent);
    expect(parsed.symbol).toBe('SPY');
    expect(parsed.legs[1]?.symbol).toBe('SPY');
    expect(parsed.timeInForce).toBe('gfd');
    expect(parsed.ack0dte).toBe(false);
  });

  it('rejects fewer than 2 legs or more than 4 legs', () => {
    expect(() =>
      MultiLegOrderIntentSchema.parse({
        ...validIntent,
        legs: [validIntent.legs[0]],
      }),
    ).toThrow();

    expect(() =>
      MultiLegOrderIntentSchema.parse({
        ...validIntent,
        legs: [
          validIntent.legs[0],
          validIntent.legs[1],
          { ...validIntent.legs[0], optionId: 'opt-3' },
          { ...validIntent.legs[1], optionId: 'opt-4' },
          { ...validIntent.legs[0], optionId: 'opt-5' },
        ],
      }),
    ).toThrow();
  });

  it('rejects duplicate optionIds across legs', () => {
    expect(() =>
      MultiLegOrderIntentSchema.parse({
        ...validIntent,
        legs: [validIntent.legs[0], { ...validIntent.legs[1], optionId: 'opt-spy-580c' }],
      }),
    ).toThrow(/Duplicate option contract/);
  });

  it('rejects legs with a mismatched underlying symbol', () => {
    expect(() =>
      MultiLegOrderIntentSchema.parse({
        ...validIntent,
        legs: [validIntent.legs[0], { ...validIntent.legs[1], symbol: 'QQQ' }],
      }),
    ).toThrow(/must match spread underlying/);
  });

  it('validates submit request with UUID refId', () => {
    const parsed = MultiLegOrderSubmitRequestSchema.parse({
      refId: '11111111-2222-4333-8444-555555555555',
      intent: validIntent,
    });
    expect(parsed.refId).toBe('11111111-2222-4333-8444-555555555555');
    expect(SPREAD_STRATEGY_TEMPLATES.length).toBeGreaterThanOrEqual(9);
  });
});
