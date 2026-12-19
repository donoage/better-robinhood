import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CreatePriceTriggerRequestSchema,
  resolveIndexQuoteSymbol,
  UpdatePriceTriggerRequestSchema,
  type OptionContractQuote,
  type OptionPosition,
} from '@better-robinhood/shared';
import type { EntitlementManager } from '../../auth/entitlementManager.js';
import type { Clock } from '../../clock.js';
import type { TriggerEngine } from '../../execution/triggerEngine.js';
import type { SqliteLedger } from '../../ledger/sqliteLedger.js';
import type { EquityQuoteInfo, OfficialRobinhoodMcpClient, OptionInstrumentInfo } from '../../mcp/officialMcpClient.js';
import { RequestLane } from '../../mcp/rateGovernor.js';

export interface RegisterTriggerRoutesDeps {
  ledger: SqliteLedger;
  clock: Clock;
  entitlementManager?: EntitlementManager;
  triggerEngine: TriggerEngine;
  mcpClient: OfficialRobinhoodMcpClient;
  instrumentCache: Map<string, OptionInstrumentInfo>;
  underlyingQuotesCache: Map<string, number>;
  underlyingQuoteAsOfCache: Map<string, number>;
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
    clock,
    entitlementManager,
    triggerEngine,
    mcpClient,
    instrumentCache,
    underlyingQuotesCache,
    underlyingQuoteAsOfCache,
    maxArmedTriggersPerAccount,
    getActiveAccountNumber,
    getOptionPositions,
    getQuote,
    upsertQuoteRaceSafe,
    ensurePositionInstruments,
    recordEquityQuotes,
    sendDomainError,
  } = deps;

  const extractOptionQuotePrice = (q: OptionContractQuote | null | undefined): number => {
    if (!q || q.overnightStaleRth) return 0;
    if (q.markSubCents > 0) return q.markSubCents;
    if (q.bidSubCents > 0 && q.askSubCents > 0) {
      return Math.round((q.bidSubCents + q.askSubCents) / 2);
    }
    if (q.lastTradeSubCents > 0) return q.lastTradeSubCents;
    if (q.askSubCents > 0) return q.askSubCents;
    if (q.bidSubCents > 0) return q.bidSubCents;
    return 0;
  };

  const getFreshCachedUnderlying = (
    symbol: string,
    nowMs: number,
    maxAgeMs: number,
  ): number | null => {
    const upper = symbol.trim().toUpperCase();
    if (!upper) return null;
    const canon = resolveIndexQuoteSymbol(upper);
    const keys = upper === canon ? [upper] : [upper, canon];
    for (const key of keys) {
      const px = underlyingQuotesCache.get(key);
      const asOf = underlyingQuoteAsOfCache.get(key);
      if (px !== undefined && px > 0 && asOf !== undefined && nowMs - asOf <= maxAgeMs) {
        return px;
      }
    }
    return null;
  };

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
      const policy = ledger.getRiskPolicy();
      const nowMs = clock.now();
      const isEquityTrigger =
        parsed.assetClass === 'equity' || Boolean(parsed.optionId?.toLowerCase().startsWith('eq:'));
      const resolvedOptionId = isEquityTrigger
        ? `eq:${(parsed.symbol ?? parsed.optionId?.replace(/^eq:/i, '') ?? '').trim().toUpperCase()}`
        : (parsed.optionId ?? '');
      if (!resolvedOptionId || resolvedOptionId === 'eq:') {
        return reply.code(400).send({
          error: 'Either optionId or symbol is required to create a trigger',
          code: 'VALIDATION_ERROR',
        });
      }
      const normalizedParsed = {
        ...parsed,
        assetClass: isEquityTrigger ? ('equity' as const) : ('option' as const),
        optionId: resolvedOptionId,
      };
      const optionPositions = getOptionPositions();
      const pos = isEquityTrigger
        ? undefined
        : optionPositions.find(
            (p) => p.optionId === resolvedOptionId && p.accountNumber === parsed.accountNumber,
          );
      const needsOptionQuote =
        !isEquityTrigger &&
        (parsed.priceBasis === 'OPTION_MARK' ||
          parsed.triggerRole === 'ENTRY_BUY' ||
          parsed.triggerRole === 'ENTRY_SELL');
      const cachedQuote = isEquityTrigger ? null : getQuote(resolvedOptionId);
      const cachedOptionPrice = extractOptionQuotePrice(cachedQuote);
      const quoteMissingOrStale =
        !cachedQuote ||
        !cachedQuote.symbol ||
        cachedQuote.symbol === 'UNKNOWN' ||
        cachedQuote.strikeSubCents <= 0 ||
        cachedOptionPrice <= 0 ||
        nowMs - cachedQuote.quoteAsOfMs > policy.staleQuoteWarningMs;
      if (
        needsOptionQuote &&
        quoteMissingOrStale &&
        mcpClient.getTransportState() === 'READY'
      ) {
        try {
          await ensurePositionInstruments([], RequestLane.INTERACTIVE, [resolvedOptionId]);
          const optQuotes = await mcpClient.getOptionQuotes(
            [resolvedOptionId],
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
      const refSymbol = isEquityTrigger
        ? resolvedOptionId.slice(3)
        : (pos?.symbol ?? getQuote(resolvedOptionId)?.symbol ?? null);
      let currentUnderlying = refSymbol
        ? getFreshCachedUnderlying(refSymbol, clock.now(), policy.staleQuoteWarningMs)
        : null;
      if (
        (isEquityTrigger || parsed.priceBasis !== 'OPTION_MARK') &&
        refSymbol &&
        currentUnderlying === null &&
        mcpClient.getTransportState() === 'READY'
      ) {
        try {
          const eqMap = await mcpClient.getEquityQuotes([refSymbol], RequestLane.INTERACTIVE);
          recordEquityQuotes(eqMap);
          const eq =
            eqMap.get(refSymbol.toUpperCase()) ?? eqMap.get(resolveIndexQuoteSymbol(refSymbol));
          if (eq && eq.lastPriceSubCents > 0) {
            currentUnderlying = eq.lastPriceSubCents;
          }
        } catch {
          // Proceed with null reference if live fetch fails; TriggerEngine validates required reference
        }
      }
      const created = triggerEngine.createTriggers(normalizedParsed, getOptionPositions(), currentUnderlying);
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
        const policy = ledger.getRiskPolicy();
        const nowMs = clock.now();
        if (existing.priceBasis === 'OPTION_MARK') {
          let q = getQuote(existing.optionId);
          let qPx = extractOptionQuotePrice(q);
          const qFresh = Boolean(
            q && qPx > 0 && nowMs - q.quoteAsOfMs <= policy.staleQuoteWarningMs,
          );
          if (!qFresh && mcpClient.getTransportState() === 'READY') {
            try {
              const optQuotes = await mcpClient.getOptionQuotes(
                [existing.optionId],
                RequestLane.INTERACTIVE,
                instrumentCache,
              );
              for (const fetched of optQuotes.values()) {
                upsertQuoteRaceSafe(fetched);
              }
              q = getQuote(existing.optionId);
              qPx = extractOptionQuotePrice(q);
            } catch {
              // Best-effort live refresh before move validation
            }
          }
          const checkNowMs = clock.now();
          if (q && qPx > 0 && checkNowMs - q.quoteAsOfMs <= policy.staleQuoteWarningMs) {
            currentRef = qPx;
          } else {
            const p = getOptionPositions().find(
              (x) => x.optionId === existing.optionId && x.accountNumber === existing.accountNumber,
            );
            if (
              p &&
              !p.overnightStaleRth &&
              p.markSubCents > 0 &&
              checkNowMs - p.quoteAsOfMs <= policy.staleQuoteWarningMs
            ) {
              currentRef = p.markSubCents;
            }
          }
        } else {
          currentRef = getFreshCachedUnderlying(
            existing.underlyingSymbol,
            nowMs,
            policy.staleQuoteWarningMs,
          );
          if (currentRef === null && mcpClient.getTransportState() === 'READY') {
            try {
              const eqMap = await mcpClient.getEquityQuotes(
                [existing.underlyingSymbol],
                RequestLane.INTERACTIVE,
              );
              recordEquityQuotes(eqMap);
              const eq =
                eqMap.get(existing.underlyingSymbol.toUpperCase()) ??
                eqMap.get(resolveIndexQuoteSymbol(existing.underlyingSymbol));
              if (eq && eq.lastPriceSubCents > 0) {
                currentRef = eq.lastPriceSubCents;
              }
            } catch {
              // Best-effort live refresh before move validation
            }
          }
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
