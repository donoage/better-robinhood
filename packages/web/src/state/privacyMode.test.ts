import { describe, expect, it } from 'vitest';
import { PRIVACY_MASK_ACCOUNT, PRIVACY_MASK_AMOUNT, PRIVACY_MASK_QTY, redactSensitiveMessage } from './privacyMode';

describe('redactSensitiveMessage', () => {
  it('masks fractional and whole share counts formatted with sh alongside dollars and account IDs', () => {
    const raw = 'Account #5XY12345 filled BUY 2.5 sh SPY (100sh total) for $1,425.50';
    const redacted = redactSensitiveMessage(raw);
    expect(redacted).toContain(`Account ${PRIVACY_MASK_ACCOUNT}`);
    expect(redacted).toContain(`${PRIVACY_MASK_QTY}sh`);
    expect(redacted).toContain(PRIVACY_MASK_AMOUNT);
    expect(redacted).not.toContain('5XY12345');
    expect(redacted).not.toContain('2.5');
    expect(redacted).not.toContain('100sh');
    expect(redacted).not.toContain('1,425.50');
  });
});
