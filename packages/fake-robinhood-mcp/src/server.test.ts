import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeRobinhoodMcpServer } from './server.js';
import { buildExpirations, buildOptionId } from './seed.js';

interface McpClientHelper {
  accessToken: string;
  refreshToken: string;
  sessionId: string;
  callTool: (
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<{
    httpStatus: number;
    headers: Headers;
    rawJson: Record<string, unknown> | null;
    isError: boolean;
    data: Record<string, unknown> | null;
  }>;
  listTools: () => Promise<{
    httpStatus: number;
    tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }>;
  }>;
}

function makePkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function performFullOAuthAndInit(server: FakeRobinhoodMcpServer): Promise<McpClientHelper> {
  const base = server.getBaseUrl();
  const redirectUri = 'http://127.0.0.1:43210/oauth/callback';

  // 1. Dynamic Client Registration (RFC 7591)
  const regRes = await fetch(`${base}/oauth/trading/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Unit Test Client',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  expect(regRes.status).toBe(201);
  const reg = (await regRes.json()) as { client_id: string };

  // 2. Authorize with PKCE S256
  const { verifier, challenge } = makePkcePair();
  const state = 'state-xyz-123';
  const authUrl = new URL(`${base}/oauth/authorize`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', reg.client_id);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);

  const authRes = await fetch(authUrl, { redirect: 'manual' });
  expect(authRes.status).toBe(302);
  const loc = authRes.headers.get('location');
  expect(loc).toBeTruthy();
  const cb = new URL(loc!);
  expect(cb.searchParams.get('state')).toBe(state);
  const code = cb.searchParams.get('code')!;
  expect(code).toBeTruthy();

  // 3. Token exchange
  const tokenRes = await fetch(`${base}/oauth2/token/`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: reg.client_id,
      code_verifier: verifier,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };

  // 4. MCP initialize + notifications/initialized
  const initRes = await fetch(server.getMcpUrl(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tokens.access_token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    }),
  });
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get('mcp-session-id')!;
  expect(sessionId).toBeTruthy();

  const notifRes = await fetch(server.getMcpUrl(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tokens.access_token}`,
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  expect(notifRes.status).toBe(202);

  let rpcId = 10;

  const helper: McpClientHelper = {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    sessionId,
    async callTool(name, args = {}) {
      const res = await fetch(server.getMcpUrl(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${helper.accessToken}`,
          'mcp-session-id': helper.sessionId,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: ++rpcId,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      let rawJson: Record<string, unknown> | null = null;
      try {
        rawJson = (await res.json()) as Record<string, unknown>;
      } catch {
        rawJson = null;
      }
      const result = rawJson?.['result'] as
        | { isError?: boolean; content?: Array<{ type: string; text: string }> }
        | undefined;
      const text = result?.content?.[0]?.text;
      let data: Record<string, unknown> | null = null;
      if (text) {
        try {
          data = JSON.parse(text) as Record<string, unknown>;
        } catch {
          data = null;
        }
      }
      return {
        httpStatus: res.status,
        headers: res.headers,
        rawJson,
        isError: Boolean(result?.isError),
        data,
      };
    },
    async listTools() {
      const res = await fetch(server.getMcpUrl(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${helper.accessToken}`,
          'mcp-session-id': helper.sessionId,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: ++rpcId,
          method: 'tools/list',
        }),
      });
      const json = (await res.json()) as {
        result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }> };
      };
      return { httpStatus: res.status, tools: json.result.tools };
    },
  };

  return helper;
}

describe('FakeRobinhoodMcpServer', () => {
  const activeServers: FakeRobinhoodMcpServer[] = [];

  async function createServer(
    opts: ConstructorParameters<typeof FakeRobinhoodMcpServer>[0] = {},
  ): Promise<FakeRobinhoodMcpServer> {
    const srv = new FakeRobinhoodMcpServer(opts);
    await srv.start();
    activeServers.push(srv);
    return srv;
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop()!;
      await srv.stop();
    }
  });

  it('implements Robinhood HTTP/OAuth 2.1 discovery, PKCE S256, and single-use rotating refresh token revocation', async () => {
    const srv = await createServer();
    const base = srv.getBaseUrl();

    // GET /mcp/trading -> 405 with allow: POST
    const getRes = await fetch(srv.getMcpUrl(), { method: 'GET' });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    // RFC 9728 protected resource & RFC 8414 authorization server metadata
    const prRes = await fetch(`${base}/.well-known/oauth-protected-resource/mcp/trading`);
    expect(prRes.status).toBe(200);
    const pr = (await prRes.json()) as { resource: string; authorization_servers: string[] };
    expect(pr.resource).toBe(srv.getMcpUrl());
    expect(pr.authorization_servers[0]).toContain(`http://127.0.0.1:${srv.getPort()}`);

    const asRes = await fetch(`${base}/.well-known/oauth-authorization-server/mcp/trading`);
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(asMeta.issuer).toBe(base);
    expect(asMeta.authorization_endpoint).toBe(`${base}/oauth/authorize`);
    expect(asMeta.token_endpoint).toBe(`${base}/oauth2/token/`);
    expect(asMeta.registration_endpoint).toBe(`${base}/oauth/trading/register`);
    expect(asMeta.code_challenge_methods_supported).toContain('S256');

    // Unauthenticated POST /mcp/trading -> 401 with WWW-Authenticate
    const unauthRes = await fetch(srv.getMcpUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('www-authenticate')).toContain('resource_metadata=');

    // Full OAuth + MCP init
    const client = await performFullOAuthAndInit(srv);
    const rt1 = client.refreshToken;
    expect(srv.getRefreshCount()).toBe(0);

    // Force-expire access token -> next MCP call returns 401
    srv.forceExpireAccessToken();
    const expiredCall = await client.callTool('get_accounts');
    expect(expiredCall.httpStatus).toBe(401);

    // Rotate refresh token rt1 -> at2 + rt2
    const refresh1 = await fetch(`${base}/oauth2/token/`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt1 }),
    });
    expect(refresh1.status).toBe(200);
    const t2 = (await refresh1.json()) as { access_token: string; refresh_token: string };
    expect(t2.refresh_token).not.toBe(rt1);
    expect(srv.getRefreshCount()).toBe(1);

    // New access token works
    client.accessToken = t2.access_token;
    const okCall = await client.callTool('get_accounts');
    expect(okCall.httpStatus).toBe(200);

    // Reusing already-rotated rt1 -> 400 invalid_grant AND revokes entire token chain!
    const replay = await fetch(`${base}/oauth2/token/`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt1 }),
    });
    expect(replay.status).toBe(400);
    const replayJson = (await replay.json()) as { error: string };
    expect(replayJson.error).toBe('invalid_grant');

    // rt2 is ALSO revoked now!
    const afterRevokeRefresh = await fetch(`${base}/oauth2/token/`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t2.refresh_token }),
    });
    expect(afterRevokeRefresh.status).toBe(400);
    expect(((await afterRevokeRefresh.json()) as { error: string }).error).toBe('invalid_grant');

    // And at2 is ALSO revoked (401)!
    const revokedAccessCall = await client.callTool('get_accounts');
    expect(revokedAccessCall.httpStatus).toBe(401);
  });

  it('serves rich seed dataset and sets closes_error + omits previous_close when >20 quote IDs are requested', async () => {
    const fixedNow = Date.UTC(2026, 11, 14, 17, 30); // Mon 2026-12-14 12:30 ET
    const srv = await createServer({ nowMs: fixedNow });
    const client = await performFullOAuthAndInit(srv);

    // Verify all 29 tools registered
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'get_accounts',
      'get_portfolio',
      'get_equity_positions',
      'get_option_positions',
      'get_option_orders',
      'get_option_chains',
      'get_option_instruments',
      'get_option_quotes',
      'get_equity_quotes',
      'get_equity_historicals',
      'review_option_order',
      'place_option_order',
      'place_multi_leg_option_order',
      'cancel_option_order',
      'get_index_quotes',
      'get_watchlists',
      'get_watchlist_items',
      'get_option_watchlist',
      'add_option_to_watchlist',
      'remove_option_from_watchlist',
      'get_earnings_results',
      'get_realized_pnl',
      'get_equity_price_book',
      'get_option_historicals',
      'get_trade_approvals',
      'get_equity_orders',
      'review_equity_order',
      'place_equity_order',
      'cancel_equity_order',
      'replace_equity_order',
    ]);

    // Accounts & portfolio baseline
    const accts = await client.callTool('get_accounts');
    const acctList = accts.data?.['results'] as Array<Record<string, unknown>>;
    expect(acctList).toHaveLength(2);
    expect(acctList[0]).toMatchObject({
      account_number: 'RH-AG-4821',
      brokerage_account_type: 'agentic',
      agentic_allowed: true,
      day_trade_count: 1,
    });
    expect(acctList[1]).toMatchObject({
      account_number: 'RH-PR-9104',
      brokerage_account_type: 'individual',
      agentic_allowed: false,
    });

    const pf = await client.callTool('get_portfolio', { account_number: 'RH-AG-4821' });
    expect(pf.data).toMatchObject({
      total_value: '48210.00',
      options_buying_power: '28400.00',
      cash: '15100.00',
      day_pnl: '1142.50',
      day_pnl_pct: 2.43,
    });
    expect((pf.data?.['intraday_sparkline'] as number[] | undefined)?.length).toBeGreaterThanOrEqual(20);

    // Held option positions (long + short + read-only primary account)
    const posRes = await client.callTool('get_option_positions');
    const positions = posRes.data?.['results'] as Array<Record<string, unknown>>;
    expect(positions).toHaveLength(5);
    expect(positions.find((p) => p['chain_symbol'] === 'SPY')).toMatchObject({
      type: 'long',
      quantity: '5.0000',
      average_price: '210.00',
      pending_sell_quantity: '2.0000',
    });
    expect(positions.find((p) => p['chain_symbol'] === 'NVDA')).toMatchObject({
      type: 'short',
      quantity: '3.0000',
      average_price: '-245.00',
    });
    expect(positions.find((p) => p['chain_symbol'] === 'TSLA')).toMatchObject({
      type: 'short',
      quantity: '2.0000',
      average_price: '-420.00',
    });
    expect(positions.find((p) => p['account_number'] === 'RH-PR-9104')).toMatchObject({
      chain_symbol: 'AAPL',
      type: 'long',
      quantity: '2.0000',
      tradable: false,
    });

    // Seed orders include 2 single-leg working orders + 1 multi-leg spread (legs.length === 2)
    const ordersRes = await client.callTool('get_option_orders', { account_number: 'RH-AG-4821' });
    const orders = ordersRes.data?.['results'] as Array<Record<string, unknown>>;
    expect(orders).toHaveLength(3);
    const multiLeg = orders.find((o) => Array.isArray(o['legs']) && (o['legs'] as unknown[]).length === 2);
    expect(multiLeg).toBeTruthy();
    expect(multiLeg?.['placed_agent']).toBe('mobile');

    // Quote >20 quirk check
    const instRes = await client.callTool('get_option_instruments', { symbol: 'SPY' });
    const spyInsts = instRes.data?.['results'] as Array<{ id: string }>;
    expect(spyInsts).toHaveLength(120); // 4 expirations * 15 strikes * 2

    const ids20 = spyInsts.slice(0, 20).map((i) => i.id);
    const q20 = await client.callTool('get_option_quotes', { instrument_ids: ids20 });
    expect(q20.data?.['closes_error']).toBeUndefined();
    const q20Items = q20.data?.['results'] as Array<Record<string, unknown>>;
    expect(q20Items).toHaveLength(20);
    expect(q20Items[0]?.['previous_close']).toBeDefined();

    const ids21 = spyInsts.slice(0, 21).map((i) => i.id);
    const q21 = await client.callTool('get_option_quotes', { instrument_ids: ids21 });
    expect(typeof q21.data?.['closes_error']).toBe('string');
    const q21Items = q21.data?.['results'] as Array<Record<string, unknown>>;
    expect(q21Items).toHaveLength(21);
    for (const item of q21Items) {
      expect(item['previous_close']).toBeUndefined();
      expect(item['previous_close_price']).toBeUndefined();
    }
  });

  it('enforces 3-field min_ticks on TSLA ($0.05/$0.10 at $3.00 cutoff), read-only account guard, and ref_id idempotency', async () => {
    const fixedNow = Date.UTC(2026, 11, 14, 17, 30);
    const srv = await createServer({ nowMs: fixedNow });
    const client = await performFullOAuthAndInit(srv);
    const [, , expWeekly] = buildExpirations(fixedNow);
    const tsla375c = buildOptionId('TSLA', expWeekly, 375, 'call');

    // Invalid >= $3.00 tick ($3.05 rejected; requires $0.10)
    const badAbove = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: tsla375c,
      side: 'buy',
      position_effect: 'open',
      quantity: 1,
      price: '3.05',
      ref_id: crypto.randomUUID(),
    });
    expect(badAbove.isError).toBe(true);
    expect(badAbove.data?.['error']).toBe('INVALID_TICK_INCREMENT');

    // Invalid < $3.00 tick ($2.96 rejected; requires $0.05)
    const badBelow = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: tsla375c,
      side: 'buy',
      position_effect: 'open',
      quantity: 1,
      price: '2.96',
      ref_id: crypto.randomUUID(),
    });
    expect(badBelow.isError).toBe(true);
    expect(badBelow.data?.['error']).toBe('INVALID_TICK_INCREMENT');

    // Read-only account RH-PR-9104 rejected
    const readOnlyRes = await client.callTool('place_option_order', {
      account_number: 'RH-PR-9104',
      option_id: tsla375c,
      side: 'buy',
      position_effect: 'open',
      quantity: 1,
      price: '0.50',
      ref_id: crypto.randomUUID(),
    });
    expect(readOnlyRes.isError).toBe(true);
    expect(readOnlyRes.data?.['error']).toBe('ACCOUNT_NOT_AGENTIC');

    // Valid tick ($0.50 < $3.00, multiple of $0.05) + ref_id idempotency
    srv.setQuote(tsla375c, { bid: '1.80', ask: '1.90' });
    const sharedRefId = crypto.randomUUID();
    const ok1 = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: tsla375c,
      side: 'buy',
      position_effect: 'open',
      quantity: 1,
      price: '0.50',
      ref_id: sharedRefId,
    });
    expect(ok1.isError).toBe(false);
    expect(ok1.data?.['state']).toBe('confirmed');

    // Re-submitting exact same ref_id returns the exact same broker order ID
    const ok2 = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: tsla375c,
      side: 'buy',
      position_effect: 'open',
      quantity: 1,
      price: '0.50',
      ref_id: sharedRefId,
    });
    expect(ok2.isError).toBe(false);
    expect(ok2.data?.['id']).toBe(ok1.data?.['id']);

    // Re-submitting same ref_id with DIFFERENT qty -> conflict error
    const conflict = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: tsla375c,
      side: 'buy',
      position_effect: 'open',
      quantity: 2,
      price: '0.50',
      ref_id: sharedRefId,
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.data?.['error']).toBe('DUPLICATE_REF_ID_CONFLICT');
  });

  it('tracks BTO, STC, STO, and BTC position math accurately with signed contract-level average_price', async () => {
    const fixedNow = Date.UTC(2026, 11, 14, 17, 30);
    const srv = await createServer({ nowMs: fixedNow });
    const client = await performFullOAuthAndInit(srv);
    const [, , expWeekly] = buildExpirations(fixedNow);

    // --- LONG lifecycle: BTO -> BTO (weighted avg) -> STC partial -> STC full ---
    const iwmCall = buildOptionId('IWM', expWeekly, 235, 'call');
    srv.setQuote(iwmCall, { bid: '1.90', ask: '2.00' });

    const bto1 = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: iwmCall,
      side: 'buy',
      position_effect: 'open',
      quantity: 2,
      price: '2.00', // crosses ask 2.00 -> fills at 2.00
      ref_id: crypto.randomUUID(),
    });
    expect(bto1.isError).toBe(false);
    expect(bto1.data?.['state']).toBe('filled');

    srv.setQuote(iwmCall, { bid: '2.90', ask: '3.00' });
    const bto2 = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: iwmCall,
      side: 'buy',
      position_effect: 'open',
      quantity: 2,
      price: '3.00', // fills at 3.00 -> weighted avg = 2.50/sh -> "250.00"
      ref_id: crypto.randomUUID(),
    });
    expect(bto2.data?.['state']).toBe('filled');

    let posRes = await client.callTool('get_option_positions', { account_number: 'RH-AG-4821' });
    let posList = posRes.data?.['results'] as Array<Record<string, unknown>>;
    expect(posList.find((p) => p['option_id'] === iwmCall)).toMatchObject({
      type: 'long',
      quantity: '4.0000',
      average_price: '250.00',
    });

    // STC 1x crossing bid -> qty 3, avg unchanged at "250.00"
    const stc1 = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: iwmCall,
      side: 'sell',
      position_effect: 'close',
      quantity: 1,
      price: '2.90',
      ref_id: crypto.randomUUID(),
    });
    expect(stc1.data?.['state']).toBe('filled');

    posRes = await client.callTool('get_option_positions', { account_number: 'RH-AG-4821' });
    posList = posRes.data?.['results'] as Array<Record<string, unknown>>;
    expect(posList.find((p) => p['option_id'] === iwmCall)).toMatchObject({
      type: 'long',
      quantity: '3.0000',
      average_price: '250.00',
    });

    // STC remaining 3x -> position closed
    const stc2 = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: iwmCall,
      side: 'sell',
      position_effect: 'close',
      quantity: 3,
      price: '2.90',
      ref_id: crypto.randomUUID(),
    });
    expect(stc2.data?.['state']).toBe('filled');
    posRes = await client.callTool('get_option_positions', { account_number: 'RH-AG-4821' });
    posList = posRes.data?.['results'] as Array<Record<string, unknown>>;
    expect(posList.find((p) => p['option_id'] === iwmCall)).toBeUndefined();

    // --- SHORT lifecycle: STO -> STO (weighted avg negative) -> BTC partial -> BTC full ---
    const iwmPut = buildOptionId('IWM', expWeekly, 232, 'put');
    srv.setQuote(iwmPut, { bid: '3.00', ask: '3.10' });

    const sto1 = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: iwmPut,
      side: 'sell',
      position_effect: 'open',
      quantity: 2,
      price: '3.00', // crosses bid 3.00 -> fills at 3.00
      ref_id: crypto.randomUUID(),
    });
    expect(sto1.data?.['state']).toBe('filled');

    srv.setQuote(iwmPut, { bid: '5.00', ask: '5.10' });
    const sto2 = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: iwmPut,
      side: 'sell',
      position_effect: 'open',
      quantity: 2,
      price: '5.00', // fills at 5.00 -> weighted avg = -400.00
      ref_id: crypto.randomUUID(),
    });
    expect(sto2.data?.['state']).toBe('filled');

    posRes = await client.callTool('get_option_positions', { account_number: 'RH-AG-4821' });
    posList = posRes.data?.['results'] as Array<Record<string, unknown>>;
    expect(posList.find((p) => p['option_id'] === iwmPut)).toMatchObject({
      type: 'short',
      quantity: '4.0000',
      average_price: '-400.00',
    });

    // BTC 1x crossing ask -> qty 3, avg unchanged at "-400.00"
    srv.setQuote(iwmPut, { bid: '1.90', ask: '2.00' });
    const btc1 = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: iwmPut,
      side: 'buy',
      position_effect: 'close',
      quantity: 1,
      price: '2.00',
      ref_id: crypto.randomUUID(),
    });
    expect(btc1.data?.['state']).toBe('filled');

    posRes = await client.callTool('get_option_positions', { account_number: 'RH-AG-4821' });
    posList = posRes.data?.['results'] as Array<Record<string, unknown>>;
    expect(posList.find((p) => p['option_id'] === iwmPut)).toMatchObject({
      type: 'short',
      quantity: '3.0000',
      average_price: '-400.00',
    });

    // BTC remaining 3x -> short position closed
    const btc2 = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: iwmPut,
      side: 'buy',
      position_effect: 'close',
      quantity: 3,
      price: '2.00',
      ref_id: crypto.randomUUID(),
    });
    expect(btc2.data?.['state']).toBe('filled');

    posRes = await client.callTool('get_option_positions', { account_number: 'RH-AG-4821' });
    posList = posRes.data?.['results'] as Array<Record<string, unknown>>;
    expect(posList.find((p) => p['option_id'] === iwmPut)).toBeUndefined();
  });

  it('supports ACCEPT_THEN_DROP, DROP_BEFORE_ACCEPT, rate limits, AWAITING_APPROVAL, partial-fill-on-cancel lag, schema mutation, and /sim/control', async () => {
    const fixedNow = Date.UTC(2026, 11, 14, 17, 30);
    const srv = await createServer({ nowMs: fixedNow, devBypassToken: 'sim-bypass-secret' });
    const client = await performFullOAuthAndInit(srv);
    const [, , expWeekly] = buildExpirations(fixedNow);
    const spy601c = buildOptionId('SPY', expWeekly, 601, 'call');
    srv.setQuote(spy601c, { bid: '2.00', ask: '2.05' });

    // 1. ACCEPT_THEN_DROP: returns HTTP 502 YET order is booked in broker state!
    const atdRefId = crypto.randomUUID();
    srv.injectNextCallFault('place_option_order', 'ACCEPT_THEN_DROP');
    const atdRes = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: spy601c,
      side: 'buy',
      position_effect: 'open',
      quantity: 1,
      price: '1.50',
      ref_id: atdRefId,
    });
    expect(atdRes.httpStatus).toBe(502);

    const reconcile = await client.callTool('get_option_orders', { ref_id: atdRefId });
    const reconciledOrders = reconcile.data?.['results'] as Array<Record<string, unknown>>;
    expect(reconciledOrders).toHaveLength(1);
    expect(reconciledOrders[0]?.['ref_id']).toBe(atdRefId);
    expect(reconciledOrders[0]?.['state']).toBe('confirmed');

    // 2. DROP_BEFORE_ACCEPT: returns HTTP 502 and order is NOT booked
    const dbaRefId = crypto.randomUUID();
    srv.injectNextCallFault('place_option_order', 'DROP_BEFORE_ACCEPT');
    const dbaRes = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: spy601c,
      side: 'buy',
      position_effect: 'open',
      quantity: 1,
      price: '1.50',
      ref_id: dbaRefId,
    });
    expect(dbaRes.httpStatus).toBe(502);
    const dbaCheck = await client.callTool('get_option_orders', { ref_id: dbaRefId });
    expect((dbaCheck.data?.['results'] as unknown[] | undefined)?.length).toBe(0);

    // 3. RATE_LIMIT_HTTP_429 & RATE_LIMIT_MCP_IS_ERROR
    srv.injectNextCallFault('get_accounts', { type: 'RATE_LIMIT_HTTP_429', retryAfterSeconds: 7 });
    const rl429 = await client.callTool('get_accounts');
    expect(rl429.httpStatus).toBe(429);
    expect(rl429.headers.get('retry-after')).toBe('7');

    srv.injectNextCallFault('get_accounts', 'RATE_LIMIT_MCP_IS_ERROR');
    const rlMcp = await client.callTool('get_accounts');
    expect(rlMcp.httpStatus).toBe(200);
    expect(rlMcp.isError).toBe(true);
    expect(rlMcp.data).toMatchObject({ error: 'RATE_LIMITED', retry_after_seconds: 5 });

    // 4. AWAITING_APPROVAL: queues order with agent_initiated: true, placed_agent: 'user'
    srv.injectNextCallFault('place_option_order', 'AWAITING_APPROVAL');
    const qRes = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: spy601c,
      side: 'buy',
      position_effect: 'open',
      quantity: 1,
      price: '2.50', // would normally cross ask, but AWAITING_APPROVAL holds in queued
      ref_id: crypto.randomUUID(),
    });
    expect(qRes.isError).toBe(false);
    expect(qRes.data).toMatchObject({
      state: 'queued',
      agent_initiated: true,
      placed_agent: 'user',
    });

    // 5. setPartialFillOnCancel with positionLagReads=2 on seeded working STC 2x SPY 600C (ord-sim-0001)
    srv.setPartialFillOnCancel('ord-sim-0001', 1, 2);
    const cancelRes = await client.callTool('cancel_option_order', { order_id: 'ord-sim-0001' });
    expect(cancelRes.isError).toBe(false);
    expect(cancelRes.data).toMatchObject({
      state: 'cancelled',
      processed_quantity: '1.0000',
      canceled_quantity: '1.0000',
      pending_quantity: '0.0000',
    });

    // Lag read 1 & 2 still show pre-fill quantity 5.0000
    const spy600cId = buildOptionId('SPY', expWeekly, 600, 'call');
    for (let lagIdx = 0; lagIdx < 2; lagIdx++) {
      const pLag = await client.callTool('get_option_positions', { account_number: 'RH-AG-4821' });
      const list = pLag.data?.['results'] as Array<Record<string, unknown>>;
      expect(list.find((p) => p['option_id'] === spy600cId)?.['quantity']).toBe('5.0000');
    }
    // Read 3 catches up to post-fill quantity 4.0000!
    const pCaughtUp = await client.callTool('get_option_positions', { account_number: 'RH-AG-4821' });
    const caughtList = pCaughtUp.data?.['results'] as Array<Record<string, unknown>>;
    expect(caughtList.find((p) => p['option_id'] === spy600cId)?.['quantity']).toBe('4.0000');

    // 6. mutateToolSchema via HTTP /sim/control + tickMarket + SESSION_EXPIRED_404
    const ctrlMutate = await fetch(`${srv.getBaseUrl()}/sim/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'mutateToolSchema',
        toolName: 'place_option_order',
        removeRequired: ['ref_id'],
      }),
    });
    expect(ctrlMutate.status).toBe(200);
    const mutatedTools = await client.listTools();
    const placeSchema = mutatedTools.tools.find((t) => t.name === 'place_option_order');
    expect(placeSchema?.inputSchema.required).not.toContain('ref_id');

    srv.tickMarket(fixedNow + 60_000);
    expect(srv.getCallLog().length).toBeGreaterThan(5);

    srv.injectNextCallFault('get_accounts', 'SESSION_EXPIRED_404');
    const expiredSess = await client.callTool('get_accounts');
    expect(expiredSess.httpStatus).toBe(404);
    // Subsequent call with invalidated session ID also returns 404
    const stillExpired = await client.callTool('get_accounts');
    expect(stillExpired.httpStatus).toBe(404);
  });

  it('serves deterministic get_equity_historicals OHLCV candles ending at live simulated spot', async () => {
    const fixedNow = Date.UTC(2026, 11, 14, 17, 30);
    const srv = await createServer({ nowMs: fixedNow });
    const client = await performFullOAuthAndInit(srv);

    const histRes = await client.callTool('get_equity_historicals', {
      symbols: ['SPY', 'NVDA'],
      start_time: new Date(fixedNow - 7 * 86_400_000).toISOString(),
      interval: '5minute',
      bounds: 'regular',
    });
    expect(histRes.isError).toBe(false);
    expect(histRes.data?.['guide']).toBe('Simulated equity historicals');
    const dataObj = histRes.data?.['data'] as { results: Array<Record<string, unknown>> };
    expect(dataObj.results).toHaveLength(2);

    const spySeries = dataObj.results[0]!;
    expect(spySeries['symbol']).toBe('SPY');
    expect(spySeries['interval']).toBe('5minute');
    expect(spySeries['bounds']).toBe('regular');
    const bars = spySeries['bars'] as Array<Record<string, unknown>>;
    expect(bars.length).toBeGreaterThanOrEqual(80);
    expect(bars.length).toBeLessThanOrEqual(120);

    let prevTs = 0;
    for (const bar of bars) {
      const ts = Date.parse(String(bar['begins_at']));
      const o = Number(bar['open_price']);
      const h = Number(bar['high_price']);
      const l = Number(bar['low_price']);
      const c = Number(bar['close_price']);
      const v = Number(bar['volume']);
      expect(ts).toBeGreaterThan(prevTs);
      prevTs = ts;
      expect(o).toBeGreaterThan(0);
      expect(l).toBeGreaterThan(0);
      expect(h).toBeGreaterThanOrEqual(Math.max(o, c));
      expect(l).toBeLessThanOrEqual(Math.min(o, c));
      expect(v).toBeGreaterThanOrEqual(0);
      expect(bar['session']).toBe('reg');
    }

    // Final bar closes cleanly at SPY's live simulated spot price
    const liveSpy = srv.getSeedBrokerState().equityQuotes.get('SPY')!.lastPriceSubCents / 10_000;
    expect(Number(bars[bars.length - 1]!['close_price'])).toBeCloseTo(liveSpy, 4);

    // Cash index historicals (SPX/SPXW) anchor cleanly to simulated indexQuotes (not random ~$180 hash fallback)
    const idxHistRes = await client.callTool('get_equity_historicals', {
      symbols: ['SPX', 'SPXW', 'VIX'],
      start_time: new Date(fixedNow - 86_400_000).toISOString(),
      interval: '5minute',
      bounds: 'regular',
    });
    expect(idxHistRes.isError).toBe(false);
    const idxResults = (idxHistRes.data?.['data'] as { results: Array<Record<string, unknown>> } | undefined)?.results ?? [];
    const spxBars = idxResults.find((r) => r['symbol'] === 'SPX')!['bars'] as Array<Record<string, unknown>>;
    const spxwBars = idxResults.find((r) => r['symbol'] === 'SPXW')!['bars'] as Array<Record<string, unknown>>;
    const vixBars = idxResults.find((r) => r['symbol'] === 'VIX')!['bars'] as Array<Record<string, unknown>>;
    expect(Number(spxBars[spxBars.length - 1]!['close_price'])).toBeCloseTo(5842.5, 2);
    expect(Number(spxwBars[spxwBars.length - 1]!['close_price'])).toBeCloseTo(5842.5, 2);
    expect(Number(vixBars[vixBars.length - 1]!['close_price'])).toBeCloseTo(16.42, 2);
  });

  it('aligns get_option_positions option_ids filter, get_option_quotes high_fill_rate_*, get_option_orders average_price/state_group, and cancel account check', async () => {
    const fixedNow = Date.UTC(2026, 11, 14, 17, 30);
    const srv = await createServer({ nowMs: fixedNow });
    const client = await performFullOAuthAndInit(srv);
    const [, , expWeekly] = buildExpirations(fixedNow);
    const spy600c = buildOptionId('SPY', expWeekly, 600, 'call');
    const nvda140p = buildOptionId('NVDA', expWeekly, 140, 'put');

    // 1. get_option_positions supports option_ids comma-separated filter + type/option_type filters
    const filteredPos = await client.callTool('get_option_positions', {
      account_number: 'RH-AG-4821',
      option_ids: `${spy600c},${nvda140p}`,
    });
    expect(filteredPos.isError).toBe(false);
    const posItems = filteredPos.data?.['results'] as Array<Record<string, unknown>>;
    expect(posItems).toHaveLength(2);
    expect(new Set(posItems.map((p) => p['option_id']))).toEqual(new Set([spy600c, nvda140p]));

    const shortOnly = await client.callTool('get_option_positions', {
      account_number: 'RH-AG-4821',
      option_ids: `${spy600c},${nvda140p}`,
      type: 'short',
    });
    const shortItems = shortOnly.data?.['results'] as Array<Record<string, unknown>>;
    expect(shortItems).toHaveLength(1);
    expect(shortItems[0]?.['option_id']).toBe(nvda140p);

    // 2. get_option_quotes emits high_fill_rate_buy_price and high_fill_rate_sell_price within [bid, ask]
    srv.setQuote(spy600c, { bid: '2.00', ask: '2.20' });
    const qRes = await client.callTool('get_option_quotes', { instrument_ids: [spy600c] });
    expect(qRes.isError).toBe(false);
    const qItem = (qRes.data?.['results'] as Array<Record<string, unknown>> | undefined)?.[0]!;
    const hfrBuy = Number(qItem['high_fill_rate_buy_price']);
    const hfrSell = Number(qItem['high_fill_rate_sell_price']);
    expect(hfrBuy).toBeGreaterThanOrEqual(2.0);
    expect(hfrBuy).toBeLessThanOrEqual(2.2);
    expect(hfrSell).toBeGreaterThanOrEqual(2.0);
    expect(hfrSell).toBeLessThanOrEqual(2.2);
    expect(hfrBuy).toBeGreaterThanOrEqual(hfrSell);

    // 3. get_option_orders emits average_price on filled orders while preserving submitted limit price on price improvement
    const iwmCall = buildOptionId('IWM', expWeekly, 235, 'call');
    srv.setQuote(iwmCall, { bid: '1.90', ask: '2.00' });
    const filledOrder = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      option_id: iwmCall,
      side: 'buy',
      position_effect: 'open',
      quantity: 1,
      price: '2.10', // price-improved fill at ask 2.00
      ref_id: crypto.randomUUID(),
    });
    expect(filledOrder.isError).toBe(false);
    expect(filledOrder.data?.['state']).toBe('filled');
    expect(filledOrder.data?.['price']).toBe('2.10');
    expect(filledOrder.data?.['average_price']).toBe('2.00');

    // Open vs closed state_group filtering + null average_price on unfilled working orders
    const openOrders = await client.callTool('get_option_orders', {
      account_number: 'RH-AG-4821',
      state_group: 'open',
    });
    const openList = openOrders.data?.['results'] as Array<Record<string, unknown>>;
    expect(openList.every((o) => o['average_price'] === null)).toBe(true);

    const closedOrders = await client.callTool('get_option_orders', {
      account_number: 'RH-AG-4821',
      state_group: 'closed',
    });
    const closedList = closedOrders.data?.['results'] as Array<Record<string, unknown>>;
    expect(closedList.some((o) => o['id'] === filledOrder.data?.['id'] && o['average_price'] === '2.00')).toBe(
      true,
    );

    // 4. cancel_option_order rejects mismatched account_number
    const wrongAcctCancel = await client.callTool('cancel_option_order', {
      account_number: 'RH-PR-9104',
      order_id: 'ord-sim-0001',
    });
    expect(wrongAcctCancel.isError).toBe(true);
    expect(wrongAcctCancel.data?.['error']).toBe('ACCOUNT_MISMATCH');

    // 5. review_option_order detects 0DTE against simulated nowMs (not wall clock) and get_option_orders state filter is case-insensitive
    const [exp0] = buildExpirations(fixedNow);
    const spy0dteCall = buildOptionId('SPY', exp0, 598, 'call');
    const review0dte = await client.callTool('review_option_order', {
      account_number: 'RH-AG-4821',
      option_id: spy0dteCall,
      side: 'buy',
      position_effect: 'open',
      quantity: 1,
      price: '1.20',
    });
    expect(review0dte.isError).toBe(false);
    expect(review0dte.data?.['warnings']).toContain('0DTE contract expires today');

    const upperStateOrders = await client.callTool('get_option_orders', {
      account_number: 'RH-AG-4821',
      state: 'FILLED',
    });
    expect(upperStateOrders.isError).toBe(false);
    const upperList = upperStateOrders.data?.['results'] as Array<Record<string, unknown>>;
    expect(upperList.some((o) => o['id'] === filledOrder.data?.['id'])).toBe(true);
  });

  it('places multi-leg option spreads (working + filled), enforces idempotency, and surfaces them in get_option_orders', async () => {
    const fixedNow = Date.UTC(2026, 11, 14, 17, 30);
    const srv = await createServer({ nowMs: fixedNow });
    const client = await performFullOAuthAndInit(srv);

    const [, exp1] = buildExpirations(fixedNow);
    const longCall = buildOptionId('SPY', exp1, 598, 'call');
    const shortCall = buildOptionId('SPY', exp1, 602, 'call');

    // 1. Passive debit spread -> rests as confirmed working order
    const workingRefId = '11111111-2222-4333-8444-555555555501';
    const workingRes = await client.callTool('place_multi_leg_option_order', {
      account_number: 'RH-AG-4821',
      ref_id: workingRefId,
      direction: 'debit',
      price: '0.25',
      quantity: 2,
      time_in_force: 'gfd',
      opening_strategy: 'bull_call_spread',
      legs: [
        { option_id: longCall, side: 'buy', position_effect: 'open', ratio_quantity: 1 },
        { option_id: shortCall, side: 'sell', position_effect: 'open', ratio_quantity: 1 },
      ],
    });
    expect(workingRes.isError).toBe(false);
    expect(workingRes.data?.['state']).toBe('confirmed');
    expect(workingRes.data?.['direction']).toBe('debit');
    expect((workingRes.data?.['legs'] as unknown[] | undefined)?.length).toBe(2);

    // 2. Idempotent replay with same ref_id returns the exact same order
    const replayRes = await client.callTool('place_multi_leg_option_order', {
      account_number: 'RH-AG-4821',
      ref_id: workingRefId,
      direction: 'debit',
      price: '0.25',
      quantity: 2,
      time_in_force: 'gfd',
      opening_strategy: 'bull_call_spread',
      legs: [
        { option_id: longCall, side: 'buy', position_effect: 'open', ratio_quantity: 1 },
        { option_id: shortCall, side: 'sell', position_effect: 'open', ratio_quantity: 1 },
      ],
    });
    expect(replayRes.isError).toBe(false);
    expect(replayRes.data?.['id']).toBe(workingRes.data?.['id']);

    // 3. Conflicting payload with same ref_id fails with DUPLICATE_REF_ID_CONFLICT
    const conflictRes = await client.callTool('place_multi_leg_option_order', {
      account_number: 'RH-AG-4821',
      ref_id: workingRefId,
      direction: 'debit',
      price: '0.50',
      quantity: 2,
      legs: [
        { option_id: longCall, side: 'buy', position_effect: 'open', ratio_quantity: 1 },
        { option_id: shortCall, side: 'sell', position_effect: 'open', ratio_quantity: 1 },
      ],
    });
    expect(conflictRes.isError).toBe(true);
    expect(conflictRes.data?.['error']).toBe('DUPLICATE_REF_ID_CONFLICT');

    // 4. Aggressive debit spread crosses market -> fills immediately and updates positions
    const filledRes = await client.callTool('place_multi_leg_option_order', {
      account_number: 'RH-AG-4821',
      ref_id: '11111111-2222-4333-8444-555555555502',
      direction: 'debit',
      price: '50.00',
      quantity: 1,
      opening_strategy: 'bull_call_spread',
      legs: [
        { option_id: longCall, side: 'buy', position_effect: 'open', ratio_quantity: 1 },
        { option_id: shortCall, side: 'sell', position_effect: 'open', ratio_quantity: 1 },
      ],
    });
    expect(filledRes.isError).toBe(false);
    expect(filledRes.data?.['state']).toBe('filled');
    expect(filledRes.data?.['processed_quantity']).toBe('1.0000');

    // 5. Appears in get_option_orders
    const allOrders = await client.callTool('get_option_orders', { account_number: 'RH-AG-4821' });
    const list = allOrders.data?.['results'] as Array<Record<string, unknown>>;
    expect(list.some((o) => o['id'] === workingRes.data?.['id'] && o['state'] === 'confirmed')).toBe(true);
    expect(list.some((o) => o['id'] === filledRes.data?.['id'] && o['state'] === 'filled')).toBe(true);
  });

  it('P1-F1: get_option_instruments accepts ids/option_ids, multi-leg enforces min_ticks/working close-qty/conflicting direction, and equity tools enforce guards & safe decimal parsing', async () => {
    const fixedNow = Date.UTC(2026, 2, 23, 15, 30, 0);
    const srv = await createServer({ nowMs: fixedNow });
    const client = await performFullOAuthAndInit(srv);

    const [, , expWeekly] = buildExpirations(fixedNow);
    const spy600c = buildOptionId('SPY', expWeekly, 600, 'call');
    const spy602c = buildOptionId('SPY', expWeekly, 602, 'call');
    const spy598c = buildOptionId('SPY', expWeekly, 598, 'call');
    const tsla350c = buildOptionId('TSLA', expWeekly, 350, 'call');
    const tsla365c = buildOptionId('TSLA', expWeekly, 365, 'call');

    // 1. get_option_instruments exposes `ids` and `option_ids` and filters by CSV `ids` and array `option_ids`
    const listed = await client.listTools();
    const instTool = listed.tools.find((t) => t.name === 'get_option_instruments');
    expect(instTool).toBeDefined();
    expect(instTool?.inputSchema.properties).toHaveProperty('ids');
    expect(instTool?.inputSchema.properties).toHaveProperty('option_ids');

    const byCsvIds = await client.callTool('get_option_instruments', {
      ids: `${spy600c},${spy602c}`,
    });
    expect(byCsvIds.isError).toBe(false);
    const csvResults = (byCsvIds.data?.['results'] as Array<Record<string, unknown>>) ?? [];
    expect(csvResults.map((r) => r['id']).sort()).toEqual([spy600c, spy602c].sort());

    const byOptionIdsArr = await client.callTool('get_option_instruments', {
      option_ids: [spy600c, spy598c],
    });
    expect(byOptionIdsArr.isError).toBe(false);
    const arrResults = (byOptionIdsArr.data?.['results'] as Array<Record<string, unknown>>) ?? [];
    expect(arrResults.map((r) => r['id']).sort()).toEqual([spy598c, spy600c].sort());

    // 2a. Multi-leg conflicting direction: STO on seeded LONG 5x SPY 600C must reject without corrupting position
    const conflictingMl = await client.callTool('place_multi_leg_option_order', {
      account_number: 'RH-AG-4821',
      ref_id: 'f1-conflict-sto-spy600c',
      direction: 'debit',
      price: '50.00',
      quantity: 1,
      legs: [
        { option_id: spy598c, side: 'buy', position_effect: 'open', ratio_quantity: 1 },
        { option_id: spy600c, side: 'sell', position_effect: 'open', ratio_quantity: 1 },
      ],
    });
    expect(conflictingMl.isError).toBe(true);
    expect(conflictingMl.data?.['error']).toBe('CONFLICTING_POSITION_DIRECTION');

    const posAfterConflict = await client.callTool('get_option_positions', {
      account_number: 'RH-AG-4821',
      option_ids: spy600c,
    });
    const spyPos = ((posAfterConflict.data?.['results'] as Array<Record<string, unknown>>) ?? [])[0];
    expect(spyPos?.['quantity']).toBe('5.0000');
    expect(spyPos?.['type']).toBe('long');

    // 2b. Multi-leg min_ticks enforcement: TSLA >= $3.00 requires $0.10 increment ($3.05 is illegal)
    const offTickMl = await client.callTool('place_multi_leg_option_order', {
      account_number: 'RH-AG-4821',
      ref_id: 'f1-offtick-tsla',
      direction: 'debit',
      price: '3.05',
      quantity: 1,
      legs: [
        { option_id: tsla350c, side: 'buy', position_effect: 'open', ratio_quantity: 1 },
        { option_id: tsla365c, side: 'sell', position_effect: 'open', ratio_quantity: 1 },
      ],
    });
    expect(offTickMl.isError).toBe(true);
    expect(offTickMl.data?.['error']).toBe('INVALID_TICK_INCREMENT');

    // 2c. Multi-leg working close-qty locking:
    // Seeded LONG 5x SPY 600C already has working STC 2x (`ord-sim-0001`), so available is 3.
    // Closing 4x via multi-leg must reject with INSUFFICIENT_POSITION.
    const overCloseMl = await client.callTool('place_multi_leg_option_order', {
      account_number: 'RH-AG-4821',
      ref_id: 'f1-overclose-ml',
      direction: 'credit',
      price: '9.00',
      quantity: 4,
      legs: [
        { option_id: spy600c, side: 'sell', position_effect: 'close', ratio_quantity: 1 },
        { option_id: spy602c, side: 'buy', position_effect: 'open', ratio_quantity: 1 },
      ],
    });
    expect(overCloseMl.isError).toBe(true);
    expect(overCloseMl.data?.['error']).toBe('INSUFFICIENT_POSITION');

    // Resting multi-leg close of 2x SPY 600C succeeds (leaves 1 available) and counts toward computeWorkingCloseQty
    const restingCloseMl = await client.callTool('place_multi_leg_option_order', {
      account_number: 'RH-AG-4821',
      ref_id: 'f1-resting-close-ml',
      direction: 'credit',
      price: '99.00',
      quantity: 2,
      legs: [
        { option_id: spy600c, side: 'sell', position_effect: 'close', ratio_quantity: 1 },
        { option_id: spy602c, side: 'buy', position_effect: 'open', ratio_quantity: 1 },
      ],
    });
    expect(restingCloseMl.isError).toBe(false);
    expect(restingCloseMl.data?.['state']).toBe('confirmed');

    // Now single-leg STC 2x SPY 600C must reject (only 1 contract remains unlocked!)
    const overCloseSingle = await client.callTool('place_option_order', {
      account_number: 'RH-AG-4821',
      ref_id: 'f1-overclose-single-after-ml',
      option_id: spy600c,
      side: 'sell',
      position_effect: 'close',
      order_type: 'limit',
      quantity: 2,
      price: '99.00',
    });
    expect(overCloseSingle.isError).toBe(true);
    expect(overCloseSingle.data?.['error']).toBe('INSUFFICIENT_POSITION');

    // 3a. Equity place_equity_order: ref_id idempotency vs DUPLICATE_REF_ID_CONFLICT & safe decimal parsing
    const eqPlaceRes = await client.callTool('place_equity_order', {
      account_number: 'RH-AG-4821',
      ref_id: 'f1-eq-ref-1',
      symbol: 'AAPL',
      side: 'buy',
      order_type: 'limit',
      quantity: 2,
      price: '50.00',
      time_in_force: 'gfd',
    });
    expect(eqPlaceRes.httpStatus).toBe(200);
    expect(eqPlaceRes.isError).toBe(false);
    const placedEqOrder = eqPlaceRes.data?.['order'] as Record<string, unknown>;
    expect(placedEqOrder['state']).toBe('confirmed');
    const eqOrderId = String(placedEqOrder['id']);

    // Exact replay returns the same order
    const eqReplay = await client.callTool('place_equity_order', {
      account_number: 'RH-AG-4821',
      ref_id: 'f1-eq-ref-1',
      symbol: 'AAPL',
      side: 'buy',
      order_type: 'limit',
      quantity: 2,
      price: '50.00',
      time_in_force: 'gfd',
    });
    expect(eqReplay.isError).toBe(false);
    expect((eqReplay.data?.['order'] as Record<string, unknown> | undefined)?.['id']).toBe(eqOrderId);

    // Different payload with same ref_id returns DUPLICATE_REF_ID_CONFLICT
    const eqConflict = await client.callTool('place_equity_order', {
      account_number: 'RH-AG-4821',
      ref_id: 'f1-eq-ref-1',
      symbol: 'MSFT',
      side: 'buy',
      order_type: 'limit',
      quantity: 5,
      price: '50.00',
    });
    expect(eqConflict.isError).toBe(true);
    expect(eqConflict.data?.['error']).toBe('DUPLICATE_REF_ID_CONFLICT');

    // Malformed price returns structured MCP error (HTTP 200, isError: true), NOT HTTP 500
    const eqBadPrice = await client.callTool('place_equity_order', {
      account_number: 'RH-AG-4821',
      ref_id: 'f1-eq-bad-price',
      symbol: 'AAPL',
      side: 'buy',
      order_type: 'limit',
      quantity: 1,
      price: 'not-a-decimal',
    });
    expect(eqBadPrice.httpStatus).toBe(200);
    expect(eqBadPrice.isError).toBe(true);
    expect(eqBadPrice.data?.['error']).toBe('INVALID_PRICE');

    // 3b. Equity replace_equity_order: updates quantity + time_in_force, enforces guards & safe decimal parsing
    const eqReplaceBadPrice = await client.callTool('replace_equity_order', {
      account_number: 'RH-AG-4821',
      order_id: eqOrderId,
      price: 'abc',
    });
    expect(eqReplaceBadPrice.httpStatus).toBe(200);
    expect(eqReplaceBadPrice.isError).toBe(true);
    expect(eqReplaceBadPrice.data?.['error']).toBe('INVALID_PRICE');

    const eqReplaceWrongAcct = await client.callTool('replace_equity_order', {
      account_number: 'RH-PR-9104',
      order_id: eqOrderId,
      price: '51.00',
    });
    expect(eqReplaceWrongAcct.isError).toBe(true);
    expect(eqReplaceWrongAcct.data?.['error']).toBe('ACCOUNT_MISMATCH');

    const eqReplaceTooExpensive = await client.callTool('replace_equity_order', {
      account_number: 'RH-AG-4821',
      order_id: eqOrderId,
      price: '50.00',
      quantity: 100_000,
    });
    expect(eqReplaceTooExpensive.isError).toBe(true);
    expect(eqReplaceTooExpensive.data?.['error']).toBe('INSUFFICIENT_BUYING_POWER');

    const eqReplaceOk = await client.callTool('replace_equity_order', {
      account_number: 'RH-AG-4821',
      order_id: eqOrderId,
      price: '51.25',
      quantity: 3,
      time_in_force: 'gtc',
    });
    expect(eqReplaceOk.isError).toBe(false);
    const replacedOrd = eqReplaceOk.data?.['order'] as Record<string, unknown>;
    expect(replacedOrd['price']).toBe('51.25');
    expect(replacedOrd['quantity']).toBe('3');
    expect(replacedOrd['remaining_quantity']).toBe('3');
    expect(replacedOrd['time_in_force']).toBe('gtc');

    // 3c. Equity cancel_equity_order: rejects account mismatch and already-terminal orders
    const eqCancelWrongAcct = await client.callTool('cancel_equity_order', {
      account_number: 'RH-PR-9104',
      order_id: eqOrderId,
    });
    expect(eqCancelWrongAcct.isError).toBe(true);
    expect(eqCancelWrongAcct.data?.['error']).toBe('ACCOUNT_MISMATCH');

    const eqCancelOk = await client.callTool('cancel_equity_order', {
      account_number: 'RH-AG-4821',
      order_id: eqOrderId,
    });
    expect(eqCancelOk.isError).toBe(false);
    expect((eqCancelOk.data?.['order'] as Record<string, unknown> | undefined)?.['state']).toBe('cancelled');

    const eqCancelTerminal = await client.callTool('cancel_equity_order', {
      account_number: 'RH-AG-4821',
      order_id: eqOrderId,
    });
    expect(eqCancelTerminal.isError).toBe(true);
    expect(eqCancelTerminal.data?.['error']).toBe('ORDER_NOT_CANCELLABLE');
  });
});
