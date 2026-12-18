import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { resolveIndexQuoteSymbol } from '@better-robinhood/shared';
import { z } from 'zod';
import { AuthRequiredError } from '../../auth/oauthManager.js';
import { AbortError } from '../../clock.js';
import type { SqliteLedger } from '../../ledger/sqliteLedger.js';
import {
  isConfirmedUnknownSymbolError,
  McpSchemaMismatchError,
  McpToolError,
  type EquityQuoteInfo,
  type OfficialRobinhoodMcpClient,
} from '../../mcp/officialMcpClient.js';
import { RateLimitError, RequestLane } from '../../mcp/rateGovernor.js';
import type { PgSettingsStore } from '../../storage/pgSettingsStore.js';

export interface RegisterWatchlistRoutesDeps {
  ledger: SqliteLedger;
  pgStore: PgSettingsStore;
  mcpClient: OfficialRobinhoodMcpClient;
  clock: { now(): number };
  shutdownSignal: AbortSignal;
  defaultWatchlistSymbols: readonly string[];
  validSymbolRe: RegExp;
  safeOptionIdRe: RegExp;
  initPersistence: () => Promise<unknown>;
  getMergedWatchlistSymbols: () => string[];
  recordEquityQuotes: (quotes: Map<string, EquityQuoteInfo>) => void;
  broadcastSnapshot: () => void;
  getOptionWatchlistIds: () => string[];
  setOptionWatchlistIds: (next: string[]) => void;
  bumpWatchlistsEpochAndResetPoll: () => void;
  sendDomainError: (reply: FastifyReply, err: unknown) => FastifyReply;
}

export function registerWatchlistRoutes(
  app: FastifyInstance,
  deps: RegisterWatchlistRoutesDeps,
): void {
  const {
    ledger,
    pgStore,
    mcpClient,
    clock,
    shutdownSignal,
    defaultWatchlistSymbols,
    validSymbolRe,
    safeOptionIdRe,
    initPersistence,
    getMergedWatchlistSymbols,
    recordEquityQuotes,
    broadcastSnapshot,
    getOptionWatchlistIds,
    setOptionWatchlistIds,
    bumpWatchlistsEpochAndResetPoll,
    sendDomainError,
  } = deps;

  app.post('/api/v1/watchlist/symbols', async (req, reply) => {
    try {
      await initPersistence();
      const body = z
        .object({
          symbol: z
            .string()
            .trim()
            .transform((s) => s.toUpperCase())
            .refine((s) => validSymbolRe.test(s), 'Invalid ticker symbol'),
        })
        .parse(req.body);
      const sym = body.symbol;
      const getUserOwnedWatchlistCount = (): { list: string[]; hasSym: boolean } => {
        const ov = ledger.getWatchlistOverrides();
        const removedSet = new Set(ov.removed.map((s) => s.trim().toUpperCase()));
        const owned: string[] = [];
        const seen = new Set<string>();
        for (const s of defaultWatchlistSymbols) {
          if (!removedSet.has(s) && !seen.has(s)) {
            seen.add(s);
            owned.push(s);
          }
        }
        for (const raw of ov.added) {
          const s = raw.trim().toUpperCase();
          if (s && !removedSet.has(s) && !seen.has(s)) {
            seen.add(s);
            owned.push(s);
          }
        }
        return { list: owned, hasSym: seen.has(sym) };
      };
      const preCheck = getUserOwnedWatchlistCount();
      if (!preCheck.hasSym && preCheck.list.length >= 32) {
        return reply.code(409).send({
          error: 'Watchlist is full (max 32 tickers). Remove one first.',
          code: 'WATCHLIST_FULL',
        });
      }
      if (mcpClient.getTransportState() !== 'READY') {
        return reply.code(503).send({
          error: 'Broker not connected — connect Robinhood before validating and adding tickers.',
          code: 'TRANSPORT_NOT_READY',
        });
      }
      const quoteSym = resolveIndexQuoteSymbol(sym);
      let eqMap: Map<string, EquityQuoteInfo>;
      try {
        eqMap = await mcpClient.getEquityQuotes(
          [quoteSym],
          RequestLane.INTERACTIVE,
          shutdownSignal,
        );
      } catch (quoteErr) {
        if (isConfirmedUnknownSymbolError(quoteErr)) {
          return reply.code(422).send({
            error: `Ticker "${sym}" not found on Robinhood`,
            code: 'UNKNOWN_SYMBOL',
          });
        }
        if (
          quoteErr instanceof AuthRequiredError ||
          quoteErr instanceof RateLimitError ||
          quoteErr instanceof AbortError ||
          quoteErr instanceof McpToolError ||
          quoteErr instanceof McpSchemaMismatchError
        ) {
          return sendDomainError(reply, quoteErr);
        }
        return reply.code(503).send({
          error: 'Unable to validate ticker with Robinhood right now',
          code: 'BROKER_UNAVAILABLE',
        });
      }
      if (!eqMap.has(sym) && !eqMap.has(quoteSym)) {
        return reply.code(422).send({
          error: `Ticker "${sym}" not found on Robinhood`,
          code: 'UNKNOWN_SYMBOL',
        });
      }
      recordEquityQuotes(eqMap);
      // Re-check cap right before persisting to guard against concurrent adds
      const postCheck = getUserOwnedWatchlistCount();
      if (!postCheck.hasSym && postCheck.list.length >= 32) {
        return reply.code(409).send({
          error: 'Watchlist is full (max 32 tickers). Remove one first.',
          code: 'WATCHLIST_FULL',
        });
      }
      const nowMs = clock.now();
      const overrides = ledger.addWatchlistSymbol(sym, nowMs);
      const watchlistSymbols = getMergedWatchlistSymbols();
      ledger.appendAuditEvent({
        tsMs: nowMs,
        eventType: 'WATCHLIST_SYMBOL_ADDED',
        correlationId: randomUUID(),
        refId: null,
        orderId: null,
        payload: { symbol: sym },
      });
      broadcastSnapshot();
      try {
        await pgStore.set('watchlist_overrides', overrides, nowMs);
      } catch (pgErr) {
        app.log.warn(
          { err: pgErr instanceof Error ? pgErr.message : String(pgErr) },
          'PostgreSQL watchlist_overrides write failed; local SQLite state remains authoritative',
        );
      }
      return reply.code(200).send({ ok: true, symbol: sym, watchlistSymbols });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.delete<{ Params: { symbol: string } }>(
    '/api/v1/watchlist/symbols/:symbol',
    async (req, reply) => {
      try {
        await initPersistence();
        const sym = (req.params.symbol ?? '').trim().toUpperCase();
        if (!sym || !validSymbolRe.test(sym)) {
          return reply
            .code(400)
            .send({ error: 'Valid ticker symbol is required', code: 'VALIDATION_ERROR' });
        }
        const nowMs = clock.now();
        const overrides = ledger.removeWatchlistSymbol(sym, nowMs);
        const watchlistSymbols = getMergedWatchlistSymbols();
        ledger.appendAuditEvent({
          tsMs: nowMs,
          eventType: 'WATCHLIST_SYMBOL_REMOVED',
          correlationId: randomUUID(),
          refId: null,
          orderId: null,
          payload: { symbol: sym },
        });
        broadcastSnapshot();
        try {
          await pgStore.set('watchlist_overrides', overrides, nowMs);
        } catch (pgErr) {
          app.log.warn(
            { err: pgErr instanceof Error ? pgErr.message : String(pgErr) },
            'PostgreSQL watchlist_overrides write failed; local SQLite state remains authoritative',
          );
        }
        return reply.code(200).send({ ok: true, symbol: sym, watchlistSymbols });
      } catch (err) {
        return sendDomainError(reply, err);
      }
    },
  );

  app.post('/api/v1/watchlist/option', async (req, reply) => {
    try {
      const body = z
        .object({
          optionId: z.string().trim().regex(safeOptionIdRe, 'Invalid optionId format'),
          positionType: z.enum(['long', 'short']).optional(),
        })
        .parse(req.body);
      const positionType = body.positionType ?? 'long';
      const added = await mcpClient.addOptionToWatchlist(
        body.optionId,
        positionType,
        RequestLane.INTERACTIVE,
      );
      if (!added) {
        return reply.code(502).send({
          ok: false,
          error: 'Failed to add option contract to Robinhood watchlist',
          code: 'WATCHLIST_UPDATE_FAILED',
        });
      }
      bumpWatchlistsEpochAndResetPoll();
      const curIds = getOptionWatchlistIds();
      const nextIds = curIds.includes(body.optionId) ? curIds : [...curIds, body.optionId];
      setOptionWatchlistIds(nextIds);
      ledger.appendAuditEvent({
        tsMs: clock.now(),
        eventType: 'OPTION_WATCHLIST_ADDED',
        correlationId: randomUUID(),
        refId: null,
        orderId: null,
        payload: { optionId: body.optionId, positionType },
      });
      broadcastSnapshot();
      return reply.code(200).send({
        ok: true,
        optionId: body.optionId,
        optionWatchlistIds: [...nextIds],
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.delete<{ Params: { optionId: string } }>(
    '/api/v1/watchlist/option/:optionId',
    async (req, reply) => {
      try {
        const optionId = req.params.optionId?.trim();
        if (!optionId || !safeOptionIdRe.test(optionId)) {
          return reply
            .code(400)
            .send({ error: 'Valid optionId is required', code: 'VALIDATION_ERROR' });
        }
        const q = (req.query ?? {}) as Record<string, unknown>;
        const positionType =
          q['positionType'] === 'short'
            ? 'short'
            : q['positionType'] === 'long'
              ? 'long'
              : (mcpClient.getOptionWatchlistPositionType(optionId) ?? 'long');
        const removed = await mcpClient.removeOptionFromWatchlist(
          optionId,
          positionType,
          RequestLane.INTERACTIVE,
        );
        if (!removed) {
          return reply.code(502).send({
            ok: false,
            error: 'Failed to remove option contract from Robinhood watchlist',
            code: 'WATCHLIST_UPDATE_FAILED',
          });
        }
        bumpWatchlistsEpochAndResetPoll();
        const nextIds = getOptionWatchlistIds().filter((id) => id !== optionId);
        setOptionWatchlistIds(nextIds);
        ledger.appendAuditEvent({
          tsMs: clock.now(),
          eventType: 'OPTION_WATCHLIST_REMOVED',
          correlationId: randomUUID(),
          refId: null,
          orderId: null,
          payload: { optionId, positionType },
        });
        broadcastSnapshot();
        return reply.code(200).send({
          ok: true,
          optionId,
          optionWatchlistIds: [...nextIds],
        });
      } catch (err) {
        return sendDomainError(reply, err);
      }
    },
  );
}
