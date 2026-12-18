import { Pool } from 'pg';

export const DEFAULT_PG_URL = '';

export interface PgSettingsStoreOptions {
  connectionString?: string;
  enabled?: boolean;
  logger?: { warn: (msg: string) => void };
}

export type PgSettingReadResult<T> =
  | { status: 'found'; value: T; updatedAtMs: number }
  | { status: 'missing' }
  | { status: 'error' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class PgSettingsStore {
  private readonly connectionString: string;
  private readonly enabled: boolean;
  private readonly logger?: { warn: (msg: string) => void };
  private pool: Pool | null = null;
  private ready = false;
  private closed = false;
  private initPromise: Promise<boolean> | null = null;

  constructor(opts: PgSettingsStoreOptions = {}) {
    this.connectionString = (opts.connectionString ?? process.env['RH_PG_URL'] ?? DEFAULT_PG_URL).trim();
    this.enabled = (opts.enabled ?? true) && this.connectionString.length > 0;
    this.logger = opts.logger;
  }

  private warn(msg: string): void {
    if (this.logger) {
      this.logger.warn(msg);
    } else {
      console.warn(msg);
    }
  }

  async init(): Promise<boolean> {
    if (!this.enabled || this.closed) {
      return false;
    }
    if (this.ready && this.pool !== null) {
      return true;
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    const run = (async (): Promise<boolean> => {
      const pool = new Pool({
        connectionString: this.connectionString,
        max: 6,
        connectionTimeoutMillis: 2500,
        idleTimeoutMillis: 30_000,
        query_timeout: 5_000,
        statement_timeout: 5_000,
      });

      pool.on('error', (err) => {
        this.warn(`[PgSettingsStore] Idle pool error: ${err.message}`);
      });

      try {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS cockpit_settings (
            key TEXT PRIMARY KEY,
            value JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
          CREATE TABLE IF NOT EXISTS chart_candles (
            symbol TEXT NOT NULL,
            "interval" TEXT NOT NULL,
            bounds TEXT NOT NULL,
            time_sec BIGINT NOT NULL,
            open DOUBLE PRECISION NOT NULL,
            high DOUBLE PRECISION NOT NULL,
            low DOUBLE PRECISION NOT NULL,
            close DOUBLE PRECISION NOT NULL,
            volume DOUBLE PRECISION NOT NULL DEFAULT 0,
            PRIMARY KEY (symbol, "interval", bounds, time_sec)
          );
          CREATE TABLE IF NOT EXISTS chart_candle_coverage (
            symbol TEXT NOT NULL,
            "interval" TEXT NOT NULL,
            bounds TEXT NOT NULL,
            earliest_fetched_sec BIGINT NOT NULL,
            latest_fetched_sec BIGINT NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (symbol, "interval", bounds)
          );
        `);

        if (this.closed) {
          try {
            await pool.end();
          } catch {
            // ignore shutdown race
          }
          this.ready = false;
          this.pool = null;
          return false;
        }

        this.pool = pool;
        this.ready = true;
        return true;
      } catch (err) {
        try {
          await pool.end();
        } catch {
          // ignore close error on failed init
        }
        this.pool = null;
        this.ready = false;
        const msg = err instanceof Error ? err.message : String(err);
        this.warn(`[PgSettingsStore] PostgreSQL unavailable (${msg}); falling back to SQLite.`);
        return false;
      } finally {
        this.initPromise = null;
      }
    })();

    this.initPromise = run;
    return run;
  }

  isReady(): boolean {
    return this.ready && this.pool !== null && !this.closed;
  }

  getPool(): Pool | null {
    return this.isReady() ? this.pool : null;
  }

  async get<T>(key: string): Promise<T | null> {
    if (!this.isReady() || !this.pool) {
      return null;
    }
    try {
      const res = await this.pool.query<{ value: T }>(
        'SELECT value FROM cockpit_settings WHERE key = $1',
        [key],
      );
      const row = res.rows[0];
      return row !== undefined ? row.value : null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.warn(`[PgSettingsStore] Failed reading key "${key}": ${msg}`);
      return null;
    }
  }

  async getWithTimestamp<T>(key: string): Promise<PgSettingReadResult<T>> {
    if (!this.isReady() || !this.pool) {
      return { status: 'error' };
    }
    try {
      const res = await this.pool.query<{ value: T; updated_at_ms: string | number }>(
        'SELECT value, (EXTRACT(EPOCH FROM updated_at) * 1000)::bigint AS updated_at_ms FROM cockpit_settings WHERE key = $1',
        [key],
      );
      if (res.rowCount === 0 || res.rows.length === 0 || res.rows[0] === undefined) {
        return { status: 'missing' };
      }
      const row = res.rows[0];
      const updatedAtMs = Number(row.updated_at_ms);
      return {
        status: 'found',
        value: row.value,
        updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.warn(`[PgSettingsStore] Failed reading key "${key}": ${msg}`);
      return { status: 'error' };
    }
  }

  private readonly keyWriteChains = new Map<string, Promise<void>>();

  private enqueueKeyWrite(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.keyWriteChains.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tracked = next.finally(() => {
      if (this.keyWriteChains.get(key) === tracked) {
        this.keyWriteChains.delete(key);
      }
    });
    this.keyWriteChains.set(key, tracked);
    return next;
  }

  async set(key: string, value: unknown, updatedAtMs?: number): Promise<void> {
    if (!this.isReady() || !this.pool) {
      return;
    }
    const serialized = JSON.stringify(value === undefined ? null : value);
    const tsMs = typeof updatedAtMs === 'number' && Number.isFinite(updatedAtMs) && updatedAtMs > 0
      ? Math.trunc(updatedAtMs)
      : Date.now();
    await this.enqueueKeyWrite(key, async () => {
      if (!this.isReady() || !this.pool) return;
      try {
        await this.pool.query(
          `
          INSERT INTO cockpit_settings (key, value, updated_at)
          VALUES ($1, $2::jsonb, to_timestamp($3::double precision / 1000.0))
          ON CONFLICT (key) DO UPDATE
            SET value = EXCLUDED.value,
                updated_at = EXCLUDED.updated_at
            WHERE cockpit_settings.updated_at <= EXCLUDED.updated_at
          `,
          [key, serialized, tsMs],
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.warn(`[PgSettingsStore] Failed writing key "${key}": ${msg}`);
      }
    });
  }

  async mergeJsonObject(
    key: string,
    patch: Record<string, unknown>,
    updatedAtMs?: number,
  ): Promise<Record<string, unknown> | null> {
    if (!this.isReady() || !this.pool) {
      return null;
    }
    const serialized = JSON.stringify(patch);
    const tsMs = typeof updatedAtMs === 'number' && Number.isFinite(updatedAtMs) && updatedAtMs > 0
      ? Math.trunc(updatedAtMs)
      : Date.now();
    let result: Record<string, unknown> | null = null;
    await this.enqueueKeyWrite(key, async () => {
      if (!this.isReady() || !this.pool) return;
      try {
        const res = await this.pool.query<{ value: unknown }>(
          `
          INSERT INTO cockpit_settings (key, value, updated_at)
          VALUES ($1, $2::jsonb, to_timestamp($3::double precision / 1000.0))
          ON CONFLICT (key) DO UPDATE
            SET value = COALESCE(cockpit_settings.value, '{}'::jsonb) || EXCLUDED.value,
                updated_at = GREATEST(cockpit_settings.updated_at, EXCLUDED.updated_at)
          RETURNING value
          `,
          [key, serialized, tsMs],
        );
        const val = res.rows[0]?.value;
        result = isPlainObject(val) ? val : null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.warn(`[PgSettingsStore] Failed merging key "${key}": ${msg}`);
        result = null;
      }
    });
    return result;
  }

  async delete(key: string): Promise<void> {
    if (!this.isReady() || !this.pool) {
      return;
    }
    try {
      await this.pool.query('DELETE FROM cockpit_settings WHERE key = $1', [key]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.warn(`[PgSettingsStore] Failed deleting key "${key}": ${msg}`);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.ready = false;
    const inflight = this.initPromise;
    if (inflight) {
      try {
        await inflight;
      } catch {
        // ignore
      }
    }
    const pool = this.pool;
    this.pool = null;
    if (pool) {
      try {
        await pool.end();
      } catch {
        // ignore double-end errors
      }
    }
  }
}
