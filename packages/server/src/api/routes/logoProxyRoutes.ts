import type { FastifyInstance } from 'fastify';
import { resolveIndexQuoteSymbol } from '@better-robinhood/shared';

const VALID_SYMBOL_RE = /^[\^A-Z0-9.\-]{1,12}$/;
const LOGO_CACHE_MAX = 500;
const LOGO_CACHE_TTL_MS = 24 * 60 * 60_000;
const LOGO_FALLBACK_TTL_MS = 10 * 60_000;

interface LogoCacheEntry {
  buf: Buffer;
  contentType: string;
  isFallback: boolean;
  fetchedAtMs: number;
}

export interface RegisterLogoProxyRoutesDeps {
  clock: { now(): number };
  isSimServer: boolean;
  logoApiBase?: string;
}

export function buildFallbackLogoSvg(symbol: string): Buffer {
  const clean = symbol.replace(/[^A-Z0-9]/g, '').slice(0, 4) || '?';
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
  }
  const hues = [148, 198, 218, 258, 32, 342, 172, 282];
  const hue = hues[hash % hues.length] ?? 210;
  const fontSize = clean.length <= 2 ? 15 : clean.length === 3 ? 12 : 10;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="hsl(${hue} 28% 18%)"/><rect x="0.75" y="0.75" width="30.5" height="30.5" rx="6.25" fill="none" stroke="hsl(${hue} 45% 42% / 0.45)" stroke-width="1.2"/><text x="16" y="16" dominant-baseline="central" text-anchor="middle" fill="#F4F5F7" font-family="ui-sans-serif,system-ui,-apple-system,sans-serif" font-weight="700" font-size="${fontSize}">${clean}</text></svg>`;
  return Buffer.from(svg, 'utf8');
}

export function registerLogoProxyRoutes(
  app: FastifyInstance,
  deps: RegisterLogoProxyRoutesDeps,
): void {
  const { clock, isSimServer } = deps;
  const logoApiBase = (
    deps.logoApiBase ??
    process.env['RH_LOGO_API_URL'] ??
    ''
  ).trim().replace(/\/+$/, '');

  const logoCache = new Map<string, LogoCacheEntry>();
  const logoInFlight = new Map<string, Promise<LogoCacheEntry>>();

  function setLogoCacheEntry(key: string, entry: LogoCacheEntry): void {
    logoCache.delete(key);
    logoCache.set(key, entry);
    while (logoCache.size > LOGO_CACHE_MAX) {
      const oldest = logoCache.keys().next().value;
      if (oldest === undefined) break;
      logoCache.delete(oldest);
    }
  }

  app.get<{ Params: { symbol: string } }>('/api/v1/logos/:symbol', async (req, reply) => {
    const rawSym = (req.params.symbol ?? '').trim().toUpperCase();
    if (!rawSym || !VALID_SYMBOL_RE.test(rawSym)) {
      return reply.code(400).send({ error: 'Invalid ticker symbol', code: 'VALIDATION_ERROR' });
    }
    const canonicalSym = resolveIndexQuoteSymbol(rawSym).replace(/^\^/, '');
    const now = clock.now();
    const cached = logoCache.get(canonicalSym);
    if (cached) {
      const ttl = cached.isFallback ? LOGO_FALLBACK_TTL_MS : LOGO_CACHE_TTL_MS;
      if (now - cached.fetchedAtMs < ttl) {
        // True LRU: promote hit to most-recently-used while preserving original fetchedAtMs
        logoCache.delete(canonicalSym);
        logoCache.set(canonicalSym, cached);
        return reply
          .header('Content-Type', cached.contentType)
          .header('Cache-Control', cached.isFallback ? 'public, max-age=600' : 'public, max-age=86400')
          .header('X-Logo-Source', cached.isFallback ? 'fallback' : 'upstream-cache')
          .send(cached.buf);
      }
    }

    if (isSimServer || !logoApiBase) {
      const buf = buildFallbackLogoSvg(canonicalSym);
      setLogoCacheEntry(canonicalSym, {
        buf,
        contentType: 'image/svg+xml; charset=utf-8',
        isFallback: true,
        fetchedAtMs: now,
      });
      return reply
        .header('Content-Type', 'image/svg+xml; charset=utf-8')
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .header('Cache-Control', 'public, max-age=3600')
        .header('X-Logo-Source', isSimServer ? 'sim-fallback' : 'fallback')
        .send(buf);
    }

    const ALLOWED_UPSTREAM_RASTER_TYPES = new Set([
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/gif',
      'image/x-icon',
      'image/vnd.microsoft.icon',
    ]);

    let pending = logoInFlight.get(canonicalSym);
    if (!pending) {
      pending = (async () => {
        try {
          const url = `${logoApiBase}/api/logos/${encodeURIComponent(canonicalSym)}/image?type=icon&size=icon`;
          const res = await fetch(url, {
            headers: { Accept: 'image/webp,image/png,image/jpeg;q=0.8' },
            signal: AbortSignal.timeout(3000),
          });
          const rawCt = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
          // Reject upstream SVG/HTML to prevent stored XSS on session-exempt logo endpoint
          if (res.ok && ALLOWED_UPSTREAM_RASTER_TYPES.has(rawCt)) {
            const arr = await res.arrayBuffer();
            if (arr.byteLength > 0 && arr.byteLength <= 256 * 1024) {
              const entry: LogoCacheEntry = {
                buf: Buffer.from(arr),
                contentType: rawCt,
                isFallback: false,
                fetchedAtMs: clock.now(),
              };
              setLogoCacheEntry(canonicalSym, entry);
              return entry;
            }
          }
        } catch {
          // Fall back to deterministic monogram SVG when upstream is unavailable or symbol has no logo
        }
        const fallback: LogoCacheEntry = {
          buf: buildFallbackLogoSvg(canonicalSym),
          contentType: 'image/svg+xml; charset=utf-8',
          isFallback: true,
          fetchedAtMs: clock.now(),
        };
        setLogoCacheEntry(canonicalSym, fallback);
        return fallback;
      })().finally(() => {
        logoInFlight.delete(canonicalSym);
      });
      logoInFlight.set(canonicalSym, pending);
    }

    const result = await pending;
    return reply
      .header('Content-Type', result.contentType)
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', result.isFallback ? 'public, max-age=600' : 'public, max-age=86400')
      .header('X-Logo-Source', result.isFallback ? 'fallback' : 'upstream')
      .send(result.buf);
  });
}
