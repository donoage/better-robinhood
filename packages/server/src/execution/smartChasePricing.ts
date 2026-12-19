import {
  computeSideFavorableMidSubCents,
  getTickForPrice,
  isTightOneTickSpread,
  roundToTick,
  stepPriceByTicks,
  type MinTicks,
  type OptionContractQuote,
  type OptionSide,
} from '@better-robinhood/shared';

export interface SmartChaseMicrostructure {
  highFillRateBuySubCents?: number | null;
  highFillRateSellSubCents?: number | null;
  bidSize?: number | null;
  askSize?: number | null;
  positionEffect?: 'open' | 'close';
  smartFastPace?: boolean;
}

/**
 * Exact piecewise tick count between tick-aligned `safeBid` and `safeAsk` across `minTicks.cutoffPriceSubCents`.
 * Guarantees BUY and SELL compute identical spread widths when straddling a tick boundary (e.g. $2.85 x $3.20 = 3 + 2 = 5 ticks).
 */
export function countSpreadTicks(safeBid: number, safeAsk: number, minTicks: MinTicks): number {
  if (safeAsk <= safeBid) return 0;
  const belowTick = Math.max(100, minTicks.belowTickSubCents);
  const aboveTick = Math.max(100, minTicks.aboveTickSubCents);
  const cutoff = minTicks.cutoffPriceSubCents;
  if (cutoff <= 0 || belowTick === aboveTick || safeAsk <= cutoff) {
    return Math.max(1, Math.round((safeAsk - safeBid) / belowTick));
  }
  if (safeBid >= cutoff) {
    return Math.max(1, Math.round((safeAsk - safeBid) / aboveTick));
  }
  const belowSpan = Math.max(0, cutoff - safeBid);
  const aboveSpan = Math.max(0, safeAsk - cutoff);
  return Math.max(1, Math.round(belowSpan / belowTick + aboveSpan / aboveTick));
}

/**
 * Builds a spread-aware, microstructure-calibrated, tick-valid best-price chase ladder optimized
 * for BOTH price improvement and fast fills:
 * - Tight 1-tick spreads (`safeAsk - safeBid <= tick`): direct `[touch]` (1-RTT fill, avoids queue adverse selection).
 * - Narrow 2–5 tick spreads: 2-step `[start, touch]` (inside NBBO for #1 price priority, then touch in 1 hop).
 * - Wide >= 6 tick spreads: at most 3 levels `[start, intermediate, touch]` (capped at `min(maxSteps, 3)`).
 * - Incorporates optional Robinhood high-fill-rate price hints (strictly clamped inside `[safeBid, safeAsk]` and tick-aligned),
 *   order-book `bidSize`/`askSize` imbalance, and closing-exit / fast-pace urgency.
 * - Every price is strictly tick-valid and floored at `>= tick` (never $0.00).
 */
export function buildSmartChaseLadder(
  side: OptionSide,
  bidSubCents: number,
  askSubCents: number,
  minTicks: MinTicks,
  maxSteps = 3,
  microstructure?: SmartChaseMicrostructure,
): number[] {
  const minFloor = Math.max(100, minTicks.belowTickSubCents);
  const stepsLimit = Math.max(1, Math.min(3, maxSteps));
  const safeBid = bidSubCents > 0 ? Math.max(minFloor, roundToTick(bidSubCents, minTicks, 'down')) : 0;
  const safeAsk = askSubCents > 0 ? Math.max(minFloor, roundToTick(askSubCents, minTicks, 'up')) : 0;
  const touch = side === 'buy' ? (safeAsk || safeBid) : (safeBid || safeAsk);
  if (touch <= 0) return [];

  if (safeBid <= 0 || safeAsk <= 0 || safeAsk <= safeBid) {
    return [Math.max(minFloor, touch)];
  }

  const passiveMid = Math.max(minFloor, computeSideFavorableMidSubCents(side, safeBid, safeAsk, minTicks));
  const spread = safeAsk - safeBid;

  // Tight 1-tick spread: direct [touch] for immediate 1-RTT fill (no passive queue-wait adverse selection)
  if (isTightOneTickSpread(safeBid, safeAsk, minTicks)) {
    return [Math.max(minFloor, touch)];
  }

  const spreadTicks = Math.max(2, countSpreadTicks(safeBid, safeAsk, minTicks));
  const oneTickInsideTouch =
    side === 'buy'
      ? Math.max(safeBid, stepPriceByTicks(safeAsk, -1, minTicks))
      : Math.min(safeAsk, stepPriceByTicks(safeBid, 1, minTicks));

  let startPrice = passiveMid;
  let alignedHfrCandidate: number | null = null;

  if (microstructure) {
    const bidSize = microstructure.bidSize ?? 0;
    const askSize = microstructure.askSize ?? 0;
    const hasBookSizes = bidSize > 0 && askSize > 0;
    const imbalance = hasBookSizes ? (bidSize - askSize) / (bidSize + askSize) : 0;
    const hasStrongFavorableImbalance =
      hasBookSizes && ((side === 'buy' && imbalance <= -0.5) || (side === 'sell' && imbalance >= 0.5));

    const isPatientWideOpen =
      microstructure.positionEffect === 'open' &&
      !microstructure.smartFastPace &&
      spreadTicks >= 6 &&
      stepsLimit >= 3;
    // When liquidity is heavily stacked in our favor on a wide patient open, tighten Step 1's HFR cap
    // from 65% to 55% of spread so we capture deeper midpoint price improvement before stepping closer.
    const step1HfrCapFraction = hasStrongFavorableImbalance ? 0.55 : 0.65;
    const step1HfrBound = isPatientWideOpen
      ? side === 'buy'
        ? Math.min(
            oneTickInsideTouch,
            Math.max(passiveMid, roundToTick(safeBid + Math.round(spread * step1HfrCapFraction), minTicks, 'down')),
          )
        : Math.max(
            oneTickInsideTouch,
            Math.min(passiveMid, roundToTick(safeAsk - Math.round(spread * step1HfrCapFraction), minTicks, 'up')),
          )
      : stepsLimit >= 2
        ? oneTickInsideTouch
        : touch;

    // 1. High-fill-rate hint strictly clamped inside [safeBid, safeAsk] and tick-aligned.
    //    On wide 3-step patient opening entries (>=6 ticks, open, !fastPace), cap Step 1's HFR jump
    //    at <=65% (<=55% under strong favorable book imbalance) of the spread so we still test meaningful
    //    mid improvement on Step 1 and use HFR on Step 2.
    //    Closing exits (STC/BTC) and fastPace jump straight up to alignedHfr (capped at 1 tick inside touch).
    const rawHfr =
      side === 'buy'
        ? microstructure.highFillRateBuySubCents
        : microstructure.highFillRateSellSubCents;
    if (typeof rawHfr === 'number' && Number.isFinite(rawHfr) && rawHfr > 0) {
      const clampedHfr = Math.max(safeBid, Math.min(safeAsk, rawHfr));
      const alignedHfr = Math.max(
        safeBid,
        Math.min(
          safeAsk,
          roundToTick(clampedHfr, minTicks, side === 'buy' ? 'down' : 'up'),
        ),
      );
      alignedHfrCandidate = alignedHfr;
      if (side === 'buy' && alignedHfr > startPrice) {
        startPrice = Math.min(alignedHfr, step1HfrBound);
      } else if (side === 'sell' && alignedHfr < startPrice) {
        startPrice = Math.max(alignedHfr, step1HfrBound);
      }
    }

    // 2. Order-book size imbalance nudges 1 tick (or 2 ticks on extreme >0.70 adverse imbalance on
    //    wide >=6-tick spreads) toward touch when book pressure runs against us, clamped to
    //    step1HfrBound so patient wide opens never breach their Step 1 cap.
    if (hasBookSizes) {
      const nudgeBound = isPatientWideOpen
        ? step1HfrBound
        : stepsLimit >= 2
          ? oneTickInsideTouch
          : side === 'buy'
            ? safeAsk
            : safeBid;
      if (side === 'buy' && imbalance > 0.35) {
        const nudgeTicks = imbalance > 0.7 && spreadTicks >= 6 ? 2 : 1;
        const nudged = stepPriceByTicks(startPrice, nudgeTicks, minTicks);
        startPrice = Math.min(nudged, nudgeBound);
      } else if (side === 'sell' && imbalance < -0.35) {
        const nudgeTicks = imbalance < -0.7 && spreadTicks >= 6 ? 2 : 1;
        const nudged = stepPriceByTicks(startPrice, -nudgeTicks, minTicks);
        startPrice = Math.max(nudged, nudgeBound);
      }
    }

    // 3. Closing-exit urgency (STC/BTC) or explicit smartFastPace rounds toward touch inside NBBO
    if (microstructure.positionEffect === 'close' || microstructure.smartFastPace) {
      const rawMid = (safeBid + safeAsk) / 2;
      const urgentMid =
        side === 'buy'
          ? Math.min(
              stepsLimit >= 2 ? oneTickInsideTouch : safeAsk,
              Math.max(safeBid, roundToTick(Math.ceil(rawMid), minTicks, 'up')),
            )
          : Math.max(
              stepsLimit >= 2 ? oneTickInsideTouch : safeBid,
              Math.min(safeAsk, roundToTick(Math.floor(rawMid), minTicks, 'down')),
            );
      if (side === 'buy') {
        startPrice = Math.max(startPrice, urgentMid);
        if (microstructure.smartFastPace && spreadTicks >= 4 && startPrice < oneTickInsideTouch) {
          startPrice = Math.min(oneTickInsideTouch, stepPriceByTicks(startPrice, 1, minTicks));
        }
      } else {
        startPrice = Math.min(startPrice, urgentMid);
        if (microstructure.smartFastPace && spreadTicks >= 4 && startPrice > oneTickInsideTouch) {
          startPrice = Math.max(oneTickInsideTouch, stepPriceByTicks(startPrice, -1, minTicks));
        }
      }
    }

    // Final strict clamp inside [safeBid, safeAsk] and tick alignment
    startPrice = Math.max(
      minFloor,
      Math.max(
        safeBid,
        Math.min(safeAsk, roundToTick(startPrice, minTicks, side === 'buy' ? 'down' : 'up')),
      ),
    );
  }

  if (stepsLimit === 1) {
    return [startPrice];
  }

  const ladder: number[] = [startPrice];

  // 2-5 tick spreads: 2-step [start, touch] (1 hop). >= 6 tick spreads: add 1 intermediate level (<= 3 total).
  // Prefer Robinhood's aligned high-fill-rate level as Step 2 when it sits strictly between startPrice and touch.
  if (spreadTicks >= 6 && stepsLimit >= 3) {
    const intermediateRaw = Math.round((startPrice + touch) / 2);
    let intermediate = Math.max(
      minFloor,
      roundToTick(intermediateRaw, minTicks, side === 'buy' ? 'down' : 'up'),
    );
    if (
      alignedHfrCandidate !== null &&
      (side === 'buy'
        ? alignedHfrCandidate > startPrice && alignedHfrCandidate < touch
        : alignedHfrCandidate < startPrice && alignedHfrCandidate > touch)
    ) {
      intermediate = Math.max(minFloor, alignedHfrCandidate);
    }
    const monotonic =
      side === 'buy'
        ? intermediate > startPrice && intermediate < touch
        : intermediate < startPrice && intermediate > touch;
    if (monotonic) {
      ladder.push(intermediate);
    }
  }

  if (ladder[ladder.length - 1] !== touch) {
    ladder.push(Math.max(minFloor, touch));
  }

  return ladder.slice(0, stepsLimit);
}

/**
 * Re-prices a SMART chase walk step against the CURRENT live NBBO while enforcing an
 * asymmetric slippage collar anchored to `initialTouchSubCents`:
 * - Opening (`positionEffect === 'open'`): strict `max(2 ticks, 3% of initialTouch)` protects entries.
 * - Closing (`positionEffect === 'close'`): wide `max(5 ticks, 15% of initialTouch)` ensures exits fill fast while blocking $0.01 stub quotes.
 * - BUY: never walks worse than `min(liveAsk, initialTouch + collarAllowance)`.
 * - SELL: never walks worse than `max(liveBid, max(tickSize, initialTouch - collarAllowance))`.
 */
export function computeLiveSmartChaseTarget(params: {
  side: OptionSide;
  positionEffect?: 'open' | 'close';
  liveBidSubCents: number;
  liveAskSubCents: number;
  minTicks: MinTicks;
  initialTouchSubCents: number;
  stepIndex: number;
  totalSteps: number;
  currentRestingPriceSubCents?: number;
  liveHighFillRateBuySubCents?: number | null;
  liveHighFillRateSellSubCents?: number | null;
  liveBidSize?: number | null;
  liveAskSize?: number | null;
}): number | null {
  const {
    side,
    positionEffect = 'open',
    liveBidSubCents,
    liveAskSubCents,
    minTicks,
    initialTouchSubCents,
    stepIndex,
    totalSteps,
    currentRestingPriceSubCents,
    liveHighFillRateBuySubCents,
    liveHighFillRateSellSubCents,
    liveBidSize,
    liveAskSize,
  } = params;
  const minFloor = Math.max(100, minTicks.belowTickSubCents);
  const safeBid = liveBidSubCents > 0 ? Math.max(minFloor, roundToTick(liveBidSubCents, minTicks, 'down')) : 0;
  const safeAsk = liveAskSubCents > 0 ? Math.max(minFloor, roundToTick(liveAskSubCents, minTicks, 'up')) : 0;
  // Never substitute the opposite side's price when our crossing touch is $0.00 (no liquidity on our side)
  if ((side === 'buy' && safeAsk <= 0) || (side === 'sell' && safeBid <= 0)) {
    return null;
  }
  const liveTouch = side === 'buy' ? safeAsk : safeBid;

  const liveMid =
    safeBid > 0 && safeAsk > safeBid
      ? Math.max(minFloor, computeSideFavorableMidSubCents(side, safeBid, safeAsk, minTicks))
      : liveTouch;

  const isLiveTightOneTick =
    safeBid > 0 && safeAsk > safeBid && isTightOneTickSpread(safeBid, safeAsk, minTicks);

  let liveProgressiveTarget: number;
  if (isLiveTightOneTick) {
    // Live spread collapsed to 1 tick: target touch directly (still bounded by asymmetric slippage collar below)
    liveProgressiveTarget = liveTouch;
  } else {
    const restingAnchor =
      typeof currentRestingPriceSubCents === 'number' && currentRestingPriceSubCents > 0
        ? currentRestingPriceSubCents
        : liveMid;
    const rawEffectiveBase =
      side === 'buy' ? Math.max(liveMid, restingAnchor) : Math.min(liveMid, restingAnchor);
    const effectiveBase =
      safeBid > 0 && safeAsk > safeBid
        ? Math.max(safeBid, Math.min(safeAsk, rawEffectiveBase))
        : liveTouch;

    const progress = Math.min(1, Math.max(0, (stepIndex + 1) / Math.max(1, totalSteps)));
    const rawProgressive = effectiveBase + (liveTouch - effectiveBase) * progress;
    liveProgressiveTarget = Math.max(
      minFloor,
      roundToTick(rawProgressive, minTicks, side === 'buy' ? 'down' : 'up'),
    );

    // On intermediate walk hops (before final touch), incorporate live Robinhood high_fill_rate and
    // order-book imbalance strictly inside touch (<= oneTickInsideTouch) so Step 2 tests actual fill
    // liquidity without overpaying past live HFR or jumping all the way to the touch prematurely.
    if (progress < 1 && safeBid > 0 && safeAsk > safeBid) {
      const oneTickInsideTouch =
        side === 'buy'
          ? Math.max(safeBid, stepPriceByTicks(safeAsk, -1, minTicks))
          : Math.min(safeAsk, stepPriceByTicks(safeBid, 1, minTicks));
      const rawLiveHfr = side === 'buy' ? liveHighFillRateBuySubCents : liveHighFillRateSellSubCents;
      let usedLiveHfr = false;
      if (typeof rawLiveHfr === 'number' && Number.isFinite(rawLiveHfr) && rawLiveHfr > 0) {
        const alignedLiveHfr = Math.max(
          safeBid,
          Math.min(
            safeAsk,
            roundToTick(Math.max(safeBid, Math.min(safeAsk, rawLiveHfr)), minTicks, side === 'buy' ? 'down' : 'up'),
          ),
        );
        // Use live HFR directly whenever it strictly advances from the resting price while staying inside touch
        if (side === 'buy' && alignedLiveHfr > restingAnchor && alignedLiveHfr < safeAsk) {
          liveProgressiveTarget = alignedLiveHfr;
          usedLiveHfr = true;
        } else if (side === 'sell' && alignedLiveHfr < restingAnchor && alignedLiveHfr > safeBid) {
          liveProgressiveTarget = alignedLiveHfr;
          usedLiveHfr = true;
        }
      }
      if (!usedLiveHfr && liveBidSize && liveAskSize && liveBidSize > 0 && liveAskSize > 0) {
        const imbalance = (liveBidSize - liveAskSize) / (liveBidSize + liveAskSize);
        if (side === 'buy' && imbalance > 0.35 && liveProgressiveTarget < oneTickInsideTouch) {
          liveProgressiveTarget = Math.min(oneTickInsideTouch, stepPriceByTicks(liveProgressiveTarget, 1, minTicks));
        } else if (side === 'sell' && imbalance < -0.35 && liveProgressiveTarget > oneTickInsideTouch) {
          liveProgressiveTarget = Math.max(oneTickInsideTouch, stepPriceByTicks(liveProgressiveTarget, -1, minTicks));
        }
      }

      // Prevent tick-rounding stall: if progressive interpolation rounded right back to our current
      // resting price while strictly inside liveTouch, advance 1 tick toward liveTouch so we never
      // waste an entire dwell cycle sitting at the exact same price.
      if (side === 'buy' && liveProgressiveTarget <= restingAnchor && restingAnchor < liveTouch) {
        liveProgressiveTarget = Math.min(liveTouch, stepPriceByTicks(restingAnchor, 1, minTicks));
      } else if (side === 'sell' && liveProgressiveTarget >= restingAnchor && restingAnchor > liveTouch) {
        liveProgressiveTarget = Math.max(liveTouch, stepPriceByTicks(restingAnchor, -1, minTicks));
      }
    }
  }

  const anchorTouch = initialTouchSubCents > 0 ? initialTouchSubCents : liveTouch;
  const tickSize = getTickForPrice(anchorTouch, minTicks);
  const collarAllowance =
    positionEffect === 'close'
      ? Math.max(5 * tickSize, Math.round(anchorTouch * 0.15))
      : Math.max(2 * tickSize, Math.round(anchorTouch * 0.03));

  if (side === 'buy') {
    const collarCap = Math.max(minFloor, roundToTick(anchorTouch + collarAllowance, minTicks, 'down'));
    const liveCap = safeAsk > 0 ? safeAsk : liveTouch;
    return Math.max(minFloor, roundToTick(Math.min(liveProgressiveTarget, liveCap, collarCap), minTicks, 'down'));
  }

  let rawCollarFloor = Math.max(tickSize, anchorTouch - collarAllowance);
  if (positionEffect === 'close' && anchorTouch >= 3 * tickSize) {
    const stubFloor = Math.max(
      2 * tickSize,
      roundToTick(Math.round(anchorTouch * 0.5), minTicks, 'up'),
    );
    rawCollarFloor = Math.max(rawCollarFloor, stubFloor);
  }
  const collarFloor = Math.max(minFloor, roundToTick(rawCollarFloor, minTicks, 'up'));
  const liveFloor = safeBid > 0 ? safeBid : liveTouch;
  return Math.max(minFloor, roundToTick(Math.max(liveProgressiveTarget, liveFloor, collarFloor), minTicks, 'up'));
}

/**
 * Computes the automatic per-step dwell interval for SMART best-price chase with zero manual knobs:
 * - Honors explicit caller overrides (`explicitIntervalMs`) when provided.
 * - Uses a fast `110ms` base (floor `90ms`) when `isTouchRepriceCheck` is true (order already
 *   submitted at touch, running only a 1-step fill-verify / live-NBBO re-price check).
 * - Keeps exits/closes fast (`175–250ms` base, floor `100ms`, hard-capped at `450ms`) so protective exits never drag.
 * - Adapts opening entries to live spread width in ticks (front-loaded patience on Step 1 where midpoint
 *   price improvement is largest, accelerating on follow-up steps) while subtracting a bounded wire-flight
 *   credit (`0.45 * clampedRttMs`) when live broker RTT EWMA is positive so exchange-book resting time stays
 *   full without redundant local sleeping.
 */
export function computeAdaptiveSmartDwellMs(params: {
  explicitIntervalMs?: number;
  positionEffect: 'open' | 'close';
  spreadTicks: number;
  stepIndex: number;
  smartFastPace?: boolean;
  brokerRttEwmaMs?: number;
  availableTotalTokens?: number;
  isTouchRepriceCheck?: boolean;
}): number {
  const {
    explicitIntervalMs,
    positionEffect,
    spreadTicks,
    stepIndex,
    smartFastPace = false,
    brokerRttEwmaMs = 0,
    availableTotalTokens,
    isTouchRepriceCheck = false,
  } = params;

  if (typeof explicitIntervalMs === 'number' && Number.isFinite(explicitIntervalMs) && explicitIntervalMs > 0) {
    return Math.round(explicitIntervalMs);
  }

  let baseMs: number;
  let minFloorMs: number;
  if (isTouchRepriceCheck) {
    baseMs = 110;
    minFloorMs = 90;
  } else if (positionEffect === 'close') {
    baseMs = smartFastPace ? 175 : stepIndex === 0 ? 250 : 200;
    minFloorMs = 100;
  } else {
    const ticks = Math.max(1, Math.round(spreadTicks));
    if (ticks <= 3) {
      baseMs = stepIndex === 0 ? 320 : 240;
    } else if (ticks <= 7) {
      baseMs = stepIndex === 0 ? 520 : 350;
    } else {
      baseMs = stepIndex === 0 ? 700 : stepIndex === 1 ? 480 : 350;
    }
    if (smartFastPace) {
      baseMs = Math.round(baseMs * 0.72);
    }
    minFloorMs = 120;
  }

  let wireFlightCreditMs = 0;
  if (typeof brokerRttEwmaMs === 'number' && Number.isFinite(brokerRttEwmaMs) && brokerRttEwmaMs > 0) {
    const clampedRttMs = Math.min(2_000, brokerRttEwmaMs);
    wireFlightCreditMs = Math.min(Math.max(0, baseMs - minFloorMs), Math.round(clampedRttMs * 0.45));
  }

  const lowTokenBufferMs =
    typeof availableTotalTokens === 'number' && availableTotalTokens < 2
      ? positionEffect === 'close'
        ? 100
        : 200
      : 0;

  const rawMs = baseMs - wireFlightCreditMs + lowTokenBufferMs;
  const maxMs = isTouchRepriceCheck ? 250 : positionEffect === 'close' ? 450 : 1_200;
  return Math.max(minFloorMs, Math.min(maxMs, Math.round(rawMs)));
}

export function computeQuoteSpreadTicks(quote: OptionContractQuote | null | undefined): number {
  if (!quote || quote.bidSubCents <= 0 || quote.askSubCents <= quote.bidSubCents) return 2;
  const minFloor = Math.max(100, quote.minTicks.belowTickSubCents);
  const safeBid = Math.max(minFloor, roundToTick(quote.bidSubCents, quote.minTicks, 'down'));
  const safeAsk = Math.max(minFloor, roundToTick(quote.askSubCents, quote.minTicks, 'up'));
  if (safeAsk <= safeBid) return 1;
  return Math.max(1, countSpreadTicks(safeBid, safeAsk, quote.minTicks));
}

export function formatPriceImprovementNote(params: {
  side: OptionSide;
  initialTouchSubCents: number;
  executedPriceSubCents: number;
  quantity: number;
  multiplier: number;
  filled: boolean;
}): string {
  const { side, initialTouchSubCents, executedPriceSubCents, quantity, multiplier, filled } = params;
  if (initialTouchSubCents <= 0 || executedPriceSubCents <= 0 || quantity <= 0) return '';
  const diffSubCents =
    side === 'buy'
      ? initialTouchSubCents - executedPriceSubCents
      : executedPriceSubCents - initialTouchSubCents;
  if (diffSubCents <= 0) return '';
  if (!filled) {
    return ` · Resting $${(diffSubCents / 10_000).toFixed(2)} inside Touch`;
  }
  const perCtDollars = ((diffSubCents * multiplier) / 10_000).toFixed(2);
  const totalDollars = ((diffSubCents * quantity * multiplier) / 10_000).toFixed(2);
  return ` · Saved $${perCtDollars}/ct ($${totalDollars} total) vs Touch`;
}
