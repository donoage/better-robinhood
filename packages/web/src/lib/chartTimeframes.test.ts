import { describe, expect, it } from 'vitest';
import {
  isHigherTimeframeInterval,
  NORMALIZED_CHART_TIMEFRAMES,
  normalizeChartInterval,
  normalizeTimeframeId,
  TIMEFRAME_SPEC_BY_ID,
} from './chartTimeframes';

describe('chartTimeframes', () => {
  it('exposes normalized timeframes covering 30s, 1m, 5m, 15m, 30m, 1h, 4h, 1d, 1w with hotkeys 1..9', () => {
    expect(NORMALIZED_CHART_TIMEFRAMES.map((t) => t.id)).toEqual([
      '30s',
      '1m',
      '5m',
      '15m',
      '30m',
      '1h',
      '4h',
      '1d',
      '1w',
    ]);
    expect(NORMALIZED_CHART_TIMEFRAMES.map((t) => t.hotkey)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
    ]);
    expect(TIMEFRAME_SPEC_BY_ID['30s'].interval).toBe('30second');
    expect(TIMEFRAME_SPEC_BY_ID['1m'].interval).toBe('minute');
    expect(TIMEFRAME_SPEC_BY_ID['4h'].interval).toBe('4hour');
    expect(TIMEFRAME_SPEC_BY_ID['1d'].interval).toBe('day');
    expect(TIMEFRAME_SPEC_BY_ID['1w'].interval).toBe('week');
  });

  it('normalizes legacy persisted IDs and backend intervals without colliding 1m vs 1M', () => {
    expect(normalizeTimeframeId('D')).toBe('1d');
    expect(normalizeTimeframeId('1D')).toBe('1d');
    expect(normalizeTimeframeId('day')).toBe('1d');
    expect(normalizeTimeframeId('Wk')).toBe('1w');
    expect(normalizeTimeframeId('Mo')).toBe('1w');
    expect(normalizeTimeframeId('1M')).toBe('1w');
    expect(normalizeTimeframeId('1m')).toBe('1m');
    expect(normalizeTimeframeId('minute')).toBe('1m');
    expect(normalizeTimeframeId('12h')).toBe('4h');
    expect(normalizeTimeframeId('15s')).toBe('30s');
    expect(normalizeTimeframeId('30second')).toBe('30s');
    expect(normalizeTimeframeId('unknown')).toBeNull();

    expect(normalizeChartInterval('D')).toBe('day');
    expect(normalizeChartInterval('Wk')).toBe('week');
    expect(normalizeChartInterval('30s')).toBe('30second');
    expect(normalizeChartInterval('1m')).toBe('minute');
    expect(isHigherTimeframeInterval('day')).toBe(true);
    expect(isHigherTimeframeInterval('week')).toBe(true);
    expect(isHigherTimeframeInterval('4hour')).toBe(false);
    expect(isHigherTimeframeInterval('30second')).toBe(false);
  });
});
