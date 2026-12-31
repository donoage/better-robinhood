import type { EquityMarketSessionState, MarketSessionState } from './contracts.js';

// US Equity Options Market Holidays (2026-2028) in YYYY-MM-DD Eastern Time
const US_MARKET_HOLIDAYS = new Set<string>([
  // 2026
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
  '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  // 2027
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  // 2028 (Jan 1 2028 is Saturday; NYSE Rule 7.2 does not observe Saturday New Year's Day on Fri Dec 31 2027)
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19',
  '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25',
]);

// 1:00 PM ET Equity / 1:15 PM ET ETF early closes (2026-2028)
const US_EARLY_CLOSE_DATES = new Set<string>([
  '2026-11-27', '2026-12-24',
  '2027-11-26',
  '2028-07-03', '2028-11-24',
]);

const ETF_415_SYMBOLS = new Set<string>([
  'SPY', 'QQQ', 'IWM', 'DIA', 'XLF', 'XLK', 'XLE', 'GLD', 'SLV', 'TLT', 'HYG', 'EEM', 'EFA',
]);

// US index options (Cboe/Nasdaq/NYSE) trade until 4:15 PM ET on non-expiration days,
// but expiring PM-settled contracts close at 4:00 PM ET (1:00 PM ET on early-close days).
const INDEX_415_SYMBOLS = new Set<string>([
  'SPX', 'SPXW', 'XSP', 'NDX', 'NDXP', 'RUT', 'RUTW', 'VIX', 'VIXW', 'DJX', 'OEX', 'XEO', 'MRUT',
]);

/**
 * Official Robinhood Cboe Global Trading Hours (GTH) & Curb tradeable index options.
 * Excludes equity/ETF options (SPY/QQQ/NVDA/etc.) and non-GTH indexes (NDX/MRUT/etc.).
 */
export const GTH_CURB_INDEX_SYMBOLS: ReadonlySet<string> = new Set<string>([
  'SPX', 'SPXW', 'XSP', 'VIX', 'VIXW', 'RUT', 'RUTW',
]);

export function isGthCurbEligibleSymbol(symbol: string | null | undefined): boolean {
  if (!symbol) return false;
  return GTH_CURB_INDEX_SYMBOLS.has(symbol.trim().toUpperCase());
}

/**
 * Returns true when a Cboe GTH/Curb-eligible index option (`SPX`, `SPXW`, `XSP`, `VIX`, `VIXW`,
 * `RUT`, `RUTW`) can accept an extended/all-hours limit order at `nowMs` — including live GTH/Curb
 * sessions AND the short maintenance/weekend gaps between sessions (where Robinhood accepts
 * `regular_curb_overnight_hours` limit orders and queues them for the next GTH/RTH open).
 *
 * Still returns false for genuinely expired/dead contracts:
 * - Past expirations (`dte < 0`)
 * - Expiring AM-settled index contracts on expiration day or after 16:15 ET (13:15 ET early close)
 *   on the prior business day
 * - Expiring PM-settled 0DTE contracts after 16:00 ET (13:00 ET early close) on expiration day
 */
export function isAllHoursIndexOrderEligible(
  nowMs: number,
  symbol: string | null | undefined,
  expirationDate?: string,
  settleOnOpen?: boolean,
): boolean {
  if (!isGthCurbEligibleSymbol(symbol)) return false;
  const normalizedExp = expirationDate ? expirationDate.trim().slice(0, 10) : undefined;
  if (!normalizedExp) return true;

  const dte = computeDte(normalizedExp, nowMs);
  if (dte < 0) return false;

  const et = getEasternParts(nowMs);
  const isWeekendOrHoliday =
    et.dayOfWeek === 0 || et.dayOfWeek === 6 || US_MARKET_HOLIDAYS.has(et.dateStr);
  const isEarly = !isWeekendOrHoliday && US_EARLY_CLOSE_DATES.has(et.dateStr);

  if (settleOnOpen === true) {
    // AM-settled index options cannot trade on expiration day
    if (normalizedExp === et.dateStr) return false;
    // Find the next trading day; AM-settled contracts expiring on it stop trading at 16:15 ET prior trading day
    let probeDate = et.dateStr;
    for (let i = 0; i < 7; i++) {
      const next = getNextEtDateParts(probeDate);
      if (!next) break;
      probeDate = next.dateStr;
      if (next.dayOfWeek !== 0 && next.dayOfWeek !== 6 && !US_MARKET_HOLIDAYS.has(next.dateStr)) {
        if (normalizedExp === next.dateStr) {
          const priorCloseMin = isEarly ? 13 * 60 + 15 : 16 * 60 + 15;
          if (isWeekendOrHoliday || et.minutesFromMidnight >= priorCloseMin) {
            return false;
          }
        }
        break;
      }
    }
  }

  // Expiring PM-settled 0DTE index options expire at 16:00 ET (13:00 ET early close)
  if (!isWeekendOrHoliday && normalizedExp === et.dateStr) {
    const expCloseMin = isEarly ? 13 * 60 : 16 * 60;
    if (et.minutesFromMidnight >= expCloseMin) {
      return false;
    }
  }

  return true;
}

const INDEX_QUOTE_SYMBOL_ALIAS: Readonly<Record<string, string>> = {
  SPXW: 'SPX',
  NDXP: 'NDX',
  RUTW: 'RUT',
  VIXW: 'VIX',
};

export function resolveIndexQuoteSymbol(symbol: string): string {
  const upper = symbol.trim().toUpperCase();
  return INDEX_QUOTE_SYMBOL_ALIAS[upper] ?? upper;
}

export interface EtDateParts {
  dateStr: string;     // YYYY-MM-DD
  dayOfWeek: number;   // 0=Sun..6=Sat
  minutesFromMidnight: number;
}

const etFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

const MAX_ET_CACHE_ENTRIES = 16;
const etPartsCache = new Map<number, EtDateParts>();
const etDayStartCache = new Map<string, number>();

export function getEasternParts(nowMs: number): EtDateParts {
  const minuteBucket = Math.floor(nowMs / 60_000);
  const cached = etPartsCache.get(minuteBucket);
  if (cached !== undefined) {
    return cached;
  }
  const parts = etFormatter.formatToParts(new Date(nowMs));
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const year = map['year'] ?? '2026';
  const month = map['month'] ?? '01';
  const day = map['day'] ?? '01';
  const hourRaw = Number.parseInt(map['hour'] ?? '0', 10);
  const hour = hourRaw === 24 ? 0 : hourRaw;
  const minute = Number.parseInt(map['minute'] ?? '0', 10);
  const result: EtDateParts = {
    dateStr: `${year}-${month}-${day}`,
    dayOfWeek: WEEKDAY_MAP[map['weekday'] ?? 'Mon'] ?? 1,
    minutesFromMidnight: hour * 60 + minute,
  };
  if (etPartsCache.size >= MAX_ET_CACHE_ENTRIES) {
    const oldest = etPartsCache.keys().next().value;
    if (oldest !== undefined) etPartsCache.delete(oldest);
  }
  etPartsCache.set(minuteBucket, result);
  return result;
}

/**
 * Returns the UTC epoch ms corresponding to 00:00:00 America/New_York of the ET calendar day
 * containing `nowMs` (handles EST/EDT DST transitions; cached by ET calendar date).
 */
export function getStartOfEasternDayMs(nowMs: number): number {
  const et = getEasternParts(nowMs);
  const cached = etDayStartCache.get(et.dateStr);
  if (cached !== undefined) {
    return cached;
  }
  const [y, m, d] = et.dateStr.split('-').map(Number);
  if (!y || !m || !d) return nowMs - et.minutesFromMidnight * 60_000;
  let dayStartMs: number;
  // Probe EST (-05:00 -> 05:00 UTC) and EDT (-04:00 -> 04:00 UTC)
  const edtCandidate = Date.UTC(y, m - 1, d, 4, 0, 0);
  const edtParts = getEasternParts(edtCandidate);
  if (edtParts.dateStr === et.dateStr && edtParts.minutesFromMidnight === 0) {
    dayStartMs = edtCandidate;
  } else {
    const estCandidate = Date.UTC(y, m - 1, d, 5, 0, 0);
    const estParts = getEasternParts(estCandidate);
    if (estParts.dateStr === et.dateStr && estParts.minutesFromMidnight === 0) {
      dayStartMs = estCandidate;
    } else {
      dayStartMs = Math.floor(nowMs / 60_000) * 60_000 - et.minutesFromMidnight * 60_000;
    }
  }
  if (etDayStartCache.size >= MAX_ET_CACHE_ENTRIES) {
    const oldest = etDayStartCache.keys().next().value;
    if (oldest !== undefined) etDayStartCache.delete(oldest);
  }
  etDayStartCache.set(et.dateStr, dayStartMs);
  return dayStartMs;
}

function getNextEtDateParts(dateStr: string): EtDateParts | null {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return null;
  return getEasternParts(Date.UTC(y, m - 1, d + 1, 17, 0, 0));
}

const GTH_MORNING_CLOSE_MIN = 9 * 60 + 25;   // 09:25 ET
const REGULAR_OPEN_MIN = 9 * 60 + 30;        // 09:30 ET
const CURB_OPEN_MIN = 16 * 60 + 15;          // 16:15 ET
const CURB_CLOSE_MIN = 17 * 60;              // 17:00 ET
const GTH_EVENING_OPEN_MIN = 20 * 60 + 15;   // 20:15 ET

export interface MarketSessionStatus {
  state: MarketSessionState;
  label: string;
  minutesToClose: number | null;
  todayEt: string;
  /** Legacy flag retained as false; extended-hours trading is scoped exclusively to Cboe GTH/Curb (`state === 'EXTENDED_CURB'`). */
  canSubmitPreMarket: boolean;
  /** True when the symbol is currently live in Cboe Global Trading Hours (GTH) or Curb (`state === 'EXTENDED_CURB'`). */
  isExtendedHoursSession: boolean;
}

export function getMarketSessionStatus(
  nowMs: number,
  symbol?: string,
  expirationDate?: string,
  settleOnOpen?: boolean,
): MarketSessionStatus {
  const et = getEasternParts(nowMs);
  const upperSym = symbol?.trim().toUpperCase();
  const isEtf415 = upperSym ? ETF_415_SYMBOLS.has(upperSym) : false;
  const isIndex415 = upperSym ? INDEX_415_SYMBOLS.has(upperSym) : false;
  const isGthEligible = isGthCurbEligibleSymbol(upperSym);
  const normalizedExp = expirationDate ? expirationDate.trim().slice(0, 10) : undefined;
  const dte = normalizedExp ? computeDte(normalizedExp, nowMs) : null;

  // Helper for Sun–Thu 20:15–23:59 ET Cboe Global Trading Hours (GTH) evening open
  const checkEveningGth = (): MarketSessionStatus | null => {
    if (!isGthEligible) return null;
    if (et.dayOfWeek < 0 || et.dayOfWeek > 4) return null; // Sun (0) through Thu (4) only; Fri/Sat closed
    if (et.minutesFromMidnight < GTH_EVENING_OPEN_MIN) return null;
    if (dte !== null && dte < 1) return null; // Today's 0DTE and past expirations already expired

    const nextDay = getNextEtDateParts(et.dateStr);
    if (!nextDay || nextDay.dayOfWeek === 0 || nextDay.dayOfWeek === 6) return null;
    if (US_MARKET_HOLIDAYS.has(nextDay.dateStr)) return null;

    // AM-settled index contracts stop trading at 4:15 PM ET on the prior business day.
    if (settleOnOpen === true && normalizedExp && normalizedExp === nextDay.dateStr) {
      return null;
    }

    return {
      state: 'EXTENDED_CURB',
      label: 'GTH Live · Cboe Extended (until 9:25 ET)',
      minutesToClose: null,
      todayEt: et.dateStr,
      canSubmitPreMarket: false,
      isExtendedHoursSession: true,
    };
  };

  if (et.dayOfWeek === 0 || et.dayOfWeek === 6) {
    const eveningGth = checkEveningGth();
    if (eveningGth) return eveningGth;
    return {
      state: 'CLOSED',
      label: 'Weekend · Opens Mon 9:30 ET',
      minutesToClose: null,
      todayEt: et.dateStr,
      canSubmitPreMarket: false,
      isExtendedHoursSession: false,
    };
  }

  if (US_MARKET_HOLIDAYS.has(et.dateStr)) {
    const eveningGth = checkEveningGth();
    if (eveningGth) return eveningGth;
    return {
      state: 'CLOSED',
      label: 'Market Holiday',
      minutesToClose: null,
      todayEt: et.dateStr,
      canSubmitPreMarket: false,
      isExtendedHoursSession: false,
    };
  }

  const isEarly = US_EARLY_CLOSE_DATES.has(et.dateStr);
  const isExpiringTodayIndex = Boolean(
    isIndex415 && normalizedExp && normalizedExp === et.dateStr,
  );
  // AM-settled index options (e.g. 3rd-Friday monthly SPX/NDX/RUT with settle_on_open=true)
  // stop trading at 4:15 PM ET on the prior business day and cannot be traded on expiration day.
  if (isExpiringTodayIndex && settleOnOpen === true) {
    return {
      state: 'CLOSED',
      label: 'AM-Settled Index Expired · Last trade closed prior session 16:15 ET',
      minutesToClose: null,
      todayEt: et.dateStr,
      canSubmitPreMarket: false,
      isExtendedHoursSession: false,
    };
  }

  const tradesUntil415 = isEtf415 || (isIndex415 && !isExpiringTodayIndex);
  const closeMin = isEarly
    ? (tradesUntil415 ? 13 * 60 + 15 : 13 * 60)
    : tradesUntil415
      ? 16 * 60 + 15
      : 16 * 60;

  if (et.minutesFromMidnight < REGULAR_OPEN_MIN) {
    // Morning Cboe GTH: Mon–Fri 00:00–09:25 ET on non-holiday trading days
    if (
      isGthEligible &&
      et.minutesFromMidnight < GTH_MORNING_CLOSE_MIN &&
      (dte === null || dte >= 0)
    ) {
      return {
        state: 'EXTENDED_CURB',
        label: 'GTH Live · Cboe Extended (until 9:25 ET)',
        minutesToClose: GTH_MORNING_CLOSE_MIN - et.minutesFromMidnight,
        todayEt: et.dateStr,
        canSubmitPreMarket: false,
        isExtendedHoursSession: true,
      };
    }

    return {
      state: 'CLOSED',
      label: isGthEligible
        ? 'Pre-Market · Opens 9:30 ET'
        : 'Pre-Market · Opens 9:30 ET (SPX/XSP/VIX/RUT live in GTH)',
      minutesToClose: null,
      todayEt: et.dateStr,
      canSubmitPreMarket: false,
      isExtendedHoursSession: false,
    };
  }

  if (et.minutesFromMidnight >= closeMin) {
    // Cboe Curb After-Hours: Mon–Fri 16:15–17:00 ET on non-early-close trading days
    // for non-expiring (dte >= 1 or no expirationDate passed) GTH/Curb-eligible index contracts.
    // AM-settled contracts expiring on the next trading day stop trading at 16:15 ET and are CLOSED in Curb.
    let isAmSettledExpiredForCurb = false;
    if (settleOnOpen === true && normalizedExp) {
      let probeDate = et.dateStr;
      for (let i = 0; i < 7; i++) {
        const next = getNextEtDateParts(probeDate);
        if (!next) break;
        probeDate = next.dateStr;
        if (next.dayOfWeek !== 0 && next.dayOfWeek !== 6 && !US_MARKET_HOLIDAYS.has(next.dateStr)) {
          if (normalizedExp === next.dateStr) {
            isAmSettledExpiredForCurb = true;
          }
          break;
        }
      }
    }
    if (
      isGthEligible &&
      !isEarly &&
      !isAmSettledExpiredForCurb &&
      et.minutesFromMidnight >= CURB_OPEN_MIN &&
      et.minutesFromMidnight < CURB_CLOSE_MIN &&
      (dte === null || dte >= 1)
    ) {
      return {
        state: 'EXTENDED_CURB',
        label: 'Curb Live · Cboe Extended (until 17:00 ET)',
        minutesToClose: CURB_CLOSE_MIN - et.minutesFromMidnight,
        todayEt: et.dateStr,
        canSubmitPreMarket: false,
        isExtendedHoursSession: true,
      };
    }

    const eveningGth = checkEveningGth();
    if (eveningGth) return eveningGth;

    return {
      state: 'CLOSED',
      label: 'After-Hours · Opens 9:30 ET',
      minutesToClose: null,
      todayEt: et.dateStr,
      canSubmitPreMarket: false,
      isExtendedHoursSession: false,
    };
  }

  const remaining = closeMin - et.minutesFromMidnight;
  if (isEarly && remaining <= 60) {
    return {
      state: 'EARLY_CLOSE_SOON',
      label: `Early Close in ${remaining}m`,
      minutesToClose: remaining,
      todayEt: et.dateStr,
      canSubmitPreMarket: false,
      isExtendedHoursSession: false,
    };
  }
  return {
    state: 'REGULAR_OPEN',
    label: isEarly ? `Open · Early Close ${Math.floor(closeMin / 60)}:${String(closeMin % 60).padStart(2, '0')} ET` : 'Options Open',
    minutesToClose: remaining,
    todayEt: et.dateStr,
    canSubmitPreMarket: false,
    isExtendedHoursSession: false,
  };
}

export function computeDte(expirationDate: string, nowMs: number): number {
  const today = getEasternParts(nowMs).dateStr;
  const normalizedExp = expirationDate.trim().slice(0, 10);
  const [ty, tm, td] = today.split('-').map(Number);
  const [ey, em, ed] = normalizedExp.split('-').map(Number);
  if (!ty || !tm || !td || !ey || !em || !ed) return 0;
  const tUtc = Date.UTC(ty, tm - 1, td);
  const eUtc = Date.UTC(ey, em - 1, ed);
  return Math.round((eUtc - tUtc) / 86_400_000);
}

export interface UsEquityRegularSessionWindow {
  dateStr: string;
  openMs: number;
  closeMs: number;
}

/**
 * Returns true if `dateStr` (`YYYY-MM-DD`, Eastern Time calendar date) is a US equity trading day
 * (Mon–Fri, excluding observed NYSE/Nasdaq market holidays).
 */
export function isUsEquityTradingDay(dateStr: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !US_MARKET_HOLIDAYS.has(`${match[1]}-${match[2]}-${match[3]}`);
}

/**
 * Returns the UTC epoch ms boundaries `[openMs, closeMs)` of the US equity Regular Trading Hours
 * session (09:30–16:00 ET, or 09:30–13:00 ET on early-close dates) for the ET calendar date of
 * `nowMs`, or `null` if that ET date is a weekend or US market holiday.
 */
export function getUsEquityRegularSessionWindowMs(
  nowMs: number,
): UsEquityRegularSessionWindow | null {
  if (!Number.isFinite(nowMs)) return null;
  const et = getEasternParts(nowMs);
  if (!isUsEquityTradingDay(et.dateStr)) return null;
  const [y, m, d] = et.dateStr.split('-').map(Number);
  if (!y || !m || !d) return null;

  const probeNoonUtc = Date.UTC(y, m - 1, d, 17, 0, 0);
  const noonEt = getEasternParts(probeNoonUtc);
  const openMin = 9 * 60 + 30;
  const closeMin = US_EARLY_CLOSE_DATES.has(et.dateStr) ? 13 * 60 : 16 * 60;

  let openMs = probeNoonUtc + (openMin - noonEt.minutesFromMidnight) * 60_000;
  const verifyOpen = getEasternParts(openMs);
  if (verifyOpen.dateStr === et.dateStr && verifyOpen.minutesFromMidnight !== openMin) {
    openMs += (openMin - verifyOpen.minutesFromMidnight) * 60_000;
  }

  let closeMs = probeNoonUtc + (closeMin - noonEt.minutesFromMidnight) * 60_000;
  const verifyClose = getEasternParts(closeMs);
  if (verifyClose.dateStr === et.dateStr && verifyClose.minutesFromMidnight !== closeMin) {
    closeMs += (closeMin - verifyClose.minutesFromMidnight) * 60_000;
  }

  return { dateStr: et.dateStr, openMs, closeMs };
}

/**
 * Resolves the ET trading calendar date (`YYYY-MM-DD`) of a daily/weekly/monthly bar timestamp.
 * Robinhood interday bars are stamped at `00:00:00Z` UTC for the trading date — converting UTC
 * midnight to America/New_York shifts it backwards by 1 day (19:00/20:00 prior evening), so exact
 * UTC-midnight timestamps use their UTC calendar prefix while non-midnight timestamps use ET.
 */
export function getInterdayBarDateStr(timeSec: number): string {
  if (!Number.isFinite(timeSec) || timeSec <= 0) return '';
  const floored = Math.floor(timeSec);
  if (floored % 86_400 === 0) {
    return new Date(floored * 1000).toISOString().slice(0, 10);
  }
  return getEasternParts(floored * 1000).dateStr;
}

/**
 * Returns a lexicographically comparable period key for an interday bar calendar date (`YYYY-MM-DD`):
 * - `day`: `YYYY-MM-DD`
 * - `week`: Monday `YYYY-MM-DD` of that ISO week (handles Monday market holidays cleanly)
 * - `month`: `YYYY-MM`
 */
export function getInterdayPeriodKey(
  dateStr: string,
  interval: 'day' | 'week' | 'month',
): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return '';
  if (interval === 'day') return `${match[1]}-${match[2]}-${match[3]}`;
  if (interval === 'month') return `${match[1]}-${match[2]}`;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const utcMs = Date.UTC(y, m - 1, d);
  const dow = new Date(utcMs).getUTCDay();
  const daysSinceMonday = (dow + 6) % 7;
  return new Date(utcMs - daysSinceMonday * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Returns the canonical UTC-midnight epoch timestamp (seconds) for the interday period containing
 * `dateStr` (`YYYY-MM-DD`), matching Robinhood's `00:00:00Z` interday bar convention and
 * lightweight-charts' UTC date display.
 */
export function getInterdayPeriodStartUtcSec(
  dateStr: string,
  interval: 'day' | 'week' | 'month',
): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (interval === 'day') {
    return Math.floor(Date.UTC(y, m - 1, d) / 1000);
  }
  if (interval === 'month') {
    return Math.floor(Date.UTC(y, m - 1, 1) / 1000);
  }
  const utcMs = Date.UTC(y, m - 1, d);
  const dow = new Date(utcMs).getUTCDay();
  const daysSinceMonday = (dow + 6) % 7;
  return Math.floor((utcMs - daysSinceMonday * 86_400_000) / 1000);
}

/**
 * Returns the UTC timestamp (ms) of the most recent US regular session close
 * (16:00 ET, or 13:00 ET on early-close dates) at or before `nowMs`.
 */
export function getMostRecentRegularSessionCloseMs(nowMs: number): number {
  const todayEt = getEasternParts(nowMs).dateStr;
  const [y0, m0, d0] = todayEt.split('-').map(Number);
  if (!y0 || !m0 || !d0) return nowMs;

  for (let daysBack = 0; daysBack <= 10; daysBack++) {
    const probeNoonUtc = Date.UTC(y0, m0 - 1, d0 - daysBack, 17, 0, 0);
    const et = getEasternParts(probeNoonUtc);
    if (et.dayOfWeek === 0 || et.dayOfWeek === 6) continue;
    if (US_MARKET_HOLIDAYS.has(et.dateStr)) continue;

    const closeMin = US_EARLY_CLOSE_DATES.has(et.dateStr) ? 13 * 60 : 16 * 60;
    let candidateMs = probeNoonUtc + (closeMin - et.minutesFromMidnight) * 60_000;
    const verify = getEasternParts(candidateMs);
    if (verify.dateStr === et.dateStr && verify.minutesFromMidnight !== closeMin) {
      candidateMs += (closeMin - verify.minutesFromMidnight) * 60_000;
    }
    if (candidateMs <= nowMs) {
      return candidateMs;
    }
  }
  return nowMs;
}

/**
 * Returns true during Robinhood's 24-Hour Market session: Sun 20:00 ET through Fri 20:00 ET,
 * respecting US market holidays (closed on the eve of any US market holiday from 20:00 ET since
 * the overnight session belongs to the next calendar day's trade date, closed until 20:00 ET
 * reopen on Mon-Thu holidays, and closed through the weekend until Sun 20:00 ET on Friday
 * holidays such as Good Friday).
 */
export function is24HourMarketOpen(nowMs: number): boolean {
  const et = getEasternParts(nowMs);
  const twentyHundred = 20 * 60;
  if (et.dayOfWeek === 6) return false; // Saturday
  if (et.dayOfWeek === 5) {
    if (US_MARKET_HOLIDAYS.has(et.dateStr)) return false; // Friday holiday stays closed until Sun 20:00 ET
    return et.minutesFromMidnight < twentyHundred; // Fri < 20:00 ET
  }
  // Sun–Thu >= 20:00 ET opens the overnight session for the next calendar day (T+1).
  // Stay closed whenever that next calendar day is a US market holiday (Sun eve of Mon holiday,
  // or Mon–Thu eve of a Tue–Fri holiday such as Good Friday, Thanksgiving, or Christmas).
  if (et.minutesFromMidnight >= twentyHundred) {
    const nextDay = getNextEtDateParts(et.dateStr);
    if (nextDay && US_MARKET_HOLIDAYS.has(nextDay.dateStr)) return false;
    return true;
  }
  if (et.dayOfWeek === 0) return false; // Sun < 20:00 ET
  return !US_MARKET_HOLIDAYS.has(et.dateStr); // Mon-Thu < 20:00 ET
}

export interface EquityMarketSessionStatus {
  state: EquityMarketSessionState;
  label: string;
  minutesToClose: number | null;
  todayEt: string;
  isRegularHours: boolean;
  isExtendedHours: boolean;
  is24HourSession: boolean;
  allowsMarketOrders: boolean;
  allowsFractionalOrders: boolean;
}

/**
 * Classifies US Equity trading windows for Robinhood:
 * - Pre-Market Extended: 07:00–09:30 ET (Limit-only)
 * - Regular Market Hours: 09:30–16:00 ET (or 13:00 ET early close)
 * - After-Hours Extended: 16:00–20:00 ET (or 13:00–20:00 ET early close; Limit-only)
 * - 24-Hour Market: 20:00–07:00 ET Sun–Fri when `is24HourMarketOpen` is true (Limit-only)
 * - Closed: Weekends (Fri 20:00 ET – Sun 20:00 ET) and US market holidays
 */
export function getEquityMarketSessionStatus(nowMs: number): EquityMarketSessionStatus {
  const et = getEasternParts(nowMs);
  const isWeekend = et.dayOfWeek === 0 || et.dayOfWeek === 6;
  const isHoliday = US_MARKET_HOLIDAYS.has(et.dateStr);
  const isEarly = US_EARLY_CLOSE_DATES.has(et.dateStr);

  const preOpenMin = 7 * 60; // 07:00 ET (Robinhood Extended Pre-Market)
  const regOpenMin = 9 * 60 + 30; // 09:30 ET
  const regCloseMin = isEarly ? 13 * 60 : 16 * 60; // 13:00 or 16:00 ET
  const afterCloseMin = 20 * 60; // 20:00 ET

  if (isWeekend || isHoliday) {
    if (is24HourMarketOpen(nowMs)) {
      return {
        state: 'OVERNIGHT_24H',
        label: '24-Hour Market (Limit Only)',
        minutesToClose: null,
        todayEt: et.dateStr,
        isRegularHours: false,
        isExtendedHours: false,
        is24HourSession: true,
        allowsMarketOrders: false,
        allowsFractionalOrders: false,
      };
    }
    return {
      state: 'CLOSED',
      label: isHoliday ? 'Equities Closed · US Holiday' : 'Equities Closed · Weekend',
      minutesToClose: null,
      todayEt: et.dateStr,
      isRegularHours: false,
      isExtendedHours: false,
      is24HourSession: false,
      allowsMarketOrders: false,
      allowsFractionalOrders: false,
    };
  }

  if (et.minutesFromMidnight >= regOpenMin && et.minutesFromMidnight < regCloseMin) {
    const remaining = regCloseMin - et.minutesFromMidnight;
    if (isEarly && remaining <= 60) {
      return {
        state: 'EARLY_CLOSE_SOON',
        label: `Equities Early Close in ${remaining}m`,
        minutesToClose: remaining,
        todayEt: et.dateStr,
        isRegularHours: true,
        isExtendedHours: false,
        is24HourSession: false,
        allowsMarketOrders: true,
        allowsFractionalOrders: true,
      };
    }
    return {
      state: 'REGULAR_OPEN',
      label: isEarly
        ? `Equities Open · Early Close ${Math.floor(regCloseMin / 60)}:00 ET`
        : 'Equities Open (RTH)',
      minutesToClose: remaining,
      todayEt: et.dateStr,
      isRegularHours: true,
      isExtendedHours: false,
      is24HourSession: false,
      allowsMarketOrders: true,
      allowsFractionalOrders: true,
    };
  }

  if (et.minutesFromMidnight >= preOpenMin && et.minutesFromMidnight < regOpenMin) {
    return {
      state: 'PRE_MARKET',
      label: 'Pre-Market · Extended (Limit Only)',
      minutesToClose: regOpenMin - et.minutesFromMidnight,
      todayEt: et.dateStr,
      isRegularHours: false,
      isExtendedHours: true,
      is24HourSession: false,
      allowsMarketOrders: false,
      allowsFractionalOrders: false,
    };
  }

  if (et.minutesFromMidnight >= regCloseMin && et.minutesFromMidnight < afterCloseMin) {
    return {
      state: 'AFTER_HOURS',
      label: 'After-Hours · Extended (Limit Only)',
      minutesToClose: afterCloseMin - et.minutesFromMidnight,
      todayEt: et.dateStr,
      isRegularHours: false,
      isExtendedHours: true,
      is24HourSession: false,
      allowsMarketOrders: false,
      allowsFractionalOrders: false,
    };
  }

  if (is24HourMarketOpen(nowMs)) {
    return {
      state: 'OVERNIGHT_24H',
      label: '24-Hour Market (Limit Only)',
      minutesToClose: null,
      todayEt: et.dateStr,
      isRegularHours: false,
      isExtendedHours: false,
      is24HourSession: true,
      allowsMarketOrders: false,
      allowsFractionalOrders: false,
    };
  }

  return {
    state: 'CLOSED',
    label: 'Equities Closed · Opens 7:00 ET',
    minutesToClose: null,
    todayEt: et.dateStr,
    isRegularHours: false,
    isExtendedHours: false,
    is24HourSession: false,
    allowsMarketOrders: false,
    allowsFractionalOrders: false,
  };
}

export interface OptionSessionRouting {
  session: MarketSessionStatus;
  isRthSession: boolean;
  allHoursEligible: boolean;
  hasGthLiveMark: boolean;
  isLiveGth: boolean;
  isAllHoursQueued: boolean;
  isExtendedOrAllHours: boolean;
  marketHours: 'regular_hours' | 'regular_curb_hours';
  marketOrdersBlocked: boolean;
}

/**
 * Single source of truth for single-leg option session routing & outside-RTH market-order gating.
 * Respects the RTH boundary so a stale cached `overnightMarkOnly` flag after 09:30 ET never
 * keeps `regular_curb_hours` or blocks RTH market orders.
 */
export function resolveOptionSessionRouting(params: {
  nowMs: number;
  symbol: string;
  expirationDate?: string;
  settleOnOpen?: boolean;
  overnightMarkOnly?: boolean;
  overnightStaleRth?: boolean;
  markSubCents?: number;
  ignoreMarketClosed?: boolean;
}): OptionSessionRouting {
  const {
    nowMs,
    symbol,
    expirationDate,
    settleOnOpen,
    overnightMarkOnly = false,
    overnightStaleRth = false,
    markSubCents = 0,
    ignoreMarketClosed = false,
  } = params;
  const session = getMarketSessionStatus(nowMs, symbol, expirationDate, settleOnOpen);
  const isRthSession =
    session.state === 'REGULAR_OPEN' || session.state === 'EARLY_CLOSE_SOON';
  const allHoursEligible = isAllHoursIndexOrderEligible(
    nowMs,
    symbol,
    expirationDate,
    settleOnOpen,
  );
  const hasGthLiveMark = Boolean(overnightMarkOnly && !overnightStaleRth && markSubCents > 0);
  const isLiveGth =
    !ignoreMarketClosed &&
    (session.state === 'EXTENDED_CURB' || (!isRthSession && hasGthLiveMark && allHoursEligible));
  const isAllHoursQueued =
    !ignoreMarketClosed && !isLiveGth && session.state === 'CLOSED' && allHoursEligible;
  const isExtendedOrAllHours = isLiveGth || isAllHoursQueued;
  const marketHours: 'regular_hours' | 'regular_curb_hours' = isExtendedOrAllHours
    ? 'regular_curb_hours'
    : 'regular_hours';
  const marketOrdersBlocked =
    isExtendedOrAllHours || (!ignoreMarketClosed && !isRthSession && Boolean(overnightMarkOnly));
  return {
    session,
    isRthSession,
    allHoursEligible,
    hasGthLiveMark,
    isLiveGth,
    isAllHoursQueued,
    isExtendedOrAllHours,
    marketHours,
    marketOrdersBlocked,
  };
}
