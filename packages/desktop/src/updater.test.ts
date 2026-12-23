import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { OutgoingHttpHeaders } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDesktopUpdateController,
  DESKTOP_UPDATE_CHANNELS,
  MAC_VERIFICATION_WAIT_TIMEOUT_MS,
  MAC_VERIFICATION_WATCHDOG_MS,
  UPDATE_POLL_INTERVAL_MS,
  UPDATE_RETRY_DELAY_MS,
  type AutoUpdaterCheckResultLike,
  type AutoUpdaterLike,
  type DesktopUpdateState,
  type NativeMacUpdaterLike,
} from './updater.js';

const srcDir = dirname(fileURLToPath(import.meta.url));

class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  autoRunAppAfterInstall = false;
  requestHeaders: OutgoingHttpHeaders | null = { 'X-Init': '1' };
  feedOptions: { provider: 'github'; owner: string; repo: string } | null = null;
  checkHandler: () => Promise<AutoUpdaterCheckResultLike | null> = async () => null;
  quitAndInstallHandler: (isSilent?: boolean, isForceRunAfter?: boolean) => void = () => {};
  readonly quitAndInstallCalls: Array<{ isSilent?: boolean; isForceRunAfter?: boolean }> = [];

  setFeedURL(options: { provider: 'github'; owner: string; repo: string }): void {
    this.feedOptions = options;
  }

  async checkForUpdates(): Promise<AutoUpdaterCheckResultLike | null> {
    return this.checkHandler();
  }

  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.quitAndInstallCalls.push({ isSilent, isForceRunAfter });
    this.quitAndInstallHandler(isSilent, isForceRunAfter);
  }
}

class FakeNativeMacUpdater extends EventEmitter implements NativeMacUpdaterLike {}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolveFlush) => setImmediate(resolveFlush));
}

describe('Desktop auto-update controller', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('publishes downloaded state after downloadPromise settles, pauses polling, releases lock, and stops BFF before quitAndInstall', async () => {
    vi.useFakeTimers();
    const updater = new FakeAutoUpdater();
    const events: string[] = [];
    const states: DesktopUpdateState[] = [];
    let quitting = false;
    let loadCalls = 0;

    updater.checkHandler = async () => ({
      updateInfo: { version: '0.2.9' },
      downloadPromise: Promise.resolve().then(() => {
        updater.emit('update-downloaded', {
          version: '0.2.9',
          releaseName: 'v0.2.9',
          releaseDate: '2026-12-22T15:00:00Z',
        });
      }),
    });

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'win-x64',
      isQuitting: () => quitting,
      setQuitting: () => {
        events.push('setQuitting');
        quitting = true;
      },
      stopLocalBff: async () => {
        events.push('stopLocalBff:start');
        await Promise.resolve();
        events.push('stopLocalBff:done');
      },
      beforeQuitAndInstall: () => {
        events.push('beforeQuitAndInstall');
      },
      loadAutoUpdater: async () => {
        loadCalls += 1;
        return updater;
      },
      onStateChange: (s) => states.push(s),
      onInstallFailure: (err) => events.push(`installFailure:${String(err)}`),
      randomFn: () => 0.5,
    });

    updater.quitAndInstallHandler = () => {
      events.push('quitAndInstall');
    };

    controller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(loadCalls).toBe(1);
    expect(updater.autoDownload).toBe(true);
    expect(updater.autoInstallOnAppQuit).toBe(true);
    expect(updater.autoRunAppAfterInstall).toBe(true);
    expect(updater.requestHeaders).toBeNull();
    expect(updater.feedOptions).toEqual({
      provider: 'github',
      owner: 'donoage',
      repo: 'better-robinhood',
    });
    expect(controller.getState()).toEqual({
      status: 'downloaded',
      version: '0.2.9',
      releaseName: 'v0.2.9',
      releaseDate: '2026-12-22T15:00:00Z',
      installing: false,
      error: null,
    });
    expect(states).toHaveLength(1);

    // Polling pauses once downloaded (advancing past 1h does not re-check or leak listeners)
    const checkSpy = vi.spyOn(updater, 'checkForUpdates');
    await vi.advanceTimersByTimeAsync(UPDATE_POLL_INTERVAL_MS * 2);
    expect(checkSpy).not.toHaveBeenCalled();
    expect(updater.listenerCount('update-downloaded')).toBe(1);
    expect(updater.listenerCount('error')).toBe(1);

    // Concurrent restartToInstall calls are single-flighted and stop BFF -> release lock -> quitAndInstall
    const r1 = controller.restartToInstall();
    const r2 = controller.restartToInstall();
    expect(await r1).toEqual({ ok: true });
    expect(await r2).toEqual({ ok: true });

    expect(events).toEqual([
      'setQuitting',
      'stopLocalBff:start',
      'stopLocalBff:done',
      'beforeQuitAndInstall',
      'quitAndInstall',
    ]);
    expect(updater.quitAndInstallCalls).toEqual([{ isSilent: false, isForceRunAfter: true }]);
    expect(states.at(-1)).toMatchObject({
      status: 'downloaded',
      version: '0.2.9',
      installing: true,
      error: null,
    });
  });

  it('waits for native Squirrel.Mac update-downloaded verification before surfacing banner on macOS', async () => {
    vi.useFakeTimers();
    const updater = new FakeAutoUpdater();
    const nativeMacUpdater = new FakeNativeMacUpdater();
    const states: DesktopUpdateState[] = [];

    updater.checkHandler = async () => ({
      updateInfo: { version: '0.2.9' },
      downloadPromise: Promise.resolve().then(() => {
        updater.emit('update-downloaded', { version: '0.2.9', releaseName: 'v0.2.9' });
      }),
    });

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'mac-arm64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => updater,
      nativeMacUpdater,
      onStateChange: (s) => states.push(s),
      onInstallFailure: () => {},
      randomFn: () => 0.5,
    });

    controller.start();
    await vi.advanceTimersByTimeAsync(0);

    // Proxy stream finished, but Squirrel has not verified yet -> banner must NOT appear yet
    expect(controller.getState()).toEqual({ status: 'idle' });
    expect(states).toEqual([]);

    // Once native Squirrel emits update-downloaded, banner surfaces cleanly
    nativeMacUpdater.emit('update-downloaded');
    expect(controller.getState()).toEqual({
      status: 'downloaded',
      version: '0.2.9',
      releaseName: 'v0.2.9',
      releaseDate: null,
      installing: false,
      error: null,
    });
    expect(states).toHaveLength(1);
    controller.stop();
  });

  it('never flashes banner and backs off hourly if Squirrel.Mac rejects an unsigned/read-only bundle after proxy finish', async () => {
    vi.useFakeTimers();
    const updater = new FakeAutoUpdater();
    const nativeMacUpdater = new FakeNativeMacUpdater();
    const states: DesktopUpdateState[] = [];
    let checks = 0;

    updater.checkHandler = async () => {
      checks += 1;
      return {
        updateInfo: { version: '0.2.9' },
        downloadPromise: Promise.resolve().then(() => {
          updater.emit('update-downloaded', { version: '0.2.9' });
        }),
      };
    };

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'mac-arm64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => updater,
      nativeMacUpdater,
      onStateChange: (s) => states.push(s),
      onInstallFailure: () => {},
      randomFn: () => 0.5,
    });

    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(checks).toBe(1);
    expect(controller.getState()).toEqual({ status: 'idle' });

    // Squirrel rejects verification (emits on nativeMacUpdater and MacUpdater re-emits on updater)
    const err = new Error('Code signature failed validation');
    nativeMacUpdater.emit('error', err);
    updater.emit('error', err);

    expect(controller.getState()).toEqual({ status: 'idle' });
    expect(states).toEqual([]);

    // Does NOT retry in 5 minutes (no cache-hit flash loop); waits for hourly interval
    await vi.advanceTimersByTimeAsync(UPDATE_RETRY_DELAY_MS * 2);
    expect(checks).toBe(1);

    await vi.advanceTimersByTimeAsync(UPDATE_POLL_INTERVAL_MS);
    expect(checks).toBe(2);
    controller.stop();
  });

  it('does not show downloaded banner if downloadPromise rejects after update-downloaded', async () => {
    vi.useFakeTimers();
    const updater = new FakeAutoUpdater();
    const states: DesktopUpdateState[] = [];
    let attempts = 0;

    updater.checkHandler = async () => {
      attempts += 1;
      return {
        updateInfo: { version: '0.2.9' },
        downloadPromise: Promise.resolve().then(() => {
          updater.emit('update-downloaded', { version: '0.2.9' });
          throw new Error('Squirrel proxy stream failed');
        }),
      };
    };

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'mac-arm64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => updater,
      onStateChange: (s) => states.push(s),
      onInstallFailure: () => {},
      randomFn: () => 0.5,
    });

    controller.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(attempts).toBe(1);
    expect(controller.getState()).toEqual({ status: 'idle' });
    expect(states).toEqual([]);

    // Retries after UPDATE_RETRY_DELAY_MS and does not attach duplicate listeners
    await vi.advanceTimersByTimeAsync(UPDATE_RETRY_DELAY_MS);
    expect(attempts).toBe(2);
    expect(updater.listenerCount('update-downloaded')).toBe(1);
    expect(updater.listenerCount('error')).toBe(1);
    controller.stop();
  });

  it('clears downloaded state and backs off hourly if an out-of-band error arrives after download before install', async () => {
    vi.useFakeTimers();
    const updater = new FakeAutoUpdater();
    const states: DesktopUpdateState[] = [];
    let checks = 0;

    updater.checkHandler = async () => {
      checks += 1;
      if (checks === 1) {
        return {
          updateInfo: { version: '0.2.9' },
          downloadPromise: Promise.resolve().then(() => {
            updater.emit('update-downloaded', { version: '0.2.9' });
          }),
        };
      }
      return null;
    };

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'linux-x64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => updater,
      onStateChange: (s) => states.push(s),
      onInstallFailure: () => {},
      randomFn: () => 0.5,
    });

    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getState().status).toBe('downloaded');

    updater.emit('error', new Error('Payload verification failed'));
    expect(controller.getState()).toEqual({ status: 'idle' });
    expect(states.map((s) => s.status)).toEqual(['downloaded', 'idle']);

    await vi.advanceTimersByTimeAsync(UPDATE_POLL_INTERVAL_MS);
    expect(checks).toBe(2);
    controller.stop();
  });

  it('handles BaseUpdater synchronous error emission (without throw) by returning ok:false and disabling autoInstallOnAppQuit', async () => {
    const updater = new FakeAutoUpdater();
    const failures: unknown[] = [];

    updater.checkHandler = async () => ({
      updateInfo: { version: '0.2.9' },
      downloadPromise: Promise.resolve().then(() => {
        updater.emit('update-downloaded', { version: '0.2.9' });
      }),
    });
    // Mirrors BaseUpdater.quitAndInstall(): emits 'error' synchronously and returns without throwing
    updater.quitAndInstallHandler = () => {
      updater.emit('error', new Error('EACCES: permission denied'));
    };

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'linux-x64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => updater,
      onStateChange: () => {},
      onInstallFailure: (err) => failures.push(err),
    });

    expect(await controller.tryCheckForUpdates()).toBe(true);
    const result = await controller.restartToInstall();

    expect(result).toEqual({ ok: false, error: 'EACCES: permission denied' });
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(failures).toHaveLength(1);
    expect(controller.getState()).toMatchObject({
      status: 'downloaded',
      version: '0.2.9',
      installing: false,
      error: 'EACCES: permission denied',
    });
  });

  it('handles synchronous throw and async post-quitAndInstall error via single-flight onInstallFailure', async () => {
    // Part A: synchronous throw inside quitAndInstall
    const throwingUpdater = new FakeAutoUpdater();
    const throwFailures: unknown[] = [];
    throwingUpdater.checkHandler = async () => ({
      updateInfo: { version: '0.2.9' },
      downloadPromise: Promise.resolve().then(() => {
        throwingUpdater.emit('update-downloaded', { version: '0.2.9' });
      }),
    });
    throwingUpdater.quitAndInstallHandler = () => {
      throw new Error('Installer launch denied');
    };

    const throwController = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'win-x64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => throwingUpdater,
      onStateChange: () => {},
      onInstallFailure: (err) => throwFailures.push(err),
    });

    expect(await throwController.tryCheckForUpdates()).toBe(true);
    expect(await throwController.restartToInstall()).toEqual({
      ok: false,
      error: 'Installer launch denied',
    });
    expect(throwingUpdater.autoInstallOnAppQuit).toBe(false);
    expect(throwFailures).toHaveLength(1);

    // Part B: async error emitted after quitAndInstall() returned
    const asyncUpdater = new FakeAutoUpdater();
    const asyncFailures: unknown[] = [];
    asyncUpdater.checkHandler = async () => ({
      updateInfo: { version: '0.2.9' },
      downloadPromise: Promise.resolve().then(() => {
        asyncUpdater.emit('update-downloaded', { version: '0.2.9' });
      }),
    });

    const asyncController = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'win-x64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => asyncUpdater,
      onStateChange: () => {},
      onInstallFailure: (err) => asyncFailures.push(err),
    });

    expect(await asyncController.tryCheckForUpdates()).toBe(true);
    expect(await asyncController.restartToInstall()).toEqual({ ok: true });

    asyncUpdater.emit('error', new Error('Async installer spawn failed'));
    asyncUpdater.emit('error', new Error('Duplicate async error'));
    expect(asyncUpdater.autoInstallOnAppQuit).toBe(false);
    expect(asyncFailures).toHaveLength(1);
    expect(asyncController.getState()).toMatchObject({
      status: 'downloaded',
      installing: false,
      error: 'Async installer spawn failed',
    });
  });

  it('defers onInstallFailure until stopLocalBff resolves and skips quitAndInstall if an async error arrives mid-stop', async () => {
    const updater = new FakeAutoUpdater();
    const failures: unknown[] = [];
    const beforeQuitAndInstall = vi.fn();
    let releaseStop!: () => void;
    const stopPromise = new Promise<void>((res) => {
      releaseStop = res;
    });

    updater.checkHandler = async () => ({
      updateInfo: { version: '0.2.9' },
      downloadPromise: Promise.resolve().then(() => {
        updater.emit('update-downloaded', { version: '0.2.9' });
      }),
    });

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'mac-arm64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: () => stopPromise,
      beforeQuitAndInstall,
      loadAutoUpdater: async () => updater,
      onStateChange: () => {},
      onInstallFailure: (err) => failures.push(err),
    });

    expect(await controller.tryCheckForUpdates()).toBe(true);
    const pendingInstall = controller.restartToInstall();
    await flushMicrotasks();

    updater.emit('error', new Error('Squirrel verification rejected'));
    // Must NOT invoke blocking onInstallFailure dialog while BFF shutdown is still pending
    expect(failures).toEqual([]);
    expect(updater.autoInstallOnAppQuit).toBe(false);

    releaseStop();
    const result = await pendingInstall;

    expect(result).toEqual({ ok: false, error: 'Squirrel verification rejected' });
    expect(beforeQuitAndInstall).not.toHaveBeenCalled();
    expect(updater.quitAndInstallCalls).toEqual([]);
    expect(failures).toHaveLength(1);
  });

  it('recovers from transient loadAutoUpdater failure and short-circuits restartToInstall if already quitting', async () => {
    const updater = new FakeAutoUpdater();
    let loadAttempts = 0;
    let quitting = false;

    updater.checkHandler = async () => ({
      updateInfo: { version: '0.2.9' },
      downloadPromise: Promise.resolve().then(() => {
        updater.emit('update-downloaded', { version: '0.2.9' });
      }),
    });

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'win-x64',
      isQuitting: () => quitting,
      setQuitting: () => {
        quitting = true;
      },
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => {
        loadAttempts += 1;
        if (loadAttempts === 1) {
          throw new Error('Transient dynamic import error');
        }
        return updater;
      },
      onStateChange: () => {},
      onInstallFailure: () => {},
    });

    expect(await controller.tryCheckForUpdates()).toBe(false);
    expect(controller.getState()).toEqual({ status: 'idle' });

    // Second attempt succeeds after initPromise reset
    expect(await controller.tryCheckForUpdates()).toBe(true);
    expect(controller.getState().status).toBe('downloaded');

    // If app is already quitting, restartToInstall does not double-invoke quitAndInstall
    quitting = true;
    expect(await controller.restartToInstall()).toEqual({ ok: true });
    expect(updater.quitAndInstallCalls).toEqual([]);
  });

  it('stays idle and rejects restartToInstall cleanly when unpackaged or no update is downloaded', async () => {
    const loadAutoUpdater = vi.fn(async () => new FakeAutoUpdater());
    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: false,
      platformSlug: 'mac-arm64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater,
      onStateChange: () => {},
      onInstallFailure: () => {},
    });

    controller.start();
    expect(await controller.tryCheckForUpdates()).toBe(true);
    expect(loadAutoUpdater).not.toHaveBeenCalled();
    expect(await controller.restartToInstall()).toEqual({
      ok: false,
      error: 'No downloaded update is ready to install.',
    });
  });

  it('supports manual checkNow() for up-to-date, downloaded, verifying->error, verifying->downloaded, and unavailable states with checking indicator', async () => {
    vi.useFakeTimers();
    const updater = new FakeAutoUpdater();
    const nativeMacUpdater = new FakeNativeMacUpdater();
    const checkingEvents: boolean[] = [];
    let mode: 'up-to-date' | 'error' | 'download' = 'up-to-date';

    updater.checkHandler = async () => {
      if (mode === 'error') {
        throw new Error('GitHub Releases unreachable');
      }
      if (mode === 'download') {
        return {
          updateInfo: { version: '0.2.9' },
          downloadPromise: Promise.resolve().then(() => {
            updater.emit('update-downloaded', { version: '0.2.9' });
          }),
        };
      }
      return null;
    };

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'mac-arm64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => updater,
      nativeMacUpdater,
      onStateChange: () => {},
      onCheckingChange: (c) => checkingEvents.push(c),
      onInstallFailure: () => {},
      randomFn: () => 0.5,
    });

    expect(controller.isChecking()).toBe(false);
    expect(await controller.checkNow()).toEqual({ status: 'up-to-date' });
    expect(checkingEvents).toEqual([true, false]);

    mode = 'error';
    expect(await controller.checkNow()).toEqual({
      status: 'error',
      error: 'GitHub Releases unreachable',
    });

    // Manual check stays in checking=true while Squirrel verifies and surfaces Squirrel rejection errors
    mode = 'download';
    const rejectedCheck = controller.checkNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.isChecking()).toBe(true);
    nativeMacUpdater.emit('error', new Error('Squirrel signature mismatch'));
    expect(await rejectedCheck).toEqual({
      status: 'error',
      error: 'Squirrel signature mismatch',
    });
    expect(controller.isChecking()).toBe(false);
    expect(controller.getState()).toEqual({ status: 'idle' });

    // Manual check resolves cleanly to 'downloaded' once Squirrel emits update-downloaded
    const verifiedCheck = controller.checkNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.isChecking()).toBe(true);
    nativeMacUpdater.emit('update-downloaded');
    expect(await verifiedCheck).toEqual({ status: 'downloaded', version: '0.2.9' });
    expect(controller.isChecking()).toBe(false);
    expect(await controller.checkNow()).toEqual({ status: 'downloaded', version: '0.2.9' });
    controller.stop();

    // Unpackaged build returns unavailable cleanly
    const unpackaged = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: false,
      platformSlug: 'mac-arm64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => updater,
      onStateChange: () => {},
      onInstallFailure: () => {},
    });
    expect(await unpackaged.checkNow()).toMatchObject({ status: 'unavailable' });
  });

  it('does not wedge pendingMacVerificationInfo if Squirrel emits update-not-available before downloadPromise resolves, and backs off hourly on early native error', async () => {
    vi.useFakeTimers();
    const updater = new FakeAutoUpdater();
    const nativeMacUpdater = new FakeNativeMacUpdater();
    let checks = 0;

    updater.checkHandler = async () => {
      checks += 1;
      if (checks === 1) {
        return {
          updateInfo: { version: '0.2.9' },
          downloadPromise: Promise.resolve().then(() => {
            updater.emit('update-downloaded', { version: '0.2.9' });
            // Squirrel emits update-not-available while AppUpdater blockmap I/O is still resolving
            nativeMacUpdater.emit('update-not-available');
          }),
        };
      }
      // Second check fails early on read-only DMG mount before proxy finishes
      return {
        updateInfo: { version: '0.2.9' },
        downloadPromise: Promise.resolve().then(() => {
          const err = new Error('Read-only volume');
          nativeMacUpdater.emit('error', err);
          throw err;
        }),
      };
    };

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'mac-arm64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => updater,
      nativeMacUpdater,
      onStateChange: () => {},
      onInstallFailure: () => {},
      randomFn: () => 0.5,
    });

    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(checks).toBe(1);
    expect(controller.isChecking()).toBe(false);
    expect(controller.getState()).toEqual({ status: 'idle' });

    // Not wedged: next hourly poll fires cleanly
    await vi.advanceTimersByTimeAsync(UPDATE_POLL_INTERVAL_MS);
    expect(checks).toBe(2);
    // Early nativeMac error backs off hourly rather than 5-minute loop
    await vi.advanceTimersByTimeAsync(UPDATE_RETRY_DELAY_MS * 2);
    expect(checks).toBe(2);
    await vi.advanceTimersByTimeAsync(UPDATE_POLL_INTERVAL_MS);
    expect(checks).toBe(3);
    controller.stop();
  });

  it('recovers from stalled macOS Squirrel verification via watchdog, reports verifying on manual wait timeout, and returns unavailable on mid-check stop', async () => {
    vi.useFakeTimers();
    const updater = new FakeAutoUpdater();
    const nativeMacUpdater = new FakeNativeMacUpdater();
    let checks = 0;

    updater.checkHandler = async () => {
      checks += 1;
      return {
        updateInfo: { version: '0.2.9' },
        downloadPromise: Promise.resolve().then(() => {
          updater.emit('update-downloaded', { version: '0.2.9' });
        }),
      };
    };

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'mac-arm64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => updater,
      nativeMacUpdater,
      onStateChange: () => {},
      onInstallFailure: () => {},
      randomFn: () => 0.5,
    });

    // Manual check times out after MAC_VERIFICATION_WAIT_TIMEOUT_MS and returns 'verifying'
    const manualPromise = controller.checkNow();
    await vi.advanceTimersByTimeAsync(MAC_VERIFICATION_WAIT_TIMEOUT_MS);
    expect(await manualPromise).toEqual({ status: 'verifying', version: '0.2.9' });
    expect(controller.isChecking()).toBe(true);

    // Upper-bound watchdog clears wedged verification and re-enables checking + hourly poll
    controller.start();
    await vi.advanceTimersByTimeAsync(MAC_VERIFICATION_WATCHDOG_MS);
    expect(controller.isChecking()).toBe(false);
    expect(controller.getState()).toEqual({ status: 'idle' });

    await vi.advanceTimersByTimeAsync(UPDATE_POLL_INTERVAL_MS);
    expect(checks).toBe(2);

    // Calling stop() while manual checkNow() is waiting on verification returns 'unavailable' (not 'up-to-date')
    const stoppedCheck = controller.checkNow();
    await vi.advanceTimersByTimeAsync(0);
    controller.stop();
    expect(await stoppedCheck).toMatchObject({ status: 'unavailable' });
  });

  it('emits downloading progress states on update-available and download-progress and transitions cleanly to downloaded or back to idle on error', async () => {
    const updater = new FakeAutoUpdater();
    const states: DesktopUpdateState[] = [];
    let releaseDownload!: () => void;
    let rejectDownload!: (err: Error) => void;
    let mode: 'succeed' | 'fail' = 'succeed';

    updater.checkHandler = async () => ({
      updateInfo: { version: '0.2.23' },
      downloadPromise: new Promise<void>((res, rej) => {
        releaseDownload = res;
        rejectDownload = rej;
      }),
    });

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'win-x64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => updater,
      onStateChange: (s) => states.push(s),
      onInstallFailure: () => {},
    });

    // Flow A: update-available -> download-progress (rounded + deduplicated) -> downloaded
    const check1 = controller.checkNow();
    await flushMicrotasks();

    updater.emit('update-available', {
      version: '0.2.23',
      releaseName: 'Better Robinhood v0.2.23',
    });
    expect(controller.getState()).toEqual({
      status: 'downloading',
      version: '0.2.23',
      percent: null,
      releaseName: 'Better Robinhood v0.2.23',
      releaseUrl: 'https://github.com/donoage/better-robinhood/releases/tag/v0.2.23',
    });

    updater.emit('download-progress', { percent: 41.6 });
    updater.emit('download-progress', { percent: 42.1 }); // rounds to 42 -> deduplicated!
    updater.emit('download-progress', { percent: 150 }); // clamped to 100
    updater.emit('update-downloaded', {
      version: '0.2.23',
      releaseName: 'Better Robinhood v0.2.23',
      releaseDate: '2026-12-23T12:00:00Z',
    });
    releaseDownload();

    expect(await check1).toEqual({ status: 'downloaded', version: '0.2.23' });
    expect(states).toEqual([
      {
        status: 'downloading',
        version: '0.2.23',
        percent: null,
        releaseName: 'Better Robinhood v0.2.23',
        releaseUrl: 'https://github.com/donoage/better-robinhood/releases/tag/v0.2.23',
      },
      {
        status: 'downloading',
        version: '0.2.23',
        percent: 42,
        releaseName: 'Better Robinhood v0.2.23',
        releaseUrl: 'https://github.com/donoage/better-robinhood/releases/tag/v0.2.23',
      },
      {
        status: 'downloading',
        version: '0.2.23',
        percent: 100,
        releaseName: 'Better Robinhood v0.2.23',
        releaseUrl: 'https://github.com/donoage/better-robinhood/releases/tag/v0.2.23',
      },
      {
        status: 'downloaded',
        version: '0.2.23',
        releaseName: 'Better Robinhood v0.2.23',
        releaseDate: '2026-12-23T12:00:00Z',
        installing: false,
        error: null,
      },
    ]);

    // Flow B: download failure resets downloading -> idle and returns error from checkNow
    mode = 'fail';
    const failUpdater = new FakeAutoUpdater();
    const failStates: DesktopUpdateState[] = [];
    failUpdater.checkHandler = async () => ({
      updateInfo: { version: '0.2.24' },
      downloadPromise: new Promise<void>((res, rej) => {
        releaseDownload = res;
        rejectDownload = rej;
      }),
    });
    const failController = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'win-x64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => failUpdater,
      onStateChange: (s) => failStates.push(s),
      onInstallFailure: () => {},
    });

    const check2 = failController.checkNow();
    await flushMicrotasks();
    failUpdater.emit('update-available', { version: '0.2.24' });
    failUpdater.emit('download-progress', { percent: 15 });
    expect(mode).toBe('fail');
    rejectDownload(new Error('Network reset during download'));

    expect(await check2).toEqual({
      status: 'error',
      error: 'Network reset during download',
    });
    expect(failController.getState()).toEqual({ status: 'idle' });
    expect(failStates.map((s) => s.status)).toEqual(['downloading', 'downloading', 'idle']);
  });

  it('stays backward-compatible with minimal AutoUpdaterLike mocks that only stub update-downloaded and error', async () => {
    let downloadedListener: ((info: { version?: unknown }) => void) | null = null;
    const minimalUpdater: AutoUpdaterLike = {
      autoDownload: false,
      autoInstallOnAppQuit: false,
      requestHeaders: null,
      setFeedURL: () => {},
      checkForUpdates: async () => ({
        updateInfo: { version: '0.2.25' },
        downloadPromise: Promise.resolve().then(() => {
          downloadedListener?.({ version: '0.2.25' });
        }),
      }),
      quitAndInstall: () => {},
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === 'update-downloaded') {
          downloadedListener = listener as (info: { version?: unknown }) => void;
          return minimalUpdater;
        }
        if (event === 'error') {
          return minimalUpdater;
        }
        throw new Error(`Unsupported event: ${event}`);
      },
    };

    const controller = createDesktopUpdateController({
      config: { githubUpdateRepo: { owner: 'donoage', repo: 'better-robinhood' } },
      isPackaged: true,
      platformSlug: 'linux-x64',
      isQuitting: () => false,
      setQuitting: () => {},
      stopLocalBff: async () => {},
      loadAutoUpdater: async () => minimalUpdater,
      onStateChange: () => {},
      onInstallFailure: () => {},
    });

    expect(await controller.checkNow()).toEqual({ status: 'downloaded', version: '0.2.25' });
    expect(controller.getState()).toMatchObject({ status: 'downloaded', version: '0.2.25' });
  });

  it('keeps sandboxed preload.cts free of non-electron runtime imports and aligned with IPC channel names', () => {
    const preloadSrc = readFileSync(resolve(srcDir, 'preload.cts'), 'utf8');
    // Match runtime imports (excluding `import type`)
    const runtimeImports = [...preloadSrc.matchAll(/^\s*import\s+(?!type\b).*?from\s+['"]([^'"]+)['"]/gm)].map(
      (m) => m[1],
    );
    expect(runtimeImports).toEqual(['electron']);
    expect(preloadSrc).not.toMatch(/\brequire\s*\(/);
    expect(preloadSrc).toContain(`'${DESKTOP_UPDATE_CHANNELS.getState}'`);
    expect(preloadSrc).toContain(`'${DESKTOP_UPDATE_CHANNELS.checkNow}'`);
    expect(preloadSrc).toContain(`'${DESKTOP_UPDATE_CHANNELS.restartToInstall}'`);
    expect(preloadSrc).toContain(`'${DESKTOP_UPDATE_CHANNELS.stateChanged}'`);
  });
});
