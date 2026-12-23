import { describe, expect, it } from 'vitest';
import {
  CHART_DRAWINGS_STORAGE_KEY,
  clearDrawingsForSymbol,
  loadDrawingsForSymbol,
  MAX_DRAWING_SYMBOLS,
  MAX_DRAWINGS_PER_SYMBOL,
  saveDrawingsForSymbol,
  snapPriceToBarOhlc,
  type ChartDrawing,
  type StorageLike,
} from './drawingsStorage';
import { hitTestDrawing, type DrawingCoordResolver } from './DrawingsPrimitive';

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function makeSampleDrawings(symbol: string): ChartDrawing[] {
  return [
    {
      id: 'd-trend',
      type: 'trendline',
      symbol,
      p1: { timeSec: 1_700_000_000, price: 500 },
      p2: { timeSec: 1_700_003_600, price: 510 },
      extendRight: true,
      color: '#26A69A',
      label: 'Breakout',
      createdAtMs: 1_700_000_001_000,
    },
    {
      id: 'd-hline',
      type: 'hline',
      symbol,
      price: 505.5,
      color: '#D4A14B',
      label: 'Pivot',
      triggerId: 'trig-1',
      createdAtMs: 1_700_000_002_000,
    },
    {
      id: 'd-channel',
      type: 'channel',
      symbol,
      p1: { timeSec: 1_700_000_000, price: 495 },
      p2: { timeSec: 1_700_003_600, price: 505 },
      p3: { timeSec: 1_700_001_800, price: 512 },
      color: '#6A96BF',
      createdAtMs: 1_700_000_003_000,
    },
    {
      id: 'd-fib',
      type: 'fib',
      symbol,
      p1: { timeSec: 1_700_000_000, price: 520 },
      p2: { timeSec: 1_700_003_600, price: 490 },
      color: '#957FB8',
      createdAtMs: 1_700_000_004_000,
    },
    {
      id: 'd-rect',
      type: 'rect',
      symbol,
      p1: { timeSec: 1_700_000_000, price: 492 },
      p2: { timeSec: 1_700_001_800, price: 498 },
      color: '#D1594D',
      label: 'Demand',
      createdAtMs: 1_700_000_005_000,
    },
    {
      id: 'd-text',
      type: 'text',
      symbol,
      p1: { timeSec: 1_700_002_000, price: 515 },
      text: 'FOMC',
      color: '#E8EAEE',
      createdAtMs: 1_700_000_006_000,
    },
  ];
}

describe('drawingsStorage', () => {
  it('round-trips all drawing variants per symbol and supports clearing', () => {
    const storage = createMemoryStorage();
    const samples = makeSampleDrawings('SPY');

    saveDrawingsForSymbol(' spy ', samples, storage);
    expect(storage.getItem(CHART_DRAWINGS_STORAGE_KEY)).toBeTruthy();

    const loaded = loadDrawingsForSymbol('SPY', storage);
    expect(loaded).toEqual(samples);

    // Mutating returned array does not corrupt storage.
    loaded.pop();
    expect(loadDrawingsForSymbol('SPY', storage)).toHaveLength(samples.length);

    clearDrawingsForSymbol('SPY', storage);
    expect(loadDrawingsForSymbol('SPY', storage)).toEqual([]);
  });

  it('caps drawings per symbol at 50 keeping the most recent drawings', () => {
    const storage = createMemoryStorage();
    const drawings: ChartDrawing[] = Array.from({ length: 65 }, (_, idx) => ({
      id: `hline-${idx}`,
      type: 'hline',
      symbol: 'QQQ',
      price: 400 + idx,
      color: '#26A69A',
      createdAtMs: 1_700_000_000_000 + idx,
    }));

    saveDrawingsForSymbol('QQQ', drawings, storage);
    const loaded = loadDrawingsForSymbol('QQQ', storage);

    expect(loaded).toHaveLength(MAX_DRAWINGS_PER_SYMBOL);
    expect(loaded[0]!.id).toBe('hline-15');
    expect(loaded[loaded.length - 1]!.id).toBe('hline-64');
  });

  it('enforces 40-symbol LRU eviction and promotes refreshed symbols', () => {
    const storage = createMemoryStorage();

    for (let i = 0; i < MAX_DRAWING_SYMBOLS; i += 1) {
      const sym = `SYM${i}`;
      saveDrawingsForSymbol(
        sym,
        [
          {
            id: `id-${i}`,
            type: 'hline',
            symbol: sym,
            price: 100 + i,
            color: '#26A69A',
            createdAtMs: 1_700_000_000_000 + i,
          },
        ],
        storage,
      );
    }

    // Refresh SYM0 so it becomes MRU; SYM1 becomes the oldest LRU entry.
    saveDrawingsForSymbol(
      'SYM0',
      [
        {
          id: 'id-0-updated',
          type: 'hline',
          symbol: 'SYM0',
          price: 150,
          color: '#D4A14B',
          createdAtMs: 1_700_000_099_000,
        },
      ],
      storage,
    );

    // Adding a 41st symbol should evict SYM1, not SYM0.
    saveDrawingsForSymbol(
      'NEW41',
      [
        {
          id: 'id-41',
          type: 'hline',
          symbol: 'NEW41',
          price: 200,
          color: '#26A69A',
          createdAtMs: 1_700_000_100_000,
        },
      ],
      storage,
    );

    expect(loadDrawingsForSymbol('SYM1', storage)).toEqual([]);
    expect(loadDrawingsForSymbol('SYM0', storage)).toHaveLength(1);
    expect(loadDrawingsForSymbol('SYM0', storage)[0]!.id).toBe('id-0-updated');
    expect(loadDrawingsForSymbol('NEW41', storage)).toHaveLength(1);
  });

  it('safely handles corrupted JSON, invalid payload shapes, and malformed items', () => {
    const storage = createMemoryStorage();

    // Unparseable JSON
    storage.setItem(CHART_DRAWINGS_STORAGE_KEY, '{not-valid-json');
    expect(loadDrawingsForSymbol('NVDA', storage)).toEqual([]);

    // Wrong version / non-object
    storage.setItem(CHART_DRAWINGS_STORAGE_KEY, JSON.stringify({ version: 99, bySymbol: 'bad' }));
    expect(loadDrawingsForSymbol('NVDA', storage)).toEqual([]);

    // Partially valid drawings array
    storage.setItem(
      CHART_DRAWINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        order: ['NVDA'],
        bySymbol: {
          NVDA: [
            { id: 'bad-1', type: 'unknown', symbol: 'NVDA', color: '#fff', createdAtMs: 1 },
            { id: 'bad-2', type: 'hline', symbol: 'NVDA', price: 'NaN', color: '#fff', createdAtMs: 1 },
            {
              id: 'good-1',
              type: 'hline',
              symbol: 'NVDA',
              price: 130.25,
              color: '#26A69A',
              createdAtMs: 1_700_000_000_000,
            },
          ],
        },
      }),
    );

    const loaded = loadDrawingsForSymbol('NVDA', storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.id).toBe('good-1');

    // Storage throwing on read/write must never throw outward.
    const throwingStorage: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(loadDrawingsForSymbol('AAPL', throwingStorage)).toEqual([]);
    expect(() => saveDrawingsForSymbol('AAPL', makeSampleDrawings('AAPL'), throwingStorage)).not.toThrow();
    expect(() => clearDrawingsForSymbol('AAPL', throwingStorage)).not.toThrow();
  });

  it('snaps raw prices to the nearest OHLC bar value in magnet mode', () => {
    const bar = { open: 100.0, high: 105.5, low: 98.25, close: 103.0 };

    expect(snapPriceToBarOhlc(105.1, bar)).toBe(105.5);
    expect(snapPriceToBarOhlc(98.5, bar)).toBe(98.25);
    expect(snapPriceToBarOhlc(100.4, bar)).toBe(100.0);
    expect(snapPriceToBarOhlc(102.6, bar)).toBe(103.0);
    expect(snapPriceToBarOhlc(Number.NaN, bar)).toBeNaN();
  });
});

describe('hitTestDrawing', () => {
  const resolver: DrawingCoordResolver = {
    timeToX: (timeSec) => (timeSec - 1_700_000_000) / 10,
    priceToY: (price) => 600 - price,
  };

  it('prioritizes endpoint handles over body hits and supports ray extension & hline', () => {
    const drawings: ChartDrawing[] = [
      {
        id: 'hline-1',
        type: 'hline',
        symbol: 'SPY',
        price: 500, // y = 100
        color: '#D4A14B',
        createdAtMs: 1,
      },
      {
        id: 'ray-1',
        type: 'trendline',
        symbol: 'SPY',
        p1: { timeSec: 1_700_001_000, price: 400 }, // x = 100, y = 200
        p2: { timeSec: 1_700_002_000, price: 400 }, // x = 200, y = 200
        extendRight: true,
        color: '#26A69A',
        createdAtMs: 2,
      },
    ];

    expect(hitTestDrawing(drawings, 100, 200, resolver)).toEqual({
      drawingId: 'ray-1',
      handle: 'p1',
    });
    expect(hitTestDrawing(drawings, 202, 199, resolver)).toEqual({
      drawingId: 'ray-1',
      handle: 'p2',
    });
    // Past p2 along ray extension:
    expect(hitTestDrawing(drawings, 350, 201, resolver)).toEqual({
      drawingId: 'ray-1',
      handle: 'body',
    });
    // Horizontal line body:
    expect(hitTestDrawing(drawings, 40, 102, resolver)).toEqual({
      drawingId: 'hline-1',
      handle: 'body',
    });
    // Miss:
    expect(hitTestDrawing(drawings, 40, 320, resolver)).toBeNull();
  });
});
