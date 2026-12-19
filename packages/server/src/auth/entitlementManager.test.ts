import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EncryptedFileEntitlementStore,
  ENTITLEMENT_AUDIENCE,
  EntitlementError,
  EntitlementManager,
  InMemoryEntitlementStore,
} from './entitlementManager.js';
import { EncryptedFileTokenStore } from './tokenStore.js';

function b64url(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function mintSignedJwt(
  claims: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
): string {
  const h = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: 'test-k1' }));
  const p = b64url(JSON.stringify(claims));
  const sig = sign(null, Buffer.from(`${h}.${p}`, 'ascii'), privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

describe('EntitlementManager (Desktop Open-Core License Gate)', () => {
  it('stays cleanly disabled in open-source builds and permits all operations', () => {
    const mgr = new EntitlementManager({ required: false, store: new InMemoryEntitlementStore() });
    expect(mgr.getStatus().mode).toBe('disabled');
    expect(() => mgr.assertBrokerConnectAllowed()).not.toThrow();
    expect(() => mgr.assertOrderAllowed('open')).not.toThrow();
    expect(() => mgr.assertTriggerCreateAllowed('ENTRY_BUY')).not.toThrow();
  });

  it('enforces Discord sign-in, verifies Ed25519 signature, and degrades gracefully to Exit-Only Recovery Mode on lapse', async () => {
    let nowMs = 1_800_000_000_000;
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const controlPlaneUrl = 'https://rh.example.com';

    let nextActive = true;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const nowSec = Math.floor(nowMs / 1000);
      const jwt = mintSignedJwt(
        {
          iss: controlPlaneUrl,
          aud: ENTITLEMENT_AUDIENCE,
          sub: 'user-uuid-1',
          iat: nowSec,
          exp: nowSec + 3600,
          discordUserId: '100000000000000001',
          discordUsername: 'trader_alice',
          entitlementActive: nextActive,
          roles: nextActive ? ['200000000000000001'] : [],
        },
        privateKey,
      );
      if (url.endsWith('/api/v1/entitlement/exchange')) {
        expect(body['desktopPort']).toBe(41973);
        expect(typeof body['codeVerifier']).toBe('string');
        return new Response(
          JSON.stringify({
            ok: true,
            accessJwt: jwt,
            refreshToken: 'refresh_token_initial_1234567890',
            expiresAtMs: (nowSec + 3600) * 1000,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/entitlement/refresh')) {
        return new Response(
          JSON.stringify({
            ok: true,
            accessJwt: jwt,
            refreshToken: 'refresh_token_rotated_1234567890',
            expiresAtMs: (nowSec + 3600) * 1000,
            reason: nextActive ? null : 'membership_required',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const mgr = new EntitlementManager({
      required: true,
      controlPlaneUrl,
      publicKeyPem,
      store: new InMemoryEntitlementStore(),
      clock: {
        now: () => nowMs,
        sleep: async () => {},
        setTimeout: () => ({ cancel: () => {} }),
        setInterval: () => ({ cancel: () => {} }),
      },
      fetchFn: fakeFetch,
    });

    // 1. Unauthenticated blocks broker connect & orders
    expect(mgr.getStatus().mode).toBe('unauthenticated');
    expect(() => mgr.assertBrokerConnectAllowed()).toThrow(EntitlementError);
    expect(() => mgr.assertOrderAllowed('open')).toThrow(EntitlementError);

    // 2. Complete PKCE desktop login
    const { authorizeUrl, state } = mgr.startLogin(41973);
    const parsedUrl = new URL(authorizeUrl);
    expect(parsedUrl.origin).toBe(controlPlaneUrl);
    expect(parsedUrl.searchParams.get('desktop_port')).toBe('41973');
    expect(parsedUrl.searchParams.get('code_challenge')).toBeTruthy();

    const activeStatus = await mgr.handleCallback('desktop_auth_code_1234567890', state);
    expect(activeStatus.mode).toBe('active');
    expect(activeStatus.discordUsername).toBe('trader_alice');
    expect(() => mgr.assertOrderAllowed('open')).not.toThrow();
    expect(() => mgr.assertTriggerCreateAllowed('ENTRY_BUY')).not.toThrow();

    // 3. Membership lapses -> Exit-Only Recovery Mode
    nextActive = false;
    nowMs += 10_000;
    const lapsed = await mgr.refresh({ force: true });
    expect(lapsed.mode).toBe('exit_only');
    expect(lapsed.entitlementActive).toBe(false);

    // Opening orders & entry triggers blocked, closing orders & exit triggers allowed!
    expect(() => mgr.assertOrderAllowed('open')).toThrow(/Exit-Only/i);
    expect(() => mgr.assertOrderAllowed('close')).not.toThrow();
    expect(() => mgr.assertTriggerCreateAllowed('ENTRY_BUY')).toThrow(/entry triggers are disabled/i);
    expect(() => mgr.assertTriggerCreateAllowed('EXIT')).not.toThrow();

    // 4. Expired 12h JWT auto-refreshes via ensureFreshStatus() into exit_only instead of locking user out in unauthenticated
    nowMs += 4 * 3600 * 1000; // advance well past 1h JWT expiry
    expect(mgr.getStatus().mode).toBe('unauthenticated'); // raw sync check sees expired JWT
    const recovered = await mgr.ensureFreshStatus();
    expect(recovered.mode).toBe('exit_only');
    expect(recovered.authenticated).toBe(true);
    expect(() => mgr.assertOrderAllowed('close')).not.toThrow();
    expect(() => mgr.assertOrderAllowed('open')).toThrow(/Exit-Only/i);

    // 5. Logout clears bundle
    await mgr.logout();
    expect(mgr.getStatus().mode).toBe('unauthenticated');
  });

  it('rejects JWT signed by an untrusted Ed25519 key', async () => {
    const nowMs = 1_800_000_000_000;
    const trusted = generateKeyPairSync('ed25519');
    const attacker = generateKeyPairSync('ed25519');
    const controlPlaneUrl = 'https://rh.example.com';

    const mgr = new EntitlementManager({
      required: true,
      controlPlaneUrl,
      publicKeyPem: trusted.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      store: new InMemoryEntitlementStore(),
      clock: {
        now: () => nowMs,
        sleep: async () => {},
        setTimeout: () => ({ cancel: () => {} }),
        setInterval: () => ({ cancel: () => {} }),
      },
      fetchFn: async () => {
        const nowSec = Math.floor(nowMs / 1000);
        const forgedJwt = mintSignedJwt(
          {
            iss: controlPlaneUrl,
            aud: ENTITLEMENT_AUDIENCE,
            sub: 'forged',
            iat: nowSec,
            exp: nowSec + 3600,
            discordUserId: '100000000000000001',
            discordUsername: 'attacker',
            entitlementActive: true,
            roles: ['admin'],
          },
          attacker.privateKey,
        );
        return new Response(
          JSON.stringify({
            ok: true,
            accessJwt: forgedJwt,
            refreshToken: 'forged_refresh_token_1234567890',
            expiresAtMs: (nowSec + 3600) * 1000,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const { state } = mgr.startLogin(41973);
    await expect(mgr.handleCallback('code_1234567890123456', state)).rejects.toThrow(
      /invalid_signature/i,
    );
    expect(mgr.getStatus().mode).toBe('unauthenticated');
  });

  it('encrypts OAuth and entitlement stores with safeStorage master key, avoids plaintext .key files, and migrates legacy keyfiles seamlessly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'brh-safestorage-test-'));
    const masterKeyB64 = randomBytes(32).toString('base64');
    try {
      // 1. Entitlement store: legacy keyfile -> seamless migration into safeStorage master key
      const legacyEntStore = new EncryptedFileEntitlementStore(dir, '');
      const entBundle = {
        accessJwt: 'eyJhbGciOiJFZERTQSJ9.payload.sig1234567890',
        refreshToken: 'refresh_token_legacy_1234567890',
        expiresAtMs: 1_900_000_000_000,
        lastVerifiedAtMs: 1_899_999_000_000,
      };
      legacyEntStore.save(entBundle);
      expect(existsSync(join(dir, '.entitlement.key'))).toBe(true);

      const safeEntStore = new EncryptedFileEntitlementStore(dir, masterKeyB64);
      expect(safeEntStore.load()).toEqual(entBundle);
      // Legacy plaintext key file deleted after transparent re-encryption
      expect(existsSync(join(dir, '.entitlement.key'))).toBe(false);
      // Still loads cleanly with safeStorage master key and fails with wrong key
      expect(safeEntStore.load()).toEqual(entBundle);
      const wrongKeyEntStore = new EncryptedFileEntitlementStore(
        dir,
        randomBytes(32).toString('base64'),
      );
      expect(wrongKeyEntStore.load()).toBeNull();

      // 2. Robinhood OAuth token store: legacy keyfile -> seamless migration into safeStorage master key
      const legacyTokenStore = new EncryptedFileTokenStore({ dataDir: dir, masterKeyB64: '' });
      const tokBundle = {
        accessToken: 'rh_access_token_abc123',
        refreshToken: 'rh_refresh_token_xyz789',
        expiresAtMs: 1_900_000_000_000,
        clientId: 'client-1',
        redirectUri: 'http://127.0.0.1:41973/auth/callback',
        issuer: 'https://mcp.robinhood.com',
      };
      await legacyTokenStore.save(tokBundle);
      expect(legacyTokenStore.backendName).toBe('encrypted-file');
      expect(existsSync(join(dir, '.session.key'))).toBe(true);

      const safeTokenStore = new EncryptedFileTokenStore({ dataDir: dir, masterKeyB64 });
      expect(safeTokenStore.backendName).toBe('safe-storage-encrypted-file');
      expect(await safeTokenStore.load()).toEqual(tokBundle);
      expect(existsSync(join(dir, '.session.key'))).toBe(false);
      expect(await safeTokenStore.load()).toEqual(tokBundle);

      // 3. Locked OS safeStorage refuses to downgrade to plaintext .key files
      const lockedEntStore = new EncryptedFileEntitlementStore(dir, '', true);
      expect(lockedEntStore.load()).toBeNull();
      expect(() => lockedEntStore.save(entBundle)).toThrow(/locked/i);
      expect(existsSync(join(dir, '.entitlement.key'))).toBe(false);

      const lockedTokStore = new EncryptedFileTokenStore({
        dataDir: dir,
        masterKeyB64: '',
        sealedKeyLocked: true,
      });
      await expect(lockedTokStore.load()).rejects.toThrow(/locked/i);
      await expect(lockedTokStore.save(tokBundle)).rejects.toThrow(/locked/i);
      expect(existsSync(join(dir, '.session.key'))).toBe(false);

      // 4. One-time migration from legacy @napi-rs/keyring entry + cleanup on clear()
      const keyringDir = mkdtempSync(join(tmpdir(), 'brh-keyring-migrate-'));
      try {
        let keyringSecret: string | undefined = JSON.stringify(tokBundle);
        let deleteCalls = 0;
        const fakeEntry = {
          getPassword: async () => keyringSecret,
          setPassword: async (pw: string) => {
            keyringSecret = pw;
          },
          deleteCredential: async () => {
            deleteCalls += 1;
            keyringSecret = undefined;
            return true;
          },
        };
        const migratingStore = new EncryptedFileTokenStore({
          dataDir: keyringDir,
          masterKeyB64,
          legacyKeyringEntryFactory: async () => fakeEntry,
        });
        expect(await migratingStore.load()).toEqual(tokBundle);
        expect(keyringSecret).toBeUndefined();
        expect(deleteCalls).toBe(1);
        expect(existsSync(join(keyringDir, '.session.key'))).toBe(false);
        await migratingStore.clear();
        expect(deleteCalls).toBe(2);
      } finally {
        rmSync(keyringDir, { recursive: true, force: true });
      }

      // 5. Existing v0.1.4 .logged-out marker blocks stale legacy keyring migration,
      //    and failed legacy keyring deletion on clear() writes .logged-out so next launch stays logged out.
      const loggedOutDir = mkdtempSync(join(tmpdir(), 'brh-keyring-loggedout-'));
      try {
        let staleSecret: string | undefined = JSON.stringify({
          ...tokBundle,
          savedAtMs: 1_800_000_000_000,
        });
        let denyDelete = true;
        const stubbornEntry = {
          getPassword: async () => staleSecret,
          setPassword: async (pw: string) => {
            staleSecret = pw;
          },
          deleteCredential: async () => {
            if (denyDelete) {
              throw new Error('errSecAuthFailed (-25293)');
            }
            staleSecret = undefined;
            return true;
          },
        };
        const firstStore = new EncryptedFileTokenStore({
          dataDir: loggedOutDir,
          masterKeyB64,
          legacyKeyringEntryFactory: async () => stubbornEntry,
          now: () => 1_800_000_100_000,
        });
        // Migrate on first load (delete fails silently on migration, session.enc is written)
        expect(await firstStore.load()).toMatchObject({ accessToken: tokBundle.accessToken });
        // Logout: legacy keyring deletion fails -> writes .logged-out marker and returns cleared: false
        const clearRes = await firstStore.clear();
        expect(clearRes.cleared).toBe(false);
        expect(clearRes.warning).toMatch(/\.logged-out/i);
        expect(existsSync(join(loggedOutDir, '.logged-out'))).toBe(true);

        // Relaunch (fresh store instance): MUST NOT resurrect stale keyring token!
        const relaunchedStore = new EncryptedFileTokenStore({
          dataDir: loggedOutDir,
          masterKeyB64,
          legacyKeyringEntryFactory: async () => stubbornEntry,
          now: () => 1_800_000_200_000,
        });
        expect(await relaunchedStore.load()).toBeNull();
        expect(existsSync(join(loggedOutDir, 'session.enc'))).toBe(false);

        // Once deletion succeeds on a subsequent check, stale entry & marker are both cleaned up
        denyDelete = false;
        const cleanupStore = new EncryptedFileTokenStore({
          dataDir: loggedOutDir,
          masterKeyB64,
          legacyKeyringEntryFactory: async () => stubbornEntry,
        });
        expect(await cleanupStore.load()).toBeNull();
        expect(staleSecret).toBeUndefined();
        expect(existsSync(join(loggedOutDir, '.logged-out'))).toBe(false);
      } finally {
        rmSync(loggedOutDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps pendingLogins at 64 entries and evicts the oldest state after TTL pruning', () => {
    const { publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const now = 1_750_000_000_000;
    const manager = new EntitlementManager({
      required: true,
      controlPlaneUrl: 'https://cp.example.com',
      publicKeyPem,
      store: new InMemoryEntitlementStore(),
      clock: { now: () => now, sleep: async () => {} },
    });

    const states: string[] = [];
    for (let i = 0; i < 80; i++) {
      states.push(manager.startLogin(41973).state);
    }

    const pendingMap = (manager as unknown as { pendingLogins: Map<string, unknown> }).pendingLogins;
    expect(pendingMap.size).toBe(64);
    // Oldest 16 states were evicted; newest 64 remain
    expect(pendingMap.has(states[0]!)).toBe(false);
    expect(pendingMap.has(states[15]!)).toBe(false);
    expect(pendingMap.has(states[16]!)).toBe(true);
    expect(pendingMap.has(states[79]!)).toBe(true);
  });
});
