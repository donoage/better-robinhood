import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface GitHubUpdateRepo {
  owner: string;
  repo: string;
}

export interface DesktopBuildConfig {
  githubUpdateRepo: GitHubUpdateRepo | null;
}

const DEFAULT_CONFIG: DesktopBuildConfig = {
  githubUpdateRepo: null,
};

const GITHUB_IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function parseGitHubRepoSlug(raw: unknown): GitHubUpdateRepo | null {
  let owner = '';
  let repo = '';
  if (typeof raw === 'string') {
    const parts = raw.trim().split('/');
    if (parts.length !== 2) return null;
    [owner, repo] = parts as [string, string];
  } else if (raw && typeof raw === 'object') {
    const obj = raw as { owner?: unknown; repo?: unknown };
    if (typeof obj.owner !== 'string' || typeof obj.repo !== 'string') return null;
    owner = obj.owner.trim();
    repo = obj.repo.trim();
  } else {
    return null;
  }
  if (!GITHUB_IDENT_RE.test(owner) || !GITHUB_IDENT_RE.test(repo)) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { owner, repo };
}

export function loadDesktopBuildConfig(configPathOverride?: string): DesktopBuildConfig {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidatePath = configPathOverride ?? join(currentDir, '..', 'build-config.json');
  if (!existsSync(candidatePath)) {
    return { ...DEFAULT_CONFIG };
  }
  try {
    const raw = JSON.parse(readFileSync(candidatePath, 'utf8')) as Partial<DesktopBuildConfig> & {
      githubUpdateRepo?: unknown;
    };
    return {
      githubUpdateRepo: parseGitHubRepoSlug(raw.githubUpdateRepo),
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

const ALWAYS_ALLOWED_EXTERNAL_HOSTS = new Set([
  'robinhood.com',
  'www.robinhood.com',
  'github.com',
  'bigearnings.ai',
  'bigtape.app',
]);

const STRIPPED_RUNTIME_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_ENV_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'OPENSSL_CONF',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_PATH',
  'NODE_REPL_EXTERNAL_MODULE',
  'ELECTRON_NO_ASAR',
  'ELECTRON_ENABLE_STACK_DUMPING',
  'ELECTRON_ENABLE_LOGGING',
  'ELECTRON_RUN_AS_NODE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
]);

/**
 * Sanitizes inherited environment variables before spawning the local BFF child.
 * Always strips Node/TLS/Electron injection variables (case-insensitively for Windows),
 * and strips all `RH_*` overrides case-insensitively in packaged builds.
 */
export function sanitizeChildEnv(
  rawEnv: NodeJS.ProcessEnv,
  isPackaged: boolean,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    const upper = key.toUpperCase();
    if (STRIPPED_RUNTIME_ENV_KEYS.has(upper)) {
      continue;
    }
    if (isPackaged && upper.startsWith('RH_')) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

/**
 * Strictly validates external browser URLs launched from the Electron shell via shell.openExternal.
 * Allows only HTTPS URLs targeting Robinhood OAuth, GitHub, or official companion tools.
 */
export function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALWAYS_ALLOWED_EXTERNAL_HOSTS.has(host);
  } catch {
    return false;
  }
}

export function isLocalAppUrl(rawUrl: string, boundPort: number): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'http:' &&
      parsed.hostname === '127.0.0.1' &&
      Number(parsed.port || '80') === boundPort
    );
  } catch {
    return false;
  }
}

export interface IpcSenderCheckInput {
  isMainWindowSender: boolean;
  isMainFrame: boolean;
  senderFrameUrl: string | null | undefined;
  boundPort: number | null;
}

/**
 * Validates that an Electron IPC request originates strictly from the primary
 * BrowserWindow's top-level frame served from our bound loopback BFF origin.
 */
export function isAuthorizedDesktopIpcSender(input: IpcSenderCheckInput): boolean {
  if (!input.isMainWindowSender || !input.isMainFrame) return false;
  if (input.boundPort === null || !input.senderFrameUrl) return false;
  return isLocalAppUrl(input.senderFrameUrl, input.boundPort);
}

export function resolvePlatformUpdateSlug(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): 'mac-arm64' | 'mac-x64' | 'win-x64' | 'linux-x64' | 'linux-arm64' | null {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  }
  if (platform === 'win32') {
    return 'win-x64';
  }
  if (platform === 'linux') {
    if (arch === 'x64') return 'linux-x64';
    if (arch === 'arm64') return 'linux-arm64';
    return null;
  }
  return null;
}

export interface ReadyIpcMessage {
  type: 'BETTER_ROBINHOOD_READY';
  url: string;
  port: number;
  bootstrapUrl: string;
}

export function parseReadyIpcLine(line: string): ReadyIpcMessage | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<ReadyIpcMessage>;
    if (
      parsed.type === 'BETTER_ROBINHOOD_READY' &&
      typeof parsed.url === 'string' &&
      typeof parsed.port === 'number' &&
      Number.isInteger(parsed.port) &&
      parsed.port > 0 &&
      parsed.port <= 65535 &&
      typeof parsed.bootstrapUrl === 'string' &&
      isLocalAppUrl(parsed.url, parsed.port) &&
      isLocalAppUrl(parsed.bootstrapUrl, parsed.port)
    ) {
      return parsed as ReadyIpcMessage;
    }
    return null;
  } catch {
    return null;
  }
}
