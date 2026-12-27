export interface FocusableWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
}

export interface StoppableChildProcess {
  exitCode: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: 'exit', listener: (...args: unknown[]) => void): unknown;
}

/**
 * Safely restores, shows, and focuses a BrowserWindow only when it still exists
 * and has not been destroyed.
 */
export function focusWindowIfAlive(win: FocusableWindow | null): boolean {
  if (!win || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return true;
}

/**
 * Creates a single-flight stopper for the local BFF child process so duplicate
 * shutdown triggers never attach duplicate timers or `exit` listeners.
 */
export function createBffStopController(opts: {
  getChild: () => StoppableChildProcess | null;
  clearChild: (child: StoppableChildProcess) => void;
  clearUpdateTimer: () => void;
  killTimeoutMs?: number;
}): () => Promise<void> {
  const killTimeoutMs = opts.killTimeoutMs ?? 5_000;
  let stopPromise: Promise<void> | null = null;

  return () => {
    opts.clearUpdateTimer();
    if (stopPromise) {
      return stopPromise;
    }
    const child = opts.getChild();
    if (!child || child.exitCode !== null) {
      if (child) opts.clearChild(child);
      return Promise.resolve();
    }

    stopPromise = new Promise<void>((resolveStop) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore already exited
        }
        resolveStop();
      }, killTimeoutMs);

      child.once('exit', () => {
        clearTimeout(killTimer);
        resolveStop();
      });

      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolveStop();
      }
    }).finally(() => {
      opts.clearChild(child);
      stopPromise = null;
    });

    return stopPromise;
  };
}

/**
 * Creates an Electron `before-quit` handler that single-flights BFF shutdown
 * and invokes `app.quit()` (not `app.exit(0)`) once stopped so Electron's
 * normal quit lifecycle (including `autoUpdater.autoInstallOnAppQuit`) runs.
 */
export function createBeforeQuitHandler(opts: {
  setQuitting: () => void;
  hasLiveBff: () => boolean;
  stopLocalBff: () => Promise<void>;
  quitApp: () => void;
}): (event: { preventDefault(): void }) => void {
  let quitScheduled = false;

  return (event) => {
    opts.setQuitting();
    if (opts.hasLiveBff()) {
      event.preventDefault();
      if (!quitScheduled) {
        quitScheduled = true;
        void opts.stopLocalBff().finally(() => {
          quitScheduled = false;
          opts.quitApp();
        });
      }
    }
  };
}

/**
 * Computes a symmetrically jittered delay (`baseMs * (1 +/- jitterFraction)`) so desktop
 * auto-update checks do not synchronize into fleet-wide thundering herds.
 */
export function computeJitteredDelayMs(
  baseMs: number,
  jitterFraction = 0.2,
  randomFn: () => number = Math.random,
): number {
  const safeBase = Math.max(1, Math.round(baseMs));
  const clampedFraction = Math.max(0, Math.min(0.5, jitterFraction));
  const sample = Math.max(0, Math.min(1, randomFn()));
  const multiplier = 1 + (sample * 2 - 1) * clampedFraction;
  return Math.max(1, Math.round(safeBase * multiplier));
}

/**
 * Handles fatal BFF startup failures by terminating any wedged child process
 * BEFORE displaying the blocking error dialog.
 */
export async function handleStartupFailure(opts: {
  err: unknown;
  isQuitting: () => boolean;
  stopLocalBff: () => Promise<void>;
  showErrorBox: (title: string, content: string) => void;
  exitApp: (code: number) => void;
}): Promise<void> {
  if (opts.isQuitting()) return;
  const msg = opts.err instanceof Error ? opts.err.message : String(opts.err);
  await opts.stopLocalBff();
  if (opts.isQuitting()) return;
  opts.showErrorBox('Better Robinhood failed to start', msg);
  opts.exitApp(1);
}

export interface WindowUrlResolver {
  nextUrl(ready: { bootstrapUrl: string; url: string }): string;
  reset(): void;
}

/**
 * Resolves the URL to load in the Electron BrowserWindow.
 * The single-use `bootstrapUrl` is returned only once so subsequent window
 * recreations reuse the `rh_cockpit_session` cookie via `ready.url` instead
 * of hitting `401 INVALID_BOOT_CODE`.
 */
export function createWindowUrlResolver(): WindowUrlResolver {
  let bootstrapConsumed = false;
  return {
    nextUrl(ready) {
      if (!bootstrapConsumed) {
        bootstrapConsumed = true;
        return ready.bootstrapUrl;
      }
      return ready.url;
    },
    reset() {
      bootstrapConsumed = false;
    },
  };
}
