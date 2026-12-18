import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  actionToSideEffect,
  OrderFlattenRequestSchema,
  OrderSubmitRequestSchema,
  OrderWalkRequestSchema,
  SingleLegOrderIntentSchema,
} from '@better-robinhood/shared';
import { z } from 'zod';
import type { EntitlementManager } from '../../auth/entitlementManager.js';
import type { ExecutionEngine } from '../../execution/executionEngine.js';
import type { TriggerEngine } from '../../execution/triggerEngine.js';
import type { SqliteLedger } from '../../ledger/sqliteLedger.js';

export interface RegisterOrderRoutesDeps {
  ledger: SqliteLedger;
  entitlementManager?: EntitlementManager;
  executionEngine: ExecutionEngine;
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

  app.post('/api/v1/orders/cancel', async (req, reply) => {
    try {
      entitlementManager?.assertAuthenticatedSessionAllowed();
      const body = z.object({ brokerOrderId: z.string().min(1) }).parse(req.body);
      const res = await executionEngine.cancelOrder(body.brokerOrderId);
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
        const res = await executionEngine.cancelOrder(brokerOrderId);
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
      const res = await executionEngine.cancelAllOrders(
        body.accountNumber ?? activeAccountNumber ?? undefined,
      );
      return reply.code(200).send({
        ok: res.failedIds.length === 0,
        cancelledCount: res.cancelledIds.length,
        failedCount: res.failedIds.length,
        cancelledIds: res.cancelledIds,
        failedIds: res.failedIds,
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.post('/api/v1/orders/walk', async (req, reply) => {
    try {
      entitlementManager?.assertAuthenticatedSessionAllowed();
      const parsed = OrderWalkRequestSchema.parse(req.body);
      const res = await executionEngine.walkOrder(parsed);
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
