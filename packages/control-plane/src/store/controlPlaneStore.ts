import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { DesktopReleaseAsset, DesktopReleasePlatform } from '@better-robinhood/shared';

export interface ControlPlaneUser {
  id: string;
  discordUserId: string;
  discordUsername: string;
  discordAvatar: string | null;
  entitlementActive: boolean;
  entitlementRoles: string[];
  entitlementCheckedAtMs: number | null;
}

export interface WebSessionRecord {
  tokenHash: string;
  userId: string;
  csrfTokenHash: string;
  expiresAtMs: number;
}

export interface PendingOAuthState {
  stateHash: string;
  mode: 'web' | 'desktop';
  desktopPort: number | null;
  desktopState: string | null;
  codeChallenge: string | null;
  nextPath: string | null;
  expiresAtMs: number;
}

export interface DesktopAuthCodeRecord {
  codeHash: string;
  userId: string;
  codeChallenge: string;
  desktopPort: number;
  expiresAtMs: number;
}

export interface DesktopRefreshTokenRecord {
  tokenHash: string;
  userId: string;
  deviceLabel: string | null;
  revokedAtMs: number | null;
  expiresAtMs: number;
}

export type ReleaseAssetKind = 'installer' | 'update' | 'blockmap';

export interface StoredReleaseRecord extends DesktopReleaseAsset {
  assetKind: ReleaseAssetKind;
  objectKey: string;
  metadataYml: string | null;
}

export interface ControlPlaneStore {
  init(): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;

  upsertUser(input: {
    discordUserId: string;
    discordUsername: string;
    discordAvatar: string | null;
    entitlementActive: boolean;
    entitlementRoles: string[];
    entitlementCheckedAtMs: number;
  }): Promise<ControlPlaneUser>;
  getUserById(userId: string): Promise<ControlPlaneUser | null>;
  updateUserEntitlement(
    userId: string,
    entitlementActive: boolean,
    entitlementRoles: string[],
    checkedAtMs: number,
  ): Promise<ControlPlaneUser | null>;

  createWebSession(rec: WebSessionRecord): Promise<void>;
  getWebSession(tokenHash: string, nowMs: number): Promise<WebSessionRecord | null>;
  getWebSessionWithUser(
    tokenHash: string,
    nowMs: number,
  ): Promise<{ session: WebSessionRecord; user: ControlPlaneUser } | null>;
  deleteWebSession(tokenHash: string): Promise<void>;

  pruneExpiredAuthArtifacts(nowMs: number, refreshRetentionMs?: number): Promise<number>;

  saveOAuthState(rec: PendingOAuthState): Promise<void>;
  consumeOAuthState(stateHash: string, nowMs: number): Promise<PendingOAuthState | null>;

  saveDesktopAuthCode(rec: DesktopAuthCodeRecord): Promise<void>;
  consumeDesktopAuthCode(codeHash: string, nowMs: number): Promise<DesktopAuthCodeRecord | null>;

  saveDesktopRefreshToken(rec: DesktopRefreshTokenRecord): Promise<void>;
  rotateDesktopRefreshToken(
    oldTokenHash: string,
    newRec: Omit<DesktopRefreshTokenRecord, 'userId'>,
    nowMs: number,
  ): Promise<DesktopRefreshTokenRecord | null>;
  revokeDesktopRefreshToken(tokenHash: string, nowMs: number): Promise<void>;

  upsertRelease(release: StoredReleaseRecord): Promise<void>;
  listLatestReleases(assetKind?: ReleaseAssetKind): Promise<StoredReleaseRecord[]>;
  getLatestReleaseForPlatform(
    platform: DesktopReleasePlatform,
    assetKind?: ReleaseAssetKind,
  ): Promise<StoredReleaseRecord | null>;
  getReleaseByFilename(
    platform: DesktopReleasePlatform,
    filename: string,
  ): Promise<StoredReleaseRecord | null>;

  getUserPreferences(userId: string): Promise<Record<string, unknown>>;
  setUserPreferences(userId: string, prefs: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export class InMemoryControlPlaneStore implements ControlPlaneStore {
  private readonly usersById = new Map<string, ControlPlaneUser>();
  private readonly userIdByDiscord = new Map<string, string>();
  private readonly webSessions = new Map<string, WebSessionRecord>();
  private readonly oauthStates = new Map<string, PendingOAuthState>();
  private readonly desktopCodes = new Map<string, DesktopAuthCodeRecord>();
  private readonly refreshTokens = new Map<string, DesktopRefreshTokenRecord>();
  private readonly releases = new Map<string, StoredReleaseRecord>();
  private readonly userPrefs = new Map<string, Record<string, unknown>>();

  async init(): Promise<void> {
    // In-memory store needs no initialization
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    // No external connections
  }

  async upsertUser(input: {
    discordUserId: string;
    discordUsername: string;
    discordAvatar: string | null;
    entitlementActive: boolean;
    entitlementRoles: string[];
    entitlementCheckedAtMs: number;
  }): Promise<ControlPlaneUser> {
    const existingId = this.userIdByDiscord.get(input.discordUserId);
    const id = existingId ?? randomUUID();
    const user: ControlPlaneUser = {
      id,
      discordUserId: input.discordUserId,
      discordUsername: input.discordUsername,
      discordAvatar: input.discordAvatar,
      entitlementActive: input.entitlementActive,
      entitlementRoles: [...input.entitlementRoles],
      entitlementCheckedAtMs: input.entitlementCheckedAtMs,
    };
    this.usersById.set(id, user);
    this.userIdByDiscord.set(input.discordUserId, id);
    return { ...user, entitlementRoles: [...user.entitlementRoles] };
  }

  async getUserById(userId: string): Promise<ControlPlaneUser | null> {
    const u = this.usersById.get(userId);
    return u ? { ...u, entitlementRoles: [...u.entitlementRoles] } : null;
  }

  async updateUserEntitlement(
    userId: string,
    entitlementActive: boolean,
    entitlementRoles: string[],
    checkedAtMs: number,
  ): Promise<ControlPlaneUser | null> {
    const u = this.usersById.get(userId);
    if (!u) return null;
    u.entitlementActive = entitlementActive;
    u.entitlementRoles = [...entitlementRoles];
    u.entitlementCheckedAtMs = checkedAtMs;
    return { ...u, entitlementRoles: [...u.entitlementRoles] };
  }

  async createWebSession(rec: WebSessionRecord): Promise<void> {
    this.webSessions.set(rec.tokenHash, { ...rec });
  }

  async getWebSession(tokenHash: string, nowMs: number): Promise<WebSessionRecord | null> {
    const rec = this.webSessions.get(tokenHash);
    if (!rec) return null;
    if (rec.expiresAtMs <= nowMs) {
      this.webSessions.delete(tokenHash);
      return null;
    }
    return { ...rec };
  }

  async getWebSessionWithUser(
    tokenHash: string,
    nowMs: number,
  ): Promise<{ session: WebSessionRecord; user: ControlPlaneUser } | null> {
    const session = await this.getWebSession(tokenHash, nowMs);
    if (!session) return null;
    const user = await this.getUserById(session.userId);
    if (!user) return null;
    return { session, user };
  }

  async deleteWebSession(tokenHash: string): Promise<void> {
    this.webSessions.delete(tokenHash);
  }

  async pruneExpiredAuthArtifacts(
    nowMs: number,
    refreshRetentionMs = 7 * 24 * 60 * 60_000,
  ): Promise<number> {
    let removed = 0;
    for (const [k, v] of this.oauthStates.entries()) {
      if (v.expiresAtMs <= nowMs) {
        this.oauthStates.delete(k);
        removed++;
      }
    }
    for (const [k, v] of this.desktopCodes.entries()) {
      if (v.expiresAtMs <= nowMs) {
        this.desktopCodes.delete(k);
        removed++;
      }
    }
    for (const [k, v] of this.webSessions.entries()) {
      if (v.expiresAtMs <= nowMs) {
        this.webSessions.delete(k);
        removed++;
      }
    }
    const refreshCutoff = nowMs - refreshRetentionMs;
    for (const [k, v] of this.refreshTokens.entries()) {
      if (
        v.expiresAtMs <= refreshCutoff ||
        (v.revokedAtMs !== null && v.revokedAtMs <= refreshCutoff)
      ) {
        this.refreshTokens.delete(k);
        removed++;
      }
    }
    return removed;
  }

  async saveOAuthState(rec: PendingOAuthState): Promise<void> {
    this.oauthStates.set(rec.stateHash, { ...rec });
  }

  async consumeOAuthState(stateHash: string, nowMs: number): Promise<PendingOAuthState | null> {
    const rec = this.oauthStates.get(stateHash);
    this.oauthStates.delete(stateHash);
    if (!rec || rec.expiresAtMs <= nowMs) return null;
    return { ...rec };
  }

  async saveDesktopAuthCode(rec: DesktopAuthCodeRecord): Promise<void> {
    this.desktopCodes.set(rec.codeHash, { ...rec });
  }

  async consumeDesktopAuthCode(codeHash: string, nowMs: number): Promise<DesktopAuthCodeRecord | null> {
    const rec = this.desktopCodes.get(codeHash);
    this.desktopCodes.delete(codeHash);
    if (!rec || rec.expiresAtMs <= nowMs) return null;
    return { ...rec };
  }

  async saveDesktopRefreshToken(rec: DesktopRefreshTokenRecord): Promise<void> {
    this.refreshTokens.set(rec.tokenHash, { ...rec });
  }

  async rotateDesktopRefreshToken(
    oldTokenHash: string,
    newRec: Omit<DesktopRefreshTokenRecord, 'userId'>,
    nowMs: number,
  ): Promise<DesktopRefreshTokenRecord | null> {
    const existing = this.refreshTokens.get(oldTokenHash);
    if (!existing || existing.revokedAtMs !== null || existing.expiresAtMs <= nowMs) {
      return null;
    }
    existing.revokedAtMs = nowMs;
    this.refreshTokens.set(newRec.tokenHash, { ...newRec, userId: existing.userId });
    return { ...existing };
  }

  async revokeDesktopRefreshToken(tokenHash: string, nowMs: number): Promise<void> {
    const existing = this.refreshTokens.get(tokenHash);
    if (existing && existing.revokedAtMs === null) {
      existing.revokedAtMs = nowMs;
    }
  }

  async upsertRelease(release: StoredReleaseRecord): Promise<void> {
    this.releases.set(`${release.platform}:${release.version}:${release.filename}`, { ...release });
  }

  async listLatestReleases(assetKind: ReleaseAssetKind = 'installer'): Promise<StoredReleaseRecord[]> {
    const latestByPlatform = new Map<DesktopReleasePlatform, StoredReleaseRecord>();
    for (const rel of this.releases.values()) {
      if (rel.assetKind !== assetKind) continue;
      const prev = latestByPlatform.get(rel.platform);
      if (!prev || rel.publishedAtIso.localeCompare(prev.publishedAtIso) >= 0) {
        latestByPlatform.set(rel.platform, { ...rel });
      }
    }
    return [...latestByPlatform.values()].sort((a, b) => a.platform.localeCompare(b.platform));
  }

  async getLatestReleaseForPlatform(
    platform: DesktopReleasePlatform,
    assetKind: ReleaseAssetKind = 'installer',
  ): Promise<StoredReleaseRecord | null> {
    const all = await this.listLatestReleases(assetKind);
    return all.find((r) => r.platform === platform) ?? null;
  }

  async getReleaseByFilename(
    platform: DesktopReleasePlatform,
    filename: string,
  ): Promise<StoredReleaseRecord | null> {
    for (const rel of this.releases.values()) {
      if (rel.platform === platform && rel.filename === filename) {
        return { ...rel };
      }
    }
    return null;
  }

  async getUserPreferences(userId: string): Promise<Record<string, unknown>> {
    return { ...(this.userPrefs.get(userId) ?? {}) };
  }

  async setUserPreferences(userId: string, prefs: Record<string, unknown>): Promise<Record<string, unknown>> {
    const next = { ...prefs };
    this.userPrefs.set(userId, next);
    return { ...next };
  }
}

export class PostgresControlPlaneStore implements ControlPlaneStore {
  private readonly pool: Pool;
  private readonly warn: (msg: string) => void;

  constructor(connectionString: string, opts?: { warn?: (msg: string) => void }) {
    this.warn = opts?.warn ?? ((msg) => console.warn(msg));
    this.pool = new Pool({
      connectionString,
      max: 10,
      connectionTimeoutMillis: 3_000,
      idleTimeoutMillis: 30_000,
      query_timeout: 5_000,
      statement_timeout: 5_000,
    });
    this.pool.on('error', (err) => {
      this.warn(`[PostgresControlPlaneStore] Idle pool error: ${err.message}`);
    });
  }

  async init(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private rowToUser(row: Record<string, unknown>): ControlPlaneUser {
    return {
      id: String(row['id']),
      discordUserId: String(row['discord_user_id']),
      discordUsername: String(row['discord_username']),
      discordAvatar: row['discord_avatar'] ? String(row['discord_avatar']) : null,
      entitlementActive: Boolean(row['entitlement_active']),
      entitlementRoles: Array.isArray(row['entitlement_roles'])
        ? row['entitlement_roles'].map(String)
        : [],
      entitlementCheckedAtMs:
        row['entitlement_checked_at_ms'] !== null && row['entitlement_checked_at_ms'] !== undefined
          ? Number(row['entitlement_checked_at_ms'])
          : null,
    };
  }

  async upsertUser(input: {
    discordUserId: string;
    discordUsername: string;
    discordAvatar: string | null;
    entitlementActive: boolean;
    entitlementRoles: string[];
    entitlementCheckedAtMs: number;
  }): Promise<ControlPlaneUser> {
    const id = randomUUID();
    const res = await this.pool.query(
      `
      INSERT INTO users (
        id, discord_user_id, discord_username, discord_avatar,
        entitlement_active, entitlement_roles, entitlement_checked_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6::text[], to_timestamp($7::double precision / 1000.0), NOW())
      ON CONFLICT (discord_user_id) DO UPDATE
        SET discord_username = EXCLUDED.discord_username,
            discord_avatar = EXCLUDED.discord_avatar,
            entitlement_active = EXCLUDED.entitlement_active,
            entitlement_roles = EXCLUDED.entitlement_roles,
            entitlement_checked_at = EXCLUDED.entitlement_checked_at,
            updated_at = NOW()
      RETURNING id, discord_user_id, discord_username, discord_avatar,
                entitlement_active, entitlement_roles,
                (EXTRACT(EPOCH FROM entitlement_checked_at) * 1000)::bigint AS entitlement_checked_at_ms
      `,
      [
        id,
        input.discordUserId,
        input.discordUsername,
        input.discordAvatar,
        input.entitlementActive,
        input.entitlementRoles,
        input.entitlementCheckedAtMs,
      ],
    );
    return this.rowToUser(res.rows[0] as Record<string, unknown>);
  }

  async getUserById(userId: string): Promise<ControlPlaneUser | null> {
    const res = await this.pool.query(
      `
      SELECT id, discord_user_id, discord_username, discord_avatar,
             entitlement_active, entitlement_roles,
             (EXTRACT(EPOCH FROM entitlement_checked_at) * 1000)::bigint AS entitlement_checked_at_ms
      FROM users WHERE id = $1
      `,
      [userId],
    );
    return res.rows[0] ? this.rowToUser(res.rows[0] as Record<string, unknown>) : null;
  }

  async updateUserEntitlement(
    userId: string,
    entitlementActive: boolean,
    entitlementRoles: string[],
    checkedAtMs: number,
  ): Promise<ControlPlaneUser | null> {
    const res = await this.pool.query(
      `
      UPDATE users
      SET entitlement_active = $2,
          entitlement_roles = $3::text[],
          entitlement_checked_at = to_timestamp($4::double precision / 1000.0),
          updated_at = NOW()
      WHERE id = $1
      RETURNING id, discord_user_id, discord_username, discord_avatar,
                entitlement_active, entitlement_roles,
                (EXTRACT(EPOCH FROM entitlement_checked_at) * 1000)::bigint AS entitlement_checked_at_ms
      `,
      [userId, entitlementActive, entitlementRoles, checkedAtMs],
    );
    return res.rows[0] ? this.rowToUser(res.rows[0] as Record<string, unknown>) : null;
  }

  async createWebSession(rec: WebSessionRecord): Promise<void> {
    await this.pool.query(
      `
      INSERT INTO web_sessions (token_hash, user_id, csrf_token_hash, expires_at)
      VALUES ($1, $2, $3, to_timestamp($4::double precision / 1000.0))
      `,
      [rec.tokenHash, rec.userId, rec.csrfTokenHash, rec.expiresAtMs],
    );
  }

  async getWebSession(tokenHash: string, nowMs: number): Promise<WebSessionRecord | null> {
    const res = await this.pool.query(
      `
      SELECT token_hash, user_id, csrf_token_hash,
             (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_at_ms
      FROM web_sessions
      WHERE token_hash = $1 AND expires_at > to_timestamp($2::double precision / 1000.0)
      `,
      [tokenHash, nowMs],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      tokenHash: String(row['token_hash']),
      userId: String(row['user_id']),
      csrfTokenHash: String(row['csrf_token_hash']),
      expiresAtMs: Number(row['expires_at_ms']),
    };
  }

  async getWebSessionWithUser(
    tokenHash: string,
    nowMs: number,
  ): Promise<{ session: WebSessionRecord; user: ControlPlaneUser } | null> {
    const res = await this.pool.query(
      `
      SELECT s.token_hash, s.user_id, s.csrf_token_hash,
             (EXTRACT(EPOCH FROM s.expires_at) * 1000)::bigint AS expires_at_ms,
             u.id, u.discord_user_id, u.discord_username, u.discord_avatar,
             u.entitlement_active, u.entitlement_roles,
             (EXTRACT(EPOCH FROM u.entitlement_checked_at) * 1000)::bigint AS entitlement_checked_at_ms
      FROM web_sessions s
      INNER JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > to_timestamp($2::double precision / 1000.0)
      `,
      [tokenHash, nowMs],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      session: {
        tokenHash: String(row['token_hash']),
        userId: String(row['user_id']),
        csrfTokenHash: String(row['csrf_token_hash']),
        expiresAtMs: Number(row['expires_at_ms']),
      },
      user: this.rowToUser(row),
    };
  }

  async deleteWebSession(tokenHash: string): Promise<void> {
    await this.pool.query('DELETE FROM web_sessions WHERE token_hash = $1', [tokenHash]);
  }

  async pruneExpiredAuthArtifacts(
    nowMs: number,
    refreshRetentionMs = 7 * 24 * 60 * 60_000,
  ): Promise<number> {
    const refreshCutoffMs = nowMs - refreshRetentionMs;
    const [oauthRes, codesRes, sessionsRes, refreshRes] = await Promise.all([
      this.pool.query(
        'DELETE FROM oauth_states WHERE expires_at <= to_timestamp($1::double precision / 1000.0)',
        [nowMs],
      ),
      this.pool.query(
        'DELETE FROM desktop_auth_codes WHERE expires_at <= to_timestamp($1::double precision / 1000.0)',
        [nowMs],
      ),
      this.pool.query(
        'DELETE FROM web_sessions WHERE expires_at <= to_timestamp($1::double precision / 1000.0)',
        [nowMs],
      ),
      this.pool.query(
        `
        DELETE FROM desktop_refresh_tokens
        WHERE expires_at <= to_timestamp($1::double precision / 1000.0)
           OR (revoked_at IS NOT NULL AND revoked_at <= to_timestamp($1::double precision / 1000.0))
        `,
        [refreshCutoffMs],
      ),
    ]);
    return (
      (oauthRes.rowCount ?? 0) +
      (codesRes.rowCount ?? 0) +
      (sessionsRes.rowCount ?? 0) +
      (refreshRes.rowCount ?? 0)
    );
  }

  async saveOAuthState(rec: PendingOAuthState): Promise<void> {
    await this.pool.query(
      `
      INSERT INTO oauth_states (state_hash, mode, desktop_port, desktop_state, code_challenge, next_path, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7::double precision / 1000.0))
      `,
      [
        rec.stateHash,
        rec.mode,
        rec.desktopPort,
        rec.desktopState,
        rec.codeChallenge,
        rec.nextPath,
        rec.expiresAtMs,
      ],
    );
  }

  async consumeOAuthState(stateHash: string, nowMs: number): Promise<PendingOAuthState | null> {
    const res = await this.pool.query(
      `
      DELETE FROM oauth_states
      WHERE state_hash = $1 AND expires_at > to_timestamp($2::double precision / 1000.0)
      RETURNING state_hash, mode, desktop_port, desktop_state, code_challenge, next_path,
                (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_at_ms
      `,
      [stateHash, nowMs],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      stateHash: String(row['state_hash']),
      mode: String(row['mode']) as 'web' | 'desktop',
      desktopPort: row['desktop_port'] !== null ? Number(row['desktop_port']) : null,
      desktopState: row['desktop_state'] !== null ? String(row['desktop_state']) : null,
      codeChallenge: row['code_challenge'] !== null ? String(row['code_challenge']) : null,
      nextPath: row['next_path'] !== null ? String(row['next_path']) : null,
      expiresAtMs: Number(row['expires_at_ms']),
    };
  }

  async saveDesktopAuthCode(rec: DesktopAuthCodeRecord): Promise<void> {
    await this.pool.query(
      `
      INSERT INTO desktop_auth_codes (code_hash, user_id, code_challenge, desktop_port, expires_at)
      VALUES ($1, $2, $3, $4, to_timestamp($5::double precision / 1000.0))
      `,
      [rec.codeHash, rec.userId, rec.codeChallenge, rec.desktopPort, rec.expiresAtMs],
    );
  }

  async consumeDesktopAuthCode(codeHash: string, nowMs: number): Promise<DesktopAuthCodeRecord | null> {
    const res = await this.pool.query(
      `
      DELETE FROM desktop_auth_codes
      WHERE code_hash = $1 AND expires_at > to_timestamp($2::double precision / 1000.0)
      RETURNING code_hash, user_id, code_challenge, desktop_port,
                (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_at_ms
      `,
      [codeHash, nowMs],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      codeHash: String(row['code_hash']),
      userId: String(row['user_id']),
      codeChallenge: String(row['code_challenge']),
      desktopPort: Number(row['desktop_port']),
      expiresAtMs: Number(row['expires_at_ms']),
    };
  }

  async saveDesktopRefreshToken(rec: DesktopRefreshTokenRecord): Promise<void> {
    await this.pool.query(
      `
      INSERT INTO desktop_refresh_tokens (token_hash, user_id, device_label, expires_at)
      VALUES ($1, $2, $3, to_timestamp($4::double precision / 1000.0))
      `,
      [rec.tokenHash, rec.userId, rec.deviceLabel, rec.expiresAtMs],
    );
  }

  async rotateDesktopRefreshToken(
    oldTokenHash: string,
    newRec: Omit<DesktopRefreshTokenRecord, 'userId'>,
    nowMs: number,
  ): Promise<DesktopRefreshTokenRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        `
        SELECT token_hash, user_id, device_label,
               (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_at_ms
        FROM desktop_refresh_tokens
        WHERE token_hash = $1
          AND revoked_at IS NULL
          AND expires_at > to_timestamp($2::double precision / 1000.0)
        FOR UPDATE
        `,
        [oldTokenHash, nowMs],
      );
      const row = found.rows[0] as Record<string, unknown> | undefined;
      if (!row) {
        await client.query('ROLLBACK');
        return null;
      }
      await client.query(
        `UPDATE desktop_refresh_tokens SET revoked_at = to_timestamp($2::double precision / 1000.0), last_used_at = to_timestamp($2::double precision / 1000.0) WHERE token_hash = $1`,
        [oldTokenHash, nowMs],
      );
      await client.query(
        `
        INSERT INTO desktop_refresh_tokens (token_hash, user_id, device_label, expires_at)
        VALUES ($1, $2, $3, to_timestamp($4::double precision / 1000.0))
        `,
        [newRec.tokenHash, String(row['user_id']), newRec.deviceLabel, newRec.expiresAtMs],
      );
      await client.query('COMMIT');
      return {
        tokenHash: String(row['token_hash']),
        userId: String(row['user_id']),
        deviceLabel: row['device_label'] ? String(row['device_label']) : null,
        revokedAtMs: nowMs,
        expiresAtMs: Number(row['expires_at_ms']),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async revokeDesktopRefreshToken(tokenHash: string, nowMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE desktop_refresh_tokens SET revoked_at = to_timestamp($2::double precision / 1000.0) WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash, nowMs],
    );
  }

  private rowToRelease(row: Record<string, unknown>): StoredReleaseRecord {
    return {
      version: String(row['version']),
      platform: String(row['platform']) as DesktopReleasePlatform,
      filename: String(row['filename']),
      assetKind: (row['asset_kind'] ? String(row['asset_kind']) : 'installer') as ReleaseAssetKind,
      objectKey: String(row['object_key']),
      sha512: String(row['sha512']),
      sizeBytes: Number(row['size_bytes']),
      metadataYml: row['metadata_yml'] !== null && row['metadata_yml'] !== undefined ? String(row['metadata_yml']) : null,
      publishedAtIso: new Date(String(row['published_at'])).toISOString(),
    };
  }

  async upsertRelease(release: StoredReleaseRecord): Promise<void> {
    await this.pool.query(
      `
      INSERT INTO releases (version, platform, filename, asset_kind, object_key, sha512, size_bytes, metadata_yml, published_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
      ON CONFLICT (version, platform, filename) DO UPDATE
        SET asset_kind = EXCLUDED.asset_kind,
            object_key = EXCLUDED.object_key,
            sha512 = EXCLUDED.sha512,
            size_bytes = EXCLUDED.size_bytes,
            metadata_yml = EXCLUDED.metadata_yml,
            published_at = EXCLUDED.published_at
      `,
      [
        release.version,
        release.platform,
        release.filename,
        release.assetKind,
        release.objectKey,
        release.sha512,
        release.sizeBytes,
        release.metadataYml,
        release.publishedAtIso,
      ],
    );
  }

  async listLatestReleases(assetKind: ReleaseAssetKind = 'installer'): Promise<StoredReleaseRecord[]> {
    const res = await this.pool.query(
      `
      SELECT DISTINCT ON (platform)
        version, platform, filename, asset_kind, object_key, sha512, size_bytes, metadata_yml, published_at
      FROM releases
      WHERE asset_kind = $1
      ORDER BY platform, published_at DESC
      `,
      [assetKind],
    );
    return res.rows.map((r) => this.rowToRelease(r as Record<string, unknown>));
  }

  async getLatestReleaseForPlatform(
    platform: DesktopReleasePlatform,
    assetKind: ReleaseAssetKind = 'installer',
  ): Promise<StoredReleaseRecord | null> {
    const res = await this.pool.query(
      `
      SELECT version, platform, filename, asset_kind, object_key, sha512, size_bytes, metadata_yml, published_at
      FROM releases
      WHERE platform = $1 AND asset_kind = $2
      ORDER BY published_at DESC
      LIMIT 1
      `,
      [platform, assetKind],
    );
    return res.rows[0] ? this.rowToRelease(res.rows[0] as Record<string, unknown>) : null;
  }

  async getReleaseByFilename(
    platform: DesktopReleasePlatform,
    filename: string,
  ): Promise<StoredReleaseRecord | null> {
    const res = await this.pool.query(
      `
      SELECT version, platform, filename, asset_kind, object_key, sha512, size_bytes, metadata_yml, published_at
      FROM releases
      WHERE platform = $1 AND filename = $2
      ORDER BY published_at DESC
      LIMIT 1
      `,
      [platform, filename],
    );
    return res.rows[0] ? this.rowToRelease(res.rows[0] as Record<string, unknown>) : null;
  }

  async getUserPreferences(userId: string): Promise<Record<string, unknown>> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
      const res = await client.query<{ prefs_json: Record<string, unknown> }>(
        'SELECT prefs_json FROM user_sync_preferences WHERE user_id = $1',
        [userId],
      );
      await client.query('COMMIT');
      return res.rows[0]?.prefs_json ?? {};
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async setUserPreferences(userId: string, prefs: Record<string, unknown>): Promise<Record<string, unknown>> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
      const res = await client.query<{ prefs_json: Record<string, unknown> }>(
        `
        INSERT INTO user_sync_preferences (user_id, prefs_json, updated_at)
        VALUES ($1, $2::jsonb, NOW())
        ON CONFLICT (user_id) DO UPDATE
          SET prefs_json = EXCLUDED.prefs_json,
              updated_at = NOW()
        RETURNING prefs_json
        `,
        [userId, JSON.stringify(prefs)],
      );
      await client.query('COMMIT');
      return res.rows[0]?.prefs_json ?? prefs;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}
