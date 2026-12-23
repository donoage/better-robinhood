import {
  SystemUpdateStatusSchema,
  type SystemUpdateStatus,
} from '@better-robinhood/shared';

export type DesktopUpdateState =
  | { status: 'idle' }
  | {
      status: 'downloading';
      version: string;
      percent: number | null;
      releaseName: string | null;
      releaseUrl: string | null;
    }
  | {
      status: 'downloaded';
      version: string;
      releaseName: string | null;
      releaseDate: string | null;
      releaseUrl?: string | null;
      installing: boolean;
      error: string | null;
    };

export type WebUpdateState =
  | { status: 'idle' }
  | {
      status: 'web-available';
      currentVersion: string;
      version: string;
      releaseName: string | null;
      releaseUrl: string | null;
      releaseDate: string | null;
      releaseNotesSummary: string | null;
    }
  | {
      status: 'bundle-stale';
      previousVersion: string;
      version: string;
    };

export type UnifiedUpdateState = DesktopUpdateState | WebUpdateState;

export type DesktopRestartToUpdateResult =
  | { ok: true }
  | { ok: false; error: string };

export interface BetterRobinhoodDesktopBridge {
  isDesktop: boolean;
  platform: string;
  arch: string;
  getUpdateState?: () => Promise<unknown>;
  checkForUpdates?: () => Promise<unknown>;
  onUpdateState?: (listener: (state: unknown) => void) => () => void;
  restartToUpdate?: () => Promise<unknown>;
}

declare global {
  interface Window {
    betterRobinhoodDesktop?: BetterRobinhoodDesktopBridge;
  }
}

function sanitizeOptionalString(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

export function sanitizeSafeReleaseUrl(raw: unknown): string | null {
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

function sanitizePercent(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const clamped = Math.max(0, Math.min(100, raw));
  return Math.round(clamped);
}

export function parseDesktopUpdateState(raw: unknown): DesktopUpdateState {
  if (!raw || typeof raw !== 'object') {
    return { status: 'idle' };
  }
  const obj = raw as Record<string, unknown>;
  const status = obj['status'];
  if (status === 'downloading') {
    const version = sanitizeOptionalString(obj['version'], 64);
    if (!version) {
      return { status: 'idle' };
    }
    return {
      status: 'downloading',
      version,
      percent: sanitizePercent(obj['percent']),
      releaseName: sanitizeOptionalString(obj['releaseName'], 160),
      releaseUrl: sanitizeSafeReleaseUrl(obj['releaseUrl']),
    };
  }
  if (status !== 'downloaded') {
    return { status: 'idle' };
  }
  const version = sanitizeOptionalString(obj['version'], 64);
  if (!version) {
    return { status: 'idle' };
  }
  const releaseUrl = sanitizeSafeReleaseUrl(obj['releaseUrl']);
  return {
    status: 'downloaded',
    version,
    releaseName: sanitizeOptionalString(obj['releaseName'], 160),
    releaseDate: sanitizeOptionalString(obj['releaseDate'], 64),
    ...(releaseUrl ? { releaseUrl } : {}),
    installing: obj['installing'] === true,
    error: sanitizeOptionalString(obj['error'], 240),
  };
}

export function parseSystemUpdateStatus(raw: unknown): SystemUpdateStatus | null {
  const result = SystemUpdateStatusSchema.safeParse(raw);
  if (!result.success) return null;
  return result.data;
}

export function parseRestartToUpdateResult(raw: unknown): DesktopRestartToUpdateResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Unexpected response from desktop updater.' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj['ok'] === true) {
    return { ok: true };
  }
  return {
    ok: false,
    error:
      sanitizeOptionalString(obj['error'], 240) ??
      'Could not restart to apply the update.',
  };
}

export function formatUpdateVersionLabel(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed : `v${trimmed}`;
}

export function shouldShowDesktopUpdateBanner(
  state: UnifiedUpdateState,
  dismissedVersion: string | null,
): boolean {
  if (state.status === 'idle') return false;
  if (state.status === 'downloaded') {
    if (state.installing || state.error !== null) return true;
    return dismissedVersion !== state.version;
  }
  return dismissedVersion !== state.version;
}

export function getDesktopUpdateBridge(): BetterRobinhoodDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.betterRobinhoodDesktop;
  if (!bridge || bridge.isDesktop !== true) return null;
  if (
    typeof bridge.getUpdateState !== 'function' ||
    typeof bridge.onUpdateState !== 'function' ||
    typeof bridge.restartToUpdate !== 'function'
  ) {
    return null;
  }
  return bridge;
}
