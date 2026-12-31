import { timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function redactRequestUrl(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  const pathOnly = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const normalizedPath = pathOnly.replace(/\/+$/, '') || '/';
  if (normalizedPath === '/oauth/callback' || normalizedPath === '/bootstrap') {
    return `${pathOnly}${qIdx >= 0 ? '?[REDACTED]' : ''}`;
  }
  if (qIdx < 0) return rawUrl;
  const query = rawUrl.slice(qIdx + 1);
  const redactedParts = query.split('&').map((segment) => {
    const eqIdx = segment.indexOf('=');
    const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment;
    let decodedKey = rawKey;
    try {
      decodedKey = decodeURIComponent(rawKey);
    } catch {
      // keep rawKey
    }
    if (/^(code|token|state|access_token|refresh_token|csrf_token)$/i.test(decodedKey.trim())) {
      return `${rawKey}=[REDACTED]`;
    }
    return segment;
  });
  return `${pathOnly}?${redactedParts.join('&')}`;
}

export function normalizeHttpHost(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.endsWith(':80')) {
    return trimmed.slice(0, -3);
  }
  if (trimmed.endsWith(':443')) {
    return trimmed.slice(0, -4);
  }
  return trimmed;
}

export function decodeRequestPath(rawUrl: string): string | null {
  const rawPath = rawUrl.split('?')[0] ?? '/';
  try {
    const decoded = decodeURIComponent(rawPath);
    if (decoded.includes('\0')) return null;
    return decoded.replace(/\/{2,}/g, '/');
  } catch {
    return null;
  }
}

export function parseCookieHeader(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return null;
}

export interface LoopbackSecurityConfig {
  allowedHostSet: ReadonlySet<string>;
  allowedDevPorts: ReadonlySet<number>;
  getActualBoundPort: () => number;
  configuredPort: number;
  /** When true (remote access token configured), *.ts.net (Tailscale Serve) hosts/origins are allowed. */
  allowTailscaleHosts?: boolean;
}

const TAILSCALE_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net(?::\d{1,5})?$/;

export function isTailscaleHost(host: string): boolean {
  return TAILSCALE_HOST_RE.test(host.trim().toLowerCase());
}

export function createLoopbackSecurityValidators(cfg: LoopbackSecurityConfig) {
  function getAllowedPorts(): Set<number> {
    const ports = new Set<number>([cfg.getActualBoundPort(), cfg.configuredPort]);
    for (const p of cfg.allowedDevPorts) ports.add(p);
    return ports;
  }

  function isAllowedHostHeader(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    const trimmed = hostHeader.trim().toLowerCase();
    if (cfg.allowedHostSet.has(normalizeHttpHost(trimmed))) {
      return true;
    }
    if (cfg.allowTailscaleHosts && isTailscaleHost(trimmed)) {
      return true;
    }
    const actualBoundPort = cfg.getActualBoundPort();
    // Fastify inject uses "localhost:80" by default when no Host header is explicitly set
    if (trimmed === 'localhost:80' || trimmed === '127.0.0.1:80') {
      return actualBoundPort === 0 || cfg.configuredPort === 0;
    }
    const match = /^(127\.0\.0\.1|localhost)(?::(\d+))?$/.exec(trimmed);
    if (!match) return false;
    const portNum = match[2] ? Number(match[2]) : 80;
    if (actualBoundPort === 0 && cfg.configuredPort === 0) return true;
    return getAllowedPorts().has(portNum);
  }

  function isAllowedOriginHeader(originHeader: string | undefined): boolean {
    if (!originHeader) return true; // Non-CORS / same-origin GET or curl/inject without Origin
    try {
      const parsed = new URL(originHeader);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      const hostWithPort = parsed.port
        ? `${parsed.hostname.toLowerCase()}:${parsed.port}`
        : parsed.hostname.toLowerCase();
      if (cfg.allowedHostSet.has(normalizeHttpHost(hostWithPort))) return true;
      if (cfg.allowTailscaleHosts && isTailscaleHost(hostWithPort)) return true;
      if (parsed.protocol !== 'http:') return false;
      const hostname = parsed.hostname.toLowerCase();
      if (hostname !== '127.0.0.1' && hostname !== 'localhost') return false;
      const portNum = parsed.port ? Number(parsed.port) : 80;
      if (cfg.getActualBoundPort() === 0 && cfg.configuredPort === 0) return true;
      return getAllowedPorts().has(portNum);
    } catch {
      return false;
    }
  }

  function validateRequestOriginSecurity(
    req: FastifyRequest,
    optsCheck: {
      isExemptCrossSite: boolean;
      isWebSocket: boolean;
      isApiPath: boolean;
      skipHostCheck?: boolean;
    },
  ): { ok: true } | { ok: false; reason: string } {
    if (optsCheck.skipHostCheck && optsCheck.isExemptCrossSite) {
      return { ok: true };
    }

    if (!isAllowedHostHeader(req.headers.host)) {
      return { ok: false, reason: `Forbidden Host header: ${req.headers.host ?? 'missing'}` };
    }

    if (optsCheck.isExemptCrossSite) {
      return { ok: true };
    }

    const origin = req.headers.origin;
    const isMutating = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';

    if (optsCheck.isWebSocket) {
      if (!origin) {
        return { ok: false, reason: 'Missing Origin header on WebSocket upgrade' };
      }
      if (!isAllowedOriginHeader(origin)) {
        return { ok: false, reason: `Forbidden WebSocket Origin header: ${origin}` };
      }
      try {
        const originHost = normalizeHttpHost(new URL(origin).host);
        const reqHost = normalizeHttpHost(req.headers.host ?? '');
        if (originHost !== reqHost) {
          return { ok: false, reason: `WebSocket Origin host (${originHost}) does not match Host (${reqHost})` };
        }
      } catch {
        return { ok: false, reason: `Invalid WebSocket Origin header: ${origin}` };
      }
    } else if (origin) {
      if (!isAllowedOriginHeader(origin)) {
        return { ok: false, reason: `Forbidden Origin header: ${origin}` };
      }
      if (isMutating) {
        try {
          const originHost = normalizeHttpHost(new URL(origin).host);
          const reqHost = normalizeHttpHost(req.headers.host ?? '');
          if (originHost !== reqHost) {
            return { ok: false, reason: `Origin host (${originHost}) does not match Host (${reqHost})` };
          }
        } catch {
          return { ok: false, reason: `Invalid Origin header: ${origin}` };
        }
      }
    }

    const secFetchSite = req.headers['sec-fetch-site'];
    if (typeof secFetchSite === 'string' && secFetchSite.length > 0) {
      const normalized = secFetchSite.toLowerCase();
      const allowedFetchSites = optsCheck.isWebSocket
        ? new Set(['same-origin'])
        : req.method === 'GET' && !optsCheck.isApiPath
          ? new Set(['same-origin', 'none'])
          : new Set(['same-origin']);
      if (!allowedFetchSites.has(normalized)) {
        return { ok: false, reason: `Forbidden Sec-Fetch-Site header: ${secFetchSite}` };
      }
    }

    return { ok: true };
  }

  return {
    isAllowedHostHeader,
    isAllowedOriginHeader,
    validateRequestOriginSecurity,
  };
}
