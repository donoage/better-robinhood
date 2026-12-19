import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { EntitlementStatus } from '@better-robinhood/shared';
import {
  computePkceS256,
  ENTITLEMENT_AUDIENCE,
  verifyEntitlementJwt,
} from '@better-robinhood/shared/node';
import { z } from 'zod';
import { defaultClock, type Clock } from '../clock.js';
import { atomicWriteFile0600, DEFAULT_DATA_DIR } from '../storage/atomicFile.js';
import { deriveSafeStorageSubkey } from './tokenStore.js';

export { ENTITLEMENT_AUDIENCE };
const PENDING_LOGIN_TTL_MS = 10 * 60_000;
const MAX_PENDING_LOGINS = 64;
const REFRESH_AHEAD_MS = 60 * 60_000; // Proactively refresh JWT when within 1h of expiry

export class EntitlementError extends Error {
  override readonly name = 'EntitlementError';
  readonly code: string;
  readonly statusCode: number;
  constructor(message: string, code: string, statusCode = 403) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

const StoredEntitlementBundleSchema = z.object({
  accessJwt: z.string().min(16),
  refreshToken: z.string().min(16),
  expiresAtMs: z.number().int().positive(),
  lastVerifiedAtMs: z.number().int().positive(),
});

export type StoredEntitlementBundle = z.infer<typeof StoredEntitlementBundleSchema>;

export interface EntitlementStore {
  load(): StoredEntitlementBundle | null;
  save(bundle: StoredEntitlementBundle): void;
  clear(): void;
}

export class InMemoryEntitlementStore implements EntitlementStore {
  private bundle: StoredEntitlementBundle | null = null;
  load(): StoredEntitlementBundle | null {
    return this.bundle ? { ...this.bundle } : null;
  }
  save(bundle: StoredEntitlementBundle): void {
    this.bundle = StoredEntitlementBundleSchema.parse(bundle);
  }
  clear(): void {
    this.bundle = null;
  }
}

export class EncryptedFileEntitlementStore implements EntitlementStore {
  private readonly filePath: string;
  private readonly keyPath: string;
  private readonly aad = Buffer.from('better-robinhood:entitlement:v1', 'utf8');
  private readonly safeStorageKey: Buffer | null;
  private readonly sealedKeyLocked: boolean;

  constructor(dataDir?: string, masterKeyB64?: string, sealedKeyLocked?: boolean) {
    const base = dataDir ?? DEFAULT_DATA_DIR;
    this.filePath = join(base, 'entitlement.enc');
    this.keyPath = join(base, '.entitlement.key');
    const resolvedMasterB64 =
      masterKeyB64 !== undefined ? masterKeyB64 : process.env['RH_SAFE_STORAGE_MASTER_KEY_B64'];
    this.safeStorageKey = deriveSafeStorageSubkey(resolvedMasterB64, 'entitlement:v1');
    this.sealedKeyLocked =
      sealedKeyLocked !== undefined
        ? sealedKeyLocked
        : process.env['RH_SAFE_STORAGE_SEALED_KEY_LOCKED'] === '1';
  }

  private readLegacyFileKey(): Buffer | null {
    if (!existsSync(this.keyPath)) return null;
    const raw = readFileSync(this.keyPath, 'utf8').trim();
    const buf = Buffer.from(raw, 'base64');
    return buf.length === 32 ? buf : null;
  }

  private removeLegacyKeyFile(): void {
    try {
      if (existsSync(this.keyPath)) unlinkSync(this.keyPath);
    } catch {
      // ignore ENOENT
    }
  }

  private getOrCreateKey(): Buffer {
    if (this.safeStorageKey) return this.safeStorageKey;
    if (this.sealedKeyLocked) {
      throw new EntitlementError(
        'OS keychain / safeStorage is temporarily locked; unlock OS keychain and relaunch.',
        'SAFE_STORAGE_LOCKED',
        503,
      );
    }
    const existing = this.readLegacyFileKey();
    if (existing) return existing;
    const key = randomBytes(32);
    atomicWriteFile0600(this.keyPath, key.toString('base64'));
    return key;
  }

  private decryptEnvelope(
    env: { v?: number; iv?: string; tag?: string; ct?: string },
    key: Buffer,
  ): StoredEntitlementBundle | null {
    try {
      if (env.v !== 1 || !env.iv || !env.tag || !env.ct) return null;
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
      decipher.setAAD(this.aad);
      decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(env.ct, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      return StoredEntitlementBundleSchema.parse(JSON.parse(plaintext));
    } catch {
      return null;
    }
  }

  load(): StoredEntitlementBundle | null {
    if (this.sealedKeyLocked && !this.safeStorageKey) return null;
    if (!existsSync(this.filePath)) return null;
    let env: { v?: number; iv?: string; tag?: string; ct?: string };
    try {
      env = JSON.parse(readFileSync(this.filePath, 'utf8')) as {
        v?: number;
        iv?: string;
        tag?: string;
        ct?: string;
      };
    } catch {
      return null;
    }
    if (this.safeStorageKey) {
      const decrypted = this.decryptEnvelope(env, this.safeStorageKey);
      if (decrypted) {
        this.removeLegacyKeyFile();
        return decrypted;
      }
      const legacyKey = this.readLegacyFileKey();
      if (legacyKey) {
        const migrated = this.decryptEnvelope(env, legacyKey);
        if (migrated) {
          this.save(migrated);
          return migrated;
        }
      }
      return null;
    }
    const fileKey = this.readLegacyFileKey();
    if (!fileKey) return null;
    return this.decryptEnvelope(env, fileKey);
  }

  save(bundle: StoredEntitlementBundle): void {
    const valid = StoredEntitlementBundleSchema.parse(bundle);
    const key = this.getOrCreateKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(this.aad);
    const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(valid), 'utf8')), cipher.final()]);
    const tag = cipher.getAuthTag();
    atomicWriteFile0600(
      this.filePath,
      JSON.stringify({
        v: 1,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ct: ct.toString('base64'),
      }),
    );
    if (this.safeStorageKey) {
      this.removeLegacyKeyFile();
    }
  }

  clear(): void {
    try {
      if (existsSync(this.filePath)) unlinkSync(this.filePath);
    } catch {
      // ignore ENOENT
    }
  }
}

const ExchangeResponseSchema = z.object({
  ok: z.literal(true),
  accessJwt: z.string().min(16),
  refreshToken: z.string().min(16),
  expiresAtMs: z.number().int().positive(),
  reason: z.string().nullable().optional(),
});

export interface EntitlementManagerOptions {
  required: boolean;
  controlPlaneUrl?: string;
  publicKeyPem?: string;
  dataDir?: string;
  store?: EntitlementStore;
  clock?: Clock;
  fetchFn?: typeof fetch;
  deviceLabel?: string;
  onStatusChanged?: (status: EntitlementStatus) => void;
}

interface PendingDesktopLogin {
  state: string;
  codeVerifier: string;
  desktopPort: number;
  expiresAtMs: number;
}

export class EntitlementManager {
  private readonly required: boolean;
  private readonly controlPlaneUrl: string | null;
  private readonly publicKey: KeyObject | null;
  private readonly store: EntitlementStore;
  private readonly clock: Clock;
  private readonly fetchFn: typeof fetch;
  private readonly deviceLabel: string;
  private readonly onStatusChanged: ((status: EntitlementStatus) => void) | undefined;
  private readonly pendingLogins = new Map<string, PendingDesktopLogin>();
  private bundle: StoredEntitlementBundle | null = null;
  private lastReason: string | null = null;
  private refreshInFlight: Promise<EntitlementStatus> | null = null;

  constructor(opts: EntitlementManagerOptions) {
    this.required = opts.required;
    this.controlPlaneUrl = opts.controlPlaneUrl?.trim().replace(/\/+$/, '') || null;
    this.clock = opts.clock ?? defaultClock;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.deviceLabel = opts.deviceLabel ?? `${process.platform}-${process.arch}`;
    this.onStatusChanged = opts.onStatusChanged;
    this.store = opts.store ?? new EncryptedFileEntitlementStore(opts.dataDir);

    if (this.required) {
      if (!this.controlPlaneUrl) {
        throw new Error('RH_CONTROL_PLANE_URL is required when RH_ENTITLEMENT_REQUIRED=1');
      }
      if (!opts.publicKeyPem?.trim()) {
        throw new Error('RH_ENTITLEMENT_PUBLIC_KEY_PEM is required when RH_ENTITLEMENT_REQUIRED=1');
      }
      const keyObj = createPublicKey(opts.publicKeyPem.trim());
      if (keyObj.asymmetricKeyType !== 'ed25519') {
        throw new Error('Entitlement public key must be an Ed25519 SPKI PEM key');
      }
      this.publicKey = keyObj;
      this.bundle = this.store.load();
    } else {
      this.publicKey = null;
    }
  }

  isRequired(): boolean {
    return this.required;
  }

  hasStoredBundle(): boolean {
    return this.bundle !== null;
  }

  getControlPlaneUrl(): string | null {
    return this.controlPlaneUrl;
  }

  getAccessJwt(): string | null {
    if (!this.required || !this.bundle) return null;
    const status = this.getStatus();
    if (!status.authenticated) return null;
    return this.bundle.accessJwt;
  }

  getStatus(): EntitlementStatus {
    if (!this.required) {
      return {
        required: false,
        mode: 'disabled',
        authenticated: true,
        entitlementActive: true,
        controlPlaneUrl: this.controlPlaneUrl,
        discordUserId: null,
        discordUsername: null,
        roles: [],
        expiresAtMs: null,
        lastVerifiedAtMs: null,
        reason: null,
      };
    }

    if (!this.bundle || !this.publicKey || !this.controlPlaneUrl) {
      return {
        required: true,
        mode: 'unauthenticated',
        authenticated: false,
        entitlementActive: false,
        controlPlaneUrl: this.controlPlaneUrl,
        discordUserId: null,
        discordUsername: null,
        roles: [],
        expiresAtMs: null,
        lastVerifiedAtMs: null,
        reason: this.lastReason ?? 'sign_in_required',
      };
    }

    const verified = verifyEntitlementJwt(this.bundle.accessJwt, this.publicKey, {
      issuer: this.controlPlaneUrl,
      audience: ENTITLEMENT_AUDIENCE,
      nowMs: this.clock.now(),
    });
    if (!verified.ok) {
      return {
        required: true,
        mode: 'unauthenticated',
        authenticated: false,
        entitlementActive: false,
        controlPlaneUrl: this.controlPlaneUrl,
        discordUserId: null,
        discordUsername: null,
        roles: [],
        expiresAtMs: this.bundle.expiresAtMs,
        lastVerifiedAtMs: this.bundle.lastVerifiedAtMs,
        reason: verified.reason,
      };
    }

    const claims = verified.claims;
    return {
      required: true,
      mode: claims.entitlementActive ? 'active' : 'exit_only',
      authenticated: true,
      entitlementActive: claims.entitlementActive,
      controlPlaneUrl: this.controlPlaneUrl,
      discordUserId: claims.discordUserId,
      discordUsername: claims.discordUsername,
      roles: claims.roles,
      expiresAtMs: claims.exp * 1000,
      lastVerifiedAtMs: this.bundle.lastVerifiedAtMs,
      reason: claims.entitlementActive ? null : (this.lastReason ?? 'membership_expired'),
    };
  }

  /**
   * Returns current status, automatically awaiting single-flight refresh if a stored refresh token
   * exists and the current JWT is expired or approaching expiry (so lapsed members smoothly recover
   * into `exit_only` mode after a 12h JWT expires overnight instead of hitting `unauthenticated`).
   */
  async ensureFreshStatus(): Promise<EntitlementStatus> {
    if (!this.required || !this.bundle) {
      return this.getStatus();
    }
    const cur = this.getStatus();
    const needsRefresh =
      !cur.authenticated || this.bundle.expiresAtMs - this.clock.now() <= REFRESH_AHEAD_MS;
    if (!needsRefresh) {
      return cur;
    }
    return this.refresh({ force: !cur.authenticated });
  }

  startLogin(desktopPort: number): { authorizeUrl: string; state: string } {
    if (!this.required || !this.controlPlaneUrl) {
      throw new EntitlementError('Entitlement sign-in is not enabled in local source mode', 'ENTITLEMENT_DISABLED', 400);
    }
    const now = this.clock.now();
    for (const [k, v] of this.pendingLogins) {
      if (now > v.expiresAtMs) this.pendingLogins.delete(k);
    }
    while (this.pendingLogins.size >= MAX_PENDING_LOGINS) {
      const oldestKey = this.pendingLogins.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingLogins.delete(oldestKey);
    }
    const state = randomBytes(24).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = computePkceS256(codeVerifier);
    this.pendingLogins.set(state, {
      state,
      codeVerifier,
      desktopPort,
      expiresAtMs: now + PENDING_LOGIN_TTL_MS,
    });

    const url = new URL(`${this.controlPlaneUrl}/auth/discord`);
    url.searchParams.set('mode', 'desktop');
    url.searchParams.set('desktop_port', String(desktopPort));
    url.searchParams.set('desktop_state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    return { authorizeUrl: url.toString(), state };
  }

  async handleCallback(code: string, state: string): Promise<EntitlementStatus> {
    if (!this.required || !this.controlPlaneUrl || !this.publicKey) {
      throw new EntitlementError('Entitlement mode is not enabled', 'ENTITLEMENT_DISABLED', 400);
    }
    const pending = this.pendingLogins.get(state);
    this.pendingLogins.delete(state);
    if (!pending || this.clock.now() > pending.expiresAtMs) {
      throw new EntitlementError('Invalid or expired sign-in state; please start Discord sign-in again', 'INVALID_STATE', 400);
    }

    const res = await this.fetchFn(`${this.controlPlaneUrl}/api/v1/entitlement/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        code,
        codeVerifier: pending.codeVerifier,
        desktopPort: pending.desktopPort,
        deviceLabel: this.deviceLabel,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
      throw new EntitlementError(
        errBody?.error ?? `Control plane exchange failed (HTTP ${res.status})`,
        errBody?.code ?? 'EXCHANGE_FAILED',
        res.status >= 400 && res.status < 500 ? res.status : 502,
      );
    }

    const parsed = ExchangeResponseSchema.safeParse(await res.json());
    if (!parsed.success) {
      throw new EntitlementError('Control plane returned malformed entitlement payload', 'INVALID_RESPONSE', 502);
    }

    const nowMs = this.clock.now();
    const verified = verifyEntitlementJwt(parsed.data.accessJwt, this.publicKey, {
      issuer: this.controlPlaneUrl,
      audience: ENTITLEMENT_AUDIENCE,
      nowMs,
    });
    if (!verified.ok) {
      throw new EntitlementError(`Entitlement token verification failed (${verified.reason})`, 'INVALID_ENTITLEMENT_JWT', 502);
    }

    const nextBundle: StoredEntitlementBundle = {
      accessJwt: parsed.data.accessJwt,
      refreshToken: parsed.data.refreshToken,
      expiresAtMs: parsed.data.expiresAtMs,
      lastVerifiedAtMs: nowMs,
    };
    this.bundle = nextBundle;
    this.lastReason = parsed.data.reason ?? null;
    this.store.save(nextBundle);
    const status = this.getStatus();
    this.onStatusChanged?.(status);
    return status;
  }

  async refresh(opts?: { force?: boolean }): Promise<EntitlementStatus> {
    if (!this.required || !this.controlPlaneUrl || !this.publicKey) {
      return this.getStatus();
    }
    if (!this.bundle) {
      return this.getStatus();
    }
    const nowMs = this.clock.now();
    const currentStatus = this.getStatus();
    if (
      !opts?.force &&
      currentStatus.mode === 'active' &&
      this.bundle.expiresAtMs - nowMs > REFRESH_AHEAD_MS
    ) {
      return currentStatus;
    }
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const prevMode = currentStatus.mode;
    const run = (async (): Promise<EntitlementStatus> => {
      const activeBundle = this.bundle;
      if (!activeBundle) return this.getStatus();
      try {
        const res = await this.fetchFn(`${this.controlPlaneUrl}/api/v1/entitlement/refresh`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            refreshToken: activeBundle.refreshToken,
            deviceLabel: this.deviceLabel,
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 401) {
          this.bundle = null;
          this.lastReason = 'refresh_token_revoked';
          this.store.clear();
          const next = this.getStatus();
          if (next.mode !== prevMode) this.onStatusChanged?.(next);
          return next;
        }
        if (!res.ok) {
          return this.getStatus();
        }
        const parsed = ExchangeResponseSchema.safeParse(await res.json());
        if (!parsed.success) {
          return this.getStatus();
        }
        const verified = verifyEntitlementJwt(parsed.data.accessJwt, this.publicKey!, {
          issuer: this.controlPlaneUrl!,
          audience: ENTITLEMENT_AUDIENCE,
          nowMs: this.clock.now(),
        });
        if (!verified.ok) {
          return this.getStatus();
        }
        const rotated: StoredEntitlementBundle = {
          accessJwt: parsed.data.accessJwt,
          refreshToken: parsed.data.refreshToken,
          expiresAtMs: parsed.data.expiresAtMs,
          lastVerifiedAtMs: this.clock.now(),
        };
        this.bundle = rotated;
        this.lastReason = parsed.data.reason ?? null;
        this.store.save(rotated);
        const next = this.getStatus();
        if (next.mode !== prevMode) this.onStatusChanged?.(next);
        return next;
      } catch {
        return this.getStatus();
      }
    })().finally(() => {
      this.refreshInFlight = null;
    });

    this.refreshInFlight = run;
    return run;
  }

  async logout(): Promise<void> {
    const refreshToken = this.bundle?.refreshToken;
    this.bundle = null;
    this.lastReason = 'signed_out';
    this.store.clear();
    this.onStatusChanged?.(this.getStatus());
    if (refreshToken && this.controlPlaneUrl) {
      try {
        await this.fetchFn(`${this.controlPlaneUrl}/api/v1/entitlement/logout`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ refreshToken }),
          signal: AbortSignal.timeout(5_000),
        });
      } catch {
        // Best-effort remote revoke
      }
    }
  }

  assertAuthenticatedSessionAllowed(): void {
    const status = this.getStatus();
    if (status.mode === 'unauthenticated') {
      throw new EntitlementError(
        'Sign in with Discord membership before using Better Robinhood',
        'ENTITLEMENT_REQUIRED',
        403,
      );
    }
  }

  assertBrokerConnectAllowed(): void {
    this.assertAuthenticatedSessionAllowed();
  }

  assertOrderAllowed(positionEffect: 'open' | 'close'): void {
    const status = this.getStatus();
    if (status.mode === 'disabled' || status.mode === 'active') return;
    if (status.mode === 'unauthenticated') {
      throw new EntitlementError(
        'Discord membership sign-in required to trade',
        'ENTITLEMENT_REQUIRED',
        403,
      );
    }
    if (status.mode === 'exit_only' && positionEffect === 'open') {
      throw new EntitlementError(
        'Membership expired: opening orders are disabled (Exit-Only Recovery Mode allows closing, flattening, and cancelling existing positions)',
        'MEMBERSHIP_EXPIRED',
        403,
      );
    }
  }

  assertTriggerCreateAllowed(triggerRole: 'EXIT' | 'ENTRY_BUY' | 'ENTRY_SELL'): void {
    const status = this.getStatus();
    if (status.mode === 'disabled' || status.mode === 'active') return;
    if (status.mode === 'unauthenticated') {
      throw new EntitlementError(
        'Discord membership sign-in required to create price triggers',
        'ENTITLEMENT_REQUIRED',
        403,
      );
    }
    if (status.mode === 'exit_only' && triggerRole !== 'EXIT') {
      throw new EntitlementError(
        'Membership expired: entry triggers are disabled (EXIT triggers remain available for open positions)',
        'MEMBERSHIP_EXPIRED',
        403,
      );
    }
  }
}
