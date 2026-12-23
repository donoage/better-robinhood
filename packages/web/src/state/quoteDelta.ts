import {
  resolveIndexQuoteSymbol,
  type ChainSnapshot,
  type CockpitSnapshot,
  type EquityPosition,
  type OptionContractQuote,
  type OptionPosition,
  type OrderStateDeltaPayload,
  type PriceTrigger,
  type QuoteDeltaPayload,
} from '@better-robinhood/shared';

export function isUnderlyingQuoteDetailEqual(
  a: NonNullable<CockpitSnapshot['underlyingQuoteDetails']>[string] | undefined,
  b: NonNullable<CockpitSnapshot['underlyingQuoteDetails']>[string] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.priceSubCents === b.priceSubCents &&
    a.regPriceSubCents === b.regPriceSubCents &&
    a.prevCloseSubCents === b.prevCloseSubCents &&
    a.changePct === b.changePct &&
    a.extPriceSubCents === b.extPriceSubCents &&
    a.extChangePct === b.extChangePct &&
    a.sessionLabel === b.sessionLabel
  );
}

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

function isSameOptionPosition(a: OptionPosition, b: OptionPosition): boolean {
  return (
    a.optionId === b.optionId &&
    a.accountNumber === b.accountNumber &&
    a.dte === b.dte &&
    a.settleOnOpen === b.settleOnOpen &&
    a.minTicks.belowTickSubCents === b.minTicks.belowTickSubCents &&
    a.minTicks.aboveTickSubCents === b.minTicks.aboveTickSubCents &&
    a.minTicks.cutoffPriceSubCents === b.minTicks.cutoffPriceSubCents &&
    a.quantity === b.quantity &&
    a.availableQty === b.availableQty &&
    a.workingCloseQty === b.workingCloseQty &&
    a.collateralHeldQty === b.collateralHeldQty &&
    a.pendingExerciseQty === b.pendingExerciseQty &&
    a.positionType === b.positionType &&
    a.averageCostPerShareSubCents === b.averageCostPerShareSubCents &&
    a.bidSubCents === b.bidSubCents &&
    a.askSubCents === b.askSubCents &&
    a.markSubCents === b.markSubCents &&
    a.lastTradeSubCents === b.lastTradeSubCents &&
    a.priorCloseSubCents === b.priorCloseSubCents &&
    a.marketValueCents === b.marketValueCents &&
    a.unrealizedPnlCents === b.unrealizedPnlCents &&
    a.unrealizedPnlPct === b.unrealizedPnlPct &&
    a.delta === b.delta &&
    a.gamma === b.gamma &&
    a.theta === b.theta &&
    a.vega === b.vega &&
    a.impliedVolatility === b.impliedVolatility &&
    a.openInterest === b.openInterest &&
    a.volume === b.volume &&
    a.quoteAsOfMs === b.quoteAsOfMs &&
    a.tradable === b.tradable &&
    Boolean(a.overnightMarkOnly) === Boolean(b.overnightMarkOnly) &&
    Boolean(a.overnightStaleRth) === Boolean(b.overnightStaleRth)
  );
}

function areOptionPositionsEqual(
  cur: readonly OptionPosition[],
  next: readonly OptionPosition[],
): boolean {
  if (cur === next) return true;
  if (cur.length !== next.length) return false;
  for (let i = 0; i < cur.length; i++) {
    if (!isSameOptionPosition(cur[i]!, next[i]!)) return false;
  }
  return true;
}

function isSameEquityPosition(a: EquityPosition, b: EquityPosition): boolean {
  return (
    a.symbol === b.symbol &&
    a.accountNumber === b.accountNumber &&
    a.quantity === b.quantity &&
    a.availableQty === b.availableQty &&
    a.workingCloseQty === b.workingCloseQty &&
    a.collateralHeldQty === b.collateralHeldQty &&
    a.pendingOptionsEventsQty === b.pendingOptionsEventsQty &&
    a.averageCostSubCents === b.averageCostSubCents &&
    a.lastPriceSubCents === b.lastPriceSubCents &&
    a.bidSubCents === b.bidSubCents &&
    a.askSubCents === b.askSubCents &&
    a.marketValueCents === b.marketValueCents &&
    a.totalPnlCents === b.totalPnlCents &&
    a.totalPnlPct === b.totalPnlPct &&
    a.dayPnlCents === b.dayPnlCents &&
    a.quoteAsOfMs === b.quoteAsOfMs &&
    a.tradable === b.tradable
  );
}

function areEquityPositionsEqual(
  cur: readonly EquityPosition[],
  next: readonly EquityPosition[],
): boolean {
  if (cur === next) return true;
  if (cur.length !== next.length) return false;
  for (let i = 0; i < cur.length; i++) {
    if (!isSameEquityPosition(cur[i]!, next[i]!)) return false;
  }
  return true;
}

function isSamePriceTrigger(a: PriceTrigger, b: PriceTrigger): boolean {
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.condition === b.condition &&
    a.priceBasis === b.priceBasis &&
    a.triggerRole === b.triggerRole &&
    a.ocoGroupId === b.ocoGroupId &&
    a.quantity === b.quantity &&
    a.exitPercent === b.exitPercent &&
    a.exitStyle === b.exitStyle &&
    a.confirmTicks === b.confirmTicks &&
    a.targetUnderlyingSubCents === b.targetUnderlyingSubCents &&
    a.trailOffsetSubCents === b.trailOffsetSubCents &&
    a.trailPercentBps === b.trailPercentBps &&
    a.trailWatermarkSubCents === b.trailWatermarkSubCents &&
    a.consecutiveHits === b.consecutiveHits &&
    a.lastObservedUnderlyingSubCents === b.lastObservedUnderlyingSubCents &&
    a.firedOrderId === b.firedOrderId &&
    a.statusReason === b.statusReason &&
    a.updatedAtMs === b.updatedAtMs
  );
}

function arePriceTriggersEqual(
  cur: readonly PriceTrigger[],
  next: readonly PriceTrigger[],
): boolean {
  if (cur === next) return true;
  if (cur.length !== next.length) return false;
  for (let i = 0; i < cur.length; i++) {
    if (!isSamePriceTrigger(cur[i]!, next[i]!)) return false;
  }
  return true;
}

function areNumbersEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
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
      const nextUnderlyingPrice =
        chainMetaMatches && delta.activeChainUpdate!.underlyingPriceSubCents !== undefined
          ? delta.activeChainUpdate!.underlyingPriceSubCents
          : cur.activeChain.underlyingPriceSubCents;
      const nextUnderlyingChangePct =
        chainMetaMatches && delta.activeChainUpdate!.underlyingChangePct !== undefined
          ? delta.activeChainUpdate!.underlyingChangePct
          : cur.activeChain.underlyingChangePct;
      const incomingSpark =
        chainMetaMatches && delta.activeChainUpdate!.underlyingSparkline !== undefined
          ? delta.activeChainUpdate!.underlyingSparkline
          : cur.activeChain.underlyingSparkline;
      const nextSparkline = areNumbersEqual(cur.activeChain.underlyingSparkline, incomingSpark)
        ? cur.activeChain.underlyingSparkline
        : incomingSpark;

      const metaChanged =
        nextAsOf !== cur.activeChain.asOfMs ||
        nextUnderlyingPrice !== cur.activeChain.underlyingPriceSubCents ||
        nextUnderlyingChangePct !== cur.activeChain.underlyingChangePct ||
        nextSparkline !== cur.activeChain.underlyingSparkline;

      if (strikesChanged || metaChanged) {
        nextActiveChain = {
          ...cur.activeChain,
          strikes: nextStrikes,
          asOfMs: nextAsOf,
          underlyingPriceSubCents: nextUnderlyingPrice,
          underlyingChangePct: nextUnderlyingChangePct,
          underlyingSparkline: nextSparkline,
        };
      }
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

  let underlyingDetailsChanged = false;
  if (delta.underlyingQuoteDetails) {
    const curDetails = cur.underlyingQuoteDetails ?? {};
    for (const [sym, nextDet] of Object.entries(delta.underlyingQuoteDetails)) {
      if (!isUnderlyingQuoteDetailEqual(curDetails[sym], nextDet)) {
        underlyingDetailsChanged = true;
        break;
      }
    }
  }
  const nextUnderlyingQuoteDetails =
    underlyingDetailsChanged && delta.underlyingQuoteDetails
      ? { ...(cur.underlyingQuoteDetails ?? {}), ...delta.underlyingQuoteDetails }
      : cur.underlyingQuoteDetails;

  const accountMatches =
    delta.activeAccountNumber === undefined ||
    delta.activeAccountNumber === cur.activeAccountNumber;

  const nextOptionPositions =
    accountMatches &&
    delta.optionPositions &&
    !areOptionPositionsEqual(cur.optionPositions, delta.optionPositions)
      ? delta.optionPositions
      : cur.optionPositions;
  const nextEquityPositions =
    accountMatches &&
    delta.equityPositions &&
    !areEquityPositionsEqual(cur.equityPositions, delta.equityPositions)
      ? delta.equityPositions
      : cur.equityPositions;
  const nextPriceTriggers =
    accountMatches &&
    delta.priceTriggers &&
    !arePriceTriggersEqual(cur.priceTriggers, delta.priceTriggers)
      ? delta.priceTriggers
      : cur.priceTriggers;

  const nextLastPollMs = delta.lastPollSuccessMs ?? cur.lastPollSuccessMs;
  const nextLastQuotePollMs = delta.lastQuotePollSuccessMs ?? cur.lastQuotePollSuccessMs;
  if (
    nextActiveChain === cur.activeChain &&
    nextUnderlyingQuotes === cur.underlyingQuotes &&
    nextUnderlyingQuoteDetails === cur.underlyingQuoteDetails &&
    nextOptionPositions === cur.optionPositions &&
    nextEquityPositions === cur.equityPositions &&
    nextPriceTriggers === cur.priceTriggers &&
    nextLastPollMs === cur.lastPollSuccessMs &&
    nextLastQuotePollMs === cur.lastQuotePollSuccessMs
  ) {
    return cur;
  }

  return {
    ...cur,
    serverNowMs: delta.serverNowMs,
    lastPollSuccessMs: nextLastPollMs,
    lastQuotePollSuccessMs: nextLastQuotePollMs,
    activeChain: nextActiveChain,
    underlyingQuotes: nextUnderlyingQuotes,
    ...(nextUnderlyingQuoteDetails !== undefined
      ? { underlyingQuoteDetails: nextUnderlyingQuoteDetails }
      : {}),
    optionPositions: nextOptionPositions,
    equityPositions: nextEquityPositions,
    priceTriggers: nextPriceTriggers,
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
  let hasDiff = false;
  for (let i = 0; i < chain.strikes.length; i += 1) {
    const row = chain.strikes[i]!;
    const nextCallQty = row.call ? (heldQtyByOptionId.get(row.call.optionId) ?? 0) : 0;
    const nextPutQty = row.put ? (heldQtyByOptionId.get(row.put.optionId) ?? 0) : 0;
    if (nextCallQty !== row.heldCallQty || nextPutQty !== row.heldPutQty) {
      hasDiff = true;
      break;
    }
  }
  if (!hasDiff) return chain;
  const strikes = chain.strikes.map((row) => {
    const nextCallQty = row.call ? (heldQtyByOptionId.get(row.call.optionId) ?? 0) : 0;
    const nextPutQty = row.put ? (heldQtyByOptionId.get(row.put.optionId) ?? 0) : 0;
    if (nextCallQty === row.heldCallQty && nextPutQty === row.heldPutQty) {
      return row;
    }
    return {
      ...row,
      heldCallQty: nextCallQty,
      heldPutQty: nextPutQty,
    };
  });
  return { ...chain, strikes };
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
