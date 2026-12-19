import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  actionToSideEffect,
  EquityFlattenRequestSchema,
  EquityOrderIntentSchema,
  EquityOrderSubmitRequestSchema,
  EquityOrderWalkRequestSchema,
  MultiLegOrderSubmitRequestSchema,
  OrderFlattenRequestSchema,
  OrderSubmitRequestSchema,
  OrderWalkRequestSchema,
  SingleLegOrderIntentSchema,
} from '@better-robinhood/shared';
import { z } from 'zod';
import type { EntitlementManager } from '../../auth/entitlementManager.js';
import type { EquityExecutionEngine } from '../../execution/equityExecutionEngine.js';
import type { ExecutionEngine } from '../../execution/executionEngine.js';
import type { TriggerEngine } from '../../execution/triggerEngine.js';
import type { SqliteLedger } from '../../ledger/sqliteLedger.js';

export interface RegisterOrderRoutesDeps {
  ledger: SqliteLedger;
  entitlementManager?: EntitlementManager;
  executionEngine: ExecutionEngine;
  equityExecutionEngine?: EquityExecutionEngine;
  triggerEngine: TriggerEngine;
  safeOptionIdRe: RegExp;
  getActiveAccountNumber: () => string | null;
  sendDomainError: (reply: FastifyReply, err: unknown) => FastifyReply;
}

export function registerOrderRoutes(
  app: FastifyInstance,
  deps: RegisterOrderRoutesDeps,
): void {
  const {
    ledger,
    entitlementManager,
    executionEngine,
    equityExecutionEngine,
    triggerEngine,
    safeOptionIdRe,
    getActiveAccountNumber,
    sendDomainError,
  } = deps;

  app.post('/api/v1/orders/preview', async (req, reply) => {
    try {
      entitlementManager?.assertAuthenticatedSessionAllowed();
      const rawBody = req.body as Record<string, unknown>;
      const intentRaw =
        rawBody && typeof rawBody === 'object' && 'intent' in rawBody
          ? rawBody['intent']
          : rawBody;
      const intent = SingleLegOrderIntentSchema.parse(intentRaw);
      const activeAccountNumber = getActiveAccountNumber();
      if (activeAccountNumber && intent.accountNumber !== activeAccountNumber) {
        return reply.code(409).send({
          error: `Request account (${intent.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
          code: 'ACCOUNT_MISMATCH',
        });
      }
      const res = await executionEngine.previewOrder(intent);
      return reply.code(200).send(res);
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  const handleOrderSubmit = async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const parsed = OrderSubmitRequestSchema.parse(req.body);
      const { positionEffect } = actionToSideEffect(parsed.intent.action);
      entitlementManager?.assertOrderAllowed(positionEffect);
      const activeAccountNumber = getActiveAccountNumber();
      if (activeAccountNumber && parsed.intent.accountNumber !== activeAccountNumber) {
        return reply.code(409).send({
          error: `Order account (${parsed.intent.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
          code: 'ACCOUNT_MISMATCH',
        });
      }
      const res = await executionEngine.submitOrder(parsed);
      return reply.code(res.idempotentReplay ? 200 : 201).send({
        ok: true,
        order: res.order,
        evaluation: res.evaluation,
        idempotentReplay: res.idempotentReplay,
        latencyMs: res.latencyMs,
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  };

  app.post('/api/v1/orders/submit', handleOrderSubmit);
  app.post('/api/v1/orders', handleOrderSubmit);

  const handleMultiLegOrderSubmit = async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const rawBody = req.body as Record<string, unknown> | null;
      const normalizedBody =
        rawBody && typeof rawBody === 'object' && 'intent' in rawBody
          ? rawBody
          : {
              refId:
                rawBody && typeof rawBody['refId'] === 'string' && rawBody['refId'].length > 0
                  ? rawBody['refId']
                  : randomUUID(),
              intent: rawBody,
            };
      const parsed = MultiLegOrderSubmitRequestSchema.parse(normalizedBody);
      const hasOpeningLeg = parsed.intent.legs.some(
        (leg) => actionToSideEffect(leg.action).positionEffect === 'open',
      );
      entitlementManager?.assertOrderAllowed(hasOpeningLeg ? 'open' : 'close');
      const activeAccountNumber = getActiveAccountNumber();
      if (activeAccountNumber && parsed.intent.accountNumber !== activeAccountNumber) {
        return reply.code(409).send({
          error: `Order account (${parsed.intent.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
          code: 'ACCOUNT_MISMATCH',
        });
      }
      const res = await executionEngine.submitMultiLegOrder(parsed);
      return reply.code(res.idempotentReplay ? 200 : 201).send({
        ok: true,
        order: res.order,
        brokerOrder: res.brokerOrder,
        evaluation: res.evaluation,
        idempotentReplay: res.idempotentReplay,
        latencyMs: res.latencyMs,
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  };

  app.post('/api/orders/multi-leg', handleMultiLegOrderSubmit);
  app.post('/api/v1/orders/multi-leg', handleMultiLegOrderSubmit);

  app.post('/api/v1/orders/cancel', async (req, reply) => {
    try {
      entitlementManager?.assertAuthenticatedSessionAllowed();
      const body = z.object({ brokerOrderId: z.string().min(1) }).parse(req.body);
      const res = await executionEngine.cancelOrder(body.brokerOrderId, {
        enforceAccountNumber: getActiveAccountNumber() ?? undefined,
      });
      return reply.code(200).send({ ok: true, ...res });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.post<{ Params: { brokerOrderId: string } }>(
    '/api/v1/orders/:brokerOrderId/cancel',
    async (req, reply) => {
      try {
        entitlementManager?.assertAuthenticatedSessionAllowed();
        const brokerOrderId = req.params.brokerOrderId;
        if (!brokerOrderId) {
          return reply.code(400).send({ error: 'Missing brokerOrderId', code: 'VALIDATION_ERROR' });
        }
        const res = await executionEngine.cancelOrder(brokerOrderId, {
          enforceAccountNumber: getActiveAccountNumber() ?? undefined,
        });
        return reply.code(200).send({ ok: true, ...res });
      } catch (err) {
        return sendDomainError(reply, err);
      }
    },
  );

  app.post('/api/v1/orders/cancel-all', async (req, reply) => {
    try {
      entitlementManager?.assertAuthenticatedSessionAllowed();
      const body = z
        .object({ accountNumber: z.string().min(1).max(64).optional() })
        .parse(req.body ?? {});
      const activeAccountNumber = getActiveAccountNumber();
      if (body.accountNumber && activeAccountNumber && body.accountNumber !== activeAccountNumber) {
        return reply.code(409).send({
          error: `Cancel-all account (${body.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
          code: 'ACCOUNT_MISMATCH',
        });
      }
      const targetAcct = body.accountNumber ?? activeAccountNumber ?? undefined;
      const [optRes, eqRes] = await Promise.all([
        executionEngine.cancelAllOrders(targetAcct),
        equityExecutionEngine
          ? equityExecutionEngine.cancelAllEquityOrders(targetAcct)
          : Promise.resolve({ cancelledIds: [] as string[], failedIds: [] as string[] }),
      ]);
      const cancelledIds = [...optRes.cancelledIds, ...eqRes.cancelledIds];
      const failedIds = [...optRes.failedIds, ...eqRes.failedIds];
      return reply.code(200).send({
        ok: failedIds.length === 0,
        cancelledCount: cancelledIds.length,
        failedCount: failedIds.length,
        cancelledIds,
        failedIds,
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.post('/api/v1/orders/walk', async (req, reply) => {
    try {
      entitlementManager?.assertAuthenticatedSessionAllowed();
      const parsed = OrderWalkRequestSchema.parse(req.body);
      const res = await executionEngine.walkOrder(parsed, {
        enforceAccountNumber: getActiveAccountNumber() ?? undefined,
      });
      return reply.code(200).send({ ok: !res.aborted, ...res });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.post('/api/v1/orders/flatten', async (req, reply) => {
    try {
      entitlementManager?.assertAuthenticatedSessionAllowed();
      const parsed = OrderFlattenRequestSchema.parse(req.body);
      const activeAccountNumber = getActiveAccountNumber();
      if (activeAccountNumber && parsed.accountNumber !== activeAccountNumber) {
        return reply.code(409).send({
          error: `Flatten account (${parsed.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
          code: 'ACCOUNT_MISMATCH',
        });
      }
      let postFlattenCancelledTriggers = 0;
      const res = await executionEngine.flattenPosition(parsed, {
        onBeforeCancelOrders: !parsed.maxQuantity
          ? () =>
              triggerEngine.cancelTriggersForContract(parsed.accountNumber, parsed.optionId, false)
                .length
          : undefined,
      });
      const orderState = res.order?.state;
      const orderFailed =
        orderState === 'REJECTED' ||
        orderState === 'GUARD_REJECTED' ||
        orderState === 'NOT_FOUND_EXPIRED' ||
        orderState === 'NEEDS_MANUAL_INTERVENTION' ||
        (orderState === 'CANCELLED' && (res.order?.filledQuantity ?? 0) === 0);
      const statusCode = res.haltedForManual ? 409 : orderFailed ? 422 : 200;
      const ok = !res.haltedForManual && !orderFailed;
      if (ok && !parsed.maxQuantity) {
        // Belt-and-suspenders sweep: disarm any armed/pre-order triggers on this contract (covers alreadyFlat or mid-flight arms)
        postFlattenCancelledTriggers = triggerEngine.cancelTriggersForContract(
          parsed.accountNumber,
          parsed.optionId,
          false,
        ).length;
      }
      const totalCancelledTriggers =
        (res.cancelledTriggersCount ?? 0) + postFlattenCancelledTriggers;
      const responsePayload =
        totalCancelledTriggers > 0
          ? { ...res, cancelledTriggersCount: totalCancelledTriggers }
          : res;
      const rawErrorMsg = ok
        ? undefined
        : (res.reason ??
          res.order?.rejectReason ??
          (res.haltedForManual
            ? 'Flatten halted for manual verification'
            : orderState
              ? `Flatten order ended in ${orderState}`
              : 'Flatten did not complete'));
      const errorMsg =
        rawErrorMsg && totalCancelledTriggers > 0 && !/disarmed/i.test(rawErrorMsg)
          ? `${rawErrorMsg} Note: ${totalCancelledTriggers} armed ${
              totalCancelledTriggers === 1 ? 'trigger was' : 'triggers were'
            } disarmed — re-arm TP/SL if still open.`
          : rawErrorMsg;
      return reply
        .code(statusCode)
        .send(
          errorMsg
            ? { ok, error: errorMsg, ...responsePayload }
            : { ok, ...responsePayload },
        );
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.post('/api/v1/orders/unlock', async (req, reply) => {
    try {
      const body = z
        .object({
          optionId: z.string().trim().regex(safeOptionIdRe, 'Invalid optionId format'),
          reason: z.string().max(500).optional(),
          orderId: z.string().min(1).max(128).optional(),
        })
        .parse(req.body);
      const unlockedOrders = executionEngine.forceUnlockContract(
        body.optionId,
        body.reason ?? 'Operator verified broker state',
        body.orderId,
        getActiveAccountNumber() ?? undefined,
      );
      return reply
        .code(200)
        .send({ ok: true, unlockedCount: unlockedOrders.length, unlockedOrders });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Equity (Shares) Order Routes
  // -------------------------------------------------------------------------

  if (equityExecutionEngine) {
    app.post('/api/v1/equity-orders/preview', async (req, reply) => {
      try {
        entitlementManager?.assertAuthenticatedSessionAllowed();
        const rawBody = req.body as Record<string, unknown>;
        const intentRaw =
          rawBody && typeof rawBody === 'object' && 'intent' in rawBody
            ? rawBody['intent']
            : rawBody;
        const intent = EquityOrderIntentSchema.parse(intentRaw);
        const activeAccountNumber = getActiveAccountNumber();
        if (activeAccountNumber && intent.accountNumber !== activeAccountNumber) {
          return reply.code(409).send({
            error: `Request account (${intent.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
            code: 'ACCOUNT_MISMATCH',
          });
        }
        const res = await equityExecutionEngine.previewEquityOrder(intent);
        return reply.code(200).send(res);
      } catch (err) {
        return sendDomainError(reply, err);
      }
    });

    const handleEquitySubmit = async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const parsed = EquityOrderSubmitRequestSchema.parse(req.body);
        // Exit-Only Recovery Mode: Buy = open (blocked when lapsed), Sell = close (always allowed)
        entitlementManager?.assertOrderAllowed(parsed.intent.side === 'buy' ? 'open' : 'close');
        const activeAccountNumber = getActiveAccountNumber();
        if (activeAccountNumber && parsed.intent.accountNumber !== activeAccountNumber) {
          return reply.code(409).send({
            error: `Order account (${parsed.intent.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
            code: 'ACCOUNT_MISMATCH',
          });
        }
        const res = await equityExecutionEngine.submitEquityOrder(parsed);
        return reply.code(res.idempotentReplay ? 200 : 201).send({
          ok: true,
          order: res.order,
          brokerOrder: res.brokerOrder,
          evaluation: res.evaluation,
          idempotentReplay: res.idempotentReplay,
          latencyMs: res.latencyMs,
        });
      } catch (err) {
        return sendDomainError(reply, err);
      }
    };

    app.post('/api/v1/equity-orders/submit', handleEquitySubmit);
    app.post('/api/v1/equity-orders', handleEquitySubmit);

    app.post('/api/v1/equity-orders/cancel', async (req, reply) => {
      try {
        entitlementManager?.assertAuthenticatedSessionAllowed();
        const body = z.object({ brokerOrderId: z.string().min(1) }).parse(req.body);
        const res = await equityExecutionEngine.cancelEquityOrder(
          body.brokerOrderId,
          getActiveAccountNumber() ?? undefined,
          true,
        );
        return reply.code(200).send({ ok: true, ...res });
      } catch (err) {
        return sendDomainError(reply, err);
      }
    });

    app.post('/api/v1/equity-orders/walk', async (req, reply) => {
      try {
        entitlementManager?.assertAuthenticatedSessionAllowed();
        const parsed = EquityOrderWalkRequestSchema.parse(req.body);
        const res = await equityExecutionEngine.walkEquityOrder(
          parsed,
          getActiveAccountNumber() ?? undefined,
        );
        return reply.code(200).send({ ok: !res.aborted, ...res });
      } catch (err) {
        return sendDomainError(reply, err);
      }
    });

    app.post('/api/v1/equity-orders/flatten', async (req, reply) => {
      try {
        entitlementManager?.assertAuthenticatedSessionAllowed();
        const parsed = EquityFlattenRequestSchema.parse(req.body);
        const activeAccountNumber = getActiveAccountNumber();
        if (activeAccountNumber && parsed.accountNumber !== activeAccountNumber) {
          return reply.code(409).send({
            error: `Flatten account (${parsed.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
            code: 'ACCOUNT_MISMATCH',
          });
        }
        const eqKey = `eq:${parsed.symbol}`;
        const res = await equityExecutionEngine.flattenEquityPosition(parsed);
        // Only disarm protective equity triggers AFTER flatten succeeds (matching option flatten failure checks)
        let cancelledTriggersCount = 0;
        const eqState = res.order.state;
        const eqFailed =
          eqState === 'REJECTED' ||
          eqState === 'GUARD_REJECTED' ||
          eqState === 'NOT_FOUND_EXPIRED' ||
          eqState === 'NEEDS_MANUAL_INTERVENTION' ||
          (eqState === 'CANCELLED' && (res.order.filledQuantity ?? 0) === 0);
        if (!parsed.maxQuantity && !eqFailed) {
          cancelledTriggersCount = triggerEngine.cancelTriggersForContract(
            parsed.accountNumber,
            eqKey,
            false,
          ).length;
        }
        return reply.code(200).send({ ok: !eqFailed, ...res, cancelledTriggersCount });
      } catch (err) {
        return sendDomainError(reply, err);
      }
    });

    app.post('/api/v1/equity-orders/unlock', async (req, reply) => {
      try {
        const body = z.object({ symbol: z.string().min(1).max(16) }).parse(req.body);
        const acct = getActiveAccountNumber();
        if (!acct) {
          return reply.code(400).send({ error: 'No active account', code: 'NO_ACCOUNT' });
        }
        const unlockedCount = equityExecutionEngine.unlockSymbol(body.symbol, acct);
        return reply.code(200).send({ ok: true, unlockedCount });
      } catch (err) {
        return sendDomainError(reply, err);
      }
    });
  }

  app.get('/api/v1/audit', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const rawLimit = q['limit'] !== undefined ? Number(q['limit']) : 120;
    const rawOffset = q['offset'] !== undefined ? Number(q['offset']) : 0;
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(500, Math.floor(rawLimit)))
      : 120;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    const events = ledger.listAuditEvents(limit, offset);
    return reply.code(200).send({ events });
  });
}
