import type { FastifyInstance, FastifyReply } from 'fastify';
import type { z } from 'zod';
import type { SqliteLedger } from '../../ledger/sqliteLedger.js';
import type { PgSettingsStore } from '../../storage/pgSettingsStore.js';

export interface RegisterPreferencesRoutesDeps {
  ledger: SqliteLedger;
  pgStore: PgSettingsStore;
  clock: { now(): number };
  initPersistence: () => Promise<unknown>;
  uiPreferencesPatchSchema: z.ZodType<Record<string, unknown>>;
  maxUiPreferencesBytes: number;
  sendDomainError: (reply: FastifyReply, err: unknown) => FastifyReply;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function registerPreferencesRoutes(
  app: FastifyInstance,
  deps: RegisterPreferencesRoutesDeps,
): void {
  const {
    ledger,
    pgStore,
    clock,
    initPersistence,
    uiPreferencesPatchSchema,
    maxUiPreferencesBytes,
    sendDomainError,
  } = deps;

  app.get('/api/v1/preferences', async (_req, reply) => {
    await initPersistence();
    return reply.code(200).send({
      ok: true,
      storage: pgStore.isReady() ? 'postgres' : 'sqlite',
      preferences: ledger.getUiPreferences(),
    });
  });

  app.patch('/api/v1/preferences', async (req, reply) => {
    try {
      await initPersistence();
      if (!isPlainRecord(req.body)) {
        return reply.code(400).send({
          error: 'Preferences body must be a plain JSON object',
          code: 'VALIDATION_ERROR',
        });
      }
      const parsed = uiPreferencesPatchSchema.parse(req.body);
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v !== undefined) {
          cleaned[k] = v;
        }
      }
      const patchBytes = Buffer.byteLength(JSON.stringify(cleaned), 'utf8');
      if (patchBytes > maxUiPreferencesBytes) {
        return reply.code(400).send({
          error: `Preferences payload exceeds ${maxUiPreferencesBytes} byte limit`,
          code: 'PREFERENCES_TOO_LARGE',
        });
      }
      const prospective = { ...ledger.getUiPreferences(), ...cleaned };
      if (Buffer.byteLength(JSON.stringify(prospective), 'utf8') > maxUiPreferencesBytes) {
        return reply.code(400).send({
          error: `Merged preferences exceed ${maxUiPreferencesBytes} byte limit`,
          code: 'PREFERENCES_TOO_LARGE',
        });
      }
      const nowMs = clock.now();
      const preferences = ledger.mergeUiPreferences(cleaned, nowMs);
      try {
        await pgStore.set('ui_preferences', preferences, nowMs);
      } catch (pgErr) {
        app.log.warn(
          { err: pgErr instanceof Error ? pgErr.message : String(pgErr) },
          'PostgreSQL ui_preferences write failed; local SQLite preferences remain persisted',
        );
      }
      return reply.code(200).send({
        ok: true,
        storage: pgStore.isReady() ? 'postgres' : 'sqlite',
        preferences,
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });
}
