import {
  getEasternParts,
  getMarketSessionStatus,
  is24HourMarketOpen,
  isGthCurbEligibleSymbol,
  resolveIndexQuoteSymbol,
} from '@better-robinhood/shared';
import { type CandleBar, type ChartBounds, type ChartInterval } from './chartsAndAnalytics';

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

const CASH_INDEX_SYMBOLS = new Set<string>([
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
 * (or matches the same ET trading calendar date for `day` candles).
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
  if (interval === 'day' && !stepSecOverride) {
    return getEasternParts(lastBarTimeSec * 1000).dateStr === getEasternParts(nowMs).dateStr;
  }
  const stepSec = stepSecOverride ?? CHART_INTERVAL_STEP_SEC[interval];
  if (!stepSec || !Number.isFinite(stepSec) || stepSec <= 0) return false;
  const nowSec = Math.floor(nowMs / 1000);
  return nowSec >= lastBarTimeSec && nowSec < lastBarTimeSec + stepSec;
}

/**
 * Returns true only when live spot ticks belong to an actively trading session for the
 * selected symbol, interval, and bounds. Prevents after-hours / overnight / weekend ticks
 * from mutating closed RTH or daily candle wicks and closes.
 */
export function canMutateLiveCandle(
  symbol: string,
  interval: ChartInterval,
  bounds: ChartBounds,
  nowMs: number,
  isOptionContract = false,
): boolean {
  const session = getMarketSessionStatus(nowMs, symbol);
  const isRthOpen =
    session.state === 'REGULAR_OPEN' || session.state === 'EARLY_CLOSE_SOON';
  if (bounds === 'regular' || interval === 'day') {
    return isRthOpen;
  }
  if (isOptionContract && isGthCurbEligibleSymbol(symbol)) {
    return isRthOpen || session.state === 'EXTENDED_CURB';
  }
  if (CASH_INDEX_SYMBOLS.has(resolveIndexQuoteSymbol(symbol))) {
    return isRthOpen;
  }
  if (bounds === '24_5') {
    return isRthOpen || is24HourMarketOpen(nowMs);
  }
  // bounds === 'extended': US pre-market + after-hours (Mon–Fri 04:00–20:00 ET, non-holidays)
  return isUsEquityExtendedSessionOpen(nowMs);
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
  if (interval === 'day') {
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
