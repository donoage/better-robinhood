import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { EntitlementManager } from '../../auth/entitlementManager.js';

export interface RegisterEntitlementRoutesDeps {
  entitlementManager: EntitlementManager;
  getBoundPort: () => number;
  desktopIpcSecret?: string;
  sendDomainError: (reply: FastifyReply, err: unknown) => FastifyReply;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function registerEntitlementRoutes(
  app: FastifyInstance,
  deps: RegisterEntitlementRoutesDeps,
): void {
  const { entitlementManager, getBoundPort, desktopIpcSecret, sendDomainError } = deps;

  if (desktopIpcSecret && desktopIpcSecret.length >= 16) {
    app.get('/internal/entitlement-token', async (req, reply) => {
      const provided = req.headers['x-desktop-ipc-secret'];
      if (typeof provided !== 'string' || !safeEqual(provided, desktopIpcSecret)) {
        return reply.code(401).send({ error: 'Unauthorized IPC request', code: 'UNAUTHORIZED' });
      }
      await entitlementManager.ensureFreshStatus();
      const token = entitlementManager.getAccessJwt();
      if (!token) {
        return reply.code(401).send({ error: 'No active entitlement token', code: 'ENTITLEMENT_REQUIRED' });
      }
      return reply.code(200).send({ ok: true, accessJwt: token });
    });
  }

  app.get('/api/v1/entitlement', async (_req, reply) => {
    const entitlement = await entitlementManager.ensureFreshStatus();
    return reply.code(200).send({
      ok: true,
      entitlement,
    });
  });

  app.post('/api/v1/entitlement/start', async (_req, reply) => {
    try {
      const result = entitlementManager.startLogin(getBoundPort());
      return reply.code(200).send({
        ok: true,
        authorizeUrl: result.authorizeUrl,
        state: result.state,
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.post('/api/v1/entitlement/refresh', async (_req, reply) => {
    try {
      const status = await entitlementManager.refresh({ force: true });
      return reply.code(200).send({ ok: true, entitlement: status });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.post('/api/v1/entitlement/logout', async (_req, reply) => {
    try {
      await entitlementManager.logout();
      return reply.code(200).send({ ok: true, entitlement: entitlementManager.getStatus() });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.get('/auth/control-plane/callback', async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const code = typeof query['code'] === 'string' ? query['code'].trim() : '';
    const state = typeof query['state'] === 'string' ? query['state'].trim() : '';
    if (!code || !state) {
      return reply
        .code(400)
        .type('text/html; charset=utf-8')
        .send('<!doctype html><html><body><h2>Sign-in Failed</h2><p>Missing code or state.</p></body></html>');
    }
    try {
      const status = await entitlementManager.handleCallback(code, state);
      const closeScript = `try{window.close();}catch(_e){}`;
      const scriptHash = createHash('sha256').update(closeScript, 'utf8').digest('base64');
      reply.header(
        'Content-Security-Policy',
        `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${scriptHash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      );
      return reply
        .code(200)
        .type('text/html; charset=utf-8')
        .send(
          `<!doctype html><html><body style="font-family:system-ui,-apple-system,sans-serif;background:#111214;color:#e8eaee;padding:32px;max-width:520px;margin:48px auto;line-height:1.5">` +
            `<h2 style="margin:0 0 12px;color:#34d399">Discord Membership Verified</h2>` +
            `<p style="margin:0 0 20px;color:#cbd5e1">Signed in as <strong>${escapeHtml(status.discordUsername ?? 'Member')}</strong>. You can close this browser tab and return to Better Robinhood.</p>` +
            `<script>${closeScript}</script>` +
            `</body></html>`,
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sign-in verification failed';
      return reply
        .code(400)
        .type('text/html; charset=utf-8')
        .send(`<!doctype html><html><body><h2>Sign-in Failed</h2><p>${escapeHtml(msg)}</p></body></html>`);
    }
  });
}
