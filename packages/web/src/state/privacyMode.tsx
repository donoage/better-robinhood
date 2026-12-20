import React, { createContext, useContext } from 'react';
import type { GuardCheckCode } from '@better-robinhood/shared';

export const PRIVACY_MODE_STORAGE_KEY = 'rh_cockpit_privacy_mode_v1';

export const PRIVACY_MASK_AMOUNT = '•••••';
export const PRIVACY_MASK_COMPACT = '••••';
export const PRIVACY_MASK_QTY = '••';
export const PRIVACY_MASK_ACCOUNT = '••••';

const PrivacyModeContext = createContext<boolean>(false);

export const PrivacyModeProvider: React.FC<{
  value: boolean;
  children: React.ReactNode;
}> = ({ value, children }) => (
  <PrivacyModeContext.Provider value={value}>{children}</PrivacyModeContext.Provider>
);

export function usePrivacyMode(): boolean {
  return useContext(PrivacyModeContext);
}

/**
 * Scrubs account IDs, dollar amounts, and contract/share counts from freeform
 * server guardrail/toast/rejection text while Privacy Mode is active.
 */
export function redactSensitiveMessage(text: string): string {
  return text
    .replace(
      /\bAccount\s+#?(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/gi,
      `Account ${PRIVACY_MASK_ACCOUNT}`,
    )
    .replace(/[+-]?\$[\d,]+(?:\.\d+)?/g, PRIVACY_MASK_AMOUNT)
    .replace(/\b\d+\s*×/g, `${PRIVACY_MASK_QTY}×`)
    .replace(/\b\d+[xX]\b/g, `${PRIVACY_MASK_QTY}x`)
    .replace(/\b\d+(?:\.\d+)?\s*sh\b/gi, `${PRIVACY_MASK_QTY}sh`)
    .replace(/\b\d+(\s+(?:contracts?|short|long|shares?))\b/gi, `${PRIVACY_MASK_QTY}$1`)
    .replace(
      /\b(qty|held|workingClose|collateral|pendingEx)(\s*[:=]\s*|\s+)\d+\b/gi,
      `$1$2${PRIVACY_MASK_QTY}`,
    )
    .replace(/\(\d+\)/g, `(${PRIVACY_MASK_QTY})`);
}

const PRIVACY_GUARDRAIL_COPY: Partial<Record<GuardCheckCode, string>> = {
  ACCOUNT_NOT_FOUND: 'Active account was not found in telemetry.',
  AGENTIC_TRADING_DISABLED: 'Active account is read-only — switch to Agentic account to trade.',
  EXCEEDS_AVAILABLE_LONG_QTY: 'Order quantity exceeds available long position.',
  EXCEEDS_AVAILABLE_SHORT_QTY: 'Order quantity exceeds available short position.',
  CONFLICTING_OPEN_SIDE_EXISTING_LONG:
    'Cannot open short while a long position is open on this contract.',
  CONFLICTING_OPEN_SIDE_EXISTING_SHORT:
    'Cannot open long while a short position is open on this contract.',
  INSUFFICIENT_OPTIONS_BUYING_POWER: `Order exceeds available options buying power (${PRIVACY_MASK_AMOUNT}).`,
  MAX_ORDER_NOTIONAL_EXCEEDED: `Exceeds effective order cap (${PRIVACY_MASK_AMOUNT}).`,
  MAX_DAILY_OPEN_NOTIONAL_EXCEEDED: `Exceeds daily opening notional cap (${PRIVACY_MASK_AMOUNT}).`,
  MAX_CONTRACTS_EXCEEDED: `Exceeds max contracts per order (${PRIVACY_MASK_QTY}).`,
};

export function sanitizeGuardrailMessage(
  code: string | undefined,
  rawMessage: string,
  privacyMode: boolean,
): string {
  if (!privacyMode) return rawMessage;
  if (code && Object.hasOwn(PRIVACY_GUARDRAIL_COPY, code)) {
    return PRIVACY_GUARDRAIL_COPY[code as GuardCheckCode]!;
  }
  return redactSensitiveMessage(rawMessage);
}
