import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { defaultClock, type Clock } from '../clock.js';
import type { StoredTokenBundle, TokenStore } from './tokenStore.js';

export const PROACTIVE_REFRESH_WINDOW_MS = 120_000;
export const AUTH_STATE_TTL_MS = 5 * 60_000;
const MAX_PENDING_AUTHS = 32;

export class AuthRequiredError extends Error {
  override readonly name = 'AuthRequiredError';
  readonly code: string;
  constructor(message: string, code = 'AUTH_REQUIRED') {
    super(message);
    this.code = code;
  }
}

export class OAuthFlowError extends Error {
  override readonly name = 'OAuthFlowError';
  readonly code: string;
  readonly statusCode: number;
  constructor(message: string, code = 'OAUTH_ERROR', statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

const ProtectedResourceMetadataSchema = z.object({
  resource: z.string().optional(),
  authorization_servers: z.array(z.string().min(1)).min(1),
  scopes_supported: z.array(z.string()).optional(),
});

const AuthServerMetadataSchema = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: z.string().min(1),
  token_endpoint: z.string().min(1),
  registration_endpoint: z.string().optional(),
  revocation_endpoint: z.string().optional(),
  scopes_supported: z.array(z.string()).optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
});

export type AuthServerMetadata = z.infer<typeof AuthServerMetadataSchema>;

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.coerce.number().positive().optional(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
});

const DcrResponseSchema = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
});

interface PendingAuthRequest {
  state: string;
  codeVerifier: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  issuer: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface OAuthManagerOptions {
  mcpUrl: string;
  redirectUri: string;
  tokenStore: TokenStore;
  clock?: Clock;
  fetchFn?: typeof fetch;
  clientName?: string;
  scopes?: string[];
  onAuthRequired?: (reason: string) => void;
  onWarning?: (warning: string) => void;
}

export interface LogoutResult {
  ok: true;
  warning?: string;
}

export interface AuthStatus {
  authenticated: boolean;
  expiresAtMs: number | null;
  issuer: string | null;
  backendName: string;
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function generateCodeVerifier(): string {
  return base64UrlEncode(randomBytes(32));
}

function computeS256Challenge(codeVerifier: string): string {
  return base64UrlEncode(createHash('sha256').update(codeVerifier, 'ascii').digest());
}

function trimTrailingSlash(s: string): string {
  return s.replace(/\/+$/, '');
}

const OAUTH_FETCH_TIMEOUT_MS = 15_000;

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

function isAllowedOAuthEndpointUrl(rawUrl: string, allowLoopbackHttp: boolean): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') return true;
    if (allowLoopbackHttp && parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export class OAuthManager {
  private readonly mcpUrl: string;
  private redirectUri: string;
  private readonly tokenStore: TokenStore;
  private readonly clock: Clock;
  private readonly fetchFn: typeof fetch;
  private readonly clientName: string;
  private readonly configuredScopes: string[] | undefined;
  private readonly onAuthRequired: ((reason: string) => void) | undefined;
  private readonly onWarning: ((warning: string) => void) | undefined;

  private metadata: AuthServerMetadata | null = null;
  private resourceUrl: string | null = null;
  private advertisedScopes: string[] | undefined = undefined;
  private cachedClient: { clientId: string; clientSecret?: string; redirectUri: string; issuer: string } | null =
    null;
  private cachedBundle: StoredTokenBundle | null = null;
  private bundleLoaded = false;

  private readonly pendingAuths = new Map<string, PendingAuthRequest>();
  private refreshInFlight: Promise<StoredTokenBundle> | null = null;
  private authGeneration = 0;
  private storeMutex: Promise<void> = Promise.resolve();

  constructor(opts: OAuthManagerOptions) {
    this.mcpUrl = opts.mcpUrl;
    this.redirectUri = opts.redirectUri;
    this.tokenStore = opts.tokenStore;
    this.clock = opts.clock ?? defaultClock;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.clientName = opts.clientName ?? 'Better Robinhood (Local)';
    this.configuredScopes = opts.scopes;
    this.onAuthRequired = opts.onAuthRequired;
    this.onWarning = opts.onWarning;
  }

  getRedirectUri(): string {
    return this.redirectUri;
  }

  setRedirectUri(nextRedirectUri: string): void {
    if (this.redirectUri === nextRedirectUri) return;
    this.redirectUri = nextRedirectUri;
    this.cachedClient = null;
  }

  getMcpUrl(): string {
    return this.mcpUrl;
  }

  clearCachedClient(): void {
    this.cachedClient = null;
    this.metadata = null;
    this.resourceUrl = null;
    this.advertisedScopes = undefined;
  }

  private isLoopbackMcpEndpoint(): boolean {
    try {
      const parsed = new URL(this.mcpUrl);
      return parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname);
    } catch {
      return false;
    }
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    return this.fetchFn(url, { ...init, signal });
  }

  private async runWithStoreMutex<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.storeMutex;
    let release!: () => void;
    this.storeMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async revokeTokenBestEffort(
    token: string | null | undefined,
    clientId: string | null | undefined,
    clientSecret?: string | null,
  ): Promise<void> {
    if (!token || !clientId) return;
    let revocationEndpoint = this.metadata?.revocation_endpoint;
    if (!revocationEndpoint) {
      try {
        const meta = await this.discoverMetadata();
        revocationEndpoint = meta.revocation_endpoint;
      } catch {
        // Best-effort discovery so revocation endpoint can be invoked
      }
    }
    if (!revocationEndpoint) return;
    try {
      const form = new URLSearchParams();
      form.set('token', token);
      form.set('client_id', clientId);
      if (clientSecret) {
        form.set('client_secret', clientSecret);
      }
      const revokeRes = await this.fetchWithTimeout(revocationEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
      void revokeRes.body?.cancel().catch(() => {});
    } catch {
      // Best-effort revocation
    }
  }

  private async loadBundleCached(): Promise<StoredTokenBundle | null> {
    if (this.bundleLoaded) {
      return this.cachedBundle;
    }
    return this.runWithStoreMutex(async () => {
      if (this.bundleLoaded) {
        return this.cachedBundle;
      }
      // If tokenStore.load() throws TemporaryTokenStoreError, bundleLoaded intentionally
      // remains false so the next call retries once Keychain unlocks.
      const loaded = await this.tokenStore.load();
      this.cachedBundle = loaded;
      this.bundleLoaded = true;
      return this.cachedBundle;
    });
  }

  private async saveBundle(
    bundle: StoredTokenBundle,
    expectedGen: number,
    opts?: { bumpGenerationOnCommit?: boolean },
  ): Promise<boolean> {
    const saved = await this.runWithStoreMutex(async () => {
      if (this.authGeneration !== expectedGen) {
        return false;
      }
      const stamped: StoredTokenBundle = {
        ...bundle,
        savedAtMs: bundle.savedAtMs ?? this.clock.now(),
      };
      await this.tokenStore.save(stamped);
      if (this.authGeneration !== expectedGen) {
        // Logout ran concurrently while tokenStore.save() was awaiting I/O;
        // logout is already queued behind us on storeMutex and will clear the store.
        return false;
      }
      if (opts?.bumpGenerationOnCommit) {
        this.authGeneration += 1;
        this.refreshInFlight = null;
      }
      this.cachedBundle = stamped;
      this.bundleLoaded = true;
      this.cachedClient = {
        clientId: stamped.clientId,
        clientSecret: stamped.clientSecret,
        redirectUri: stamped.redirectUri,
        issuer: stamped.issuer,
      };
      return true;
    });

    if (!saved) {
      await this.revokeTokenBestEffort(
        bundle.refreshToken ?? bundle.accessToken,
        bundle.clientId,
        bundle.clientSecret,
      );
      return false;
    }
    return true;
  }

  private async clearTokensAndNotify(reason: string, expectedGen?: number): Promise<boolean> {
    const cleared = await this.runWithStoreMutex(async () => {
      if (expectedGen !== undefined && this.authGeneration !== expectedGen) {
        return false;
      }
      this.cachedBundle = null;
      this.bundleLoaded = true;
      await this.tokenStore.clear();
      return true;
    });
    if (cleared) {
      this.onAuthRequired?.(reason);
    }
    return cleared;
  }

  private pruneExpiredPendingAuths(): void {
    const now = this.clock.now();
    for (const [state, req] of this.pendingAuths.entries()) {
      if (now > req.expiresAtMs) {
        this.pendingAuths.delete(state);
      }
    }
  }

  /**
   * Discovers RFC 9728 Protected Resource Metadata and RFC 8414 Authorization Server Metadata.
   * Works seamlessly against both https://agent.robinhood.com/mcp/trading and FakeRobinhoodMcpServer.
   */
  async discoverMetadata(forceRefresh = false): Promise<AuthServerMetadata> {
    if (this.metadata && !forceRefresh) {
      return this.metadata;
    }

    const parsedMcp = new URL(this.mcpUrl);
    const allowLoopbackHttp = this.isLoopbackMcpEndpoint();
    if (!isAllowedOAuthEndpointUrl(this.mcpUrl, allowLoopbackHttp)) {
      throw new OAuthFlowError('MCP endpoint must use HTTPS (or loopback HTTP in tests)', 'INSECURE_ENDPOINT', 400);
    }
    const origin = parsedMcp.origin;
    const mcpPath = trimTrailingSlash(parsedMcp.pathname);

    // 1. Discover Protected Resource Metadata (RFC 9728)
    const prCandidates = mcpPath
      ? [
          `${origin}/.well-known/oauth-protected-resource${mcpPath}`,
          `${origin}/.well-known/oauth-protected-resource`,
        ]
      : [`${origin}/.well-known/oauth-protected-resource`];

    let authServerBase = trimTrailingSlash(this.mcpUrl);
    for (const url of prCandidates) {
      const res = await this.fetchWithTimeout(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
      if (res.ok) {
        let json: unknown = null;
        try {
          json = await res.json();
        } catch {
          json = null;
        }
        const parsed = ProtectedResourceMetadataSchema.safeParse(json);
        if (parsed.success) {
          const candidateAs = trimTrailingSlash(parsed.data.authorization_servers[0]!);
          if (!isAllowedOAuthEndpointUrl(candidateAs, allowLoopbackHttp)) {
            throw new OAuthFlowError(
              `Discovered authorization server must use HTTPS: ${candidateAs}`,
              'INSECURE_DISCOVERY_METADATA',
              502,
            );
          }
          authServerBase = candidateAs;
          this.resourceUrl = parsed.data.resource ?? this.mcpUrl;
          this.advertisedScopes = parsed.data.scopes_supported;
          break;
        }
      } else {
        void res.body?.cancel().catch(() => {});
      }
    }

    // 2. Discover Authorization Server Metadata (RFC 8414)
    const parsedAs = new URL(authServerBase);
    const asPath = trimTrailingSlash(parsedAs.pathname);
    const asCandidates: string[] = [];
    if (asPath) {
      asCandidates.push(`${parsedAs.origin}/.well-known/oauth-authorization-server${asPath}`);
      asCandidates.push(`${authServerBase}/.well-known/oauth-authorization-server`);
    }
    asCandidates.push(`${parsedAs.origin}/.well-known/oauth-authorization-server`);
    if (asPath) {
      asCandidates.push(`${parsedAs.origin}/.well-known/openid-configuration${asPath}`);
    }
    asCandidates.push(`${parsedAs.origin}/.well-known/openid-configuration`);

    let lastStatus = 0;
    for (const url of asCandidates) {
      const res = await this.fetchWithTimeout(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
      lastStatus = res.status;
      if (res.ok) {
        let json: unknown = null;
        try {
          json = await res.json();
        } catch {
          json = null;
        }
        const parsed = AuthServerMetadataSchema.safeParse(json);
        if (parsed.success) {
          const meta = parsed.data;
          const normalizedIssuer = trimTrailingSlash(meta.issuer);
          const expectedIssuers = new Set([trimTrailingSlash(authServerBase), parsedAs.origin]);
          if (
            !isAllowedOAuthEndpointUrl(normalizedIssuer, allowLoopbackHttp) ||
            !expectedIssuers.has(normalizedIssuer)
          ) {
            throw new OAuthFlowError(
              `OAuth metadata issuer mismatch: expected ${authServerBase}, got ${meta.issuer}`,
              'ISSUER_MISMATCH',
              502,
            );
          }
          const endpointsToVerify = [
            meta.authorization_endpoint,
            meta.token_endpoint,
            ...(meta.registration_endpoint ? [meta.registration_endpoint] : []),
            ...(meta.revocation_endpoint ? [meta.revocation_endpoint] : []),
          ];
          for (const ep of endpointsToVerify) {
            if (!isAllowedOAuthEndpointUrl(ep, allowLoopbackHttp)) {
              throw new OAuthFlowError(
                `OAuth metadata endpoint must use HTTPS: ${ep}`,
                'INSECURE_DISCOVERY_METADATA',
                502,
              );
            }
          }
          this.metadata = meta;
          if (!this.advertisedScopes && meta.scopes_supported) {
            this.advertisedScopes = meta.scopes_supported;
          }
          return meta;
        }
      } else {
        void res.body?.cancel().catch(() => {});
      }
    }

    throw new OAuthFlowError(
      `Failed to discover OAuth authorization server metadata (last HTTP ${lastStatus})`,
      'DISCOVERY_FAILED',
      502,
    );
  }

  /**
   * RFC 7591 Dynamic Client Registration on configured loopback redirectUri.
   * Automatically re-registers if redirectUri or issuer changed, or if forced after `invalid_client`.
   */
  async ensureClientRegistered(force = false): Promise<{ clientId: string; clientSecret?: string }> {
    const meta = await this.discoverMetadata();

    if (!force) {
      if (
        this.cachedClient &&
        this.cachedClient.redirectUri === this.redirectUri &&
        this.cachedClient.issuer === meta.issuer
      ) {
        return {
          clientId: this.cachedClient.clientId,
          clientSecret: this.cachedClient.clientSecret,
        };
      }

      const stored = await this.loadBundleCached();
      if (
        stored &&
        stored.clientId &&
        stored.redirectUri === this.redirectUri &&
        stored.issuer === meta.issuer
      ) {
        this.cachedClient = {
          clientId: stored.clientId,
          clientSecret: stored.clientSecret,
          redirectUri: stored.redirectUri,
          issuer: stored.issuer,
        };
        return {
          clientId: stored.clientId,
          clientSecret: stored.clientSecret,
        };
      }
    }

    if (!meta.registration_endpoint) {
      throw new OAuthFlowError(
        'Authorization server does not advertise a registration_endpoint for RFC 7591 DCR',
        'DCR_UNSUPPORTED',
        502,
      );
    }

    const res = await this.fetchWithTimeout(meta.registration_endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        client_name: this.clientName,
        redirect_uris: [this.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });

    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new OAuthFlowError(
        `Dynamic client registration failed with HTTP ${res.status}`,
        'DCR_FAILED',
        502,
      );
    }

    let dcrJson: unknown = null;
    try {
      dcrJson = await res.json();
    } catch {
      dcrJson = null;
    }
    const parsed = DcrResponseSchema.safeParse(dcrJson);
    if (!parsed.success) {
      throw new OAuthFlowError(
        'Dynamic client registration returned invalid response payload',
        'DCR_INVALID_RESPONSE',
        502,
      );
    }

    this.cachedClient = {
      clientId: parsed.data.client_id,
      clientSecret: parsed.data.client_secret,
      redirectUri: this.redirectUri,
      issuer: meta.issuer,
    };
    return {
      clientId: parsed.data.client_id,
      clientSecret: parsed.data.client_secret,
    };
  }

  /**
   * Starts OAuth 2.1 + PKCE S256 login flow.
   * Generates single-use in-memory state (5m TTL) + code_verifier.
   */
  async startAuth(opts?: { forceReRegister?: boolean }): Promise<{ authorizeUrl: string; state: string }> {
    this.pruneExpiredPendingAuths();
    const meta = await this.discoverMetadata();
    const client = await this.ensureClientRegistered(opts?.forceReRegister ?? false);

    const state = base64UrlEncode(randomBytes(32));
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = computeS256Challenge(codeVerifier);
    const now = this.clock.now();

    while (this.pendingAuths.size >= MAX_PENDING_AUTHS) {
      const oldestState = this.pendingAuths.keys().next().value;
      if (oldestState === undefined) break;
      this.pendingAuths.delete(oldestState);
    }
    this.pendingAuths.set(state, {
      state,
      codeVerifier,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      redirectUri: this.redirectUri,
      issuer: meta.issuer,
      createdAtMs: now,
      expiresAtMs: now + AUTH_STATE_TTL_MS,
    });

    const url = new URL(meta.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', client.clientId);
    url.searchParams.set('redirect_uri', this.redirectUri);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', state);

    const scopes = this.configuredScopes ?? this.advertisedScopes;
    if (scopes && scopes.length > 0) {
      url.searchParams.set('scope', scopes.join(' '));
    }
    if (this.resourceUrl) {
      url.searchParams.set('resource', this.resourceUrl);
    }

    return {
      authorizeUrl: url.toString(),
      state,
    };
  }

  /**
   * Validates single-use state + PKCE verifier, exchanges authorization code for tokens,
   * and persists the token bundle atomically.
   */
  async handleCallback(code: string, state: string): Promise<AuthStatus> {
    const startGen = this.authGeneration;
    this.pruneExpiredPendingAuths();

    if (!code || !state) {
      throw new OAuthFlowError('Missing authorization code or state', 'INVALID_CALLBACK', 400);
    }

    // Consume state immediately (single-use)
    const pending = this.pendingAuths.get(state);
    this.pendingAuths.delete(state);

    if (!pending) {
      throw new OAuthFlowError('Invalid or already-consumed OAuth state', 'INVALID_STATE', 400);
    }
    if (this.clock.now() > pending.expiresAtMs) {
      throw new OAuthFlowError('OAuth login state expired; please start login again', 'STATE_EXPIRED', 400);
    }

    const meta = await this.discoverMetadata();
    const form = new URLSearchParams();
    form.set('grant_type', 'authorization_code');
    form.set('code', code);
    form.set('redirect_uri', pending.redirectUri);
    form.set('client_id', pending.clientId);
    form.set('code_verifier', pending.codeVerifier);
    if (pending.clientSecret) {
      form.set('client_secret', pending.clientSecret);
    }
    if (this.resourceUrl) {
      form.set('resource', this.resourceUrl);
    }

    const res = await this.fetchWithTimeout(meta.token_endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
    });

    const bodyText = await res.text();
    let parsedJson: unknown = null;
    try {
      parsedJson = JSON.parse(bodyText);
    } catch {
      parsedJson = null;
    }

    if (!res.ok) {
      const errCode =
        parsedJson && typeof parsedJson === 'object' && 'error' in parsedJson
          ? String((parsedJson as Record<string, unknown>)['error'])
          : `http_${res.status}`;
      if (errCode === 'invalid_client') {
        this.cachedClient = null;
      }
      throw new OAuthFlowError(
        `OAuth token exchange failed (${errCode})`,
        errCode,
        res.status >= 400 && res.status < 500 ? 401 : 502,
      );
    }

    const tokenParsed = TokenResponseSchema.safeParse(parsedJson);
    if (!tokenParsed.success) {
      throw new OAuthFlowError('Token endpoint returned malformed response', 'INVALID_TOKEN_RESPONSE', 502);
    }

    const expiresInSec = tokenParsed.data.expires_in ?? 3600;
    const now = this.clock.now();
    const bundle: StoredTokenBundle = {
      accessToken: tokenParsed.data.access_token,
      refreshToken: tokenParsed.data.refresh_token ?? null,
      expiresAtMs: now + expiresInSec * 1000,
      savedAtMs: now,
      clientId: pending.clientId,
      clientSecret: pending.clientSecret,
      redirectUri: pending.redirectUri,
      issuer: pending.issuer,
      scope: tokenParsed.data.scope,
      tokenType: tokenParsed.data.token_type ?? 'Bearer',
    };

    const saved = await this.saveBundle(bundle, startGen, { bumpGenerationOnCommit: true });
    if (!saved) {
      throw new AuthRequiredError('OAuth login superseded by logout', 'SESSION_SUPERSEDED');
    }
    return this.getAuthStatus();
  }

  /**
   * Returns a valid Bearer access token.
   * - Proactively refreshes when within 120s of expiry.
   * - Single-flight RefreshMutex guarantees that N concurrent 401/expiry callers
   *   trigger at most ONE refresh HTTP call (preventing single-use refresh token revocation).
   * - On `invalid_grant`, immediately clears tokens and emits AUTH_REQUIRED with zero retries.
   */
  async getValidAccessToken(opts?: { forceRefresh?: boolean; failedToken?: string }): Promise<string> {
    const bundle = await this.loadBundleCached();
    if (!bundle) {
      this.onAuthRequired?.('no_tokens');
      throw new AuthRequiredError('Not authenticated with Robinhood MCP');
    }

    const now = this.clock.now();
    const needsProactiveRefresh = bundle.expiresAtMs - now <= PROACTIVE_REFRESH_WINDOW_MS;

    if (opts?.forceRefresh) {
      // If another caller already rotated the token past the failed one, return the fresh token immediately
      if (opts.failedToken && bundle.accessToken !== opts.failedToken && !needsProactiveRefresh) {
        return bundle.accessToken;
      }
      const refreshed = await this.refreshWithMutex(opts.failedToken);
      return refreshed.accessToken;
    }

    if (!needsProactiveRefresh) {
      return bundle.accessToken;
    }

    const refreshed = await this.refreshWithMutex(bundle.accessToken);
    return refreshed.accessToken;
  }

  private refreshWithMutex(failedToken?: string): Promise<StoredTokenBundle> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const run = this.executeSingleFlightRefresh(failedToken).finally(() => {
      if (this.refreshInFlight === run) {
        this.refreshInFlight = null;
      }
    });
    this.refreshInFlight = run;
    return run;
  }

  private async executeSingleFlightRefresh(failedToken?: string): Promise<StoredTokenBundle> {
    const startGen = this.authGeneration;
    const current = await this.loadBundleCached();
    if (!current) {
      this.onAuthRequired?.('no_tokens');
      throw new AuthRequiredError('Not authenticated with Robinhood MCP');
    }

    // Double-checked lock: another flight might have completed just before entry
    if (
      failedToken &&
      current.accessToken !== failedToken &&
      current.expiresAtMs - this.clock.now() > PROACTIVE_REFRESH_WINDOW_MS
    ) {
      return current;
    }

    if (!current.refreshToken) {
      const cleared = await this.clearTokensAndNotify('missing_refresh_token', startGen);
      if (!cleared) {
        const latest = await this.loadBundleCached();
        if (latest) return latest;
        throw new AuthRequiredError('Session superseded by logout', 'SESSION_SUPERSEDED');
      }
      throw new AuthRequiredError('Session expired and no refresh token available', 'MISSING_REFRESH_TOKEN');
    }

    const meta = await this.discoverMetadata();
    const form = new URLSearchParams();
    form.set('grant_type', 'refresh_token');
    form.set('refresh_token', current.refreshToken);
    form.set('client_id', current.clientId);
    if (current.clientSecret) {
      form.set('client_secret', current.clientSecret);
    }
    if (this.resourceUrl) {
      form.set('resource', this.resourceUrl);
    }

    const res = await this.fetchWithTimeout(meta.token_endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
    });

    const bodyText = await res.text();
    let parsedJson: unknown = null;
    try {
      parsedJson = JSON.parse(bodyText);
    } catch {
      parsedJson = null;
    }

    if (!res.ok) {
      const errCode =
        parsedJson && typeof parsedJson === 'object' && 'error' in parsedJson
          ? String((parsedJson as Record<string, unknown>)['error'])
          : `http_${res.status}`;

      const isTerminalOAuthReject =
        errCode === 'invalid_grant' ||
        errCode === 'invalid_client' ||
        errCode === 'invalid_token' ||
        errCode === 'unauthorized_client' ||
        res.status === 401;

      if (isTerminalOAuthReject) {
        if (errCode === 'invalid_client' && this.authGeneration === startGen) {
          this.cachedClient = null;
        }
        const cleared = await this.clearTokensAndNotify(errCode, startGen);
        if (!cleared) {
          const latest = await this.loadBundleCached();
          if (latest) return latest;
          throw new AuthRequiredError('Session superseded by logout', 'SESSION_SUPERSEDED');
        }
        throw new AuthRequiredError(
          `Refresh rejected by broker (${errCode}); re-authentication required`,
          errCode,
        );
      }

      throw new OAuthFlowError(`Temporary token refresh failure (${errCode})`, errCode, 502);
    }

    const tokenParsed = TokenResponseSchema.safeParse(parsedJson);
    if (!tokenParsed.success) {
      throw new OAuthFlowError('Refresh endpoint returned malformed response', 'INVALID_TOKEN_RESPONSE', 502);
    }

    const expiresInSec = tokenParsed.data.expires_in ?? 3600;
    const now = this.clock.now();
    const updated: StoredTokenBundle = {
      ...current,
      accessToken: tokenParsed.data.access_token,
      refreshToken: tokenParsed.data.refresh_token ?? current.refreshToken,
      expiresAtMs: now + expiresInSec * 1000,
      savedAtMs: now,
      scope: tokenParsed.data.scope ?? current.scope,
      tokenType: tokenParsed.data.token_type ?? current.tokenType ?? 'Bearer',
    };

    const saved = await this.saveBundle(updated, startGen);
    if (!saved) {
      const latest = await this.loadBundleCached();
      if (latest) return latest;
      throw new AuthRequiredError('Refresh discarded because session was logged out', 'SESSION_SUPERSEDED');
    }
    return updated;
  }

  async hasValidOrRefreshableSession(): Promise<boolean> {
    const bundle = await this.loadBundleCached();
    if (!bundle) return false;
    if (bundle.expiresAtMs > this.clock.now()) return true;
    return bundle.refreshToken !== null;
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const bundle = await this.loadBundleCached();
    return {
      authenticated: bundle !== null,
      expiresAtMs: bundle?.expiresAtMs ?? null,
      issuer: bundle?.issuer ?? this.metadata?.issuer ?? null,
      backendName: this.tokenStore.backendName,
    };
  }

  async logout(): Promise<LogoutResult> {
    // Synchronously bump authGeneration so any in-flight refresh/callback immediately detects logout
    this.authGeneration += 1;
    this.refreshInFlight = null;
    this.pendingAuths.clear();

    const { tokenToRevoke, clientIdToRevoke, clientSecretToRevoke, clearWarning, logoutGen } =
      await this.runWithStoreMutex(async () => {
        const gen = ++this.authGeneration;
        this.refreshInFlight = null;
        let current: StoredTokenBundle | null = this.cachedBundle;
        if (!this.bundleLoaded) {
          try {
            current = await this.tokenStore.load();
          } catch {
            current = this.cachedBundle;
          }
        }
        const tok = current ? (current.refreshToken ?? current.accessToken) : null;
        const cid = current?.clientId ?? null;
        const csec = current?.clientSecret ?? null;

        // Clear all local auth state atomically inside storeMutex BEFORE best-effort remote revocation
        this.pendingAuths.clear();
        this.cachedBundle = null;
        this.bundleLoaded = true;
        this.cachedClient = null;
        const clearRes = await this.tokenStore.clear();
        const warning =
          (clearRes && typeof clearRes === 'object' && 'warning' in clearRes
            ? clearRes.warning
            : undefined) ??
          this.tokenStore.lastClearWarning ??
          undefined;

        return {
          tokenToRevoke: tok,
          clientIdToRevoke: cid,
          clientSecretToRevoke: csec,
          clearWarning: warning,
          logoutGen: gen,
        };
      });

    if (clearWarning) {
      this.onWarning?.(clearWarning);
    }
    if (this.authGeneration === logoutGen) {
      this.onAuthRequired?.('logout');
    }

    await this.revokeTokenBestEffort(tokenToRevoke, clientIdToRevoke, clientSecretToRevoke);

    if (this.authGeneration === logoutGen) {
      this.clearCachedClient();
    }

    return clearWarning ? { ok: true, warning: clearWarning } : { ok: true };
  }
}
