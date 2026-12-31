import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CockpitSnapshot } from '@better-robinhood/shared';
import type { OAuthManager } from '../../auth/oauthManager.js';
import type { EquityExecutionEngine } from '../../execution/equityExecutionEngine.js';
import type { ExecutionEngine, ToastPayload } from '../../execution/executionEngine.js';
import type { TriggerEngine } from '../../execution/triggerEngine.js';
import type { OfficialRobinhoodMcpClient } from '../../mcp/officialMcpClient.js';
import { RequestLane } from '../../mcp/rateGovernor.js';

export interface AuthSessionRecord {
  id: string;
  csrfToken: string;
  createdAtMs: number;
}

export interface RegisterAuthRoutesDeps {
  oauthManager: OAuthManager;
  mcpClient: OfficialRobinhoodMcpClient;
  executionEngine: ExecutionEngine;
  equityExecutionEngine?: EquityExecutionEngine;
  triggerEngine: TriggerEngine;
  clock: { now(): number };
  isSimServer: boolean;
  keepLocalSessionOnBrokerLogout?: boolean;
  allowLoopbackAutoSession: boolean;
  configuredPublicUrl: string;
  sessionCookieName: string;
  initPersistence: () => Promise<unknown>;
  consumeBootCode: (code: string) => boolean;
  createSessionAndSetCookie: (req: FastifyRequest, reply: FastifyReply) => AuthSessionRecord;
  computeCookieSecure?: (req: FastifyRequest) => boolean;
  hasRemoteAccessToken?: boolean;
  getRequestSession: (req: FastifyRequest) => AuthSessionRecord | null;
  normalizeHttpHost: (hostHeader: string) => string;
  buildSnapshot: () => CockpitSnapshot;
  refreshAll: (lane?: RequestLane) => Promise<CockpitSnapshot>;
  broadcastToast: (toast: ToastPayload) => void;
  invalidateInFlightForLogout: () => void;
  clearSessionsOnLogout: () => void;
  closeWsClientsAndClearCachesOnLogout: () => void;
  sendDomainError: (reply: FastifyReply, err: unknown) => FastifyReply;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: RegisterAuthRoutesDeps,
): void {
  const {
    oauthManager,
    mcpClient,
    executionEngine,
    equityExecutionEngine,
    triggerEngine,
    clock,
    isSimServer,
    keepLocalSessionOnBrokerLogout,
    allowLoopbackAutoSession,
    configuredPublicUrl,
    sessionCookieName,
    initPersistence,
    consumeBootCode,
    createSessionAndSetCookie,
    computeCookieSecure = () => false,
    hasRemoteAccessToken = false,
    getRequestSession,
    normalizeHttpHost,
    buildSnapshot,
    refreshAll,
    broadcastToast,
    invalidateInFlightForLogout,
    clearSessionsOnLogout,
    closeWsClientsAndClearCachesOnLogout,
    sendDomainError,
  } = deps;

  // -------------------------------------------------------------------------
  // Bootstrap & Reload-Safe Session Routes
  // -------------------------------------------------------------------------

  app.get('/bootstrap', async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const code = typeof query.code === 'string' ? query.code.trim() : '';
    if (!consumeBootCode(code)) {
      return reply.code(401).send({ error: 'Invalid or expired bootstrap code', code: 'INVALID_BOOT_CODE' });
    }
    createSessionAndSetCookie(req, reply);
    return reply.redirect('/');
  });

  app.post('/api/v1/bootstrap', async (req, reply) => {
    await initPersistence();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!consumeBootCode(code)) {
      return reply.code(401).send({ error: 'Invalid or expired bootstrap code', code: 'INVALID_BOOT_CODE' });
    }
    const session = createSessionAndSetCookie(req, reply);
    return reply.code(200).send({
      ok: true,
      authenticated: true,
      csrfToken: session.csrfToken,
      accessTokenEnabled: Boolean(hasRemoteAccessToken),
      snapshot: buildSnapshot(),
    });
  });

  app.get('/api/v1/session', async (req, reply) => {
    await initPersistence();
    let session = getRequestSession(req);
    const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
    const canAutoMint =
      allowLoopbackAutoSession && (isSimServer || secFetchSite === 'same-origin');
    if (!session && canAutoMint) {
      session = createSessionAndSetCookie(req, reply);
    }
    if (!session) {
      return reply.code(200).send({
        ok: false,
        authenticated: false,
        csrfToken: null,
        accessTokenEnabled: Boolean(hasRemoteAccessToken),
      });
    }
    // Reload-safe: re-issues current session's csrfToken on Cmd+R!
    return reply.code(200).send({
      ok: true,
      authenticated: true,
      csrfToken: session.csrfToken,
      accessTokenEnabled: Boolean(hasRemoteAccessToken),
      snapshot: buildSnapshot(),
    });
  });

  // -------------------------------------------------------------------------
  // OAuth 2.1 Routes
  // -------------------------------------------------------------------------

  const handleAuthStart = async (_req: FastifyRequest, reply: FastifyReply) => {
    try {
      const result = await oauthManager.startAuth();
      return reply.code(200).send({
        ok: true,
        authorizeUrl: result.authorizeUrl,
        authUrl: result.authorizeUrl,
        state: result.state,
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  };

  app.post('/api/v1/auth/start', handleAuthStart);
  app.post('/api/v1/oauth/start', handleAuthStart);

  const completeOAuthExchange = async (code: string, state: string) => {
    await oauthManager.handleCallback(code, state);
    const schemaRes = await mcpClient.connect();
    if (schemaRes.valid) {
      await executionEngine.reconcileOnStartup();
      await equityExecutionEngine?.reconcileOnStartup();
      triggerEngine.reconcileOnStartup();
      await refreshAll(RequestLane.INTERACTIVE);
    }
    broadcastToast({
      id: randomUUID(),
      level: 'success',
      title: 'Robinhood Connected',
      detail: schemaRes.valid
        ? 'OAuth 2.1 authenticated and MCP schema verified.'
        : `Connected with schema warning: ${schemaRes.reason ?? 'unknown'}`,
      tsMs: clock.now(),
    });
    return schemaRes;
  };

  app.post('/api/v1/oauth/complete', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let code = typeof body.code === 'string' ? body.code.trim() : '';
    let state = typeof body.state === 'string' ? body.state.trim() : '';
    const callbackUrl = typeof body.callbackUrl === 'string' ? body.callbackUrl.trim() : '';

    if (callbackUrl) {
      try {
        const parsed = new URL(callbackUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return reply.code(400).send({ error: 'Invalid callback URL protocol', code: 'INVALID_CALLBACK_URL' });
        }
        const urlErr = parsed.searchParams.get('error');
        if (urlErr) {
          const desc = parsed.searchParams.get('error_description') ?? urlErr;
          return reply.code(400).send({ error: `Robinhood OAuth Denied: ${desc}`, code: 'OAUTH_DENIED' });
        }
        code = parsed.searchParams.get('code')?.trim() ?? code;
        state = parsed.searchParams.get('state')?.trim() ?? state;
      } catch {
        return reply.code(400).send({ error: 'Malformed OAuth callback URL', code: 'INVALID_CALLBACK_URL' });
      }
    }

    if (!code || !state) {
      return reply.code(400).send({
        error: 'Both code and state are required (paste the full OAuth redirect URL).',
        code: 'MISSING_OAUTH_PARAMS',
      });
    }

    try {
      await completeOAuthExchange(code, state);
      return reply.code(200).send({
        ok: true,
        transportState: mcpClient.getTransportState(),
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.get('/oauth/callback', async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const error = typeof query.error === 'string' ? query.error : null;
    const code = typeof query.code === 'string' ? query.code : '';
    const state = typeof query.state === 'string' ? query.state : '';

    if (error) {
      const desc = typeof query.error_description === 'string' ? query.error_description : error;
      return reply
        .code(400)
        .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
        .type('text/html; charset=utf-8')
        .send(`<!doctype html><html><body><h2>Robinhood OAuth Denied</h2><p>${escapeHtml(desc)}</p></body></html>`);
    }

    try {
      await completeOAuthExchange(code, state);

      const accept = String(req.headers.accept ?? '');
      if (accept.includes('application/json') && !accept.includes('text/html')) {
        return reply.code(200).send({ ok: true, transportState: mcpClient.getTransportState() });
      }
      const reqHostNorm = normalizeHttpHost(String(req.headers.host ?? ''));
      let safeReturnUrl = '/';
      let shouldAutoRedirect = true;
      if (configuredPublicUrl) {
        try {
          const parsedPublic = new URL(configuredPublicUrl);
          if (parsedPublic.protocol === 'http:' || parsedPublic.protocol === 'https:') {
            safeReturnUrl = parsedPublic.toString();
            shouldAutoRedirect = normalizeHttpHost(parsedPublic.host) === reqHostNorm;
          }
        } catch {
          // ignore malformed RH_PUBLIC_URL
        }
      }
      const closeScript = shouldAutoRedirect
        ? `try{window.close();}catch(_e){}window.location.href='/';`
        : `try{window.close();}catch(_e){}`;
      const scriptHash = createHash('sha256').update(closeScript, 'utf8').digest('base64');
      reply.header(
        'Content-Security-Policy',
        `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${scriptHash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      );
      const displayTarget = safeReturnUrl === '/' ? 'your Better Robinhood tab' : escapeHtml(safeReturnUrl);
      return reply
        .code(200)
        .type('text/html; charset=utf-8')
        .send(
          `<!doctype html><html><body style="font-family:system-ui,-apple-system,sans-serif;background:#0b0f17;color:#e2e8f0;padding:32px;max-width:520px;margin:48px auto;line-height:1.5">` +
            `<h2 style="margin:0 0 12px;color:#34d399">Robinhood Connected</h2>` +
            `<p style="margin:0 0 20px;color:#cbd5e1">Authentication succeeded. You can close this window and return to Better Robinhood${safeReturnUrl !== '/' ? ` (<code>${displayTarget}</code>)` : ''}.</p>` +
            `<a href="${escapeHtml(safeReturnUrl)}" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#10b981;color:#052e16;font-weight:600;text-decoration:none">Return to Better Robinhood</a>` +
            `<script>${closeScript}</script>` +
            `</body></html>`,
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OAuth callback failed';
      return reply
        .code(400)
        .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
        .type('text/html; charset=utf-8')
        .send(`<!doctype html><html><body><h2>OAuth Failed</h2><p>${escapeHtml(msg)}</p></body></html>`);
    }
  });

  const handleAuthLogout = async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      // Immediately invalidate all in-flight polls, account switches, and active chases before awaiting network I/O
      invalidateInFlightForLogout();

      // Tear down local session, WebSockets, caches, and MCP transport BEFORE awaiting remote revocation so
      // slow/offline revocation never leaks stale account state or clobbers a concurrent re-login.
      if (!keepLocalSessionOnBrokerLogout) {
        clearSessionsOnLogout();
        reply.clearCookie(sessionCookieName, {
          path: '/',
          httpOnly: true,
          sameSite: 'strict',
          secure: computeCookieSecure(req),
        });
      }
      closeWsClientsAndClearCachesOnLogout();
      await mcpClient.disconnect();

      // oauthManager.logout() clears local tokens atomically before remote revocation and guards
      // post-revocation cleanup with authGeneration so a newer login is never clobbered.
      const logoutResult = await oauthManager.logout();
      if (logoutResult.warning) {
        app.log.warn({ warning: logoutResult.warning }, 'Logout completed with Keychain warning');
      }

      return reply.code(200).send(
        logoutResult.warning ? { ok: true, warning: logoutResult.warning } : { ok: true },
      );
    } catch (err) {
      return sendDomainError(reply, err);
    }
  };

  app.post('/api/v1/auth/logout', handleAuthLogout);
  app.post('/api/v1/oauth/logout', handleAuthLogout);
}
