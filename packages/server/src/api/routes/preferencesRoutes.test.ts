import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { FakeClock } from '../../clock.js';
import { SqliteLedger } from '../../ledger/sqliteLedger.js';
import type { PgSettingsStore } from '../../storage/pgSettingsStore.js';
import { registerPreferencesRoutes } from './preferencesRoutes.js';

describe('registerPreferencesRoutes', () => {
  it('PATCH /api/v1/preferences returns 200 and keeps SQLite preferences when pgStore.set throws', async () => {
    const clock = new FakeClock(Date.UTC(2026, 11, 17, 16, 0, 0));
    const ledger = new SqliteLedger(':memory:');
    const app = Fastify({ logger: false });
    const warnSpy = vi.spyOn(app.log, 'warn');

    const pgStore = {
      isReady: () => true,
      set: vi.fn(async () => {
        throw new Error('PG connection reset');
      }),
    } as unknown as PgSettingsStore;

    registerPreferencesRoutes(app, {
      ledger,
      pgStore,
      clock,
      initPersistence: async () => {},
      uiPreferencesPatchSchema: z.record(z.string(), z.unknown()),
      maxUiPreferencesBytes: 64 * 1024,
      sendDomainError: (reply, err) =>
        reply.code(500).send({ error: err instanceof Error ? err.message : String(err) }),
    });

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      payload: { safetyMode: 'ARMED_HOLD', deskLayout: 4 },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      storage: 'postgres',
      preferences: { safetyMode: 'ARMED_HOLD', deskLayout: 4 },
    });
    expect(ledger.getUiPreferences()).toEqual({ safetyMode: 'ARMED_HOLD', deskLayout: 4 });
    expect(pgStore.set).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    await app.close();
    ledger.close();
  });
});
