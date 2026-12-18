import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createControlPlaneApp, ENTITLEMENT_AUDIENCE } from './app.js';
import { computePkceS256, verifyEntitlementJwt } from './crypto/ed25519Jwt.js';
import type {
  DiscordClient,
  DiscordUserProfile,
  GuildRoleLookupResult,
} from './discord/discordClient.js';

class FakeDiscordClient implements DiscordClient {
  public nextProfile: DiscordUserProfile = {
    discordUserId: '100000000000000001',
    discordUsername: 'trader_alice',
    discordAvatar: null,
  };
  public nextRoleLookup: GuildRoleLookupResult = {
    status: 'member',
    roles: ['200000000000000001'],
  };

  public roleLookupCalls = 0;
  public roleLookupDelay: (() => Promise<void>) | null = null;
  public onRoleLookupStart: (() => void) | null = null;

  buildAuthorizeUrl(params: { state: string; redirectUri: string }): string {
    const url = new URL('https://discord.com/oauth2/authorize');
    url.searchParams.set('state', params.state);
    url.searchParams.set('redirect_uri', params.redirectUri);
    return url.toString();
  }

  async exchangeCodeForUser(_code: string, _redirectUri: string): Promise<DiscordUserProfile> {
    return this.nextProfile;
  }

  async getGuildMemberRoles(_discordUserId: string): Promise<GuildRoleLookupResult> {
    this.roleLookupCalls += 1;
    this.onRoleLookupStart?.();
    if (this.roleLookupDelay) {
      await this.roleLookupDelay();
    }
    return this.nextRoleLookup;
  }
}

describe('Better Robinhood Control Plane', () => {
  it('completes desktop PKCE Discord sign-in, mints verifiable Ed25519 JWT, rotates refresh token, and blocks replays', async () => {
    let nowMs = 1_800_000_000_000;
    const discord = new FakeDiscordClient();
    const ctx = createControlPlaneApp({
      publicOrigin: 'https://rh.example.com',
      discordClient: discord,
      allowedRoleIds: ['200000000000000001'],
      clock: { now: () => nowMs },
      logLevel: 'silent',
    });

    try {
      const verifier = randomBytes(32).toString('base64url');
      const challenge = computePkceS256(verifier);
      const desktopState = randomBytes(20).toString('base64url');

      // 1. Start desktop OAuth flow
      const startRes = await ctx.app.inject({
        method: 'GET',
        url: `/auth/discord?mode=desktop&desktop_port=41973&desktop_state=${desktopState}&code_challenge=${challenge}`,
      });
      expect(startRes.statusCode).toBe(302);
      const authRedirect = new URL(String(startRes.headers['location']));
      const oauthState = authRedirect.searchParams.get('state')!;
      expect(oauthState).toBeTruthy();

      // 2. Discord callback issues single-use loopback code to 127.0.0.1:41973 ONLY
      const cbRes = await ctx.app.inject({
        method: 'GET',
        url: `/auth/discord/callback?code=discord_code_1&state=${encodeURIComponent(oauthState)}`,
      });
      expect(cbRes.statusCode).toBe(302);
      const desktopCb = new URL(String(cbRes.headers['location']));
      expect(desktopCb.origin).toBe('http://127.0.0.1:41973');
      expect(desktopCb.pathname).toBe('/auth/control-plane/callback');
      expect(desktopCb.searchParams.get('state')).toBe(desktopState);
      const desktopCode = desktopCb.searchParams.get('code')!;

      // 3. Wrong PKCE verifier is rejected (and single-use code is consumed)
      const badExchange = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/entitlement/exchange',
        payload: {
          code: desktopCode,
          codeVerifier: randomBytes(32).toString('base64url'),
          desktopPort: 41973,
        },
      });
      expect(badExchange.statusCode).toBe(401);

      // Re-run clean start -> callback -> valid exchange
      const start2 = await ctx.app.inject({
        method: 'GET',
        url: `/auth/discord?mode=desktop&desktop_port=41973&desktop_state=${desktopState}&code_challenge=${challenge}`,
      });
      const st2 = new URL(String(start2.headers['location'])).searchParams.get('state')!;
      const cb2 = await ctx.app.inject({
        method: 'GET',
        url: `/auth/discord/callback?code=discord_code_2&state=${encodeURIComponent(st2)}`,
      });
      const code2 = new URL(String(cb2.headers['location'])).searchParams.get('code')!;

      const okExchange = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/entitlement/exchange',
        payload: {
          code: code2,
          codeVerifier: verifier,
          desktopPort: 41973,
          deviceLabel: 'macOS arm64',
        },
      });
      expect(okExchange.statusCode).toBe(200);
      const exBody = okExchange.json() as {
        accessJwt: string;
        refreshToken: string;
        publicKeyPem: string;
        user: { entitlementActive: boolean; discordUsername: string };
      };
      expect(exBody.user.entitlementActive).toBe(true);
      expect(exBody.user.discordUsername).toBe('trader_alice');

      // 4. Offline Ed25519 verification passes & tampered JWT fails
      const verified = verifyEntitlementJwt(exBody.accessJwt, exBody.publicKeyPem, {
        issuer: 'https://rh.example.com',
        audience: ENTITLEMENT_AUDIENCE,
        nowMs,
      });
      expect(verified.ok).toBe(true);
      const tampered = `${exBody.accessJwt.slice(0, -4)}AAAA`;
      const tamperCheck = verifyEntitlementJwt(tampered, exBody.publicKeyPem, {
        issuer: 'https://rh.example.com',
        audience: ENTITLEMENT_AUDIENCE,
        nowMs,
      });
      expect(tamperCheck.ok).toBe(false);

      // 5. Refresh rotates token; replaying old refresh token is rejected
      nowMs += 6 * 60_000; // exceed 5m role cache
      const refresh1 = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/entitlement/refresh',
        payload: { refreshToken: exBody.refreshToken },
      });
      expect(refresh1.statusCode).toBe(200);
      const r1Body = refresh1.json() as {
        refreshToken: string;
        user: { entitlementActive: boolean };
      };
      expect(r1Body.refreshToken).not.toBe(exBody.refreshToken);
      expect(r1Body.user.entitlementActive).toBe(true);

      const replay = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/entitlement/refresh',
        payload: { refreshToken: exBody.refreshToken },
      });
      expect(replay.statusCode).toBe(401);

      // 6. Transient Discord 5xx within 15m grace preserves entitlementActive (degraded=true)
      nowMs += 6 * 60_000;
      discord.nextRoleLookup = { status: 'transient_error', reason: 'discord_http_503' };
      const graceRefresh = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/entitlement/refresh',
        payload: { refreshToken: r1Body.refreshToken },
      });
      expect(graceRefresh.statusCode).toBe(200);
      const graceBody = graceRefresh.json() as {
        refreshToken: string;
        degraded: boolean;
        user: { entitlementActive: boolean };
      };
      expect(graceBody.degraded).toBe(true);
      expect(graceBody.user.entitlementActive).toBe(true);

      // 7. Explicit role removal transitions entitlementActive -> false cleanly
      nowMs += 6 * 60_000;
      discord.nextRoleLookup = { status: 'member', roles: [] };
      const lapsedRefresh = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/entitlement/refresh',
        payload: { refreshToken: graceBody.refreshToken },
      });
      expect(lapsedRefresh.statusCode).toBe(200);
      const lapsedBody = lapsedRefresh.json() as {
        accessJwt: string;
        user: { entitlementActive: boolean };
      };
      expect(lapsedBody.user.entitlementActive).toBe(false);

      // Lapsed JWT is rejected by member-gated downloads API
      const dlBlocked = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/releases/latest',
        headers: { authorization: `Bearer ${lapsedBody.accessJwt}` },
      });
      expect(dlBlocked.statusCode).toBe(403);
    } finally {
      await ctx.close();
    }
  });

  it('rejects non-entitled Discord users, rejects invalid desktop ports, and presigns R2 downloads for members', async () => {
    const nowMs = 1_800_000_000_000;
    const discord = new FakeDiscordClient();
    const ctx = createControlPlaneApp({
      publicOrigin: 'https://rh.example.com',
      discordClient: discord,
      allowedRoleIds: ['200000000000000001'],
      releasePublishToken: 'publish-secret-token-1234',
      r2Config: {
        endpoint: 'https://example-acct.r2.cloudflarestorage.com',
        bucket: 'better-robinhood-releases',
        region: 'auto',
        accessKeyId: 'AKIAEXAMPLE123456',
        secretAccessKey: 'SECRETEXAMPLE1234567890',
        defaultTtlSeconds: 60,
      },
      clock: { now: () => nowMs },
      logLevel: 'silent',
    });

    try {
      // Invalid desktop port rejected
      const badPort = await ctx.app.inject({
        method: 'GET',
        url: `/auth/discord?mode=desktop&desktop_port=80&desktop_state=${'a'.repeat(24)}&code_challenge=${'b'.repeat(43)}`,
      });
      expect(badPort.statusCode).toBe(400);

      // Register BOTH macOS .dmg installer AND .zip auto-updater asset + Windows .exe
      const pubWin = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/admin/releases',
        headers: { authorization: 'Bearer publish-secret-token-1234' },
        payload: {
          version: '0.2.0',
          platform: 'win-x64',
          filename: 'Better-Robinhood-Setup-0.2.0.exe',
          assetKind: 'installer',
          objectKey: 'v0.2.0/Better-Robinhood-Setup-0.2.0.exe',
          sha512: 'deadbeefdeadbeefdeadbeefdeadbeef',
          sizeBytes: 85_000_000,
        },
      });
      expect(pubWin.statusCode).toBe(200);

      const pubMacDmg = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/admin/releases',
        headers: { authorization: 'Bearer publish-secret-token-1234' },
        payload: {
          version: '0.2.0',
          platform: 'mac-arm64',
          filename: 'Better-Robinhood-0.2.0-arm64.dmg',
          assetKind: 'installer',
          objectKey: 'v0.2.0/Better-Robinhood-0.2.0-arm64.dmg',
          sha512: 'aaaa1111aaaa1111aaaa1111aaaa1111',
          sizeBytes: 92_000_000,
        },
      });
      expect(pubMacDmg.statusCode).toBe(200);

      const pubMacZip = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/admin/releases',
        headers: { authorization: 'Bearer publish-secret-token-1234' },
        payload: {
          version: '0.2.0',
          platform: 'mac-arm64',
          filename: 'Better-Robinhood-0.2.0-arm64-mac.zip',
          assetKind: 'update',
          objectKey: 'v0.2.0/Better-Robinhood-0.2.0-arm64-mac.zip',
          sha512: 'bbbb2222bbbb2222bbbb2222bbbb2222',
          sizeBytes: 88_000_000,
        },
      });
      expect(pubMacZip.statusCode).toBe(200);

      // Web login CSRF check: callback without initiating browser state cookie is rejected
      const startWebCsrf = await ctx.app.inject({ method: 'GET', url: '/auth/discord' });
      const stWebCsrf = new URL(String(startWebCsrf.headers['location'])).searchParams.get('state')!;
      const cbNoCookie = await ctx.app.inject({
        method: 'GET',
        url: `/auth/discord/callback?code=web_csrf&state=${encodeURIComponent(stWebCsrf)}`,
      });
      expect(cbNoCookie.statusCode).toBe(302);
      expect(String(cbNoCookie.headers['location'])).toContain('oauth_state_cookie_mismatch');

      // Valid web login carrying browser state cookie
      const startWeb = await ctx.app.inject({ method: 'GET', url: '/auth/discord' });
      const stWeb = new URL(String(startWeb.headers['location'])).searchParams.get('state')!;
      const oauthStateCookie = String(startWeb.headers['set-cookie']).split(';')[0]!;
      expect(oauthStateCookie).toContain('__Host-brh_oauth_state=');
      const cbWeb = await ctx.app.inject({
        method: 'GET',
        url: `/auth/discord/callback?code=web_ok&state=${encodeURIComponent(stWeb)}`,
        headers: { cookie: oauthStateCookie },
      });
      expect(cbWeb.statusCode).toBe(302);
      const setCookies = Array.isArray(cbWeb.headers['set-cookie'])
        ? cbWeb.headers['set-cookie']
        : [String(cbWeb.headers['set-cookie'])];
      const sessionSetCookie = setCookies.find((c) => c.startsWith('__Host-brh_session='))!;
      expect(sessionSetCookie).toContain('Secure');
      expect(sessionSetCookie).toContain('SameSite=Lax');
      const cookiePair = sessionSetCookie.split(';')[0]!;

      // Member downloads presigned R2 URL and verifies SigV4 UTF-8 code-point query sorting (X-Amz-* before response-content-disposition)
      const dlRes = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/releases/download/win-x64',
        headers: { cookie: cookiePair, accept: 'application/json' },
      });
      expect(dlRes.statusCode).toBe(200);
      const dlBody = dlRes.json() as { downloadUrl: string };
      expect(dlBody.downloadUrl).toContain('https://example-acct.r2.cloudflarestorage.com/better-robinhood-releases/v0.2.0/Better-Robinhood-Setup-0.2.0.exe');
      expect(dlBody.downloadUrl).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
      expect(dlBody.downloadUrl).toContain('X-Amz-Signature=');
      const queryPart = dlBody.downloadUrl.split('?')[1]!;
      expect(queryPart.indexOf('X-Amz-Algorithm=')).toBeLessThan(
        queryPart.indexOf('response-content-disposition='),
      );

      // macOS portal download serves .dmg installer while latest-mac.yml & updater serve .zip update asset
      const macDl = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/releases/download/mac-arm64',
        headers: { cookie: cookiePair, accept: 'application/json' },
      });
      expect(macDl.statusCode).toBe(200);
      expect((macDl.json() as { downloadUrl: string }).downloadUrl).toContain('.dmg');

      const macYml = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/updates/mac-arm64/latest-mac.yml',
        headers: { cookie: cookiePair },
      });
      expect(macYml.statusCode).toBe(200);
      expect(macYml.body).toContain('Better-Robinhood-0.2.0-arm64-mac.zip');

      const macZip = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/updates/mac-arm64/Better-Robinhood-0.2.0-arm64-mac.zip',
        headers: { cookie: cookiePair },
      });
      expect(macZip.statusCode).toBe(302);
      expect(String(macZip.headers['location'])).toContain('Better-Robinhood-0.2.0-arm64-mac.zip');

      // Cookie-authenticated PUT /api/v1/sync/preferences without X-CSRF-Token is rejected
      const badPref = await ctx.app.inject({
        method: 'PUT',
        url: '/api/v1/sync/preferences',
        headers: { cookie: cookiePair, origin: 'https://rh.example.com' },
        payload: { theme: 'paper' },
      });
      expect(badPref.statusCode).toBe(403);

      // JWKS publishes Ed25519 OKP public key
      const jwksRes = await ctx.app.inject({ method: 'GET', url: '/.well-known/jwks.json' });
      expect(jwksRes.statusCode).toBe(200);
      const jwks = jwksRes.json() as { keys: Array<{ kty: string; crv: string; alg: string }> };
      expect(jwks.keys[0]).toMatchObject({ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA' });

      // Non-member desktop callback returns 403 HTML
      discord.nextProfile = {
        discordUserId: '100000000000000099',
        discordUsername: 'outsider_bob',
        discordAvatar: null,
      };
      discord.nextRoleLookup = { status: 'not_in_guild', roles: [] };
      const startOut = await ctx.app.inject({
        method: 'GET',
        url: `/auth/discord?mode=desktop&desktop_port=41973&desktop_state=${'x'.repeat(24)}&code_challenge=${'y'.repeat(43)}`,
      });
      const stOut = new URL(String(startOut.headers['location'])).searchParams.get('state')!;
      const cbOut = await ctx.app.inject({
        method: 'GET',
        url: `/auth/discord/callback?code=outsider&state=${encodeURIComponent(stOut)}`,
      });
      expect(cbOut.statusCode).toBe(403);
    } finally {
      await ctx.close();
    }
  });

  it('renders publicReleasesUrl on /downloads when no private R2 releases are registered and rejects non-https URLs', async () => {
    const discord = new FakeDiscordClient();
    const ctx = createControlPlaneApp({
      publicOrigin: 'https://rh.example.com',
      discordClient: discord,
      allowedRoleIds: ['200000000000000001'],
      publicReleasesUrl: 'https://github.com/example/better-robinhood/releases/latest',
      logLevel: 'silent',
    });
    const ctxUnsafe = createControlPlaneApp({
      publicOrigin: 'https://rh.example.com',
      discordClient: discord,
      allowedRoleIds: ['200000000000000001'],
      publicReleasesUrl: 'javascript:alert(1)',
      logLevel: 'silent',
    });

    try {
      for (const [instance, expectLink] of [
        [ctx, true],
        [ctxUnsafe, false],
      ] as const) {
        const start = await instance.app.inject({ method: 'GET', url: '/auth/discord?mode=web' });
        const stateCookie = String(start.headers['set-cookie']).split(';')[0]!;
        const state = new URL(String(start.headers['location'])).searchParams.get('state')!;
        const cb = await instance.app.inject({
          method: 'GET',
          url: `/auth/discord/callback?code=ok&state=${encodeURIComponent(state)}`,
          headers: { cookie: stateCookie },
        });
        const rawSetCookies = cb.headers['set-cookie'];
        const setCookieList = Array.isArray(rawSetCookies)
          ? rawSetCookies
          : rawSetCookies
            ? [String(rawSetCookies)]
            : [];
        const sessionCookie = setCookieList
          .map((c) => c.split(';')[0]!)
          .find((c) => c.startsWith('__Host-brh_session='))!;
        const dl = await instance.app.inject({
          method: 'GET',
          url: '/downloads',
          headers: { cookie: sessionCookie },
        });
        expect(dl.statusCode).toBe(200);
        if (expectLink) {
          expect(dl.body).toContain('https://github.com/example/better-robinhood/releases/latest');
          expect(dl.body).toContain('Download Better Robinhood');
        } else {
          expect(dl.body).not.toContain('javascript:');
          expect(dl.body).toContain('No installers have been published yet');
        }
      }
    } finally {
      await ctx.close();
      await ctxUnsafe.close();
    }
  });

  it('enforces HTML CSP, coalesces concurrent Discord role refreshes, rate-limits auth bursts, and prunes expired artifacts', async () => {
    let nowMs = 1_800_000_000_000;
    const discord = new FakeDiscordClient();
    const ctx = createControlPlaneApp({
      publicOrigin: 'https://rh.example.com',
      discordClient: discord,
      allowedRoleIds: ['200000000000000001'],
      publicReleasesUrl: 'https://github.com/donoage/better-robinhood/releases/latest',
      authRateLimitMax: 3,
      authRateLimitWindowMs: 60_000,
      pruneIntervalMs: 0,
      clock: { now: () => nowMs },
      logLevel: 'silent',
    });

    try {
      // 1. HTML portal pages emit strict Content-Security-Policy
      const loginRes = await ctx.app.inject({ method: 'GET', url: '/login' });
      expect(loginRes.statusCode).toBe(200);
      expect(String(loginRes.headers['content-security-policy'])).toContain("default-src 'none'");
      expect(String(loginRes.headers['content-security-policy'])).toContain("frame-ancestors 'none'");

      // 2. Establish web session, then force stale role cache & fire 2 concurrent /downloads requests
      const start = await ctx.app.inject({ method: 'GET', url: '/auth/discord?mode=web' });
      const stateCookie = String(start.headers['set-cookie']).split(';')[0]!;
      const state = new URL(String(start.headers['location'])).searchParams.get('state')!;
      const cb = await ctx.app.inject({
        method: 'GET',
        url: `/auth/discord/callback?code=ok&state=${encodeURIComponent(state)}`,
        headers: { cookie: stateCookie },
      });
      const rawCookies = Array.isArray(cb.headers['set-cookie'])
        ? cb.headers['set-cookie']
        : [String(cb.headers['set-cookie'])];
      const sessionCookie = rawCookies
        .map((c) => c.split(';')[0]!)
        .find((c) => c.startsWith('__Host-brh_session='))!;

      nowMs += 6 * 60_000; // expire 5m role cache
      discord.roleLookupCalls = 0;
      let markLookupStarted!: () => void;
      const lookupStarted = new Promise<void>((resolve) => {
        markLookupStarted = resolve;
      });
      let releaseLookup!: () => void;
      const lookupGate = new Promise<void>((resolve) => {
        releaseLookup = resolve;
      });
      discord.onRoleLookupStart = markLookupStarted;
      discord.roleLookupDelay = () => lookupGate;

      const reqA = ctx.app.inject({ method: 'GET', url: '/downloads', headers: { cookie: sessionCookie } });
      await lookupStarted; // reqA is deterministically suspended inside Discord role lookup
      const reqB = ctx.app.inject({ method: 'GET', url: '/downloads', headers: { cookie: sessionCookie } });
      // Flush I/O + microtasks so reqB enters refreshUserEntitlementIfStale while lookupGate is still held
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(discord.roleLookupCalls).toBe(1);
      releaseLookup();
      const [resA, resB] = await Promise.all([reqA, reqB]);
      expect(resA.statusCode).toBe(200);
      expect(resB.statusCode).toBe(200);
      expect(String(resA.headers['content-security-policy'])).toContain("default-src 'none'");
      expect(resA.body).toContain('https://github.com/donoage/better-robinhood/releases/latest');
      expect(resA.body).toContain('First-Run Quickstart');
      expect(discord.roleLookupCalls).toBe(1);
      discord.onRoleLookupStart = null;
      discord.roleLookupDelay = null;

      // 3. Per-IP auth rate limiter rejects burst > authRateLimitMax with 429 + Retry-After
      // (1st /auth/discord call happened above in the same window; window reset after +6m so reset cleanly)
      for (let i = 0; i < 3; i++) {
        const ok = await ctx.app.inject({ method: 'GET', url: '/auth/discord?mode=web' });
        expect(ok.statusCode).toBe(302);
      }
      const limited = await ctx.app.inject({ method: 'GET', url: '/auth/discord?mode=web' });
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // 4. Expired auth artifacts are pruned cleanly while active sessions remain intact
      nowMs += 11 * 60_000; // expire the 3 unconsumed OAuth states (10m TTL) while 7d web session remains valid
      const pruned = await ctx.store.pruneExpiredAuthArtifacts(nowMs);
      expect(pruned).toBe(3);
      const stillSignedIn = await ctx.app.inject({
        method: 'GET',
        url: '/downloads',
        headers: { cookie: sessionCookie },
      });
      expect(stillSignedIn.statusCode).toBe(200);
    } finally {
      await ctx.close();
    }
  });
});
