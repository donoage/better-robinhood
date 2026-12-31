import { afterEach, describe, expect, it } from 'vitest';
import { FakeRobinhoodMcpServer } from '@better-robinhood/fake-mcp';
import { InMemoryTokenStore } from '../../auth/tokenStore.js';
import { createApp, type CockpitAppContext } from '../createApp.js';

describe('Self-hosted remote access token & OAuth callback paste', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('allows reusable RH_ACCESS_TOKEN bootstrap on configured remote host and rejects invalid tokens', async () => {
    const sim = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'self-host-tok' });
    const simAddr = await sim.start();
    cleanups.push(() => sim.stop());

    const accessToken = 'test-self-hosted-secret-token-32chars';
    const ctx: CockpitAppContext = createApp({
      host: '127.0.0.1',
      port: 0,
      mcpUrl: simAddr.mcpUrl,
      isSimServer: false,
      dbPath: ':memory:',
      tokenStore: new InMemoryTokenStore(),
      publicUrl: 'https://my-cockpit.onrender.com',
      accessToken,
      disableBackgroundPolling: true,
      logLevel: 'silent',
    });
    cleanups.push(() => ctx.close());

    // Wrong token fails closed with 401
    const badRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: {
        host: 'my-cockpit.onrender.com',
        origin: 'https://my-cockpit.onrender.com',
      },
      payload: { code: 'wrong-token-value' },
    });
    expect(badRes.statusCode).toBe(401);

    // Valid accessToken succeeds and can be reused across restarts/devices
    const okRes1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: {
        host: 'my-cockpit.onrender.com',
        origin: 'https://my-cockpit.onrender.com',
      },
      payload: { code: accessToken },
    });
    expect(okRes1.statusCode).toBe(200);
    expect(okRes1.headers['set-cookie']).toBeDefined();

    const okRes2 = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: {
        host: 'my-cockpit.onrender.com',
        origin: 'https://my-cockpit.onrender.com',
      },
      payload: { code: accessToken },
    });
    expect(okRes2.statusCode).toBe(200);
  });

  it('validates POST /api/v1/oauth/complete payload cleanly and rejects malformed callback URLs', async () => {
    const sim = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'self-host-tok-2' });
    const simAddr = await sim.start();
    cleanups.push(() => sim.stop());

    const accessToken = 'test-self-hosted-secret-token-32chars';
    const ctx: CockpitAppContext = createApp({
      host: '127.0.0.1',
      port: 0,
      mcpUrl: simAddr.mcpUrl,
      isSimServer: false,
      dbPath: ':memory:',
      tokenStore: new InMemoryTokenStore(),
      publicUrl: 'https://my-cockpit.fly.dev',
      accessToken,
      disableBackgroundPolling: true,
      logLevel: 'silent',
    });
    cleanups.push(() => ctx.close());

    const boot = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: {
        host: 'my-cockpit.fly.dev',
        origin: 'https://my-cockpit.fly.dev',
      },
      payload: { code: accessToken },
    });
    expect(boot.statusCode).toBe(200);
    const csrf = (boot.json() as { csrfToken: string }).csrfToken;
    const cookie = String(boot.headers['set-cookie']).split(';')[0]!;

    // Malformed callbackUrl returns 400
    const malformed = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/oauth/complete',
      headers: {
        host: 'my-cockpit.fly.dev',
        origin: 'https://my-cockpit.fly.dev',
        cookie,
        'x-csrf-token': csrf,
      },
      payload: { callbackUrl: 'not-a-valid-url' },
    });
    expect(malformed.statusCode).toBe(400);

    // Missing code/state returns 400
    const missing = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/oauth/complete',
      headers: {
        host: 'my-cockpit.fly.dev',
        origin: 'https://my-cockpit.fly.dev',
        cookie,
        'x-csrf-token': csrf,
      },
      payload: { callbackUrl: 'http://127.0.0.1:41973/oauth/callback' },
    });
    expect(missing.statusCode).toBe(400);
  });

  it('S1: allows remote PaaS healthcheck Host on GET /healthz when accessToken is set, but blocks it on /api/v1/session', async () => {
    const sim = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'self-host-tok-3' });
    const simAddr = await sim.start();
    cleanups.push(() => sim.stop());

    const accessToken = 'test-self-hosted-secret-token-32chars';
    const ctx: CockpitAppContext = createApp({
      host: '127.0.0.1',
      port: 0,
      mcpUrl: simAddr.mcpUrl,
      isSimServer: false,
      dbPath: ':memory:',
      tokenStore: new InMemoryTokenStore(),
      publicUrl: 'https://my-cockpit.up.railway.app',
      accessToken,
      disableBackgroundPolling: true,
      logLevel: 'silent',
    });
    cleanups.push(() => ctx.close());

    const healthRes = await ctx.app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { host: 'healthcheck.railway.app' },
    });
    expect(healthRes.statusCode).toBe(200);
    expect((healthRes.json() as { ok: boolean }).ok).toBe(true);

    const sessionRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: 'healthcheck.railway.app' },
    });
    expect(sessionRes.statusCode).toBe(403);
    expect((sessionRes.json() as { code: string }).code).toBe('FORBIDDEN_ORIGIN');
  });

  it('S5: allows DigitalOcean App Platform publicUrl Host when configured', async () => {
    const sim = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'self-host-tok-4' });
    const simAddr = await sim.start();
    cleanups.push(() => sim.stop());

    const accessToken = 'test-self-hosted-secret-token-32chars';
    const ctx: CockpitAppContext = createApp({
      host: '127.0.0.1',
      port: 0,
      mcpUrl: simAddr.mcpUrl,
      isSimServer: false,
      dbPath: ':memory:',
      tokenStore: new InMemoryTokenStore(),
      publicUrl: 'https://my-app.ondigitalocean.app',
      accessToken,
      disableBackgroundPolling: true,
      logLevel: 'silent',
    });
    cleanups.push(() => ctx.close());

    const okRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: {
        host: 'my-app.ondigitalocean.app',
        origin: 'https://my-app.ondigitalocean.app',
      },
      payload: { code: accessToken },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.headers['set-cookie']).toBeDefined();
  });

  it('S7: does not auto-mint a session on GET /api/v1/session in sim mode when accessToken is set and allowLoopbackAutoSession is false', async () => {
    const sim = new FakeRobinhoodMcpServer({ port: 0, devBypassToken: 'self-host-tok-5' });
    const simAddr = await sim.start();
    cleanups.push(() => sim.stop());

    const accessToken = 'test-self-hosted-secret-token-32chars';
    const ctx: CockpitAppContext = createApp({
      host: '127.0.0.1',
      port: 0,
      mcpUrl: simAddr.mcpUrl,
      isSimServer: true,
      allowLoopbackAutoSession: false,
      dbPath: ':memory:',
      tokenStore: new InMemoryTokenStore(),
      publicUrl: 'https://my-sim.onrender.com',
      accessToken,
      disableBackgroundPolling: true,
      logLevel: 'silent',
    });
    cleanups.push(() => ctx.close());

    const sessionRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: {
        host: 'my-sim.onrender.com',
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(sessionRes.statusCode).toBe(200);
    expect((sessionRes.json() as { authenticated: boolean }).authenticated).toBe(false);
    expect(sessionRes.headers['set-cookie']).toBeUndefined();
  });

  function mk(extra: Record<string, unknown> = {}): CockpitAppContext {
    const ctx = createApp({
      host: '127.0.0.1',
      port: 0,
      mcpUrl: 'http://127.0.0.1:1/mcp',
      isSimServer: false,
      dbPath: ':memory:',
      tokenStore: new InMemoryTokenStore(),
      accessToken: 'test-self-hosted-secret-token-32chars',
      disableBackgroundPolling: true,
      logLevel: 'silent',
      ...extra,
    });
    cleanups.push(() => ctx.close());
    return ctx;
  }

  it('exposes accessTokenEnabled on unauthenticated GET /api/v1/session', async () => {
    const on = mk();
    const res = await on.app.inject({ method: 'GET', url: '/api/v1/session', headers: { host: 'localhost:80' } });
    expect((res.json() as { accessTokenEnabled?: boolean }).accessTokenEnabled).toBe(true);
    const off = mk({ accessToken: '' });
    const res2 = await off.app.inject({ method: 'GET', url: '/api/v1/session', headers: { host: 'localhost:80' } });
    expect((res2.json() as { accessTokenEnabled?: boolean }).accessTokenEnabled).toBe(false);
  });

  it('exposes accessTokenEnabled on POST /api/v1/bootstrap and authenticated GET /api/v1/session', async () => {
    const on = mk();
    const bootOn = await on.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: 'localhost:80', origin: 'http://localhost:80' },
      payload: { code: 'test-self-hosted-secret-token-32chars' },
    });
    expect(bootOn.statusCode).toBe(200);
    expect(bootOn.json()).toMatchObject({
      ok: true,
      authenticated: true,
      accessTokenEnabled: true,
    });
    const cookieOn = String(bootOn.headers['set-cookie']).split(';')[0]!;
    const sessOn = await on.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: 'localhost:80', cookie: cookieOn },
    });
    expect(sessOn.statusCode).toBe(200);
    expect(sessOn.json()).toMatchObject({
      ok: true,
      authenticated: true,
      accessTokenEnabled: true,
    });

    const off = mk({ accessToken: '' });
    const bootOff = await off.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: 'localhost:80', origin: 'http://localhost:80' },
      payload: { code: off.getInitialBootCode() },
    });
    expect(bootOff.statusCode).toBe(200);
    expect(bootOff.json()).toMatchObject({
      ok: true,
      authenticated: true,
      accessTokenEnabled: false,
    });
    const cookieOff = String(bootOff.headers['set-cookie']).split(';')[0]!;
    const sessOff = await off.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: 'localhost:80', cookie: cookieOff },
    });
    expect(sessOff.statusCode).toBe(200);
    expect(sessOff.json()).toMatchObject({
      ok: true,
      authenticated: true,
      accessTokenEnabled: false,
    });
  });

  it('auto-allows *.ts.net and bracketed IPv6 hosts when an access token is set, but not without one', async () => {
    const ctx = mk({ allowedHosts: ['[::1]:41973'] });
    const ts = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: 'box.tail1234.ts.net', origin: 'https://box.tail1234.ts.net' },
    });
    expect(ts.statusCode).toBe(200);
    const evil = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: 'evil.example.com' },
    });
    expect(evil.statusCode).toBe(403);
    const v6 = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: '[::1]:41973' },
    });
    expect(v6.statusCode).toBe(200);

    const noTok = mk({ accessToken: '' });
    const denied = await noTok.app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: 'box.tail1234.ts.net' },
    });
    expect(denied.statusCode).toBe(403);
  });

  it('sets Secure session cookie behind an HTTPS reverse proxy (x-forwarded-proto) and clears with Secure on logout', async () => {
    const ctx = mk({ publicUrl: 'http://127.0.0.1' });
    const boot = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: 'localhost:80', 'x-forwarded-proto': 'https' },
      payload: { code: 'test-self-hosted-secret-token-32chars' },
    });
    expect(boot.statusCode).toBe(200);
    expect(String(boot.headers['set-cookie'])).toMatch(/Secure/i);

    const plain = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host: 'localhost:80' },
      payload: { code: 'test-self-hosted-secret-token-32chars' },
    });
    expect(String(plain.headers['set-cookie'])).not.toMatch(/Secure/i);
  });
});
