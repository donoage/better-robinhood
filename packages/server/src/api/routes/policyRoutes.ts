import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  resolveEffectiveRiskCaps,
  RiskPolicySchema,
  type PortfolioSummary,
  type RiskPolicy,
} from '@better-robinhood/shared';
import type { SqliteLedger } from '../../ledger/sqliteLedger.js';
import type { PgSettingsStore } from '../../storage/pgSettingsStore.js';

export interface RegisterPolicyRoutesDeps {
  ledger: SqliteLedger;
  pgStore: PgSettingsStore;
  clock: { now(): number };
  initPersistence: () => Promise<unknown>;
  getPortfolio: () => PortfolioSummary | null;
  broadcastSnapshot: () => void;
  sendDomainError: (reply: FastifyReply, err: unknown) => FastifyReply;
}

export function registerPolicyRoutes(
  app: FastifyInstance,
  deps: RegisterPolicyRoutesDeps,
): void {
  const {
    ledger,
    pgStore,
    clock,
    initPersistence,
    getPortfolio,
    broadcastSnapshot,
    sendDomainError,
  } = deps;

  app.get('/api/v1/policy', async (_req, reply) => {
    await initPersistence();
    const policy = ledger.getRiskPolicy();
    return reply.code(200).send({
      policy,
      effectiveCaps: resolveEffectiveRiskCaps(policy, getPortfolio()),
    });
  });

  const handlePolicyUpdate = async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      await initPersistence();
      const patch = RiskPolicySchema.partial().parse(req.body);
      const current = ledger.getRiskPolicy();
      const merged: RiskPolicy = RiskPolicySchema.parse({ ...current, ...patch });
      const nowMs = clock.now();
      const saved = ledger.saveRiskPolicy(merged, nowMs);
      ledger.appendAuditEvent({
        tsMs: nowMs,
        eventType: 'RISK_POLICY_UPDATED',
        correlationId: randomUUID(),
        refId: null,
        orderId: null,
        payload: { patch, resultingMode: saved.mode, capSizingMode: saved.capSizingMode },
      });
      broadcastSnapshot();
      try {
        await pgStore.set('risk_policy', saved, nowMs);
      } catch (pgErr) {
        app.log.warn(
          { err: pgErr instanceof Error ? pgErr.message : String(pgErr) },
          'PostgreSQL risk_policy write failed; local SQLite policy remains enforced',
        );
      }
      return reply.code(200).send({
        ok: true,
        policy: saved,
        effectiveCaps: resolveEffectiveRiskCaps(saved, getPortfolio()),
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  };

  app.patch('/api/v1/policy', handlePolicyUpdate);
  app.put('/api/v1/policy', handlePolicyUpdate);
  app.post('/api/v1/policy', handlePolicyUpdate);
}
