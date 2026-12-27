import {
  GUARD_CHECK_CODES,
  formatSubCentsDisplay,
  type Account,
  type GuardCheckResult,
  type RiskPolicy,
  type TransportState,
} from '@better-robinhood/shared';

export interface CommonGuardPreambleInput {
  policy: Pick<RiskPolicy, 'mode'>;
  transportState: TransportState;
  account: Account | null;
  accountNumber: string;
  subject?: 'option' | 'equity' | 'multi-leg';
}

/**
 * Evaluates shared pre-trade safety gates across option, equity, and multi-leg guardrails:
 * 1. LIVE trading mode
 * 2. MCP transport health & schema-drift lock
 * 3. Account existence & agentic trading permission
 */
export function evaluateCommonGuardPreamble(
  input: CommonGuardPreambleInput,
  checks: GuardCheckResult[],
): void {
  const { policy, transportState, account, accountNumber, subject = 'option' } = input;

  // 1. Live mode gate
  if (policy.mode !== 'LIVE') {
    const label =
      subject === 'equity'
        ? 'share orders'
        : subject === 'multi-leg'
          ? 'multi-leg orders'
          : 'orders';
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.READ_ONLY_MODE,
      severity: 'BLOCK',
      message: `Cockpit is in READ_ONLY mode. Switch Risk Policy to LIVE to submit ${label}.`,
    });
  }

  // 2. Transport / SchemaGuard gate
  if (transportState === 'SCHEMA_MISMATCH') {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.SCHEMA_MISMATCH,
      severity: 'BLOCK',
      message: 'Order mutations are hard-locked due to Robinhood MCP schema drift/mismatch.',
    });
  } else if (transportState !== 'READY') {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.TRANSPORT_NOT_READY,
      severity: 'BLOCK',
      message: `MCP transport is not ready (current state: ${transportState}).`,
    });
  }

  // 3. Account & agentic_allowed gate
  if (!account) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.ACCOUNT_NOT_FOUND,
      severity: 'BLOCK',
      message: `Account ${accountNumber} was not found in connected Robinhood accounts.`,
    });
  } else if (!account.agenticAllowed) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.AGENTIC_TRADING_DISABLED,
      severity: 'BLOCK',
      message: `Account ${account.accountNumber} does not have agentic_allowed enabled.`,
    });
  }
}

export interface QuoteFreshnessAndCrossedInput {
  quoteAsOfMs: number;
  bidSubCents: number;
  askSubCents: number;
  nowMs: number;
  policy: Pick<RiskPolicy, 'frozenQuoteBlockMs' | 'staleQuoteWarningMs'>;
  label: string;
}

export interface QuoteFreshnessAndCrossedResult {
  quoteAgeMs: number;
  isCrossed: boolean;
  isFrozen: boolean;
  isStale: boolean;
}

/**
 * Evaluates crossed NBBO and quote freshness with consistent fail-closed `>=` semantics
 * for both `frozenQuoteBlockMs` (BLOCK) and `staleQuoteWarningMs` (WARN).
 */
export function evaluateQuoteFreshnessAndCrossed(
  input: QuoteFreshnessAndCrossedInput,
  checks: GuardCheckResult[],
): QuoteFreshnessAndCrossedResult {
  const quoteAgeMs = Math.max(0, input.nowMs - input.quoteAsOfMs);
  const isCrossed =
    input.bidSubCents > 0 &&
    input.askSubCents > 0 &&
    input.bidSubCents > input.askSubCents;

  if (isCrossed) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.CROSSED_QUOTE,
      severity: 'BLOCK',
      message: `${input.label} is crossed (bid ${formatSubCentsDisplay(input.bidSubCents)} > ask ${formatSubCentsDisplay(input.askSubCents)}). Order blocked until valid NBBO resumes.`,
    });
  }

  const isFrozen = quoteAgeMs >= input.policy.frozenQuoteBlockMs;
  const isStale = !isFrozen && quoteAgeMs >= input.policy.staleQuoteWarningMs;

  if (isFrozen) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.QUOTE_FROZEN,
      severity: 'BLOCK',
      message: `${input.label} is frozen (${(quoteAgeMs / 1000).toFixed(1)}s old >= ${(input.policy.frozenQuoteBlockMs / 1000).toFixed(0)}s limit). Refresh before submitting.`,
    });
  } else if (isStale) {
    checks.push({
      allowed: true,
      code: GUARD_CHECK_CODES.QUOTE_STALE,
      severity: 'WARN',
      message: `${input.label} is stale (${(quoteAgeMs / 1000).toFixed(1)}s old >= ${(input.policy.staleQuoteWarningMs / 1000).toFixed(0)}s threshold).`,
    });
  }

  return { quoteAgeMs, isCrossed, isFrozen, isStale };
}
