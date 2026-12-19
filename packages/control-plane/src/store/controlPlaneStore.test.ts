import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { PostgresControlPlaneStore } from './controlPlaneStore.js';

describe('PostgresControlPlaneStore', () => {
  it('attaches an error handler to the pg pool so idle disconnects never crash the process', async () => {
    const warnings: string[] = [];
    const store = new PostgresControlPlaneStore('postgresql://user:pass@127.0.0.1:5432/test_db', {
      warn: (msg) => warnings.push(msg),
    });

    try {
      const pool = (store as unknown as { pool: Pool }).pool;
      expect(pool.listenerCount('error')).toBeGreaterThanOrEqual(1);

      // Emitting an idle pool error must be handled rather than throwing uncaught
      const warnSpy = vi.fn();
      const err = new Error('terminating connection due to administrator command');
      expect(() => pool.emit('error', err)).not.toThrow();
      expect(warnings).toEqual([
        '[PostgresControlPlaneStore] Idle pool error: terminating connection due to administrator command',
      ]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      await store.close();
    }
  });
});
