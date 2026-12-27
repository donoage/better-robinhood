import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { DEFAULT_DATA_DIR } from '../storage/atomicFile.js';
import {
  CONTRACT_LOCKING_STATES,
  DEFAULT_RISK_POLICY,
  RiskPolicySchema,
  TERMINAL_ORDER_STATES,
  type AssetClass,
  type AuditEvent,
  type EquityOrderType,
  type ExecutionScorecard,
  type LocalOrderRecord,
  type OptionAction,
  type OptionSide,
  type OrderExecutionType,
  type OrderState,
  type PositionEffect,
  type PriceTrigger,
  type RiskPolicy,
  type TriggerCondition,
  type TriggerExitStyle,
  type TriggerPriceBasis,
  type TriggerRole,
  type TriggerStatus,
} from '@better-robinhood/shared';

export interface PersistedMultiLegLeg {
  optionId: string;
  symbol?: string;
  strikeSubCents?: number;
  expirationDate?: string;
  optionType?: 'call' | 'put';
  action?: OptionAction;
  ratioQuantity?: number;
}

export interface SagaRecord {
  id: string;
  sagaType: 'REPLACE' | 'FLATTEN';
  accountNumber: string;
  optionId: string;
  state: 'RUNNING' | 'COMPLETED' | 'ABORTED' | 'FAILED' | 'NEEDS_MANUAL_INTERVENTION';
  context: Record<string, unknown>;
  createdAtMs: number;
  updatedAtMs: number;
}

const SENSITIVE_KEY_RE =
  /token|secret|password|passphrase|authorization|cookie|verifier|code_verifier|api_?key|private_?key|session_?id|credential|csrf|refresh|bearer|jwt/i;

const EMBEDDED_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const EMBEDDED_BASIC_AUTH_RE =
  /(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)[A-Za-z0-9+/=]+/gi;
const EMBEDDED_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const EMBEDDED_KV_SECRET_RE =
  /(\b(?:access_token|refresh_token|id_token|api_?key|client_secret|code_verifier|password|passphrase|private_?key|session_?id|authorization|cookie)\b["']?\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi;

/**
 * Redacts embedded Bearer/Basic tokens, JWTs, and sensitive key=value or JSON pairs inside arbitrary strings.
 * All regexes are strictly linear-time (no nested quantifiers or catastrophic backtracking).
 */
export function sanitizeSensitiveText(value: string): string {
  return value
    .replace(EMBEDDED_BEARER_RE, 'Bearer [REDACTED]')
    .replace(EMBEDDED_BASIC_AUTH_RE, '$1[REDACTED]')
    .replace(EMBEDDED_JWT_RE, '[REDACTED_JWT]')
    .replace(EMBEDDED_KV_SECRET_RE, '$1[REDACTED]');
}

/**
 * Recursively strips/redacts any secret or token material before persisting to audit_events.
 */
export function sanitizeAuditPayload(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (/^Bearer\s+\S+/i.test(value)) return '[REDACTED_BEARER]';
    return sanitizeSensitiveText(value);
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditPayload(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizeAuditPayload(v, depth + 1);
    }
  }
  return out;
}

function parsePersistedMultiLegLegs(raw: unknown): PersistedMultiLegLeg[] {
  if (raw === null || raw === undefined || raw === '') return [];
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return [];
    const legs: PersistedMultiLegLeg[] = [];
    for (const item of parsed) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) legs.push({ optionId: trimmed });
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const optId = typeof rec['optionId'] === 'string' ? rec['optionId'].trim() : '';
        if (!optId) continue;
        legs.push({
          optionId: optId,
          symbol: typeof rec['symbol'] === 'string' ? rec['symbol'] : undefined,
          strikeSubCents: typeof rec['strikeSubCents'] === 'number' ? rec['strikeSubCents'] : undefined,
          expirationDate: typeof rec['expirationDate'] === 'string' ? rec['expirationDate'] : undefined,
          optionType:
            rec['optionType'] === 'call' || rec['optionType'] === 'put'
              ? rec['optionType']
              : undefined,
          action:
            rec['action'] === 'BTO' ||
            rec['action'] === 'STC' ||
            rec['action'] === 'STO' ||
            rec['action'] === 'BTC'
              ? rec['action']
              : undefined,
          ratioQuantity:
            typeof rec['ratioQuantity'] === 'number' && Number.isFinite(rec['ratioQuantity'])
              ? rec['ratioQuantity']
              : undefined,
        });
      }
    }
    return legs;
  } catch {
    return [];
  }
}

function rowToOrder(row: Record<string, unknown>): LocalOrderRecord {
  const rawAssetClass = String(row['asset_class'] ?? 'option');
  const assetClass: AssetClass = rawAssetClass === 'equity' ? 'equity' : 'option';
  return {
    id: String(row['id']),
    refId: String(row['ref_id']),
    payloadHash: String(row['payload_hash']),
    brokerOrderId: row['broker_order_id'] !== null && row['broker_order_id'] !== undefined ? String(row['broker_order_id']) : null,
    parentOrderId: row['parent_order_id'] !== null && row['parent_order_id'] !== undefined ? String(row['parent_order_id']) : null,
    sagaId: row['saga_id'] !== null && row['saga_id'] !== undefined ? String(row['saga_id']) : null,
    accountNumber: String(row['account_number']),
    assetClass,
    symbol: row['symbol'] !== null && row['symbol'] !== undefined ? String(row['symbol']) : undefined,
    optionId: String(row['option_id']),
    contractLabel: String(row['contract_label']),
    action: String(row['action']) as OptionAction,
    orderType: (row['order_type'] ? String(row['order_type']) : 'limit') as LocalOrderRecord['orderType'],
    side: String(row['side']) as OptionSide,
    positionEffect: String(row['position_effect']) as PositionEffect,
    quantity: Number(row['quantity']),
    filledQuantity: Number(row['filled_quantity']),
    limitPriceSubCents: Number(row['limit_price_sub_cents']),
    stopPriceSubCents:
      row['stop_price_sub_cents'] !== null && row['stop_price_sub_cents'] !== undefined
        ? Number(row['stop_price_sub_cents'])
        : null,
    notionalCents:
      row['notional_cents'] !== null && row['notional_cents'] !== undefined
        ? Number(row['notional_cents'])
        : null,
    marketHours:
      row['market_hours'] !== null && row['market_hours'] !== undefined
        ? String(row['market_hours'])
        : null,
    multiplier: Number(row['multiplier']),
    state: String(row['state']) as OrderState,
    rejectReason: row['reject_reason'] !== null && row['reject_reason'] !== undefined ? String(row['reject_reason']) : null,
    createdAtMs: Number(row['created_at_ms']),
    updatedAtMs: Number(row['updated_at_ms']),
  };
}

function rowToSaga(row: Record<string, unknown>): SagaRecord {
  let context: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row['context_json']));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      context = parsed as Record<string, unknown>;
    }
  } catch {
    context = {};
  }
  return {
    id: String(row['id']),
    sagaType: String(row['saga_type']) as SagaRecord['sagaType'],
    accountNumber: String(row['account_number']),
    optionId: String(row['option_id']),
    state: String(row['state']) as SagaRecord['state'],
    context,
    createdAtMs: Number(row['created_at_ms']),
    updatedAtMs: Number(row['updated_at_ms']),
  };
}

function rowToAuditEvent(row: Record<string, unknown>): AuditEvent {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row['payload_json']));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    seq: Number(row['seq']),
    tsMs: Number(row['ts_ms']),
    eventType: String(row['event_type']),
    correlationId: String(row['correlation_id']),
    refId: row['ref_id'] !== null && row['ref_id'] !== undefined ? String(row['ref_id']) : null,
    orderId: row['order_id'] !== null && row['order_id'] !== undefined ? String(row['order_id']) : null,
    payload,
  };
}

export class SqliteLedger {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private transactionDepth = 0;
  private savepointSeq = 0;
  private cachedRiskPolicy: RiskPolicy | null = null;
  private cachedArmedTriggers: PriceTrigger[] | null = null;
  private cachedTriggeredTriggers: PriceTrigger[] | null = null;
  private readonly cachedTriggersListByKey = new Map<string, PriceTrigger[]>();
  private priceTriggersVersion = 0;
  private cachedReconcilingOrders: LocalOrderRecord[] | null = null;
  private readonly cachedRecentOrdersByKey = new Map<string, LocalOrderRecord[]>();
  private readonly cachedDailyNotionalByKey = new Map<string, number>();
  private cachedWatchlistOverrides: { added: string[]; removed: string[]; updatedAtMs: number } | null = null;
  private watchlistOverridesVersion = 0;
  private cachedUiPreferences: { preferences: Record<string, unknown>; updatedAtMs: number } | null = null;

  private readonly stmtFindArmedTriggers: StatementSync;
  private readonly stmtFindTriggeredTriggers: StatementSync;
  private readonly stmtFindReconcilingOrders: StatementSync;
  private readonly stmtListRecentOrdersByAcct: StatementSync;
  private readonly stmtListRecentOrdersAll: StatementSync;
  private readonly stmtListTriggersByAcct: StatementSync;
  private readonly stmtListTriggersAll: StatementSync;
  private readonly stmtDailyNotionalByAcct: StatementSync;
  private readonly stmtDailyNotionalAll: StatementSync;
  private readonly stmtDailyNotionalByAcctAndAsset: StatementSync;
  private readonly stmtDailyNotionalByAsset: StatementSync;
  private readonly stmtGetWatchlistOverrides: StatementSync;
  private readonly stmtSaveWatchlistOverrides: StatementSync;
  private readonly stmtGetUiPreferences: StatementSync;
  private readonly stmtSaveUiPreferences: StatementSync;

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? join(DEFAULT_DATA_DIR, 'cockpit.sqlite');
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.initPragmasAndSchema();
    this.stmtFindArmedTriggers = this.db.prepare(
      "SELECT * FROM price_triggers WHERE status = 'ARMED' ORDER BY created_at_ms ASC",
    );
    this.stmtFindTriggeredTriggers = this.db.prepare(
      "SELECT * FROM price_triggers WHERE status = 'TRIGGERED' ORDER BY created_at_ms ASC",
    );
    this.stmtFindReconcilingOrders = this.db.prepare(
      "SELECT * FROM orders WHERE state IN ('SUBMITTING', 'RECONCILING', 'REPLACING', 'CANCEL_REQUESTED') ORDER BY created_at_ms ASC",
    );
    this.stmtListRecentOrdersByAcct = this.db.prepare(
      'SELECT * FROM orders WHERE account_number = ? ORDER BY created_at_ms DESC LIMIT ?',
    );
    this.stmtListRecentOrdersAll = this.db.prepare(
      'SELECT * FROM orders ORDER BY created_at_ms DESC LIMIT ?',
    );
    this.stmtListTriggersByAcct = this.db.prepare(
      'SELECT * FROM price_triggers WHERE account_number = ? ORDER BY created_at_ms DESC LIMIT ?',
    );
    this.stmtListTriggersAll = this.db.prepare(
      'SELECT * FROM price_triggers ORDER BY created_at_ms DESC LIMIT ?',
    );
    this.stmtDailyNotionalByAcct = this.db.prepare(
      `SELECT id, action, quantity, filled_quantity, limit_price_sub_cents, multiplier, opening_exposure_cents, state
       FROM orders
       WHERE created_at_ms >= ? AND account_number = ? AND (position_effect = 'open' OR opening_exposure_cents > 0)`,
    );
    this.stmtDailyNotionalAll = this.db.prepare(
      `SELECT id, action, quantity, filled_quantity, limit_price_sub_cents, multiplier, opening_exposure_cents, state
       FROM orders
       WHERE created_at_ms >= ? AND (position_effect = 'open' OR opening_exposure_cents > 0)`,
    );
    this.stmtDailyNotionalByAcctAndAsset = this.db.prepare(
      `SELECT id, action, quantity, filled_quantity, limit_price_sub_cents, multiplier, opening_exposure_cents, state
       FROM orders
       WHERE created_at_ms >= ? AND account_number = ? AND asset_class = ? AND (position_effect = 'open' OR opening_exposure_cents > 0)`,
    );
    this.stmtDailyNotionalByAsset = this.db.prepare(
      `SELECT id, action, quantity, filled_quantity, limit_price_sub_cents, multiplier, opening_exposure_cents, state
       FROM orders
       WHERE created_at_ms >= ? AND asset_class = ? AND (position_effect = 'open' OR opening_exposure_cents > 0)`,
    );
    this.stmtGetWatchlistOverrides = this.db.prepare(
      'SELECT added_json, removed_json, updated_at_ms FROM watchlist_overrides WHERE id = 1',
    );
    this.stmtSaveWatchlistOverrides = this.db.prepare(
      `INSERT INTO watchlist_overrides (id, added_json, removed_json, updated_at_ms)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         added_json = excluded.added_json,
         removed_json = excluded.removed_json,
         updated_at_ms = excluded.updated_at_ms`,
    );
    this.stmtGetUiPreferences = this.db.prepare(
      'SELECT prefs_json, updated_at_ms FROM ui_preferences WHERE id = 1',
    );
    this.stmtSaveUiPreferences = this.db.prepare(
      `INSERT INTO ui_preferences (id, prefs_json, updated_at_ms)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         prefs_json = excluded.prefs_json,
         updated_at_ms = excluded.updated_at_ms`,
    );
    if (this.dbPath !== ':memory:') {
      for (const path of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
        try {
          chmodSync(path, 0o600);
        } catch {
          // best-effort permission tightening
        }
      }
    }
  }

  private invalidateOrderCaches(): void {
    this.cachedReconcilingOrders = null;
    this.cachedRecentOrdersByKey.clear();
    this.cachedDailyNotionalByKey.clear();
  }

  private invalidateTriggerCaches(): void {
    this.cachedArmedTriggers = null;
    this.cachedTriggeredTriggers = null;
    this.cachedTriggersListByKey.clear();
    this.priceTriggersVersion += 1;
  }

  getPriceTriggersVersion(): number {
    return this.priceTriggersVersion;
  }

  private initPragmasAndSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        ref_id TEXT NOT NULL UNIQUE,
        payload_hash TEXT NOT NULL,
        broker_order_id TEXT,
        parent_order_id TEXT,
        saga_id TEXT,
        account_number TEXT NOT NULL,
        option_id TEXT NOT NULL,
        contract_label TEXT NOT NULL,
        action TEXT NOT NULL,
        order_type TEXT NOT NULL DEFAULT 'limit',
        side TEXT NOT NULL,
        position_effect TEXT NOT NULL,
        quantity REAL NOT NULL,
        filled_quantity REAL NOT NULL DEFAULT 0,
        limit_price_sub_cents INTEGER NOT NULL,
        multiplier INTEGER NOT NULL DEFAULT 100,
        opening_exposure_cents INTEGER NOT NULL DEFAULT 0,
        leg_option_ids_json TEXT,
        state TEXT NOT NULL,
        reject_reason TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_orders_option_state ON orders(option_id, state);
      CREATE INDEX IF NOT EXISTS idx_orders_acct_option_state ON orders(account_number, option_id, state);
      CREATE INDEX IF NOT EXISTS idx_orders_broker_id ON orders(broker_order_id);
      CREATE INDEX IF NOT EXISTS idx_orders_state ON orders(state);
      CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_acct_created_at ON orders(account_number, created_at_ms DESC);

      CREATE TABLE IF NOT EXISTS sagas (
        id TEXT PRIMARY KEY,
        saga_type TEXT NOT NULL,
        account_number TEXT NOT NULL,
        option_id TEXT NOT NULL,
        state TEXT NOT NULL,
        context_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sagas_option_state ON sagas(option_id, state);
      CREATE INDEX IF NOT EXISTS idx_sagas_acct_option_state ON sagas(account_number, option_id, state);

      CREATE TABLE IF NOT EXISTS risk_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        policy_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        correlation_id TEXT NOT NULL,
        ref_id TEXT,
        order_id TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_order ON audit_events(order_id);
      CREATE INDEX IF NOT EXISTS idx_audit_event_type_seq ON audit_events(event_type, seq DESC);

      CREATE TABLE IF NOT EXISTS price_triggers (
        id TEXT PRIMARY KEY,
        oco_group_id TEXT,
        account_number TEXT NOT NULL,
        option_id TEXT NOT NULL,
        contract_label TEXT NOT NULL,
        underlying_symbol TEXT NOT NULL,
        position_type TEXT NOT NULL,
        price_basis TEXT NOT NULL DEFAULT 'UNDERLYING',
        trigger_role TEXT NOT NULL DEFAULT 'EXIT',
        quantity INTEGER,
        condition TEXT NOT NULL,
        target_underlying_sub_cents INTEGER NOT NULL,
        trail_offset_sub_cents INTEGER,
        trail_percent_bps INTEGER,
        trail_watermark_sub_cents INTEGER,
        exit_percent INTEGER NOT NULL DEFAULT 100,
        exit_style TEXT NOT NULL DEFAULT 'SMART',
        confirm_ticks INTEGER NOT NULL DEFAULT 1,
        consecutive_hits INTEGER NOT NULL DEFAULT 0,
        last_observed_underlying_sub_cents INTEGER,
        status TEXT NOT NULL,
        fired_order_id TEXT,
        fired_ref_id TEXT,
        status_reason TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_triggers_status ON price_triggers(status);
      CREATE INDEX IF NOT EXISTS idx_triggers_option ON price_triggers(option_id);
      CREATE INDEX IF NOT EXISTS idx_triggers_oco ON price_triggers(oco_group_id);

      CREATE TABLE IF NOT EXISTS watchlist_overrides (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        added_json TEXT NOT NULL,
        removed_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ui_preferences (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        prefs_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);

    // Safe forward migrations for existing SQLite databases
    const orderCols = this.db.prepare('PRAGMA table_info(orders)').all() as Array<Record<string, unknown>>;
    const orderColNames = new Set(orderCols.map((c) => String(c['name'])));
    if (!orderColNames.has('order_type')) {
      this.db.exec("ALTER TABLE orders ADD COLUMN order_type TEXT NOT NULL DEFAULT 'limit'");
    }
    if (!orderColNames.has('opening_exposure_cents')) {
      this.db.exec('ALTER TABLE orders ADD COLUMN opening_exposure_cents INTEGER NOT NULL DEFAULT 0');
    }
    if (!orderColNames.has('asset_class')) {
      this.db.exec("ALTER TABLE orders ADD COLUMN asset_class TEXT NOT NULL DEFAULT 'option'");
    }
    if (!orderColNames.has('symbol')) {
      this.db.exec('ALTER TABLE orders ADD COLUMN symbol TEXT');
    }
    if (!orderColNames.has('stop_price_sub_cents')) {
      this.db.exec('ALTER TABLE orders ADD COLUMN stop_price_sub_cents INTEGER');
    }
    if (!orderColNames.has('notional_cents')) {
      this.db.exec('ALTER TABLE orders ADD COLUMN notional_cents INTEGER');
    }
    if (!orderColNames.has('market_hours')) {
      this.db.exec('ALTER TABLE orders ADD COLUMN market_hours TEXT');
    }
    if (!orderColNames.has('leg_option_ids_json')) {
      this.db.exec('ALTER TABLE orders ADD COLUMN leg_option_ids_json TEXT');
    }

    const triggerCols = this.db
      .prepare('PRAGMA table_info(price_triggers)')
      .all() as Array<Record<string, unknown>>;
    const triggerColNames = new Set(triggerCols.map((c) => String(c['name'])));
    if (!triggerColNames.has('asset_class')) {
      this.db.exec("ALTER TABLE price_triggers ADD COLUMN asset_class TEXT NOT NULL DEFAULT 'option'");
    }
    if (!triggerColNames.has('price_basis')) {
      this.db.exec("ALTER TABLE price_triggers ADD COLUMN price_basis TEXT NOT NULL DEFAULT 'UNDERLYING'");
    }
    if (!triggerColNames.has('trigger_role')) {
      this.db.exec("ALTER TABLE price_triggers ADD COLUMN trigger_role TEXT NOT NULL DEFAULT 'EXIT'");
    }
    if (!triggerColNames.has('quantity')) {
      this.db.exec('ALTER TABLE price_triggers ADD COLUMN quantity INTEGER');
    }
    if (!triggerColNames.has('trail_offset_sub_cents')) {
      this.db.exec('ALTER TABLE price_triggers ADD COLUMN trail_offset_sub_cents INTEGER');
    }
    if (!triggerColNames.has('trail_percent_bps')) {
      this.db.exec('ALTER TABLE price_triggers ADD COLUMN trail_percent_bps INTEGER');
    }
    if (!triggerColNames.has('trail_watermark_sub_cents')) {
      this.db.exec('ALTER TABLE price_triggers ADD COLUMN trail_watermark_sub_cents INTEGER');
    }
    if (!triggerColNames.has('fired_ref_id')) {
      this.db.exec('ALTER TABLE price_triggers ADD COLUMN fired_ref_id TEXT');
    }
  }

  /**
   * Executes a synchronous write-ahead transaction using BEGIN IMMEDIATE.
   * Nested calls use SQLite SAVEPOINTs so inner rollbacks remain atomic without
   * triggering "cannot start a transaction within a transaction".
   */
  runImmediateTransaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) {
      const sp = `sp_${++this.savepointSeq}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      this.transactionDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        this.cachedRiskPolicy = null;
        this.cachedWatchlistOverrides = null;
        this.watchlistOverridesVersion += 1;
        this.cachedUiPreferences = null;
        this.invalidateOrderCaches();
        this.invalidateTriggerCaches();
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // ignore savepoint rollback failure if outer transaction already aborted
        }
        throw err;
      } finally {
        this.transactionDepth -= 1;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.transactionDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.cachedRiskPolicy = null;
      this.cachedWatchlistOverrides = null;
      this.watchlistOverridesVersion += 1;
      this.cachedUiPreferences = null;
      this.invalidateOrderCaches();
      this.invalidateTriggerCaches();
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure if already rolled back
      }
      throw err;
    } finally {
      this.transactionDepth = 0;
    }
  }

  /**
   * Alias for `runImmediateTransaction` to batch multiple SQLite writes into a single F_FULLFSYNC.
   */
  runInTransaction<T>(fn: () => T): T {
    return this.runImmediateTransaction(fn);
  }

  /**
   * Atomically updates an order row and appends an audit event in one transaction (single fsync).
   */
  updateOrderWithAudit(
    id: string,
    patch: Partial<
      Pick<
        LocalOrderRecord,
        'brokerOrderId' | 'filledQuantity' | 'limitPriceSubCents' | 'state' | 'rejectReason' | 'sagaId' | 'updatedAtMs'
      >
    >,
    auditInput: {
      tsMs: number;
      eventType: string;
      correlationId: string;
      refId?: string | null;
      orderId?: string | null;
      payload: Record<string, unknown>;
    },
  ): { order: LocalOrderRecord | null; auditEvent: AuditEvent } {
    return this.runImmediateTransaction(() => {
      const order = this.updateOrder(id, patch);
      const auditEvent = this.appendAuditEvent(auditInput);
      return { order, auditEvent };
    });
  }

  // -------------------------------------------------------------------------
  // Orders
  // -------------------------------------------------------------------------

  insertOrder(
    order: LocalOrderRecord,
    meta?: {
      orderType?: OrderExecutionType | EquityOrderType;
      openingExposureCents?: number;
      multiLegLegs?: ReadonlyArray<PersistedMultiLegLeg | string>;
    },
  ): LocalOrderRecord {
    const orderType: LocalOrderRecord['orderType'] = order.orderType ?? meta?.orderType ?? 'limit';
    const assetClass: AssetClass = order.assetClass ?? 'option';
    const openingExposureCents =
      meta?.openingExposureCents !== undefined
        ? Math.max(0, Math.round(meta.openingExposureCents))
        : order.positionEffect === 'open'
          ? order.notionalCents ?? Math.round((order.limitPriceSubCents * order.quantity * order.multiplier) / 100)
          : 0;
    const legOptionIdsJson =
      meta?.multiLegLegs && meta.multiLegLegs.length > 0
        ? JSON.stringify(meta.multiLegLegs)
        : null;
    const stmt = this.db.prepare(`
      INSERT INTO orders (
        id, ref_id, payload_hash, broker_order_id, parent_order_id, saga_id,
        account_number, asset_class, symbol, option_id, contract_label, action, order_type, side, position_effect,
        quantity, filled_quantity, limit_price_sub_cents, stop_price_sub_cents, notional_cents, market_hours,
        multiplier, opening_exposure_cents, leg_option_ids_json, state, reject_reason, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      order.id,
      order.refId,
      order.payloadHash,
      order.brokerOrderId,
      order.parentOrderId,
      order.sagaId,
      order.accountNumber,
      assetClass,
      order.symbol ?? null,
      order.optionId,
      order.contractLabel,
      order.action,
      orderType,
      order.side,
      order.positionEffect,
      order.quantity,
      order.filledQuantity,
      order.limitPriceSubCents,
      order.stopPriceSubCents ?? null,
      order.notionalCents ?? null,
      order.marketHours ?? null,
      order.multiplier,
      openingExposureCents,
      legOptionIdsJson,
      order.state,
      order.rejectReason ? sanitizeSensitiveText(order.rejectReason) : null,
      order.createdAtMs,
      order.updatedAtMs,
    );
    this.invalidateOrderCaches();
    return {
      ...order,
      assetClass,
      orderType,
      rejectReason: order.rejectReason ? sanitizeSensitiveText(order.rejectReason) : null,
    };
  }

  updateOrder(
    id: string,
    patch: Partial<
      Pick<
        LocalOrderRecord,
        'brokerOrderId' | 'filledQuantity' | 'limitPriceSubCents' | 'state' | 'rejectReason' | 'sagaId' | 'updatedAtMs'
      >
    >,
  ): LocalOrderRecord | null {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];

    if (patch.brokerOrderId !== undefined) {
      sets.push('broker_order_id = ?');
      values.push(patch.brokerOrderId);
    }
    if (patch.filledQuantity !== undefined) {
      sets.push('filled_quantity = ?');
      values.push(patch.filledQuantity);
    }
    if (patch.limitPriceSubCents !== undefined) {
      sets.push('limit_price_sub_cents = ?');
      values.push(patch.limitPriceSubCents);
    }
    if (patch.state !== undefined) {
      sets.push('state = ?');
      values.push(patch.state);
    }
    if (patch.rejectReason !== undefined) {
      sets.push('reject_reason = ?');
      values.push(patch.rejectReason ? sanitizeSensitiveText(patch.rejectReason) : null);
    }
    if (patch.sagaId !== undefined) {
      sets.push('saga_id = ?');
      values.push(patch.sagaId);
    }
    if (patch.updatedAtMs !== undefined) {
      sets.push('updated_at_ms = ?');
      values.push(patch.updatedAtMs);
    }

    if (sets.length === 0) {
      return this.findOrderById(id);
    }

    values.push(id);
    this.db.prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    this.invalidateOrderCaches();
    return this.findOrderById(id);
  }

  findOrderById(id: string): LocalOrderRecord | null {
    const row = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToOrder(row) : null;
  }

  findOrderByRefId(refId: string): LocalOrderRecord | null {
    const row = this.db.prepare('SELECT * FROM orders WHERE ref_id = ?').get(refId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToOrder(row) : null;
  }

  findOrderByBrokerOrderId(brokerOrderId: string, accountNumber?: string): LocalOrderRecord | null {
    const row = (accountNumber
      ? this.db
          .prepare(
            'SELECT * FROM orders WHERE broker_order_id = ? AND account_number = ? ORDER BY created_at_ms DESC LIMIT 1',
          )
          .get(brokerOrderId, accountNumber)
      : this.db
          .prepare('SELECT * FROM orders WHERE broker_order_id = ? ORDER BY created_at_ms DESC LIMIT 1')
          .get(brokerOrderId)) as Record<string, unknown> | undefined;
    return row ? rowToOrder(row) : null;
  }

  findNonTerminalOrdersByOptionId(
    optionId: string,
    accountNumber?: string,
    excludeOrderIds?: ReadonlySet<string>,
  ): LocalOrderRecord[] {
    const terminals = [...TERMINAL_ORDER_STATES];
    const placeholders = terminals.map(() => '?').join(', ');
    const trimmedOptId = optionId.trim();
    const rows = accountNumber
      ? (this.db
          .prepare(
            `SELECT * FROM orders
             WHERE LOWER(TRIM(option_id)) = LOWER(?) AND account_number = ? AND state NOT IN (${placeholders})
             ORDER BY created_at_ms ASC`,
          )
          .all(trimmedOptId, accountNumber, ...terminals) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM orders
             WHERE LOWER(TRIM(option_id)) = LOWER(?) AND state NOT IN (${placeholders})
             ORDER BY created_at_ms ASC`,
          )
          .all(trimmedOptId, ...terminals) as Record<string, unknown>[]);
    const records = rows.map(rowToOrder);
    if (!excludeOrderIds || excludeOrderIds.size === 0) return records;
    return records.filter((r) => !excludeOrderIds.has(r.id));
  }

  findLockingOrdersByOptionId(
    optionId: string,
    excludeOrderIds?: ReadonlySet<string>,
    accountNumber?: string,
  ): LocalOrderRecord[] {
    const lockingList = [...CONTRACT_LOCKING_STATES];
    const placeholders = lockingList.map(() => '?').join(', ');
    const trimmedOptId = optionId.trim();
    const targetLower = trimmedOptId.toLowerCase();
    const rows = accountNumber
      ? (this.db
          .prepare(
            `SELECT * FROM orders
             WHERE (LOWER(TRIM(option_id)) = LOWER(?) OR leg_option_ids_json IS NOT NULL)
               AND account_number = ?
               AND state IN (${placeholders})
             ORDER BY created_at_ms ASC`,
          )
          .all(trimmedOptId, accountNumber, ...lockingList) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM orders
             WHERE (LOWER(TRIM(option_id)) = LOWER(?) OR leg_option_ids_json IS NOT NULL)
               AND state IN (${placeholders})
             ORDER BY created_at_ms ASC`,
          )
          .all(trimmedOptId, ...lockingList) as Record<string, unknown>[]);
    const records: LocalOrderRecord[] = [];
    for (const row of rows) {
      const rowOptLower = String(row['option_id'] ?? '').trim().toLowerCase();
      if (rowOptLower !== targetLower) {
        const legs = parsePersistedMultiLegLegs(row['leg_option_ids_json']);
        if (!legs.some((l) => l.optionId.trim().toLowerCase() === targetLower)) {
          continue;
        }
      }
      const order = rowToOrder(row);
      if (excludeOrderIds?.has(order.id)) continue;
      records.push(order);
    }
    return records;
  }

  getOrderMultiLegLegs(orderId: string): PersistedMultiLegLeg[] {
    const row = this.db
      .prepare('SELECT leg_option_ids_json FROM orders WHERE id = ?')
      .get(orderId) as Record<string, unknown> | undefined;
    if (!row) return [];
    return parsePersistedMultiLegLegs(row['leg_option_ids_json']);
  }

  findNonTerminalMultiLegOrders(): Array<{
    order: LocalOrderRecord;
    legs: PersistedMultiLegLeg[];
  }> {
    const terminals = [...TERMINAL_ORDER_STATES];
    const placeholders = terminals.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM orders
         WHERE leg_option_ids_json IS NOT NULL AND state NOT IN (${placeholders})
         ORDER BY created_at_ms ASC`,
      )
      .all(...terminals) as Record<string, unknown>[];
    const out: Array<{ order: LocalOrderRecord; legs: PersistedMultiLegLeg[] }> = [];
    for (const row of rows) {
      const legs = parsePersistedMultiLegLegs(row['leg_option_ids_json']);
      if (legs.length > 0) {
        out.push({ order: rowToOrder(row), legs });
      }
    }
    return out;
  }

  findReconcilingOrSubmittingOrders(): LocalOrderRecord[] {
    if (this.cachedReconcilingOrders !== null) {
      return this.cachedReconcilingOrders.map((o) => ({ ...o }));
    }
    const rows = this.stmtFindReconcilingOrders.all() as Record<string, unknown>[];
    const parsed = rows.map(rowToOrder);
    this.cachedReconcilingOrders = parsed;
    return parsed.map((o) => ({ ...o }));
  }

  findNonTerminalClosingOrdersByOptionId(
    optionId: string,
    accountNumber?: string,
    excludeOrderIds?: ReadonlySet<string>,
  ): LocalOrderRecord[] {
    const terminals = [...TERMINAL_ORDER_STATES];
    const placeholders = terminals.map(() => '?').join(', ');
    const trimmedOptId = optionId.trim();
    const rows = accountNumber
      ? (this.db
          .prepare(
            `SELECT * FROM orders
             WHERE LOWER(TRIM(option_id)) = LOWER(?) AND account_number = ? AND position_effect = 'close' AND state NOT IN (${placeholders})
             ORDER BY created_at_ms ASC`,
          )
          .all(trimmedOptId, accountNumber, ...terminals) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM orders
             WHERE LOWER(TRIM(option_id)) = LOWER(?) AND position_effect = 'close' AND state NOT IN (${placeholders})
             ORDER BY created_at_ms ASC`,
          )
          .all(trimmedOptId, ...terminals) as Record<string, unknown>[]);
    const records = rows.map(rowToOrder);
    if (!excludeOrderIds || excludeOrderIds.size === 0) return records;
    return records.filter((r) => !excludeOrderIds.has(r.id));
  }

  findNonTerminalOrders(): LocalOrderRecord[] {
    const terminals = [...TERMINAL_ORDER_STATES];
    const placeholders = terminals.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM orders WHERE state NOT IN (${placeholders}) ORDER BY created_at_ms DESC`)
      .all(...terminals) as Record<string, unknown>[];
    return rows.map(rowToOrder);
  }

  getBoundBrokerOrderIds(excludeLocalOrderId?: string): Set<string> {
    const rows = excludeLocalOrderId
      ? (this.db
          .prepare('SELECT broker_order_id FROM orders WHERE broker_order_id IS NOT NULL AND id != ?')
          .all(excludeLocalOrderId) as Record<string, unknown>[])
      : (this.db
          .prepare('SELECT broker_order_id FROM orders WHERE broker_order_id IS NOT NULL')
          .all() as Record<string, unknown>[]);
    const set = new Set<string>();
    for (const r of rows) {
      if (r['broker_order_id']) set.add(String(r['broker_order_id']));
    }
    return set;
  }

  listRecentOrders(limit = 100, accountNumber?: string | null): LocalOrderRecord[] {
    if (accountNumber === null) return [];
    const safeLimit = Math.max(1, limit);
    const cacheKey = `${accountNumber ?? '*'}|${safeLimit}`;
    const cached = this.cachedRecentOrdersByKey.get(cacheKey);
    if (cached !== undefined) {
      return cached.map((o) => ({ ...o }));
    }
    const rows = (accountNumber
      ? this.stmtListRecentOrdersByAcct.all(accountNumber, safeLimit)
      : this.stmtListRecentOrdersAll.all(safeLimit)) as Record<string, unknown>[];
    const parsed = rows.map(rowToOrder);
    if (this.cachedRecentOrdersByKey.size >= 16) {
      this.cachedRecentOrdersByKey.clear();
    }
    this.cachedRecentOrdersByKey.set(cacheKey, parsed);
    return parsed.map((o) => ({ ...o }));
  }

  /**
   * Computes gross opening exposure used today (BTO notional & STO collateral/notional for orders
   * that were submitted and not rejected/cancelled with 0 fills).
   */
  computeDailyOpenNotionalUsedCents(
    sinceMs: number,
    accountNumber?: string,
    excludeOrderIds?: ReadonlySet<string>,
    assetClass?: 'option' | 'equity',
  ): number {
    const hasExcludes = Boolean(excludeOrderIds && excludeOrderIds.size > 0);
    const cacheKey = `${sinceMs}|${accountNumber ?? '*'}|${assetClass ?? '*'}`;
    if (!hasExcludes) {
      const cached = this.cachedDailyNotionalByKey.get(cacheKey);
      if (cached !== undefined) {
        return cached;
      }
    }
    const rows = (
      assetClass
        ? accountNumber
          ? this.stmtDailyNotionalByAcctAndAsset.all(sinceMs, accountNumber, assetClass)
          : this.stmtDailyNotionalByAsset.all(sinceMs, assetClass)
        : accountNumber
          ? this.stmtDailyNotionalByAcct.all(sinceMs, accountNumber)
          : this.stmtDailyNotionalAll.all(sinceMs)
    ) as Record<string, unknown>[];

    let totalCents = 0;
    for (const r of rows) {
      if (excludeOrderIds?.has(String(r['id']))) continue;
      const state = String(r['state']) as OrderState;
      if (state === 'PREVIEWED' || state === 'GUARD_REJECTED' || state === 'REJECTED' || state === 'NOT_FOUND_EXPIRED') {
        continue;
      }
      const origQty = Number(r['quantity']);
      const qty = state === 'CANCELLED' ? Number(r['filled_quantity']) : origQty;
      if (qty <= 0) continue;
      const storedExposure = Number(r['opening_exposure_cents'] ?? 0);
      if (storedExposure > 0 && origQty > 0) {
        totalCents += state === 'CANCELLED' ? Math.round((storedExposure * qty) / origQty) : storedExposure;
      } else {
        const priceSubCents = Number(r['limit_price_sub_cents']);
        const multiplier = Number(r['multiplier']);
        totalCents += Math.round((priceSubCents * qty * multiplier) / 100);
      }
    }
    if (!hasExcludes) {
      if (this.cachedDailyNotionalByKey.size >= 16) {
        this.cachedDailyNotionalByKey.clear();
      }
      this.cachedDailyNotionalByKey.set(cacheKey, totalCents);
    }
    return totalCents;
  }

  /**
   * Aggregates recent filled-order execution telemetry from audit_events joined with orders:
   * Step-1 SMART fill rate, average chase hops, average slippage vs submit mid (sub-cents, negative = price improvement),
   * and p50/p95 first-ACK Robinhood broker latency.
   */
  computeExecutionScorecard(accountNumber?: string | null, limit = 200): ExecutionScorecard {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const sql = `SELECT a.order_id, a.payload_json, o.order_type
       FROM audit_events a
       INNER JOIN orders o ON o.id = a.order_id
       WHERE a.event_type IN ('ORDER_FILLED', 'ORDER_RECONCILED')
         AND a.order_id IS NOT NULL${accountNumber ? '\n         AND o.account_number = ?' : ''}
       ORDER BY a.seq DESC
       LIMIT ?`;
    const rows = (accountNumber
      ? this.db.prepare(sql).all(accountNumber, safeLimit * 3)
      : this.db.prepare(sql).all(safeLimit * 3)) as Array<{
      order_id: string;
      payload_json: string;
      order_type: string;
    }>;

    const seenOrders = new Set<string>();
    const ackMsList: number[] = [];
    const slippageList: number[] = [];
    let smartFillCount = 0;
    let smartStep1Count = 0;
    let smartChaseStepsTotal = 0;

    for (const row of rows) {
      if (seenOrders.size >= safeLimit) break;
      if (!row.order_id || seenOrders.has(row.order_id)) continue;
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      const ackMs = payload['timeToFirstAckMs'];
      const slippage = payload['slippageVsMidSubCents'];
      const chaseSteps = payload['chaseSteps'];
      const hasAck = typeof ackMs === 'number' && Number.isFinite(ackMs) && ackMs >= 0;
      const hasSlip = typeof slippage === 'number' && Number.isFinite(slippage);
      if (!hasAck && !hasSlip) continue;

      seenOrders.add(row.order_id);
      if (hasAck) ackMsList.push(Math.round(ackMs));
      if (hasSlip) slippageList.push(Math.round(slippage));
      const effectiveStyle =
        typeof payload['executionStyle'] === 'string' && payload['executionStyle'].length > 0
          ? payload['executionStyle']
          : row.order_type;
      if (effectiveStyle === 'smart_chase') {
        smartFillCount += 1;
        const hops = typeof chaseSteps === 'number' && Number.isFinite(chaseSteps) && chaseSteps >= 0
          ? Math.trunc(chaseSteps)
          : 0;
        smartChaseStepsTotal += hops;
        if (hops === 0) smartStep1Count += 1;
      }
    }

    ackMsList.sort((a, b) => a - b);
    const percentile = (sorted: number[], p: number): number | null => {
      if (sorted.length === 0) return null;
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
      return sorted[idx]!;
    };

    const avgSlippageVsMidSubCents =
      slippageList.length > 0
        ? Math.round(slippageList.reduce((acc, v) => acc + v, 0) / slippageList.length)
        : null;

    return {
      sampleCount: seenOrders.size,
      smartFillCount,
      step1FillRatePct:
        smartFillCount > 0 ? Math.round((smartStep1Count / smartFillCount) * 1000) / 10 : null,
      avgChaseSteps:
        smartFillCount > 0 ? Math.round((smartChaseStepsTotal / smartFillCount) * 100) / 100 : null,
      avgSlippageVsMidSubCents,
      p50AckMs: percentile(ackMsList, 0.5),
      p95AckMs: percentile(ackMsList, 0.95),
    };
  }

  // -------------------------------------------------------------------------
  // Sagas
  // -------------------------------------------------------------------------

  insertSaga(saga: SagaRecord): SagaRecord {
    this.db
      .prepare(
        `INSERT INTO sagas (id, saga_type, account_number, option_id, state, context_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        saga.id,
        saga.sagaType,
        saga.accountNumber,
        saga.optionId,
        saga.state,
        JSON.stringify(sanitizeAuditPayload(saga.context)),
        saga.createdAtMs,
        saga.updatedAtMs,
      );
    return saga;
  }

  updateSaga(
    id: string,
    patch: { state?: SagaRecord['state']; context?: Record<string, unknown>; updatedAtMs: number },
  ): SagaRecord | null {
    const sets: string[] = ['updated_at_ms = ?'];
    const values: SQLInputValue[] = [patch.updatedAtMs];
    if (patch.state !== undefined) {
      sets.push('state = ?');
      values.push(patch.state);
    }
    if (patch.context !== undefined) {
      sets.push('context_json = ?');
      values.push(JSON.stringify(sanitizeAuditPayload(patch.context)));
    }
    values.push(id);
    this.db.prepare(`UPDATE sagas SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.getSaga(id);
  }

  getSaga(id: string): SagaRecord | null {
    const row = this.db.prepare('SELECT * FROM sagas WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToSaga(row) : null;
  }

  listActiveSagas(): SagaRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM sagas WHERE state = 'RUNNING' ORDER BY created_at_ms ASC")
      .all() as Record<string, unknown>[];
    return rows.map(rowToSaga);
  }

  listActiveSagasForOption(optionId: string, accountNumber?: string): SagaRecord[] {
    const trimmedOptId = optionId.trim();
    const rows = accountNumber
      ? (this.db
          .prepare(
            "SELECT * FROM sagas WHERE LOWER(TRIM(option_id)) = LOWER(?) AND account_number = ? AND state = 'RUNNING' ORDER BY created_at_ms ASC",
          )
          .all(trimmedOptId, accountNumber) as Record<string, unknown>[])
      : (this.db
          .prepare(
            "SELECT * FROM sagas WHERE LOWER(TRIM(option_id)) = LOWER(?) AND state = 'RUNNING' ORDER BY created_at_ms ASC",
          )
          .all(trimmedOptId) as Record<string, unknown>[]);
    return rows.map(rowToSaga);
  }

  hasRunningSaga(optionId: string, excludeSagaId?: string, accountNumber?: string): boolean {
    const conditions = ['LOWER(TRIM(option_id)) = LOWER(?)', "state = 'RUNNING'"];
    const params: SQLInputValue[] = [optionId.trim()];
    if (accountNumber) {
      conditions.push('account_number = ?');
      params.push(accountNumber);
    }
    if (excludeSagaId) {
      conditions.push('id != ?');
      params.push(excludeSagaId);
    }
    const row = this.db
      .prepare(`SELECT 1 FROM sagas WHERE ${conditions.join(' AND ')} LIMIT 1`)
      .get(...params) as Record<string, unknown> | undefined;
    return Boolean(row);
  }

  hasRunningFlattenSaga(optionId: string, excludeSagaId?: string, accountNumber?: string): boolean {
    const conditions = [
      'LOWER(TRIM(option_id)) = LOWER(?)',
      "saga_type = 'FLATTEN'",
      "state = 'RUNNING'",
    ];
    const params: SQLInputValue[] = [optionId.trim()];
    if (accountNumber) {
      conditions.push('account_number = ?');
      params.push(accountNumber);
    }
    if (excludeSagaId) {
      conditions.push('id != ?');
      params.push(excludeSagaId);
    }
    const row = this.db
      .prepare(`SELECT 1 FROM sagas WHERE ${conditions.join(' AND ')} LIMIT 1`)
      .get(...params) as Record<string, unknown> | undefined;
    return Boolean(row);
  }

  // -------------------------------------------------------------------------
  // Risk Policy
  // -------------------------------------------------------------------------

  getRiskPolicy(): RiskPolicy {
    if (this.cachedRiskPolicy !== null) {
      return { ...this.cachedRiskPolicy };
    }
    const row = this.db.prepare('SELECT policy_json FROM risk_policy WHERE id = 1').get() as
      | Record<string, unknown>
      | undefined;
    let policy: RiskPolicy = { ...DEFAULT_RISK_POLICY };
    if (row) {
      try {
        const parsed = RiskPolicySchema.safeParse(JSON.parse(String(row['policy_json'])));
        if (parsed.success) {
          policy = parsed.data;
        }
      } catch {
        // fall back to DEFAULT_RISK_POLICY
      }
    }
    this.cachedRiskPolicy = policy;
    return { ...policy };
  }

  getRiskPolicyUpdatedAtMs(): number {
    const row = this.db.prepare('SELECT updated_at_ms FROM risk_policy WHERE id = 1').get() as
      | { updated_at_ms?: number | bigint }
      | undefined;
    if (!row || row.updated_at_ms === undefined || row.updated_at_ms === null) {
      return 0;
    }
    const ts = Number(row.updated_at_ms);
    return Number.isFinite(ts) ? ts : 0;
  }

  saveRiskPolicy(policy: RiskPolicy, nowMs: number): RiskPolicy {
    const valid = RiskPolicySchema.parse(policy);
    this.db
      .prepare(
        `INSERT INTO risk_policy (id, policy_json, updated_at_ms)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET policy_json = excluded.policy_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(JSON.stringify(valid), nowMs);
    this.cachedRiskPolicy = { ...valid };
    return { ...valid };
  }

  // -------------------------------------------------------------------------
  // Audit Events (Lean Append-Only)
  // -------------------------------------------------------------------------

  appendAuditEvent(input: {
    tsMs: number;
    eventType: string;
    correlationId: string;
    refId?: string | null;
    orderId?: string | null;
    payload: Record<string, unknown>;
  }): AuditEvent {
    const sanitized = sanitizeAuditPayload(input.payload) as Record<string, unknown>;
    const res = this.db
      .prepare(
        `INSERT INTO audit_events (ts_ms, event_type, correlation_id, ref_id, order_id, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tsMs,
        input.eventType,
        input.correlationId,
        input.refId ?? null,
        input.orderId ?? null,
        JSON.stringify(sanitized),
      );

    return {
      seq: Number(res.lastInsertRowid),
      tsMs: input.tsMs,
      eventType: input.eventType,
      correlationId: input.correlationId,
      refId: input.refId ?? null,
      orderId: input.orderId ?? null,
      payload: sanitized,
    };
  }

  listAuditEvents(limit = 120, offset = 0): AuditEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_events ORDER BY seq DESC LIMIT ? OFFSET ?')
      .all(Math.max(1, Math.min(1000, limit)), Math.max(0, offset)) as Record<string, unknown>[];
    return rows.map(rowToAuditEvent);
  }

  // -------------------------------------------------------------------------
  // Underlying Price Triggers & OCO Brackets
  // -------------------------------------------------------------------------

  private rowToPriceTrigger(row: Record<string, unknown>): PriceTrigger {
    const rawBasis = String(row['price_basis'] ?? 'UNDERLYING');
    const priceBasis: TriggerPriceBasis = rawBasis === 'OPTION_MARK' ? 'OPTION_MARK' : 'UNDERLYING';
    const rawRole = String(row['trigger_role'] ?? 'EXIT');
    const triggerRole: TriggerRole =
      rawRole === 'ENTRY_BUY' || rawRole === 'ENTRY_SELL' ? rawRole : 'EXIT';
    const rawAssetClass = String(row['asset_class'] ?? 'option');
    const assetClass: AssetClass = rawAssetClass === 'equity' ? 'equity' : 'option';
    return {
      id: String(row['id']),
      ocoGroupId: row['oco_group_id'] != null ? String(row['oco_group_id']) : null,
      accountNumber: String(row['account_number']),
      assetClass,
      optionId: String(row['option_id']),
      contractLabel: String(row['contract_label']),
      underlyingSymbol: String(row['underlying_symbol']),
      positionType: String(row['position_type']) === 'short' ? 'short' : 'long',
      priceBasis,
      triggerRole,
      quantity: row['quantity'] != null ? Number(row['quantity']) : null,
      condition: String(row['condition']) as TriggerCondition,
      targetUnderlyingSubCents: Number(row['target_underlying_sub_cents']),
      trailOffsetSubCents:
        row['trail_offset_sub_cents'] != null ? Number(row['trail_offset_sub_cents']) : null,
      trailPercentBps:
        row['trail_percent_bps'] != null ? Number(row['trail_percent_bps']) : null,
      trailWatermarkSubCents:
        row['trail_watermark_sub_cents'] != null ? Number(row['trail_watermark_sub_cents']) : null,
      exitPercent: Number(row['exit_percent']),
      exitStyle: String(row['exit_style']) as TriggerExitStyle,
      confirmTicks: Number(row['confirm_ticks']),
      consecutiveHits: Number(row['consecutive_hits']),
      lastObservedUnderlyingSubCents:
        row['last_observed_underlying_sub_cents'] != null
          ? Number(row['last_observed_underlying_sub_cents'])
          : null,
      status: String(row['status']) as TriggerStatus,
      firedOrderId: row['fired_order_id'] != null ? String(row['fired_order_id']) : null,
      ...(row['fired_ref_id'] != null ? { firedRefId: String(row['fired_ref_id']) } : {}),
      statusReason: row['status_reason'] != null ? String(row['status_reason']) : null,
      createdAtMs: Number(row['created_at_ms']),
      updatedAtMs: Number(row['updated_at_ms']),
    };
  }

  insertPriceTrigger(trigger: PriceTrigger): void {
    this.db
      .prepare(
        `INSERT INTO price_triggers (
          id, oco_group_id, account_number, asset_class, option_id, contract_label, underlying_symbol,
          position_type, price_basis, trigger_role, quantity, condition,
          target_underlying_sub_cents, trail_offset_sub_cents, trail_percent_bps,
          trail_watermark_sub_cents, exit_percent, exit_style,
          confirm_ticks, consecutive_hits, last_observed_underlying_sub_cents, status,
          fired_order_id, fired_ref_id, status_reason, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        trigger.id,
        trigger.ocoGroupId,
        trigger.accountNumber,
        trigger.assetClass ?? 'option',
        trigger.optionId,
        trigger.contractLabel,
        trigger.underlyingSymbol,
        trigger.positionType,
        trigger.priceBasis ?? 'UNDERLYING',
        trigger.triggerRole ?? 'EXIT',
        trigger.quantity ?? null,
        trigger.condition,
        trigger.targetUnderlyingSubCents,
        trigger.trailOffsetSubCents ?? null,
        trigger.trailPercentBps ?? null,
        trigger.trailWatermarkSubCents ?? null,
        trigger.exitPercent,
        trigger.exitStyle,
        trigger.confirmTicks,
        trigger.consecutiveHits,
        trigger.lastObservedUnderlyingSubCents,
        trigger.status,
        trigger.firedOrderId,
        trigger.firedRefId ?? null,
        trigger.statusReason ? sanitizeSensitiveText(trigger.statusReason) : null,
        trigger.createdAtMs,
        trigger.updatedAtMs,
      );
    this.invalidateTriggerCaches();
  }

  findPriceTriggerById(id: string): PriceTrigger | null {
    const row = this.db.prepare('SELECT * FROM price_triggers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToPriceTrigger(row) : null;
  }

  findArmedPriceTriggers(): PriceTrigger[] {
    if (this.cachedArmedTriggers !== null) {
      return this.cachedArmedTriggers.map((t) => ({ ...t }));
    }
    const rows = this.stmtFindArmedTriggers.all() as Record<string, unknown>[];
    const parsed = rows.map((r) => this.rowToPriceTrigger(r));
    this.cachedArmedTriggers = parsed;
    return parsed.map((t) => ({ ...t }));
  }

  findTriggeredPriceTriggers(): PriceTrigger[] {
    if (this.cachedTriggeredTriggers !== null) {
      return this.cachedTriggeredTriggers.map((t) => ({ ...t }));
    }
    const rows = this.stmtFindTriggeredTriggers.all() as Record<string, unknown>[];
    const parsed = rows.map((r) => this.rowToPriceTrigger(r));
    this.cachedTriggeredTriggers = parsed;
    return parsed.map((t) => ({ ...t }));
  }

  findCancelledOcoPriceTriggersForContract(
    accountNumber: string,
    optionId: string,
  ): PriceTrigger[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM price_triggers WHERE status = 'CANCELLED_OCO' AND account_number = ? AND LOWER(TRIM(option_id)) = LOWER(?) ORDER BY created_at_ms ASC",
      )
      .all(accountNumber, optionId.trim()) as Record<string, unknown>[];
    return rows.map((r) => this.rowToPriceTrigger(r));
  }

  findPriceTriggersByOcoGroup(ocoGroupId: string): PriceTrigger[] {
    const rows = this.db
      .prepare('SELECT * FROM price_triggers WHERE oco_group_id = ? ORDER BY created_at_ms ASC')
      .all(ocoGroupId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToPriceTrigger(r));
  }

  listPriceTriggers(limit = 100, accountNumber?: string | null): PriceTrigger[] {
    if (accountNumber === null) return [];
    const safeLimit = Math.max(1, Math.min(500, limit));
    const cacheKey = `${accountNumber ?? '*'}|${safeLimit}`;
    const cached = this.cachedTriggersListByKey.get(cacheKey);
    if (cached !== undefined) {
      return cached.map((t) => ({ ...t }));
    }
    const rows = (accountNumber
      ? this.stmtListTriggersByAcct.all(accountNumber, safeLimit)
      : this.stmtListTriggersAll.all(safeLimit)) as Record<string, unknown>[];
    const parsed = rows.map((r) => this.rowToPriceTrigger(r));
    if (this.cachedTriggersListByKey.size >= 16) {
      this.cachedTriggersListByKey.clear();
    }
    this.cachedTriggersListByKey.set(cacheKey, parsed);
    return parsed.map((t) => ({ ...t }));
  }

  updatePriceTrigger(
    id: string,
    patch: {
      priceBasis?: TriggerPriceBasis;
      triggerRole?: TriggerRole;
      quantity?: number | null;
      exitPercent?: number;
      targetUnderlyingSubCents?: number;
      trailOffsetSubCents?: number | null;
      trailPercentBps?: number | null;
      trailWatermarkSubCents?: number | null;
      consecutiveHits?: number;
      lastObservedUnderlyingSubCents?: number | null;
      status?: TriggerStatus;
      firedOrderId?: string | null;
      firedRefId?: string | null;
      statusReason?: string | null;
      updatedAtMs: number;
    },
  ): PriceTrigger | null {
    const sets: string[] = ['updated_at_ms = ?'];
    const params: SQLInputValue[] = [patch.updatedAtMs];
    if (patch.priceBasis !== undefined) {
      sets.push('price_basis = ?');
      params.push(patch.priceBasis);
    }
    if (patch.triggerRole !== undefined) {
      sets.push('trigger_role = ?');
      params.push(patch.triggerRole);
    }
    if (patch.quantity !== undefined) {
      sets.push('quantity = ?');
      params.push(patch.quantity);
    }
    if (patch.exitPercent !== undefined) {
      sets.push('exit_percent = ?');
      params.push(patch.exitPercent);
    }
    if (patch.targetUnderlyingSubCents !== undefined) {
      sets.push('target_underlying_sub_cents = ?');
      params.push(patch.targetUnderlyingSubCents);
    }
    if (patch.trailOffsetSubCents !== undefined) {
      sets.push('trail_offset_sub_cents = ?');
      params.push(patch.trailOffsetSubCents);
    }
    if (patch.trailPercentBps !== undefined) {
      sets.push('trail_percent_bps = ?');
      params.push(patch.trailPercentBps);
    }
    if (patch.trailWatermarkSubCents !== undefined) {
      sets.push('trail_watermark_sub_cents = ?');
      params.push(patch.trailWatermarkSubCents);
    }
    if (patch.consecutiveHits !== undefined) {
      sets.push('consecutive_hits = ?');
      params.push(patch.consecutiveHits);
    }
    if (patch.lastObservedUnderlyingSubCents !== undefined) {
      sets.push('last_observed_underlying_sub_cents = ?');
      params.push(patch.lastObservedUnderlyingSubCents);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.firedOrderId !== undefined) {
      sets.push('fired_order_id = ?');
      params.push(patch.firedOrderId);
    }
    if (patch.firedRefId !== undefined) {
      sets.push('fired_ref_id = ?');
      params.push(patch.firedRefId);
    }
    if (patch.statusReason !== undefined) {
      sets.push('status_reason = ?');
      params.push(patch.statusReason ? sanitizeSensitiveText(patch.statusReason) : null);
    }
    params.push(id);
    this.db.prepare(`UPDATE price_triggers SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    this.invalidateTriggerCaches();
    return this.findPriceTriggerById(id);
  }

  /**
   * Atomically claims an ARMED trigger (setting TRIGGERED) and cancels all armed OCO siblings
   * in one synchronous BEGIN IMMEDIATE transaction, returning both the claimed trigger and the
   * exact sibling IDs cancelled in that transaction. Returns null if already claimed/cancelled.
   */
  tryFirePriceTriggerWithSiblings(
    id: string,
    ocoGroupId: string | null,
    observedSubCents: number,
    nowMs: number,
    firedRefId?: string,
  ): { trigger: PriceTrigger; cancelledSiblingIds: string[] } | null {
    return this.runImmediateTransaction(() => {
      const existing = this.findPriceTriggerById(id);
      if (!existing || existing.status !== 'ARMED') {
        return null;
      }
      this.db
        .prepare(
          `UPDATE price_triggers
           SET status = 'TRIGGERED', last_observed_underlying_sub_cents = ?, fired_ref_id = COALESCE(?, fired_ref_id), updated_at_ms = ?
           WHERE id = ? AND status = 'ARMED'`,
        )
        .run(observedSubCents, firedRefId ?? null, nowMs, id);

      const cancelledSiblingIds: string[] = [];
      if (ocoGroupId) {
        const armedSiblings = this.db
          .prepare(
            `SELECT id FROM price_triggers
             WHERE oco_group_id = ? AND id != ? AND status = 'ARMED'`,
          )
          .all(ocoGroupId, id) as Array<Record<string, unknown>>;
        for (const s of armedSiblings) {
          if (s['id']) cancelledSiblingIds.push(String(s['id']));
        }
        if (cancelledSiblingIds.length > 0) {
          this.db
            .prepare(
              `UPDATE price_triggers
               SET status = 'CANCELLED_OCO', status_reason = 'Cancelled automatically when OCO sibling fired', updated_at_ms = ?
               WHERE oco_group_id = ? AND id != ? AND status = 'ARMED'`,
            )
            .run(nowMs, ocoGroupId, id);
        }
      }

      this.invalidateTriggerCaches();
      const claimed = this.findPriceTriggerById(id);
      return claimed ? { trigger: claimed, cancelledSiblingIds } : null;
    });
  }

  /**
   * Atomically claims a primary ARMED trigger AND any simultaneous coalesced ARMED triggers
   * in ONE synchronous BEGIN IMMEDIATE transaction, persisting the shared `sharedRefId` onto
   * every claimed trigger before order submission so crash recovery never orphans coalesced
   * triggers or re-arms their cancelled OCO siblings.
   */
  tryFirePriceTriggerBatchWithSiblings(
    primary: { id: string; ocoGroupId: string | null },
    extras: ReadonlyArray<{ id: string; ocoGroupId: string | null; expectedTargetSubCents: number }>,
    observedSubCents: number,
    sharedRefId: string,
    nowMs: number,
  ): { primary: PriceTrigger; extras: PriceTrigger[]; cancelledSiblingIds: string[] } | null {
    return this.runImmediateTransaction(() => {
      const existingPrimary = this.findPriceTriggerById(primary.id);
      if (!existingPrimary || existingPrimary.status !== 'ARMED') {
        return null;
      }

      const updateClaimStmt = this.db.prepare(
        `UPDATE price_triggers
         SET status = 'TRIGGERED', last_observed_underlying_sub_cents = ?, fired_ref_id = ?, updated_at_ms = ?
         WHERE id = ? AND status = 'ARMED'`,
      );
      const selectArmedSiblingsStmt = this.db.prepare(
        `SELECT id FROM price_triggers
         WHERE oco_group_id = ? AND id != ? AND status = 'ARMED'`,
      );
      const cancelArmedSiblingsStmt = this.db.prepare(
        `UPDATE price_triggers
         SET status = 'CANCELLED_OCO', status_reason = 'Cancelled automatically when OCO sibling fired', updated_at_ms = ?
         WHERE oco_group_id = ? AND id != ? AND status = 'ARMED'`,
      );

      const cancelledSiblingSet = new Set<string>();
      const claimOne = (id: string, ocoGroupId: string | null): boolean => {
        const res = updateClaimStmt.run(observedSubCents, sharedRefId, nowMs, id);
        if (Number(res.changes) === 0) return false;
        if (ocoGroupId) {
          const armedSiblings = selectArmedSiblingsStmt.all(ocoGroupId, id) as Array<
            Record<string, unknown>
          >;
          const ids: string[] = [];
          for (const s of armedSiblings) {
            if (s['id']) {
              const sid = String(s['id']);
              ids.push(sid);
              cancelledSiblingSet.add(sid);
            }
          }
          if (ids.length > 0) {
            cancelArmedSiblingsStmt.run(nowMs, ocoGroupId, id);
          }
        }
        return true;
      };

      if (!claimOne(primary.id, primary.ocoGroupId)) {
        return null;
      }

      const claimedExtraIds: string[] = [];
      for (const extra of extras) {
        const curExtra = this.findPriceTriggerById(extra.id);
        if (
          !curExtra ||
          curExtra.status !== 'ARMED' ||
          curExtra.targetUnderlyingSubCents !== extra.expectedTargetSubCents
        ) {
          continue;
        }
        if (claimOne(extra.id, extra.ocoGroupId)) {
          claimedExtraIds.push(extra.id);
        }
      }

      this.invalidateTriggerCaches();
      const claimedPrimary = this.findPriceTriggerById(primary.id);
      if (!claimedPrimary) return null;
      const claimedExtras: PriceTrigger[] = [];
      for (const extraId of claimedExtraIds) {
        const row = this.findPriceTriggerById(extraId);
        if (row) claimedExtras.push(row);
      }
      return {
        primary: claimedPrimary,
        extras: claimedExtras,
        cancelledSiblingIds: [...cancelledSiblingSet],
      };
    });
  }

  /**
   * Atomically claims an ARMED trigger (setting TRIGGERED) and cancels all armed OCO siblings
   * in one synchronous BEGIN IMMEDIATE transaction. Returns null if already claimed/cancelled.
   */
  tryFirePriceTrigger(
    id: string,
    ocoGroupId: string | null,
    observedSubCents: number,
    nowMs: number,
  ): PriceTrigger | null {
    const res = this.tryFirePriceTriggerWithSiblings(id, ocoGroupId, observedSubCents, nowMs);
    return res ? res.trigger : null;
  }

  // -------------------------------------------------------------------------
  // Persistent User Watchlist Overrides (Add / Remove Tickers)
  // -------------------------------------------------------------------------

  getWatchlistOverridesVersion(): number {
    return this.watchlistOverridesVersion;
  }

  getWatchlistOverridesWithMeta(): { added: string[]; removed: string[]; updatedAtMs: number } {
    if (this.cachedWatchlistOverrides !== null) {
      return {
        added: [...this.cachedWatchlistOverrides.added],
        removed: [...this.cachedWatchlistOverrides.removed],
        updatedAtMs: this.cachedWatchlistOverrides.updatedAtMs,
      };
    }
    const row = this.stmtGetWatchlistOverrides.get() as
      | { added_json?: string; removed_json?: string; updated_at_ms?: number | bigint }
      | undefined;
    if (!row) {
      this.cachedWatchlistOverrides = { added: [], removed: [], updatedAtMs: 0 };
      return { added: [], removed: [], updatedAtMs: 0 };
    }
    const parseList = (raw?: string): string[] => {
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed
          .map((x) => (typeof x === 'string' ? x.trim().toUpperCase() : ''))
          .filter((x) => x.length > 0);
      } catch {
        return [];
      }
    };
    const ts = Number(row.updated_at_ms ?? 0);
    const parsed = {
      added: parseList(row.added_json),
      removed: parseList(row.removed_json),
      updatedAtMs: Number.isFinite(ts) ? ts : 0,
    };
    this.cachedWatchlistOverrides = parsed;
    return {
      added: [...parsed.added],
      removed: [...parsed.removed],
      updatedAtMs: parsed.updatedAtMs,
    };
  }

  getWatchlistOverrides(): { added: string[]; removed: string[] } {
    const { added, removed } = this.getWatchlistOverridesWithMeta();
    return { added, removed };
  }

  private saveWatchlistOverrides(
    added: string[],
    removed: string[],
    nowMs: number,
  ): { added: string[]; removed: string[] } {
    this.stmtSaveWatchlistOverrides.run(JSON.stringify(added), JSON.stringify(removed), nowMs);
    this.cachedWatchlistOverrides = {
      added: [...added],
      removed: [...removed],
      updatedAtMs: nowMs,
    };
    this.watchlistOverridesVersion += 1;
    return { added: [...added], removed: [...removed] };
  }

  setWatchlistOverrides(
    added: string[],
    removed: string[],
    nowMs: number,
  ): { added: string[]; removed: string[] } {
    const normalize = (items: string[]): string[] => {
      const out: string[] = [];
      const seen = new Set<string>();
      for (const raw of items) {
        if (typeof raw !== 'string') continue;
        const sym = raw.trim().toUpperCase();
        if (sym && !seen.has(sym)) {
          seen.add(sym);
          out.push(sym);
        }
      }
      return out;
    };
    return this.saveWatchlistOverrides(normalize(added), normalize(removed), nowMs);
  }

  addWatchlistSymbol(symbol: string, nowMs: number): { added: string[]; removed: string[] } {
    const upper = symbol.trim().toUpperCase();
    const cur = this.getWatchlistOverrides();
    const removed = cur.removed.filter((s) => s !== upper);
    const added = cur.added.includes(upper) ? cur.added : [...cur.added, upper];
    return this.saveWatchlistOverrides(added, removed, nowMs);
  }

  removeWatchlistSymbol(symbol: string, nowMs: number): { added: string[]; removed: string[] } {
    const upper = symbol.trim().toUpperCase();
    const cur = this.getWatchlistOverrides();
    const added = cur.added.filter((s) => s !== upper);
    const removed = cur.removed.includes(upper) ? cur.removed : [...cur.removed, upper];
    return this.saveWatchlistOverrides(added, removed, nowMs);
  }

  // -------------------------------------------------------------------------
  // Persistent UI Preferences (Shallow-Merged JSON Object)
  // -------------------------------------------------------------------------

  getUiPreferencesWithMeta(): { preferences: Record<string, unknown>; updatedAtMs: number } {
    if (this.cachedUiPreferences !== null) {
      return {
        preferences: { ...this.cachedUiPreferences.preferences },
        updatedAtMs: this.cachedUiPreferences.updatedAtMs,
      };
    }
    const row = this.stmtGetUiPreferences.get() as
      | { prefs_json?: string; updated_at_ms?: number | bigint }
      | undefined;
    if (!row) {
      this.cachedUiPreferences = { preferences: {}, updatedAtMs: 0 };
      return { preferences: {}, updatedAtMs: 0 };
    }
    const ts = Number(row.updated_at_ms ?? 0);
    const updatedAtMs = Number.isFinite(ts) ? ts : 0;
    if (!row.prefs_json) {
      this.cachedUiPreferences = { preferences: {}, updatedAtMs };
      return { preferences: {}, updatedAtMs };
    }
    try {
      const parsed: unknown = JSON.parse(row.prefs_json);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const prefs = parsed as Record<string, unknown>;
        this.cachedUiPreferences = { preferences: { ...prefs }, updatedAtMs };
        return { preferences: { ...prefs }, updatedAtMs };
      }
      this.cachedUiPreferences = { preferences: {}, updatedAtMs };
      return { preferences: {}, updatedAtMs };
    } catch {
      this.cachedUiPreferences = { preferences: {}, updatedAtMs };
      return { preferences: {}, updatedAtMs };
    }
  }

  getUiPreferences(): Record<string, unknown> {
    return this.getUiPreferencesWithMeta().preferences;
  }

  mergeUiPreferences(patch: Record<string, unknown>, nowMs: number): Record<string, unknown> {
    return this.runImmediateTransaction(() => {
      const current = this.getUiPreferences();
      const merged: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(patch)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (value === undefined) continue;
        merged[key] = value;
      }
      this.stmtSaveUiPreferences.run(JSON.stringify(merged), nowMs);
      this.cachedUiPreferences = { preferences: { ...merged }, updatedAtMs: nowMs };
      return merged;
    });
  }

  pruneAuditEvents(opts?: {
    maxRows?: number;
    maxAgeMs?: number;
    batchSize?: number;
    nowMs?: number;
  }): number {
    const maxRows = opts?.maxRows ?? 50_000;
    const maxAgeMs = opts?.maxAgeMs ?? 30 * 86_400_000;
    const batchSize = opts?.batchSize ?? 5_000;
    const cutoffMs = (opts?.nowMs ?? Date.now()) - maxAgeMs;
    const info = this.db
      .prepare(
        `DELETE FROM audit_events
         WHERE seq IN (
           SELECT seq FROM audit_events
           WHERE ts_ms < ?
              OR seq <= COALESCE((SELECT seq FROM audit_events ORDER BY seq DESC LIMIT 1 OFFSET ?), 0)
           ORDER BY seq ASC
           LIMIT ?
         )`,
      )
      .run(cutoffMs, maxRows, batchSize);
    return Number(info.changes);
  }

  close(): void {
    try {
      this.pruneAuditEvents();
      this.db.exec('PRAGMA optimize');
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // ignore checkpoint failures on in-memory or already-closed DB
    }
    this.db.close();
  }
}
