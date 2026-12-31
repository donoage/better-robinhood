import {
  AuditEventSchema,
  CandleBarSchema,
  ChainSnapshotSchema,
  CockpitSnapshotSchema,
  EquityPriceBookSnapshotSchema,
  GexProfileResponseSchema,
  GuardEvaluationSchema,
  PriceTriggerSchema,
  SystemUpdateStatusSchema,
  type AuditEvent,
  type CandleBar,
  type ChainSnapshot,
  type CockpitSnapshot,
  type CreatePriceTriggerRequest,
  type EquityBrokerOrder,
  type EquityFlattenRequest,
  type EquityOrderIntentInput,
  type EquityOrderSubmitRequest,
  type EquityOrderWalkRequest,
  type EquityPriceBookSnapshot,
  type GexProfileResponse,
  type GuardEvaluation,
  type LocalOrderRecord,
  type MultiLegOrderSubmitRequestInput,
  type OptionContractQuote,
  type OrderFlattenRequest,
  type OrderSubmitRequest,
  type OrderWalkRequest,
  type PriceTrigger,
  type RiskPolicy,
  type SingleLegOrderIntent,
  type SystemUpdateStatus,
  type WsServerMessage,
  type BrokerOrder,
} from '@better-robinhood/shared';
import type {
  ChartBounds,
  ChartInterval,
  ChartsCandlesResponse,
} from '../lib/chartsAndAnalytics';

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;
  public readonly details?: unknown;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface SessionInitResult {
  authenticated: boolean;
  csrfToken: string | null;
  /** True when the server has RH_ACCESS_TOKEN configured (show the unlock form). */
  accessTokenEnabled?: boolean;
  bootstrappedFromHash: boolean;
  snapshot?: CockpitSnapshot;
}

const VALID_TOAST_LEVELS = new Set(['info', 'success', 'warning', 'error']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Fast, type-safe top-level discriminant + required-field guard for trusted same-origin
 * Cockpit WS server frames. Avoids running ~3,000–6,000 recursive Zod checks per SNAPSHOT
 * on the main thread while still rejecting malformed frames cleanly.
 */
export function parseWsServerMessageFast(raw: unknown): WsServerMessage | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;

  switch (raw.type) {
    case 'SNAPSHOT': {
      const d = raw.data;
      if (
        !isRecord(d) ||
        typeof d.serverNowMs !== 'number' ||
        !Array.isArray(d.accounts) ||
        !Array.isArray(d.brokerOrders) ||
        !Array.isArray(d.optionPositions) ||
        !Array.isArray(d.localOrders) ||
        !isRecord(d.policy)
      ) {
        return null;
      }
      return raw as WsServerMessage;
    }
    case 'QUOTE_DELTA': {
      const d = raw.data;
      if (
        !isRecord(d) ||
        typeof d.serverNowMs !== 'number' ||
        !Array.isArray(d.optionQuotes) ||
        !isRecord(d.underlyingQuotes)
      ) {
        return null;
      }
      return raw as WsServerMessage;
    }
    case 'ORDER_STATE_DELTA': {
      const d = raw.data;
      if (
        !isRecord(d) ||
        typeof d.serverNowMs !== 'number' ||
        (d.activeAccountNumber !== null && typeof d.activeAccountNumber !== 'string') ||
        !Array.isArray(d.brokerOrders) ||
        !Array.isArray(d.optionPositions)
      ) {
        return null;
      }
      return raw as WsServerMessage;
    }
    case 'ORDER_UPDATE': {
      const d = raw.data;
      if (
        !isRecord(d) ||
        typeof d.id !== 'string' ||
        typeof d.state !== 'string' ||
        typeof d.optionId !== 'string' ||
        typeof d.contractLabel !== 'string'
      ) {
        return null;
      }
      return raw as WsServerMessage;
    }
    case 'TOAST': {
      const d = raw.data;
      if (
        !isRecord(d) ||
        typeof d.id !== 'string' ||
        typeof d.title !== 'string' ||
        typeof d.level !== 'string' ||
        !VALID_TOAST_LEVELS.has(d.level)
      ) {
        return null;
      }
      return raw as WsServerMessage;
    }
    case 'HEARTBEAT': {
      if (typeof raw.serverNowMs !== 'number') return null;
      return raw as WsServerMessage;
    }
    default:
      return null;
  }
}

/** Exceeds 2× the server's 15s HEARTBEAT cadence; shared with useCockpitWebSocket watchdog. */
export const WS_HEARTBEAT_STALE_MS = 35_000;

export class CockpitApiClient {
  private static readonly WARM_QUOTE_THROTTLE_MS = 500;
  private static readonly WARM_QUOTE_HOVER_COOLDOWN_MS = 150;
  private static readonly WARM_QUOTE_MAX_ENTRIES = 128;
  private static readonly FAST_REQUEST_TIMEOUT_MS = 10_000;
  private static readonly SLOW_REQUEST_TIMEOUT_MS = 25_000;

  private static resolveRequestTimeoutMs(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    explicitTimeoutMs?: number,
  ): number {
    if (explicitTimeoutMs !== undefined && explicitTimeoutMs > 0) {
      return explicitTimeoutMs;
    }
    if (
      method !== 'GET' ||
      path.startsWith('/api/v1/chain') ||
      path.startsWith('/api/v1/charts') ||
      path.startsWith('/api/v1/refresh') ||
      path.startsWith('/api/v1/orders') ||
      path.startsWith('/api/v1/account') ||
      path.startsWith('/api/v1/auth')
    ) {
      return CockpitApiClient.SLOW_REQUEST_TIMEOUT_MS;
    }
    return CockpitApiClient.FAST_REQUEST_TIMEOUT_MS;
  }

  private static composeTimeoutSignal(
    callerSignal: AbortSignal | undefined,
    timeoutMs: number,
  ): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
    }, timeoutMs);
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timer);
        controller.abort(callerSignal.reason);
      } else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
      },
    };
  }

  private csrfToken: string | null = null;
  private initSessionPromise: Promise<SessionInitResult> | null = null;
  private csrfRefreshPromise: Promise<SessionInitResult | null> | null = null;
  private readonly warmQuoteHoverLastMs = new Map<string, number>();
  private readonly warmQuoteIntentLastMs = new Map<string, number>();
  private lastHoverWarmMs = 0;

  public getCsrfToken(): string | null {
    return this.csrfToken;
  }

  private refreshCsrfSingleFlight(): Promise<SessionInitResult | null> {
    if (!this.csrfRefreshPromise) {
      this.csrfRefreshPromise = this.initSession()
        .catch(() => null)
        .finally(() => {
          this.csrfRefreshPromise = null;
        });
    }
    return this.csrfRefreshPromise;
  }

  private async request<T>(
    path: string,
    options: {
      method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      body?: unknown;
      signal?: AbortSignal;
      keepalive?: boolean;
      retriedCsrf?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (method !== 'GET' && this.csrfToken) {
      headers['X-CSRF-Token'] = this.csrfToken;
    }

    const timeoutMs = CockpitApiClient.resolveRequestTimeoutMs(path, method, options.timeoutMs);
    const { signal: effectiveSignal, cleanup } = CockpitApiClient.composeTimeoutSignal(
      options.signal,
      timeoutMs,
    );

    let res: Response;
    let data: unknown;
    try {
      res = await fetch(path, {
        method,
        credentials: 'include',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: effectiveSignal,
        keepalive: options.keepalive,
      });

      const contentType = res.headers.get('content-type') ?? '';
      const isJson = contentType.includes('application/json');
      data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '');
    } finally {
      cleanup();
    }

    if (!res.ok) {
      const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
      const msg =
        (obj && typeof obj.error === 'string' && obj.error) ||
        (obj && typeof obj.message === 'string' && obj.message) ||
        (typeof data === 'string' && data.trim()) ||
        `Request failed (${res.status})`;
      const code = obj && typeof obj.code === 'string' ? obj.code : undefined;

      // Finding #8: If two tabs raced on session cookie after restart, refresh CSRF once (single-flight) and retry!
      if (
        res.status === 403 &&
        code === 'INVALID_CSRF' &&
        method !== 'GET' &&
        !options.retriedCsrf &&
        path !== '/api/v1/session' &&
        path !== '/api/v1/bootstrap'
      ) {
        const refreshed = await this.refreshCsrfSingleFlight();
        if (refreshed?.authenticated && this.csrfToken) {
          return this.request<T>(path, { ...options, retriedCsrf: true });
        }
      }

      throw new ApiError(msg, res.status, code, data);
    }

    return data as T;
  }

  /**
   * Reload-safe, single-flight bootstrap:
   * 1. Coalesces concurrent calls (e.g. React StrictMode double-mount on `#code=...`)
   * 2. Inspects window.location.hash for `#code=...`
   * 3. Immediately strips hash via history.replaceState before calling POST /api/v1/bootstrap
   * 4. Otherwise calls GET /api/v1/session
   */
  public initSession(): Promise<SessionInitResult> {
    if (!this.initSessionPromise) {
      this.initSessionPromise = this.initSessionInternal().finally(() => {
        this.initSessionPromise = null;
      });
    }
    return this.initSessionPromise;
  }

  private async initSessionInternal(): Promise<SessionInitResult> {
    let hashCode: string | null = null;
    if (typeof window !== 'undefined' && window.location.hash) {
      const rawHash = window.location.hash.startsWith('#')
        ? window.location.hash.slice(1)
        : window.location.hash;
      const params = new URLSearchParams(rawHash);
      const code = params.get('code');
      if (code && code.trim().length > 0) {
        hashCode = code.trim();
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    }

    if (hashCode) {
      try {
        const data = await this.request<Record<string, unknown>>('/api/v1/bootstrap', {
          method: 'POST',
          body: { code: hashCode },
        });
        const token = typeof data?.csrfToken === 'string' ? data.csrfToken : null;
        this.csrfToken = token;
        const parsedSnap = data?.snapshot ? CockpitSnapshotSchema.safeParse(data.snapshot) : null;
        return {
          authenticated: true,
          csrfToken: token,
          accessTokenEnabled: typeof data?.accessTokenEnabled === 'boolean' ? data.accessTokenEnabled : undefined,
          bootstrappedFromHash: true,
          snapshot: parsedSnap?.success ? parsedSnap.data : undefined,
        };
      } catch (err) {
        // Fall through to GET /api/v1/session when an old/expired #code bookmark returns 401
        if (!(err instanceof ApiError && err.status === 401)) {
          throw err;
        }
      }
    }

    const data = await this.request<Record<string, unknown>>('/api/v1/session', {
      method: 'GET',
    });
    const token = typeof data?.csrfToken === 'string' ? data.csrfToken : null;
    this.csrfToken = token;
    const authenticated = Boolean(data?.authenticated ?? data?.ok ?? token);
    const parsedSnap = data?.snapshot ? CockpitSnapshotSchema.safeParse(data.snapshot) : null;
    return {
      authenticated,
      csrfToken: token,
      accessTokenEnabled: typeof data?.accessTokenEnabled === 'boolean' ? data.accessTokenEnabled : undefined,
      bootstrappedFromHash: false,
      snapshot: parsedSnap?.success ? parsedSnap.data : undefined,
    };
  }

  public async refreshSession(): Promise<{
    authenticated: boolean;
    csrfToken: string | null;
    accessTokenEnabled?: boolean;
  }> {
    const data = await this.request<Record<string, unknown>>('/api/v1/session', {
      method: 'GET',
    });
    const token = typeof data?.csrfToken === 'string' ? data.csrfToken : null;
    this.csrfToken = token ?? null;
    const authenticated = Boolean(data?.authenticated ?? data?.ok ?? token);
    return {
      authenticated,
      csrfToken: token,
      accessTokenEnabled: typeof data?.accessTokenEnabled === 'boolean' ? data.accessTokenEnabled : undefined,
    };
  }

  public async getSnapshot(): Promise<CockpitSnapshot> {
    const raw = await this.request<unknown>('/api/v1/snapshot');
    const obj = raw && typeof raw === 'object' && 'snapshot' in raw ? (raw as { snapshot: unknown }).snapshot : raw;
    return CockpitSnapshotSchema.parse(obj);
  }

  public async refreshNow(): Promise<CockpitSnapshot | null> {
    const raw = await this.request<unknown>('/api/v1/refresh', { method: 'POST', body: {} });
    const candidate =
      raw && typeof raw === 'object' && 'snapshot' in raw ? (raw as { snapshot: unknown }).snapshot : raw;
    const parsed = CockpitSnapshotSchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
  }

  public async startOAuth(): Promise<{ authUrl?: string; ok?: boolean }> {
    return this.request<{ authUrl?: string; ok?: boolean }>('/api/v1/oauth/start', {
      method: 'POST',
      body: {},
    });
  }

  public async completeOAuthCallback(
    callbackUrl: string,
  ): Promise<{ ok: boolean; transportState?: string }> {
    return this.request<{ ok: boolean; transportState?: string }>('/api/v1/oauth/complete', {
      method: 'POST',
      body: { callbackUrl: callbackUrl.trim() },
    });
  }

  public async unlockWithAccessToken(code: string): Promise<SessionInitResult> {
    const data = await this.request<Record<string, unknown>>('/api/v1/bootstrap', {
      method: 'POST',
      body: { code: code.trim() },
    });
    const token = typeof data?.csrfToken === 'string' ? data.csrfToken : null;
    this.csrfToken = token;
    const parsedSnap = data?.snapshot ? CockpitSnapshotSchema.safeParse(data.snapshot) : null;
    return {
      authenticated: true,
      csrfToken: token,
      accessTokenEnabled: typeof data?.accessTokenEnabled === 'boolean' ? data.accessTokenEnabled : undefined,
      bootstrappedFromHash: false,
      snapshot: parsedSnap?.success ? parsedSnap.data : undefined,
    };
  }

  public async selectAccount(accountNumber: string): Promise<CockpitSnapshot | null> {
    const raw = await this.request<unknown>('/api/v1/account/select', {
      method: 'POST',
      body: { accountNumber },
    });
    const candidate =
      raw && typeof raw === 'object' && 'snapshot' in raw
        ? (raw as { snapshot: unknown }).snapshot
        : null;
    if (!candidate) return null;
    const parsed = CockpitSnapshotSchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
  }

  public async selectChain(
    params: {
      symbol: string;
      expiration?: string;
      strikeRadius?: number;
      settlement?: 'pm' | 'am';
      previewOnly?: boolean;
      minExpirationAfter?: string;
    },
    signal?: AbortSignal,
  ): Promise<ChainSnapshot | null> {
    const body: {
      symbol: string;
      expiration?: string;
      strikeRadius?: number;
      settlement?: 'pm' | 'am';
      previewOnly?: boolean;
      minExpirationAfter?: string;
    } = {
      symbol: params.symbol.trim().toUpperCase(),
    };
    if (params.expiration) body.expiration = params.expiration;
    if (params.strikeRadius !== undefined) {
      body.strikeRadius = Math.max(1, Math.min(60, Math.trunc(params.strikeRadius)));
    }
    if (params.settlement) body.settlement = params.settlement;
    if (params.previewOnly) body.previewOnly = true;
    if (params.minExpirationAfter) body.minExpirationAfter = params.minExpirationAfter;
    const res = await this.request<{ ok?: boolean; activeChain?: unknown }>(
      '/api/v1/chain/select',
      {
        method: 'POST',
        body,
        signal,
      },
    );
    if (!res?.activeChain) return null;
    const parsed = ChainSnapshotSchema.safeParse(res.activeChain);
    return parsed.success ? parsed.data : (res.activeChain as ChainSnapshot);
  }

  public async addWatchlistSymbol(
    symbol: string,
  ): Promise<{ ok: boolean; symbol: string; watchlistSymbols: string[] }> {
    return this.request<{ ok: boolean; symbol: string; watchlistSymbols: string[] }>(
      '/api/v1/watchlist/symbols',
      {
        method: 'POST',
        body: { symbol: symbol.trim().toUpperCase() },
      },
    );
  }

  public async removeWatchlistSymbol(
    symbol: string,
  ): Promise<{ ok: boolean; symbol: string; watchlistSymbols: string[] }> {
    return this.request<{ ok: boolean; symbol: string; watchlistSymbols: string[] }>(
      `/api/v1/watchlist/symbols/${encodeURIComponent(symbol.trim().toUpperCase())}`,
      {
        method: 'DELETE',
      },
    );
  }

  public async focusQuotes(
    optionIds: readonly string[],
  ): Promise<{ ok: boolean; optionId: string | null; optionIds: string[] }> {
    const cleanIds = Array.from(
      new Set(optionIds.map((id) => id.trim()).filter((id) => id.length > 0)),
    );
    const primaryId = cleanIds[0] ?? null;
    try {
      const res = await this.request<{
        ok?: boolean;
        optionId?: string | null;
        optionIds?: string[];
      }>('/api/v1/quotes/focus', {
        method: 'POST',
        body: { optionId: primaryId, optionIds: cleanIds },
      });
      return {
        ok: Boolean(res?.ok ?? true),
        optionId: res?.optionId ?? primaryId,
        optionIds: res?.optionIds ?? cleanIds,
      };
    } catch {
      return { ok: false, optionId: primaryId, optionIds: cleanIds };
    }
  }

  public async focusQuote(
    optionId: string | null,
  ): Promise<{ ok: boolean; optionId: string | null }> {
    const res = await this.focusQuotes(optionId ? [optionId] : []);
    return { ok: res.ok, optionId: res.optionId };
  }

  public async warmQuote(
    optionId: string,
    opts?: { force?: boolean; source?: 'hover' | 'intent' },
  ): Promise<{ ok: boolean; quote: OptionContractQuote | null }> {
    const trimmed = optionId.trim();
    if (!trimmed) {
      return { ok: false, quote: null };
    }
    const now = Date.now();
    const source = opts?.source;
    const isHover = source === 'hover';
    const throttleMap = isHover ? this.warmQuoteHoverLastMs : this.warmQuoteIntentLastMs;
    if (!opts?.force) {
      const lastMs = throttleMap.get(trimmed);
      if (lastMs !== undefined && now - lastMs < CockpitApiClient.WARM_QUOTE_THROTTLE_MS) {
        return { ok: true, quote: null };
      }
      if (
        isHover &&
        now - this.lastHoverWarmMs < CockpitApiClient.WARM_QUOTE_HOVER_COOLDOWN_MS
      ) {
        return { ok: true, quote: null };
      }
    }
    throttleMap.set(trimmed, now);
    if (isHover) {
      this.lastHoverWarmMs = now;
    }
    if (throttleMap.size > CockpitApiClient.WARM_QUOTE_MAX_ENTRIES) {
      for (const [key, ts] of throttleMap.entries()) {
        if (now - ts >= CockpitApiClient.WARM_QUOTE_THROTTLE_MS) {
          throttleMap.delete(key);
        }
      }
      while (throttleMap.size > CockpitApiClient.WARM_QUOTE_MAX_ENTRIES) {
        const oldestKey = throttleMap.keys().next().value;
        if (oldestKey === undefined) break;
        throttleMap.delete(oldestKey);
      }
    }
    try {
      const res = await this.request<{ ok?: boolean; quote?: OptionContractQuote | null }>(
        '/api/v1/quotes/warm',
        {
          method: 'POST',
          body: source ? { optionId: trimmed, source } : { optionId: trimmed },
        },
      );
      return {
        ok: Boolean(res?.ok ?? true),
        quote: res?.quote ?? null,
      };
    } catch {
      return { ok: false, quote: null };
    }
  }

  public async getChartCandles(
    symbols: string[],
    interval: ChartInterval,
    bounds: ChartBounds = 'regular',
    signal?: AbortSignal,
  ): Promise<ChartsCandlesResponse> {
    const uniqueSymbols = Array.from(
      new Set(
        symbols
          .map((s) => s.trim().toUpperCase().replace(/[^A-Z0-9.\-^]/g, '').slice(0, 12))
          .filter((s) => s.length > 0),
      ),
    );
    if (uniqueSymbols.length === 0) {
      return { ok: true, interval, bounds, charts: {} };
    }
    const query = new URLSearchParams();
    query.set('symbols', uniqueSymbols.join(','));
    query.set('interval', interval);
    query.set('bounds', bounds);
    return this.request<ChartsCandlesResponse>(`/api/v1/charts/candles?${query.toString()}`, {
      method: 'GET',
      signal,
    });
  }

  public async getEquityPriceBook(
    symbol: string,
    signal?: AbortSignal,
  ): Promise<EquityPriceBookSnapshot | null> {
    const upper = symbol.trim().toUpperCase();
    if (!upper) return null;
    const query = new URLSearchParams({ symbol: upper });
    const res = await this.request<{ ok?: boolean; book?: unknown }>(
      `/api/v1/market/l2?${query.toString()}`,
      {
        method: 'GET',
        signal,
      },
    );
    if (!res?.book) return null;
    const parsed = EquityPriceBookSnapshotSchema.safeParse(res.book);
    return parsed.success ? parsed.data : null;
  }

  public async getGexProfile(
    symbol: string,
    opts?: { expirations?: number; strikeRadius?: number; signal?: AbortSignal },
  ): Promise<GexProfileResponse | null> {
    const upper = symbol.trim().toUpperCase();
    if (!upper) return null;
    const query = new URLSearchParams({ symbol: upper });
    if (opts?.expirations != null) query.set('expirations', String(opts.expirations));
    if (opts?.strikeRadius != null) query.set('strikeRadius', String(opts.strikeRadius));
    const res = await this.request<unknown>(`/api/v1/charts/gex-profile?${query.toString()}`, {
      method: 'GET',
      signal: opts?.signal,
    });
    const parsed = GexProfileResponseSchema.safeParse(res);
    return parsed.success ? parsed.data : null;
  }

  public async getSystemUpdateStatus(
    opts?: { force?: boolean; signal?: AbortSignal },
  ): Promise<SystemUpdateStatus | null> {
    const suffix = opts?.force ? '?force=1' : '';
    const res = await this.request<unknown>(`/api/v1/system/update-status${suffix}`, {
      method: 'GET',
      signal: opts?.signal,
    });
    const parsed = SystemUpdateStatusSchema.safeParse(res);
    return parsed.success ? parsed.data : null;
  }

  public async getOptionCandles(
    optionId: string,
    interval: ChartInterval | string = '5minute',
    bounds: ChartBounds = 'regular',
    signal?: AbortSignal,
  ): Promise<{ ok: true; optionId: string; interval: string; bounds: ChartBounds; bars: CandleBar[] }> {
    const trimmed = optionId.trim();
    if (!trimmed) {
      return { ok: true, optionId: '', interval: String(interval), bounds, bars: [] };
    }
    const query = new URLSearchParams();
    query.set('optionId', trimmed);
    query.set('interval', String(interval));
    query.set('bounds', bounds);
    const res = await this.request<{
      ok?: boolean;
      optionId?: string;
      interval?: string;
      bounds?: ChartBounds;
      bars?: unknown[];
    }>(`/api/v1/charts/option-candles?${query.toString()}`, {
      method: 'GET',
      signal,
    });
    const rawBars = Array.isArray(res?.bars) ? res.bars : [];
    const bars: CandleBar[] = [];
    for (const item of rawBars) {
      const parsed = CandleBarSchema.safeParse(item);
      if (parsed.success) bars.push(parsed.data);
    }
    return {
      ok: true,
      optionId: res?.optionId ?? trimmed,
      interval: res?.interval ?? String(interval),
      bounds: res?.bounds ?? bounds,
      bars,
    };
  }

  public async starOption(
    optionId: string,
    positionType?: 'long' | 'short',
  ): Promise<{ ok: boolean; optionId: string; optionWatchlistIds: string[] }> {
    const res = await this.request<{
      ok?: boolean;
      optionId?: string;
      optionWatchlistIds?: string[];
    }>('/api/v1/watchlist/option', {
      method: 'POST',
      body: {
        optionId,
        ...(positionType ? { positionType } : {}),
      },
    });
    return {
      ok: Boolean(res?.ok ?? true),
      optionId: res?.optionId ?? optionId,
      optionWatchlistIds: Array.isArray(res?.optionWatchlistIds) ? res.optionWatchlistIds : [],
    };
  }

  public async unstarOption(
    optionId: string,
    positionType?: 'long' | 'short',
  ): Promise<{ ok: boolean; optionId: string; optionWatchlistIds: string[] }> {
    const query = positionType ? `?positionType=${encodeURIComponent(positionType)}` : '';
    const res = await this.request<{
      ok?: boolean;
      optionId?: string;
      optionWatchlistIds?: string[];
    }>(`/api/v1/watchlist/option/${encodeURIComponent(optionId)}${query}`, {
      method: 'DELETE',
    });
    return {
      ok: Boolean(res?.ok ?? true),
      optionId: res?.optionId ?? optionId,
      optionWatchlistIds: Array.isArray(res?.optionWatchlistIds) ? res.optionWatchlistIds : [],
    };
  }

  public async updatePolicy(patch: Partial<RiskPolicy>): Promise<void> {
    await this.request('/api/v1/policy', {
      method: 'PATCH',
      body: patch,
    });
  }

  public async getPreferences(): Promise<{
    ok: boolean;
    storage?: string;
    preferences: Record<string, unknown>;
  }> {
    const res = await this.request<{
      ok?: boolean;
      storage?: string;
      preferences?: Record<string, unknown>;
    }>('/api/v1/preferences', {
      method: 'GET',
    });
    const preferences =
      res?.preferences && typeof res.preferences === 'object' && !Array.isArray(res.preferences)
        ? res.preferences
        : {};
    return {
      ok: Boolean(res?.ok ?? true),
      storage: typeof res?.storage === 'string' ? res.storage : undefined,
      preferences,
    };
  }

  public async patchPreferences(
    patch: Record<string, unknown>,
    opts?: { keepalive?: boolean },
  ): Promise<{
    ok: boolean;
    storage?: string;
    preferences: Record<string, unknown>;
  }> {
    const res = await this.request<{
      ok?: boolean;
      storage?: string;
      preferences?: Record<string, unknown>;
    }>('/api/v1/preferences', {
      method: 'PATCH',
      body: patch,
      keepalive: opts?.keepalive,
    });
    const preferences =
      res?.preferences && typeof res.preferences === 'object' && !Array.isArray(res.preferences)
        ? res.preferences
        : {};
    return {
      ok: Boolean(res?.ok ?? true),
      storage: typeof res?.storage === 'string' ? res.storage : undefined,
      preferences,
    };
  }

  public patchPreferencesKeepalive(patch: Record<string, unknown>): void {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (this.csrfToken) {
      headers['X-CSRF-Token'] = this.csrfToken;
    }
    void fetch('/api/v1/preferences', {
      method: 'PATCH',
      credentials: 'include',
      headers,
      body: JSON.stringify(patch),
      keepalive: true,
    }).catch(() => {
      // Best-effort unload flush
    });
  }

  public async previewOrder(
    intent: SingleLegOrderIntent,
    signal?: AbortSignal,
  ): Promise<GuardEvaluation> {
    const raw = await this.request<unknown>('/api/v1/orders/preview', {
      method: 'POST',
      body: intent,
      signal,
    });
    const candidate =
      raw && typeof raw === 'object' && 'evaluation' in raw
        ? (raw as { evaluation: unknown }).evaluation
        : raw;
    return GuardEvaluationSchema.parse(candidate);
  }

  public async submitOrder(req: OrderSubmitRequest): Promise<{
    order?: LocalOrderRecord;
    evaluation?: GuardEvaluation;
    ok?: boolean;
  }> {
    return this.request('/api/v1/orders', {
      method: 'POST',
      body: req,
    });
  }

  public async submitMultiLegOrder(req: MultiLegOrderSubmitRequestInput): Promise<{
    ok?: boolean;
    error?: string;
    message?: string;
    order?: LocalOrderRecord;
    brokerOrder?: BrokerOrder | null;
    idempotentReplay?: boolean;
    evaluation?: GuardEvaluation;
  }> {
    return this.request('/api/v1/orders/multi-leg', {
      method: 'POST',
      body: req,
    });
  }

  public async walkOrder(req: OrderWalkRequest): Promise<{
    ok?: boolean;
    sagaId?: string;
    aborted?: boolean;
    reason?: string;
    order?: LocalOrderRecord;
  }> {
    return this.request('/api/v1/orders/walk', {
      method: 'POST',
      body: req,
    });
  }

  public async cancelOrder(brokerOrderId: string): Promise<{
    ok?: boolean;
    brokerOrderId?: string;
    brokerState?: string | null;
    order?: LocalOrderRecord | null;
  }> {
    return this.request(`/api/v1/orders/${encodeURIComponent(brokerOrderId)}/cancel`, {
      method: 'POST',
      body: {},
    });
  }

  public async cancelAllOrders(): Promise<{ ok?: boolean; cancelledCount?: number; failedCount?: number }> {
    return this.request('/api/v1/orders/cancel-all', {
      method: 'POST',
      body: {},
    });
  }

  public async flattenPosition(req: OrderFlattenRequest): Promise<{
    ok?: boolean;
    sagaId?: string;
    alreadyFlat?: boolean;
    haltedForManual?: boolean;
    reason?: string;
    qtyClosed?: number;
    cancelledOrdersCount?: number;
    cancelledTriggersCount?: number;
    order?: LocalOrderRecord;
  }> {
    return this.request('/api/v1/orders/flatten', {
      method: 'POST',
      body: req,
    });
  }

  public async unlockReconciling(optionId: string, orderId?: string): Promise<{ ok?: boolean }> {
    return this.request('/api/v1/orders/unlock', {
      method: 'POST',
      body: { optionId, orderId },
    });
  }

  public async previewEquityOrder(
    intent: EquityOrderIntentInput,
    signal?: AbortSignal,
  ): Promise<{ evaluation: GuardEvaluation; brokerReview: Record<string, unknown> | null }> {
    const res = await this.request<{ evaluation: unknown; brokerReview?: Record<string, unknown> | null }>(
      '/api/v1/equity-orders/preview',
      { method: 'POST', body: { intent }, signal },
    );
    return {
      evaluation: GuardEvaluationSchema.parse(res.evaluation),
      brokerReview: res.brokerReview ?? null,
    };
  }

  public async submitEquityOrder(req: EquityOrderSubmitRequest): Promise<{
    ok: boolean;
    order: LocalOrderRecord;
    brokerOrder: EquityBrokerOrder | null;
    evaluation: GuardEvaluation;
    idempotentReplay: boolean;
    latencyMs?: number;
  }> {
    return this.request('/api/v1/equity-orders/submit', {
      method: 'POST',
      body: req,
    });
  }

  public async cancelEquityOrder(
    brokerOrderId: string,
  ): Promise<{
    ok?: boolean;
    cancelled?: boolean;
    brokerOrderId: string;
    brokerOrder?: EquityBrokerOrder | null;
  }> {
    return this.request('/api/v1/equity-orders/cancel', {
      method: 'POST',
      body: { brokerOrderId },
    });
  }

  public async walkEquityOrder(
    req: EquityOrderWalkRequest,
  ): Promise<{ ok?: boolean; order?: EquityBrokerOrder; aborted?: boolean }> {
    return this.request('/api/v1/equity-orders/walk', {
      method: 'POST',
      body: req,
    });
  }

  public async flattenEquityPosition(req: EquityFlattenRequest): Promise<{
    ok?: boolean;
    alreadyFlat?: boolean;
    haltedForManual?: boolean;
    reason?: string;
    order?: LocalOrderRecord;
    brokerOrder?: EquityBrokerOrder | null;
    cancelledWorkingCount?: number;
  }> {
    return this.request('/api/v1/equity-orders/flatten', {
      method: 'POST',
      body: req,
    });
  }

  public async unlockEquitySymbol(
    symbol: string,
    orderId?: string,
    reason?: string,
  ): Promise<{ ok?: boolean; unlockedCount?: number }> {
    return this.request('/api/v1/equity-orders/unlock', {
      method: 'POST',
      body: {
        symbol,
        ...(orderId ? { orderId } : {}),
        ...(reason ? { reason } : {}),
      },
    });
  }

  public async createPriceTrigger(req: CreatePriceTriggerRequest): Promise<PriceTrigger[]> {
    const res = await this.request<{ ok?: boolean; triggers?: unknown[] }>('/api/v1/triggers', {
      method: 'POST',
      body: req,
    });
    const list = Array.isArray(res?.triggers) ? res.triggers : [];
    const parsed: PriceTrigger[] = [];
    for (const item of list) {
      const p = PriceTriggerSchema.safeParse(item);
      if (p.success) parsed.push(p.data);
    }
    return parsed;
  }

  public async cancelPriceTrigger(
    triggerId: string,
    cancelGroup?: boolean,
  ): Promise<{ ok?: boolean; cancelled?: unknown } | undefined> {
    return this.request<{ ok?: boolean; cancelled?: unknown }>(
      `/api/v1/triggers/${encodeURIComponent(triggerId)}${cancelGroup ? '?cancelGroup=1' : ''}`,
      {
        method: 'DELETE',
      },
    );
  }

  public async movePriceTrigger(
    triggerId: string,
    targetUnderlyingSubCents: number,
  ): Promise<{ ok: boolean; trigger?: unknown }> {
    return this.request<{ ok: boolean; trigger?: unknown }>(
      `/api/v1/triggers/${encodeURIComponent(triggerId)}`,
      {
        method: 'PATCH',
        body: { targetUnderlyingSubCents },
      },
    );
  }

  public async getAuditEvents(limit = 120): Promise<AuditEvent[]> {
    const raw = await this.request<unknown>(`/api/v1/audit?limit=${limit}`);
    const list =
      Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && 'events' in raw && Array.isArray((raw as { events: unknown }).events)
          ? (raw as { events: unknown[] }).events
          : [];
    const parsed: AuditEvent[] = [];
    for (const item of list) {
      const res = AuditEventSchema.safeParse(item);
      if (res.success) parsed.push(res.data);
    }
    return parsed;
  }

  /**
   * Managed WebSocket connection to /ws with automatic exponential backoff reconnect
   * and a silent half-open heartbeat watchdog (server emits HEARTBEAT every 15s).
   */
  public connectWebSocket(handlers: {
    onMessage: (msg: WsServerMessage) => void;
    onStatusChange: (status: 'connecting' | 'open' | 'reconnecting' | 'closed') => void;
    onAuthLost?: (reason?: string) => void;
    onReconnect?: () => void;
  }): () => void {
    const HEARTBEAT_WATCHDOG_INTERVAL_MS = 10_000;
    const HEARTBEAT_STALE_MS = WS_HEARTBEAT_STALE_MS;

    let ws: WebSocket | null = null;
    let disposed = false;
    let connectGen = 0;
    let hasOpenedOnce = false;
    let reconnectAttempt = 0;
    let lastFrameMs = Date.now();
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatWatchdog: ReturnType<typeof setInterval> | null = null;

    const clearWatchdog = () => {
      if (heartbeatWatchdog !== null) {
        clearInterval(heartbeatWatchdog);
        heartbeatWatchdog = null;
      }
    };

    const forceHeartbeatReconnect = (staleSocket: WebSocket) => {
      if (disposed || ws !== staleSocket) return;
      clearWatchdog();
      ws = null;
      staleSocket.onopen = null;
      staleSocket.onmessage = null;
      staleSocket.onerror = null;
      staleSocket.onclose = null;
      try {
        staleSocket.close(4000, 'Heartbeat timeout');
      } catch {
        // ignore close errors on half-open sockets
      }
      scheduleReconnect();
    };

    const startWatchdog = (socket: WebSocket) => {
      clearWatchdog();
      heartbeatWatchdog = setInterval(() => {
        if (disposed || ws !== socket) {
          clearWatchdog();
          return;
        }
        const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
        if (
          socket.readyState === WebSocket.OPEN &&
          isOnline &&
          Date.now() - lastFrameMs > HEARTBEAT_STALE_MS
        ) {
          forceHeartbeatReconnect(socket);
        }
      }, HEARTBEAT_WATCHDOG_INTERVAL_MS);
    };

    const handleAuthLost = (reason?: string) => {
      if (disposed) return;
      disposed = true;
      connectGen += 1;
      clearWatchdog();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onNetworkOnline);
      }
      this.csrfToken = null;
      handlers.onStatusChange('closed');
      handlers.onAuthLost?.(reason);
    };

    const connect = () => {
      if (disposed) return;
      const gen = ++connectGen;
      handlers.onStatusChange(reconnectAttempt === 0 && !hasOpenedOnce ? 'connecting' : 'reconnecting');

      const openSocket = () => {
        if (disposed || gen !== connectGen) return;
        if (ws) {
          const prev = ws;
          ws = null;
          clearWatchdog();
          prev.onopen = null;
          prev.onmessage = null;
          prev.onerror = null;
          prev.onclose = null;
          try {
            prev.close();
          } catch {
            // ignore
          }
        }
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const url = `${proto}//${window.location.host}/ws`;
        let socket: WebSocket;
        try {
          socket = new WebSocket(url);
        } catch {
          scheduleReconnect();
          return;
        }
        ws = socket;

        socket.onopen = () => {
          if (disposed || ws !== socket) {
            try {
              socket.close();
            } catch {
              // ignore
            }
            return;
          }
          const isReconnect = hasOpenedOnce;
          hasOpenedOnce = true;
          reconnectAttempt = 0;
          lastFrameMs = Date.now();
          startWatchdog(socket);
          handlers.onStatusChange('open');
          if (!this.csrfToken) {
            void this.refreshSession()
              .then((session) => {
                if (disposed || gen !== connectGen) return;
                if (!session.authenticated) {
                  handleAuthLost('Session expired or invalidated');
                }
              })
              .catch((err) => {
                if (disposed || gen !== connectGen) return;
                if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
                  handleAuthLost(err.message);
                }
              });
          }
          if (isReconnect) {
            handlers.onReconnect?.();
          }
        };

        socket.onmessage = (ev) => {
          if (disposed || ws !== socket) return;
          lastFrameMs = Date.now();
          if (typeof ev.data !== 'string') return;
          try {
            const json: unknown = JSON.parse(ev.data);
            const parsed = parseWsServerMessageFast(json);
            if (parsed) {
              handlers.onMessage(parsed);
            } else {
              console.warn('[CockpitWS] Ignoring unexpected WS payload:', json);
            }
          } catch (err) {
            console.warn('[CockpitWS] Failed to parse WebSocket JSON frame:', err);
          }
        };

        socket.onerror = () => {
          // onclose will follow and trigger exponential backoff reconnect
        };

        socket.onclose = (ev) => {
          if (ws !== socket) return;
          ws = null;
          clearWatchdog();
          if (disposed) {
            handlers.onStatusChange('closed');
            return;
          }
          // Stop infinite reconnect loops on explicit auth-failure WS close codes
          if (ev.code === 4001 || ev.code === 1008) {
            handleAuthLost(ev.reason || 'WebSocket session unauthorized');
            return;
          }
          scheduleReconnect();
        };
      };

      // On reconnect after a server restart, re-verify session cookie/CSRF first so open tabs self-heal.
      if (reconnectAttempt > 0 || hasOpenedOnce) {
        void this.refreshSession()
          .then((session) => {
            if (disposed || gen !== connectGen) return;
            if (!session.authenticated) {
              handleAuthLost('Session expired or invalidated');
              return;
            }
            openSocket();
          })
          .catch((err) => {
            if (disposed || gen !== connectGen) return;
            if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
              handleAuthLost(err.message);
              return;
            }
            // Avoid hammering /ws immediately when /api/v1/session already failed with a network error
            scheduleReconnect();
          });
      } else {
        openSocket();
      }
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      handlers.onStatusChange('reconnecting');
      const baseDelayMs = Math.min(8_000, 500 * 2 ** reconnectAttempt);
      // Add ±25% jitter to avoid multi-tab thundering herd on BFF restart
      const jitter = 0.75 + Math.random() * 0.5;
      const delayMs = Math.round(baseDelayMs * jitter);
      reconnectAttempt += 1;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delayMs);
    };

    const onNetworkOnline = () => {
      if (disposed) return;
      if (ws !== null) {
        if (ws.readyState === WebSocket.OPEN && Date.now() - lastFrameMs > HEARTBEAT_STALE_MS) {
          forceHeartbeatReconnect(ws);
        }
        return;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      reconnectAttempt = 0;
      connect();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('online', onNetworkOnline);
    }

    connect();

    return () => {
      disposed = true;
      connectGen += 1;
      clearWatchdog();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onNetworkOnline);
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // ignore
        }
        ws = null;
      }
      handlers.onStatusChange('closed');
    };
  }
}

export const cockpitApi = new CockpitApiClient();
