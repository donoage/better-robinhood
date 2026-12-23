import { AbortError, defaultClock, type Clock, type TimerHandle } from '../clock.js';

export const enum RequestLane {
  URGENT_TRADING = 0,
  INTERACTIVE = 1,
  BACKGROUND = 2,
}

export class RateLimitError extends Error {
  override readonly name = 'RateLimitError';
  readonly retryAfterMs: number | null;
  readonly source: 'http_429' | 'mcp_is_error';

  constructor(message: string, opts?: { retryAfterMs?: number | null; source?: 'http_429' | 'mcp_is_error' }) {
    super(message);
    this.retryAfterMs = opts?.retryAfterMs ?? null;
    this.source = opts?.source ?? 'http_429';
  }
}

export function isRateLimitText(text: string): boolean {
  return /rate[\s_-]?limit|too many requests|\b429\b|throttl/i.test(text);
}

export function isRateLimitError(err: unknown): err is RateLimitError {
  if (err instanceof RateLimitError) return true;
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (rec['code'] === 429 || rec['status'] === 429 || rec['statusCode'] === 429) {
      return true;
    }
    if (typeof rec['message'] === 'string' && isRateLimitText(rec['message'])) {
      return true;
    }
  }
  return false;
}

export interface RateGovernorOptions {
  clock?: Clock;
  /** Steady total refill rate (req/s). Default: 3.6 (under Robinhood 4.0 ceiling with AIMD backoff on 429). */
  totalRatePerSec?: number;
  /** Max total burst capacity. Default: 6. */
  totalBurst?: number;
  /** Hard budget for Lane 2 (BACKGROUND) polling (req/s). Default: 1.6. */
  backgroundRatePerSec?: number;
  /** Max burst capacity for Lane 2 (BACKGROUND) polling. Default: 2. */
  backgroundBurst?: number;
  /** Background cooldown duration after a rate limit signal (ms). Default: 5000. */
  backgroundPauseMs?: number;
  /** Maximum duration an urgent saga lease may defer Lane 2 before auto-expiring (ms). Default: 60000. */
  urgentSagaMaxMs?: number;
  /** Retry backoff schedule for idempotent Lane 0 operations (e.g. cancel_option_order). */
  urgentRetryBackoffsMs?: number[];
  onRateLimitChange?: (pausedUntilMs: number | null) => void;
}

export interface ScheduleOptions {
  lane: RequestLane;
  /** Optional key for single-flight coalescing of identical read calls. */
  coalesceKey?: string;
  /** Only enable for strictly idempotent Lane 0 mutations like cancel_option_order. NEVER for place_option_order. */
  retryOnRateLimit?: boolean;
  signal?: AbortSignal;
}

interface TaskSubscriber<T = unknown> {
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
}

interface CoalescedEntry<T = unknown> {
  key: string;
  task: QueuedTask<T> | null;
  subscribers: Set<TaskSubscriber<T>>;
  controller: AbortController;
  settled: boolean;
}

interface QueuedTask<T = unknown> {
  id: number;
  lane: RequestLane;
  coalesceKey?: string;
  coalescedEntry?: CoalescedEntry<T>;
  retryOnRateLimit: boolean;
  signal?: AbortSignal;
  fn: (signal?: AbortSignal) => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
  cleanupAbort?: () => void;
}

class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;
  private readonly capacity: number;
  private ratePerMs: number;

  constructor(capacity: number, ratePerSec: number, nowMs: number) {
    this.capacity = capacity;
    this.tokens = capacity;
    this.ratePerMs = ratePerSec / 1000;
    this.lastRefillMs = nowMs;
  }

  private refill(nowMs: number): void {
    if (nowMs <= this.lastRefillMs) return;
    const elapsed = nowMs - this.lastRefillMs;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.ratePerMs);
    this.lastRefillMs = nowMs;
  }

  getCapacity(): number {
    return this.capacity;
  }

  getRatePerSec(): number {
    return this.ratePerMs * 1000;
  }

  setRatePerSec(ratePerSec: number, nowMs: number): void {
    this.refill(nowMs);
    this.ratePerMs = Math.max(0.1, ratePerSec) / 1000;
  }

  availableTokens(nowMs: number): number {
    this.refill(nowMs);
    return this.tokens;
  }

  msUntilAvailable(nowMs: number, minRequired = 1): number {
    this.refill(nowMs);
    if (this.tokens >= minRequired) return 0;
    const deficit = minRequired - this.tokens;
    return Math.ceil(deficit / this.ratePerMs);
  }

  tryConsume(nowMs: number, minRequired = 1): boolean {
    this.refill(nowMs);
    if (this.tokens >= minRequired) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

export interface RateGovernorMetrics {
  totalExecuted: number;
  laneExecuted: Record<RequestLane, number>;
  coalescedHits: number;
  rateLimitEvents: number;
  queueDepth: Record<RequestLane, number>;
  backgroundPausedUntilMs: number | null;
  currentTotalRatePerSec: number;
  urgentSagaDepth: number;
}

/**
 * 3-Lane Priority Rate Governor:
 * - Lane 0 (Urgent Trading) always preempts Lanes 1 & 2 and keeps running during background cooldown.
 * - Lane 1 (Interactive) consumes directly from totalBucket with a Lane-0 reserve (never starved by bgBucket).
 * - Lane 2 (Background) is additionally gated by bgBucket <= 1.6 req/s and a larger reserve.
 * - Single-flight coalescing deduplicates concurrent/queued identical read keys with per-caller abort refcounting.
 * - Detects rate limits from both HTTP 429 and MCP HTTP-200 isError payloads.
 */
export class RateGovernor {
  private readonly clock: Clock;
  private readonly totalBucket: TokenBucket;
  private readonly bgBucket: TokenBucket;
  private readonly backgroundPauseMs: number;
  private readonly urgentSagaMaxMs: number;
  private readonly urgentRetryBackoffsMs: number[];
  private readonly onRateLimitChange: ((pausedUntilMs: number | null) => void) | undefined;
  private readonly baseTotalRatePerSec: number;
  private readonly disposeController = new AbortController();

  private readonly queues: [QueuedTask[], QueuedTask[], QueuedTask[]] = [[], [], []];
  private readonly inFlightByKey = new Map<string, CoalescedEntry>();
  private readonly queuedByKey = new Map<string, QueuedTask>();

  private nextTaskId = 1;
  private backgroundPausedUntilMs: number | null = null;
  private wakeTimer: TimerHandle | null = null;
  private pumpScheduled = false;
  private disposed = false;
  private urgentSagaCount = 0;
  private urgentSagaStartedAtMs = 0;
  private currentTotalRatePerSec: number;
  private cleanCallsSinceRateLimit = 0;
  private lastRecoveryStepMs = 0;

  private totalExecuted = 0;
  private readonly laneExecuted: Record<RequestLane, number> = {
    [RequestLane.URGENT_TRADING]: 0,
    [RequestLane.INTERACTIVE]: 0,
    [RequestLane.BACKGROUND]: 0,
  };
  private coalescedHits = 0;
  private rateLimitEvents = 0;

  constructor(opts?: RateGovernorOptions) {
    this.clock = opts?.clock ?? defaultClock;
    const now = this.clock.now();
    this.baseTotalRatePerSec = opts?.totalRatePerSec ?? 3.6;
    this.currentTotalRatePerSec = this.baseTotalRatePerSec;
    this.totalBucket = new TokenBucket(opts?.totalBurst ?? 6, this.baseTotalRatePerSec, now);
    this.bgBucket = new TokenBucket(
      opts?.backgroundBurst ?? 2,
      Math.min(2.2, Math.max(0.1, opts?.backgroundRatePerSec ?? 1.6)),
      now,
    );
    this.backgroundPauseMs = opts?.backgroundPauseMs ?? 5_000;
    this.urgentSagaMaxMs = Math.max(1_000, opts?.urgentSagaMaxMs ?? 60_000);
    this.urgentRetryBackoffsMs = opts?.urgentRetryBackoffsMs ?? [250, 500, 1000];
    this.onRateLimitChange = opts?.onRateLimitChange;
  }

  private checkUrgentSagaLease(nowMs: number): boolean {
    if (this.urgentSagaCount <= 0) return false;
    if (nowMs - this.urgentSagaStartedAtMs >= this.urgentSagaMaxMs) {
      this.urgentSagaCount = 0;
      this.urgentSagaStartedAtMs = 0;
      if (
        this.queues[RequestLane.URGENT_TRADING].length > 0 ||
        this.queues[RequestLane.INTERACTIVE].length > 0 ||
        this.queues[RequestLane.BACKGROUND].length > 0
      ) {
        this.schedulePump();
      }
      return false;
    }
    return true;
  }

  /**
   * Ref-counted urgent saga guard. While count > 0, Lane 2 (BACKGROUND) dispatches are
   * deferred so background polling never steals tokens mid-chase/walk/flatten.
   * Protected by a timestamp-based safety lease (`urgentSagaMaxMs`) so a leaked saga can never
   * permanently starve Lane 2. Always balance with `endUrgentSaga()` in a `try/finally` block.
   */
  beginUrgentSaga(): void {
    if (this.disposed) return;
    this.urgentSagaCount += 1;
    this.urgentSagaStartedAtMs = this.clock.now();
  }

  endUrgentSaga(): void {
    if (this.urgentSagaCount <= 0) return;
    this.urgentSagaCount -= 1;
    if (this.urgentSagaCount === 0) {
      this.urgentSagaStartedAtMs = 0;
      if (this.wakeTimer) {
        this.wakeTimer.cancel();
        this.wakeTimer = null;
      }
      if (
        this.queues[RequestLane.URGENT_TRADING].length > 0 ||
        this.queues[RequestLane.INTERACTIVE].length > 0 ||
        this.queues[RequestLane.BACKGROUND].length > 0
      ) {
        this.schedulePump();
      }
    }
  }

  isUrgentSagaActive(): boolean {
    return this.checkUrgentSagaLease(this.clock.now());
  }

  getEffectiveTotalRatePerSec(): number {
    return this.currentTotalRatePerSec;
  }

  getRateLimitedUntilMs(): number | null {
    if (this.backgroundPausedUntilMs === null) return null;
    if (this.clock.now() >= this.backgroundPausedUntilMs) {
      this.backgroundPausedUntilMs = null;
      return null;
    }
    return this.backgroundPausedUntilMs;
  }

  getMetrics(): RateGovernorMetrics {
    this.checkUrgentSagaLease(this.clock.now());
    return {
      totalExecuted: this.totalExecuted,
      laneExecuted: { ...this.laneExecuted },
      coalescedHits: this.coalescedHits,
      rateLimitEvents: this.rateLimitEvents,
      queueDepth: {
        [RequestLane.URGENT_TRADING]: this.queues[0].length,
        [RequestLane.INTERACTIVE]: this.queues[1].length,
        [RequestLane.BACKGROUND]: this.queues[2].length,
      },
      backgroundPausedUntilMs: this.getRateLimitedUntilMs(),
      currentTotalRatePerSec: this.currentTotalRatePerSec,
      urgentSagaDepth: this.urgentSagaCount,
    };
  }

  /**
   * Notifies the governor of an external rate-limit event (HTTP 429 or MCP isError).
   * Applies AIMD backoff: first drops to <=2.5 req/s (never raising above configured base rate),
   * and on sustained rate-limit signals steps down multiplicatively to a 1.0 req/s floor.
   */
  notifyRateLimited(retryAfterMs?: number | null): void {
    this.rateLimitEvents += 1;
    const now = this.clock.now();
    const minRateFloor = Math.min(this.baseTotalRatePerSec, 1.0);
    const backoffRate =
      this.currentTotalRatePerSec > 2.5
        ? Math.min(this.baseTotalRatePerSec, 2.5)
        : Math.max(minRateFloor, Number((this.currentTotalRatePerSec * 0.75).toFixed(2)));
    if (backoffRate < this.currentTotalRatePerSec) {
      this.currentTotalRatePerSec = backoffRate;
      this.totalBucket.setRatePerSec(backoffRate, now);
    }
    this.cleanCallsSinceRateLimit = 0;
    this.lastRecoveryStepMs = now;

    const pauseDuration = Math.max(this.backgroundPauseMs, retryAfterMs ?? 0);
    const until = now + pauseDuration;
    if (this.backgroundPausedUntilMs === null || until > this.backgroundPausedUntilMs) {
      this.backgroundPausedUntilMs = until;
      if (!this.disposed) {
        this.onRateLimitChange?.(until);
      }
    }
  }

  /** Alias for `notifyRateLimited()` for callers using the short name. */
  notifyRateLimit(retryAfterMs?: number | null): void {
    this.notifyRateLimited(retryAfterMs);
  }

  private recordCleanCallForAimd(): void {
    if (this.currentTotalRatePerSec >= this.baseTotalRatePerSec) return;
    const now = this.clock.now();
    // Wait until any active rate-limit pause has elapsed before ramping back up
    if (this.backgroundPausedUntilMs !== null && now < this.backgroundPausedUntilMs) {
      return;
    }
    this.cleanCallsSinceRateLimit += 1;
    const elapsedSinceStep = now - this.lastRecoveryStepMs;
    if (this.cleanCallsSinceRateLimit >= 5 || (this.cleanCallsSinceRateLimit >= 1 && elapsedSinceStep >= 10_000)) {
      const nextRate = Math.min(
        this.baseTotalRatePerSec,
        Number((this.currentTotalRatePerSec + 0.2).toFixed(2)),
      );
      this.currentTotalRatePerSec = nextRate;
      this.totalBucket.setRatePerSec(nextRate, now);
      this.cleanCallsSinceRateLimit = 0;
      this.lastRecoveryStepMs = now;
    }
  }

  private attachCoalescedSubscriber<T>(entry: CoalescedEntry<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const sub: TaskSubscriber<T> = {
        resolve,
        reject,
        signal,
        settled: false,
      };
      if (signal) {
        const onAbort = () => {
          if (sub.settled) return;
          sub.settled = true;
          entry.subscribers.delete(sub);
          sub.reject(new AbortError('Request aborted'));
          if (entry.subscribers.size === 0 && !entry.settled) {
            entry.settled = true;
            if (entry.task) {
              this.removeQueuedTask(entry.task as QueuedTask);
              entry.task = null;
            }
            if (this.inFlightByKey.get(entry.key) === (entry as unknown as CoalescedEntry)) {
              this.inFlightByKey.delete(entry.key);
            }
            entry.controller.abort();
          }
        };
        sub.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      entry.subscribers.add(sub);
    });
  }

  private settleCoalescedEntry<T>(entry: CoalescedEntry<T>, ok: boolean, valueOrErr: unknown): void {
    if (this.inFlightByKey.get(entry.key) === (entry as unknown as CoalescedEntry)) {
      this.inFlightByKey.delete(entry.key);
    }
    if (entry.settled) return;
    entry.settled = true;
    const subs = [...entry.subscribers];
    entry.subscribers.clear();
    for (const sub of subs) {
      if (sub.settled) continue;
      sub.settled = true;
      if (sub.signal && sub.onAbort) {
        sub.signal.removeEventListener('abort', sub.onAbort);
      }
      if (ok) {
        sub.resolve(valueOrErr as T);
      } else {
        sub.reject(valueOrErr);
      }
    }
  }

  schedule<T>(opts: ScheduleOptions, fn: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error('RateGovernor has been disposed'));
    }
    if (opts.signal?.aborted) {
      return Promise.reject(new AbortError('Request aborted before scheduling'));
    }

    if (opts.coalesceKey) {
      const existingEntry = this.inFlightByKey.get(opts.coalesceKey) as CoalescedEntry<T> | undefined;
      if (existingEntry && !existingEntry.settled) {
        this.coalescedHits += 1;
        // Promote queued task priority if a higher-priority lane wants the same read key
        const queued = this.queuedByKey.get(opts.coalesceKey);
        if (queued && opts.lane < queued.lane) {
          this.promoteTask(queued, opts.lane);
        }
        return this.attachCoalescedSubscriber<T>(existingEntry, opts.signal);
      }

      const controller = new AbortController();
      const entry: CoalescedEntry<T> = {
        key: opts.coalesceKey,
        task: null,
        subscribers: new Set(),
        controller,
        settled: false,
      };
      const callerPromise = this.attachCoalescedSubscriber<T>(entry, opts.signal);

      const task: QueuedTask<T> = {
        id: this.nextTaskId++,
        lane: opts.lane,
        coalesceKey: opts.coalesceKey,
        coalescedEntry: entry,
        retryOnRateLimit: Boolean(opts.retryOnRateLimit && opts.lane === RequestLane.URGENT_TRADING),
        signal: controller.signal,
        fn,
        resolve: (value) => this.settleCoalescedEntry(entry, true, value),
        reject: (err) => this.settleCoalescedEntry(entry, false, err),
      };
      entry.task = task;
      this.inFlightByKey.set(opts.coalesceKey, entry as unknown as CoalescedEntry);
      this.queues[opts.lane].push(task as QueuedTask);
      this.queuedByKey.set(opts.coalesceKey, task as QueuedTask);
      this.schedulePump();
      return callerPromise;
    }

    const promise = new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (opts.signal && onAbort) {
          opts.signal.removeEventListener('abort', onAbort);
        }
      };
      const safeResolve = (value: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const safeReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const task: QueuedTask<T> = {
        id: this.nextTaskId++,
        lane: opts.lane,
        retryOnRateLimit: Boolean(opts.retryOnRateLimit && opts.lane === RequestLane.URGENT_TRADING),
        signal: opts.signal,
        fn,
        resolve: safeResolve,
        reject: safeReject,
        cleanupAbort: cleanup,
      };
      const onAbort = () => {
        this.removeQueuedTask(task as QueuedTask);
        safeReject(new AbortError('Request aborted while queued'));
      };
      this.queues[opts.lane].push(task as QueuedTask);
      if (opts.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    this.schedulePump();
    return promise;
  }

  private promoteTask(task: QueuedTask, newLane: RequestLane): void {
    const oldQueue = this.queues[task.lane];
    const idx = oldQueue.indexOf(task);
    if (idx >= 0) {
      oldQueue.splice(idx, 1);
      task.lane = newLane;
      this.queues[newLane].push(task);
      this.schedulePump();
    }
  }

  private removeQueuedTask(task: QueuedTask): void {
    const queue = this.queues[task.lane];
    const idx = queue.indexOf(task);
    if (idx >= 0) {
      queue.splice(idx, 1);
      if (task.coalesceKey && this.queuedByKey.get(task.coalesceKey) === task) {
        this.queuedByKey.delete(task.coalesceKey);
      }
    }
  }

  private schedulePump(): void {
    if (this.pumpScheduled || this.disposed) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  private scheduleWake(delayMs: number): void {
    if (this.disposed) return;
    if (this.wakeTimer) {
      this.wakeTimer.cancel();
      this.wakeTimer = null;
    }
    this.wakeTimer = this.clock.setTimeout(() => {
      this.wakeTimer = null;
      this.pump();
    }, Math.max(1, delayMs));
  }

  /**
   * Drops already-aborted or settled tasks at the head of a lane queue BEFORE consuming tokens.
   */
  private dropCancelledHeadTasks(lane: RequestLane): void {
    const queue = this.queues[lane];
    while (queue.length > 0) {
      const head = queue[0]!;
      const coalescedDead = Boolean(
        head.coalescedEntry &&
          (head.coalescedEntry.subscribers.size === 0 || head.coalescedEntry.settled),
      );
      if (!coalescedDead && !head.signal?.aborted) {
        return;
      }
      queue.shift();
      if (head.coalesceKey && this.queuedByKey.get(head.coalesceKey) === head) {
        this.queuedByKey.delete(head.coalesceKey);
      }
      if (head.coalescedEntry) {
        head.coalescedEntry.task = null;
      }
      if (head.signal?.aborted && !coalescedDead) {
        head.reject(new AbortError('Request aborted before execution'));
      }
    }
  }

  private pump(): void {
    if (this.disposed) return;
    const now = this.clock.now();

    if (this.backgroundPausedUntilMs !== null && now >= this.backgroundPausedUntilMs) {
      this.backgroundPausedUntilMs = null;
      this.onRateLimitChange?.(null);
    }

    // 1. Drain Lane 0 (Urgent Trading) FIRST — always preempts Lanes 1 & 2, ignores background pause
    while (this.queues[0].length > 0) {
      this.dropCancelledHeadTasks(RequestLane.URGENT_TRADING);
      if (this.queues[0].length === 0) break;
      if (!this.totalBucket.tryConsume(now)) {
        const waitMs = this.totalBucket.msUntilAvailable(now);
        this.scheduleWake(waitMs);
        return;
      }
      const task = this.queues[0].shift()!;
      this.dispatchTask(task);
    }

    // 2. Drain Lane 1 (Interactive) directly from totalBucket with a small Lane-0 reserve,
    //    never gated on bgBucket so background polling can NEVER starve interactive UI actions.
    while (this.queues[RequestLane.INTERACTIVE].length > 0) {
      this.dropCancelledHeadTasks(RequestLane.INTERACTIVE);
      if (this.queues[RequestLane.INTERACTIVE].length === 0) break;
      if (this.queues[0].length > 0) {
        this.schedulePump();
        return;
      }
      const pauseWait =
        this.backgroundPausedUntilMs !== null ? Math.max(0, this.backgroundPausedUntilMs - now) : 0;
      if (pauseWait > 0) {
        this.scheduleWake(pauseWait);
        return;
      }
      const totalCap = this.totalBucket.getCapacity();
      const baseInteractiveReserveMin = totalCap >= 6 ? 3 : totalCap >= 3 ? 2 : 1;
      const interactiveReserveMin = this.checkUrgentSagaLease(now)
        ? Math.min(4, Math.max(baseInteractiveReserveMin, totalCap - 1))
        : baseInteractiveReserveMin;
      const totalWait = this.totalBucket.msUntilAvailable(now, interactiveReserveMin);
      if (totalWait > 0) {
        this.scheduleWake(totalWait);
        return;
      }
      this.totalBucket.tryConsume(now, interactiveReserveMin);
      const task = this.queues[RequestLane.INTERACTIVE].shift()!;
      this.dispatchTask(task);
    }

    // 3. Drain Lane 2 (Background) gated by BOTH bgBucket AND a larger Lane-0/1 reserve in totalBucket.
    //    Deferred while an urgent saga is active, scheduling a wake timer for lease expiry so a leaked
    //    saga automatically resumes Lane 2 without relying on an external poll.
    while (this.queues[RequestLane.BACKGROUND].length > 0) {
      this.dropCancelledHeadTasks(RequestLane.BACKGROUND);
      if (this.queues[RequestLane.BACKGROUND].length === 0) break;
      if (this.checkUrgentSagaLease(now)) {
        this.scheduleWake(Math.max(1, this.urgentSagaMaxMs - (now - this.urgentSagaStartedAtMs)));
        return;
      }
      if (this.queues[0].length > 0 || this.queues[RequestLane.INTERACTIVE].length > 0) {
        this.schedulePump();
        return;
      }
      const pauseWait =
        this.backgroundPausedUntilMs !== null ? Math.max(0, this.backgroundPausedUntilMs - now) : 0;
      if (pauseWait > 0) {
        this.scheduleWake(pauseWait);
        return;
      }
      const bgReserveMin = this.totalBucket.getCapacity() >= 3 ? 3 : 1;
      const totalWait = this.totalBucket.msUntilAvailable(now, bgReserveMin);
      const bgWait = this.bgBucket.msUntilAvailable(now);
      if (totalWait > 0 || bgWait > 0) {
        this.scheduleWake(Math.max(totalWait, bgWait));
        return;
      }
      this.totalBucket.tryConsume(now, bgReserveMin);
      this.bgBucket.tryConsume(now);
      const task = this.queues[RequestLane.BACKGROUND].shift()!;
      this.dispatchTask(task);
    }
  }

  private dispatchTask(task: QueuedTask): void {
    if (task.coalesceKey && this.queuedByKey.get(task.coalesceKey) === task) {
      this.queuedByKey.delete(task.coalesceKey);
    }
    if (task.coalescedEntry) {
      task.coalescedEntry.task = null;
      if (task.coalescedEntry.subscribers.size === 0 || task.coalescedEntry.settled) {
        return;
      }
    }
    if (task.signal?.aborted) {
      task.reject(new AbortError('Request aborted before execution'));
      return;
    }

    this.totalExecuted += 1;
    this.laneExecuted[task.lane] += 1;

    void this.executeWithOptionalRetry(task).then(task.resolve, task.reject);
  }

  private async executeWithOptionalRetry(task: QueuedTask): Promise<unknown> {
    let attempt = 0;
    while (true) {
      try {
        const res = await task.fn(task.signal);
        this.recordCleanCallForAimd();
        return res;
      } catch (err) {
        if (isRateLimitError(err)) {
          const retryAfterMs =
            err instanceof RateLimitError
              ? err.retryAfterMs
              : err &&
                  typeof err === 'object' &&
                  typeof (err as { retryAfterMs?: unknown }).retryAfterMs === 'number'
                ? (err as { retryAfterMs: number }).retryAfterMs
                : null;
          this.notifyRateLimited(retryAfterMs);

          if (task.retryOnRateLimit && !this.disposed && attempt < this.urgentRetryBackoffsMs.length) {
            const backoff = this.urgentRetryBackoffsMs[attempt]!;
            const safeRetryAfterMs =
              retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs > 0
                ? retryAfterMs
                : 0;
            const retryDelayMs = Math.max(backoff, Math.min(2_000, safeRetryAfterMs));
            attempt += 1;
            const sleepSignal = task.signal
              ? AbortSignal.any([task.signal, this.disposeController.signal])
              : this.disposeController.signal;
            await this.clock.sleep(retryDelayMs, sleepSignal);
            if (this.disposed) {
              throw new Error('RateGovernor disposed');
            }
            // Re-consume from the token bucket so Lane 0 retries still respect AIMD pacing
            if (!this.totalBucket.tryConsume(this.clock.now())) {
              const waitMs = Math.min(
                1_000,
                Math.max(50, this.totalBucket.msUntilAvailable(this.clock.now())),
              );
              await this.clock.sleep(waitMs, sleepSignal);
              if (this.disposed) {
                throw new Error('RateGovernor disposed');
              }
              this.totalBucket.tryConsume(this.clock.now());
            }
            continue;
          }
        }
        throw err;
      }
    }
  }

  /**
   * Returns current available tokens in the global rate-limit bucket (after refilling to now).
   * Used by SMART chase walk loops to decide whether an aggressive live NBBO fetch can run
   * without starving the concurrent status check + immediate replace.
   */
  getAvailableTotalTokens(): number {
    return this.totalBucket.availableTokens(this.clock.now());
  }

  dispose(): void {
    this.disposed = true;
    this.urgentSagaCount = 0;
    this.urgentSagaStartedAtMs = 0;
    if (!this.disposeController.signal.aborted) {
      this.disposeController.abort();
    }
    if (this.wakeTimer) {
      this.wakeTimer.cancel();
      this.wakeTimer = null;
    }
    const disposeErr = new Error('RateGovernor disposed');
    for (const q of this.queues) {
      while (q.length > 0) {
        const task = q.shift()!;
        task.cleanupAbort?.();
        task.reject(disposeErr);
      }
    }
    for (const entry of [...this.inFlightByKey.values()]) {
      entry.controller.abort();
      this.settleCoalescedEntry(entry, false, disposeErr);
    }
    this.queuedByKey.clear();
    this.inFlightByKey.clear();
  }
}
