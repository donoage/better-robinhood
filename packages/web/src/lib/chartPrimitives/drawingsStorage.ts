export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DrawingPoint {
  timeSec: number;
  price: number;
}

export interface TrendlineDrawing {
  id: string;
  type: 'trendline';
  symbol: string;
  p1: DrawingPoint;
  p2: DrawingPoint;
  extendRight?: boolean;
  color: string;
  label?: string;
  createdAtMs: number;
}

export interface HLineDrawing {
  id: string;
  type: 'hline';
  symbol: string;
  price: number;
  color: string;
  label?: string;
  triggerId?: string | null;
  createdAtMs: number;
}

export interface ChannelDrawing {
  id: string;
  type: 'channel';
  symbol: string;
  p1: DrawingPoint;
  p2: DrawingPoint;
  p3: DrawingPoint;
  color: string;
  createdAtMs: number;
}

export interface FibDrawing {
  id: string;
  type: 'fib';
  symbol: string;
  p1: DrawingPoint;
  p2: DrawingPoint;
  color: string;
  createdAtMs: number;
}

export interface RectDrawing {
  id: string;
  type: 'rect';
  symbol: string;
  p1: DrawingPoint;
  p2: DrawingPoint;
  color: string;
  label?: string;
  createdAtMs: number;
}

export interface TextDrawing {
  id: string;
  type: 'text';
  symbol: string;
  p1: DrawingPoint;
  text: string;
  color: string;
  createdAtMs: number;
}

export type ChartDrawing =
  | TrendlineDrawing
  | HLineDrawing
  | ChannelDrawing
  | FibDrawing
  | RectDrawing
  | TextDrawing;

export type DrawingToolId =
  | 'cursor'
  | 'trendline'
  | 'ray'
  | 'hline'
  | 'channel'
  | 'fib'
  | 'measure'
  | 'rect'
  | 'text';

export interface OhlcBarLike {
  open: number;
  high: number;
  low: number;
  close: number;
}

export const CHART_DRAWINGS_STORAGE_KEY = 'brh:chart-drawings:v1';
export const MAX_DRAWINGS_PER_SYMBOL = 50;
export const MAX_DRAWING_SYMBOLS = 40;

interface DrawingsStoreV1 {
  version: 1;
  /** LRU order: least-recently-used symbol at index 0, most-recently-used at the end. */
  order: string[];
  bySymbol: Record<string, ChartDrawing[]>;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Ignore restricted storage access (private browsing / sandboxed iframes).
  }
  return null;
}

function normalizeSymbolKey(symbol: string): string {
  return symbol.trim().toUpperCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseDrawingPoint(raw: unknown): DrawingPoint | null {
  if (!isRecord(raw)) return null;
  const { timeSec, price } = raw;
  if (!isFiniteNumber(timeSec) || !isFiniteNumber(price)) return null;
  return { timeSec, price };
}

function parseDrawing(raw: unknown, fallbackSymbol: string): ChartDrawing | null {
  if (!isRecord(raw)) return null;
  const { id, type, symbol, color, createdAtMs } = raw;
  if (typeof id !== 'string' || id.trim().length === 0) return null;
  if (typeof color !== 'string' || color.trim().length === 0) return null;
  if (!isFiniteNumber(createdAtMs)) return null;

  const resolvedSymbol =
    typeof symbol === 'string' && symbol.trim().length > 0
      ? normalizeSymbolKey(symbol)
      : fallbackSymbol;
  if (resolvedSymbol.length === 0) return null;

  const optionalLabel = typeof raw.label === 'string' ? raw.label : undefined;

  switch (type) {
    case 'trendline': {
      const p1 = parseDrawingPoint(raw.p1);
      const p2 = parseDrawingPoint(raw.p2);
      if (!p1 || !p2) return null;
      const drawing: TrendlineDrawing = {
        id,
        type: 'trendline',
        symbol: resolvedSymbol,
        p1,
        p2,
        color,
        createdAtMs,
      };
      if (typeof raw.extendRight === 'boolean') {
        drawing.extendRight = raw.extendRight;
      }
      if (optionalLabel !== undefined) {
        drawing.label = optionalLabel;
      }
      return drawing;
    }
    case 'hline': {
      if (!isFiniteNumber(raw.price)) return null;
      const drawing: HLineDrawing = {
        id,
        type: 'hline',
        symbol: resolvedSymbol,
        price: raw.price,
        color,
        createdAtMs,
      };
      if (optionalLabel !== undefined) {
        drawing.label = optionalLabel;
      }
      if (typeof raw.triggerId === 'string' || raw.triggerId === null) {
        drawing.triggerId = raw.triggerId;
      }
      return drawing;
    }
    case 'channel': {
      const p1 = parseDrawingPoint(raw.p1);
      const p2 = parseDrawingPoint(raw.p2);
      const p3 = parseDrawingPoint(raw.p3);
      if (!p1 || !p2 || !p3) return null;
      return {
        id,
        type: 'channel',
        symbol: resolvedSymbol,
        p1,
        p2,
        p3,
        color,
        createdAtMs,
      };
    }
    case 'fib': {
      const p1 = parseDrawingPoint(raw.p1);
      const p2 = parseDrawingPoint(raw.p2);
      if (!p1 || !p2) return null;
      return {
        id,
        type: 'fib',
        symbol: resolvedSymbol,
        p1,
        p2,
        color,
        createdAtMs,
      };
    }
    case 'rect': {
      const p1 = parseDrawingPoint(raw.p1);
      const p2 = parseDrawingPoint(raw.p2);
      if (!p1 || !p2) return null;
      const drawing: RectDrawing = {
        id,
        type: 'rect',
        symbol: resolvedSymbol,
        p1,
        p2,
        color,
        createdAtMs,
      };
      if (optionalLabel !== undefined) {
        drawing.label = optionalLabel;
      }
      return drawing;
    }
    case 'text': {
      const p1 = parseDrawingPoint(raw.p1);
      if (!p1 || typeof raw.text !== 'string') return null;
      return {
        id,
        type: 'text',
        symbol: resolvedSymbol,
        p1,
        text: raw.text,
        color,
        createdAtMs,
      };
    }
    default:
      return null;
  }
}

function sanitizeDrawingList(rawList: unknown, symbolKey: string): ChartDrawing[] {
  if (!Array.isArray(rawList)) return [];
  const valid: ChartDrawing[] = [];
  for (const item of rawList) {
    const parsed = parseDrawing(item, symbolKey);
    if (parsed) {
      valid.push(parsed);
    }
  }
  if (valid.length > MAX_DRAWINGS_PER_SYMBOL) {
    return valid.slice(valid.length - MAX_DRAWINGS_PER_SYMBOL);
  }
  return valid;
}

function createEmptyStore(): DrawingsStoreV1 {
  return {
    version: 1,
    order: [],
    bySymbol: {},
  };
}

function readStore(storage: StorageLike | null): DrawingsStoreV1 {
  if (!storage) return createEmptyStore();
  let raw: string | null = null;
  try {
    raw = storage.getItem(CHART_DRAWINGS_STORAGE_KEY);
  } catch {
    return createEmptyStore();
  }
  if (!raw) return createEmptyStore();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return createEmptyStore();
  }

  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.bySymbol)) {
    return createEmptyStore();
  }

  const bySymbol: Record<string, ChartDrawing[]> = {};
  for (const [rawKey, rawDrawings] of Object.entries(parsed.bySymbol)) {
    const symbolKey = normalizeSymbolKey(rawKey);
    if (!symbolKey) continue;
    const sanitized = sanitizeDrawingList(rawDrawings, symbolKey);
    if (sanitized.length > 0) {
      bySymbol[symbolKey] = sanitized;
    }
  }

  const order: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(parsed.order)) {
    for (const rawKey of parsed.order) {
      if (typeof rawKey !== 'string') continue;
      const symbolKey = normalizeSymbolKey(rawKey);
      if (symbolKey && !seen.has(symbolKey) && bySymbol[symbolKey]) {
        seen.add(symbolKey);
        order.push(symbolKey);
      }
    }
  }
  // Ensure any symbol present in bySymbol is also tracked in order.
  for (const symbolKey of Object.keys(bySymbol)) {
    if (!seen.has(symbolKey)) {
      seen.add(symbolKey);
      order.push(symbolKey);
    }
  }

  // Enforce symbol cap on read as well.
  while (order.length > MAX_DRAWING_SYMBOLS) {
    const evicted = order.shift();
    if (evicted !== undefined) {
      delete bySymbol[evicted];
    }
  }

  return {
    version: 1,
    order,
    bySymbol,
  };
}

function writeStore(store: DrawingsStoreV1, storage: StorageLike | null): void {
  if (!storage) return;
  try {
    storage.setItem(CHART_DRAWINGS_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota or private-mode write errors.
  }
}

export function loadDrawingsForSymbol(
  symbol: string,
  storage?: StorageLike,
): ChartDrawing[] {
  const symbolKey = normalizeSymbolKey(symbol);
  if (!symbolKey) return [];
  const store = readStore(storage ?? getDefaultStorage());
  const existing = store.bySymbol[symbolKey];
  if (!existing) return [];
  return existing.map((d) => ({ ...d }));
}

export function saveDrawingsForSymbol(
  symbol: string,
  drawings: readonly ChartDrawing[],
  storage?: StorageLike,
): void {
  const symbolKey = normalizeSymbolKey(symbol);
  if (!symbolKey) return;
  const resolvedStorage = storage ?? getDefaultStorage();
  if (!resolvedStorage) return;

  const store = readStore(resolvedStorage);
  const sanitized = sanitizeDrawingList(drawings, symbolKey);

  // Remove prior position in LRU list before updating.
  const existingIdx = store.order.indexOf(symbolKey);
  if (existingIdx !== -1) {
    store.order.splice(existingIdx, 1);
  }

  if (sanitized.length === 0) {
    delete store.bySymbol[symbolKey];
  } else {
    store.bySymbol[symbolKey] = sanitized;
    store.order.push(symbolKey);
    while (store.order.length > MAX_DRAWING_SYMBOLS) {
      const evicted = store.order.shift();
      if (evicted !== undefined) {
        delete store.bySymbol[evicted];
      }
    }
  }

  writeStore(store, resolvedStorage);
}

export function clearDrawingsForSymbol(
  symbol: string,
  storage?: StorageLike,
): void {
  const symbolKey = normalizeSymbolKey(symbol);
  if (!symbolKey) return;
  const resolvedStorage = storage ?? getDefaultStorage();
  if (!resolvedStorage) return;

  const store = readStore(resolvedStorage);
  const existingIdx = store.order.indexOf(symbolKey);
  if (existingIdx !== -1) {
    store.order.splice(existingIdx, 1);
  }
  delete store.bySymbol[symbolKey];
  writeStore(store, resolvedStorage);
}

/**
 * Magnet-mode helper: snaps a raw price to the nearest OHLC level on the
 * hovered candle bar. Returns `price` unchanged if `price` or all bar values
 * are non-finite.
 */
export function snapPriceToBarOhlc(price: number, bar: OhlcBarLike): number {
  if (!Number.isFinite(price)) return price;

  const candidates = [bar.open, bar.high, bar.low, bar.close];
  let best: number | null = null;
  let bestDist = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    if (!Number.isFinite(candidate)) continue;
    const dist = Math.abs(candidate - price);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }

  return best ?? price;
}
