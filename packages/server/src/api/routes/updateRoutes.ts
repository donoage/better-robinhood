import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import {
  SystemUpdateStatusSchema,
  type SystemUpdateStatus,
} from '@better-robinhood/shared';

export const UPDATE_CACHE_TTL_MS = 30 * 60_000;
export const UPDATE_FORCE_RATE_LIMIT_MS = 30_000;
export const UPDATE_FETCH_TIMEOUT_MS = 5_000;

export const DEFAULT_GITHUB_UPDATE_REPO = {
  owner: 'donoage',
  repo: 'better-robinhood',
} as const;

export interface UpdateRouteDeps {
  currentVersion?: string;
  githubRepo?: { owner: string; repo: string } | null;
  isSimServer?: boolean;
  fetchImpl?: typeof fetch;
  clock?: { now(): number };
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE =
  /^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC_IDENT_RE = /^\d+$/;

function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4]
    ? match[4].split('.').filter((part) => part.length > 0)
    : [];
  return { major, minor, patch, prerelease };
}

/**
 * Pure SemVer 2.0.0 comparator.
 * Returns -1 if a < b, 0 if a === b, 1 if a > b.
 * Handles leading `v`/`V`, build metadata (`+...`), and pre-release tags safely.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const idA = aPre[i]!;
    const idB = bPre[i]!;
    if (idA === idB) continue;
    const numA = NUMERIC_IDENT_RE.test(idA);
    const numB = NUMERIC_IDENT_RE.test(idB);
    if (numA && numB) {
      const nA = Number(idA);
      const nB = Number(idB);
      if (nA !== nB) return nA < nB ? -1 : 1;
      continue;
    }
    if (numA && !numB) return -1;
    if (!numA && numB) return 1;
    return idA < idB ? -1 : 1;
  }

  if (aPre.length !== bPre.length) {
    return aPre.length < bPre.length ? -1 : 1;
  }
  return 0;
}

function normalizeVersionTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^[vV]/, '');
  if (!trimmed || trimmed.length > 64) return null;
  return trimmed;
}

function sanitizeOptionalString(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

function sanitizeGitHubUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname.toLowerCase() !== 'github.com') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function summarizeReleaseNotes(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^[-*]\s+/, '').trim())
    .filter((line) => line.length > 0 && !line.startsWith('<!--'));
  if (lines.length === 0) return null;
  const joined = lines.join(' · ').replace(/\s+/g, ' ').trim();
  if (!joined) return null;
  return joined.length > 240 ? `${joined.slice(0, 237)}…` : joined;
}

function resolveDefaultCurrentVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const rootPkgPath = resolve(here, '..', '..', '..', '..', '..', 'package.json');
    const parsed = JSON.parse(readFileSync(rootPkgPath, 'utf8')) as { version?: unknown };
    const normalized = normalizeVersionTag(parsed.version);
    if (normalized) return normalized;
  } catch {
    // Fallback below when packaged or running in isolated test roots
  }
  return '0.0.0';
}

export function registerUpdateRoutes(
  app: FastifyInstance,
  deps: UpdateRouteDeps = {},
): void {
  const currentVersion =
    normalizeVersionTag(deps.currentVersion) ?? resolveDefaultCurrentVersion();
  const githubRepo =
    deps.githubRepo === undefined ? DEFAULT_GITHUB_UPDATE_REPO : deps.githubRepo;
  const isSimServer = deps.isSimServer === true;
  const clock = deps.clock ?? { now: () => Date.now() };
  const hasInjectedFetch = typeof deps.fetchImpl === 'function';
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;

  let cachedStatus: SystemUpdateStatus | null = null;
  let lastForceCheckMs: number | null = null;
  let inFlightCheck: Promise<SystemUpdateStatus> | null = null;

  const buildStatus = (fields: Omit<SystemUpdateStatus, 'ok' | 'currentVersion'>): SystemUpdateStatus =>
    SystemUpdateStatusSchema.parse({
      ok: true,
      currentVersion,
      ...fields,
    });

  const fetchLatestRelease = async (): Promise<SystemUpdateStatus> => {
    const checkedAtMs = clock.now();
    if (!githubRepo || (isSimServer && !hasInjectedFetch)) {
      return buildStatus({
        latestVersion: isSimServer && !hasInjectedFetch ? currentVersion : null,
        updateAvailable: false,
        releaseName: null,
        releaseUrl: null,
        releaseDate: null,
        releaseNotesSummary: null,
        checkedAtMs,
        checkFailed: false,
      });
    }

    const endpoint = `https://api.github.com/repos/${encodeURIComponent(githubRepo.owner)}/${encodeURIComponent(githubRepo.repo)}/releases/latest`;
    try {
      const response = await fetchFn(endpoint, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'better-robinhood',
        },
        signal: AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS),
      });

      if (!response.ok) {
        return buildStatus({
          latestVersion: null,
          updateAvailable: false,
          releaseName: null,
          releaseUrl: null,
          releaseDate: null,
          releaseNotesSummary: null,
          checkedAtMs: clock.now(),
          checkFailed: true,
        });
      }

      const body = (await response.json()) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') {
        return buildStatus({
          latestVersion: null,
          updateAvailable: false,
          releaseName: null,
          releaseUrl: null,
          releaseDate: null,
          releaseNotesSummary: null,
          checkedAtMs: clock.now(),
          checkFailed: true,
        });
      }

      if (body['draft'] === true || body['prerelease'] === true) {
        return buildStatus({
          latestVersion: currentVersion,
          updateAvailable: false,
          releaseName: null,
          releaseUrl: null,
          releaseDate: null,
          releaseNotesSummary: null,
          checkedAtMs: clock.now(),
          checkFailed: false,
        });
      }

      const rawTag = sanitizeOptionalString(body['tag_name'], 64);
      const latestVersion = normalizeVersionTag(rawTag);
      const latestValid = latestVersion !== null && parseSemver(latestVersion) !== null;
      const updateAvailable =
        latestValid && compareSemver(latestVersion, currentVersion) > 0;
      const fallbackUrl =
        rawTag !== null
          ? `https://github.com/${encodeURIComponent(githubRepo.owner)}/${encodeURIComponent(githubRepo.repo)}/releases/tag/${encodeURIComponent(rawTag)}`
          : null;

      return buildStatus({
        latestVersion: latestValid ? latestVersion : null,
        updateAvailable,
        releaseName: sanitizeOptionalString(body['name'], 160),
        releaseUrl: sanitizeGitHubUrl(body['html_url']) ?? fallbackUrl,
        releaseDate: sanitizeOptionalString(body['published_at'], 64),
        releaseNotesSummary: summarizeReleaseNotes(body['body']),
        checkedAtMs: clock.now(),
        checkFailed: false,
      });
    } catch {
      return buildStatus({
        latestVersion: null,
        updateAvailable: false,
        releaseName: null,
        releaseUrl: null,
        releaseDate: null,
        releaseNotesSummary: null,
        checkedAtMs: clock.now(),
        checkFailed: true,
      });
    }
  };

  app.get('/api/v1/system/update-status', async (req, reply) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    const rawForce = query['force'];
    const forceRequested = rawForce === '1' || rawForce === 'true' || rawForce === true;
    const nowMs = clock.now();

    if (isSimServer && !hasInjectedFetch) {
      return reply.code(200).send(
        buildStatus({
          latestVersion: currentVersion,
          updateAvailable: false,
          releaseName: null,
          releaseUrl: null,
          releaseDate: null,
          releaseNotesSummary: null,
          checkedAtMs: nowMs,
          checkFailed: false,
        }),
      );
    }

    const cacheValid =
      cachedStatus !== null && nowMs - cachedStatus.checkedAtMs < UPDATE_CACHE_TTL_MS;

    if (!forceRequested && cacheValid) {
      return reply.code(200).send(cachedStatus);
    }

    if (forceRequested) {
      const withinForceCooldown =
        lastForceCheckMs !== null && nowMs - lastForceCheckMs < UPDATE_FORCE_RATE_LIMIT_MS;
      if (withinForceCooldown && cachedStatus !== null) {
        return reply.code(200).send(cachedStatus);
      }
      lastForceCheckMs = nowMs;
    }

    if (!inFlightCheck) {
      inFlightCheck = fetchLatestRelease()
        .then((status) => {
          cachedStatus = status;
          return status;
        })
        .finally(() => {
          inFlightCheck = null;
        });
    }

    const result = await inFlightCheck;
    return reply.code(200).send(result);
  });
}
