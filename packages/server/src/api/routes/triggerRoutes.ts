import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CreatePriceTriggerRequestSchema,
  resolveIndexQuoteSymbol,
  UpdatePriceTriggerRequestSchema,
  type OptionContractQuote,
  type OptionPosition,
} from '@better-robinhood/shared';
import type { EntitlementManager } from '../../auth/entitlementManager.js';
import type { TriggerEngine } from '../../execution/triggerEngine.js';
import type { SqliteLedger } from '../../ledger/sqliteLedger.js';
import type { EquityQuoteInfo, OfficialRobinhoodMcpClient, OptionInstrumentInfo } from '../../mcp/officialMcpClient.js';
import { RequestLane } from '../../mcp/rateGovernor.js';

export interface RegisterTriggerRoutesDeps {
  ledger: SqliteLedger;
  entitlementManager?: EntitlementManager;
  triggerEngine: TriggerEngine;
  mcpClient: OfficialRobinhoodMcpClient;
  instrumentCache: Map<string, OptionInstrumentInfo>;
  underlyingQuotesCache: Map<string, number>;
  maxArmedTriggersPerAccount: number;
  getActiveAccountNumber: () => string | null;
  getOptionPositions: () => OptionPosition[];
  getQuote: (optionId: string) => OptionContractQuote | null;
  upsertQuoteRaceSafe: (q: OptionContractQuote) => OptionContractQuote;
  ensurePositionInstruments: (
    positions: OptionPosition[],
    lane: RequestLane,
    extraOptionIds?: string[],
  ) => Promise<void>;
  recordEquityQuotes: (quotes: Map<string, EquityQuoteInfo>) => void;
  sendDomainError: (reply: FastifyReply, err: unknown) => FastifyReply;
}

export function registerTriggerRoutes(
  app: FastifyInstance,
  deps: RegisterTriggerRoutesDeps,
): void {
  const {
    ledger,
    entitlementManager,
    triggerEngine,
    mcpClient,
    instrumentCache,
    underlyingQuotesCache,
    maxArmedTriggersPerAccount,
    getActiveAccountNumber,
    getOptionPositions,
    getQuote,
    upsertQuoteRaceSafe,
    ensurePositionInstruments,
    recordEquityQuotes,
    sendDomainError,
  } = deps;

  app.get('/api/v1/triggers', async (_req, reply) => {
    return reply.code(200).send({
      triggers: triggerEngine.listTriggers(100, getActiveAccountNumber()),
    });
  });

  app.post('/api/v1/triggers', async (req, reply) => {
    try {
      const parsed = CreatePriceTriggerRequestSchema.parse(req.body);
      entitlementManager?.assertTriggerCreateAllowed(parsed.triggerRole);
      const activeAccountNumber = getActiveAccountNumber();
      if (activeAccountNumber && parsed.accountNumber !== activeAccountNumber) {
        return reply.code(409).send({
          error: `Trigger account (${parsed.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
          code: 'ACCOUNT_MISMATCH',
        });
      }
      const existingArmedCount = ledger
        .findArmedPriceTriggers()
        .filter((t) => t.accountNumber === parsed.accountNumber).length;
      const hasTrailingStop =
        parsed.trailOffsetSubCents != null || parsed.trailPercentBps != null;
      const toCreateCount =
        parsed.takeProfitUnderlyingSubCents &&
        (hasTrailingStop || (!parsed.targetUnderlyingSubCents && parsed.stopLossUnderlyingSubCents))
          ? 2
          : 1;
      if (existingArmedCount + toCreateCount > maxArmedTriggersPerAccount) {
        return reply.code(422).send({
          error: `Maximum of ${maxArmedTriggersPerAccount} armed triggers per account reached`,
          code: 'MAX_TRIGGERS_REACHED',
        });
      }
      const optionPositions = getOptionPositions();
      const pos = optionPositions.find(
        (p) => p.optionId === parsed.optionId && p.accountNumber === parsed.accountNumber,
      );
      const needsOptionQuote =
        parsed.priceBasis === 'OPTION_MARK' ||
        parsed.triggerRole === 'ENTRY_BUY' ||
        parsed.triggerRole === 'ENTRY_SELL';
      const cachedQuote = getQuote(parsed.optionId);
      const quoteMissingOrUnknown =
        !cachedQuote ||
        !cachedQuote.symbol ||
        cachedQuote.symbol === 'UNKNOWN' ||
        cachedQuote.strikeSubCents <= 0;
      if (
        needsOptionQuote &&
        quoteMissingOrUnknown &&
        mcpClient.getTransportState() === 'READY'
      ) {
        try {
          await ensurePositionInstruments([], RequestLane.INTERACTIVE, [parsed.optionId]);
          const optQuotes = await mcpClient.getOptionQuotes(
            [parsed.optionId],
            RequestLane.INTERACTIVE,
            instrumentCache,
          );
          for (const q of optQuotes.values()) {
            upsertQuoteRaceSafe(q);
          }
        } catch {
          // TriggerEngine will validate quote availability and return a clean 422 if still missing
        }
      }
      const refSymbol = pos?.symbol ?? getQuote(parsed.optionId)?.symbol ?? null;
      let currentUnderlying = refSymbol
        ? (underlyingQuotesCache.get(refSymbol.toUpperCase()) ??
          underlyingQuotesCache.get(resolveIndexQuoteSymbol(refSymbol)) ??
          null)
        : null;
      if (
        parsed.priceBasis !== 'OPTION_MARK' &&
        refSymbol &&
        !currentUnderlying &&
        mcpClient.getTransportState() === 'READY'
      ) {
        const eqMap = await mcpClient.getEquityQuotes([refSymbol], RequestLane.INTERACTIVE);
        recordEquityQuotes(eqMap);
        const eq =
          eqMap.get(refSymbol.toUpperCase()) ?? eqMap.get(resolveIndexQuoteSymbol(refSymbol));
        if (eq && eq.lastPriceSubCents > 0) {
          currentUnderlying = eq.lastPriceSubCents;
        }
      }
      const created = triggerEngine.createTriggers(parsed, getOptionPositions(), currentUnderlying);
      return reply.code(201).send({ ok: true, triggers: created });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/v1/triggers/:id', async (req, reply) => {
    try {
      entitlementManager?.assertAuthenticatedSessionAllowed();
      const parsed = UpdatePriceTriggerRequestSchema.parse(req.body);
      const existing = ledger.findPriceTriggerById(req.params.id);
      if (existing) {
        entitlementManager?.assertTriggerCreateAllowed(existing.triggerRole);
      }
      const activeAccountNumber = getActiveAccountNumber();
      if (existing && activeAccountNumber && existing.accountNumber !== activeAccountNumber) {
        return reply.code(409).send({
          error: `Trigger account (${existing.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
          code: 'ACCOUNT_MISMATCH',
        });
      }
      let currentRef: number | null = null;
      if (existing) {
        if (existing.priceBasis === 'OPTION_MARK') {
          const q = getQuote(existing.optionId);
          const p = getOptionPositions().find(
            (x) => x.optionId === existing.optionId && x.accountNumber === existing.accountNumber,
          );
          if (q && q.markSubCents > 0) {
            currentRef = q.markSubCents;
          } else if (q && q.bidSubCents > 0 && q.askSubCents > 0) {
            currentRef = Math.round((q.bidSubCents + q.askSubCents) / 2);
          } else if (p && p.markSubCents > 0) {
            currentRef = p.markSubCents;
          }
        } else {
          currentRef =
            underlyingQuotesCache.get(existing.underlyingSymbol.toUpperCase()) ??
            underlyingQuotesCache.get(resolveIndexQuoteSymbol(existing.underlyingSymbol)) ??
            null;
        }
      }
      const trigger = triggerEngine.updateTriggerTarget(
        req.params.id,
        parsed.targetUnderlyingSubCents,
        parsed.allowImmediateTrigger,
        currentRef,
      );
      return reply.code(200).send({ ok: true, trigger });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  const handleCancelTrigger = async (
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    try {
      entitlementManager?.assertAuthenticatedSessionAllowed();
      const existing = ledger.findPriceTriggerById(req.params.id);
      const activeAccountNumber = getActiveAccountNumber();
      if (existing && activeAccountNumber && existing.accountNumber !== activeAccountNumber) {
        return reply.code(409).send({
          error: `Trigger account (${existing.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
          code: 'ACCOUNT_MISMATCH',
        });
      }
      const q = (req.query ?? {}) as Record<string, unknown>;
      const cancelGroup = q['cancelGroup'] === '1' || q['cancelGroup'] === 'true';
      const cancelled = triggerEngine.cancelTrigger(req.params.id, cancelGroup);
      return reply.code(200).send({ ok: true, cancelled });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  };

  app.delete<{ Params: { id: string } }>('/api/v1/triggers/:id', handleCancelTrigger);
  app.post<{ Params: { id: string } }>('/api/v1/triggers/:id/cancel', handleCancelTrigger);
}
