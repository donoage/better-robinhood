import {
  resolveIndexQuoteSymbol,
  type ChainSnapshot,
  type CockpitSnapshot,
  type OptionContractQuote,
  type OptionPosition,
  type OrderStateDeltaPayload,
  type QuoteDeltaPayload,
} from '@better-robinhood/shared';

function normalizeSymbolKey(symbol: string): string {
  return resolveIndexQuoteSymbol(symbol.trim().toUpperCase());
}

function isSameOptionQuote(cur: OptionContractQuote, next: OptionContractQuote): boolean {
  return (
    cur.quoteAsOfMs === next.quoteAsOfMs &&
    cur.bidSubCents === next.bidSubCents &&
    cur.askSubCents === next.askSubCents &&
    cur.markSubCents === next.markSubCents &&
    cur.lastTradeSubCents === next.lastTradeSubCents &&
    cur.priorCloseSubCents === next.priorCloseSubCents &&
    cur.highFillRateBuySubCents === next.highFillRateBuySubCents &&
    cur.highFillRateSellSubCents === next.highFillRateSellSubCents &&
    cur.quoteUpdatedAtMs === next.quoteUpdatedAtMs &&
    cur.settleOnOpen === next.settleOnOpen &&
    cur.bidSize === next.bidSize &&
    cur.askSize === next.askSize &&
    cur.volume === next.volume &&
    cur.openInterest === next.openInterest &&
    cur.delta === next.delta &&
    cur.gamma === next.gamma &&
    cur.theta === next.theta &&
    cur.vega === next.vega &&
    cur.impliedVolatility === next.impliedVolatility &&
    Boolean(cur.overnightMarkOnly) === Boolean(next.overnightMarkOnly) &&
    Boolean(cur.overnightStaleRth) === Boolean(next.overnightStaleRth)
  );
}

/**
 * Pure reducer applying a server QUOTE_DELTA frame onto the current CockpitSnapshot.
 * Enforces:
 * 1. Filters out placeholder UNKNOWN / 0-strike quotes.
 * 2. Preserves quoteAsOfMs monotonicity so older deltas never overwrite newer quotes.
 * 3. Preserves structural sharing for untouched strike rows & top-level fields.
 * 4. Guards account-scoped positions/triggers against activeAccountNumber switches.
 */
export function applyQuoteDeltaToSnapshot(
  cur: CockpitSnapshot | null,
  delta: QuoteDeltaPayload,
): CockpitSnapshot | null {
  if (!cur) return cur;

  const validDeltaQuotes = delta.optionQuotes.filter(
    (q) => q.symbol && q.symbol !== 'UNKNOWN' && q.strikeSubCents > 0,
  );
  const quoteMap =
    validDeltaQuotes.length > 0
      ? new Map(validDeltaQuotes.map((q) => [q.optionId, q]))
      : null;

  let nextActiveChain = cur.activeChain;
  if (cur.activeChain) {
    const chainMetaMatches =
      delta.activeChainUpdate !== undefined &&
      normalizeSymbolKey(delta.activeChainUpdate.symbol) ===
        normalizeSymbolKey(cur.activeChain.symbol) &&
      delta.activeChainUpdate.selectedExpiration === cur.activeChain.selectedExpiration;

    let strikesChanged = false;
    let nextStrikes = cur.activeChain.strikes;
    if (quoteMap && quoteMap.size > 0) {
      const mapped = cur.activeChain.strikes.map((row) => {
        const candCall = row.call ? quoteMap.get(row.call.optionId) : undefined;
        const candPut = row.put ? quoteMap.get(row.put.optionId) : undefined;
        const nextCall =
          candCall &&
          (!row.call ||
            (candCall.quoteAsOfMs >= row.call.quoteAsOfMs && !isSameOptionQuote(row.call, candCall)))
            ? candCall
            : undefined;
        const nextPut =
          candPut &&
          (!row.put ||
            (candPut.quoteAsOfMs >= row.put.quoteAsOfMs && !isSameOptionQuote(row.put, candPut)))
            ? candPut
            : undefined;
        if (!nextCall && !nextPut) return row;
        strikesChanged = true;
        return {
          ...row,
          call: nextCall ?? row.call,
          put: nextPut ?? row.put,
        };
      });
      if (strikesChanged) nextStrikes = mapped;
    }

    if (strikesChanged || chainMetaMatches) {
      const nextAsOf = chainMetaMatches
        ? Math.max(cur.activeChain.asOfMs, delta.activeChainUpdate!.asOfMs)
        : Math.max(cur.activeChain.asOfMs, delta.serverNowMs);
      nextActiveChain = {
        ...cur.activeChain,
        strikes: nextStrikes,
        asOfMs: nextAsOf,
        ...(chainMetaMatches && delta.activeChainUpdate!.underlyingPriceSubCents !== undefined
          ? { underlyingPriceSubCents: delta.activeChainUpdate!.underlyingPriceSubCents }
          : {}),
        ...(chainMetaMatches && delta.activeChainUpdate!.underlyingChangePct !== undefined
          ? { underlyingChangePct: delta.activeChainUpdate!.underlyingChangePct }
          : {}),
        ...(chainMetaMatches && delta.activeChainUpdate!.underlyingSparkline !== undefined
          ? { underlyingSparkline: delta.activeChainUpdate!.underlyingSparkline }
          : {}),
      };
    }
  }

  let underlyingChanged = false;
  for (const [sym, price] of Object.entries(delta.underlyingQuotes)) {
    if (cur.underlyingQuotes[sym] !== price) {
      underlyingChanged = true;
      break;
    }
  }
  const nextUnderlyingQuotes = underlyingChanged
    ? { ...cur.underlyingQuotes, ...delta.underlyingQuotes }
    : cur.underlyingQuotes;

  const accountMatches =
    delta.activeAccountNumber === undefined ||
    delta.activeAccountNumber === cur.activeAccountNumber;

  return {
    ...cur,
    serverNowMs: delta.serverNowMs,
    lastPollSuccessMs: delta.lastPollSuccessMs ?? cur.lastPollSuccessMs,
    lastQuotePollSuccessMs: delta.lastQuotePollSuccessMs ?? cur.lastQuotePollSuccessMs,
    activeChain: nextActiveChain,
    underlyingQuotes: nextUnderlyingQuotes,
    ...(accountMatches && delta.optionPositions ? { optionPositions: delta.optionPositions } : {}),
    ...(accountMatches && delta.equityPositions ? { equityPositions: delta.equityPositions } : {}),
    ...(accountMatches && delta.priceTriggers ? { priceTriggers: delta.priceTriggers } : {}),
  };
}

/**
 * Refreshes an already-loaded selectedQuoteFallback from a QUOTE_DELTA without ever installing
 * a placeholder UNKNOWN contract or overwriting identity metadata (symbol/expiration/strike/minTicks).
 */
export function applyQuoteDeltaToFallback(
  cur: OptionContractQuote | null,
  selectedOptionId: string | null,
  delta: QuoteDeltaPayload,
): OptionContractQuote | null {
  if (!cur || !selectedOptionId || cur.optionId !== selectedOptionId) return cur;
  const hit = delta.optionQuotes.find(
    (q) =>
      q.optionId === selectedOptionId &&
      q.symbol &&
      q.symbol !== 'UNKNOWN' &&
      q.strikeSubCents > 0,
  );
  if (!hit || hit.quoteAsOfMs < cur.quoteAsOfMs || isSameOptionQuote(cur, hit)) return cur;
  return {
    ...hit,
    chainId: cur.chainId,
    symbol: cur.symbol,
    expirationDate: cur.expirationDate,
    strikeSubCents: cur.strikeSubCents,
    optionType: cur.optionType,
    multiplier: cur.multiplier,
    minTicks: cur.minTicks,
  };
}

export function buildHeldQtyByOptionId(
  positions: readonly OptionPosition[],
  activeAccountNumber: string | null | undefined,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const pos of positions) {
    if (activeAccountNumber && pos.accountNumber !== activeAccountNumber) continue;
    if (pos.quantity <= 0) continue;
    const signed = pos.positionType === 'long' ? pos.quantity : -pos.quantity;
    map.set(pos.optionId, (map.get(pos.optionId) ?? 0) + signed);
  }
  return map;
}

export function rehydrateChainHeldQty(
  chain: ChainSnapshot,
  heldQtyByOptionId: ReadonlyMap<string, number>,
): ChainSnapshot {
  let changed = false;
  const strikes = chain.strikes.map((row) => {
    const nextCallQty = row.call ? (heldQtyByOptionId.get(row.call.optionId) ?? 0) : 0;
    const nextPutQty = row.put ? (heldQtyByOptionId.get(row.put.optionId) ?? 0) : 0;
    if (nextCallQty === row.heldCallQty && nextPutQty === row.heldPutQty) {
      return row;
    }
    changed = true;
    return {
      ...row,
      heldCallQty: nextCallQty,
      heldPutQty: nextPutQty,
    };
  });
  return changed ? { ...chain, strikes } : chain;
}

/**
 * Pure reducer applying a lightweight ORDER_STATE_DELTA frame onto the current CockpitSnapshot.
 * Updates ONLY brokerOrders, optionPositions, and rehydrated held call/put quantities on activeChain
 * while preserving structural sharing across underlyingQuotes, equityPositions, priceTriggers,
 * marketPulse, policy, accounts, and untouched strike rows.
 */
export function applyOrderStateDeltaToSnapshot(
  cur: CockpitSnapshot | null,
  delta: OrderStateDeltaPayload,
): CockpitSnapshot | null {
  if (!cur) return cur;
  if (delta.activeAccountNumber !== cur.activeAccountNumber) {
    return cur;
  }

  const nextActiveChain = cur.activeChain
    ? rehydrateChainHeldQty(
        cur.activeChain,
        buildHeldQtyByOptionId(delta.optionPositions, delta.activeAccountNumber),
      )
    : cur.activeChain;

  return {
    ...cur,
    serverNowMs: Math.max(cur.serverNowMs, delta.serverNowMs),
    brokerOrders: delta.brokerOrders,
    optionPositions: delta.optionPositions,
    equityOrders: delta.equityOrders ?? cur.equityOrders,
    equityPositions: delta.equityPositions ?? cur.equityPositions,
    activeChain: nextActiveChain,
  };
}
