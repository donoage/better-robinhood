export type DesktopUpdateState =
  | { status: 'idle' }
  | {
      status: 'downloaded';
      version: string;
      releaseName: string | null;
      releaseDate: string | null;
      installing: boolean;
      error: string | null;
    };

export type DesktopRestartToUpdateResult =
  | { ok: true }
  | { ok: false; error: string };

export interface BetterRobinhoodDesktopBridge {
  isDesktop: boolean;
  platform: string;
  arch: string;
  getUpdateState?: () => Promise<unknown>;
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

export function parseDesktopUpdateState(raw: unknown): DesktopUpdateState {
  if (!raw || typeof raw !== 'object') {
    return { status: 'idle' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj['status'] !== 'downloaded') {
    return { status: 'idle' };
  }
  const version = sanitizeOptionalString(obj['version'], 64);
  if (!version) {
    return { status: 'idle' };
  }
  return {
    status: 'downloaded',
    version,
    releaseName: sanitizeOptionalString(obj['releaseName'], 160),
    releaseDate: sanitizeOptionalString(obj['releaseDate'], 64),
    installing: obj['installing'] === true,
    error: sanitizeOptionalString(obj['error'], 240),
  };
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
  state: DesktopUpdateState,
  dismissedVersion: string | null,
): boolean {
  if (state.status !== 'downloaded') return false;
  if (state.installing || state.error !== null) return true;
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
