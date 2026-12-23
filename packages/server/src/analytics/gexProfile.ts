import {
  SUBCENTS_PER_DOLLAR,
  type GexProfileResponse,
  type GexStrikeLevel,
  type OptionContractQuote,
} from '@better-robinhood/shared';

export interface ComputeGexProfileParams {
  symbol: string;
  spotSubCents: number;
  quotes: readonly OptionContractQuote[];
  expirationsIncluded: readonly string[];
  availableExpirations: readonly string[];
  asOfMs: number;
}

interface StrikeAccumulator {
  strikeSubCents: number;
  callGexDollars: number;
  putGexDollars: number;
  callOpenInterest: number;
  putOpenInterest: number;
  callVolume: number;
  putVolume: number;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function pickCloserToSpot(
  candidateStrike: number,
  currentBestStrike: number | null,
  spotSubCents: number,
): boolean {
  if (currentBestStrike === null) return true;
  const candDist = Math.abs(candidateStrike - spotSubCents);
  const bestDist = Math.abs(currentBestStrike - spotSubCents);
  if (candDist !== bestDist) return candDist < bestDist;
  return candidateStrike < currentBestStrike;
}

function computeGammaFlipStrikeSubCents(
  strikes: readonly GexStrikeLevel[],
  spotSubCents: number,
): number | null {
  if (strikes.length < 2) return null;

  const candidates: number[] = [];
  let prevNonZeroIdx = -1;

  for (let i = 0; i < strikes.length; i++) {
    const cur = strikes[i]!;
    if (cur.netGexDollars === 0) continue;

    if (prevNonZeroIdx !== -1) {
      const prev = strikes[prevNonZeroIdx]!;
      const crossedSign =
        (prev.netGexDollars < 0 && cur.netGexDollars > 0) ||
        (prev.netGexDollars > 0 && cur.netGexDollars < 0);

      if (crossedSign) {
        if (i === prevNonZeroIdx + 1) {
          const denom = cur.netGexDollars - prev.netGexDollars;
          const fraction = -prev.netGexDollars / denom;
          const interpolated = Math.round(
            prev.strikeSubCents + fraction * (cur.strikeSubCents - prev.strikeSubCents),
          );
          candidates.push(Math.max(1, interpolated));
        } else {
          // Exact zero-net-GEX strike(s) sitting strictly between opposite-sign neighbors.
          for (let z = prevNonZeroIdx + 1; z < i; z++) {
            candidates.push(strikes[z]!.strikeSubCents);
          }
        }
      }
    }

    prevNonZeroIdx = i;
  }

  if (candidates.length === 0) return null;

  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (pickCloserToSpot(candidate, best, spotSubCents)) {
      best = candidate;
    }
  }
  return best;
}

function computeMaxPainStrikeSubCents(
  strikes: readonly GexStrikeLevel[],
  spotSubCents: number,
): number | null {
  if (strikes.length === 0) return null;

  let totalOi = 0;
  for (const s of strikes) {
    totalOi += s.callOpenInterest + s.putOpenInterest;
  }
  if (totalOi <= 0) return null;

  let bestStrike: number | null = null;
  let minPayout = Number.POSITIVE_INFINITY;

  for (const settlement of strikes) {
    const S = settlement.strikeSubCents;
    let payout = 0;
    for (const level of strikes) {
      const K = level.strikeSubCents;
      if (S > K) {
        payout += level.callOpenInterest * (S - K);
      } else if (K > S) {
        payout += level.putOpenInterest * (K - S);
      }
    }

    if (
      payout < minPayout ||
      (payout === minPayout && pickCloserToSpot(S, bestStrike, spotSubCents))
    ) {
      minPayout = payout;
      bestStrike = S;
    }
  }

  return bestStrike;
}

/**
 * Pure dealer Gamma Exposure (GEX) profile calculator across one or more option expirations.
 * Calls contribute positive dealer GEX; puts contribute negative dealer GEX.
 */
export function computeGexProfile(params: ComputeGexProfileParams): GexProfileResponse {
  const symbol = params.symbol.trim().toUpperCase();
  const spotSubCents =
    Number.isFinite(params.spotSubCents) && params.spotSubCents > 0
      ? Math.round(params.spotSubCents)
      : 0;
  const spotDollars = spotSubCents / SUBCENTS_PER_DOLLAR;
  const spotSqFactor = spotDollars * spotDollars * 0.01;

  const byStrike = new Map<number, StrikeAccumulator>();

  for (const q of params.quotes) {
    if (!Number.isFinite(q.strikeSubCents) || q.strikeSubCents <= 0) continue;
    const strikeSubCents = Math.round(q.strikeSubCents);

    let acc = byStrike.get(strikeSubCents);
    if (!acc) {
      acc = {
        strikeSubCents,
        callGexDollars: 0,
        putGexDollars: 0,
        callOpenInterest: 0,
        putOpenInterest: 0,
        callVolume: 0,
        putVolume: 0,
      };
      byStrike.set(strikeSubCents, acc);
    }

    const g =
      q.gamma !== null && q.gamma !== undefined && Number.isFinite(q.gamma) && q.gamma > 0
        ? q.gamma
        : 0;
    const oi =
      q.openInterest !== null &&
      q.openInterest !== undefined &&
      Number.isFinite(q.openInterest) &&
      q.openInterest > 0
        ? Math.round(q.openInterest)
        : 0;
    const vol =
      q.volume !== null &&
      q.volume !== undefined &&
      Number.isFinite(q.volume) &&
      q.volume > 0
        ? Math.round(q.volume)
        : 0;
    const mult = Number.isFinite(q.multiplier) && q.multiplier > 0 ? q.multiplier : 100;
    const rawDollars = g * oi * mult * spotSqFactor;

    if (q.optionType === 'call') {
      acc.callGexDollars += rawDollars;
      acc.callOpenInterest += oi;
      acc.callVolume += vol;
    } else {
      acc.putGexDollars -= rawDollars;
      acc.putOpenInterest += oi;
      acc.putVolume += vol;
    }
  }

  const strikes: GexStrikeLevel[] = Array.from(byStrike.values())
    .sort((a, b) => a.strikeSubCents - b.strikeSubCents)
    .map((acc) => {
      const callGexDollars = normalizeZero(acc.callGexDollars);
      const putGexDollars = normalizeZero(acc.putGexDollars);
      const netGexDollars = normalizeZero(callGexDollars + putGexDollars);
      return {
        strikeSubCents: acc.strikeSubCents,
        callGexDollars,
        putGexDollars,
        netGexDollars,
        callOpenInterest: acc.callOpenInterest,
        putOpenInterest: acc.putOpenInterest,
        callVolume: acc.callVolume,
        putVolume: acc.putVolume,
      };
    });

  let totalNetGexDollars = 0;

  let callWallByGex: number | null = null;
  let maxCallGex = 0;
  let callWallByOi: number | null = null;
  let maxCallOi = 0;

  let putWallByGex: number | null = null;
  let minPutGex = 0;
  let putWallByOi: number | null = null;
  let maxPutOi = 0;

  let topOiStrikeSubCents: number | null = null;
  let maxTotalOi = 0;

  for (const s of strikes) {
    totalNetGexDollars += s.netGexDollars;

    if (
      s.callGexDollars > maxCallGex ||
      (s.callGexDollars > 0 &&
        s.callGexDollars === maxCallGex &&
        pickCloserToSpot(s.strikeSubCents, callWallByGex, spotSubCents))
    ) {
      maxCallGex = s.callGexDollars;
      callWallByGex = s.strikeSubCents;
    }
    if (
      s.callOpenInterest > maxCallOi ||
      (s.callOpenInterest > 0 &&
        s.callOpenInterest === maxCallOi &&
        pickCloserToSpot(s.strikeSubCents, callWallByOi, spotSubCents))
    ) {
      maxCallOi = s.callOpenInterest;
      callWallByOi = s.strikeSubCents;
    }

    if (
      s.putGexDollars < minPutGex ||
      (s.putGexDollars < 0 &&
        s.putGexDollars === minPutGex &&
        pickCloserToSpot(s.strikeSubCents, putWallByGex, spotSubCents))
    ) {
      minPutGex = s.putGexDollars;
      putWallByGex = s.strikeSubCents;
    }
    if (
      s.putOpenInterest > maxPutOi ||
      (s.putOpenInterest > 0 &&
        s.putOpenInterest === maxPutOi &&
        pickCloserToSpot(s.strikeSubCents, putWallByOi, spotSubCents))
    ) {
      maxPutOi = s.putOpenInterest;
      putWallByOi = s.strikeSubCents;
    }

    const combinedOi = s.callOpenInterest + s.putOpenInterest;
    if (
      combinedOi > maxTotalOi ||
      (combinedOi > 0 &&
        combinedOi === maxTotalOi &&
        pickCloserToSpot(s.strikeSubCents, topOiStrikeSubCents, spotSubCents))
    ) {
      maxTotalOi = combinedOi;
      topOiStrikeSubCents = s.strikeSubCents;
    }
  }

  return {
    ok: true,
    symbol,
    spotSubCents,
    expirationsIncluded: [...params.expirationsIncluded],
    availableExpirations: [...params.availableExpirations],
    netGexDollars: normalizeZero(totalNetGexDollars),
    callWallStrikeSubCents: callWallByGex ?? callWallByOi,
    putWallStrikeSubCents: putWallByGex ?? putWallByOi,
    gammaFlipStrikeSubCents: computeGammaFlipStrikeSubCents(strikes, spotSubCents),
    maxPainStrikeSubCents: computeMaxPainStrikeSubCents(strikes, spotSubCents),
    topOiStrikeSubCents,
    strikes,
    asOfMs: Math.round(params.asOfMs),
  };
}
