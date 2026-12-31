import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SUBCENTS_PER_DOLLAR,
  type AuditEvent,
  type CockpitSnapshot,
  type ExecutionScorecard,
  type TransportState,
} from '@better-robinhood/shared';
import {
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Keyboard,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { cockpitApi } from '../api/client';
import {
  PRIVACY_MASK_COMPACT,
  PRIVACY_MASK_QTY,
  redactSensitiveMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import { formatClockTime } from '../utils/format';
export { ToastStack, type ToastItem } from './ToastStack';

/* ==================== Shared Modal Escape & Focus Hygiene Hook ==================== */

function useModalDialogBehavior(
  open: boolean,
  onClose: () => void,
  initialFocusRef?: React.RefObject<HTMLElement | null>,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => {
      initialFocusRef?.current?.focus();
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (
          e.defaultPrevented ||
          document.querySelector('[data-cockpit-select-menu="true"]') !== null
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown, true);
      if (prevFocus && document.contains(prevFocus)) {
        prevFocus.focus();
      }
    };
  }, [open, initialFocusRef]);
}

/* ==================== OAuth Onboarding Modal ==================== */

interface OAuthModalProps {
  open: boolean;
  transportState: TransportState;
  transportMessage: string | null;
  isSimServer: boolean;
  accounts?: CockpitSnapshot['accounts'];
  activeAccountNumber?: string | null;
  policyMode?: 'READ_ONLY' | 'LIVE';
  optBpCents?: number | null;
  onSelectAccount?: (accountNumber: string) => Promise<void>;
  onToggleTradingMode?: (mode: 'READ_ONLY' | 'LIVE') => Promise<void>;
  onClose: () => void;
  onStartOAuth: () => Promise<void>;
}

export const OAuthModal: React.FC<OAuthModalProps> = ({
  open,
  transportState,
  transportMessage,
  isSimServer,
  accounts = [],
  activeAccountNumber = null,
  policyMode = 'READ_ONLY',
  optBpCents = null,
  onSelectAccount,
  onToggleTradingMode,
  onClose,
  onStartOAuth,
}) => {
  const privacyMode = usePrivacyMode();
  const [starting, setStarting] = useState(false);
  const [switchingAcct, setSwitchingAcct] = useState(false);
  const [enablingLive, setEnablingLive] = useState(false);
  const [callbackUrlInput, setCallbackUrlInput] = useState('');
  const [completingCallback, setCompletingCallback] = useState(false);
  const [callbackStatusMsg, setCallbackStatusMsg] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useModalDialogBehavior(open, onClose, dialogRef);

  if (!open) return null;

  const isConnected = transportState === 'READY';
  const activeAccount =
    accounts.find((a) => a.accountNumber === activeAccountNumber) ?? accounts[0] ?? null;
  const agenticAccount = accounts.find((a) => a.agenticAllowed) ?? null;
  const isAgenticActive = Boolean(activeAccount?.agenticAllowed);
  const hasFunding = optBpCents === null ? true : optBpCents > 0;
  const isLive = policyMode === 'LIVE';

  const handleConnect = async () => {
    setStarting(true);
    try {
      await onStartOAuth();
    } catch {
      // Caller displays toast on failure
    } finally {
      setStarting(false);
    }
  };

  const handleSwitchAgentic = async () => {
    if (!agenticAccount || !onSelectAccount) return;
    setSwitchingAcct(true);
    try {
      await onSelectAccount(agenticAccount.accountNumber);
    } catch {
      // Caller handles toast
    } finally {
      setSwitchingAcct(false);
    }
  };

  const handleEnableLive = async () => {
    if (!onToggleTradingMode) return;
    setEnablingLive(true);
    try {
      await onToggleTradingMode('LIVE');
    } catch {
      // Caller handles toast
    } finally {
      setEnablingLive(false);
    }
  };

  const handleCompleteCallback = async () => {
    const trimmed = callbackUrlInput.trim();
    if (!trimmed || completingCallback) return;
    setCompletingCallback(true);
    setCallbackStatusMsg(null);
    try {
      await cockpitApi.completeOAuthCallback(trimmed);
      setCallbackUrlInput('');
      setCallbackStatusMsg({ ok: true, text: 'Robinhood OAuth connected.' });
    } catch (err) {
      setCallbackStatusMsg({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to complete OAuth callback',
      });
    } finally {
      setCompletingCallback(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 arc-backdrop flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Robinhood MCP Connection"
        className="arc-modal w-full max-w-[540px] max-h-[90vh] flex flex-col rounded-[8px] overflow-hidden focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 px-5 py-4 border-b border-white/[0.075] flex items-center justify-between bg-[#181A1E]">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-[4px] bg-[#26A69A]/14 border border-[#26A69A]/35 flex items-center justify-center">
              <ShieldCheck className="w-4 h-4 text-[#26A69A]" />
            </div>
            <div>
              <h2 className="font-display font-bold text-base text-[#E8EAEE]">
                Better Robinhood Setup Guide
              </h2>
              <div className="text-data font-mono-num text-[#8F95A0]">
                Robinhood MCP:{' '}
                <strong className={isConnected ? 'text-[#26A69A]' : 'text-[#D4A14B]'}>
                  {transportState}
                </strong>
                {isSimServer && ' · SIM DEV SERVER'}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-[4px] hover:bg-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll p-5 space-y-3.5 text-xs leading-relaxed bg-[#141517]">
          {transportMessage && (
            <div className="p-2.5 rounded-[4px] bg-[#181A1E] border border-white/[0.075] text-[#9BA1AE] font-mono-num text-data">
              {privacyMode ? redactSensitiveMessage(transportMessage) : transportMessage}
            </div>
          )}

          {/* Live 4-Step Standalone Setup Checklist */}
          <div className="rounded-[6px] bg-[#181A1E] border border-white/[0.08] p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-display font-semibold text-[#E8EAEE] text-xs">
                <Zap className="w-3.5 h-3.5 text-[#26A69A]" />
                Standalone Setup Checklist
              </div>
              <span className="font-mono-num text-2xs px-1.5 py-0.5 rounded bg-white/[0.05] text-[#9BA1AE]">
                100% Local · Zero Cloud Brokerage Data
              </span>
            </div>

            <ol className="space-y-2.5 text-[#9BA1AE] text-xs">
              {/* Step 1: Robinhood MCP OAuth */}
              <li className="flex items-start gap-2.5">
                {isConnected ? (
                  <CheckCircle2 className="mt-0.5 w-4 h-4 text-[#26A69A] shrink-0" />
                ) : (
                  <span className="mt-0.5 w-4 h-4 rounded-full bg-[#D4A14B]/18 text-[#D4A14B] font-mono-num text-compact font-bold flex items-center justify-center shrink-0">
                    1
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <strong className="text-[#E8EAEE]">Connect Robinhood MCP Locally:</strong>{' '}
                  {isConnected
                    ? 'Connected over local OAuth PKCE on 127.0.0.1.'
                    : 'Sign in via Robinhood OAuth PKCE. Your tokens stay strictly on your own computer.'}
                </div>
              </li>

              {/* Step 2: Agentic Account */}
              <li className="flex items-start gap-2.5">
                {isConnected && isAgenticActive && (privacyMode || hasFunding) ? (
                  <CheckCircle2 className="mt-0.5 w-4 h-4 text-[#26A69A] shrink-0" />
                ) : (
                  <span className="mt-0.5 w-4 h-4 rounded-full bg-[#D4A14B]/18 text-[#D4A14B] font-mono-num text-compact font-bold flex items-center justify-center shrink-0">
                    2
                  </span>
                )}
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div>
                    <strong className="text-[#E8EAEE]">Select &amp; Fund your Agentic Account:</strong>{' '}
                    Robinhood MCP only routes orders on your dedicated Agentic Brokerage account
                    (Primary accounts appear read-only).
                  </div>
                  {isConnected && !isAgenticActive && agenticAccount && onSelectAccount && (
                    <button
                      type="button"
                      disabled={switchingAcct}
                      onClick={() => void handleSwitchAgentic()}
                      className="px-2.5 py-1 rounded-[4px] bg-[#26A69A]/16 border border-[#26A69A]/40 text-[#64CFC4] hover:bg-[#26A69A]/24 font-display font-semibold text-compact transition-colors disabled:opacity-50"
                    >
                      {switchingAcct ? 'Switching…' : 'Switch to Agentic Account'}
                    </button>
                  )}
                  {isConnected && isAgenticActive && !hasFunding && !privacyMode && (
                    <div className="text-compact text-[#E8C684]">
                      Options buying power is currently unfunded — transfer funds into your
                      Robinhood Agentic account to route opening orders.
                    </div>
                  )}
                </div>
              </li>

              {/* Step 3: Disable Trade Approvals */}
              <li className="flex items-start gap-2.5">
                <span className="mt-0.5 w-4 h-4 rounded-full bg-[#D4A14B]/18 text-[#D4A14B] font-mono-num text-compact font-bold flex items-center justify-center shrink-0">
                  3
                </span>
                <div className="min-w-0 flex-1">
                  <strong className="text-[#E8EAEE]">
                    Turn Trade Approvals OFF in Robinhood:
                  </strong>{' '}
                  In the Robinhood app → <em>Agentic Settings</em>, disable per-order Trade
                  Approvals so SMART walks and ARMED exits execute immediately without waiting on
                  mobile push confirmation.
                </div>
              </li>

              {/* Step 4: Safety & Quickstart */}
              <li className="flex items-start gap-2.5">
                {isLive ? (
                  <CheckCircle2 className="mt-0.5 w-4 h-4 text-[#26A69A] shrink-0" />
                ) : (
                  <span className="mt-0.5 w-4 h-4 rounded-full bg-white/[0.10] text-[#E8EAEE] font-mono-num text-compact font-bold flex items-center justify-center shrink-0">
                    4
                  </span>
                )}
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div>
                    <strong className="text-[#E8EAEE]">Safety Modes &amp; Essentials:</strong>{' '}
                    Starts in <strong className="text-[#E8EAEE]">READ-ONLY</strong>. Enable{' '}
                    <strong className="text-[#E8EAEE]">LIVE (SAFE 2-Step)</strong> when ready, use{' '}
                    <strong className="text-[#E8EAEE]">CANCEL ALL</strong> anytime, and press{' '}
                    <kbd className="kbd-cap">⇧P</kbd> for Privacy Mode before screen sharing.
                  </div>
                  {isConnected && isAgenticActive && !isLive && onToggleTradingMode && (
                    <button
                      type="button"
                      disabled={enablingLive}
                      onClick={() => void handleEnableLive()}
                      className="px-2.5 py-1 rounded-[4px] bg-[#26A69A]/16 border border-[#26A69A]/40 text-[#64CFC4] hover:bg-[#26A69A]/24 font-display font-semibold text-compact transition-colors disabled:opacity-50"
                    >
                      {enablingLive ? 'Enabling…' : 'Enable LIVE (SAFE 2-Step)'}
                    </button>
                  )}
                </div>
              </li>
            </ol>
          </div>

          {/* Collapsible Self-Hosted / Remote Server OAuth Callback Paste */}
          {!isSimServer && (
            <details className="group rounded-[6px] bg-[#181A1E]/70 border border-white/[0.075] px-3.5 py-2.5 text-data text-[#9BA1AE]">
              <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden flex items-center gap-1.5 font-display font-semibold text-[#C4C9D4] hover:text-[#E8EAEE] select-none">
                <ChevronRight
                  className="w-3.5 h-3.5 text-[#8F95A0] shrink-0 transition-transform duration-150 group-open:rotate-90"
                  strokeWidth={2}
                  aria-hidden="true"
                />
                <span>Self-hosted / remote server? Paste OAuth redirect URL</span>
              </summary>
              <div className="mt-2 space-y-2">
                <p className="text-compact text-[#8F95A0]">
                  After approving on Robinhood, copy the full{' '}
                  <code>http://127.0.0.1:41973/oauth/callback?code=...&amp;state=...</code> URL
                  from your browser bar and paste it here to finish signing in on your remote
                  server.
                </p>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={callbackUrlInput}
                    onChange={(e) => setCallbackUrlInput(e.target.value)}
                    placeholder="http://127.0.0.1:41973/oauth/callback?code=...&state=..."
                    aria-label="OAuth callback URL"
                    className="flex-1 min-w-0 h-7 px-2 rounded-[4px] bg-[#141517] border border-white/[0.12] font-mono-num text-compact text-[#E8EAEE] placeholder:text-[#646A75] focus:outline-none focus:border-[#26A69A]"
                  />
                  <button
                    type="button"
                    disabled={completingCallback || callbackUrlInput.trim().length === 0}
                    onClick={() => void handleCompleteCallback()}
                    className="h-7 px-2.5 rounded-[4px] bg-[#26A69A] text-[#111214] hover:bg-[#33B8AB] font-display font-bold text-compact shrink-0 disabled:opacity-50"
                  >
                    {completingCallback ? 'Connecting…' : 'Complete Sign-In'}
                  </button>
                </div>
                {callbackStatusMsg && (
                  <div
                    className={`text-compact font-mono-num ${
                      callbackStatusMsg.ok ? 'text-[#26A69A]' : 'text-[#D1594D]'
                    }`}
                  >
                    {callbackStatusMsg.text}
                  </div>
                )}
              </div>
            </details>
          )}

          {/* Collapsible Day-1 Troubleshooting */}
          <details className="group rounded-[6px] bg-[#181A1E]/70 border border-white/[0.075] px-3.5 py-2.5 text-data text-[#9BA1AE]">
            <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden flex items-center gap-1.5 font-display font-semibold text-[#C4C9D4] hover:text-[#E8EAEE] select-none">
              <ChevronRight
                className="w-3.5 h-3.5 text-[#8F95A0] shrink-0 transition-transform duration-150 group-open:rotate-90"
                strokeWidth={2}
                aria-hidden="true"
              />
              <span>Troubleshooting common setup issues</span>
            </summary>
            <ul className="mt-2 space-y-1.5 list-disc pl-4">
              <li>
                <strong className="text-[#E8EAEE]">Browser didn&apos;t return after sign-in:</strong>{' '}
                Ensure no firewall/VPN blocks loopback <code>127.0.0.1</code>, then click{' '}
                <em>Sign In with Robinhood</em> again.
              </li>
              <li>
                <strong className="text-[#E8EAEE]">Only seeing a Read-Only account:</strong> Enable
                Robinhood&apos;s Agentic Brokerage account in the Robinhood mobile app, then press{' '}
                <kbd className="kbd-cap">R</kbd> to sync accounts.
              </li>
              <li>
                <strong className="text-[#E8EAEE]">Orders hang instead of filling:</strong> Check
                Robinhood → Agentic Settings and confirm <em>Trade Approvals</em> is toggled OFF.
              </li>
            </ul>
          </details>

          <div className="flex items-center justify-between gap-2 pt-1">
            <div className="text-data text-[#646A75] flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-[#8F95A0] shrink-0" />
              <span>OAuth PKCE tokens stay local on 127.0.0.1</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="arc-pressable px-3 py-2 rounded-[4px] border border-white/[0.11] text-[#8F95A0] hover:bg-white/[0.06] hover:text-[#E8EAEE]"
              >
                Close
              </button>
              <button
                type="button"
                disabled={starting}
                onClick={() => void handleConnect()}
                className="arc-pressable inline-flex items-center gap-1.5 px-4 py-2 rounded-[4px] bg-[#26A69A] text-[#111214] hover:bg-[#33B8AB] font-display font-bold disabled:opacity-50"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                {starting
                  ? 'Opening OAuth…'
                  : isConnected
                    ? 'Reconnect Robinhood OAuth'
                    : 'Sign In with Robinhood'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

/* ==================== Audit Log Slide-Over Drawer ==================== */

interface AuditDrawerProps {
  open: boolean;
  onClose: () => void;
  executionScorecard?: ExecutionScorecard | null;
}

function deriveScorecardFromAuditEvents(events: readonly AuditEvent[]): ExecutionScorecard | null {
  const seenOrders = new Set<string>();
  const ackMsList: number[] = [];
  const slippageList: number[] = [];
  let smartFillCount = 0;
  let smartStep1Count = 0;
  let smartChaseStepsTotal = 0;

  for (const ev of events) {
    if (!ev.orderId || seenOrders.has(ev.orderId)) continue;
    const ackMs = ev.payload['timeToFirstAckMs'];
    const slippage = ev.payload['slippageVsMidSubCents'];
    const chaseSteps = ev.payload['chaseSteps'];
    const hasAck = typeof ackMs === 'number' && Number.isFinite(ackMs) && ackMs >= 0;
    const hasSlip = typeof slippage === 'number' && Number.isFinite(slippage);
    if (!hasAck && !hasSlip) continue;

    seenOrders.add(ev.orderId);
    if (hasAck) ackMsList.push(Math.round(ackMs));
    if (hasSlip) slippageList.push(Math.round(slippage));
    const style = ev.payload['executionStyle'] ?? ev.payload['orderType'];
    if (style === 'smart_chase') {
      smartFillCount += 1;
      const hops =
        typeof chaseSteps === 'number' && Number.isFinite(chaseSteps) && chaseSteps >= 0
          ? Math.trunc(chaseSteps)
          : 0;
      smartChaseStepsTotal += hops;
      if (hops === 0) smartStep1Count += 1;
    }
  }
  if (seenOrders.size === 0) return null;
  ackMsList.sort((a, b) => a - b);
  const pct = (sorted: number[], p: number): number | null => {
    if (sorted.length === 0) return null;
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]!;
  };
  return {
    sampleCount: seenOrders.size,
    smartFillCount,
    step1FillRatePct:
      smartFillCount > 0 ? Math.round((smartStep1Count / smartFillCount) * 1000) / 10 : null,
    avgChaseSteps:
      smartFillCount > 0 ? Math.round((smartChaseStepsTotal / smartFillCount) * 100) / 100 : null,
    avgSlippageVsMidSubCents:
      slippageList.length > 0
        ? Math.round(slippageList.reduce((acc, v) => acc + v, 0) / slippageList.length)
        : null,
    p50AckMs: pct(ackMsList, 0.5),
    p95AckMs: pct(ackMsList, 0.95),
  };
}

function getAuditEventTone(eventType: string): string {
  const upper = eventType.toUpperCase();
  if (
    upper.includes('NEEDS_MANUAL_INTERVENTION') ||
    upper.includes('MANUAL') ||
    upper.includes('DRIFT') ||
    upper.includes('SCHEMA') ||
    upper.includes('FAILED') ||
    upper.includes('ERROR') ||
    upper.includes('REJECT')
  ) {
    return 'text-[#DE6E62]';
  }
  if (
    upper.includes('EXPIRED') ||
    upper.includes('VOIDED') ||
    upper.includes('ABORT') ||
    upper.includes('CANCEL')
  ) {
    return 'text-[#DE8264]';
  }
  if (upper.includes('FILL')) return 'text-[#26A69A]';
  if (upper.includes('TRIGGER') || upper.includes('RISK') || upper.includes('ARM') || upper.includes('RECONCIL')) {
    return 'text-[#D4A14B]';
  }
  return 'text-[#E8EAEE]';
}

function getAuditStateBadge(ev: AuditEvent): { label: string; className: string } | null {
  const rawState = typeof ev.payload?.['state'] === 'string' ? ev.payload['state'].toUpperCase() : '';
  const combined = `${ev.eventType.toUpperCase()} ${rawState}`;

  if (combined.includes('NEEDS_MANUAL_INTERVENTION')) {
    return {
      label: 'MANUAL INTERVENTION',
      className: 'bg-[#D1594D]/20 border-[#D1594D]/50 text-[#F0B4AE]',
    };
  }
  if (combined.includes('NOT_FOUND_EXPIRED') || combined.includes('EXPIRED')) {
    return {
      label: 'EXPIRED',
      className: 'bg-[#D4A14B]/14 border-[#D4A14B]/40 text-[#E8C684]',
    };
  }
  if (combined.includes('VOIDED')) {
    return {
      label: 'VOIDED',
      className: 'bg-white/[0.08] border-white/[0.16] text-[#8F95A0]',
    };
  }
  if (combined.includes('ABORTED') || combined.includes('FAILED')) {
    return {
      label: combined.includes('ABORTED') ? 'ABORTED' : 'FAILED',
      className: 'bg-[#D1594D]/14 border-[#D1594D]/40 text-[#DE6E62]',
    };
  }
  return null;
}

function extractFillPriceSummary(payload: Record<string, unknown>): string | null {
  const avgFill = payload['averageFillPriceSubCents'];
  if (typeof avgFill === 'number' && Number.isFinite(avgFill) && avgFill > 0) {
    return `Avg Fill $${(avgFill / SUBCENTS_PER_DOLLAR).toFixed(2)}`;
  }
  const fillPx = payload['fillPriceSubCents'];
  if (typeof fillPx === 'number' && Number.isFinite(fillPx) && fillPx > 0) {
    return `Fill $${(fillPx / SUBCENTS_PER_DOLLAR).toFixed(2)}`;
  }
  const avgStr = payload['average_price'];
  if (typeof avgStr === 'string' && avgStr.trim().length > 0) {
    const n = Number(avgStr);
    if (Number.isFinite(n) && n > 0) {
      return `Avg Fill $${n.toFixed(2)}`;
    }
  }
  return null;
}

export function safeFormatAuditTime(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '—';
  const dt = new Date(tsMs);
  if (Number.isNaN(dt.getTime())) return '—';
  return formatClockTime(tsMs);
}

function safeStringifyPayload(payload: Record<string, unknown>): string {
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return '[unserializable payload]';
  }
}

/**
 * Escapes a single CSV field (RFC 4180) and neutralizes spreadsheet formula prefixes
 * (=, +, -, @, tab, CR) so exported journals open safely in Excel / Google Sheets.
 */
function csvEscapeCell(raw: unknown): string {
  const s = raw === null || raw === undefined ? '' : String(raw);
  const safe = /^[\t\r\n]|^\s*[=+\-@]/.test(s) ? `'${s}` : s;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function buildAuditEventsCsv(events: readonly AuditEvent[], privacyMode: boolean): string {
  const header = [
    'seq',
    'timestamp_iso',
    'event_type',
    'symbol',
    'action',
    'state',
    'order_id',
    'ref_id',
    'fill_price',
    'quantity',
    'detail',
  ].join(',');

  const rows = events.map((ev) => {
    const p = ev.payload ?? {};
    const tsIso =
      Number.isFinite(ev.tsMs) && ev.tsMs > 0 ? new Date(ev.tsMs).toISOString() : '';
    const symbol =
      typeof p['symbol'] === 'string'
        ? p['symbol']
        : typeof p['chainSymbol'] === 'string'
          ? p['chainSymbol']
          : typeof p['underlyingSymbol'] === 'string'
            ? p['underlyingSymbol']
            : '';
    const action = typeof p['action'] === 'string' ? p['action'] : '';
    const state = typeof p['state'] === 'string' ? p['state'] : '';
    const avgFill = p['averageFillPriceSubCents'] ?? p['fillPriceSubCents'];
    const fillPrice =
      typeof avgFill === 'number' && Number.isFinite(avgFill) && avgFill > 0
        ? (avgFill / SUBCENTS_PER_DOLLAR).toFixed(2)
        : typeof p['average_price'] === 'string'
          ? p['average_price']
          : '';
    const rawQty = p['filledQuantity'] ?? p['quantity'] ?? p['qtyClosed'];
    const qty =
      typeof rawQty === 'number' && Number.isFinite(rawQty)
        ? privacyMode
          ? PRIVACY_MASK_QTY
          : String(rawQty)
        : '';
    const rawDetail =
      typeof p['rejectReason'] === 'string'
        ? p['rejectReason']
        : typeof p['reason'] === 'string'
          ? p['reason']
          : typeof p['message'] === 'string'
            ? p['message']
            : '';
    const detail = rawDetail
      ? privacyMode
        ? redactSensitiveMessage(rawDetail)
        : rawDetail
      : '';

    return [
      ev.seq,
      tsIso,
      ev.eventType,
      symbol,
      action,
      state,
      privacyMode && ev.orderId ? PRIVACY_MASK_COMPACT : (ev.orderId ?? ''),
      privacyMode && ev.refId ? PRIVACY_MASK_COMPACT : (ev.refId ?? ''),
      fillPrice,
      qty,
      detail,
    ]
      .map(csvEscapeCell)
      .join(',');
  });

  return `${header}\n${rows.join('\n')}\n`;
}

type AuditCategoryFilter = 'all' | 'fill' | 'cancel' | 'reject';

function classifyAuditCategory(ev: AuditEvent): Exclude<AuditCategoryFilter, 'all'> | 'other' {
  const upper = ev.eventType.toUpperCase();
  const stateUpper =
    typeof ev.payload?.['state'] === 'string' ? ev.payload['state'].toUpperCase() : '';
  const combined = `${upper} ${stateUpper}`;
  if (
    combined.includes('REJECT') ||
    combined.includes('FAILED') ||
    combined.includes('ABORT')
  ) {
    return 'reject';
  }
  if (combined.includes('CANCEL')) {
    return 'cancel';
  }
  if (combined.includes('FILL')) {
    return 'fill';
  }
  return 'other';
}

export const AuditLogDrawer: React.FC<AuditDrawerProps> = ({
  open,
  onClose,
  executionScorecard,
}) => {
  const privacyMode = usePrivacyMode();
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<AuditCategoryFilter>('all');
  const [copiedSeq, setCopiedSeq] = useState<number | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const categoryFilterRef = useRef(categoryFilter);
  categoryFilterRef.current = categoryFilter;
  const copyTimerRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);

  const handleEscapeOrClose = useCallback(() => {
    if (filterRef.current.trim().length > 0 || categoryFilterRef.current !== 'all') {
      setFilter('');
      setCategoryFilter('all');
      filterInputRef.current?.focus();
      return;
    }
    onClose();
  }, [onClose]);

  useModalDialogBehavior(open, handleEscapeOrClose, filterInputRef);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyEventJson = useCallback((ev: AuditEvent) => {
    if (privacyMode || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    let serialized = '';
    try {
      serialized = JSON.stringify(ev, null, 2);
    } catch {
      return;
    }
    void navigator.clipboard
      .writeText(serialized)
      .then(() => {
        setCopiedSeq(ev.seq);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedSeq((cur) => (cur === ev.seq ? null : cur));
          copyTimerRef.current = null;
        }, 1500);
      })
      .catch(() => {});
  }, [privacyMode]);

  const loadEvents = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const list = await cockpitApi.getAuditEvents(150);
      if (seq !== loadSeqRef.current) return;
      setEvents(list);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load audit events');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadEvents();
    } else {
      loadSeqRef.current += 1;
    }
  }, [open, loadEvents]);

  const formattedEntries = useMemo(
    () =>
      events.map((ev) => {
        const payloadText = privacyMode
          ? '[Payload hidden while Privacy Mode is active — press Shift+P to reveal]'
          : safeStringifyPayload(ev.payload);
        const searchIndex = privacyMode
          ? ev.eventType.toLowerCase()
          : `${ev.eventType} ${ev.orderId ?? ''} ${ev.refId ?? ''} ${ev.correlationId} ${payloadText}`.toLowerCase();
        return {
          ev,
          category: classifyAuditCategory(ev),
          payloadText,
          searchIndex,
          stateBadge: getAuditStateBadge(ev),
          fillSummary: extractFillPriceSummary(ev.payload),
        };
      }),
    [events, privacyMode],
  );

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return formattedEntries.filter((entry) => {
      if (categoryFilter !== 'all' && entry.category !== categoryFilter) {
        return false;
      }
      if (q && !entry.searchIndex.includes(q)) {
        return false;
      }
      return true;
    });
  }, [formattedEntries, filter, categoryFilter]);

  const effectiveScorecard = useMemo(() => {
    if (executionScorecard !== undefined) {
      return executionScorecard && executionScorecard.sampleCount > 0 ? executionScorecard : null;
    }
    return deriveScorecardFromAuditEvents(events);
  }, [executionScorecard, events]);

  const sessionActivity = useMemo(() => {
    let fills = 0;
    let rejects = 0;
    let cancels = 0;
    let triggers = 0;
    const symbols = new Set<string>();
    for (const ev of events) {
      const cat = classifyAuditCategory(ev);
      if (cat === 'reject') rejects += 1;
      else if (cat === 'cancel') cancels += 1;
      else if (cat === 'fill') fills += 1;
      if (ev.eventType.toUpperCase().includes('TRIGGER')) triggers += 1;
      const sym =
        typeof ev.payload?.['symbol'] === 'string'
          ? ev.payload['symbol']
          : typeof ev.payload?.['chainSymbol'] === 'string'
            ? ev.payload['chainSymbol']
            : typeof ev.payload?.['underlyingSymbol'] === 'string'
              ? ev.payload['underlyingSymbol']
              : '';
      if (sym.trim()) symbols.add(sym.trim().toUpperCase());
    }
    return { fills, rejects, cancels, triggers, symbolCount: symbols.size };
  }, [events]);

  const handleExportCsv = useCallback(() => {
    if (filtered.length === 0) return;
    const csv = buildAuditEventsCsv(
      filtered.map((entry) => entry.ev),
      privacyMode,
    );
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 10);
    const link = document.createElement('a');
    link.href = url;
    link.download = `better-robinhood-audit-${stamp}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }, [filtered, privacyMode]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 arc-backdrop flex justify-end"
      onClick={onClose}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Execution Audit Ledger"
        className="arc-drawer w-full max-w-[520px] h-full flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-white/[0.075] bg-[#181A1E] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ScrollText className="w-4 h-4 text-[#E8EAEE]" />
            <h2 className="font-display font-bold text-sm text-[#E8EAEE]">
              Execution Audit Ledger
            </h2>
            <span className="font-mono-num text-data px-1.5 py-0.5 rounded-[4px] bg-[#202328] border border-white/[0.075] text-[#8F95A0]">
              {filtered.length}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={filtered.length === 0}
              className="arc-pressable h-7 px-2 rounded-[4px] border border-white/[0.09] hover:bg-white/[0.07] text-[#C4C9D4] hover:text-[#E8EAEE] font-mono-num text-compact inline-flex items-center gap-1 disabled:opacity-40"
              title={
                privacyMode
                  ? 'Export filtered audit events as CSV (quantities & sensitive fields redacted in Privacy Mode)'
                  : 'Export filtered audit events as CSV'
              }
              aria-label="Export audit trail CSV"
            >
              <Download className="w-3 h-3" />
              <span>CSV</span>
            </button>
            <button
              type="button"
              onClick={() => void loadEvents()}
              disabled={loading}
              className="arc-pressable p-1.5 rounded-[4px] hover:bg-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE] disabled:opacity-50"
              title="Reload audit trail"
              aria-label="Reload audit trail"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'motion-safe:animate-spin text-[#E8EAEE]' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="arc-pressable p-1.5 rounded-[4px] hover:bg-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE]"
              aria-label="Close audit drawer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="px-4 py-2.5 border-b border-white/[0.075] space-y-2">
          {events.length > 0 && (
            <div className="grid grid-cols-4 gap-1.5 rounded-[6px] bg-[#181A1E]/75 border border-white/[0.06] px-1.5 py-1 font-mono-num text-compact">
              <button
                type="button"
                aria-pressed={categoryFilter === 'fill'}
                onClick={() => setCategoryFilter((cur) => (cur === 'fill' ? 'all' : 'fill'))}
                className={`px-1.5 py-0.5 rounded-[4px] text-left transition-colors ${
                  categoryFilter === 'fill'
                    ? 'bg-[#26A69A]/20 border border-[#26A69A]/45 text-[#E8EAEE]'
                    : 'border border-transparent hover:bg-white/[0.05]'
                }`}
              >
                <span className="text-[#858C98]">Fills </span>
                <strong className="text-[#33B8AB]">{sessionActivity.fills}</strong>
              </button>
              <button
                type="button"
                aria-pressed={categoryFilter === 'cancel'}
                onClick={() => setCategoryFilter((cur) => (cur === 'cancel' ? 'all' : 'cancel'))}
                className={`px-1.5 py-0.5 rounded-[4px] text-left transition-colors ${
                  categoryFilter === 'cancel'
                    ? 'bg-white/[0.12] border border-white/[0.25] text-[#E8EAEE]'
                    : 'border border-transparent hover:bg-white/[0.05]'
                }`}
              >
                <span className="text-[#858C98]">Cancels </span>
                <strong className="text-[#C4C9D4]">{sessionActivity.cancels}</strong>
              </button>
              <button
                type="button"
                aria-pressed={categoryFilter === 'reject'}
                onClick={() => setCategoryFilter((cur) => (cur === 'reject' ? 'all' : 'reject'))}
                className={`px-1.5 py-0.5 rounded-[4px] text-left transition-colors ${
                  categoryFilter === 'reject'
                    ? 'bg-[#D1594D]/22 border border-[#D1594D]/45 text-[#E8EAEE]'
                    : 'border border-transparent hover:bg-white/[0.05]'
                }`}
              >
                <span className="text-[#858C98]">Rejects </span>
                <strong className={sessionActivity.rejects > 0 ? 'text-[#DE6E62]' : 'text-[#8F95A0]'}>
                  {sessionActivity.rejects}
                </strong>
              </button>
              <div className="px-1.5 py-0.5 text-right">
                <span className="text-[#646A75]">Tickers </span>
                <strong className="text-[#E8EAEE]">{sessionActivity.symbolCount}</strong>
              </div>
            </div>
          )}
          {effectiveScorecard && effectiveScorecard.sampleCount > 0 && (
            <div
              data-testid="execution-scorecard"
              className="grid grid-cols-4 gap-1.5 rounded-[6px] bg-[#181A1E] border border-white/[0.075] px-2.5 py-2 font-mono-num"
            >
              <div>
                <div className="text-2xs uppercase tracking-wider text-[#646A75]">Step-1 Fill</div>
                <div className="text-xs font-bold text-[#33B8AB]">
                  {effectiveScorecard.step1FillRatePct !== null
                    ? `${effectiveScorecard.step1FillRatePct.toFixed(0)}%`
                    : '—'}
                </div>
              </div>
              <div>
                <div className="text-2xs uppercase tracking-wider text-[#646A75]">vs Mid</div>
                <div
                  className={`text-xs font-bold ${
                    effectiveScorecard.avgSlippageVsMidSubCents === null
                      ? 'text-[#8F95A0]'
                      : effectiveScorecard.avgSlippageVsMidSubCents <= 0
                        ? 'text-[#33B8AB]'
                        : 'text-[#D4A14B]'
                  }`}
                >
                  {effectiveScorecard.avgSlippageVsMidSubCents !== null
                    ? `${effectiveScorecard.avgSlippageVsMidSubCents > 0 ? '+' : effectiveScorecard.avgSlippageVsMidSubCents < 0 ? '-' : ''}$${(
                        Math.abs(effectiveScorecard.avgSlippageVsMidSubCents) / SUBCENTS_PER_DOLLAR
                      ).toFixed(2)}`
                    : '—'}
                </div>
              </div>
              <div>
                <div className="text-2xs uppercase tracking-wider text-[#646A75]">ACK p50/p95</div>
                <div className="text-xs font-bold text-[#E8EAEE]">
                  {effectiveScorecard.p50AckMs !== null
                    ? `${effectiveScorecard.p50AckMs}/${effectiveScorecard.p95AckMs ?? effectiveScorecard.p50AckMs}ms`
                    : '—'}
                </div>
              </div>
              <div className="text-right">
                <div className="text-2xs uppercase tracking-wider text-[#646A75]">
                  Fills ({effectiveScorecard.sampleCount})
                </div>
                <div className="text-xs font-bold text-[#C4C9D4]">
                  {effectiveScorecard.avgChaseSteps !== null
                    ? `${effectiveScorecard.avgChaseSteps.toFixed(1)} hops`
                    : `${effectiveScorecard.sampleCount}`}
                </div>
              </div>
            </div>
          )}
          <div className="relative">
            <input
              ref={filterInputRef}
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter by event type, symbol, orderId, refId…"
              aria-label="Filter audit events"
              className="w-full h-8 pl-2.5 pr-8 rounded-[4px] bg-[#202328] border border-white/[0.11] text-xs text-[#E8EAEE] placeholder:text-[#646A75] focus:border-white/[0.24]"
            />
            {filter.length > 0 && (
              <button
                type="button"
                aria-label="Clear audit filter"
                onClick={() => {
                  setFilter('');
                  filterInputRef.current?.focus();
                }}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded-[3px] text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.08] transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {errorMsg && (
          <div
            role="alert"
            className="mx-4 mt-2.5 rounded-[4px] bg-[#D1594D]/14 border border-[#D1594D]/35 px-3 py-2 text-data text-[#F0B4AE] flex items-center justify-between gap-2"
          >
            <span className="truncate">
              {privacyMode ? redactSensitiveMessage(errorMsg) : errorMsg}
            </span>
            <button
              type="button"
              onClick={() => void loadEvents()}
              className="px-2 py-0.5 rounded-[4px] bg-white/[0.08] hover:bg-white/[0.15] text-[#E8EAEE] font-mono-num text-compact shrink-0"
            >
              Retry
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto cockpit-scroll divide-y divide-white/[0.075]">
          {filtered.length === 0 ? (
            <div className="p-8 text-center text-xs text-[#646A75]">
              {loading
                ? 'Loading audit events…'
                : filter.trim() || categoryFilter !== 'all'
                  ? `No audit events match current filter${filter.trim() ? ` "${filter.trim()}"` : ''}.`
                  : 'No audit events recorded yet.'}
            </div>
          ) : (
            filtered.map(({ ev, payloadText, stateBadge, fillSummary }) => (
              <div key={ev.seq} className="px-4 py-2.5 text-xs space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                    <span
                      className={`font-mono-num text-data font-semibold ${getAuditEventTone(ev.eventType)}`}
                    >
                      #{ev.seq} · {ev.eventType}
                    </span>
                    {stateBadge && (
                      <span
                        className={`font-mono-num text-2xs font-bold px-1.5 py-px rounded-[4px] border ${stateBadge.className}`}
                      >
                        {stateBadge.label}
                      </span>
                    )}
                    {fillSummary && (
                      <span className="font-mono-num text-compact font-semibold px-1.5 py-px rounded-[4px] bg-[#26A69A]/14 border border-[#26A69A]/35 text-[#8BE0D7]">
                        {fillSummary}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={privacyMode}
                      onClick={() => handleCopyEventJson(ev)}
                      title={
                        privacyMode
                          ? 'Copy JSON disabled while Privacy Mode is active'
                          : 'Copy audit event JSON'
                      }
                      aria-label={`Copy JSON for audit event #${ev.seq}`}
                      className="px-1.5 py-0.5 rounded-[3px] border border-white/[0.08] bg-[#181A1E] hover:bg-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE] font-mono-num text-2xs inline-flex items-center gap-1 transition-colors disabled:opacity-35 disabled:cursor-not-allowed"
                    >
                      {copiedSeq === ev.seq ? (
                        <>
                          <Check className="w-2.5 h-2.5 text-[#33B8AB]" />
                          <span className="text-[#33B8AB]">Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-2.5 h-2.5" />
                          <span>JSON</span>
                        </>
                      )}
                    </button>
                    <span className="font-mono-num text-compact text-[#646A75]">
                      {safeFormatAuditTime(ev.tsMs)}
                    </span>
                  </div>
                </div>
                {(ev.orderId || ev.refId) && (
                  <div className="flex items-center gap-2 text-compact font-mono-num text-[#646A75] flex-wrap">
                    {ev.orderId && (
                      <span>ord:{privacyMode ? PRIVACY_MASK_COMPACT : ev.orderId}</span>
                    )}
                    {ev.refId && (
                      <span>ref:{privacyMode ? PRIVACY_MASK_COMPACT : ev.refId.slice(0, 12)}</span>
                    )}
                  </div>
                )}
                <pre className="text-data font-mono-num text-[#8F95A0] bg-[#181A1E] rounded-[4px] p-2.5 overflow-x-auto border border-white/[0.075]">
                  {payloadText}
                </pre>
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
};

/* ==================== Keyboard Shortcuts Modal (`?`) ==================== */

const SHORTCUT_SECTIONS: Array<{
  title: string;
  rows: Array<{ keys: string[]; desc: string }>;
}> = [
  {
    title: 'Panes & Workspaces',
    rows: [
      { keys: ['V'], desc: 'Toggle Left Pane: Option Chain ⇄ Price Ladder' },
      { keys: ['E'], desc: 'Toggle Order Blade: Options ⇄ Shares Ticket' },
      { keys: ['O', 'W', 'Q', 'H'], desc: 'Holdings Tabs: Options / Working / Equities / Activity' },
      { keys: ['Alt', '1'], desc: 'Switch Workspace: Active Desk' },
      { keys: ['Alt', '2'], desc: 'Switch Workspace: ToS Flexible Grid' },
      { keys: ['D'], desc: 'Open Execution Audit Ledger drawer' },
      { keys: ['T'], desc: 'Toggle Dark ⇄ Paper Light theme' },
      { keys: ['⌘K', '/'], desc: 'Open Command Palette & jump to any ticker' },
    ],
  },
  {
    title: 'Charts & Chain',
    rows: [
      {
        keys: ['1', '–', '9'],
        desc: 'Switch active chart timeframe (30s, 1m, 5m, 15m, 30m, 1h, 4h, 1d, 1w)',
      },
      { keys: ['0'], desc: 'Jump to nearest 0DTE / shortest expiration' },
      { keys: ['↑', '↓'], desc: 'Step highlighted strike row up / down' },
      { keys: ['Alt', '←/→'], desc: 'Previous / next expiration pill' },
    ],
  },
  {
    title: 'Order Execution',
    rows: [
      { keys: ['C', 'P'], desc: 'Flip active Quick Ticket contract to Call / Put' },
      { keys: ['S', 'L', 'K'], desc: 'Order execution mode: Smart Chase / Limit / Market' },
      { keys: ['B', 'M', 'A'], desc: 'Snapshot live BID / MID / ASK into Quick Ticket' },
      { keys: ['-', '='], desc: 'Step limit price down / up by 1 valid min_tick' },
      { keys: ['[', ']'], desc: 'Decrease / increase contract quantity by 1' },
      { keys: ['Hold 160ms'], desc: 'ARMED tactile dispatch (early release cancels cleanly)' },
      { keys: ['⌘/Ctrl', '↵'], desc: 'Submit Quick Order Ticket (250ms anti-bounce)' },
    ],
  },
  {
    title: 'Safety & Tools',
    rows: [
      { keys: ['Shift', 'X'], desc: 'CANCEL ALL working option & share orders immediately' },
      { keys: ['Shift', 'P'], desc: 'Toggle Privacy Mode (mask balances, P&L, sizes & IDs)' },
      { keys: ['R'], desc: 'Force telemetry snapshot refresh' },
      { keys: ['Shift', 'Click Chart'], desc: 'Pick chart price level to arm ⚡ Underlying Trigger' },
      { keys: ['?'], desc: 'Open this Keyboard Shortcuts guide' },
      { keys: ['Esc'], desc: 'Cancel any inline confirm / close modals (always active)' },
    ],
  },
];

export const ShortcutsModal: React.FC<{ open: boolean; onClose: () => void }> = ({
  open,
  onClose,
}) => {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalDialogBehavior(open, onClose, dialogRef);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 arc-backdrop flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Better Robinhood Keyboard Shortcuts"
        className="arc-modal w-full max-w-[560px] rounded-[8px] overflow-hidden focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-white/[0.075] bg-[#181A1E] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Keyboard className="w-4 h-4 text-[#26A69A]" />
            <h2 className="font-display font-bold text-sm text-[#E8EAEE]">
              Better Robinhood Keyboard Shortcuts
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-[4px] hover:bg-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors"
            aria-label="Close shortcuts"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-4 bg-[#141517] space-y-4 text-xs max-h-[76vh] overflow-y-auto cockpit-scroll">
          {SHORTCUT_SECTIONS.map((sec) => (
            <div key={sec.title}>
              <div className="text-2xs font-mono-num font-bold uppercase tracking-[0.14em] text-[#26A69A] mb-1.5">
                {sec.title}
              </div>
              <div className="divide-y divide-white/[0.06] border border-white/[0.06] rounded-[5px] bg-[#111214]/60 px-2.5">
                {sec.rows.map((row) => (
                  <div key={row.desc} className="py-1.5 flex items-center justify-between gap-3">
                    <span className="text-[#C7CCD6]">{row.desc}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      {row.keys.map((k) => (
                        <kbd key={k} className="kbd-cap">
                          {k}
                        </kbd>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div className="px-4 py-2 border-t border-white/[0.075] bg-[#111214] flex items-center justify-between text-compact text-[#7D8492]">
          <span>Single-key shortcuts pause automatically while typing in inputs or modals.</span>
          <span className="font-mono-num shrink-0">Press <kbd className="kbd-cap">?</kbd> anytime</span>
        </div>
      </div>
    </div>
  );
};

export const ShortcutsHelpModal = ShortcutsModal;
