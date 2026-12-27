import { describe, expect, it } from 'vitest';
import { COMPANION_TOOLS, matchesCompanionToolQuery } from './companionTools';

describe('COMPANION_TOOLS', () => {
  it('exposes BigEarnings and BigTape with canonical HTTPS origins and attribution params', () => {
    expect(COMPANION_TOOLS.map((tool) => tool.id)).toEqual(['bigearnings', 'bigtape']);

    const byId = new Map(COMPANION_TOOLS.map((tool) => [tool.id, tool]));
    const bigEarnings = byId.get('bigearnings');
    const bigTape = byId.get('bigtape');

    expect(bigEarnings).toBeDefined();
    expect(bigTape).toBeDefined();

    for (const [tool, expectedHost] of [
      [bigEarnings!, 'bigearnings.ai'],
      [bigTape!, 'bigtape.app'],
    ] as const) {
      const parsed = new URL(tool.url);
      expect(parsed.protocol).toBe('https:');
      expect(parsed.hostname).toBe(expectedHost);
      expect(parsed.searchParams.get('utm_source')).toBe('better-robinhood');
      expect(parsed.searchParams.get('utm_medium')).toBe('app');
      expect(tool.domain).toBe(expectedHost);
      expect(tool.tagline.trim().length).toBeGreaterThan(0);
      expect(tool.description.trim().length).toBeGreaterThan(0);
      expect(tool.keywords.length).toBeGreaterThan(0);
    }
  });

  it('matches explicit companion queries via word-prefix without hijacking unrelated stock tickers', () => {
    const matchIds = (query: string) => {
      const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
      return COMPANION_TOOLS.filter((tool) => matchesCompanionToolQuery(tool, tokens)).map(
        (tool) => tool.id,
      );
    };

    expect(matchIds('')).toEqual(['bigearnings', 'bigtape']);
    expect(matchIds('bigearnings')).toEqual(['bigearnings']);
    expect(matchIds('bigearnings.ai')).toEqual(['bigearnings']);
    expect(matchIds('earnings transcripts')).toEqual(['bigearnings']);
    expect(matchIds('bigtape')).toEqual(['bigtape']);
    expect(matchIds('bigtape.app')).toEqual(['bigtape']);
    expect(matchIds('dark pool')).toEqual(['bigtape']);
    expect(matchIds('companion')).toEqual(['bigearnings', 'bigtape']);

    // Common tickers that previously matched substrings in prose descriptions
    for (const ticker of ['UAL', 'NU', 'ALLY', 'LIT', 'SHIP', 'DAN', 'CRI']) {
      expect(matchIds(ticker)).toEqual([]);
    }
  });
});
