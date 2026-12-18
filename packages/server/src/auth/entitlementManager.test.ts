import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ENTITLEMENT_AUDIENCE,
  EntitlementError,
  EntitlementManager,
  InMemoryEntitlementStore,
} from './entitlementManager.js';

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
});
