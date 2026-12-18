import { createControlPlaneApp } from './app.js';
import { loadOrGenerateEd25519Key, readSecretFileStrict } from './crypto/ed25519Jwt.js';
import { HttpDiscordClient } from './discord/discordClient.js';
import type { R2PresignConfig } from './storage/r2Presign.js';
import {
  InMemoryControlPlaneStore,
  PostgresControlPlaneStore,
  type ControlPlaneStore,
} from './store/controlPlaneStore.js';

export * from './app.js';
export * from './crypto/ed25519Jwt.js';
export * from './discord/discordClient.js';
export * from './storage/r2Presign.js';
export * from './store/controlPlaneStore.js';

function readSecretFromEnvOrFile(envVar: string, fileEnvVar: string): string {
  const filePath = (process.env[fileEnvVar] ?? '').trim();
  if (filePath) {
    return readSecretFileStrict(filePath);
  }
  return (process.env[envVar] ?? '').trim();
}

function parseCsvList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function main(): Promise<void> {
  const host = (process.env['CP_HOST'] ?? '127.0.0.1').trim();
  const port = Number(process.env['CP_PORT'] ?? 13601);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid CP_PORT: ${process.env['CP_PORT']}`);
  }
  const publicOrigin = (process.env['CP_PUBLIC_ORIGIN'] ?? `http://${host}:${port}`).trim();
  const isProd = process.env['NODE_ENV'] === 'production';

  const ed25519Key = loadOrGenerateEd25519Key({
    privateKeyFile: process.env['CP_ED25519_PRIVATE_KEY_FILE'],
    privateKeyPem: process.env['CP_ED25519_PRIVATE_KEY_PEM'],
    kid: process.env['CP_ED25519_KEY_ID'] ?? 'brh-v1',
    allowEphemeral: !isProd,
  });

  const discordClient = new HttpDiscordClient({
    clientId: (process.env['DISCORD_CLIENT_ID'] ?? '').trim(),
    clientSecret: readSecretFromEnvOrFile('DISCORD_CLIENT_SECRET', 'DISCORD_CLIENT_SECRET_FILE'),
    botToken: readSecretFromEnvOrFile('DISCORD_BOT_TOKEN', 'DISCORD_BOT_TOKEN_FILE'),
    guildId: (process.env['DISCORD_GUILD_ID'] ?? '').trim(),
  });

  const pgUrl = readSecretFromEnvOrFile('CP_PG_URL', 'CP_PG_URL_FILE');
  const store: ControlPlaneStore = pgUrl
    ? new PostgresControlPlaneStore(pgUrl)
    : new InMemoryControlPlaneStore();
  if (isProd && !pgUrl) {
    throw new Error('CP_PG_URL is required when NODE_ENV=production');
  }
  await store.init();

  const r2Endpoint = (process.env['R2_ENDPOINT'] ?? '').trim();
  const r2Bucket = (process.env['R2_BUCKET'] ?? '').trim();
  let r2Config: R2PresignConfig | null = null;
  if (r2Endpoint && r2Bucket) {
    r2Config = {
      endpoint: r2Endpoint,
      bucket: r2Bucket,
      region: (process.env['R2_REGION'] ?? 'auto').trim(),
      accessKeyId: readSecretFromEnvOrFile('R2_ACCESS_KEY_ID', 'R2_ACCESS_KEY_ID_FILE'),
      secretAccessKey: readSecretFromEnvOrFile('R2_SECRET_ACCESS_KEY', 'R2_SECRET_ACCESS_KEY_FILE'),
      defaultTtlSeconds: Number(process.env['R2_PRESIGN_TTL_SECONDS'] ?? 60),
    };
  }

  const releasePublishToken =
    readSecretFromEnvOrFile('CP_RELEASE_PUBLISH_TOKEN', 'CP_RELEASE_PUBLISH_TOKEN_FILE') || null;
  const trustProxyRaw = (process.env['CP_TRUST_PROXY'] ?? '').trim();
  const trustProxy = trustProxyRaw ? parseCsvList(trustProxyRaw) : false;

  const ctx = createControlPlaneApp({
    publicOrigin,
    discordClient,
    allowedRoleIds: parseCsvList(process.env['DISCORD_ALLOWED_ROLE_IDS']),
    adminDiscordUserIds: parseCsvList(process.env['DISCORD_ADMIN_USER_IDS']),
    store,
    ed25519Key,
    r2Config,
    publicReleasesUrl:
      (process.env['CP_PUBLIC_RELEASES_URL'] ?? '').trim() ||
      'https://github.com/donoage/better-robinhood/releases/latest',
    releasePublishToken,
    jwtTtlSeconds: Number(process.env['CP_JWT_TTL_SECONDS'] ?? 43200),
    refreshTtlDays: Number(process.env['CP_REFRESH_TTL_DAYS'] ?? 30),
    trustProxy,
  });

  await ctx.app.listen({ host, port });

  const shutdown = async () => {
    try {
      await ctx.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isDirectRun =
  process.env['CP_START_SERVER'] === '1' ||
  (process.argv[1] !== undefined && /[/\\]index\.(ts|js)$/.test(process.argv[1]));

if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`Control plane fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
