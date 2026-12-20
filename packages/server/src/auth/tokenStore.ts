import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWriteFile0600, DEFAULT_DATA_DIR } from '../storage/atomicFile.js';

export const DEFAULT_KEYCHAIN_SERVICE = 'com.betterrobinhood.desktop';
export const DEFAULT_KEYCHAIN_PROFILE = 'default';

export function deriveSafeStorageSubkey(
  masterKeyB64: string | undefined,
  purpose: string,
): Buffer | null {
  const trimmed = (masterKeyB64 ?? '').trim();
  if (!trimmed) return null;
  const master = Buffer.from(trimmed, 'base64');
  if (master.length !== 32) return null;
  return Buffer.from(
    hkdfSync(
      'sha256',
      master,
      Buffer.from('better-robinhood:safe-storage:v1', 'utf8'),
      Buffer.from(purpose, 'utf8'),
      32,
    ),
  );
}

export const StoredTokenBundleSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().nullable(),
  expiresAtMs: z.number().int(),
  savedAtMs: z.number().int().optional(),
  clientId: z.string().min(1),
  redirectUri: z.string().min(1),
  issuer: z.string().min(1),
  scope: z.string().optional(),
  tokenType: z.string().optional(),
  clientSecret: z.string().optional(),
});

export type StoredTokenBundle = z.infer<typeof StoredTokenBundleSchema>;

export class TemporaryTokenStoreError extends Error {
  override readonly name = 'TemporaryTokenStoreError';
  readonly code = 'TEMPORARY_TOKEN_STORE_ERROR';
  override readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.cause = cause;
  }
}

export interface TokenStoreClearResult {
  cleared: boolean;
  warning?: string;
}

export interface TokenStore {
  readonly backendName: string;
  readonly lastClearWarning?: string | null;
  load(): Promise<StoredTokenBundle | null>;
  save(bundle: StoredTokenBundle): Promise<void>;
  clear(): Promise<void | TokenStoreClearResult>;
}

/**
 * In-memory token store for deterministic tests and ephemeral sessions.
 */
export class InMemoryTokenStore implements TokenStore {
  readonly backendName = 'memory';
  private bundle: StoredTokenBundle | null = null;

  constructor(initial?: StoredTokenBundle | null) {
    if (initial) {
      this.bundle = StoredTokenBundleSchema.parse(initial);
    }
  }

  async load(): Promise<StoredTokenBundle | null> {
    return this.bundle ? { ...this.bundle } : null;
  }

  async save(bundle: StoredTokenBundle): Promise<void> {
    this.bundle = StoredTokenBundleSchema.parse(bundle);
  }

  async clear(): Promise<void> {
    this.bundle = null;
  }
}

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  tag: string;
  ct: string;
}

const EncryptedEnvelopeSchema = z.object({
  v: z.literal(1),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ct: z.string().min(1),
});

const LoggedOutMarkerSchema = z.object({
  loggedOutAtMs: z.number().int(),
});

function readLoggedOutMarkerMs(markerPath: string): number | null {
  if (!existsSync(markerPath)) {
    return null;
  }
  try {
    const raw = readFileSync(markerPath, 'utf8');
    const parsed = LoggedOutMarkerSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.loggedOutAtMs : null;
  } catch {
    return null;
  }
}

function writeLoggedOutMarker(markerPath: string, loggedOutAtMs: number): void {
  atomicWriteFile0600(markerPath, JSON.stringify({ loggedOutAtMs }));
}

function clearLoggedOutMarker(markerPath: string): void {
  if (existsSync(markerPath)) {
    try {
      unlinkSync(markerPath);
    } catch {
      // Ignore ENOENT race
    }
  }
}

/**
 * AES-256-GCM encrypted 0600 file token store.
 * Stores an atomic single-item session bundle at `<dataDir>/session.enc`
 * with a separate 0600 256-bit key file at `<dataDir>/.session.key`.
 */
export class EncryptedFileTokenStore implements TokenStore {
  readonly backendName: string;
  readonly filePath: string;
  readonly loggedOutMarkerPath: string;
  private readonly keyPath: string;
  private readonly service: string;
  private readonly profile: string;
  private readonly aad: Buffer;
  private readonly safeStorageKey: Buffer | null;
  private readonly sealedKeyLocked: boolean;
  private readonly legacyKeyringEntryFactory: (() => Promise<KeyringEntryLike | null>) | undefined;
  private readonly now: () => number;
  private legacyKeyringChecked = false;
  private _lastClearWarning: string | null = null;

  constructor(opts?: {
    dataDir?: string;
    service?: string;
    profile?: string;
    masterKeyB64?: string;
    sealedKeyLocked?: boolean;
    legacyKeyringEntryFactory?: () => Promise<KeyringEntryLike | null>;
    now?: () => number;
  }) {
    const dataDir = opts?.dataDir ?? DEFAULT_DATA_DIR;
    const profile = opts?.profile ?? DEFAULT_KEYCHAIN_PROFILE;
    const service = opts?.service ?? DEFAULT_KEYCHAIN_SERVICE;
    const suffix = profile === DEFAULT_KEYCHAIN_PROFILE ? '' : `.${profile.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    this.service = service;
    this.profile = profile;
    this.filePath = join(dataDir, `session${suffix}.enc`);
    this.keyPath = join(dataDir, `.session${suffix}.key`);
    this.loggedOutMarkerPath = join(dataDir, `.logged-out${suffix}`);
    this.aad = Buffer.from(`${service}:${profile}`, 'utf8');
    const resolvedMasterB64 =
      opts && 'masterKeyB64' in opts
        ? opts.masterKeyB64
        : process.env['RH_SAFE_STORAGE_MASTER_KEY_B64'];
    this.safeStorageKey = deriveSafeStorageSubkey(
      resolvedMasterB64,
      `session:${service}:${profile}`,
    );
    this.sealedKeyLocked =
      opts && 'sealedKeyLocked' in opts
        ? Boolean(opts.sealedKeyLocked)
        : process.env['RH_SAFE_STORAGE_SEALED_KEY_LOCKED'] === '1';
    this.legacyKeyringEntryFactory = opts?.legacyKeyringEntryFactory;
    this.now = opts?.now ?? (() => Date.now());
    this.backendName = this.safeStorageKey ? 'safe-storage-encrypted-file' : 'encrypted-file';
  }

  get lastClearWarning(): string | null {
    return this._lastClearWarning;
  }

  private async getLegacyKeyringEntry(): Promise<KeyringEntryLike | null> {
    if (this.legacyKeyringEntryFactory) {
      return await this.legacyKeyringEntryFactory();
    }
    return await createKeyringEntry(this.service, this.profile);
  }

  private async deleteLegacyKeyringBestEffort(): Promise<{ ok: boolean; error?: unknown }> {
    let entry: KeyringEntryLike | null = null;
    try {
      entry = await this.getLegacyKeyringEntry();
    } catch (err) {
      if (isNoEntryError(err) || isPermanentKeyringUnavailableError(err)) {
        return { ok: true };
      }
      return { ok: false, error: err };
    }
    if (!entry) {
      return { ok: true };
    }
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await entry.deleteCredential();
        return { ok: true };
      } catch (err) {
        if (isNoEntryError(err) || isPermanentKeyringUnavailableError(err)) {
          return { ok: true };
        }
        lastErr = err;
      }
    }
    return { ok: false, error: lastErr };
  }

  private readLegacyFileKey(): Buffer | null {
    if (!existsSync(this.keyPath)) {
      return null;
    }
    const raw = readFileSync(this.keyPath);
    if (raw.length === 32) {
      return raw;
    }
    const decoded = Buffer.from(raw.toString('utf8').trim(), 'base64');
    if (decoded.length === 32) {
      return decoded;
    }
    return null;
  }

  private removeLegacyKeyFile(): void {
    if (existsSync(this.keyPath)) {
      try {
        unlinkSync(this.keyPath);
      } catch {
        // Ignore ENOENT race
      }
    }
  }

  private getOrCreateKey(): Buffer {
    if (this.safeStorageKey) {
      return this.safeStorageKey;
    }
    if (this.sealedKeyLocked) {
      throw new TemporaryTokenStoreError(
        'OS keychain / safeStorage is temporarily locked; refusing to downgrade to plaintext keyfile.',
      );
    }
    const existing = this.readLegacyFileKey();
    if (existing) {
      return existing;
    }
    const key = randomBytes(32);
    atomicWriteFile0600(this.keyPath, key.toString('base64'));
    return key;
  }

  private decryptEnvelope(env: EncryptedEnvelope, key: Buffer): StoredTokenBundle | null {
    try {
      const iv = Buffer.from(env.iv, 'base64');
      const tag = Buffer.from(env.tag, 'base64');
      const ct = Buffer.from(env.ct, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(this.aad);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
      return StoredTokenBundleSchema.parse(JSON.parse(plaintext));
    } catch {
      return null;
    }
  }

  async load(): Promise<StoredTokenBundle | null> {
    if (this.sealedKeyLocked && !this.safeStorageKey) {
      throw new TemporaryTokenStoreError(
        'OS keychain / safeStorage is temporarily locked; unlock OS keychain and retry.',
      );
    }
    if (!existsSync(this.filePath)) {
      // One-time seamless upgrade migration from prior v0.1.4 @napi-rs/keyring entries into safeStorage
      if (this.safeStorageKey && !this.legacyKeyringChecked) {
        this.legacyKeyringChecked = true;
        const loggedOutAtMs = readLoggedOutMarkerMs(this.loggedOutMarkerPath);
        try {
          const entry = await this.getLegacyKeyringEntry();
          const raw = entry ? await entry.getPassword() : undefined;
          if (raw) {
            const migrated = StoredTokenBundleSchema.parse(JSON.parse(raw));
            if (
              loggedOutAtMs !== null &&
              (migrated.savedAtMs === undefined || migrated.savedAtMs <= loggedOutAtMs)
            ) {
              const del = await this.deleteLegacyKeyringBestEffort();
              if (del.ok) {
                clearLoggedOutMarker(this.loggedOutMarkerPath);
              }
              return null;
            }
            await this.save(migrated);
            await this.deleteLegacyKeyringBestEffort();
            return migrated;
          }
        } catch {
          // Ignore unavailable/corrupt legacy keyring during upgrade probe
        }
      }
      return null;
    }
    let env: EncryptedEnvelope;
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      env = EncryptedEnvelopeSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
    if (this.safeStorageKey) {
      const decrypted = this.decryptEnvelope(env, this.safeStorageKey);
      if (decrypted) {
        this.removeLegacyKeyFile();
        return decrypted;
      }
      // Seamless zero-logout migration from legacy file-keyed bundle into OS safeStorage
      const legacyKey = this.readLegacyFileKey();
      if (legacyKey) {
        const migrated = this.decryptEnvelope(env, legacyKey);
        if (migrated) {
          await this.save(migrated);
          return migrated;
        }
      }
      return null;
    }
    const fileKey = this.readLegacyFileKey();
    if (!fileKey) {
      return null;
    }
    return this.decryptEnvelope(env, fileKey);
  }

  async save(bundle: StoredTokenBundle): Promise<void> {
    const valid = StoredTokenBundleSchema.parse(bundle);
    const key = this.getOrCreateKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(this.aad);
    const plaintext = Buffer.from(JSON.stringify(valid), 'utf8');
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope: EncryptedEnvelope = {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64'),
    };
    atomicWriteFile0600(this.filePath, JSON.stringify(envelope));
    if (this.safeStorageKey) {
      this.removeLegacyKeyFile();
      clearLoggedOutMarker(this.loggedOutMarkerPath);
    }
  }

  async clear(): Promise<TokenStoreClearResult> {
    this._lastClearWarning = null;
    if (existsSync(this.filePath)) {
      try {
        unlinkSync(this.filePath);
      } catch {
        // Ignore ENOENT race
      }
    }
    if (this.safeStorageKey) {
      const del = await this.deleteLegacyKeyringBestEffort();
      if (!del.ok) {
        writeLoggedOutMarker(this.loggedOutMarkerPath, this.now());
        const detail = del.error instanceof Error ? del.error.message : String(del.error);
        const warning = `Legacy Keychain deletion failed after retry (${detail}); wrote atomic .logged-out marker so stale Keychain credentials will be ignored.`;
        this._lastClearWarning = warning;
        return { cleared: false, warning };
      }
      clearLoggedOutMarker(this.loggedOutMarkerPath);
    }
    return { cleared: true };
  }
}

export interface KeyringEntryLike {
  getPassword(): Promise<string | undefined>;
  setPassword(password: string): Promise<void>;
  deleteCredential(): Promise<boolean>;
}

async function createKeyringEntry(service: string, profile: string): Promise<KeyringEntryLike | null> {
  try {
    const mod = await import('@napi-rs/keyring');
    if (typeof mod.AsyncEntry === 'function') {
      const entry = new mod.AsyncEntry(service, profile);
      return {
        getPassword: () => entry.getPassword(),
        setPassword: (pw: string) => entry.setPassword(pw),
        deleteCredential: () => entry.deleteCredential(),
      };
    }
    if (typeof mod.Entry === 'function') {
      const entry = new mod.Entry(service, profile);
      return {
        getPassword: async () => entry.getPassword() ?? undefined,
        setPassword: async (pw: string) => {
          entry.setPassword(pw);
        },
        deleteCredential: async () => entry.deleteCredential(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function isNoEntryError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no matching entry|no entry|item not found|not found|errsecitemnotfound|-25300/i.test(msg);
}

function isTransientKeychainError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /interaction not allowed|errsecinteractionnotallowed|user cancel|errsecusercanceled|auth failed|errsecauthfailed|keychain.*lock|locked|temporar|busy|timeout|timed out|denied|permission|-25308|-128|-25293/i.test(
    msg,
  );
}

function isPermanentKeyringUnavailableError(err: unknown): boolean {
  if (isTransientKeychainError(err)) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /enoent|not supported|no such file|cannot find module|no keyring|no platform|secret service|dbus|missing.*binary|security.*not found/i.test(
    msg,
  );
}

/**
 * Primary macOS Keychain token store using `@napi-rs/keyring`,
 * with automatic, atomic fallback to AES-256-GCM encrypted file when Keychain is unavailable.
 */
export class KeychainTokenStore implements TokenStore {
  private readonly service: string;
  private readonly profile: string;
  private readonly fallback: EncryptedFileTokenStore;
  private readonly entryFactory: (() => Promise<KeyringEntryLike | null>) | undefined;
  private readonly now: () => number;
  readonly loggedOutMarkerPath: string;
  private keyringUnavailable = false;
  private entryPromise: Promise<KeyringEntryLike | null> | null = null;
  private _lastClearWarning: string | null = null;

  constructor(opts?: {
    service?: string;
    profile?: string;
    dataDir?: string;
    entryFactory?: () => Promise<KeyringEntryLike | null>;
    now?: () => number;
  }) {
    const dataDir = opts?.dataDir ?? DEFAULT_DATA_DIR;
    this.service = opts?.service ?? DEFAULT_KEYCHAIN_SERVICE;
    this.profile = opts?.profile ?? DEFAULT_KEYCHAIN_PROFILE;
    const suffix =
      this.profile === DEFAULT_KEYCHAIN_PROFILE
        ? ''
        : `.${this.profile.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    this.loggedOutMarkerPath = join(dataDir, `.logged-out${suffix}`);
    this.entryFactory = opts?.entryFactory;
    this.now = opts?.now ?? (() => Date.now());
    this.fallback = new EncryptedFileTokenStore({
      dataDir,
      service: this.service,
      profile: this.profile,
      masterKeyB64: '',
    });
  }

  get backendName(): string {
    return this.keyringUnavailable ? 'encrypted-file-fallback' : 'keychain';
  }

  get lastClearWarning(): string | null {
    return this._lastClearWarning;
  }

  private readLoggedOutMarkerMs(): number | null {
    return readLoggedOutMarkerMs(this.loggedOutMarkerPath);
  }

  private writeLoggedOutMarker(loggedOutAtMs: number): void {
    writeLoggedOutMarker(this.loggedOutMarkerPath, loggedOutAtMs);
  }

  private clearLoggedOutMarker(): void {
    clearLoggedOutMarker(this.loggedOutMarkerPath);
  }

  private async getEntry(): Promise<KeyringEntryLike | null> {
    if (this.keyringUnavailable) return null;
    if (!this.entryPromise) {
      this.entryPromise = this.entryFactory
        ? this.entryFactory()
        : createKeyringEntry(this.service, this.profile);
    }
    const entry = await this.entryPromise;
    if (!entry) {
      this.keyringUnavailable = true;
    }
    return entry;
  }

  async load(): Promise<StoredTokenBundle | null> {
    const loggedOutAtMs = this.readLoggedOutMarkerMs();
    const entry = await this.getEntry();
    if (entry) {
      let raw: string | undefined;
      let keychainReadSucceeded = false;
      let transientError: unknown = null;
      try {
        raw = await entry.getPassword();
        keychainReadSucceeded = true;
      } catch (err) {
        if (isNoEntryError(err)) {
          return await this.fallback.load();
        }
        if (isPermanentKeyringUnavailableError(err)) {
          this.keyringUnavailable = true;
        } else {
          // Transient Keychain error (locked/busy/permission/timeout/etc.)
          transientError = err;
        }
      }

      if (keychainReadSucceeded) {
        if (raw) {
          let keychainBundle: StoredTokenBundle | null = null;
          try {
            keychainBundle = StoredTokenBundleSchema.parse(JSON.parse(raw));
          } catch {
            // Corrupt JSON or schema drift in keychain entry: do NOT disable hardware Keychain
            return await this.fallback.load();
          }
          // If a prior logout failed to delete from Keychain, ignore any stale Keychain bundle
          // that predates (or lacks a savedAtMs after) the .logged-out marker.
          if (loggedOutAtMs !== null) {
            const savedAtMs = keychainBundle.savedAtMs;
            if (savedAtMs === undefined || savedAtMs <= loggedOutAtMs) {
              return await this.fallback.load();
            }
          }
          // Fallback file is cleared on every successful keychain save, so if it still exists
          // a transient keychain failure wrote a newer rotated bundle to fallback.
          const fallbackBundle = await this.fallback.load();
          if (fallbackBundle) {
            const bothHaveSavedAt =
              fallbackBundle.savedAtMs !== undefined && keychainBundle.savedAtMs !== undefined;
            const fallbackIsNewer = bothHaveSavedAt
              ? fallbackBundle.savedAtMs! > keychainBundle.savedAtMs!
              : fallbackBundle.expiresAtMs > keychainBundle.expiresAtMs;
            if (fallbackIsNewer) {
              return fallbackBundle;
            }
          }
          return keychainBundle;
        }
        // Check fallback file in case tokens were saved while keychain was unavailable
        return await this.fallback.load();
      }

      if (transientError !== null) {
        const fallbackBundle = await this.fallback.load();
        if (fallbackBundle) {
          return fallbackBundle;
        }
        if (loggedOutAtMs !== null) {
          return null;
        }
        const detail = transientError instanceof Error ? transientError.message : String(transientError);
        throw new TemporaryTokenStoreError(
          `Keychain temporarily unavailable while reading session tokens: ${detail}`,
          transientError,
        );
      }
    }
    return await this.fallback.load();
  }

  async save(bundle: StoredTokenBundle): Promise<void> {
    const valid = StoredTokenBundleSchema.parse({
      ...bundle,
      savedAtMs: bundle.savedAtMs ?? this.now(),
    });
    const serialized = JSON.stringify(valid);
    const entry = await this.getEntry();
    if (entry) {
      try {
        await entry.setPassword(serialized);
        // Remove stale fallback file and any .logged-out marker so only one authoritative item exists
        await this.fallback.clear();
        this.clearLoggedOutMarker();
        return;
      } catch (err) {
        if (isPermanentKeyringUnavailableError(err)) {
          this.keyringUnavailable = true;
        }
      }
    }
    await this.fallback.save(valid);
    this.clearLoggedOutMarker();
  }

  async clear(): Promise<TokenStoreClearResult> {
    this._lastClearWarning = null;
    let keychainDeleteFailed = false;
    let lastDeleteErr: unknown = null;
    const entry = await this.getEntry();
    if (entry) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await entry.deleteCredential();
          keychainDeleteFailed = false;
          lastDeleteErr = null;
          break;
        } catch (err) {
          if (isNoEntryError(err)) {
            keychainDeleteFailed = false;
            lastDeleteErr = null;
            break;
          }
          if (isPermanentKeyringUnavailableError(err)) {
            this.keyringUnavailable = true;
            keychainDeleteFailed = false;
            lastDeleteErr = null;
            break;
          }
          keychainDeleteFailed = true;
          lastDeleteErr = err;
        }
      }
    }
    await this.fallback.clear();

    if (keychainDeleteFailed) {
      const loggedOutAtMs = this.now();
      this.writeLoggedOutMarker(loggedOutAtMs);
      const detail = lastDeleteErr instanceof Error ? lastDeleteErr.message : String(lastDeleteErr);
      const warning = `Keychain deletion failed after retry (${detail}); wrote atomic .logged-out marker so stale Keychain credentials will be ignored.`;
      this._lastClearWarning = warning;
      return { cleared: false, warning };
    }

    this.clearLoggedOutMarker();
    return { cleared: true };
  }
}

export function createDefaultTokenStore(opts?: {
  service?: string;
  profile?: string;
  dataDir?: string;
  preferFile?: boolean;
  masterKeyB64?: string;
  sealedKeyLocked?: boolean;
}): TokenStore {
  const envService = (process.env['RH_KEYCHAIN_SERVICE'] ?? '').trim();
  const resolvedOpts = envService && !opts?.service ? { ...opts, service: envService } : opts;
  if (process.env['RH_TOKEN_STORE'] === 'memory') {
    return new InMemoryTokenStore();
  }
  const effectiveMasterB64 = opts?.masterKeyB64 ?? process.env['RH_SAFE_STORAGE_MASTER_KEY_B64'];
  const hasSafeStorageMaster = Boolean(deriveSafeStorageSubkey(effectiveMasterB64, 'probe'));
  const sealedKeyLocked =
    opts?.sealedKeyLocked === true || process.env['RH_SAFE_STORAGE_SEALED_KEY_LOCKED'] === '1';
  if (
    resolvedOpts?.preferFile ||
    process.env['RH_TOKEN_STORE'] === 'file' ||
    hasSafeStorageMaster ||
    sealedKeyLocked
  ) {
    return new EncryptedFileTokenStore({
      ...resolvedOpts,
      sealedKeyLocked,
    });
  }
  return new KeychainTokenStore(resolvedOpts);
}
