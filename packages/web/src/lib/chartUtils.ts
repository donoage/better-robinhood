import type {
  IChartApi,
  IRange,
  LogicalRange,
  TickMarkFormatter,
  TickMarkType,
  Time,
} from 'lightweight-charts';
import {
  getEasternParts,
  getEquityMarketSessionStatus,
  getInterdayBarDateStr,
  getInterdayPeriodKey,
  getInterdayPeriodStartUtcSec,
  getMarketSessionStatus,
  is24HourMarketOpen,
  isGthCurbEligibleSymbol,
  resolveIndexQuoteSymbol,
} from '@better-robinhood/shared';
import { type CandleBar, type ChartBounds, type ChartInterval } from './chartsAndAnalytics';
import { isHigherTimeframeInterval } from './chartTimeframes';

/**
 * TradingView "Scale price chart only" autoscaleInfoProvider for lightweight-charts v5.
 * Returning `null` excludes overlay indicators (VWAP, EMA, SMA) and inactive price series
 * from the right price scale's auto-range calculation so overlays never distort price scaling.
 */
export const EXCLUDE_FROM_PRICE_AUTOSCALE = (): null => null;

/**
 * Sanitizes user-entered ticker symbols while preserving dot, hyphen, and caret class/index
 * characters (e.g. `BRK-B`, `BRK.B`, `BF-B`, `^SPX`) consistent with backend validation
 * (`/^[A-Z0-9.\-^]{1,12}$/`).
 */
export function sanitizeTickerSymbol(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9.\-^]/g, '')
    .slice(0, 12);
}

export interface OpenMarketChartPalette {
  canvasBg: string;
  headerBg: string;
  gridLine: string;
  axisText: string;
  scaleBorder: string;
  paneSeparator: string;
  paneSeparatorHover: string;
  crosshairLine: string;
  crosshairLabelBg: string;
  watermark: string;
  upCandle: string;
  downCandle: string;
  upVolume: string;
  downVolume: string;
  areaTopUp: string;
  areaBottomUp: string;
  areaTopDown: string;
  areaBottomDown: string;
  priceLine: string;
  ema9: string;
  ema20: string;
  sma50: string;
  vwap: string;
  rsiLine: string;
  rsiUpper: string;
  rsiLower: string;
  macdHistUp: string;
  macdHistDown: string;
  macdLine: string;
  macdSignal: string;
}

const OPENMARKET_DARK_PALETTE: OpenMarketChartPalette = {
  canvasBg: '#141517',
  headerBg: '#181A1E',
  gridLine: 'rgba(255, 255, 255, 0.028)',
  axisText: '#7E8591',
  scaleBorder: 'rgba(255, 255, 255, 0.075)',
  paneSeparator: 'rgba(255, 255, 255, 0.075)',
  paneSeparatorHover: 'rgba(255, 255, 255, 0.18)',
  crosshairLine: 'rgba(232, 234, 238, 0.26)',
  crosshairLabelBg: '#22252B',
  watermark: 'rgba(232, 234, 238, 0.035)',
  upCandle: '#26A69A',
  downCandle: '#D1594D',
  upVolume: 'rgba(38, 166, 154, 0.24)',
  downVolume: 'rgba(209, 89, 77, 0.24)',
  areaTopUp: 'rgba(38, 166, 154, 0.20)',
  areaBottomUp: 'rgba(38, 166, 154, 0.0)',
  areaTopDown: 'rgba(209, 89, 77, 0.20)',
  areaBottomDown: 'rgba(209, 89, 77, 0.0)',
  priceLine: 'rgba(232, 234, 238, 0.34)',
  ema9: '#C9A255',
  ema20: '#6A96BF',
  sma50: '#957FB8',
  vwap: 'rgba(232, 234, 238, 0.32)',
  rsiLine: '#6E95BC',
  rsiUpper: 'rgba(209, 89, 77, 0.28)',
  rsiLower: 'rgba(38, 166, 154, 0.28)',
  macdHistUp: 'rgba(38, 166, 154, 0.40)',
  macdHistDown: 'rgba(209, 89, 77, 0.40)',
  macdLine: '#6E95BC',
  macdSignal: '#C9A255',
};

const OPENMARKET_PAPER_PALETTE: OpenMarketChartPalette = {
  canvasBg: '#F6F3EB',
  headerBg: '#EFECE4',
  gridLine: 'rgba(24, 26, 30, 0.05)',
  axisText: '#646A75',
  scaleBorder: 'rgba(24, 26, 30, 0.10)',
  paneSeparator: 'rgba(24, 26, 30, 0.10)',
  paneSeparatorHover: 'rgba(24, 26, 30, 0.22)',
  crosshairLine: 'rgba(24, 26, 30, 0.30)',
  crosshairLabelBg: '#DDD8CC',
  watermark: 'rgba(24, 26, 30, 0.045)',
  upCandle: '#1E8A7E',
  downCandle: '#C44E43',
  upVolume: 'rgba(30, 138, 126, 0.22)',
  downVolume: 'rgba(196, 78, 67, 0.22)',
  areaTopUp: 'rgba(30, 138, 126, 0.18)',
  areaBottomUp: 'rgba(30, 138, 126, 0.0)',
  areaTopDown: 'rgba(196, 78, 67, 0.18)',
  areaBottomDown: 'rgba(196, 78, 67, 0.0)',
  priceLine: 'rgba(24, 26, 30, 0.34)',
  ema9: '#A88132',
  ema20: '#4B78A3',
  sma50: '#7A639E',
  vwap: 'rgba(24, 26, 30, 0.36)',
  rsiLine: '#4B78A3',
  rsiUpper: 'rgba(196, 78, 67, 0.32)',
  rsiLower: 'rgba(30, 138, 126, 0.32)',
  macdHistUp: 'rgba(30, 138, 126, 0.38)',
  macdHistDown: 'rgba(196, 78, 67, 0.38)',
  macdLine: '#4B78A3',
  macdSignal: '#A88132',
};

export function getOpenMarketChartPalette(isPaper: boolean): OpenMarketChartPalette {
  return isPaper ? OPENMARKET_PAPER_PALETTE : OPENMARKET_DARK_PALETTE;
}

export const EASTERN_TIMEZONE = 'America/New_York';

interface EasternFormattedParts {
  year: string;
  month: string;
  monthNum: number;
  day: string;
  dayNum: number;
  hour12: string;
  minute: string;
  second: string;
  dayPeriod: string;
  tzName: string;
  isUtcAheadOfEt: boolean;
  isEtMidnight: boolean;
}

const MONTH_SHORT_TO_NUM: Readonly<Record<string, number>> = {
  Jan: 1,
  Feb: 2,
  Mar: 3,
  Apr: 4,
  May: 5,
  Jun: 6,
  Jul: 7,
  Aug: 8,
  Sep: 9,
  Oct: 10,
  Nov: 11,
  Dec: 12,
};

interface UtcCalendarParts {
  year: string;
  month: string;
  day: string;
}

const ET_DATETIME_PARTS_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: EASTERN_TIMEZONE,
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
  hour12: true,
  timeZoneName: 'short',
});

const UTC_DATE_PARTS_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

const MAX_ET_FORMAT_CACHE = 2_048;
const etFormatCache = new Map<number, EasternFormattedParts>();

function getEasternFormattedParts(timeSec: number): EasternFormattedParts | null {
  if (!Number.isFinite(timeSec)) return null;
  const sec = Math.floor(timeSec);
  const cached = etFormatCache.get(sec);
  if (cached !== undefined) return cached;

  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return null;

  let year = '';
  let month = '';
  let day = '';
  let hour12 = '12';
  let minute = '00';
  let second = '00';
  let dayPeriod = 'AM';
  let tzName = 'ET';

  for (const part of ET_DATETIME_PARTS_FMT.formatToParts(d)) {
    switch (part.type) {
      case 'year':
        year = part.value;
        break;
      case 'month':
        month = part.value;
        break;
      case 'day':
        day = part.value;
        break;
      case 'hour':
        hour12 = part.value === '0' ? '12' : part.value;
        break;
      case 'minute':
        minute = part.value.padStart(2, '0');
        break;
      case 'second':
        second = part.value.padStart(2, '0');
        break;
      case 'dayPeriod':
        dayPeriod = part.value.toUpperCase();
        break;
      case 'timeZoneName':
        tzName = part.value || 'ET';
        break;
    }
  }

  const yearNum = Number.parseInt(year, 10) || d.getUTCFullYear();
  const monthNum = MONTH_SHORT_TO_NUM[month] ?? d.getUTCMonth() + 1;
  const dayNum = Number.parseInt(day, 10) || d.getUTCDate();
  const utcDateKey =
    d.getUTCFullYear() * 10_000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
  const etDateKey = yearNum * 10_000 + monthNum * 100 + dayNum;
  const isUtcAheadOfEt = utcDateKey > etDateKey;
  const isEtMidnight =
    hour12 === '12' && dayPeriod === 'AM' && minute === '00' && second === '00';

  const result: EasternFormattedParts = {
    year,
    month,
    monthNum,
    day,
    dayNum,
    hour12,
    minute,
    second,
    dayPeriod,
    tzName,
    isUtcAheadOfEt,
    isEtMidnight,
  };
  if (etFormatCache.size >= MAX_ET_FORMAT_CACHE) {
    const oldest = etFormatCache.keys().next().value;
    if (oldest !== undefined) etFormatCache.delete(oldest);
  }
  etFormatCache.set(sec, result);
  return result;
}

function getUtcCalendarParts(time: Time): UtcCalendarParts | null {
  let ms: number;
  if (typeof time === 'number') {
    if (!Number.isFinite(time)) return null;
    ms = Math.floor(time) * 1000;
  } else if (typeof time === 'string') {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(time.trim());
    if (!m) return null;
    ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  } else if (time && typeof time === 'object' && 'year' in time && 'month' in time && 'day' in time) {
    ms = Date.UTC(time.year, time.month - 1, time.day);
  } else {
    return null;
  }
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;

  let year = '';
  let month = '';
  let day = '';
  for (const part of UTC_DATE_PARTS_FMT.formatToParts(d)) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return { year, month, day };
}

/**
 * Returns the active US Eastern timezone abbreviation (`EST` or `EDT`) for `nowMs`.
 */
export function getEasternTzAbbrev(nowMs: number = Date.now()): string {
  const parts = getEasternFormattedParts(Math.floor(nowMs / 1000));
  return parts?.tzName || 'ET';
}

/**
 * Crosshair time pill formatter for lightweight-charts v5.
 * - Intraday bars (`!isInterday`): formats true UTC epoch seconds in US Eastern Time (`America/New_York`, EST/EDT).
 * - Interday bars (`day`/`week`/`month`): preserves Robinhood's `00:00:00Z` UTC-midnight trading date without shifting back 1 day.
 */
export function createEasternChartTimeFormatter(params: {
  isInterday: boolean;
  secondsVisible: boolean;
}): (time: Time) => string {
  const { isInterday, secondsVisible } = params;
  return (time: Time): string => {
    if (isInterday || typeof time !== 'number') {
      const utc = getUtcCalendarParts(time);
      return utc ? `${utc.month} ${utc.day}, ${utc.year}` : '';
    }
    const et = getEasternFormattedParts(time);
    if (!et) return '';
    const yy = et.year.slice(-2);
    const clock = secondsVisible
      ? `${et.hour12}:${et.minute}:${et.second} ${et.dayPeriod}`
      : `${et.hour12}:${et.minute} ${et.dayPeriod}`;
    return `${et.month} ${et.day} '${yy} ${clock} ${et.tzName}`;
  };
}

/**
 * Computes the YTD start UTC epoch second for `lastBarTimeSec`.
 * - Interday (`day`/`week`/`month`): uses UTC calendar year Jan 1 `00:00:00Z` so Robinhood
 *   `00:00:00Z` Jan-1 weekly/monthly bars never regress by a full year.
 * - Intraday: uses US Eastern year Jan 1 `12:00:00 AM EST` (`05:00:00Z`) so prior-year
 *   Dec 31 evening bars (`7:00 PM–11:59 PM EST`) are excluded from the new year's YTD range.
 */
export function getYtdStartTimeSec(lastBarTimeSec: number, isInterday: boolean): number {
  const safeSec = Number.isFinite(lastBarTimeSec) ? Math.floor(lastBarTimeSec) : 0;
  if (isInterday) {
    const utcYear = new Date(safeSec * 1000).getUTCFullYear();
    return Math.floor(Date.UTC(utcYear, 0, 1) / 1000);
  }
  const etYear = Number.parseInt(getEasternParts(safeSec * 1000).dateStr.slice(0, 4), 10);
  const year = Number.isFinite(etYear) ? etYear : new Date(safeSec * 1000).getUTCFullYear();
  return Math.floor(Date.UTC(year, 0, 1, 5, 0, 0) / 1000);
}

/**
 * Bottom time-axis tick mark formatter for lightweight-charts v5.
 * Formats intraday ticks in US Eastern Time (`America/New_York`, 12-hour AM/PM)
 * and preserves UTC-midnight trading dates for daily/weekly/monthly bars.
 *
 * Because `lightweight-charts` assigns `Year`/`Month`/`DayOfMonth` weights on UTC date rollovers
 * (`00:00:00Z` = 7:00 PM EST / 8:00 PM EDT of the ending ET day), evening UTC rollovers render
 * their ET date + clock hour (e.g. `Dec 23 7PM`) instead of a misleading bare ending-day/month/year
 * divider, while true ET midnight (`12:00 AM` ET) renders the new ET date/month/year.
 */
export function createEasternTickMarkFormatter(params: {
  isInterday: boolean;
  secondsVisible: boolean;
}): TickMarkFormatter {
  const { isInterday, secondsVisible } = params;
  return (time: Time, tickMarkType: TickMarkType): string => {
    const tType = tickMarkType as number;
    if (isInterday || typeof time !== 'number') {
      const utc = getUtcCalendarParts(time);
      if (!utc) return '';
      switch (tType) {
        case 0: // TickMarkType.Year
          return utc.year;
        case 1: // TickMarkType.Month
          return utc.month;
        case 2: // TickMarkType.DayOfMonth
          return utc.day;
        default:
          return `${utc.month} ${utc.day}`;
      }
    }
    const et = getEasternFormattedParts(time);
    if (!et) return '';
    switch (tType) {
      case 0: // TickMarkType.Year
      case 1: // TickMarkType.Month
      case 2: // TickMarkType.DayOfMonth
        if (et.isUtcAheadOfEt) {
          return et.minute === '00'
            ? `${et.month} ${et.day} ${et.hour12}${et.dayPeriod}`
            : `${et.hour12}:${et.minute} ${et.dayPeriod}`;
        }
        if (tType === 0) return et.year;
        if (tType === 1) return et.month;
        return `${et.month} ${et.day}`;
      case 4: // TickMarkType.TimeWithSeconds
        return `${et.hour12}:${et.minute}:${et.second} ${et.dayPeriod}`;
      case 3: // TickMarkType.Time
      default:
        if (et.isEtMidnight) {
          if (et.monthNum === 1 && et.dayNum === 1) return et.year;
          if (et.dayNum === 1) return `${et.month} 1`;
          return `${et.month} ${et.day}`;
        }
        return secondsVisible && et.second !== '00'
          ? `${et.hour12}:${et.minute}:${et.second} ${et.dayPeriod}`
          : `${et.hour12}:${et.minute} ${et.dayPeriod}`;
    }
  };
}

/**
 * Shared lightweight-charts `localization` + `timeScale` options enforcing US Eastern Time (`America/New_York`).
 */
export function getEasternChartTimeOptions(params: {
  isInterday: boolean;
  secondsVisible: boolean;
}): {
  localization: { timeFormatter: (time: Time) => string };
  timeScale: {
    timeVisible: boolean;
    secondsVisible: boolean;
    tickMarkMaxCharacterLength: number;
    tickMarkFormatter: TickMarkFormatter;
  };
} {
  return {
    localization: {
      timeFormatter: createEasternChartTimeFormatter(params),
    },
    timeScale: {
      timeVisible: !params.isInterday,
      secondsVisible: params.secondsVisible,
      tickMarkMaxCharacterLength: params.isInterday ? 8 : 11,
      tickMarkFormatter: createEasternTickMarkFormatter(params),
    },
  };
}

export const CASH_INDEX_SYMBOLS: ReadonlySet<string> = new Set<string>([
  'SPX',
  'XSP',
  'NDX',
  'RUT',
  'VIX',
  'DJX',
  'OEX',
  'XEO',
  'MRUT',
]);

export const CHART_INTERVAL_STEP_SEC: Partial<Record<ChartInterval, number>> = {
  '15second': 15,
  '30second': 30,
  minute: 60,
  '5minute': 300,
  '10minute': 600,
  '15minute': 900,
  '30minute': 1_800,
  hour: 3_600,
  '4hour': 14_400,
};

/**
 * Returns true during US equity extended trading hours (Mon–Fri, non-holiday, 04:00–20:00 ET),
 * covering Pre-Market, Regular Trading Hours, and After-Hours (e.g. Nasdaq TotalView L2 & extended candles).
 */
export function isUsEquityExtendedSessionOpen(nowMs: number): boolean {
  const session = getMarketSessionStatus(nowMs, 'SPY');
  if (session.state === 'REGULAR_OPEN' || session.state === 'EARLY_CLOSE_SOON') {
    return true;
  }
  if (session.label === 'Market Holiday') return false;
  const et = getEasternParts(nowMs);
  if (et.dayOfWeek === 0 || et.dayOfWeek === 6) return false;
  return et.minutesFromMidnight >= 4 * 60 && et.minutesFromMidnight < 20 * 60;
}

/**
 * Returns true only when `nowMs` falls inside the active candle bucket `[lastBarTimeSec, lastBarTimeSec + stepSec)`
 * (or matches the same ET trading day / week / month period for interday candles, honoring Robinhood's
 * `00:00:00Z` UTC-midnight date convention).
 * Prevents stale ticks or delayed bar refreshes from mutating a prior completed candle's wicks/close.
 */
export function isTickInCandleBucket(
  lastBarTimeSec: number,
  interval: ChartInterval,
  nowMs: number,
  stepSecOverride?: number,
): boolean {
  if (!Number.isFinite(lastBarTimeSec) || lastBarTimeSec <= 0 || !Number.isFinite(nowMs)) {
    return false;
  }
  if (!stepSecOverride && (interval === 'day' || interval === 'week' || interval === 'month')) {
    const barDate = getInterdayBarDateStr(lastBarTimeSec);
    if (!barDate) return false;
    return (
      getInterdayPeriodKey(barDate, interval) ===
      getInterdayPeriodKey(getEasternParts(nowMs).dateStr, interval)
    );
  }
  const stepSec = stepSecOverride ?? CHART_INTERVAL_STEP_SEC[interval];
  if (!stepSec || !Number.isFinite(stepSec) || stepSec <= 0) return false;
  const nowSec = Math.floor(nowMs / 1000);
  return nowSec >= lastBarTimeSec && nowSec < lastBarTimeSec + stepSec;
}

/**
 * Computes the next strictly-ascending candle timestamp (`timeSec`) when a live tick arrives
 * after `lastBarTimeSec`'s bucket has completed, or `null` if no valid rollover bucket applies.
 * Supports both intraday fixed-step intervals and interday (`day`/`week`/`month`) intervals.
 */
export function getLiveRolloverBucketSec(
  lastBarTimeSec: number,
  interval: ChartInterval,
  nowMs: number,
  stepSecOverride?: number,
): number | null {
  if (!Number.isFinite(lastBarTimeSec) || lastBarTimeSec <= 0 || !Number.isFinite(nowMs)) {
    return null;
  }
  if (!stepSecOverride && (interval === 'day' || interval === 'week' || interval === 'month')) {
    const lastBarDate = getInterdayBarDateStr(lastBarTimeSec);
    const todayEtDate = getEasternParts(nowMs).dateStr;
    if (!lastBarDate || !todayEtDate) return null;
    const lastKey = getInterdayPeriodKey(lastBarDate, interval);
    const todayKey = getInterdayPeriodKey(todayEtDate, interval);
    if (!lastKey || !todayKey || todayKey <= lastKey) return null;
    const bucketSec = getInterdayPeriodStartUtcSec(todayEtDate, interval);
    return bucketSec !== null && bucketSec > lastBarTimeSec ? bucketSec : null;
  }
  const stepSec = stepSecOverride ?? CHART_INTERVAL_STEP_SEC[interval];
  if (!stepSec || !Number.isFinite(stepSec) || stepSec <= 0) return null;
  const nowSec = Math.floor(nowMs / 1000);
  if (nowSec < lastBarTimeSec + stepSec) return null;
  // Preserve lastBarTimeSec's phase offset (e.g., RTH hour bars anchored at :30 ET instead of :00)
  const stepsElapsed = Math.floor((nowSec - lastBarTimeSec) / stepSec);
  const bucketSec = lastBarTimeSec + stepsElapsed * stepSec;
  return bucketSec > lastBarTimeSec ? bucketSec : null;
}

export function isCashIndexSymbol(symbol: string): boolean {
  return CASH_INDEX_SYMBOLS.has(resolveIndexQuoteSymbol(symbol));
}

/**
 * Returns true only when live spot ticks belong to an actively trading session for the
 * selected symbol, interval, and bounds. Prevents after-hours / overnight / weekend ticks
 * from mutating closed RTH or daily candle wicks and closes.
 *
 * - Non-option equities use `getEquityMarketSessionStatus` (16:00 ET / 13:00 ET early close),
 *   preventing SPY/QQQ/IWM equity candles from mutating during the 16:00–16:15 ET options window.
 * - Cash indexes (SPX/NDX/RUT/VIX/etc.) are restricted to equity RTH even under extended/24_5.
 * - Options allow `EXTENDED_CURB` only for GTH/curb-eligible symbols when `bounds !== 'regular'`.
 */
export function canMutateLiveCandle(
  symbol: string,
  interval: ChartInterval,
  bounds: ChartBounds,
  nowMs: number,
  isOptionContract = false,
): boolean {
  const isHigherTf = interval === 'day' || interval === 'week' || interval === 'month';

  if (isOptionContract) {
    const optSession = getMarketSessionStatus(nowMs, symbol);
    const isOptRthOpen =
      optSession.state === 'REGULAR_OPEN' || optSession.state === 'EARLY_CLOSE_SOON';
    if (bounds === 'regular' || isHigherTf) {
      return isOptRthOpen;
    }
    if (isGthCurbEligibleSymbol(symbol)) {
      return isOptRthOpen || optSession.state === 'EXTENDED_CURB';
    }
    return isOptRthOpen;
  }

  const eqSession = getEquityMarketSessionStatus(nowMs);
  const isEqRthOpen =
    eqSession.state === 'REGULAR_OPEN' || eqSession.state === 'EARLY_CLOSE_SOON';

  if (isCashIndexSymbol(symbol)) {
    return isEqRthOpen;
  }
  if (bounds === 'regular' || isHigherTf) {
    return isEqRthOpen;
  }
  if (bounds === '24_5') {
    return isEqRthOpen || is24HourMarketOpen(nowMs);
  }
  // bounds === 'extended': US pre-market + after-hours (Mon–Fri 04:00–20:00 ET, non-holidays)
  return isUsEquityExtendedSessionOpen(nowMs);
}

function mapTimestampToLogicalIndex(bars: readonly CandleBar[], targetSec: number): number {
  const n = bars.length;
  if (n <= 1) return 0;
  const firstSec = bars[0]!.timeSec;
  const lastSec = bars[n - 1]!.timeSec;
  if (targetSec <= firstSec) return 0;
  if (targetSec >= lastSec) return n - 1;

  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid]!.timeSec < targetSec) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (bars[lo]!.timeSec === targetSec || lo === 0) return lo;
  const prevSec = bars[lo - 1]!.timeSec;
  const span = bars[lo]!.timeSec - prevSec;
  if (span <= 0) return lo;
  return lo - 1 + (targetSec - prevSec) / span;
}

/**
 * Computes a target tile's visible logical range when synced from a source chart.
 * When `timeRange` is valid and overlaps `ownBars`, maps `timeRange.from..to` onto `ownBars`
 * via binary search and preserves any right-margin overshoot (`max(0, logicalRange.to - sourceLastIdx)`),
 * so tiles with different bar densities (e.g. SPY 24H vs SPX RTH or sparse option contracts) stay
 * timestamp-aligned instead of drifting by raw bar count.
 */
export function computeSyncedLogicalRange(
  ownBars: readonly CandleBar[],
  timeRange: IRange<Time> | null,
  logicalRange: LogicalRange | null,
  sourceLastIdx: number,
): LogicalRange | null {
  const n = ownBars.length;
  if (n === 0) return null;
  const ownLastIdx = n - 1;

  const hasValidLogical = Boolean(
    logicalRange &&
      Number.isFinite(logicalRange.from) &&
      Number.isFinite(logicalRange.to) &&
      logicalRange.to > logicalRange.from,
  );
  const rightOvershoot =
    hasValidLogical && logicalRange ? Math.max(0, logicalRange.to - sourceLastIdx) : 0;
  const leftOvershoot =
    hasValidLogical && logicalRange ? Math.min(0, logicalRange.from) : 0;

  if (
    timeRange &&
    typeof timeRange.from === 'number' &&
    typeof timeRange.to === 'number' &&
    Number.isFinite(timeRange.from) &&
    Number.isFinite(timeRange.to) &&
    timeRange.to > timeRange.from
  ) {
    const ownFirstSec = ownBars[0]!.timeSec;
    const ownLastSec = ownBars[ownLastIdx]!.timeSec;
    const overlaps = ownFirstSec <= timeRange.to && ownLastSec >= timeRange.from;
    if (overlaps) {
      let from = mapTimestampToLogicalIndex(ownBars, timeRange.from);
      let to = mapTimestampToLogicalIndex(ownBars, timeRange.to);

      if (timeRange.from <= ownFirstSec && leftOvershoot < 0) {
        from += leftOvershoot;
      }
      if (rightOvershoot > 0 && (timeRange.to >= ownLastSec || (hasValidLogical && logicalRange!.to > sourceLastIdx))) {
        to += rightOvershoot;
      }
      if (to <= from) {
        to = from + Math.max(1, rightOvershoot);
      }
      if (Number.isFinite(from) && Number.isFinite(to) && to > from) {
        return { from, to } as LogicalRange;
      }
    }
  }

  if (hasValidLogical && logicalRange) {
    const fromRel = logicalRange.from - sourceLastIdx;
    const toRel = logicalRange.to - sourceLastIdx;
    return {
      from: ownLastIdx + fromRel,
      to: ownLastIdx + toRel,
    } as LogicalRange;
  }

  return null;
}

export interface ChartWheelInteractionsOptions {
  el: HTMLElement;
  getChart: () => IChartApi | null;
  hasBars: () => boolean;
  onPinchOrScrollStart?: () => void;
  onBeforeHorizontalShift?: () => void;
}

/**
 * Attaches smooth macOS two-finger horizontal trackpad pan and TradingView-style vertical
 * price-scale wheel zoom (scrolling over any pane's right price axis expands/compacts that axis)
 * to a lightweight-charts v5 container. Returns a cleanup disposer.
 */
export function attachChartWheelInteractions(
  options: ChartWheelInteractionsOptions,
): () => void {
  const { el, getChart, hasBars, onPinchOrScrollStart, onBeforeHorizontalShift } = options;
  let wheelRaf: number | null = null;
  let pendingWheelDx = 0;

  const handleWheel = (e: WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      onPinchOrScrollStart?.();
      return; // Allow trackpad pinch-to-zoom through to lightweight-charts
    }

    // 1. Vertical price-scale scroll zoom when hovering any pane's right price axis
    const activeChart = getChart();
    if (
      activeChart &&
      hasBars() &&
      e.deltaY !== 0 &&
      Math.abs(e.deltaY) >= Math.abs(e.deltaX)
    ) {
      const panes = typeof activeChart.panes === 'function' ? activeChart.panes() : [];
      let paneIndex = 0;
      let paneRect: DOMRect | null = null;
      if (panes.length > 0) {
        for (let i = 0; i < panes.length; i++) {
          const p = panes[i];
          if (!p) continue;
          const pEl = typeof p.getHTMLElement === 'function' ? p.getHTMLElement() : null;
          const r = pEl?.getBoundingClientRect?.();
          if (r && r.height > 0 && e.clientY >= r.top && e.clientY <= r.bottom) {
            paneIndex = typeof p.paneIndex === 'function' ? p.paneIndex() : i;
            paneRect = r;
            break;
          }
        }
      } else {
        paneRect = el.getBoundingClientRect();
      }
      if (paneRect && paneRect.width > 0) {
        const rps = activeChart.priceScale('right', paneIndex);
        const rw = typeof rps?.width === 'function' ? Number(rps.width()) : 0;
        if (rw > 0 && e.clientX >= paneRect.right - rw && e.clientX <= paneRect.right) {
          const range = rps.getVisibleRange();
          if (
            range &&
            Number.isFinite(range.from) &&
            Number.isFinite(range.to) &&
            range.to > range.from
          ) {
            if (e.cancelable) e.preventDefault();
            e.stopImmediatePropagation();
            const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 120 : 1;
            const dy = Math.max(-120, Math.min(120, e.deltaY * unit));
            const factor = Math.exp(dy * 0.0022);
            const mid = (range.from + range.to) / 2;
            const half = (range.to - range.from) / 2;
            const minHalf = Math.max(Math.abs(mid) * 1e-6, 1e-6);
            const nextHalf = Math.max(minHalf, half * factor);
            if (Number.isFinite(nextHalf) && nextHalf <= 1e12) {
              rps.setVisibleRange({ from: mid - nextHalf, to: mid + nextHalf });
            }
            onPinchOrScrollStart?.();
            return;
          }
        }
      }
    }

    onPinchOrScrollStart?.();
    const absX = Math.abs(e.deltaX);
    const absY = Math.abs(e.deltaY);
    if (absX === 0 || absX < absY * 0.6) return;

    e.preventDefault();
    e.stopPropagation();

    pendingWheelDx += e.deltaX;
    if (wheelRaf === null) {
      wheelRaf = window.requestAnimationFrame(() => {
        wheelRaf = null;
        const totalDx = pendingWheelDx;
        pendingWheelDx = 0;
        if (!Number.isFinite(totalDx) || totalDx === 0) return;

        const chartNow = getChart();
        if (!chartNow) return;

        const ts = chartNow.timeScale();
        const cur = ts.getVisibleLogicalRange();
        if (!cur || !Number.isFinite(cur.from) || !Number.isFinite(cur.to)) return;
        const visibleBars = Math.max(5, cur.to - cur.from);
        const plotWidthPx = Math.max(100, el.clientWidth - 58);
        const pxPerBar = plotWidthPx / visibleBars;
        const shiftBars = totalDx / pxPerBar;
        if (!Number.isFinite(shiftBars) || shiftBars === 0) return;

        onBeforeHorizontalShift?.();
        try {
          ts.setVisibleLogicalRange({
            from: cur.from + shiftBars,
            to: cur.to + shiftBars,
          });
        } catch {
          // ignore transient range errors if chart cleared mid-frame
        }
      });
    }
  };

  el.addEventListener('wheel', handleWheel, { passive: false, capture: true });

  return () => {
    if (wheelRaf !== null) {
      window.cancelAnimationFrame(wheelRaf);
      wheelRaf = null;
    }
    pendingWheelDx = 0;
    el.removeEventListener('wheel', handleWheel, { capture: true });
  };
}

/**
 * Computes the reference price for the tile header %chg badge:
 * - On `day` interval: prior day's close (falling back to first bar open if only 1 bar).
 * - On intraday intervals: prior ET session's last bar close when multiple ET dates exist
 *   in `bars`, falling back to the first bar's open for single-session data.
 */
export function computeSessionReferenceOpen(
  bars: readonly CandleBar[],
  interval: ChartInterval,
): number | null {
  if (bars.length === 0) return null;
  if (isHigherTimeframeInterval(interval)) {
    if (bars.length >= 2) {
      const prevClose = bars[bars.length - 2]!.close;
      return Number.isFinite(prevClose) && prevClose > 0 ? prevClose : null;
    }
    const open = bars[0]!.open;
    return Number.isFinite(open) && open > 0 ? open : null;
  }

  const latestBar = bars[bars.length - 1]!;
  const latestEtDate = getEasternParts(latestBar.timeSec * 1000).dateStr;
  for (let i = bars.length - 2; i >= 0; i--) {
    const bar = bars[i]!;
    if (getEasternParts(bar.timeSec * 1000).dateStr !== latestEtDate) {
      return Number.isFinite(bar.close) && bar.close > 0 ? bar.close : null;
    }
  }
  const firstOpen = bars[0]!.open;
  return Number.isFinite(firstOpen) && firstOpen > 0 ? firstOpen : null;
}

/**
 * Computes the preserved visible logical range after `setData` replaces a chart's bar array
 * within the same symbol/interval/bounds context.
 *
 * - If pinned near the live right edge (`curRange.to >= prevBarsLen - 2`): shifts both `from`
 *   and `to` by `newBarsLen - prevBarsLen` so live appends and background historical backfills
 *   keep the right edge anchored.
 * - Otherwise (scrolled back in history): counts how many older bars were prepended strictly
 *   before `prevFirstBarTimeSec` via binary search on ascending `newBars` and shifts both `from`
 *   and `to` by `prependedCount` so background backfill never teleports the viewport into the past.
 *
 * Returns `null` when no range adjustment is needed.
 */
export function computePreservedLogicalRangeAfterSetData(params: {
  prevBarsLen: number;
  prevFirstBarTimeSec: number | null;
  newBars: readonly Pick<CandleBar, 'timeSec'>[];
  curRange: LogicalRange | null;
}): { from: number; to: number } | null {
  const { prevBarsLen, prevFirstBarTimeSec, newBars, curRange } = params;
  const newBarsLen = newBars.length;
  if (
    prevBarsLen <= 0 ||
    newBarsLen <= 0 ||
    !curRange ||
    !Number.isFinite(curRange.from) ||
    !Number.isFinite(curRange.to)
  ) {
    return null;
  }

  const wasPinnedNearLive = curRange.to >= prevBarsLen - 2;
  if (wasPinnedNearLive) {
    const delta = newBarsLen - prevBarsLen;
    if (delta === 0) return null;
    if (delta < 0) {
      const minTo = Math.max(0, newBarsLen - 1);
      const nextTo = Math.max(minTo, curRange.to + delta);
      const rawFrom = curRange.from + delta;
      const nextFrom = curRange.from >= -1 ? Math.max(-1, rawFrom) : Math.max(curRange.from, rawFrom);
      return {
        from: nextFrom,
        to: nextTo,
      };
    }
    return {
      from: curRange.from + delta,
      to: curRange.to + delta,
    };
  }

  if (prevFirstBarTimeSec === null || !Number.isFinite(prevFirstBarTimeSec)) {
    return null;
  }

  let lo = 0;
  let hi = newBarsLen;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (newBars[mid]!.timeSec < prevFirstBarTimeSec) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const prependedCount = lo;
  if (prependedCount <= 0 || prependedCount >= newBarsLen) {
    return null;
  }
  return {
    from: curRange.from + prependedCount,
    to: curRange.to + prependedCount,
  };
}
