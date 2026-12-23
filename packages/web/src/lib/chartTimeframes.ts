import type { ChartInterval } from './chartsAndAnalytics';

export type NormalizedTimeframeId =
  | '30s'
  | '1m'
  | '5m'
  | '15m'
  | '30m'
  | '1h'
  | '4h'
  | '1d'
  | '1w';

export type NormalizedChartInterval =
  | '30second'
  | 'minute'
  | '5minute'
  | '15minute'
  | '30minute'
  | 'hour'
  | '4hour'
  | 'day'
  | 'week';

export interface NormalizedTimeframeSpec {
  id: NormalizedTimeframeId;
  label: NormalizedTimeframeId;
  interval: NormalizedChartInterval;
  hotkey: string;
  isHigherTimeframe: boolean;
  isFastIntraday: boolean;
}

export const NORMALIZED_CHART_TIMEFRAMES: readonly NormalizedTimeframeSpec[] = [
  {
    id: '30s',
    label: '30s',
    interval: '30second',
    hotkey: '1',
    isHigherTimeframe: false,
    isFastIntraday: true,
  },
  {
    id: '1m',
    label: '1m',
    interval: 'minute',
    hotkey: '2',
    isHigherTimeframe: false,
    isFastIntraday: true,
  },
  {
    id: '5m',
    label: '5m',
    interval: '5minute',
    hotkey: '3',
    isHigherTimeframe: false,
    isFastIntraday: false,
  },
  {
    id: '15m',
    label: '15m',
    interval: '15minute',
    hotkey: '4',
    isHigherTimeframe: false,
    isFastIntraday: false,
  },
  {
    id: '30m',
    label: '30m',
    interval: '30minute',
    hotkey: '5',
    isHigherTimeframe: false,
    isFastIntraday: false,
  },
  {
    id: '1h',
    label: '1h',
    interval: 'hour',
    hotkey: '6',
    isHigherTimeframe: false,
    isFastIntraday: false,
  },
  {
    id: '4h',
    label: '4h',
    interval: '4hour',
    hotkey: '7',
    isHigherTimeframe: false,
    isFastIntraday: false,
  },
  {
    id: '1d',
    label: '1d',
    interval: 'day',
    hotkey: '8',
    isHigherTimeframe: true,
    isFastIntraday: false,
  },
  {
    id: '1w',
    label: '1w',
    interval: 'week',
    hotkey: '9',
    isHigherTimeframe: true,
    isFastIntraday: false,
  },
] as const;

export const NORMALIZED_TIMEFRAME_IDS: readonly NormalizedTimeframeId[] =
  NORMALIZED_CHART_TIMEFRAMES.map((t) => t.id);

export const NORMALIZED_CHART_INTERVALS: readonly NormalizedChartInterval[] =
  NORMALIZED_CHART_TIMEFRAMES.map((t) => t.interval);

export const TIMEFRAME_SPEC_BY_ID: Readonly<
  Record<NormalizedTimeframeId, NormalizedTimeframeSpec>
> = Object.fromEntries(NORMALIZED_CHART_TIMEFRAMES.map((t) => [t.id, t])) as Record<
  NormalizedTimeframeId,
  NormalizedTimeframeSpec
>;

export const TIMEFRAME_SPEC_BY_INTERVAL: Readonly<
  Record<NormalizedChartInterval, NormalizedTimeframeSpec>
> = Object.fromEntries(NORMALIZED_CHART_TIMEFRAMES.map((t) => [t.interval, t])) as Record<
  NormalizedChartInterval,
  NormalizedTimeframeSpec
>;

const EXACT_ALIAS_MAP: Readonly<Record<string, NormalizedTimeframeId>> = {
  '30s': '30s',
  '30second': '30s',
  '15s': '30s',
  '15second': '30s',
  '1m': '1m',
  minute: '1m',
  '5m': '5m',
  '5minute': '5m',
  '10m': '5m',
  '10minute': '5m',
  '15m': '15m',
  '15minute': '15m',
  '30m': '30m',
  '30minute': '30m',
  '1h': '1h',
  hour: '1h',
  '4h': '4h',
  '4hour': '4h',
  '12h': '4h',
  '1d': '1d',
  '1D': '1d',
  D: '1d',
  d: '1d',
  day: '1d',
  '1w': '1w',
  '1W': '1w',
  W: '1w',
  w: '1w',
  Wk: '1w',
  wk: '1w',
  week: '1w',
  '1M': '1w',
  Mo: '1w',
  mo: '1w',
  month: '1w',
};

/**
 * Normalizes canonical IDs (`30s`, `1m`, `5m`, `15m`, `30m`, `1h`, `4h`, `1d`, `1w`),
 * backend `ChartInterval` strings (`30second`, `minute`, `day`, `week`, ...),
 * and legacy persisted IDs (`D`, `Wk`, `Mo`, `12h`, `1D`, `15s`) into a `NormalizedTimeframeId`.
 */
export function normalizeTimeframeId(raw: unknown): NormalizedTimeframeId | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (Object.hasOwn(EXACT_ALIAS_MAP, trimmed)) {
    return EXACT_ALIAS_MAP[trimmed]!;
  }
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(EXACT_ALIAS_MAP, lower)) {
    return EXACT_ALIAS_MAP[lower]!;
  }
  return null;
}

export function normalizeChartInterval(raw: unknown): NormalizedChartInterval | null {
  const tfId = normalizeTimeframeId(raw);
  return tfId ? TIMEFRAME_SPEC_BY_ID[tfId].interval : null;
}

export function isHigherTimeframeInterval(interval: ChartInterval): boolean {
  return interval === 'day' || interval === 'week' || interval === 'month';
}
