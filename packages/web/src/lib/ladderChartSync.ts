/**
 * Zero-re-render 60fps pub/sub bus synchronizing hover crosshairs between
 * DOM Price Ladders (TradeLadder / TosActiveTraderCell) and Charts
 * (MultiChartTile Contract/Equity tiles / TosChartTile).
 */

export interface LadderHoverEvent {
  /** 'opt:<optionId>' for option contracts or 'eq:<SYMBOL>' for equities */
  instrumentKey: string;
  priceSubCents: number;
  side?: 'buy' | 'sell' | null;
}

export interface ChartHoverEvent {
  instrumentKey: string;
  priceSubCents: number;
}

type LadderHoverListener = (event: LadderHoverEvent | null) => void;
type ChartHoverListener = (event: ChartHoverEvent | null) => void;

const ladderHoverListeners = new Set<LadderHoverListener>();
const chartHoverListeners = new Set<ChartHoverListener>();

let lastLadderHover: LadderHoverEvent | null = null;
let lastChartHover: ChartHoverEvent | null = null;

export function makeOptionInstrumentKey(optionId: string): string {
  return `opt:${optionId}`;
}

export function makeEquityInstrumentKey(symbol: string): string {
  return `eq:${symbol.trim().toUpperCase()}`;
}

export function publishLadderHover(event: LadderHoverEvent | null): void {
  if (
    lastLadderHover === null &&
    event === null
  ) {
    return;
  }
  if (
    lastLadderHover !== null &&
    event !== null &&
    lastLadderHover.instrumentKey === event.instrumentKey &&
    lastLadderHover.priceSubCents === event.priceSubCents &&
    lastLadderHover.side === event.side
  ) {
    return;
  }
  lastLadderHover = event;
  for (const listener of ladderHoverListeners) {
    listener(event);
  }
}

export function subscribeLadderHover(listener: LadderHoverListener): () => void {
  ladderHoverListeners.add(listener);
  return () => {
    ladderHoverListeners.delete(listener);
  };
}

export function publishChartHover(event: ChartHoverEvent | null): void {
  if (lastChartHover === null && event === null) {
    return;
  }
  if (
    lastChartHover !== null &&
    event !== null &&
    lastChartHover.instrumentKey === event.instrumentKey &&
    lastChartHover.priceSubCents === event.priceSubCents
  ) {
    return;
  }
  lastChartHover = event;
  for (const listener of chartHoverListeners) {
    listener(event);
  }
}

export function clearLadderHover(instrumentKey?: string): void {
  if (instrumentKey && lastLadderHover?.instrumentKey !== instrumentKey) return;
  publishLadderHover(null);
}

export function clearChartHover(instrumentKey?: string): void {
  if (instrumentKey && lastChartHover?.instrumentKey !== instrumentKey) return;
  publishChartHover(null);
}

export function subscribeChartHover(listener: ChartHoverListener): () => void {
  chartHoverListeners.add(listener);
  return () => {
    chartHoverListeners.delete(listener);
  };
}
