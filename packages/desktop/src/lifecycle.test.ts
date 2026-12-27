import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeJitteredDelayMs,
  createBeforeQuitHandler,
  createBffStopController,
  createWindowUrlResolver,
  focusWindowIfAlive,
  handleStartupFailure,
  type FocusableWindow,
  type StoppableChildProcess,
} from './lifecycle.js';

class FakeChildProcess extends EventEmitter implements StoppableChildProcess {
  exitCode: number | null = null;
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    return true;
  }

  emitExit(code = 0): void {
    this.exitCode = code;
    this.emit('exit', code, null);
  }
}

describe('Desktop lifecycle guards', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('focusWindowIfAlive ignores null or destroyed windows and focuses live/minimized windows', () => {
    expect(focusWindowIfAlive(null)).toBe(false);

    const destroyedWin: FocusableWindow = {
      isDestroyed: () => true,
      isMinimized: vi.fn(() => true),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
    };
    expect(focusWindowIfAlive(destroyedWin)).toBe(false);
    expect(destroyedWin.isMinimized).not.toHaveBeenCalled();
    expect(destroyedWin.restore).not.toHaveBeenCalled();
    expect(destroyedWin.show).not.toHaveBeenCalled();
    expect(destroyedWin.focus).not.toHaveBeenCalled();

    const liveMinimizedWin: FocusableWindow = {
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
    };
    expect(focusWindowIfAlive(liveMinimizedWin)).toBe(true);
    expect(liveMinimizedWin.restore).toHaveBeenCalledTimes(1);
    expect(liveMinimizedWin.show).toHaveBeenCalledTimes(1);
    expect(liveMinimizedWin.focus).toHaveBeenCalledTimes(1);
  });

  it('single-flights stopLocalBff across duplicate triggers and escalates to SIGKILL on timeout', async () => {
    vi.useFakeTimers();
    const child = new FakeChildProcess();
    let currentChild: StoppableChildProcess | null = child;
    const clearUpdateTimer = vi.fn();

    const stopLocalBff = createBffStopController({
      getChild: () => currentChild,
      clearChild: (c) => {
        if (currentChild === c) currentChild = null;
      },
      clearUpdateTimer,
      killTimeoutMs: 5_000,
    });

    const p1 = stopLocalBff();
    const p2 = stopLocalBff();
    expect(p1).toBe(p2);
    expect(child.signals).toEqual(['SIGTERM']);
    expect(child.listenerCount('exit')).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    await p1;
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(currentChild).toBeNull();
    expect(clearUpdateTimer).toHaveBeenCalledTimes(2);
  });

  it('single-flights before-quit shutdown and invokes app.quit() cleanly once stopped', async () => {
    const child = new FakeChildProcess();
    let currentChild: StoppableChildProcess | null = child;
    let isQuitting = false;
    let quitCalls = 0;

    const stopLocalBff = createBffStopController({
      getChild: () => currentChild,
      clearChild: (c) => {
        if (currentChild === c) currentChild = null;
      },
      clearUpdateTimer: () => {},
    });

    const onBeforeQuit = createBeforeQuitHandler({
      setQuitting: () => {
        isQuitting = true;
      },
      hasLiveBff: () => Boolean(currentChild && currentChild.exitCode === null),
      stopLocalBff,
      quitApp: () => {
        quitCalls += 1;
        // Simulate Electron re-firing before-quit when app.quit() is called
        onBeforeQuit(reentrantEvent);
      },
    });

    const firstEvent = { preventDefault: vi.fn() };
    const secondEvent = { preventDefault: vi.fn() };
    const reentrantEvent = { preventDefault: vi.fn() };

    onBeforeQuit(firstEvent);
    onBeforeQuit(secondEvent);
    expect(isQuitting).toBe(true);
    expect(firstEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(secondEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(child.signals).toEqual(['SIGTERM']);
    expect(child.listenerCount('exit')).toBe(1);
    expect(quitCalls).toBe(0);

    child.emitExit(0);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(currentChild).toBeNull();
    expect(quitCalls).toBe(1);
    // Re-entrant before-quit must NOT preventDefault so Electron finishes quitting cleanly
    expect(reentrantEvent.preventDefault).not.toHaveBeenCalled();
  });

  it('terminates wedged BFF child BEFORE showing the blocking startup error dialog', async () => {
    const events: string[] = [];
    let quitting = false;

    await handleStartupFailure({
      err: new Error('Timed out waiting for local BFF startup'),
      isQuitting: () => quitting,
      stopLocalBff: async () => {
        events.push('stopLocalBff:start');
        await Promise.resolve();
        events.push('stopLocalBff:done');
      },
      showErrorBox: (title, content) => {
        events.push(`showErrorBox:${title}:${content}`);
      },
      exitApp: (code) => {
        events.push(`exitApp:${code}`);
      },
    });

    expect(events).toEqual([
      'stopLocalBff:start',
      'stopLocalBff:done',
      'showErrorBox:Better Robinhood failed to start:Timed out waiting for local BFF startup',
      'exitApp:1',
    ]);

    // If user quits while stopLocalBff is running, skip the modal and exit(1)
    const suppressedEvents: string[] = [];
    await handleStartupFailure({
      err: new Error('Timed out'),
      isQuitting: () => quitting,
      stopLocalBff: async () => {
        suppressedEvents.push('stopLocalBff');
        quitting = true;
      },
      showErrorBox: () => suppressedEvents.push('showErrorBox'),
      exitApp: () => suppressedEvents.push('exitApp'),
    });
    expect(suppressedEvents).toEqual(['stopLocalBff']);
  });

  it('computes bounded symmetrical jitter for auto-updater polling intervals', () => {
    expect(computeJitteredDelayMs(10_000, 0.2, () => 0)).toBe(8_000);
    expect(computeJitteredDelayMs(10_000, 0.2, () => 0.5)).toBe(10_000);
    expect(computeJitteredDelayMs(10_000, 0.2, () => 1)).toBe(12_000);
    // Clamps extreme inputs safely
    expect(computeJitteredDelayMs(0, 0.2, () => 0)).toBe(1);
    expect(computeJitteredDelayMs(10_000, 0.9, () => 0)).toBe(5_000);
  });

  it('uses single-use bootstrapUrl only once and loads base url on subsequent window recreations', () => {
    const resolver = createWindowUrlResolver();
    const ready = {
      url: 'http://127.0.0.1:41973/',
      bootstrapUrl: 'http://127.0.0.1:41973/?boot=one-time-secret',
    };

    expect(resolver.nextUrl(ready)).toBe(ready.bootstrapUrl);
    expect(resolver.nextUrl(ready)).toBe(ready.url);
    expect(resolver.nextUrl(ready)).toBe(ready.url);

    resolver.reset();
    expect(resolver.nextUrl(ready)).toBe(ready.bootstrapUrl);
    expect(resolver.nextUrl(ready)).toBe(ready.url);
  });
});
