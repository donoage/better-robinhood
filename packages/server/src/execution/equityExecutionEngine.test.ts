import { describe, expect, it } from 'vitest';
import type { OfficialRobinhoodMcpClient } from '../mcp/officialMcpClient.js';
import type { SqliteLedger } from '../storage/sqliteLedger.js';
import { EquityExecutionEngine } from './equityExecutionEngine.js';

describe('EquityExecutionEngine cancelEpochBySymbol cap', () => {
  it('bounds cancelEpochBySymbol to 1000 entries with LRU eviction while preserving active chase symbols', () => {
    const engine = new EquityExecutionEngine({
      mcpClient: {} as OfficialRobinhoodMcpClient,
      ledger: {} as SqliteLedger,
      getAccount: () => null,
      getPortfolio: () => null,
      getEquityQuote: () => null,
      fetchFreshEquityQuote: async () => null,
      getEquityPositions: () => [],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });

    const internal = engine as unknown as {
      bumpSymbolCancelEpoch: (symbol: string) => void;
      cancelEpochBySymbol: Map<string, number>;
      activeChaseControllers: Map<string, Set<AbortController>>;
    };

    // Pin SYM0 with an active chase controller so eviction skips it; empty set on SYM_EMPTY must NOT pin it
    internal.bumpSymbolCancelEpoch('SYM0');
    internal.activeChaseControllers.set('SYM0', new Set([new AbortController()]));
    internal.bumpSymbolCancelEpoch('SYM_EMPTY');
    internal.activeChaseControllers.set('SYM_EMPTY', new Set());

    for (let i = 1; i <= 1_200; i++) {
      internal.bumpSymbolCancelEpoch(`SYM${i}`);
    }

    expect(internal.cancelEpochBySymbol.size).toBeLessThanOrEqual(1_000);
    // Pinned active chase symbol and most recently bumped symbols are retained; oldest inactive & empty-set evicted
    expect(internal.cancelEpochBySymbol.has('SYM0')).toBe(true);
    expect(internal.cancelEpochBySymbol.has('SYM_EMPTY')).toBe(false);
    expect(internal.cancelEpochBySymbol.has('SYM1')).toBe(false);
    expect(internal.cancelEpochBySymbol.has('SYM1200')).toBe(true);

    engine.close();
  });
});
