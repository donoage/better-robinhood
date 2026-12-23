import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  GexProfileResponseSchema,
  getEasternParts,
  type ChainSnapshot,
  type GexProfileResponse,
  type OptionContractQuote,
} from '@better-robinhood/shared';
import { computeGexProfile } from '../../analytics/gexProfile.js';
import { AbortError } from '../../clock.js';
import type {
  OfficialRobinhoodMcpClient,
  OptionInstrumentInfo,
} from '../../mcp/officialMcpClient.js';
import { RequestLane } from '../../mcp/rateGovernor.js';

const GEX_SYMBOL_RE = /^[A-Z0-9.^/-]{1,16}$/;
const GEX_CACHE_TTL_MS = 30_000;
const GEX_CACHE_MAX_ENTRIES = 32;
const GEX_QUOTE_CHUNK_SIZE = 50;

export type GexMcpClient = Pick<
  OfficialRobinhoodMcpClient,
  'getOptionChains' | 'getOptionInstruments' | 'getOptionQuotes' | 'getEquityQuotes'
>;

export interface GexRouteDeps {
  mcpClient: GexMcpClient;
  getCachedSpotSubCents: (symbol: string) => number;
  getActiveChain: () => ChainSnapshot | null;
  clock: { now(): number };
  sendDomainError: (reply: FastifyReply, err: unknown) => FastifyReply;
}

interface GexCacheEntry {
  data: GexProfileResponse;
  fetchedAtMs: number;
}

function parseBoundedIntParam(
  raw: unknown,
  name: string,
  defaultVal: number,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: defaultVal };
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    return { ok: false, error: `${name} must be an integer between ${min} and ${max}` };
  }
  return { ok: true, value: parsed };
}

function selectStrikesAroundSpot(
  instruments: readonly OptionInstrumentInfo[],
  spotSubCents: number,
  strikeRadius: number,
): OptionInstrumentInfo[] {
  const uniqueStrikesSet = new Set<number>();
  for (const inst of instruments) {
    if (Number.isFinite(inst.strikeSubCents) && inst.strikeSubCents > 0) {
      uniqueStrikesSet.add(inst.strikeSubCents);
    }
  }
  const sortedStrikes = Array.from(uniqueStrikesSet).sort((a, b) => a - b);
  if (sortedStrikes.length === 0) return [];

  const anchorSubCents =
    spotSubCents > 0
      ? spotSubCents
      : sortedStrikes[Math.floor(sortedStrikes.length / 2)]!;

  let atmIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < sortedStrikes.length; i++) {
    const dist = Math.abs(sortedStrikes[i]! - anchorSubCents);
    if (dist < bestDist) {
      bestDist = dist;
      atmIdx = i;
    }
  }

  const startIdx = Math.max(0, atmIdx - strikeRadius);
  const endIdx = Math.min(sortedStrikes.length, atmIdx + strikeRadius + 1);
  const allowedStrikes = new Set(sortedStrikes.slice(startIdx, endIdx));

  return instruments.filter((inst) => allowedStrikes.has(inst.strikeSubCents));
}

function extractActiveChainQuotes(chain: ChainSnapshot): OptionContractQuote[] {
  const quotes: OptionContractQuote[] = [];
  for (const row of chain.strikes) {
    if (row.call) quotes.push(row.call);
    if (row.put) quotes.push(row.put);
  }
  return quotes;
}

function inferMedianStrikeSubCents(quotes: readonly OptionContractQuote[]): number {
  const strikes = Array.from(
    new Set(
      quotes
        .map((q) => q.strikeSubCents)
        .filter((s) => Number.isFinite(s) && s > 0),
    ),
  ).sort((a, b) => a - b);
  if (strikes.length === 0) return 0;
  return strikes[Math.floor(strikes.length / 2)]!;
}

export function registerGexRoutes(app: FastifyInstance, deps: GexRouteDeps): void {
  const { mcpClient, getCachedSpotSubCents, getActiveChain, clock, sendDomainError } = deps;

  const cache = new Map<string, GexCacheEntry>();
  const inFlight = new Map<string, Promise<GexProfileResponse | null>>();

  const getCacheEntry = (key: string, nowMs: number): GexProfileResponse | null => {
    const entry = cache.get(key);
    if (!entry) return null;
    if (nowMs - entry.fetchedAtMs >= GEX_CACHE_TTL_MS) {
      cache.delete(key);
      return null;
    }
    // Refresh LRU recency
    cache.delete(key);
    cache.set(key, entry);
    return entry.data;
  };

  const setCacheEntry = (key: string, data: GexProfileResponse, fetchedAtMs: number): void => {
    cache.delete(key);
    cache.set(key, { data, fetchedAtMs });
    while (cache.size > GEX_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  };

  app.get('/api/v1/charts/gex-profile', async (req, reply) => {
    try {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const rawSymbol = typeof q['symbol'] === 'string' ? q['symbol'].trim().toUpperCase() : '';
      if (!rawSymbol || !GEX_SYMBOL_RE.test(rawSymbol)) {
        return reply.code(400).send({
          error: 'Invalid or missing symbol parameter',
          code: 'VALIDATION_ERROR',
        });
      }

      const expParsed = parseBoundedIntParam(q['expirations'], 'expirations', 2, 1, 4);
      if (!expParsed.ok) {
        return reply.code(400).send({ error: expParsed.error, code: 'VALIDATION_ERROR' });
      }
      const expCount = expParsed.value;

      const radiusParsed = parseBoundedIntParam(q['strikeRadius'], 'strikeRadius', 25, 5, 40);
      if (!radiusParsed.ok) {
        return reply.code(400).send({ error: radiusParsed.error, code: 'VALIDATION_ERROR' });
      }
      const strikeRadius = radiusParsed.value;

      const cacheKey = `${rawSymbol}:${expCount}:${strikeRadius}`;
      const nowMs = clock.now();

      const cached = getCacheEntry(cacheKey, nowMs);
      if (cached) {
        return reply.code(200).send(cached);
      }

      // Fast path: reuse fresh active chain directly with 0 extra MCP calls when expCount === 1
      const activeChain = getActiveChain();
      if (
        expCount === 1 &&
        activeChain &&
        activeChain.symbol.trim().toUpperCase() === rawSymbol &&
        activeChain.strikes.length > 0 &&
        nowMs - activeChain.asOfMs < GEX_CACHE_TTL_MS
      ) {
        const fastQuotes = extractActiveChainQuotes(activeChain);
        const fastSpot =
          activeChain.underlyingPriceSubCents > 0
            ? activeChain.underlyingPriceSubCents
            : getCachedSpotSubCents(rawSymbol) || inferMedianStrikeSubCents(fastQuotes);
        const expirationsIncluded = activeChain.selectedExpiration
          ? [activeChain.selectedExpiration]
          : [];
        const availableExpirations =
          activeChain.expirations.length > 0 ? activeChain.expirations : expirationsIncluded;

        const profile = GexProfileResponseSchema.parse(
          computeGexProfile({
            symbol: rawSymbol,
            spotSubCents: fastSpot,
            quotes: fastQuotes,
            expirationsIncluded,
            availableExpirations,
            asOfMs: activeChain.asOfMs,
          }),
        );
        setCacheEntry(cacheKey, profile, nowMs);
        return reply.code(200).send(profile);
      }

      let pending = inFlight.get(cacheKey);
      if (!pending) {
        pending = (async (): Promise<GexProfileResponse | null> => {
          const chainMeta = await mcpClient.getOptionChains(rawSymbol, RequestLane.INTERACTIVE);
          if (!chainMeta || chainMeta.expirations.length === 0) {
            return null;
          }

          const todayEt = getEasternParts(clock.now()).dateStr;
          const sortedExpirations = [...new Set(chainMeta.expirations)].sort();
          const upcomingExpirations = sortedExpirations.filter((exp) => exp >= todayEt);
          const availableExpirations =
            upcomingExpirations.length > 0 ? upcomingExpirations : sortedExpirations;
          const selectedExpirations = availableExpirations.slice(0, expCount);

          let spotSubCents = getCachedSpotSubCents(rawSymbol);
          if (spotSubCents <= 0) {
            const curActive = getActiveChain();
            if (
              curActive &&
              curActive.symbol.trim().toUpperCase() === rawSymbol &&
              curActive.underlyingPriceSubCents > 0
            ) {
              spotSubCents = curActive.underlyingPriceSubCents;
            }
          }
          if (spotSubCents <= 0) {
            const eqQuotes = await mcpClient.getEquityQuotes(
              [rawSymbol],
              RequestLane.INTERACTIVE,
            );
            const eq = eqQuotes.get(rawSymbol) ?? eqQuotes.values().next().value;
            if (eq) {
              if (eq.lastPriceSubCents > 0) {
                spotSubCents = eq.lastPriceSubCents;
              } else if (eq.bidSubCents > 0 && eq.askSubCents > 0) {
                spotSubCents = Math.round((eq.bidSubCents + eq.askSubCents) / 2);
              } else if (eq.priorCloseSubCents > 0) {
                spotSubCents = eq.priorCloseSubCents;
              }
            }
          }

          const instrumentsByExp = await Promise.all(
            selectedExpirations.map((expirationDate) => {
              const chainId = chainMeta.chainIdByExpiration?.[expirationDate] ?? chainMeta.chainId;
              return mcpClient.getOptionInstruments(
                {
                  symbol: rawSymbol,
                  chainId,
                  expirationDate,
                  ...(spotSubCents > 0
                    ? {
                        stopAboveStrikeSubCents: spotSubCents,
                        minStrikesAboveSpot: strikeRadius + 2,
                      }
                    : {}),
                },
                RequestLane.INTERACTIVE,
              );
            }),
          );

          const instrumentHints = new Map<string, OptionInstrumentInfo>();
          const dedupedOptionIds: string[] = [];
          const seenOptionIds = new Set<string>();

          for (const expInstruments of instrumentsByExp) {
            const filtered = selectStrikesAroundSpot(expInstruments, spotSubCents, strikeRadius);
            for (const inst of filtered) {
              if (!inst.optionId || seenOptionIds.has(inst.optionId)) continue;
              seenOptionIds.add(inst.optionId);
              dedupedOptionIds.push(inst.optionId);
              instrumentHints.set(inst.optionId, inst);
            }
          }

          const chunks: string[][] = [];
          for (let i = 0; i < dedupedOptionIds.length; i += GEX_QUOTE_CHUNK_SIZE) {
            chunks.push(dedupedOptionIds.slice(i, i + GEX_QUOTE_CHUNK_SIZE));
          }

          const quoteMaps = await Promise.all(
            chunks.map((chunk) =>
              mcpClient.getOptionQuotes(
                chunk,
                RequestLane.INTERACTIVE,
                instrumentHints,
                undefined,
                GEX_QUOTE_CHUNK_SIZE,
              ),
            ),
          );

          const quotes: OptionContractQuote[] = [];
          for (const map of quoteMaps) {
            for (const quote of map.values()) {
              quotes.push(quote);
            }
          }

          if (spotSubCents <= 0) {
            spotSubCents = inferMedianStrikeSubCents(quotes);
          }

          const computedAtMs = clock.now();
          const profile = GexProfileResponseSchema.parse(
            computeGexProfile({
              symbol: rawSymbol,
              spotSubCents,
              quotes,
              expirationsIncluded: selectedExpirations,
              availableExpirations,
              asOfMs: computedAtMs,
            }),
          );
          setCacheEntry(cacheKey, profile, computedAtMs);
          return profile;
        })().finally(() => {
          inFlight.delete(cacheKey);
        });
        inFlight.set(cacheKey, pending);
      }

      const result = await pending;
      if (!result) {
        return reply.code(404).send({
          error: `No option chain available for ${rawSymbol}`,
          code: 'NO_OPTION_CHAIN',
        });
      }
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof AbortError) {
        return reply.code(409).send({
          error: 'GEX request aborted',
          code: 'REQUEST_ABORTED',
        });
      }
      return sendDomainError(reply, err);
    }
  });
}
