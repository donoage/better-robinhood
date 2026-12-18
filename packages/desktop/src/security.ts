import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface GitHubUpdateRepo {
  owner: string;
  repo: string;
}

export interface DesktopBuildConfig {
  entitlementRequired: boolean;
  controlPlaneUrl: string | null;
  entitlementPublicKeyPem: string | null;
  updateFeedUrl: string | null;
  githubUpdateRepo: GitHubUpdateRepo | null;
  logoApiUrl: string | null;
}

const DEFAULT_CONFIG: DesktopBuildConfig = {
  entitlementRequired: false,
  controlPlaneUrl: null,
  entitlementPublicKeyPem: null,
  updateFeedUrl: null,
  githubUpdateRepo: null,
  logoApiUrl: null,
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
      entitlementRequired: raw.entitlementRequired === true,
      controlPlaneUrl: typeof raw.controlPlaneUrl === 'string' && raw.controlPlaneUrl.trim() ? raw.controlPlaneUrl.trim().replace(/\/+$/, '') : null,
      entitlementPublicKeyPem: typeof raw.entitlementPublicKeyPem === 'string' && raw.entitlementPublicKeyPem.trim() ? raw.entitlementPublicKeyPem.trim() : null,
      updateFeedUrl: typeof raw.updateFeedUrl === 'string' && raw.updateFeedUrl.trim() ? raw.updateFeedUrl.trim().replace(/\/+$/, '') : null,
      githubUpdateRepo: parseGitHubRepoSlug(raw.githubUpdateRepo),
      logoApiUrl: typeof raw.logoApiUrl === 'string' && raw.logoApiUrl.trim() ? raw.logoApiUrl.trim().replace(/\/+$/, '') : null,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

const ALWAYS_ALLOWED_EXTERNAL_HOSTS = new Set([
  'robinhood.com',
  'www.robinhood.com',
  'discord.com',
  'www.discord.com',
  'github.com',
]);

/**
 * Strictly validates external browser URLs launched from the Electron shell via shell.openExternal.
 * Allows only HTTPS URLs targeting Robinhood OAuth, Discord OAuth, GitHub, or the configured control plane origin.
 */
export function isAllowedExternalUrl(rawUrl: string, controlPlaneUrl: string | null): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (ALWAYS_ALLOWED_EXTERNAL_HOSTS.has(host)) return true;
    if (controlPlaneUrl) {
      const cp = new URL(controlPlaneUrl);
      if (cp.protocol === 'https:' && parsed.origin === cp.origin) {
        return true;
      }
    }
    return false;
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

export function resolvePlatformUpdateSlug(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): 'mac-arm64' | 'mac-x64' | 'win-x64' | null {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  }
  if (platform === 'win32') {
    return 'win-x64';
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
      typeof parsed.bootstrapUrl === 'string'
    ) {
      return parsed as ReadyIpcMessage;
    }
    return null;
  } catch {
    return null;
  }
}
