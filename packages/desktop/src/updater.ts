import type { OutgoingHttpHeaders } from 'node:http';
import { computeJitteredDelayMs } from './lifecycle.js';
import type { DesktopBuildConfig } from './security.js';

export const DESKTOP_UPDATE_CHANNELS = {
  getState: 'desktop:update:get-state',
  checkNow: 'desktop:update:check-now',
  restartToInstall: 'desktop:update:restart-to-install',
  stateChanged: 'desktop:update:state-changed',
} as const;

export const UPDATE_RETRY_DELAY_MS = 5 * 60_000;
export const UPDATE_POLL_INTERVAL_MS = 60 * 60_000;
export const MAC_VERIFICATION_WAIT_TIMEOUT_MS = 30_000;
export const MAC_VERIFICATION_WATCHDOG_MS = 3 * 60_000;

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

export type RestartToUpdateResult =
  | { ok: true }
  | { ok: false; error: string };

export type ManualUpdateCheckResult =
  | { status: 'downloaded'; version: string }
  | { status: 'verifying'; version: string }
  | { status: 'up-to-date' }
  | { status: 'unavailable'; reason: string }
  | { status: 'error'; error: string };

export interface AutoUpdaterUpdateInfoLike {
  version?: unknown;
  releaseName?: unknown;
  releaseDate?: unknown;
  releaseUrl?: unknown;
}

export interface AutoUpdaterProgressInfoLike {
  percent?: unknown;
}

export interface AutoUpdaterCheckResultLike {
  updateInfo?: AutoUpdaterUpdateInfoLike | null;
  downloadPromise?: Promise<unknown> | null;
}

export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  autoRunAppAfterInstall?: boolean;
  requestHeaders: OutgoingHttpHeaders | null;
  setFeedURL(options: { provider: 'github'; owner: string; repo: string }): void;
  checkForUpdates(): Promise<AutoUpdaterCheckResultLike | null>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: 'update-downloaded', listener: (info: AutoUpdaterUpdateInfoLike) => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
}

/**
 * Minimal subset of Electron's native `autoUpdater` (Squirrel.Mac on macOS) used
 * to confirm Squirrel has unzipped and verified the update bundle before surfacing
 * the in-app restart banner.
 */
export interface NativeMacUpdaterLike {
  on(event: 'update-downloaded', listener: () => void): unknown;
  on(event: 'update-not-available', listener: () => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
}

export interface DesktopUpdateController {
  start(): void;
  stop(): void;
  getState(): DesktopUpdateState;
  isChecking(): boolean;
  tryCheckForUpdates(): Promise<boolean>;
  checkNow(): Promise<ManualUpdateCheckResult>;
  restartToInstall(): Promise<RestartToUpdateResult>;
}

export interface DesktopUpdateControllerOptions {
  config: DesktopBuildConfig;
  isPackaged: boolean;
  platformSlug: string | null;
  isQuitting: () => boolean;
  setQuitting: () => void;
  stopLocalBff: () => Promise<void>;
  loadAutoUpdater: () => Promise<AutoUpdaterLike>;
  nativeMacUpdater?: NativeMacUpdaterLike | null;
  beforeQuitAndInstall?: () => void;
  onStateChange: (state: DesktopUpdateState) => void;
  onCheckingChange?: (checking: boolean) => void;
  onInstallFailure: (err: unknown) => void;
  macVerificationTimeoutMs?: number;
  macVerificationWatchdogMs?: number;
  randomFn?: () => number;
  setTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

function sanitizeOptionalString(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

function sanitizeOptionalReleaseUrl(raw: unknown): string | null {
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

function buildGitHubReleaseUrl(
  repo: DesktopBuildConfig['githubUpdateRepo'],
  version: string,
): string | null {
  if (!repo) return null;
  const tag = version.startsWith('v') || version.startsWith('V') ? version : `v${version}`;
  return `https://github.com/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/releases/tag/${encodeURIComponent(tag)}`;
}

function sanitizePercent(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const clamped = Math.max(0, Math.min(100, raw));
  return Math.round(clamped);
}

function sanitizeUpdateInfo(info: AutoUpdaterUpdateInfoLike | null | undefined): {
  version: string;
  releaseName: string | null;
  releaseDate: string | null;
  releaseUrl: string | null;
} | null {
  if (!info || typeof info !== 'object') return null;
  const version = sanitizeOptionalString(info.version, 64);
  if (!version) return null;
  return {
    version,
    releaseName: sanitizeOptionalString(info.releaseName, 160),
    releaseDate: sanitizeOptionalString(info.releaseDate, 64),
    releaseUrl: sanitizeOptionalReleaseUrl(info.releaseUrl),
  };
}

function statesEqual(a: DesktopUpdateState, b: DesktopUpdateState): boolean {
  if (a.status !== b.status) return false;
  if (a.status === 'idle' && b.status === 'idle') return true;
  if (a.status === 'downloading' && b.status === 'downloading') {
    return (
      a.version === b.version &&
      a.percent === b.percent &&
      a.releaseName === b.releaseName &&
      a.releaseUrl === b.releaseUrl
    );
  }
  if (a.status === 'downloaded' && b.status === 'downloaded') {
    return (
      a.version === b.version &&
      a.releaseName === b.releaseName &&
      a.releaseDate === b.releaseDate &&
      (a.releaseUrl ?? null) === (b.releaseUrl ?? null) &&
      a.installing === b.installing &&
      a.error === b.error
    );
  }
  return false;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim().slice(0, 240);
  }
  const text = String(err ?? '').trim();
  return text ? text.slice(0, 240) : 'Unknown update error';
}

function unrefTimerIfSupported(handle: ReturnType<typeof setTimeout>): void {
  if (
    typeof handle === 'object' &&
    handle !== null &&
    'unref' in handle &&
    typeof handle.unref === 'function'
  ) {
    handle.unref();
  }
}

export function createDesktopUpdateController(
  opts: DesktopUpdateControllerOptions,
): DesktopUpdateController {
  const randomFn = opts.randomFn ?? Math.random;
  const setTimer = opts.setTimer ?? ((fn, delayMs) => setTimeout(fn, delayMs));
  const clearTimerFn = opts.clearTimer ?? ((handle) => clearTimeout(handle));
  const nativeMacUpdater = opts.nativeMacUpdater ?? null;
  const macVerificationTimeoutMs =
    opts.macVerificationTimeoutMs ?? MAC_VERIFICATION_WAIT_TIMEOUT_MS;
  const macVerificationWatchdogMs =
    opts.macVerificationWatchdogMs ?? MAC_VERIFICATION_WATCHDOG_MS;

  let state: DesktopUpdateState = { status: 'idle' };
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let macVerificationWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let started = false;
  let stopGeneration = 0;
  let loadedUpdater: AutoUpdaterLike | null = null;
  let initPromise: Promise<AutoUpdaterLike> | null = null;
  let nativeMacListenersAttached = false;
  let inFlightCheck: Promise<boolean> | null = null;
  let checking = false;
  let lastReportedChecking = false;
  let lastCheckError: string | null = null;
  let lastNativeMacError: string | null = null;
  let pendingDownloadedInfo: ReturnType<typeof sanitizeUpdateInfo> = null;
  let pendingMacVerificationInfo: ReturnType<typeof sanitizeUpdateInfo> = null;
  let nativeMacVerifiedForCheck = false;
  let nativeMacFailedForCheck = false;
  let nativeMacNotAvailableForCheck = false;
  const macVerificationWaiters = new Set<() => void>();
  let installPromise: Promise<RestartToUpdateResult> | null = null;
  let installingForUpdate = false;
  let stoppingBffForInstall = false;
  let installFailed = false;
  let pendingInstallError: unknown = null;
  let installFailureNotified = false;

  const isEnabled = (): boolean =>
    opts.isPackaged && opts.config.githubUpdateRepo !== null && opts.platformSlug !== null;

  const isCheckingOrVerifying = (): boolean => checking || pendingMacVerificationInfo !== null;

  const syncCheckingNotification = (): void => {
    const next = isCheckingOrVerifying();
    if (next === lastReportedChecking) return;
    lastReportedChecking = next;
    opts.onCheckingChange?.(next);
  };

  const resolveMacVerificationWaiters = (): void => {
    if (macVerificationWaiters.size === 0) return;
    const waiters = [...macVerificationWaiters];
    macVerificationWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  };

  const clearMacVerificationWatchdog = (): void => {
    if (macVerificationWatchdogTimer !== null) {
      clearTimerFn(macVerificationWatchdogTimer);
      macVerificationWatchdogTimer = null;
    }
  };

  const setPendingMacVerification = (
    next: ReturnType<typeof sanitizeUpdateInfo>,
  ): void => {
    clearMacVerificationWatchdog();
    pendingMacVerificationInfo = next;
    if (next !== null) {
      const handle = setTimer(() => {
        macVerificationWatchdogTimer = null;
        if (pendingMacVerificationInfo === null) return;
        nativeMacVerifiedForCheck = false;
        nativeMacFailedForCheck = true;
        lastNativeMacError = 'Timed out waiting for macOS update verification.';
        pendingMacVerificationInfo = null;
        if (state.status === 'downloading') {
          setState({ status: 'idle' });
        }
        syncCheckingNotification();
        resolveMacVerificationWaiters();
        scheduleNextCheck(UPDATE_POLL_INTERVAL_MS);
      }, macVerificationWatchdogMs);
      unrefTimerIfSupported(handle);
      macVerificationWatchdogTimer = handle;
    }
    syncCheckingNotification();
    if (next === null) {
      resolveMacVerificationWaiters();
    }
  };

  const clearScheduledTimer = (): void => {
    if (retryTimer !== null) {
      clearTimerFn(retryTimer);
      retryTimer = null;
    }
  };

  const setState = (next: DesktopUpdateState): void => {
    if (statesEqual(state, next)) return;
    state = next;
    opts.onStateChange(next);
  };

  const setChecking = (next: boolean): void => {
    if (checking === next) return;
    checking = next;
    syncCheckingNotification();
  };

  const scheduleNextCheck = (baseDelayMs: number): void => {
    clearScheduledTimer();
    if (!started || opts.isQuitting() || !isEnabled()) return;
    if (state.status === 'downloaded' || pendingMacVerificationInfo !== null) return;
    const nextDelayMs = computeJitteredDelayMs(baseDelayMs, 0.2, randomFn);
    const handle = setTimer(() => {
      retryTimer = null;
      runScheduledCheck();
    }, nextDelayMs);
    unrefTimerIfSupported(handle);
    retryTimer = handle;
  };

  const recordInstallFailure = (err: unknown): void => {
    if (installFailed) return;
    installFailed = true;
    pendingInstallError = err;
    if (loadedUpdater) {
      // Prevent BaseUpdater's onQuit(exitCode=0) hook from re-attempting install during failure teardown.
      loadedUpdater.autoInstallOnAppQuit = false;
    }
    if (state.status === 'downloaded') {
      setState({
        ...state,
        installing: false,
        error: formatErrorMessage(err),
      });
    }
  };

  const notifyInstallFailureOnce = (err: unknown): void => {
    recordInstallFailure(err);
    if (installFailureNotified) return;
    installFailureNotified = true;
    opts.onInstallFailure(err);
  };

  const markDownloaded = (rawInfo: AutoUpdaterUpdateInfoLike | null | undefined): void => {
    if (installingForUpdate || opts.isQuitting()) return;
    const parsed = sanitizeUpdateInfo(rawInfo);
    if (!parsed) return;
    clearMacVerificationWatchdog();
    pendingMacVerificationInfo = null;
    clearScheduledTimer();
    // Transition state to 'downloaded' BEFORE notifying onCheckingChange(false) so tray
    // listeners see 'downloaded' directly without a transient idle-state rebuild.
    setState({
      status: 'downloaded',
      version: parsed.version,
      releaseName: parsed.releaseName,
      releaseDate: parsed.releaseDate,
      ...(parsed.releaseUrl ? { releaseUrl: parsed.releaseUrl } : {}),
      installing: false,
      error: null,
    });
    syncCheckingNotification();
    resolveMacVerificationWaiters();
  };

  const attachNativeMacListenersOnce = (): void => {
    if (!nativeMacUpdater || nativeMacListenersAttached) return;
    nativeMacListenersAttached = true;

    nativeMacUpdater.on('update-downloaded', () => {
      if (opts.isQuitting()) return;
      nativeMacVerifiedForCheck = true;
      if (pendingMacVerificationInfo !== null) {
        markDownloaded(pendingMacVerificationInfo);
      }
    });

    nativeMacUpdater.on('update-not-available', () => {
      nativeMacVerifiedForCheck = false;
      nativeMacNotAvailableForCheck = true;
      if (state.status === 'downloading') {
        setState({ status: 'idle' });
      }
      if (pendingMacVerificationInfo !== null) {
        setPendingMacVerification(null);
        scheduleNextCheck(UPDATE_POLL_INTERVAL_MS);
      }
    });

    nativeMacUpdater.on('error', (err) => {
      nativeMacVerifiedForCheck = false;
      nativeMacFailedForCheck = true;
      lastNativeMacError = formatErrorMessage(err);
      if (state.status === 'downloading') {
        setState({ status: 'idle' });
      }
      if (pendingMacVerificationInfo !== null) {
        // Squirrel rejected an unsigned/read-only/corrupt bundle before banner surfaced;
        // back off to hourly poll to avoid a 5-minute cached re-serve loop.
        setPendingMacVerification(null);
        scheduleNextCheck(UPDATE_POLL_INTERVAL_MS);
      }
    });
  };

  const ensureUpdaterInitialized = async (): Promise<AutoUpdaterLike> => {
    if (loadedUpdater) return loadedUpdater;
    if (!initPromise) {
      const repo = opts.config.githubUpdateRepo;
      if (!repo) {
        throw new Error('GitHub update repository is not configured');
      }
      initPromise = opts
        .loadAutoUpdater()
        .then((updater) => {
          // Attach native Squirrel.Mac listeners after electron-updater constructs MacUpdater
          // so MacUpdater's internal squirrelDownloadedUpdate flag updates first.
          attachNativeMacListenersOnce();
          updater.autoDownload = true;
          updater.autoInstallOnAppQuit = true;
          updater.autoRunAppAfterInstall = true;
          updater.requestHeaders = null;
          updater.setFeedURL({
            provider: 'github',
            owner: repo.owner,
            repo: repo.repo,
          });
          // Register optional download-progress listeners defensively so minimal unit-test mocks
          // that only stub `update-downloaded` and `error` continue working unchanged.
          try {
            const optionalEmitter = updater as unknown as {
              on?: (event: string, listener: (arg: unknown) => void) => unknown;
            };
            optionalEmitter.on?.('update-available', (rawInfo) => {
              if (opts.isQuitting() || installingForUpdate || state.status === 'downloaded') {
                return;
              }
              const parsed = sanitizeUpdateInfo(rawInfo as AutoUpdaterUpdateInfoLike);
              if (!parsed) return;
              const releaseUrl = parsed.releaseUrl ?? buildGitHubReleaseUrl(repo, parsed.version);
              setState({
                status: 'downloading',
                version: parsed.version,
                percent: null,
                releaseName: parsed.releaseName,
                releaseUrl,
              });
            });
            optionalEmitter.on?.('download-progress', (rawProgress) => {
              if (opts.isQuitting() || installingForUpdate || state.status !== 'downloading') {
                return;
              }
              const progress = rawProgress as AutoUpdaterProgressInfoLike | null | undefined;
              const percent = sanitizePercent(progress?.percent);
              if (percent === null) return;
              setState({
                ...state,
                percent,
              });
            });
          } catch {
            // Ignore mocks that reject non-core event names
          }
          updater.on('update-downloaded', (info) => {
            if (opts.isQuitting()) return;
            const parsed = sanitizeUpdateInfo(info);
            if (!parsed) return;
            if (inFlightCheck) {
              // Hold until downloadPromise resolves so MacUpdater Squirrel proxy errors
              // cannot surface a false "ready to install" banner.
              pendingDownloadedInfo = parsed;
            } else if (!nativeMacUpdater || nativeMacVerifiedForCheck) {
              markDownloaded(parsed);
            } else {
              clearScheduledTimer();
              setPendingMacVerification(parsed);
            }
          });
          updater.on('error', (err) => {
            if (installingForUpdate) {
              if (stoppingBffForInstall) {
                // Defer blocking error dialog until stopLocalBff() completes.
                recordInstallFailure(err);
              } else {
                notifyInstallFailureOnce(err);
              }
              return;
            }
            if (state.status === 'downloading') {
              setState({ status: 'idle' });
            } else if (state.status === 'downloaded' && !inFlightCheck) {
              // Polling is paused once downloaded, so an out-of-band error here means
              // native verification rejected the staged payload.
              nativeMacVerifiedForCheck = false;
              setState({ status: 'idle' });
              scheduleNextCheck(UPDATE_POLL_INTERVAL_MS);
            }
          });
          loadedUpdater = updater;
          return updater;
        })
        .catch((err) => {
          initPromise = null;
          throw err;
        });
    }
    return initPromise;
  };

  const tryCheckForUpdates = async (): Promise<boolean> => {
    if (!isEnabled() || opts.isQuitting()) return true;
    if (state.status === 'downloaded' || pendingMacVerificationInfo !== null) return true;
    if (inFlightCheck) return inFlightCheck;

    const run = (async (): Promise<boolean> => {
      pendingDownloadedInfo = null;
      lastCheckError = null;
      lastNativeMacError = null;
      nativeMacVerifiedForCheck = false;
      nativeMacFailedForCheck = false;
      nativeMacNotAvailableForCheck = false;
      setChecking(true);
      try {
        const updater = await ensureUpdaterInitialized();
        const result = await updater.checkForUpdates();
        if (result?.downloadPromise) {
          await result.downloadPromise;
        }
        const downloaded = pendingDownloadedInfo;
        pendingDownloadedInfo = null;
        if (downloaded && !opts.isQuitting()) {
          if (!nativeMacUpdater) {
            markDownloaded(downloaded);
          } else if (nativeMacFailedForCheck || nativeMacNotAvailableForCheck) {
            // Native Squirrel already rejected or reported not-available during this check;
            // stay idle and let hourly polling continue cleanly.
            if (state.status === 'downloading') {
              setState({ status: 'idle' });
            }
          } else if (nativeMacVerifiedForCheck) {
            markDownloaded(downloaded);
          } else {
            // Wait for Squirrel.Mac's native update-downloaded verification before surfacing UI.
            clearScheduledTimer();
            setPendingMacVerification(downloaded);
          }
        } else if (state.status === 'downloading') {
          setState({ status: 'idle' });
        }
        return true;
      } catch (err) {
        pendingDownloadedInfo = null;
        lastCheckError = formatErrorMessage(err);
        if (state.status === 'downloading') {
          setState({ status: 'idle' });
        }
        return false;
      } finally {
        inFlightCheck = null;
        setChecking(false);
      }
    })();

    inFlightCheck = run;
    return run;
  };

  const runScheduledCheck = (): void => {
    if (!started || opts.isQuitting() || !isEnabled()) return;
    if (state.status === 'downloaded' || pendingMacVerificationInfo !== null) return;
    void tryCheckForUpdates().then((checked) => {
      if (!started || opts.isQuitting()) return;
      if (state.status === 'downloaded' || pendingMacVerificationInfo !== null) return;
      const baseDelayMs =
        checked || nativeMacFailedForCheck ? UPDATE_POLL_INTERVAL_MS : UPDATE_RETRY_DELAY_MS;
      scheduleNextCheck(baseDelayMs);
    });
  };

  const waitForPendingMacVerification = (): Promise<void> => {
    if (pendingMacVerificationInfo === null) return Promise.resolve();
    return new Promise<void>((resolveWait) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        macVerificationWaiters.delete(finish);
        if (timeoutHandle !== null) {
          clearTimerFn(timeoutHandle);
          timeoutHandle = null;
        }
        resolveWait();
      };
      macVerificationWaiters.add(finish);
      timeoutHandle = setTimer(finish, macVerificationTimeoutMs);
      unrefTimerIfSupported(timeoutHandle);
    });
  };

  const restartToInstall = async (): Promise<RestartToUpdateResult> => {
    if (state.status !== 'downloaded') {
      return { ok: false, error: 'No downloaded update is ready to install.' };
    }
    if (installPromise) {
      return installPromise;
    }
    if (installFailed) {
      const err = pendingInstallError ?? new Error('Update install failed.');
      return { ok: false, error: formatErrorMessage(err) };
    }
    if (installingForUpdate || opts.isQuitting()) {
      return { ok: true };
    }
    if (!loadedUpdater) {
      return { ok: false, error: 'Auto-updater is not initialized.' };
    }

    const updater = loadedUpdater;
    installingForUpdate = true;
    pendingInstallError = null;
    installFailureNotified = false;
    clearScheduledTimer();
    setState({
      ...state,
      installing: true,
      error: null,
    });

    const runInstall = (async (): Promise<RestartToUpdateResult> => {
      // Mark quitting and stop the local BFF before invoking quitAndInstall so:
      // 1) window close does not hide to tray,
      // 2) BFF exit does not trigger a premature app.quit(),
      // 3) SQLite/loopback/Windows file handles are released cleanly, and
      // 4) before-quit will not call event.preventDefault() (which breaks Squirrel.Mac).
      opts.setQuitting();
      try {
        stoppingBffForInstall = true;
        try {
          await opts.stopLocalBff();
        } finally {
          stoppingBffForInstall = false;
        }

        if (installFailed) {
          const err = pendingInstallError ?? new Error('Update install failed.');
          notifyInstallFailureOnce(err);
          return { ok: false, error: formatErrorMessage(err) };
        }

        // Release single-instance lock before spawning replacement binary (avoids Linux AppImage race).
        opts.beforeQuitAndInstall?.();
        updater.quitAndInstall(false, true);

        // BaseUpdater.quitAndInstall() catches synchronous install failures and emits 'error'
        // without throwing; check installFailed immediately after invoking quitAndInstall.
        if (installFailed) {
          const err = pendingInstallError ?? new Error('Update install failed.');
          notifyInstallFailureOnce(err);
          return { ok: false, error: formatErrorMessage(err) };
        }

        return { ok: true };
      } catch (err) {
        notifyInstallFailureOnce(err);
        return { ok: false, error: formatErrorMessage(err) };
      } finally {
        installPromise = null;
      }
    })();

    installPromise = runInstall;
    return runInstall;
  };

  const checkNow = async (): Promise<ManualUpdateCheckResult> => {
    if (!isEnabled()) {
      return {
        status: 'unavailable',
        reason: 'Automatic updates are only enabled in packaged releases.',
      };
    }
    if (opts.isQuitting()) {
      return { status: 'unavailable', reason: 'Application is quitting.' };
    }
    if (state.status === 'downloaded') {
      return { status: 'downloaded', version: state.version };
    }

    const startStopGen = stopGeneration;
    let checked = true;
    if (pendingMacVerificationInfo === null) {
      clearScheduledTimer();
      checked = await tryCheckForUpdates();
    }

    // If macOS Squirrel.Mac is still unzipping/verifying, wait for it to settle so
    // the tray stays disabled and manual check surfaces verified/error outcomes accurately.
    if (pendingMacVerificationInfo !== null && !opts.isQuitting() && stopGeneration === startStopGen) {
      await waitForPendingMacVerification();
    }

    if (opts.isQuitting()) {
      return { status: 'unavailable', reason: 'Application is quitting.' };
    }
    if (stopGeneration !== startStopGen) {
      return { status: 'unavailable', reason: 'Update check was stopped.' };
    }

    // Read closed-over mutable state after awaits without stale TS control-flow narrowing
    const currentState = ((): DesktopUpdateState => state)();
    const pendingMac = ((): ReturnType<typeof sanitizeUpdateInfo> => pendingMacVerificationInfo)();

    if (currentState.status === 'downloaded') {
      return { status: 'downloaded', version: currentState.version };
    }
    if (pendingMac !== null) {
      return { status: 'verifying', version: pendingMac.version };
    }

    if (started && !opts.isQuitting()) {
      const baseDelayMs =
        checked || nativeMacFailedForCheck ? UPDATE_POLL_INTERVAL_MS : UPDATE_RETRY_DELAY_MS;
      scheduleNextCheck(baseDelayMs);
    }

    if (nativeMacFailedForCheck) {
      return {
        status: 'error',
        error: lastNativeMacError ?? 'Update failed macOS code-signature verification.',
      };
    }
    if (!checked) {
      return {
        status: 'error',
        error: lastCheckError ?? 'Could not check GitHub Releases for updates.',
      };
    }
    return { status: 'up-to-date' };
  };

  return {
    start(): void {
      if (started || !isEnabled()) return;
      started = true;
      runScheduledCheck();
    },
    stop(): void {
      started = false;
      stopGeneration += 1;
      nativeMacVerifiedForCheck = false;
      setPendingMacVerification(null);
      clearScheduledTimer();
      if (state.status === 'downloading') {
        setState({ status: 'idle' });
      }
    },
    getState(): DesktopUpdateState {
      return state;
    },
    isChecking(): boolean {
      return isCheckingOrVerifying();
    },
    tryCheckForUpdates,
    checkNow,
    restartToInstall,
  };
}
