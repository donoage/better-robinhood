import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWriteFile0600, DEFAULT_DATA_DIR } from '../storage/atomicFile.js';

export const DEFAULT_KEYCHAIN_SERVICE = 'com.betterrobinhood.desktop';
export const DEFAULT_KEYCHAIN_PROFILE = 'default';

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

/**
 * AES-256-GCM encrypted 0600 file token store.
 * Stores an atomic single-item session bundle at `<dataDir>/session.enc`
 * with a separate 0600 256-bit key file at `<dataDir>/.session.key`.
 */
export class EncryptedFileTokenStore implements TokenStore {
  readonly backendName = 'encrypted-file';
  readonly filePath: string;
  private readonly keyPath: string;
  private readonly aad: Buffer;

  constructor(opts?: { dataDir?: string; service?: string; profile?: string }) {
    const dataDir = opts?.dataDir ?? DEFAULT_DATA_DIR;
    const profile = opts?.profile ?? DEFAULT_KEYCHAIN_PROFILE;
    const service = opts?.service ?? DEFAULT_KEYCHAIN_SERVICE;
    const suffix = profile === DEFAULT_KEYCHAIN_PROFILE ? '' : `.${profile.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    this.filePath = join(dataDir, `session${suffix}.enc`);
    this.keyPath = join(dataDir, `.session${suffix}.key`);
    this.aad = Buffer.from(`${service}:${profile}`, 'utf8');
  }

  private readExistingKey(): Buffer | null {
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

  private getOrCreateKey(): Buffer {
    const existing = this.readExistingKey();
    if (existing) {
      return existing;
    }
    const key = randomBytes(32);
    atomicWriteFile0600(this.keyPath, key.toString('base64'));
    return key;
  }

  async load(): Promise<StoredTokenBundle | null> {
    if (!existsSync(this.filePath)) {
      return null;
    }
    if (!existsSync(this.keyPath)) {
      return null;
    }
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const env = EncryptedEnvelopeSchema.parse(JSON.parse(raw));
      const key = this.readExistingKey();
      if (!key) {
        return null;
      }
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
  }

  async clear(): Promise<void> {
    if (existsSync(this.filePath)) {
      try {
        unlinkSync(this.filePath);
      } catch {
        // Ignore ENOENT race
      }
    }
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

const LoggedOutMarkerSchema = z.object({
  loggedOutAtMs: z.number().int(),
});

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
    });
  }

  get backendName(): string {
    return this.keyringUnavailable ? 'encrypted-file-fallback' : 'keychain';
  }

  get lastClearWarning(): string | null {
    return this._lastClearWarning;
  }

  private readLoggedOutMarkerMs(): number | null {
    if (!existsSync(this.loggedOutMarkerPath)) {
      return null;
    }
    try {
      const raw = readFileSync(this.loggedOutMarkerPath, 'utf8');
      const parsed = LoggedOutMarkerSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data.loggedOutAtMs : null;
    } catch {
      return null;
    }
  }

  private writeLoggedOutMarker(loggedOutAtMs: number): void {
    atomicWriteFile0600(this.loggedOutMarkerPath, JSON.stringify({ loggedOutAtMs }));
  }

  private clearLoggedOutMarker(): void {
    if (existsSync(this.loggedOutMarkerPath)) {
      try {
        unlinkSync(this.loggedOutMarkerPath);
      } catch {
        // Ignore ENOENT race
      }
    }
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
          if (
            fallbackBundle &&
            ((fallbackBundle.savedAtMs !== undefined &&
              keychainBundle.savedAtMs !== undefined &&
              fallbackBundle.savedAtMs >= keychainBundle.savedAtMs) ||
              fallbackBundle.expiresAtMs >= keychainBundle.expiresAtMs)
          ) {
            return fallbackBundle;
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
}): TokenStore {
  const envService = (process.env['RH_KEYCHAIN_SERVICE'] ?? '').trim();
  const resolvedOpts = envService && !opts?.service ? { ...opts, service: envService } : opts;
  if (resolvedOpts?.preferFile || process.env['RH_TOKEN_STORE'] === 'file') {
    return new EncryptedFileTokenStore(resolvedOpts);
  }
  if (process.env['RH_TOKEN_STORE'] === 'memory') {
    return new InMemoryTokenStore();
  }
  return new KeychainTokenStore(resolvedOpts);
}
