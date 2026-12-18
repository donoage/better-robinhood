import { randomBytes, timingSafeEqual } from 'node:crypto';
import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  DesktopReleasePlatformSchema,
  type DesktopReleasePlatform,
  type EntitlementClaims,
} from '@better-robinhood/shared';
import { z } from 'zod';
import {
  computePkceS256,
  ENTITLEMENT_AUDIENCE,
  exportPublicJwks,
  loadOrGenerateEd25519Key,
  sha256Hex,
  signEntitlementJwt,
  verifyEntitlementJwt,
  type Ed25519KeyMaterial,
} from './crypto/ed25519Jwt.js';
export { ENTITLEMENT_AUDIENCE };
import {
  evaluateDiscordEntitlement,
  type DiscordClient,
} from './discord/discordClient.js';
import { createPresignedGetUrl, type R2PresignConfig } from './storage/r2Presign.js';
import {
  InMemoryControlPlaneStore,
  type ControlPlaneStore,
  type ControlPlaneUser,
  type StoredReleaseRecord,
} from './store/controlPlaneStore.js';

const OAUTH_STATE_TTL_MS = 10 * 60_000;
const DESKTOP_CODE_TTL_MS = 2 * 60_000;
const WEB_SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_ROLE_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_DISCORD_OUTAGE_GRACE_MS = 15 * 60_000;
const DEFAULT_AUTH_RATE_LIMIT_MAX = 30;
const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_PRUNE_INTERVAL_MS = 15 * 60_000;
const MAX_RATE_LIMIT_BUCKETS = 10_000;
const HTML_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const MAX_PREFS_BYTES = 32_768;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface ControlPlaneClock {
  now(): number;
}

export interface ControlPlaneAppOptions {
  publicOrigin: string;
  discordClient: DiscordClient;
  allowedRoleIds: string[];
  adminDiscordUserIds?: string[];
  store?: ControlPlaneStore;
  ed25519Key?: Ed25519KeyMaterial;
  r2Config?: R2PresignConfig | null;
  publicReleasesUrl?: string | null;
  releasePublishToken?: string | null;
  jwtTtlSeconds?: number;
  refreshTtlDays?: number;
  roleCacheTtlMs?: number;
  discordOutageGraceMs?: number;
  authRateLimitMax?: number;
  authRateLimitWindowMs?: number;
  pruneIntervalMs?: number;
  trustProxy?: boolean | string | string[];
  clock?: ControlPlaneClock;
  logLevel?: string;
}

export interface ControlPlaneContext {
  app: FastifyInstance;
  store: ControlPlaneStore;
  ed25519Key: Ed25519KeyMaterial;
  close(): Promise<void>;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeNextPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return '/downloads';
  if (!raw.startsWith('/') || raw.startsWith('//') || /[\\\s\x00-\x1f]/.test(raw)) {
    return '/downloads';
  }
  if (/^\/(?:auth|login|logout|api)(?:\/|$)/i.test(raw)) {
    return '/downloads';
  }
  return raw;
}

function parseBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function parseDesktopPort(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) return null;
  return num;
}

const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const DESKTOP_STATE_RE = /^[A-Za-z0-9._~-]{16,128}$/;

const ExchangeBodySchema = z.object({
  code: z.string().min(16).max(256),
  codeVerifier: z.string().min(43).max(128),
  desktopPort: z.number().int().min(1024).max(65535),
  deviceLabel: z.string().min(1).max(120).optional(),
});

const RefreshBodySchema = z.object({
  refreshToken: z.string().min(24).max(256),
  deviceLabel: z.string().min(1).max(120).optional(),
});

const LogoutBodySchema = z.object({
  refreshToken: z.string().min(24).max(256),
});

const PublishReleaseSchema = z.object({
  version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/),
  platform: DesktopReleasePlatformSchema,
  filename: z.string().regex(/^[A-Za-z0-9._-]{3,160}$/),
  assetKind: z.enum(['installer', 'update', 'blockmap']).default('installer'),
  objectKey: z.string().min(3).max(512).refine((s) => !s.includes('..') && !s.startsWith('/')),
  sha512: z.string().min(16).max(256),
  sizeBytes: z.number().int().positive(),
  metadataYml: z.string().max(64_000).nullable().optional(),
  publishedAtIso: z.string().datetime().optional(),
});

const SyncPrefsSchema = z.record(
  z
    .string()
    .min(1)
    .max(64)
    .refine((k) => !FORBIDDEN_KEYS.has(k), 'Forbidden preference key'),
  z.unknown(),
);

export function createControlPlaneApp(opts: ControlPlaneAppOptions): ControlPlaneContext {
  const publicOrigin = opts.publicOrigin.trim().replace(/\/+$/, '');
  const parsedOrigin = new URL(publicOrigin);
  const isHttps = parsedOrigin.protocol === 'https:';
  const sessionCookieName = isHttps ? '__Host-brh_session' : 'brh_session';
  const oauthStateCookieName = isHttps ? '__Host-brh_oauth_state' : 'brh_oauth_state';

  const clock: ControlPlaneClock = opts.clock ?? { now: () => Date.now() };
  const store: ControlPlaneStore = opts.store ?? new InMemoryControlPlaneStore();
  const ed25519Key =
    opts.ed25519Key ??
    loadOrGenerateEd25519Key({
      allowEphemeral: true,
    });

  const allowedRoleSet = new Set(opts.allowedRoleIds.map((r) => r.trim()).filter(Boolean));
  const adminDiscordSet = new Set((opts.adminDiscordUserIds ?? []).map((u) => u.trim()).filter(Boolean));
  const jwtTtlSec = Math.max(300, Math.min(24 * 3600, opts.jwtTtlSeconds ?? 12 * 3600));
  const refreshTtlMs = Math.max(1, Math.min(90, opts.refreshTtlDays ?? 30)) * 24 * 60 * 60_000;
  const roleCacheTtlMs = opts.roleCacheTtlMs ?? DEFAULT_ROLE_CACHE_TTL_MS;
  const discordOutageGraceMs = opts.discordOutageGraceMs ?? DEFAULT_DISCORD_OUTAGE_GRACE_MS;
  const authRateLimitMax = opts.authRateLimitMax ?? DEFAULT_AUTH_RATE_LIMIT_MAX;
  const authRateLimitWindowMs = opts.authRateLimitWindowMs ?? DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS;
  const pruneIntervalMs = opts.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
  const discordRedirectUri = `${publicOrigin}/auth/discord/callback`;
  let publicReleasesUrl: string | null = null;
  if (opts.publicReleasesUrl && opts.publicReleasesUrl.trim().length > 0) {
    try {
      const parsedRel = new URL(opts.publicReleasesUrl.trim());
      if (parsedRel.protocol === 'https:') {
        publicReleasesUrl = parsedRel.toString();
      }
    } catch {
      // Ignore invalid optional releases URL
    }
  }

  const app = Fastify({
    trustProxy: opts.trustProxy ?? false,
    logger:
      opts.logLevel === 'silent'
        ? false
        : {
            level: opts.logLevel ?? 'info',
            redact: [
              'req.headers.authorization',
              'req.headers.cookie',
              'res.headers["set-cookie"]',
            ],
          },
  });

  void app.register(fastifyCookie);

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    if (isHttps) {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    if (!reply.getHeader('Cache-Control')) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  function issueJwtForUser(user: ControlPlaneUser, nowMs: number): {
    accessJwt: string;
    expiresAtMs: number;
    claims: EntitlementClaims;
  } {
    const iat = Math.floor(nowMs / 1000);
    const exp = iat + jwtTtlSec;
    const claims: EntitlementClaims = {
      iss: publicOrigin,
      aud: ENTITLEMENT_AUDIENCE,
      sub: user.id,
      iat,
      exp,
      discordUserId: user.discordUserId,
      discordUsername: user.discordUsername,
      entitlementActive: user.entitlementActive,
      roles: user.entitlementRoles,
    };
    return {
      accessJwt: signEntitlementJwt(claims, ed25519Key),
      expiresAtMs: exp * 1000,
      claims,
    };
  }

  async function resolveWebSessionAndUser(
    req: FastifyRequest,
  ): Promise<{ session: { tokenHash: string; csrfTokenHash: string }; user: ControlPlaneUser } | null> {
    const rawCookie = req.cookies?.[sessionCookieName];
    if (!rawCookie || typeof rawCookie !== 'string') return null;
    const found = await store.getWebSessionWithUser(sha256Hex(rawCookie), clock.now());
    if (!found) return null;
    return {
      session: {
        tokenHash: found.session.tokenHash,
        csrfTokenHash: found.session.csrfTokenHash,
      },
      user: found.user,
    };
  }

  async function resolveWebUser(req: FastifyRequest): Promise<ControlPlaneUser | null> {
    const res = await resolveWebSessionAndUser(req);
    return res?.user ?? null;
  }

  function isValidWebOrigin(req: FastifyRequest): boolean {
    const origin = req.headers.origin;
    if (origin && origin !== publicOrigin) return false;
    const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].toLowerCase() : '';
    if (secFetchSite && secFetchSite !== 'same-origin') return false;
    return true;
  }

  async function resolveBearerClaims(req: FastifyRequest): Promise<EntitlementClaims | null> {
    const token = parseBearerToken(req.headers.authorization);
    if (!token) return null;
    const verified = verifyEntitlementJwt(token, ed25519Key.publicKey, {
      issuer: publicOrigin,
      audience: ENTITLEMENT_AUDIENCE,
      nowMs: clock.now(),
    });
    return verified.ok ? verified.claims : null;
  }

  const rateBuckets = new Map<string, { count: number; resetAtMs: number }>();

  function enforceAuthRateLimit(req: FastifyRequest, reply: FastifyReply, scope: string): boolean {
    if (authRateLimitMax <= 0) return true;
    const nowMs = clock.now();
    const key = `${scope}:${req.ip || 'unknown'}`;
    const existing = rateBuckets.get(key);
    if (!existing || nowMs >= existing.resetAtMs) {
      if (rateBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
        for (const [k, v] of rateBuckets.entries()) {
          if (nowMs >= v.resetAtMs) rateBuckets.delete(k);
        }
        while (rateBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
          const oldest = rateBuckets.keys().next().value;
          if (oldest === undefined) break;
          rateBuckets.delete(oldest);
        }
      }
      // Delete first so renewed active keys move to the tail of Map insertion order
      rateBuckets.delete(key);
      rateBuckets.set(key, { count: 1, resetAtMs: nowMs + authRateLimitWindowMs });
      return true;
    }
    if (existing.count >= authRateLimitMax) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000));
      reply.header('Retry-After', String(retryAfterSec));
      void reply.code(429).send({
        error: 'Too many authentication requests; please retry shortly',
        code: 'RATE_LIMITED',
      });
      return false;
    }
    existing.count += 1;
    return true;
  }

  const inFlightRoleRefresh = new Map<
    string,
    Promise<{ user: ControlPlaneUser; degraded: boolean; reason: string | null }>
  >();

  async function refreshUserEntitlementIfStale(
    user: ControlPlaneUser,
    optsRefresh?: { force?: boolean },
  ): Promise<{ user: ControlPlaneUser; degraded: boolean; reason: string | null }> {
    const nowMs = clock.now();
    const lastChecked = user.entitlementCheckedAtMs ?? 0;
    if (!optsRefresh?.force && lastChecked > 0 && nowMs - lastChecked < roleCacheTtlMs) {
      return {
        user,
        degraded: false,
        reason: user.entitlementActive ? null : 'membership_required',
      };
    }

    const existing = inFlightRoleRefresh.get(user.id);
    if (existing) {
      return existing;
    }

    const run = (async (): Promise<{
      user: ControlPlaneUser;
      degraded: boolean;
      reason: string | null;
    }> => {
      const lookup = await opts.discordClient.getGuildMemberRoles(user.discordUserId);
      if (lookup.status === 'transient_error') {
        const withinGrace =
          user.entitlementActive && lastChecked > 0 && nowMs - lastChecked <= discordOutageGraceMs;
        if (withinGrace) {
          return { user, degraded: true, reason: lookup.reason };
        }
        return {
          user: { ...user, entitlementActive: false },
          degraded: true,
          reason: lookup.reason,
        };
      }

      const evalRes = evaluateDiscordEntitlement({
        discordUserId: user.discordUserId,
        roles: lookup.roles,
        allowedRoleIds: allowedRoleSet,
        adminDiscordUserIds: adminDiscordSet,
      });
      const updated =
        (await store.updateUserEntitlement(user.id, evalRes.active, evalRes.matchedRoles, nowMs)) ?? {
          ...user,
          entitlementActive: evalRes.active,
          entitlementRoles: evalRes.matchedRoles,
          entitlementCheckedAtMs: nowMs,
        };
      return {
        user: updated,
        degraded: false,
        reason: updated.entitlementActive
          ? null
          : lookup.status === 'not_in_guild'
            ? 'not_in_guild'
            : 'membership_required',
      };
    })().finally(() => {
      inFlightRoleRefresh.delete(user.id);
    });

    inFlightRoleRefresh.set(user.id, run);
    return run;
  }

  function buildDownloadUrl(release: StoredReleaseRecord): string | null {
    if (!opts.r2Config) return null;
    return createPresignedGetUrl(opts.r2Config, release.objectKey, {
      nowMs: clock.now(),
      downloadFilename: release.filename,
    });
  }

  const brandMarkSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<defs>' +
    '<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#17221E"/><stop offset="100%" stop-color="#0A0E0D"/></linearGradient>' +
    '<linearGradient id="up" x1="16%" y1="84%" x2="86%" y2="12%"><stop offset="0%" stop-color="#059669"/><stop offset="50%" stop-color="#10B981"/><stop offset="100%" stop-color="#6EE7B7"/></linearGradient>' +
    '<linearGradient id="lo" x1="20%" y1="85%" x2="85%" y2="18%"><stop offset="0%" stop-color="#0C5950"/><stop offset="100%" stop-color="#2DD4BF"/></linearGradient>' +
    '<linearGradient id="sp" x1="0%" y1="100%" x2="100%" y2="0%"><stop offset="0%" stop-color="#10B981"/><stop offset="100%" stop-color="#ECFDF5"/></linearGradient>' +
    '</defs>' +
    '<rect x="1" y="1" width="30" height="30" rx="7.5" fill="url(#bg)" stroke="#234237" stroke-width="1"/>' +
    '<path d="M9.6 21.8 C8.5 18.0, 9.7 14.0, 12.6 11.1 L12.0 13.7 L14.5 9.8 C17.4 7.7, 21.0 6.6, 25.0 6.8 C21.8 10.6, 16.4 15.8, 10.2 22.0 Z" fill="url(#up)"/>' +
    '<path d="M25.0 6.8 C24.8 11.7, 23.0 15.9, 19.8 18.8 L17.3 18.1 L18.4 20.0 C15.8 21.8, 13.0 22.6, 10.2 22.2 C16.4 16.0, 21.8 10.8, 25.0 6.8 Z" fill="url(#lo)"/>' +
    '<path d="M6.4 24.7 C6.0 25.1, 6.9 26.0, 7.3 25.6 L24.2 7.8 C24.4 7.6, 24.2 7.4, 24.0 7.6 Z" fill="url(#sp)"/>' +
    '</svg>';
  const faviconDataUri = `data:image/svg+xml;base64,${Buffer.from(brandMarkSvg, 'utf8').toString('base64')}`;

  function renderHtmlPage(title: string, bodyHtml: string): string {
    return (
      `<!doctype html><html lang="en"><head><meta charset="utf-8" />` +
      `<meta name="viewport" content="width=device-width,initial-scale=1" />` +
      `<link rel="icon" type="image/svg+xml" href="${faviconDataUri}" />` +
      `<title>${escapeHtml(title)}</title>` +
      `<style>body{font-family:system-ui,-apple-system,sans-serif;background:#111214;color:#e8eaee;margin:0;padding:48px 20px;line-height:1.5}` +
      `.card{max-width:560px;margin:0 auto;background:#181a1f;border:1px solid #2b2f38;border-radius:14px;padding:28px}` +
      `.brand{display:flex;align-items:center;gap:12px;margin:0 0 12px}.brand svg{width:32px;height:32px;flex:none}` +
      `h1{margin:0 0 8px;font-size:22px}.brand h1{margin:0}.brand-accent{color:#26a69a}p{color:#a8b0be;margin:0 0 18px}` +
      `.btn{display:inline-block;padding:10px 18px;border-radius:8px;background:#5865f2;color:#fff;font-weight:600;text-decoration:none;border:0;cursor:pointer}` +
      `.btn-dl{background:#10b981;color:#052e16;margin-right:10px;margin-bottom:10px}` +
      `.guide{margin:16px 0 18px;padding:14px 16px;border-radius:10px;background:#121419;border:1px solid #262b36;font-size:13px;color:#b8c0ce}` +
      `.guide h2{margin:0 0 8px;font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:#6ee7b7}` +
      `.guide ol,.guide ul{margin:0 0 10px;padding-left:18px}.guide li{margin:4px 0}.guide strong{color:#e8eaee}` +
      `.meta{font-size:13px;color:#8c95a6;margin-top:16px}code{background:#232730;padding:2px 6px;border-radius:4px}</style>` +
      `</head><body><main class="card">${bodyHtml}</main></body></html>`
    );
  }

  function sendHtml(reply: FastifyReply, statusCode: number, title: string, bodyHtml: string) {
    reply.header('Content-Security-Policy', HTML_CONTENT_SECURITY_POLICY);
    return reply
      .code(statusCode)
      .type('text/html; charset=utf-8')
      .send(renderHtmlPage(title, bodyHtml));
  }

  let pruneTimer: ReturnType<typeof setInterval> | null = null;
  if (pruneIntervalMs > 0) {
    pruneTimer = setInterval(() => {
      void store.pruneExpiredAuthArtifacts(clock.now()).catch((err) => {
        app.log.warn({ err }, 'Failed to prune expired control-plane auth artifacts');
      });
    }, pruneIntervalMs);
    pruneTimer.unref();
  }

  // -------------------------------------------------------------------------
  // Health & Public JWKS
  // -------------------------------------------------------------------------

  app.get('/healthz', { logLevel: 'silent' }, async (_req, reply) => {
    return reply.code(200).send({ ok: true });
  });

  app.get('/readyz', { logLevel: 'silent' }, async (_req, reply) => {
    const dbOk = await store.ping();
    return reply.code(dbOk ? 200 : 503).send({ ok: dbOk });
  });

  app.get('/.well-known/jwks.json', async (_req, reply) => {
    reply.header('Cache-Control', 'public, max-age=300');
    return reply.code(200).send(exportPublicJwks(ed25519Key));
  });

  // -------------------------------------------------------------------------
  // Portal & Discord OAuth2 (Web Downloads + Desktop PKCE Loopback)
  // -------------------------------------------------------------------------

  app.get('/', async (req, reply) => {
    const user = await resolveWebUser(req);
    if (user) {
      return reply.redirect('/downloads');
    }
    return reply.redirect('/login');
  });

  app.get('/login', async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const errCode = typeof query['error'] === 'string' ? query['error'] : null;
    const errorHtml = errCode
      ? `<p style="color:#f87171">Sign-in notice: <code>${escapeHtml(errCode)}</code></p>`
      : '';
    return sendHtml(
      reply,
      200,
      'Better Robinhood — Member Portal',
      `<div class="brand">${brandMarkSvg}<h1><span class="brand-accent">Better</span> Robinhood</h1></div>` +
        `<p>Open-source desktop options workstation for Robinhood MCP. Sign in with Discord to download signed macOS &amp; Windows installers.</p>` +
        errorHtml +
        `<a class="btn" href="/auth/discord">Continue with Discord</a>` +
        `<p class="meta">Your Robinhood credentials stay strictly on your own computer. This server only verifies Discord membership and serves signed installers.</p>`,
    );
  });

  app.get('/auth/discord', async (req, reply) => {
    if (!enforceAuthRateLimit(req, reply, 'auth_start')) return;
    const query = req.query as Record<string, unknown>;
    const mode = query['mode'] === 'desktop' ? 'desktop' : 'web';
    let desktopPort: number | null = null;
    let desktopState: string | null = null;
    let codeChallenge: string | null = null;

    if (mode === 'desktop') {
      desktopPort = parseDesktopPort(query['desktop_port']);
      const rawDesktopState = typeof query['desktop_state'] === 'string' ? query['desktop_state'].trim() : '';
      const rawChallenge = typeof query['code_challenge'] === 'string' ? query['code_challenge'].trim() : '';
      if (!desktopPort || !DESKTOP_STATE_RE.test(rawDesktopState) || !PKCE_CHALLENGE_RE.test(rawChallenge)) {
        return reply.code(400).send({
          error: 'Desktop auth requires valid desktop_port (1024-65535), desktop_state, and PKCE S256 code_challenge',
          code: 'INVALID_DESKTOP_AUTH_PARAMS',
        });
      }
      desktopState = rawDesktopState;
      codeChallenge = rawChallenge;
    }

    const state = randomBytes(24).toString('base64url');
    const nowMs = clock.now();
    await store.saveOAuthState({
      stateHash: sha256Hex(state),
      mode,
      desktopPort,
      desktopState,
      codeChallenge,
      nextPath: mode === 'web' ? sanitizeNextPath(query['next']) : null,
      expiresAtMs: nowMs + OAUTH_STATE_TTL_MS,
    });

    if (mode === 'web') {
      // Bind web OAuth state to initiating browser to prevent Login CSRF
      reply.setCookie(oauthStateCookieName, state, {
        httpOnly: true,
        secure: isHttps,
        sameSite: 'lax',
        path: '/',
        maxAge: Math.floor(OAUTH_STATE_TTL_MS / 1000),
      });
    }

    const authorizeUrl = opts.discordClient.buildAuthorizeUrl({
      state,
      redirectUri: discordRedirectUri,
    });
    return reply.redirect(authorizeUrl);
  });

  app.get('/auth/discord/callback', async (req, reply) => {
    if (!enforceAuthRateLimit(req, reply, 'auth_cb')) return;
    const query = req.query as Record<string, unknown>;
    const discordErr = typeof query['error'] === 'string' ? query['error'] : null;
    const code = typeof query['code'] === 'string' ? query['code'].trim() : '';
    const state = typeof query['state'] === 'string' ? query['state'].trim() : '';

    if (discordErr || !code || !state) {
      return reply.redirect(`/login?error=${encodeURIComponent(discordErr ?? 'missing_oauth_params')}`);
    }

    const nowMs = clock.now();
    const pending = await store.consumeOAuthState(sha256Hex(state), nowMs);
    if (!pending) {
      return reply.redirect('/login?error=invalid_or_expired_state');
    }

    if (pending.mode === 'web') {
      const stateCookie = req.cookies?.[oauthStateCookieName];
      reply.clearCookie(oauthStateCookieName, {
        httpOnly: true,
        secure: isHttps,
        sameSite: 'lax',
        path: '/',
      });
      if (typeof stateCookie !== 'string' || !safeEqual(sha256Hex(stateCookie), pending.stateHash)) {
        return reply.redirect('/login?error=oauth_state_cookie_mismatch');
      }
    }

    let profile;
    try {
      profile = await opts.discordClient.exchangeCodeForUser(code, discordRedirectUri);
    } catch {
      return reply.redirect('/login?error=discord_exchange_failed');
    }

    const roleLookup = await opts.discordClient.getGuildMemberRoles(profile.discordUserId);
    if (roleLookup.status === 'transient_error') {
      return reply.redirect('/login?error=discord_role_check_unavailable');
    }

    const evalRes = evaluateDiscordEntitlement({
      discordUserId: profile.discordUserId,
      roles: roleLookup.roles,
      allowedRoleIds: allowedRoleSet,
      adminDiscordUserIds: adminDiscordSet,
    });

    const user = await store.upsertUser({
      discordUserId: profile.discordUserId,
      discordUsername: profile.discordUsername,
      discordAvatar: profile.discordAvatar,
      entitlementActive: evalRes.active,
      entitlementRoles: evalRes.matchedRoles,
      entitlementCheckedAtMs: nowMs,
    });

    if (pending.mode === 'desktop') {
      if (!pending.desktopPort || !pending.codeChallenge || !pending.desktopState) {
        return reply.code(400).send({ error: 'Malformed desktop OAuth state', code: 'INVALID_STATE' });
      }
      if (!user.entitlementActive) {
        return sendHtml(
          reply,
          403,
          'Membership Required — Better Robinhood',
          `<h1>Active Discord Membership Required</h1>` +
            `<p>Signed in as <strong>${escapeHtml(user.discordUsername)}</strong>, but no eligible member role was found in the Discord server.</p>` +
            `<p class="meta">You can still build Better Robinhood from source anytime on GitHub, or verify your Discord role and retry.</p>`,
        );
      }

      const desktopCode = randomBytes(32).toString('base64url');
      await store.saveDesktopAuthCode({
        codeHash: sha256Hex(desktopCode),
        userId: user.id,
        codeChallenge: pending.codeChallenge,
        desktopPort: pending.desktopPort,
        expiresAtMs: nowMs + DESKTOP_CODE_TTL_MS,
      });

      const callbackUrl = new URL(`http://127.0.0.1:${pending.desktopPort}/auth/control-plane/callback`);
      callbackUrl.searchParams.set('code', desktopCode);
      callbackUrl.searchParams.set('state', pending.desktopState);
      return reply.redirect(callbackUrl.toString());
    }

    // Web portal session
    const sessionToken = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(24).toString('base64url');
    await store.createWebSession({
      tokenHash: sha256Hex(sessionToken),
      userId: user.id,
      csrfTokenHash: sha256Hex(csrfToken),
      expiresAtMs: nowMs + WEB_SESSION_TTL_MS,
    });
    reply.setCookie(sessionCookieName, sessionToken, {
      httpOnly: true,
      secure: isHttps,
      sameSite: 'lax',
      path: '/',
      maxAge: Math.floor(WEB_SESSION_TTL_MS / 1000),
    });
    return reply.redirect(pending.nextPath ?? '/downloads');
  });

  app.post('/logout', async (req, reply) => {
    if (!isValidWebOrigin(req)) {
      return reply.code(403).send({ error: 'Cross-site logout rejected', code: 'FORBIDDEN_ORIGIN' });
    }
    const rawCookie = req.cookies?.[sessionCookieName];
    if (rawCookie && typeof rawCookie === 'string') {
      await store.deleteWebSession(sha256Hex(rawCookie));
    }
    reply.clearCookie(sessionCookieName, {
      httpOnly: true,
      secure: isHttps,
      sameSite: 'lax',
      path: '/',
    });
    return reply.redirect('/login');
  });

  // -------------------------------------------------------------------------
  // Desktop Entitlement Token API (PKCE Exchange, Atomic Refresh Rotation, Logout)
  // -------------------------------------------------------------------------

  app.post('/api/v1/entitlement/exchange', async (req, reply) => {
    if (!enforceAuthRateLimit(req, reply, 'entitlement_exchange')) return;
    const parsed = ExchangeBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid exchange payload', code: 'VALIDATION_ERROR' });
    }
    const nowMs = clock.now();
    const record = await store.consumeDesktopAuthCode(sha256Hex(parsed.data.code), nowMs);
    if (!record) {
      return reply.code(401).send({ error: 'Invalid or expired desktop auth code', code: 'INVALID_CODE' });
    }
    if (record.desktopPort !== parsed.data.desktopPort) {
      return reply.code(401).send({ error: 'Desktop port mismatch', code: 'PORT_MISMATCH' });
    }
    const computedChallenge = computePkceS256(parsed.data.codeVerifier);
    if (!safeEqual(computedChallenge, record.codeChallenge)) {
      return reply.code(401).send({ error: 'PKCE verification failed', code: 'INVALID_PKCE' });
    }

    const user = await store.getUserById(record.userId);
    if (!user) {
      return reply.code(401).send({ error: 'User not found', code: 'USER_NOT_FOUND' });
    }
    const checked = await refreshUserEntitlementIfStale(user);
    if (!checked.user.entitlementActive) {
      return reply.code(403).send({
        error: 'Active Discord membership required',
        code: 'MEMBERSHIP_REQUIRED',
        reason: checked.reason,
      });
    }

    const refreshToken = randomBytes(32).toString('base64url');
    await store.saveDesktopRefreshToken({
      tokenHash: sha256Hex(refreshToken),
      userId: checked.user.id,
      deviceLabel: parsed.data.deviceLabel ?? null,
      revokedAtMs: null,
      expiresAtMs: nowMs + refreshTtlMs,
    });

    const jwt = issueJwtForUser(checked.user, nowMs);
    return reply.code(200).send({
      ok: true,
      accessJwt: jwt.accessJwt,
      refreshToken,
      expiresAtMs: jwt.expiresAtMs,
      publicKeyPem: ed25519Key.publicKeyPem,
      user: {
        id: checked.user.id,
        discordUserId: checked.user.discordUserId,
        discordUsername: checked.user.discordUsername,
        roles: checked.user.entitlementRoles,
        entitlementActive: checked.user.entitlementActive,
      },
    });
  });

  app.post('/api/v1/entitlement/refresh', async (req, reply) => {
    if (!enforceAuthRateLimit(req, reply, 'entitlement_refresh')) return;
    const parsed = RefreshBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid refresh payload', code: 'VALIDATION_ERROR' });
    }
    const nowMs = clock.now();
    const newRefreshToken = randomBytes(32).toString('base64url');
    const rotated = await store.rotateDesktopRefreshToken(
      sha256Hex(parsed.data.refreshToken),
      {
        tokenHash: sha256Hex(newRefreshToken),
        deviceLabel: parsed.data.deviceLabel ?? null,
        revokedAtMs: null,
        expiresAtMs: nowMs + refreshTtlMs,
      },
      nowMs,
    );
    if (!rotated) {
      return reply.code(401).send({
        error: 'Refresh token invalid, expired, or already rotated',
        code: 'INVALID_REFRESH_TOKEN',
      });
    }

    const user = await store.getUserById(rotated.userId);
    if (!user) {
      return reply.code(401).send({ error: 'User not found', code: 'USER_NOT_FOUND' });
    }

    const checked = await refreshUserEntitlementIfStale(user);
    const jwt = issueJwtForUser(checked.user, nowMs);
    return reply.code(200).send({
      ok: true,
      accessJwt: jwt.accessJwt,
      refreshToken: newRefreshToken,
      expiresAtMs: jwt.expiresAtMs,
      degraded: checked.degraded,
      reason: checked.reason,
      user: {
        id: checked.user.id,
        discordUserId: checked.user.discordUserId,
        discordUsername: checked.user.discordUsername,
        roles: checked.user.entitlementRoles,
        entitlementActive: checked.user.entitlementActive,
      },
    });
  });

  app.post('/api/v1/entitlement/logout', async (req, reply) => {
    if (!enforceAuthRateLimit(req, reply, 'entitlement_logout')) return;
    const parsed = LogoutBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid logout payload', code: 'VALIDATION_ERROR' });
    }
    await store.revokeDesktopRefreshToken(sha256Hex(parsed.data.refreshToken), clock.now());
    return reply.code(200).send({ ok: true });
  });

  // -------------------------------------------------------------------------
  // Member-Gated Downloads, Auto-Update Feed & Synced Preferences
  // -------------------------------------------------------------------------

  async function requireEntitledCaller(
    req: FastifyRequest,
    reply: FastifyReply,
    optsCaller?: { requireCsrfOnCookie?: boolean },
  ): Promise<{ userId: string; discordUsername: string } | null> {
    const bearer = await resolveBearerClaims(req);
    if (bearer) {
      if (!bearer.entitlementActive) {
        void reply.code(403).send({ error: 'Membership expired', code: 'MEMBERSHIP_EXPIRED' });
        return null;
      }
      return { userId: bearer.sub, discordUsername: bearer.discordUsername };
    }
    const webCtx = await resolveWebSessionAndUser(req);
    if (!webCtx) {
      void reply.code(401).send({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
      return null;
    }
    if (optsCaller?.requireCsrfOnCookie) {
      if (!isValidWebOrigin(req)) {
        void reply.code(403).send({ error: 'Forbidden cross-site request', code: 'FORBIDDEN_ORIGIN' });
        return null;
      }
      const csrfHeader = req.headers['x-csrf-token'];
      if (
        typeof csrfHeader !== 'string' ||
        !safeEqual(sha256Hex(csrfHeader), webCtx.session.csrfTokenHash)
      ) {
        void reply.code(403).send({ error: 'Invalid or missing X-CSRF-Token', code: 'INVALID_CSRF' });
        return null;
      }
    }
    const checked = await refreshUserEntitlementIfStale(webCtx.user);
    if (!checked.user.entitlementActive) {
      void reply.code(403).send({ error: 'Active Discord membership required', code: 'MEMBERSHIP_REQUIRED' });
      return null;
    }
    return { userId: checked.user.id, discordUsername: checked.user.discordUsername };
  }

  app.get('/downloads', async (req, reply) => {
    const webUser = await resolveWebUser(req);
    if (!webUser) {
      return reply.redirect('/login?next=/downloads');
    }
    const checked = await refreshUserEntitlementIfStale(webUser);
    if (!checked.user.entitlementActive) {
      return sendHtml(
        reply,
        403,
        'Membership Required — Better Robinhood',
        `<h1>Active Discord Membership Required</h1>` +
          `<p>Signed in as <strong>${escapeHtml(checked.user.discordUsername)}</strong>, but your Discord account does not hold an eligible member role.</p>` +
          `<form method="POST" action="/logout"><button class="btn" type="submit">Sign out</button></form>`,
      );
    }

    const latest = await store.listLatestReleases();
    const buttonsHtml =
      latest.length > 0
        ? latest
            .map(
              (rel) =>
                `<a class="btn btn-dl" href="/api/v1/releases/download/${encodeURIComponent(rel.platform)}">` +
                `Download ${escapeHtml(rel.platform)} (v${escapeHtml(rel.version)})</a>`,
            )
            .join('')
        : publicReleasesUrl
          ? `<a class="btn btn-dl" href="${escapeHtml(publicReleasesUrl)}" target="_blank" rel="noopener noreferrer">` +
            `Download Better Robinhood (macOS &amp; Windows)</a>`
          : `<p>No installers have been published yet.</p>`;

    return sendHtml(
      reply,
      200,
      'Downloads — Better Robinhood',
      `<div class="brand">${brandMarkSvg}<h1><span class="brand-accent">Better</span> Robinhood Downloads</h1></div>` +
        `<p>Welcome, <strong>${escapeHtml(checked.user.discordUsername)}</strong>. Download the standalone desktop app for macOS or Windows:</p>` +
        `<div>${buttonsHtml}</div>` +
        `<section class="guide">` +
        `<h2>First-Run Quickstart (Standalone Local App)</h2>` +
        `<ol>` +
        `<li><strong>Install &amp; open:</strong> On macOS, if Gatekeeper warns on first launch, <strong>Right-click &rarr; Open</strong>. On Windows SmartScreen, click <strong>More info &rarr; Run anyway</strong>.</li>` +
        `<li><strong>Sign in with Discord:</strong> Confirms your member role once on launch.</li>` +
        `<li><strong>Connect Robinhood MCP locally:</strong> Your Robinhood OAuth tokens stay 100% on <code>127.0.0.1</code> and never touch any external server.</li>` +
        `</ol>` +
        `<p class="meta" style="margin:0">Before going LIVE: fund your <strong>Robinhood Agentic Account</strong> and turn <strong>Trade Approvals OFF</strong> in Robinhood &rarr; Agentic Settings for instant exits.</p>` +
        `</section>` +
        `<form method="POST" action="/logout"><button class="btn" type="submit">Sign out</button></form>`,
    );
  });

  app.get('/api/v1/releases/latest', async (req, reply) => {
    const caller = await requireEntitledCaller(req, reply);
    if (!caller) return;
    const latest = await store.listLatestReleases();
    return reply.code(200).send({
      ok: true,
      releases: latest.map((r) => ({
        version: r.version,
        platform: r.platform,
        filename: r.filename,
        sha512: r.sha512,
        sizeBytes: r.sizeBytes,
        publishedAtIso: r.publishedAtIso,
      })),
    });
  });

  app.get<{ Params: { platform: string } }>('/api/v1/releases/download/:platform', async (req, reply) => {
    const caller = await requireEntitledCaller(req, reply);
    if (!caller) return;
    const parsedPlatform = DesktopReleasePlatformSchema.safeParse(req.params.platform);
    if (!parsedPlatform.success) {
      return reply.code(400).send({ error: 'Unknown platform', code: 'INVALID_PLATFORM' });
    }
    const release = await store.getLatestReleaseForPlatform(parsedPlatform.data);
    if (!release) {
      return reply.code(404).send({ error: 'No release available for platform', code: 'RELEASE_NOT_FOUND' });
    }
    const signedUrl = buildDownloadUrl(release);
    if (!signedUrl) {
      return reply.code(503).send({ error: 'Release object storage is not configured', code: 'STORAGE_UNCONFIGURED' });
    }
    const accept = String(req.headers.accept ?? '');
    if (accept.includes('application/json') && !accept.includes('text/html')) {
      return reply.code(200).send({ ok: true, downloadUrl: signedUrl, release: { version: release.version, filename: release.filename, sha512: release.sha512 } });
    }
    return reply.redirect(signedUrl);
  });

  app.get<{ Params: { platform: string; file: string } }>('/api/v1/updates/:platform/:file', async (req, reply) => {
    const caller = await requireEntitledCaller(req, reply);
    if (!caller) return;
    const parsedPlatform = DesktopReleasePlatformSchema.safeParse(req.params.platform);
    if (!parsedPlatform.success) {
      return reply.code(400).send({ error: 'Unknown platform', code: 'INVALID_PLATFORM' });
    }
    const file = (req.params.file ?? '').trim();
    if (!/^[A-Za-z0-9._-]{3,160}$/.test(file)) {
      return reply.code(400).send({ error: 'Invalid update filename', code: 'INVALID_FILENAME' });
    }

    if (file === 'latest-mac.yml' || file === 'latest.yml') {
      // MacUpdater requires a .zip 'update' asset in latest-mac.yml; Windows uses the 'installer' (.exe) or 'update' asset
      const preferredKind = file === 'latest-mac.yml' ? 'update' : 'installer';
      const release =
        (await store.getLatestReleaseForPlatform(parsedPlatform.data, preferredKind)) ??
        (await store.getLatestReleaseForPlatform(parsedPlatform.data, 'installer'));
      if (!release) {
        return reply.code(404).send({ error: 'No update metadata found', code: 'UPDATE_NOT_FOUND' });
      }
      const yml =
        release.metadataYml ??
        [
          `version: ${release.version}`,
          `files:`,
          `  - url: ${release.filename}`,
          `    sha512: ${release.sha512}`,
          `    size: ${release.sizeBytes}`,
          `path: ${release.filename}`,
          `sha512: ${release.sha512}`,
          `releaseDate: '${release.publishedAtIso}'`,
          '',
        ].join('\n');
      return reply.code(200).type('text/yaml; charset=utf-8').send(yml);
    }

    const release = await store.getReleaseByFilename(parsedPlatform.data, file);
    if (!release) {
      return reply.code(404).send({ error: 'Release asset not found', code: 'ASSET_NOT_FOUND' });
    }
    const signedUrl = buildDownloadUrl(release);
    if (!signedUrl) {
      return reply.code(503).send({ error: 'Release object storage is not configured', code: 'STORAGE_UNCONFIGURED' });
    }
    return reply.redirect(signedUrl);
  });

  app.get('/api/v1/sync/preferences', async (req, reply) => {
    const caller = await requireEntitledCaller(req, reply);
    if (!caller) return;
    const preferences = await store.getUserPreferences(caller.userId);
    return reply.code(200).send({ ok: true, preferences });
  });

  app.put('/api/v1/sync/preferences', async (req, reply) => {
    const caller = await requireEntitledCaller(req, reply, { requireCsrfOnCookie: true });
    if (!caller) return;
    const parsed = SyncPrefsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid preferences object', code: 'VALIDATION_ERROR' });
    }
    if (Buffer.byteLength(JSON.stringify(parsed.data), 'utf8') > MAX_PREFS_BYTES) {
      return reply.code(400).send({ error: 'Preferences exceed 32 KiB limit', code: 'PREFERENCES_TOO_LARGE' });
    }
    const saved = await store.setUserPreferences(caller.userId, parsed.data);
    return reply.code(200).send({ ok: true, preferences: saved });
  });

  // -------------------------------------------------------------------------
  // CI Release Registration Endpoint (Secret Bearer Token)
  // -------------------------------------------------------------------------

  app.post('/api/v1/admin/releases', async (req, reply) => {
    const expectedToken = opts.releasePublishToken?.trim() ?? '';
    if (!expectedToken) {
      return reply.code(503).send({ error: 'Release publishing is disabled', code: 'PUBLISH_DISABLED' });
    }
    const provided = parseBearerToken(req.headers.authorization);
    if (!provided || !safeEqual(provided, expectedToken)) {
      return reply.code(401).send({ error: 'Unauthorized release publish token', code: 'UNAUTHORIZED' });
    }
    const parsed = PublishReleaseSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid release payload', code: 'VALIDATION_ERROR' });
    }
    const rec: StoredReleaseRecord = {
      version: parsed.data.version,
      platform: parsed.data.platform,
      filename: parsed.data.filename,
      assetKind: parsed.data.assetKind,
      objectKey: parsed.data.objectKey,
      sha512: parsed.data.sha512,
      sizeBytes: parsed.data.sizeBytes,
      metadataYml: parsed.data.metadataYml ?? null,
      publishedAtIso: parsed.data.publishedAtIso ?? new Date(clock.now()).toISOString(),
    };
    await store.upsertRelease(rec);
    return reply.code(200).send({ ok: true, release: rec });
  });

  return {
    app,
    store,
    ed25519Key,
    close: async () => {
      if (pruneTimer) {
        clearInterval(pruneTimer);
        pruneTimer = null;
      }
      await app.close();
      await store.close();
    },
  };
}
