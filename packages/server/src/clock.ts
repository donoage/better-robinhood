export interface TimerHandle {
  cancel(): void;
}

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  setInterval(fn: () => void, ms: number): TimerHandle;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new AbortError('Aborted'));
    }
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        globalThis.clearTimeout(timer);
        reject(new AbortError('Aborted'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = globalThis.setTimeout(fn, Math.max(0, ms));
    return {
      cancel: () => globalThis.clearTimeout(id),
    };
  }

  setInterval(fn: () => void, ms: number): TimerHandle {
    const id = globalThis.setInterval(fn, Math.max(1, ms));
    return {
      cancel: () => globalThis.clearInterval(id),
    };
  }
}

export class AbortError extends Error {
  override readonly name = 'AbortError';
  constructor(message = 'Operation aborted') {
    super(message);
  }
}

interface ScheduledTask {
  id: number;
  dueAt: number;
  intervalMs: number | null;
  fn: () => void;
  cancelled: boolean;
}

/**
 * Deterministic virtual clock for unit/integration tests with zero real-time sleeps.
 */
export class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private tasks: ScheduledTask[] = [];

  constructor(initialMs = 1_776_000_000_000) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  setNow(ms: number): void {
    this.currentMs = ms;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const task: ScheduledTask = {
      id: this.nextId++,
      dueAt: this.currentMs + Math.max(0, ms),
      intervalMs: null,
      fn,
      cancelled: false,
    };
    this.tasks.push(task);
    return {
      cancel: () => {
        task.cancelled = true;
      },
    };
  }

  setInterval(fn: () => void, ms: number): TimerHandle {
    const step = Math.max(1, ms);
    const task: ScheduledTask = {
      id: this.nextId++,
      dueAt: this.currentMs + step,
      intervalMs: step,
      fn,
      cancelled: false,
    };
    this.tasks.push(task);
    return {
      cancel: () => {
        task.cancelled = true;
      },
    };
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new AbortError('Aborted'));
    }
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const handle = this.setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        handle.cancel();
        reject(new AbortError('Aborted'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  private async flushMicrotasks(rounds = 8): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  /**
   * Advances virtual time by `ms`, executing all due timers in chronological order
   * and flushing multi-hop async microtasks between steps.
   */
  async advance(ms: number): Promise<void> {
    const targetMs = this.currentMs + Math.max(0, ms);
    await this.flushMicrotasks();
    while (true) {
      this.tasks = this.tasks.filter((t) => !t.cancelled);
      this.tasks.sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
      const next = this.tasks[0];
      if (!next || next.dueAt > targetMs) {
        break;
      }
      this.currentMs = next.dueAt;
      if (next.intervalMs !== null) {
        next.dueAt += next.intervalMs;
      } else {
        this.tasks.shift();
      }
      if (!next.cancelled) {
        next.fn();
      }
      await this.flushMicrotasks();
    }
    this.currentMs = targetMs;
    await this.flushMicrotasks();
  }

  pendingCount(): number {
    return this.tasks.filter((t) => !t.cancelled).length;
  }
}

export const defaultClock: Clock = new SystemClock();
