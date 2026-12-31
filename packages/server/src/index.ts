import { dirname, join } from 'node:path';
import type { FakeRobinhoodMcpServer } from '@better-robinhood/fake-mcp';
import { createApp, DEFAULT_BFF_HOST, DEFAULT_BFF_PORT } from './api/createApp.js';
import {
  InMemoryTokenStore,
  createDefaultTokenStore,
  deriveSafeStorageSubkey,
  type TokenStore,
} from './auth/tokenStore.js';
import { atomicWriteFile0600, DEFAULT_DATA_DIR } from './storage/atomicFile.js';

export * from './clock.js';
export * from './auth/tokenStore.js';
export * from './auth/oauthManager.js';
export * from './mcp/rateGovernor.js';
export * from './mcp/officialMcpClient.js';
export * from './ledger/sqliteLedger.js';
export * from './storage/pgSettingsStore.js';
export * from './execution/guardrails.js';
export * from './execution/equityGuardrails.js';
export * from './execution/executionEngine.js';
export * from './execution/equityExecutionEngine.js';
export * from './execution/triggerEngine.js';
export * from './api/createApp.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * Reads a single-line JSON bootstrap secret payload from stdin when spawned by Electron,
 * avoiding exposing the OS safeStorage master key in child process environment variables.
 */
async function readDesktopStdinSecrets(): Promise<{ safeStorageMasterKeyB64?: string }> {
  if (process.env.RH_SAFE_STORAGE_MASTER_KEY_STDIN !== '1') {
    return {};
  }
  return new Promise((resolveSecrets) => {
    let settled = false;
    let buf = '';
    const finish = (val: { safeStorageMasterKeyB64?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onEnd);
      process.stdin.pause();
      resolveSecrets(val);
    };
    const timer = setTimeout(() => finish({}), 2_000);
    timer.unref();
    const parseBuf = () => {
      const line = buf.split(/\r?\n/, 1)[0]?.trim() ?? '';
      if (!line) return finish({});
      try {
        const parsed = JSON.parse(line) as { safeStorageMasterKeyB64?: unknown };
        if (typeof parsed.safeStorageMasterKeyB64 === 'string' && parsed.safeStorageMasterKeyB64.length > 0) {
          return finish({ safeStorageMasterKeyB64: parsed.safeStorageMasterKeyB64 });
        }
      } catch {
        // ignore malformed stdin payload
      }
      return finish({});
    };
    const onData = (chunk: Buffer | string) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (buf.includes('\n') || buf.length > 4096) {
        parseBuf();
      }
    };
    const onEnd = () => parseBuf();
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onEnd);
    process.stdin.resume();
  });
}

const PLACEHOLDER_ACCESS_TOKEN = 'CHANGE_ME_TO_A_32_CHAR_RANDOM_SECRET';

function resolvePlatformPublicUrl(): string {
  const explicit = (process.env.RH_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  const renderUrl = (process.env.RENDER_EXTERNAL_URL ?? '').trim().replace(/\/+$/, '');
  if (renderUrl) return renderUrl;
  const railwayDomain = (process.env.RAILWAY_PUBLIC_DOMAIN ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (railwayDomain) return `https://${railwayDomain}`;
  const flyApp = (process.env.FLY_APP_NAME ?? '').trim();
  if (flyApp) return `https://${flyApp}.fly.dev`;
  const doAppUrl = (process.env.APP_URL ?? '').trim().replace(/\/+$/, '');
  if (doAppUrl) return doAppUrl;
  return '';
}

async function main(): Promise<void> {
  const host = (process.env.RH_HOST ?? DEFAULT_BFF_HOST).trim();
  const isLoopbackBind = LOOPBACK_HOSTS.has(host.toLowerCase());
  const rawAccessToken = (process.env.RH_ACCESS_TOKEN ?? '').trim();
  if (rawAccessToken && (rawAccessToken.length < 16 || rawAccessToken === PLACEHOLDER_ACCESS_TOKEN)) {
    throw new Error(
      'Invalid RH_ACCESS_TOKEN: must be a strong random secret at least 16 characters long (not the template placeholder).',
    );
  }
  const allowNonLoopback =
    process.env.RH_ALLOW_NON_LOOPBACK_DEV === '1' || rawAccessToken.length >= 16;
  if (!allowNonLoopback && !isLoopbackBind) {
    throw new Error(
      `Refusing to bind non-loopback RH_HOST="${host}". Use 127.0.0.1, ::1, or localhost — or set RH_ACCESS_TOKEN (16+ chars) for self-hosted remote mode (or RH_ALLOW_NON_LOOPBACK_DEV=1 for explicit dev override).`,
    );
  }
  const rawPort = process.env.RH_PORT ?? process.env.PORT;
  const requestedPort = rawPort !== undefined && rawPort.trim() !== '' ? Number(rawPort) : DEFAULT_BFF_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`Invalid RH_PORT/PORT="${rawPort}": must be an integer between 0 and 65535.`);
  }
  const desktopIpc = process.env.RH_DESKTOP_IPC === '1';
  const expectedSafeStorageStdin = desktopIpc && process.env.RH_SAFE_STORAGE_MASTER_KEY_STDIN === '1';
  const stdinSecrets = desktopIpc ? await readDesktopStdinSecrets() : {};
  const failedSafeStorageStdin =
    expectedSafeStorageStdin &&
    !deriveSafeStorageSubkey(stdinSecrets.safeStorageMasterKeyB64, 'probe');
  const simMode = process.env.RH_SIM_MODE === '1' || process.env.RH_SIM_MODE === 'true';
  const dataDir = (process.env.RH_DATA_DIR ?? '').trim() || DEFAULT_DATA_DIR;

  let simServer: FakeRobinhoodMcpServer | null = null;
  let simTickInterval: ReturnType<typeof setInterval> | null = null;
  let mcpUrl = process.env.RH_MCP_URL ?? 'https://agent.robinhood.com/mcp/trading';
  let tokenStore: TokenStore = createDefaultTokenStore({
    dataDir,
    masterKeyB64: stdinSecrets.safeStorageMasterKeyB64,
    sealedKeyLocked: failedSafeStorageStdin || undefined,
  });
  let dbPath = process.env.RH_DB_PATH ?? join(dataDir, 'cockpit.sqlite');

  if (simMode) {
    // Dynamic import so packaged production desktop apps do not need fake-robinhood-mcp staged
    const { FakeRobinhoodMcpServer: SimMcpServer } = await import('@better-robinhood/fake-mcp');
    const devBypassToken = 'rh-dev-sim-bypass-token';
    simServer = new SimMcpServer({
      host: '127.0.0.1',
      port: Number(process.env.RH_SIM_MCP_PORT ?? 0),
      devBypassToken,
    });
    const addr = await simServer.start();
    mcpUrl = addr.mcpUrl;
    dbPath = process.env.RH_DB_PATH ?? join(dataDir, 'cockpit-sim.sqlite');

    tokenStore = new InMemoryTokenStore({
      accessToken: devBypassToken,
      refreshToken: null,
      expiresAtMs: Date.now() + 24 * 60 * 60_000,
      clientId: 'sim-cockpit-client',
      redirectUri: `http://${host}:${requestedPort}/oauth/callback`,
      issuer: addr.baseUrl,
      scope: 'trading',
      tokenType: 'Bearer',
    });

    // Periodic subtle simulated market ticks so the cockpit breathes live
    simTickInterval = setInterval(() => {
      simServer?.tickMarket(Date.now());
    }, 2_500);
  }

  const allowedHosts = (process.env.RH_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  const publicUrl = resolvePlatformPublicUrl();
  if (publicUrl) {
    try {
      const parsedPublic = new URL(publicUrl);
      if (parsedPublic.host && !allowedHosts.includes(parsedPublic.host)) {
        allowedHosts.push(parsedPublic.host);
      }
    } catch {
      // ignore malformed public URL
    }
  }

  const allowLoopbackAutoSession =
    isLoopbackBind &&
    !rawAccessToken &&
    (simMode || process.env.RH_ALLOW_LOOPBACK_SESSION === '1');

  const explicitOAuthRedirect = (process.env.RH_OAUTH_REDIRECT_URI ?? '').trim();
  const oauthRedirectUri =
    explicitOAuthRedirect ||
    (isLoopbackBind
      ? `http://${host}:${requestedPort}/oauth/callback`
      : `http://127.0.0.1:${DEFAULT_BFF_PORT}/oauth/callback`);

  const ctx = createApp({
    host,
    port: requestedPort,
    mcpUrl,
    redirectUri: oauthRedirectUri,
    isSimServer: simMode,
    dbPath,
    dataDir,
    tokenStore,
    allowedDevPorts: simMode ? [41974] : [],
    allowedHosts,
    publicUrl: publicUrl || undefined,
    accessToken: rawAccessToken || undefined,
    allowLoopbackAutoSession,
    ignoreMarketClosed: simMode,
    isDesktopApp: desktopIpc,
  });

  await ctx.initPersistence();
  // Bind preferred port directly (eliminating probe-then-bind TOCTOU); fall back to ephemeral port 0 in desktop mode on EADDRINUSE
  let bound: { host: string; port: number; url: string; bootstrapUrl: string };
  try {
    bound = await ctx.listen(requestedPort);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (desktopIpc && requestedPort > 0 && code === 'EADDRINUSE') {
      bound = await ctx.listen(0);
    } else {
      throw err;
    }
  }

  let shuttingDown = false;
  const SHUTDOWN_TIMEOUT_MS = 10_000;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`\nShutting down Better Robinhood (${signal})...\n`);
    if (simTickInterval) clearInterval(simTickInterval);

    const forceTimer = setTimeout(() => {
      process.stderr.write(`Shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms; forcing exit.\n`);
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    let exitCode = 0;
    try {
      await Promise.race([
        (async () => {
          try {
            await ctx.close();
          } finally {
            if (simServer) {
              await simServer.stop();
            }
          }
        })(),
        new Promise<never>((_, reject) => {
          const t = setTimeout(() => reject(new Error('Graceful drain timed out')), SHUTDOWN_TIMEOUT_MS - 500);
          t.unref();
        }),
      ]);
    } catch (err) {
      exitCode = 1;
      process.stderr.write(
        `Error during shutdown: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      try {
        ctx.ledger.close();
      } catch {
        // ignore double-close
      }
    } finally {
      clearTimeout(forceTimer);
      process.exit(exitCode);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  if (desktopIpc && typeof process.send === 'function') {
    if (process.connected === false) {
      void shutdown('PARENT_DISCONNECT');
    } else {
      process.once('disconnect', () => {
        void shutdown('PARENT_DISCONNECT');
      });
    }
  }

  const displayBaseUrl = publicUrl || bound.url;
  const effectiveBootstrapUrl = publicUrl
    ? `${publicUrl}/#code=${ctx.getInitialBootCode()}`
    : bound.bootstrapUrl;
  let launchInfoLine = `  Bootstrap URL:  ${effectiveBootstrapUrl}`;
  if (!simMode) {
    try {
      const launchPath = join(dirname(dbPath), 'launch-url.txt');
      atomicWriteFile0600(launchPath, `${effectiveBootstrapUrl}\n`);
      launchInfoLine = `  Launch URL:     saved to ${launchPath} (chmod 600)`;
    } catch {
      launchInfoLine = '  Bootstrap URL:  [redacted from log — issue fresh boot code locally]';
    }
  }

  // Emit BETTER_ROBINHOOD_READY as soon as persistence is initialized and the HTTP server is listening,
  // then run MCP connection + startup reconciliation + initial refresh in the background so slow/offline
  // Robinhood endpoints never trip Electron's 20s cold-start timeout or freeze the splash window.
  // Order submissions remain safely gated by STARTUP_RECONCILING (503) and BootSplash tracks transportState.
  if (desktopIpc) {
    process.stdout.write(
      `${JSON.stringify({
        type: 'BETTER_ROBINHOOD_READY',
        url: bound.url,
        port: bound.port,
        bootstrapUrl: bound.bootstrapUrl,
      })}\n`,
    );
  }

  void ctx.initializeConnection().catch((err) => {
    if (!shuttingDown) {
      process.stderr.write(
        `Background MCP initialization error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  });

  const banner = [
    '',
    '====================================================================',
    `  Better Robinhood Local BFF (${simMode ? 'SIMULATION MODE' : 'LIVE ROBINHOOD MCP'})`,
    `  BFF URL:        ${displayBaseUrl} (${bound.url})`,
    launchInfoLine,
    `  MCP Endpoint:   ${mcpUrl}`,
    `  Transport:      ${ctx.mcpClient.getTransportState()}`,
    `  Settings Store: ${ctx.pgStore.isReady() ? 'PostgreSQL + SQLite' : 'SQLite'}`,
    '====================================================================',
    '',
  ].join('\n');
  process.stdout.write(banner);
}

// Only execute CLI server entrypoint when run directly (or explicitly via RH_START_SERVER=1)
const isDirectRun =
  process.env.RH_START_SERVER === '1' ||
  (process.argv[1] !== undefined && /[/\\]index\.(ts|js)$/.test(process.argv[1]));

if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`Fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
