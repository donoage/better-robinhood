/**
 * Translates raw Robinhood MCP / broker / guardrail rejection strings into concise,
 * actionable trader copy without hiding underlying details when no known pattern matches.
 */
export function formatActionableError(raw: string): string {
  const msg = raw.trim();
  if (!msg) return msg;

  if (/trade approval|manual approval|approval required|confirm in robinhood/i.test(msg)) {
    return `${msg} — Tip: Turn Trade Approvals OFF in Robinhood → Agentic Settings for instant routing.`;
  }
  if (/pre-?market.*market order|extended[- ]hours.*market order|market orders?.*(?:disabled|blocked).*hours/i.test(msg)) {
    return `${msg} — Switch execution mode to SMART or Limit outside 9:30–16:15 ET.`;
  }
  if (/agentic.*disabled|agentic_allowed|primary account.*read[- ]only/i.test(msg)) {
    return `${msg} — Switch to your Agentic account in the top-left account menu.`;
  }
  if (
    /(?:\bAUTH_REQUIRED\b|\b(?:http|status)\s*401\b|\(401\)|\b401\s+unauthorized\b|\boauth\b.*expired|\btoken\b.*expired)/i.test(
      msg,
    )
  ) {
    return 'Robinhood session expired — open Tools → Setup Guide to reconnect locally.';
  }
  if (/quotes?\s+(?:(?:is|are)\s+)?frozen|\bQUOTE_FROZEN\b/i.test(msg)) {
    return 'Market quotes are frozen — press R to refresh telemetry before routing orders.';
  }
  return msg;
}
