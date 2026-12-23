import Fastify from 'fastify';
import { SystemUpdateStatusSchema } from '@better-robinhood/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  compareSemver,
  registerUpdateRoutes,
  UPDATE_CACHE_TTL_MS,
  UPDATE_FORCE_RATE_LIMIT_MS,
} from './updateRoutes.js';

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('compareSemver', () => {
  it('compares major, minor, patch, and optional leading v prefixes accurately', () => {
    expect(compareSemver('v0.2.22', '0.2.23')).toBe(-1);
    expect(compareSemver('0.2.23', 'v0.2.22')).toBe(1);
    expect(compareSemver('v0.2.22', '0.2.22')).toBe(0);
    expect(compareSemver('V1.0.0', '0.99.99')).toBe(1);
    expect(compareSemver('0.10.0', '0.2.9')).toBe(1);
    expect(compareSemver('1.2', '1.2.0')).toBe(0);
    expect(compareSemver('0.2.23+build.42', '0.2.23')).toBe(0);
  });

  it('handles pre-release tags according to SemVer 2.0.0 precedence', () => {
    expect(compareSemver('0.2.23-rc.1', '0.2.23')).toBe(-1);
    expect(compareSemver('0.2.23', '0.2.23-rc.1')).toBe(1);
    expect(compareSemver('0.2.23-alpha.1', '0.2.23-alpha.2')).toBe(-1);
    expect(compareSemver('0.2.23-alpha.2', '0.2.23-alpha.10')).toBe(-1);
    expect(compareSemver('0.2.23-alpha', '0.2.23-alpha.1')).toBe(-1);
    expect(compareSemver('0.2.23-1', '0.2.23-alpha')).toBe(-1);
    expect(compareSemver('0.2.23-beta', '0.2.23-alpha')).toBe(1);
  });

  it('treats malformed versions safely without throwing', () => {
    expect(compareSemver('not-a-semver', '0.2.22')).toBe(-1);
    expect(compareSemver('0.2.22', 'not-a-semver')).toBe(1);
    expect(compareSemver('bad', 'also-bad')).toBe(0);
  });
});

describe('GET /api/v1/system/update-status', () => {
  it('returns currentVersion without outbound network calls in Sim mode when no fetchImpl is injected', async () => {
    const app = Fastify();
    const nowMs = 1_700_000_000_000;
    const globalFetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      registerUpdateRoutes(app, {
        currentVersion: '0.2.22',
        isSimServer: true,
        clock: { now: () => nowMs },
      });

      const res = await app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      expect(res.statusCode).toBe(200);
      const parsed = SystemUpdateStatusSchema.parse(res.json());
      expect(parsed).toEqual({
        ok: true,
        currentVersion: '0.2.22',
        latestVersion: '0.2.22',
        updateAvailable: false,
        releaseName: null,
        releaseUrl: null,
        releaseDate: null,
        releaseNotesSummary: null,
        checkedAtMs: nowMs,
        checkFailed: false,
      });
      expect(globalFetchSpy).not.toHaveBeenCalled();
    } finally {
      globalFetchSpy.mockRestore();
      await app.close();
    }
  });

  it('fetches latest GitHub release with zero-telemetry headers and reports updateAvailable when newer', async () => {
    const app = Fastify();
    const nowMs = 1_700_000_100_000;
    const fetchMock = vi.fn<typeof fetch>(async () =>
      makeJsonResponse({
        tag_name: 'v0.2.23',
        name: 'Better Robinhood v0.2.23',
        html_url: 'https://github.com/donoage/better-robinhood/releases/tag/v0.2.23',
        published_at: '2026-12-23T12:00:00Z',
        draft: false,
        prerelease: false,
        body: '## Highlights\n- Dedicated charting workspace\n- Unified update notifications',
      }),
    );

    try {
      registerUpdateRoutes(app, {
        currentVersion: '0.2.22',
        githubRepo: { owner: 'donoage', repo: 'better-robinhood' },
        fetchImpl: fetchMock,
        clock: { now: () => nowMs },
      });

      const res = await app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      expect(res.statusCode).toBe(200);
      const parsed = SystemUpdateStatusSchema.parse(res.json());
      expect(parsed).toEqual({
        ok: true,
        currentVersion: '0.2.22',
        latestVersion: '0.2.23',
        updateAvailable: true,
        releaseName: 'Better Robinhood v0.2.23',
        releaseUrl: 'https://github.com/donoage/better-robinhood/releases/tag/v0.2.23',
        releaseDate: '2026-12-23T12:00:00Z',
        releaseNotesSummary: 'Highlights · Dedicated charting workspace · Unified update notifications',
        checkedAtMs: nowMs,
        checkFailed: false,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
      expect(calledUrl).toBe('https://api.github.com/repos/donoage/better-robinhood/releases/latest');
      expect(calledInit?.headers).toEqual({
        Accept: 'application/vnd.github+json',
        'User-Agent': 'better-robinhood',
      });
      expect(calledInit?.signal).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('caches results for 30 minutes, allows ?force=1 bypass, and rate-limits forced checks to once per 30s', async () => {
    const app = Fastify();
    let nowMs = 1_700_000_000_000;
    let callCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      callCount += 1;
      return makeJsonResponse({
        tag_name: callCount === 1 ? 'v0.2.22' : `v0.2.${22 + callCount}`,
        name: `v0.2.${22 + callCount}`,
        html_url: `https://github.com/donoage/better-robinhood/releases/tag/v0.2.${22 + callCount}`,
        published_at: '2026-12-23T12:00:00Z',
      });
    });

    try {
      registerUpdateRoutes(app, {
        currentVersion: '0.2.22',
        fetchImpl: fetchMock,
        clock: { now: () => nowMs },
      });

      // Initial fetch (t = 0)
      const r1 = await app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      expect(r1.statusCode).toBe(200);
      expect(r1.json()).toMatchObject({ latestVersion: '0.2.22', updateAvailable: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 10 minutes later -> served from cache
      nowMs += 10 * 60_000;
      const r2 = await app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      expect(r2.json()).toMatchObject({ latestVersion: '0.2.22', updateAvailable: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Manual ?force=1 bypasses the 30-min cache
      const r3 = await app.inject({ method: 'GET', url: '/api/v1/system/update-status?force=1' });
      expect(r3.json()).toMatchObject({ latestVersion: '0.2.24', updateAvailable: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Second ?force=1 within 30s is rate-limited and returns cached result
      nowMs += 10_000;
      const r4 = await app.inject({ method: 'GET', url: '/api/v1/system/update-status?force=1' });
      expect(r4.json()).toMatchObject({ latestVersion: '0.2.24', updateAvailable: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Once 30s passes, ?force=1 refreshes again
      nowMs += UPDATE_FORCE_RATE_LIMIT_MS;
      const r5 = await app.inject({ method: 'GET', url: '/api/v1/system/update-status?force=1' });
      expect(r5.json()).toMatchObject({ latestVersion: '0.2.25', updateAvailable: true });
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // After 30-min cache expiry, normal GET refreshes automatically
      nowMs += UPDATE_CACHE_TTL_MS + 1;
      const r6 = await app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      expect(r6.json()).toMatchObject({ latestVersion: '0.2.26', updateAvailable: true });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      await app.close();
    }
  });

  it('deduplicates concurrent in-flight requests and handles HTTP / network errors gracefully', async () => {
    const app = Fastify();
    let nowMs = 1_700_000_000_000;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((res) => {
      releaseFirst = res;
    });
    let callIdx = 0;

    const fetchMock = vi.fn<typeof fetch>(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        await gate;
        return makeJsonResponse({ tag_name: 'v0.2.22' }, 200);
      }
      if (callIdx === 2) {
        return makeJsonResponse({ message: 'rate limited' }, 403);
      }
      throw new Error('ECONNREFUSED');
    });

    try {
      registerUpdateRoutes(app, {
        currentVersion: '0.2.22',
        fetchImpl: fetchMock,
        clock: { now: () => nowMs },
      });

      const p1 = app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      const p2 = app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      releaseFirst();
      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1.statusCode).toBe(200);
      expect(res2.statusCode).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // HTTP 403 -> checkFailed: true, updateAvailable: false
      nowMs += UPDATE_CACHE_TTL_MS + 1;
      const resErrHttp = await app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      expect(resErrHttp.statusCode).toBe(200);
      expect(SystemUpdateStatusSchema.parse(resErrHttp.json())).toMatchObject({
        ok: true,
        currentVersion: '0.2.22',
        latestVersion: null,
        updateAvailable: false,
        checkFailed: true,
      });

      // Network throw -> checkFailed: true, updateAvailable: false
      nowMs += UPDATE_CACHE_TTL_MS + 1;
      const resErrNet = await app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      expect(resErrNet.statusCode).toBe(200);
      expect(SystemUpdateStatusSchema.parse(resErrNet.json())).toMatchObject({
        ok: true,
        currentVersion: '0.2.22',
        latestVersion: null,
        updateAvailable: false,
        checkFailed: true,
      });
    } finally {
      await app.close();
    }
  });

  it('ignores draft/prerelease releases and rejects unsafe non-GitHub release URLs', async () => {
    const app = Fastify();
    let nowMs = 1_700_000_000_000;
    let callIdx = 0;

    const fetchMock = vi.fn<typeof fetch>(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return makeJsonResponse({
          tag_name: 'v0.3.0-rc.1',
          prerelease: true,
          html_url: 'https://github.com/donoage/better-robinhood/releases/tag/v0.3.0-rc.1',
        });
      }
      return makeJsonResponse({
        tag_name: 'v0.2.25',
        prerelease: false,
        draft: false,
        html_url: 'javascript:alert(1)',
      });
    });

    try {
      registerUpdateRoutes(app, {
        currentVersion: '0.2.22',
        fetchImpl: fetchMock,
        clock: { now: () => nowMs },
      });

      const r1 = await app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      expect(r1.json()).toMatchObject({
        updateAvailable: false,
        checkFailed: false,
      });

      nowMs += UPDATE_CACHE_TTL_MS + 1;
      const r2 = await app.inject({ method: 'GET', url: '/api/v1/system/update-status' });
      expect(r2.json()).toMatchObject({
        latestVersion: '0.2.25',
        updateAvailable: true,
        releaseUrl: 'https://github.com/donoage/better-robinhood/releases/tag/v0.2.25',
      });
    } finally {
      await app.close();
    }
  });
});
