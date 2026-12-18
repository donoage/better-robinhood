import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OAuthManager } from '../auth/oauthManager.js';
import { KeychainTokenStore } from '../auth/tokenStore.js';
import { OfficialRobinhoodMcpClient } from '../mcp/officialMcpClient.js';
import { RateGovernor, RequestLane } from '../mcp/rateGovernor.js';

const PROBE_HOST = '127.0.0.1';
const PROBE_PORT = Number(process.env['RH_PROBE_PORT'] ?? 41973);
const MCP_URL = process.env['RH_MCP_URL'] ?? 'https://agent.robinhood.com/mcp/trading';

function openInBrowser(url: string): Promise<void> {
  return new Promise((resolveDone) => {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    execFile(cmd, [url], () => {
      resolveDone();
    });
  });
}

function waitForOAuthCallback(host: string, port: number): Promise<{ code: string; state: string }> {
  return new Promise((resolveCallback, rejectCallback) => {
    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', `http://${host}:${port}`);
      if (reqUrl.pathname !== '/oauth/callback') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not found');
        return;
      }

      const error = reqUrl.searchParams.get('error');
      const code = reqUrl.searchParams.get('code') ?? '';
      const state = reqUrl.searchParams.get('state') ?? '';

      if (error || !code || !state) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body><h2>OAuth Failed</h2><p>Missing code/state or authorization denied.</p></body></html>');
        server.close();
        rejectCallback(new Error(`OAuth callback failed: ${error ?? 'missing code/state'}`));
        return;
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><body style="font-family:system-ui;padding:24px"><h2>Robinhood MCP Probe Authenticated</h2><p>You may close this tab and return to your terminal.</p></body></html>',
      );
      server.close();
      resolveCallback({ code, state });
    });

    server.on('error', rejectCallback);
    server.listen({ host, port, exclusive: true });
  });
}

function collectKeys(obj: unknown): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  return Object.keys(obj as Record<string, unknown>).sort();
}

function extractFirstItem(raw: unknown, keys: string[]): Record<string, unknown> | null {
  if (Array.isArray(raw)) {
    const first = raw[0];
    return first && typeof first === 'object' ? (first as Record<string, unknown>) : null;
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    for (const k of keys) {
      const v = rec[k];
      if (Array.isArray(v) && v[0] && typeof v[0] === 'object') {
        return v[0] as Record<string, unknown>;
      }
    }
    return rec;
  }
  return null;
}

async function runProbe(): Promise<void> {
  const redirectUri = `http://${PROBE_HOST}:${PROBE_PORT}/oauth/callback`;
  const tokenStore = new KeychainTokenStore();
  const rateGovernor = new RateGovernor();
  const oauthManager = new OAuthManager({
    mcpUrl: MCP_URL,
    redirectUri,
    tokenStore,
  });

  process.stdout.write(`\n[M0 Probe] Target MCP URL: ${MCP_URL}\n`);
  process.stdout.write(`[M0 Probe] Token store backend: ${tokenStore.backendName}\n`);

  const hasExisting = await oauthManager.hasValidOrRefreshableSession();
  if (!hasExisting || process.env['RH_PROBE_FORCE_LOGIN'] === '1') {
    process.stdout.write(`[M0 Probe] Starting OAuth 2.1 DCR + PKCE S256 login on ${redirectUri}...\n`);
    const callbackPromise = waitForOAuthCallback(PROBE_HOST, PROBE_PORT);
    const { authorizeUrl } = await oauthManager.startAuth();
    process.stdout.write(`[M0 Probe] Opening Robinhood authorization URL in browser...\n`);
    process.stdout.write(`[M0 Probe] If browser did not open, visit:\n  ${authorizeUrl}\n\n`);
    await openInBrowser(authorizeUrl);
    const { code, state } = await callbackPromise;
    await oauthManager.handleCallback(code, state);
    process.stdout.write(`[M0 Probe] OAuth tokens saved atomically (${tokenStore.backendName}).\n`);
  } else {
    process.stdout.write('[M0 Probe] Reusing existing Keychain OAuth session.\n');
  }

  const mcpClient = new OfficialRobinhoodMcpClient({
    mcpUrl: MCP_URL,
    oauthManager,
    rateGovernor,
  });

  try {
    const schemaValidation = await mcpClient.connect();
    const caps = schemaValidation.capabilities;

    process.stdout.write(`\n[M0 Probe] SchemaGuard valid: ${schemaValidation.valid}\n`);
    process.stdout.write(`[M0 Probe] Tools discovered: ${caps.toolNames.length}\n`);
    process.stdout.write(`[M0 Probe] Schema fingerprint: ${caps.schemaFingerprint}\n`);
    process.stdout.write(
      `[M0 Probe] Optional tools: replace_option_order=${caps.hasReplaceOptionOrder}, review_option_order=${caps.hasReviewOptionOrder}, market_orders=${caps.hasMarketOptionOrders}, market_hours=${caps.marketHoursToolName ?? 'none'}\n`,
    );

    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../');
    const outPath = resolve(repoRoot, 'docs/robinhood-mcp-schema-snapshot.json');
    mkdirSync(dirname(outPath), { recursive: true });

    const structuralProbes: Record<string, unknown> = {
      accountCount: 0,
      accountFlags: [],
      rawAccountKeys: [],
      portfolioKeys: [],
      optionPositionKeys: [],
      averagePriceUnitCheck: { sampled: false },
      spyChainKeys: [],
      spyMinTicksStructure: null,
      quoteAllKeys: [],
      quoteTimestampKeys: [],
      probeError: null,
    };

    // Strictly sanitized non-secret, zero-PII structural snapshot
    const snapshot = {
      probedAtIso: new Date().toISOString(),
      mcpEndpointHost: new URL(MCP_URL).host,
      schemaValid: schemaValidation.valid,
      schemaMismatchReason: schemaValidation.reason,
      schemaFingerprint: caps.schemaFingerprint,
      toolCount: caps.toolNames.length,
      optionalCapabilities: {
        hasReplaceOptionOrder: caps.hasReplaceOptionOrder,
        hasReviewOptionOrder: caps.hasReviewOptionOrder,
        hasMarketOptionOrders: caps.hasMarketOptionOrders,
        hasMarketHours: caps.hasMarketHours,
        marketHoursToolName: caps.marketHoursToolName,
      },
      tools: schemaValidation.tools
        .map((t) => ({
          name: t.name,
          description: t.description ?? '',
          inputSchema: t.inputSchema,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      structuralProbes,
    };

    // Write full tools/list schema snapshot IMMEDIATELY after connect() before running read probes
    writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');

    try {
      // Strictly READ-ONLY calls below
      const rawAccounts = await mcpClient.callToolRaw('get_accounts', {}, { lane: RequestLane.INTERACTIVE, idempotent: true });
      const accounts = await mcpClient.getAccounts(RequestLane.INTERACTIVE);
      const primaryAccount = accounts.find((a) => a.agenticAllowed) ?? accounts[0] ?? null;

      structuralProbes['accountCount'] = accounts.length;
      structuralProbes['accountFlags'] = accounts.map((a, idx) => ({
        index: idx,
        type: a.type,
        brokerageAccountType: a.brokerageAccountType,
        agenticAllowed: a.agenticAllowed,
        optionLevel: a.optionLevel,
        state: a.state,
      }));
      structuralProbes['rawAccountKeys'] = collectKeys(extractFirstItem(rawAccounts, ['results', 'accounts', 'data']));

      if (primaryAccount) {
        const rawPort = await mcpClient.callToolRaw(
          'get_portfolio',
          { account_number: primaryAccount.accountNumber },
          { lane: RequestLane.INTERACTIVE, idempotent: true },
        );
        structuralProbes['portfolioKeys'] = collectKeys(rawPort);

        const rawPos = await mcpClient.callToolRaw(
          'get_option_positions',
          { account_number: primaryAccount.accountNumber, nonzero: true },
          { lane: RequestLane.INTERACTIVE, idempotent: true },
        );
        const firstPos = extractFirstItem(rawPos, ['results', 'positions', 'option_positions', 'data']);
        if (firstPos) {
          structuralProbes['optionPositionKeys'] = collectKeys(firstPos);
          const rawAvg = Number(firstPos['average_price']);
          const mult = Number(firstPos['trade_value_multiplier'] ?? 100);
          structuralProbes['averagePriceUnitCheck'] = {
            sampled: true,
            hasAveragePriceField: 'average_price' in firstPos,
            averagePriceSign: Number.isFinite(rawAvg) ? (rawAvg < 0 ? 'negative' : rawAvg > 0 ? 'positive' : 'zero') : 'non-numeric',
            tradeValueMultiplier: Number.isFinite(mult) ? mult : null,
            positionTypeField: firstPos['type'] ?? null,
          };
        }
      }

      const rawChain = await mcpClient.callToolRaw(
        'get_option_chains',
        { symbol: 'SPY' },
        { lane: RequestLane.INTERACTIVE, idempotent: true },
      );
      const firstChain = extractFirstItem(rawChain, ['results', 'chains', 'option_chains', 'data']);
      structuralProbes['spyChainKeys'] = collectKeys(firstChain);
      structuralProbes['spyMinTicksStructure'] = firstChain?.['min_ticks'] ?? null;

      // Sample 1 quote if SPY chain has an expiration to verify quote timestamp keys
      const chain = await mcpClient.getOptionChains('SPY', RequestLane.INTERACTIVE);
      if (chain && chain.expirations.length > 0) {
        const insts = await mcpClient.getOptionInstruments(
          { symbol: 'SPY', chainId: chain.chainId, expirationDate: chain.expirations[0]! },
          RequestLane.INTERACTIVE,
        );
        if (insts.length > 0) {
          const rawQ = await mcpClient.callToolRaw(
            'get_option_quotes',
            { instrument_ids: [insts[0]!.optionId] },
            { lane: RequestLane.INTERACTIVE, idempotent: true },
          );
          const firstQ = extractFirstItem(rawQ, ['results', 'quotes', 'option_quotes', 'data']);
          const quoteAllKeys = collectKeys(firstQ);
          structuralProbes['quoteAllKeys'] = quoteAllKeys;
          structuralProbes['quoteTimestampKeys'] = quoteAllKeys.filter((k) => /time|date|at|ts|as_of|updated/i.test(k));
        }
      }
    } catch (probeErr) {
      structuralProbes['probeError'] = probeErr instanceof Error ? probeErr.message : String(probeErr);
      throw probeErr;
    } finally {
      writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    }

    process.stdout.write('\n[M0 Probe] Sanitized Structural Summary (Zero PII / Zero Tokens):\n');
    process.stdout.write(
      JSON.stringify(
        {
          toolCount: snapshot.toolCount,
          schemaValid: snapshot.schemaValid,
          optionalCapabilities: snapshot.optionalCapabilities,
          accountFlags: snapshot.structuralProbes['accountFlags'],
          averagePriceUnitCheck: snapshot.structuralProbes['averagePriceUnitCheck'],
          spyMinTicksStructure: snapshot.structuralProbes['spyMinTicksStructure'],
          quoteTimestampKeys: snapshot.structuralProbes['quoteTimestampKeys'],
          snapshotSavedTo: outPath,
        },
        null,
        2,
      ) + '\n',
    );
  } finally {
    await mcpClient.disconnect();
    rateGovernor.dispose();
  }
}

runProbe().catch((err) => {
  process.stderr.write(`[M0 Probe] Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
