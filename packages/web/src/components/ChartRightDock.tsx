import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SUBCENTS_PER_DOLLAR,
  formatIntegerWithCommas,
  formatSubCentsDisplay,
  type ChainSnapshot,
  type CockpitSnapshot,
  type EquityPriceBookLevel,
  type EquityPriceBookSnapshot,
  type OptionContractQuote,
} from '@better-robinhood/shared';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  BookOpen,
  Layers,
  Link2,
  X,
} from 'lucide-react';
import { cockpitApi } from '../api/client';
import { isCashIndexSymbol } from '../lib/chartUtils';
import { PRIVACY_MASK_QTY, usePrivacyMode } from '../state/privacyMode';
import {
  formatClockTime,
  formatExpShort,
  formatPct,
  formatStrikeCompact,
  formatSubCentsPlain,
} from '../utils/format';
import { TickerLogo } from './TickerLogo';

export interface FlowHeatmapBucket {
  priceDollars: number;
  netNotionalDollars: number;
  buyVolume: number;
  sellVolume: number;
  totalVolume: number;
}

export interface LiveTapePrint {
  id: string;
  timeMs: number;
  priceDollars: number;
  size: number | null;
  side: 'up' | 'down' | 'flat';
}

export interface ChartRightDockProps {
  symbol: string;
  spotSubCents: number;
  changePct: number | null;
  snapshot: CockpitSnapshot | null;
  activeChain: ChainSnapshot | null;
  isFrozenQuotes: boolean;
  flowBuckets: ReadonlyArray<FlowHeatmapBucket>;
  liveTapePrints: ReadonlyArray<LiveTapePrint>;
  onSelectContract?: (quote: OptionContractQuote, side: 'buy' | 'sell') => void;
  onOpenTradeDrawer?: (
    assetClass: 'option' | 'equity',
    limitPriceDollars?: number,
    side?: 'buy' | 'sell',
  ) => void;
  onClose?: () => void;
  onLoadChain?: (symbol: string) => void;
}

export function resolveChartDockTradeTarget(
  symbol: string,
  priceDollars?: number,
  side?: 'buy' | 'sell',
): {
  assetClass: 'option' | 'equity';
  limitPriceDollars?: number;
  side?: 'buy' | 'sell';
} {
  if (isCashIndexSymbol(symbol)) {
    return { assetClass: 'option' };
  }
  return {
    assetClass: 'equity',
    ...(priceDollars !== undefined && Number.isFinite(priceDollars) && priceDollars > 0
      ? { limitPriceDollars: priceDollars }
      : {}),
    ...(side ? { side } : {}),
  };
}

type OrderbookTab = 'book' | 'delta' | 'dom';
type TapeTab = 'trades' | 'heatmap' | 'chain';

const L2_POLL_MS = 2_500;
const MAX_BOOK_LEVELS = 10;
const DOM_HALF_LEVELS = 7;

interface BookRow {
  priceSubCents: number;
  priceDollars: number;
  quantity: number;
  cumulative: number;
}

function formatCompactQty(qty: number): string {
  if (!Number.isFinite(qty) || qty <= 0) return '0';
  if (qty >= 1_000_000) return `${(qty / 1_000_000).toFixed(2)}M`;
  if (qty >= 10_000) return `${(qty / 1_000).toFixed(1)}K`;
  return formatIntegerWithCommas(Math.round(qty));
}

function formatSignedFlowDollars(dollars: number): string {
  if (!Number.isFinite(dollars) || Math.abs(dollars) < 0.5) return '$0';
  const sign = dollars > 0 ? '+' : '-';
  const abs = Math.abs(dollars);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${Math.round(abs)}`;
}

function formatPriceDollars(dollars: number): string {
  if (!Number.isFinite(dollars)) return '$0.00';
  if (dollars > 0 && dollars < 1) return `$${dollars.toFixed(4)}`;
  return `$${dollars.toFixed(2)}`;
}

function formatPricePlain(dollars: number): string {
  if (!Number.isFinite(dollars)) return '0.00';
  if (dollars > 0 && dollars < 1) return dollars.toFixed(4);
  return dollars.toFixed(2);
}

function buildBookSide(
  levels: readonly EquityPriceBookLevel[],
  side: 'ask' | 'bid',
  limit: number,
): BookRow[] {
  const valid = levels.filter((lvl) => lvl.priceSubCents > 0 && lvl.quantity > 0);
  // Asks: lowest price (best ask) first for cumulative sum; Bids: highest price (best bid) first
  const sorted = [...valid].sort((a, b) =>
    side === 'ask' ? a.priceSubCents - b.priceSubCents : b.priceSubCents - a.priceSubCents,
  );
  const sliced = sorted.slice(0, limit);
  let running = 0;
  const rows: BookRow[] = sliced.map((lvl) => {
    running += lvl.quantity;
    return {
      priceSubCents: lvl.priceSubCents,
      priceDollars: lvl.priceSubCents / SUBCENTS_PER_DOLLAR,
      quantity: lvl.quantity,
      cumulative: running,
    };
  });
  // Display asks top-down (highest price at top, best ask closest to spread)
  return side === 'ask' ? rows.reverse() : rows;
}

export const ChartRightDock: React.FC<ChartRightDockProps> = React.memo(
  ({
    symbol,
    spotSubCents,
    changePct,
    snapshot,
    activeChain,
    isFrozenQuotes,
    flowBuckets,
    liveTapePrints,
    onSelectContract,
    onOpenTradeDrawer,
    onClose,
    onLoadChain,
  }) => {
    const privacyMode = usePrivacyMode();
    const normalizedSymbol = symbol.trim().toUpperCase();
    const isCashIndex = useMemo(() => isCashIndexSymbol(normalizedSymbol), [normalizedSymbol]);

    const [orderbookTab, setOrderbookTab] = useState<OrderbookTab>('book');
    const [tapeTab, setTapeTab] = useState<TapeTab>('heatmap');

    // Draggable vertical split between Orderbook (top) and Tape (bottom), default 50/50
    const containerRef = useRef<HTMLDivElement | null>(null);
    const [topSplitPct, setTopSplitPct] = useState<number>(50);
    const [isDraggingSplit, setIsDraggingSplit] = useState<boolean>(false);

    // Live L2 equity price book state
    const [book, setBook] = useState<EquityPriceBookSnapshot | null>(null);
    const [bookLoading, setBookLoading] = useState<boolean>(false);
    const rateLimitedUntilRef = useRef<number>(0);
    rateLimitedUntilRef.current = snapshot?.rateLimitedUntilMs ?? 0;

    // Fetch L2 book every 2.5s ONLY when non-index, not frozen, and document visible
    useEffect(() => {
      // Immediately clear stale book when symbol switches or L2 is disabled
      setBook(null);

      if (!normalizedSymbol || isCashIndex || isFrozenQuotes) {
        setBookLoading(false);
        return;
      }

      let disposed = false;
      let activeController: AbortController | null = null;
      let hasFetchedOnce = false;

      const fetchBook = async () => {
        if (disposed) return;
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
        if (rateLimitedUntilRef.current > Date.now()) return;

        activeController?.abort();
        const controller = new AbortController();
        activeController = controller;

        if (!hasFetchedOnce) {
          setBookLoading(true);
        }

        try {
          const nextBook = await cockpitApi.getEquityPriceBook(normalizedSymbol, controller.signal);
          if (disposed || controller.signal.aborted) return;
          hasFetchedOnce = true;
          setBookLoading(false);
          if (nextBook && nextBook.symbol.trim().toUpperCase() === normalizedSymbol) {
            setBook(nextBook);
          } else {
            setBook(null);
          }
        } catch {
          if (disposed || controller.signal.aborted) return;
          hasFetchedOnce = true;
          setBookLoading(false);
        }
      };

      void fetchBook();
      const intervalId = window.setInterval(() => {
        void fetchBook();
      }, L2_POLL_MS);

      const handleVisibilityChange = () => {
        if (document.visibilityState === 'visible') {
          void fetchBook();
        }
      };
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange);
      }

      return () => {
        disposed = true;
        window.clearInterval(intervalId);
        activeController?.abort();
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handleVisibilityChange);
        }
      };
    }, [normalizedSymbol, isCashIndex, isFrozenQuotes]);

    // Guard activeBook strictly against normalizedSymbol to prevent any Render-1 cross-symbol bleed
    const activeBook = useMemo(() => {
      if (isCashIndex || !book) return null;
      return book.symbol.trim().toUpperCase() === normalizedSymbol ? book : null;
    }, [book, isCashIndex, normalizedSymbol]);

    // Pointer-based draggable split divider
    const handleDividerPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      setIsDraggingSplit(true);
    }, []);

    useEffect(() => {
      if (!isDraggingSplit) return;

      const handlePointerMove = (e: PointerEvent) => {
        const el = containerRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0) return;
        const rawPct = ((e.clientY - rect.top) / rect.height) * 100;
        const clamped = Math.max(22, Math.min(78, rawPct));
        setTopSplitPct(clamped);
      };

      const handlePointerUp = () => {
        setIsDraggingSplit(false);
      };

      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp);
      window.addEventListener('pointercancel', handlePointerUp);
      return () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerUp);
        window.removeEventListener('pointercancel', handlePointerUp);
      };
    }, [isDraggingSplit]);

    const handleDividerKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setTopSplitPct((prev) => Math.max(22, prev - 4));
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setTopSplitPct((prev) => Math.min(78, prev + 4));
      } else if (e.key === 'Home' || e.key === '0') {
        e.preventDefault();
        setTopSplitPct(50);
      }
    }, []);

    // Derived Orderbook data
    const bookData = useMemo(() => {
      if (!activeBook) {
        return {
          asks: [] as BookRow[],
          bids: [] as BookRow[],
          maxCum: 1,
          bestAsk: null as BookRow | null,
          bestBid: null as BookRow | null,
          spreadDollars: null as number | null,
          spreadPct: null as number | null,
          totalAskQty: 0,
          totalBidQty: 0,
          bidWall: null as BookRow | null,
          askWall: null as BookRow | null,
        };
      }
      const asks = buildBookSide(activeBook.asks, 'ask', MAX_BOOK_LEVELS);
      const bids = buildBookSide(activeBook.bids, 'bid', MAX_BOOK_LEVELS);
      const bestAsk = asks.length > 0 ? asks[asks.length - 1]! : null;
      const bestBid = bids.length > 0 ? bids[0]! : null;
      const totalAskQty = asks.length > 0 ? asks[0]!.cumulative : 0;
      const totalBidQty = bids.length > 0 ? bids[bids.length - 1]!.cumulative : 0;
      const maxCum = Math.max(totalAskQty, totalBidQty, 1);

      let spreadDollars: number | null = null;
      let spreadPct: number | null = null;
      if (bestAsk && bestBid && bestAsk.priceSubCents >= bestBid.priceSubCents) {
        spreadDollars = (bestAsk.priceSubCents - bestBid.priceSubCents) / SUBCENTS_PER_DOLLAR;
        const mid = (bestAsk.priceSubCents + bestBid.priceSubCents) / 2;
        spreadPct = mid > 0 ? ((bestAsk.priceSubCents - bestBid.priceSubCents) / mid) * 100 : 0;
      }

      let bidWall: BookRow | null = null;
      for (const b of bids) {
        if (!bidWall || b.quantity > bidWall.quantity) bidWall = b;
      }
      let askWall: BookRow | null = null;
      for (const a of asks) {
        if (!askWall || a.quantity > askWall.quantity) askWall = a;
      }

      return {
        asks,
        bids,
        maxCum,
        bestAsk,
        bestBid,
        spreadDollars,
        spreadPct,
        totalAskQty,
        totalBidQty,
        bidWall,
        askWall,
      };
    }, [activeBook]);

    const hasBookLevels = bookData.asks.length > 0 || bookData.bids.length > 0;

    // Derived DOM price ladder centered on live spot (with L2 quantities overlaid)
    const domLadder = useMemo(() => {
      if (isCashIndex) return { levels: [], maxQty: 1, tickSubCents: 100 };
      const anchorRaw =
        spotSubCents > 0
          ? spotSubCents
          : bookData.bestBid && bookData.bestAsk
            ? Math.round((bookData.bestBid.priceSubCents + bookData.bestAsk.priceSubCents) / 2)
            : bookData.bestBid?.priceSubCents ?? bookData.bestAsk?.priceSubCents ?? 0;

      if (anchorRaw <= 0) return { levels: [], maxQty: 1, tickSubCents: 100 };

      const tickSubCents = anchorRaw < SUBCENTS_PER_DOLLAR ? 10 : 100; // $0.001 below $1, $0.01 at/above $1
      const centerTick = Math.round(anchorRaw / tickSubCents) * tickSubCents;

      const bidQtyByTick = new Map<number, number>();
      const askQtyByTick = new Map<number, number>();
      if (activeBook) {
        for (const lvl of activeBook.bids) {
          if (lvl.priceSubCents <= 0 || lvl.quantity <= 0) continue;
          const snapped = Math.round(lvl.priceSubCents / tickSubCents) * tickSubCents;
          bidQtyByTick.set(snapped, (bidQtyByTick.get(snapped) ?? 0) + lvl.quantity);
        }
        for (const lvl of activeBook.asks) {
          if (lvl.priceSubCents <= 0 || lvl.quantity <= 0) continue;
          const snapped = Math.round(lvl.priceSubCents / tickSubCents) * tickSubCents;
          askQtyByTick.set(snapped, (askQtyByTick.get(snapped) ?? 0) + lvl.quantity);
        }
      }

      const levels: Array<{
        priceSubCents: number;
        priceDollars: number;
        bidQty: number;
        askQty: number;
        isSpot: boolean;
      }> = [];
      let maxQty = 1;

      for (let offset = DOM_HALF_LEVELS; offset >= -DOM_HALF_LEVELS; offset--) {
        const px = centerTick + offset * tickSubCents;
        if (px <= 0) continue;
        const bidQty = bidQtyByTick.get(px) ?? 0;
        const askQty = askQtyByTick.get(px) ?? 0;
        if (bidQty > maxQty) maxQty = bidQty;
        if (askQty > maxQty) maxQty = askQty;
        levels.push({
          priceSubCents: px,
          priceDollars: px / SUBCENTS_PER_DOLLAR,
          bidQty,
          askQty,
          isSpot: offset === 0,
        });
      }

      return { levels, maxQty, tickSubCents };
    }, [isCashIndex, spotSubCents, bookData.bestBid, bookData.bestAsk, activeBook]);

    // Derived Flow Heatmap buckets sorted high-price -> low-price with active spot bucket highlighted
    const heatmapData = useMemo(() => {
      if (flowBuckets.length === 0) {
        return { rows: [] as FlowHeatmapBucket[], maxAbsNet: 1, activePrice: null as number | null };
      }
      const rows = [...flowBuckets].sort((a, b) => b.priceDollars - a.priceDollars);
      let maxAbsNet = 0;
      const spotDollars = spotSubCents > 0 ? spotSubCents / SUBCENTS_PER_DOLLAR : null;
      let activePrice: number | null = null;
      let bestDist = Number.POSITIVE_INFINITY;

      for (const b of rows) {
        const absNet = Math.abs(b.netNotionalDollars);
        if (absNet > maxAbsNet) maxAbsNet = absNet;
        if (spotDollars !== null) {
          const dist = Math.abs(b.priceDollars - spotDollars);
          if (dist < bestDist) {
            bestDist = dist;
            activePrice = b.priceDollars;
          }
        }
      }

      return { rows, maxAbsNet: Math.max(maxAbsNet, 1), activePrice };
    }, [flowBuckets, spotSubCents]);

    // Derived Live Tape Prints sorted newest-first with price change vs previous print
    const sortedTapePrints = useMemo(() => {
      if (liveTapePrints.length === 0) return [];
      const chronological = [...liveTapePrints]
        .map((p, idx) => ({ p, idx }))
        .sort((a, b) => (a.p.timeMs !== b.p.timeMs ? a.p.timeMs - b.p.timeMs : a.idx - b.idx));

      const enriched = chronological.map((item, i) => {
        const prev = i > 0 ? chronological[i - 1]!.p : null;
        const delta = prev ? item.p.priceDollars - prev.priceDollars : 0;
        return {
          ...item.p,
          delta,
        };
      });

      return enriched.reverse();
    }, [liveTapePrints]);

    // Derived Mini ATM Option Chain strip (±5 strikes around spot)
    const matchingChain = useMemo(() => {
      if (!activeChain) return null;
      if (activeChain.symbol.trim().toUpperCase() !== normalizedSymbol) return null;
      return activeChain;
    }, [activeChain, normalizedSymbol]);

    const miniChainRows = useMemo(() => {
      if (!matchingChain || matchingChain.strikes.length === 0) {
        return { rows: [], atmStrikeSubCents: null as number | null };
      }
      const refSpot =
        spotSubCents > 0 ? spotSubCents : matchingChain.underlyingPriceSubCents;
      const strikes = matchingChain.strikes;

      let atmIdx = 0;
      let bestDiff = Number.POSITIVE_INFINITY;
      for (let i = 0; i < strikes.length; i++) {
        const diff = Math.abs(strikes[i]!.strikeSubCents - refSpot);
        if (diff < bestDiff) {
          bestDiff = diff;
          atmIdx = i;
        }
      }

      const start = Math.max(0, atmIdx - 5);
      const end = Math.min(strikes.length, atmIdx + 6);
      return {
        rows: strikes.slice(start, end),
        atmStrikeSubCents: strikes[atmIdx]?.strikeSubCents ?? null,
      };
    }, [matchingChain, spotSubCents]);

    const spotDisplay = spotSubCents > 0 ? formatSubCentsDisplay(spotSubCents) : '—';
    const isChangeUp = changePct !== null && changePct > 0;
    const isChangeDown = changePct !== null && changePct < 0;

    return (
      <aside
        ref={containerRef}
        className="flex flex-col h-full min-h-0 w-full bg-[#141517] border-l border-white/[0.075] text-[#E8EAEE] select-none overflow-hidden"
        aria-label={`${normalizedSymbol || 'Chart'} market depth and tape`}
      >
        {/* TOP CARD: ORDERBOOK */}
        <section
          data-testid="chart-right-orderbook"
          style={{ flexBasis: `${topSplitPct}%` }}
          className="flex flex-col min-h-0 shrink-0 grow-0 overflow-hidden"
        >
          {/* Orderbook Header */}
          <div className="h-8 shrink-0 px-2.5 bg-[#181A1E] border-b border-white/[0.075] flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[11px] font-semibold tracking-tight text-[#E8EAEE] shrink-0">
                Orderbook
              </span>
              <div
                role="tablist"
                aria-label="Orderbook views"
                className="inline-flex items-center rounded-[5px] bg-white/[0.04] p-0.5 border border-white/[0.06]"
              >
                {(
                  [
                    { id: 'book', label: 'Book' },
                    { id: 'delta', label: 'Delta' },
                    { id: 'dom', label: 'DOM' },
                  ] as const
                ).map((tab) => {
                  const active = orderbookTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setOrderbookTab(tab.id)}
                      className={`px-1.5 py-0.5 text-[10px] font-medium rounded-[3px] transition-colors ${
                        active
                          ? 'bg-[#202328] text-[#E8EAEE] shadow-xs'
                          : 'text-[#8F95A0] hover:text-[#E8EAEE]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="Close right dock"
                title="Close right dock"
                className="p-1 rounded text-[#646A75] hover:text-[#E8EAEE] hover:bg-white/[0.06] transition-colors shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Orderbook Body */}
          {orderbookTab === 'book' && (
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              {!hasBookLevels ? (
                <div className="flex-1 flex flex-col items-center justify-center px-4 text-center gap-1.5">
                  <BookOpen className="w-4 h-4 text-[#646A75]" />
                  <p className="text-[11px] font-medium text-[#8F95A0]">
                    {bookLoading
                      ? `Loading ${normalizedSymbol} order book…`
                      : 'Order book is unavailable for this symbol'}
                  </p>
                  {!bookLoading && (
                    <p className="text-[10px] text-[#646A75]">
                      {isCashIndex
                        ? 'Cash index — L2 equity book not applicable'
                        : isFrozenQuotes
                          ? 'Live quotes paused'
                          : 'No active L2 depth levels reported'}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  {/* Column Headers */}
                  <div className="shrink-0 grid grid-cols-3 px-2.5 py-1 text-[9px] font-semibold uppercase tracking-wider text-[#646A75] border-b border-white/[0.05]">
                    <span>PRICE</span>
                    <span className="text-right">AMOUNT</span>
                    <span className="text-right">TOTAL</span>
                  </div>

                  {/* Asks (top, descending to best ask) */}
                  <div className="flex-1 min-h-0 flex flex-col justify-end overflow-y-auto cockpit-scroll">
                    {bookData.asks.map((row) => {
                      const pct = Math.min(100, (row.cumulative / bookData.maxCum) * 100);
                      return (
                        <button
                          key={`ask-${row.priceSubCents}`}
                          type="button"
                          onClick={() => onOpenTradeDrawer?.('equity', row.priceDollars, 'sell')}
                          title={`Buy/Sell ${normalizedSymbol} @ ${formatPriceDollars(row.priceDollars)}`}
                          className="relative grid grid-cols-3 items-center px-2.5 py-[2.5px] text-[10px] font-mono-num hover:bg-white/[0.05] transition-colors text-left"
                        >
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-y-0 right-0"
                            style={{
                              width: `${pct.toFixed(1)}%`,
                              backgroundColor: 'rgba(209, 89, 77, 0.16)',
                            }}
                          />
                          <span className="relative z-10 text-[#D1594D] font-medium">
                            {formatSubCentsPlain(row.priceSubCents)}
                          </span>
                          <span className="relative z-10 text-right text-[#E8EAEE]">
                            {formatCompactQty(row.quantity)}
                          </span>
                          <span className="relative z-10 text-right text-[#8F95A0]">
                            {formatCompactQty(row.cumulative)}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Center Spread Divider */}
                  <div className="shrink-0 px-2.5 py-1 bg-[#181A1E] border-y border-white/[0.075] flex items-center justify-between text-[10px] font-mono-num">
                    <span className="text-[#8F95A0] font-medium">Spread</span>
                    <span className="text-[#E8EAEE] font-semibold">
                      {bookData.spreadDollars !== null && bookData.spreadPct !== null
                        ? `${formatPriceDollars(bookData.spreadDollars)} · ${bookData.spreadPct.toFixed(2)}%`
                        : '—'}
                    </span>
                  </div>

                  {/* Bids (bottom, descending from best bid) */}
                  <div className="flex-1 min-h-0 flex flex-col justify-start overflow-y-auto cockpit-scroll">
                    {bookData.bids.map((row) => {
                      const pct = Math.min(100, (row.cumulative / bookData.maxCum) * 100);
                      return (
                        <button
                          key={`bid-${row.priceSubCents}`}
                          type="button"
                          onClick={() => onOpenTradeDrawer?.('equity', row.priceDollars, 'buy')}
                          title={`Buy/Sell ${normalizedSymbol} @ ${formatPriceDollars(row.priceDollars)}`}
                          className="relative grid grid-cols-3 items-center px-2.5 py-[2.5px] text-[10px] font-mono-num hover:bg-white/[0.05] transition-colors text-left"
                        >
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-y-0 right-0"
                            style={{
                              width: `${pct.toFixed(1)}%`,
                              backgroundColor: 'rgba(38, 166, 154, 0.16)',
                            }}
                          />
                          <span className="relative z-10 text-[#26A69A] font-medium">
                            {formatSubCentsPlain(row.priceSubCents)}
                          </span>
                          <span className="relative z-10 text-right text-[#E8EAEE]">
                            {formatCompactQty(row.quantity)}
                          </span>
                          <span className="relative z-10 text-right text-[#8F95A0]">
                            {formatCompactQty(row.cumulative)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          {orderbookTab === 'delta' && (
            <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll px-2.5 py-2.5">
              {!hasBookLevels ? (
                <div className="h-full flex flex-col items-center justify-center text-center gap-1.5">
                  <Activity className="w-4 h-4 text-[#646A75]" />
                  <p className="text-[11px] font-medium text-[#8F95A0]">
                    Order book is unavailable for this symbol
                  </p>
                </div>
              ) : (
                (() => {
                  const tobBid = bookData.bestBid?.quantity ?? 0;
                  const tobAsk = bookData.bestAsk?.quantity ?? 0;
                  const tobTotal = Math.max(tobBid + tobAsk, 1);
                  const tobBidPct = (tobBid / tobTotal) * 100;
                  const tobAskPct = 100 - tobBidPct;

                  const cumBid = bookData.totalBidQty;
                  const cumAsk = bookData.totalAskQty;
                  const cumTotal = Math.max(cumBid + cumAsk, 1);
                  const cumBidPct = (cumBid / cumTotal) * 100;
                  const cumAskPct = 100 - cumBidPct;
                  const netImbalancePct = ((cumBid - cumAsk) / cumTotal) * 100;
                  const isBidDominant = netImbalancePct >= 0;

                  const tierCount = Math.min(5, Math.max(bookData.bids.length, bookData.asks.length));
                  const asksFromBest = [...bookData.asks].reverse();

                  return (
                    <div className="flex flex-col gap-2.5">
                      {/* Net Imbalance Header */}
                      <div className="rounded-[5px] bg-[#181A1E] border border-white/[0.075] px-2.5 py-2 flex items-center justify-between">
                        <div>
                          <div className="text-[9px] uppercase tracking-wider text-[#646A75] font-semibold">
                            Net L2 Imbalance
                          </div>
                          <div
                            className={`text-[13px] font-mono-num font-bold leading-tight mt-0.5 ${
                              isBidDominant ? 'text-[#26A69A]' : 'text-[#D1594D]'
                            }`}
                          >
                            {formatPct(netImbalancePct, true, 1)}{' '}
                            <span className="text-[10px] font-medium">
                              {isBidDominant ? 'Bid Heavy' : 'Ask Heavy'}
                            </span>
                          </div>
                        </div>
                        <div className="text-right font-mono-num text-[10px] text-[#8F95A0]">
                          <div>
                            B <span className="text-[#26A69A] font-semibold">{formatCompactQty(cumBid)}</span>
                          </div>
                          <div>
                            A <span className="text-[#D1594D] font-semibold">{formatCompactQty(cumAsk)}</span>
                          </div>
                        </div>
                      </div>

                      {/* Top-of-Book Imbalance Bar */}
                      <div>
                        <div className="flex items-center justify-between text-[10px] mb-1">
                          <span className="text-[#8F95A0] font-medium">Top of Book</span>
                          <span className="font-mono-num text-[10px] text-[#8F95A0]">
                            <span className="text-[#26A69A]">{formatCompactQty(tobBid)}</span>
                            {' / '}
                            <span className="text-[#D1594D]">{formatCompactQty(tobAsk)}</span>
                          </span>
                        </div>
                        <div className="h-2 rounded-full overflow-hidden flex bg-white/[0.06]">
                          <div
                            style={{ width: `${tobBidPct.toFixed(1)}%` }}
                            className="bg-[#26A69A] transition-all duration-200"
                          />
                          <div
                            style={{ width: `${tobAskPct.toFixed(1)}%` }}
                            className="bg-[#D1594D] transition-all duration-200"
                          />
                        </div>
                        <div className="flex justify-between text-[9px] font-mono-num text-[#646A75] mt-0.5">
                          <span>{tobBidPct.toFixed(0)}% Bid</span>
                          <span>{tobAskPct.toFixed(0)}% Ask</span>
                        </div>
                      </div>

                      {/* Cumulative Depth Bar */}
                      <div>
                        <div className="flex items-center justify-between text-[10px] mb-1">
                          <span className="text-[#8F95A0] font-medium">Cumulative Depth</span>
                          <span className="font-mono-num text-[10px] text-[#8F95A0]">
                            {cumBidPct.toFixed(0)}% / {cumAskPct.toFixed(0)}%
                          </span>
                        </div>
                        <div className="h-2 rounded-full overflow-hidden flex bg-white/[0.06]">
                          <div
                            style={{ width: `${cumBidPct.toFixed(1)}%` }}
                            className="bg-[#26A69A] transition-all duration-200"
                          />
                          <div
                            style={{ width: `${cumAskPct.toFixed(1)}%` }}
                            className="bg-[#D1594D] transition-all duration-200"
                          />
                        </div>
                      </div>

                      {/* Bid & Ask Walls */}
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          disabled={!bookData.bidWall}
                          onClick={() => {
                            if (bookData.bidWall) {
                              onOpenTradeDrawer?.('equity', bookData.bidWall.priceDollars, 'buy');
                            }
                          }}
                          className="rounded-[5px] bg-[#181A1E] border border-white/[0.075] hover:border-white/[0.16] px-2 py-1.5 text-left transition-colors disabled:opacity-50"
                        >
                          <div className="text-[9px] uppercase tracking-wider text-[#646A75] font-semibold">
                            Bid Wall
                          </div>
                          <div className="font-mono-num text-[11px] font-semibold text-[#26A69A] mt-0.5">
                            {bookData.bidWall ? formatPriceDollars(bookData.bidWall.priceDollars) : '—'}
                          </div>
                          <div className="font-mono-num text-[9px] text-[#8F95A0]">
                            {bookData.bidWall ? `${formatCompactQty(bookData.bidWall.quantity)} sh` : 'No depth'}
                          </div>
                        </button>

                        <button
                          type="button"
                          disabled={!bookData.askWall}
                          onClick={() => {
                            if (bookData.askWall) {
                              onOpenTradeDrawer?.('equity', bookData.askWall.priceDollars, 'sell');
                            }
                          }}
                          className="rounded-[5px] bg-[#181A1E] border border-white/[0.075] hover:border-white/[0.16] px-2 py-1.5 text-left transition-colors disabled:opacity-50"
                        >
                          <div className="text-[9px] uppercase tracking-wider text-[#646A75] font-semibold">
                            Ask Wall
                          </div>
                          <div className="font-mono-num text-[11px] font-semibold text-[#D1594D] mt-0.5">
                            {bookData.askWall ? formatPriceDollars(bookData.askWall.priceDollars) : '—'}
                          </div>
                          <div className="font-mono-num text-[9px] text-[#8F95A0]">
                            {bookData.askWall ? `${formatCompactQty(bookData.askWall.quantity)} sh` : 'No depth'}
                          </div>
                        </button>
                      </div>

                      {/* Tier-by-tier comparison */}
                      {tierCount > 0 && (
                        <div className="flex flex-col gap-1">
                          <div className="text-[9px] uppercase tracking-wider text-[#646A75] font-semibold">
                            Top {tierCount} Levels Comparison
                          </div>
                          {Array.from({ length: tierCount }, (_, idx) => {
                            const b = bookData.bids[idx];
                            const a = asksFromBest[idx];
                            const bq = b?.quantity ?? 0;
                            const aq = a?.quantity ?? 0;
                            const rowMax = Math.max(bq + aq, 1);
                            return (
                              <div
                                key={`tier-${idx + 1}`}
                                className="grid grid-cols-[36px_1fr_36px] items-center gap-1.5 text-[9px] font-mono-num"
                              >
                                <span className="text-right text-[#26A69A]">{formatCompactQty(bq)}</span>
                                <div className="h-1.5 rounded-full overflow-hidden flex bg-white/[0.06]">
                                  <div
                                    style={{ width: `${((bq / rowMax) * 100).toFixed(1)}%` }}
                                    className="bg-[#26A69A]/85"
                                  />
                                  <div
                                    style={{ width: `${((aq / rowMax) * 100).toFixed(1)}%` }}
                                    className="bg-[#D1594D]/85"
                                  />
                                </div>
                                <span className="text-[#D1594D]">{formatCompactQty(aq)}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })()
              )}
            </div>
          )}

          {orderbookTab === 'dom' && (
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              {isCashIndex ? (
                <div className="flex-1 flex flex-col items-center justify-center px-4 text-center gap-2">
                  <Layers className="w-4 h-4 text-[#646A75]" />
                  <p className="text-[11px] font-medium text-[#8F95A0]">
                    Equity DOM is unavailable for cash index {normalizedSymbol}
                  </p>
                  {onOpenTradeDrawer && (
                    <button
                      type="button"
                      onClick={() => onOpenTradeDrawer('option')}
                      className="px-2.5 py-1 rounded-[5px] text-[10px] font-semibold bg-[#181A1E] border border-white/[0.11] text-[#E8EAEE] hover:bg-[#202328] transition-colors"
                    >
                      Trade {normalizedSymbol} Options
                    </button>
                  )}
                </div>
              ) : domLadder.levels.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center px-4 text-center gap-1.5">
                  <Layers className="w-4 h-4 text-[#646A75]" />
                  <p className="text-[11px] font-medium text-[#8F95A0]">
                    Waiting for live price ladder…
                  </p>
                </div>
              ) : (
                <>
                  <div className="shrink-0 grid grid-cols-3 px-2 py-1 text-[9px] font-semibold uppercase tracking-wider text-[#646A75] border-b border-white/[0.05]">
                    <span className="text-center text-[#26A69A]">BID</span>
                    <span className="text-center">PRICE</span>
                    <span className="text-center text-[#D1594D]">ASK</span>
                  </div>
                  <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll divide-y divide-white/[0.035]">
                    {domLadder.levels.map((lvl) => {
                      const bidBarPct =
                        lvl.bidQty > 0 ? Math.min(100, (lvl.bidQty / domLadder.maxQty) * 100) : 0;
                      const askBarPct =
                        lvl.askQty > 0 ? Math.min(100, (lvl.askQty / domLadder.maxQty) * 100) : 0;
                      return (
                        <div
                          key={`dom-${lvl.priceSubCents}`}
                          className={`grid grid-cols-3 items-stretch text-[10px] font-mono-num ${
                            lvl.isSpot ? 'bg-white/[0.06]' : ''
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => onOpenTradeDrawer?.('equity', lvl.priceDollars, 'buy')}
                            title={`Bid / Limit @ ${formatPriceDollars(lvl.priceDollars)}`}
                            className="relative px-2 py-[3px] text-right text-[#26A69A] hover:bg-[#26A69A]/20 transition-colors"
                          >
                            {bidBarPct > 0 && (
                              <span
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-y-0 right-0"
                                style={{
                                  width: `${bidBarPct.toFixed(1)}%`,
                                  backgroundColor: 'rgba(38, 166, 154, 0.22)',
                                }}
                              />
                            )}
                            <span className="relative z-10">
                              {lvl.bidQty > 0 ? formatCompactQty(lvl.bidQty) : '·'}
                            </span>
                          </button>

                          <div
                            className={`px-1.5 py-[3px] text-center border-x border-white/[0.05] ${
                              lvl.isSpot
                                ? 'text-[#E8EAEE] font-bold bg-white/[0.05]'
                                : 'text-[#8F95A0]'
                            }`}
                          >
                            {formatSubCentsPlain(lvl.priceSubCents)}
                          </div>

                          <button
                            type="button"
                            onClick={() => onOpenTradeDrawer?.('equity', lvl.priceDollars, 'sell')}
                            title={`Ask / Limit @ ${formatPriceDollars(lvl.priceDollars)}`}
                            className="relative px-2 py-[3px] text-left text-[#D1594D] hover:bg-[#D1594D]/20 transition-colors"
                          >
                            {askBarPct > 0 && (
                              <span
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-y-0 left-0"
                                style={{
                                  width: `${askBarPct.toFixed(1)}%`,
                                  backgroundColor: 'rgba(209, 89, 77, 0.22)',
                                }}
                              />
                            )}
                            <span className="relative z-10">
                              {lvl.askQty > 0 ? formatCompactQty(lvl.askQty) : '·'}
                            </span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}
        </section>

        {/* DRAGGABLE HORIZONTAL SPLIT DIVIDER */}
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize Orderbook and Tape panels"
          aria-valuenow={Math.round(topSplitPct)}
          aria-valuemin={22}
          aria-valuemax={78}
          tabIndex={0}
          onPointerDown={handleDividerPointerDown}
          onDoubleClick={() => setTopSplitPct(50)}
          onKeyDown={handleDividerKeyDown}
          data-dragging={isDraggingSplit ? 'true' : undefined}
          title="Drag to resize · Double-click to reset 50/50"
          className={`h-1.5 shrink-0 cursor-row-resize flex items-center justify-center border-y border-white/[0.075] transition-colors ${
            isDraggingSplit
              ? 'bg-[#26A69A]/35'
              : 'bg-[#181A1E] hover:bg-white/[0.08]'
          }`}
        >
          <span className="w-8 h-[2px] rounded-full bg-white/[0.22]" />
        </div>

        {/* BOTTOM CARD: TAPE */}
        <section
          data-testid="chart-right-tape"
          className="flex-1 min-h-0 flex flex-col overflow-hidden"
        >
          {/* Tape Header Row */}
          <div className="h-8 shrink-0 px-2.5 bg-[#181A1E] border-b border-white/[0.075] flex items-center justify-between gap-1.5">
            <span className="text-[11px] font-semibold tracking-tight text-[#E8EAEE] shrink-0">
              Tape
            </span>
            <div
              role="tablist"
              aria-label="Tape views"
              className="inline-flex items-center rounded-[5px] bg-white/[0.04] p-0.5 border border-white/[0.06]"
            >
              {(
                [
                  { id: 'trades', label: 'Trades' },
                  { id: 'heatmap', label: 'Heatmap' },
                  { id: 'chain', label: 'Chain' },
                ] as const
              ).map((tab) => {
                const active = tapeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setTapeTab(tab.id)}
                    className={`px-1.5 py-0.5 text-[10px] font-medium rounded-[3px] transition-colors ${
                      active
                        ? 'bg-[#202328] text-[#E8EAEE] shadow-xs'
                        : 'text-[#8F95A0] hover:text-[#E8EAEE]'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Tape Symbol & Estimate Sub-header */}
          <div className="shrink-0 px-2.5 py-1.5 bg-[#141517] border-b border-white/[0.06] flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-1.5 shrink-0">
              <TickerLogo symbol={normalizedSymbol} size={16} />
              <span className="text-[11px] font-bold tracking-tight text-[#E8EAEE] shrink-0">
                {normalizedSymbol || '—'}
              </span>
              <span className="text-[11px] font-mono-num font-semibold text-[#E8EAEE] shrink-0">
                {spotDisplay}
              </span>
              {changePct !== null && (
                <span
                  className={`inline-flex items-center gap-0.5 text-[10px] font-mono-num font-semibold shrink-0 ${
                    isChangeUp
                      ? 'text-[#26A69A]'
                      : isChangeDown
                        ? 'text-[#D1594D]'
                        : 'text-[#8F95A0]'
                  }`}
                >
                  {isChangeUp ? (
                    <ArrowUp className="w-2.5 h-2.5" />
                  ) : isChangeDown ? (
                    <ArrowDown className="w-2.5 h-2.5" />
                  ) : null}
                  {formatPct(changePct, true, 2)}
                </span>
              )}
            </div>
            <span
              title="Session flow estimate derived from Robinhood OHLCV bars and live quotes"
              className="text-[9px] text-[#646A75] truncate text-right"
            >
              Est. · RH
            </span>
          </div>

          {/* HEATMAP TAB (default) */}
          {tapeTab === 'heatmap' && (
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              <div className="shrink-0 grid grid-cols-[68px_1fr] px-2.5 py-1 text-[9px] font-semibold uppercase tracking-wider text-[#646A75] border-b border-white/[0.05]">
                <span>PRICE</span>
                <span className="text-right">BOUGHT MINUS SOLD · EST.</span>
              </div>

              {heatmapData.rows.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center px-4 text-center gap-1">
                  <p className="text-[11px] font-medium text-[#8F95A0]">
                    No flow heatmap buckets yet
                  </p>
                  <p className="text-[10px] text-[#646A75]">
                    Session bar flow populates automatically as candles load
                  </p>
                </div>
              ) : (
                <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll py-0.5">
                  {heatmapData.rows.map((bucket) => {
                    const net = bucket.netNotionalDollars;
                    const isPositive = net >= 0.5;
                    const isNegative = net <= -0.5;
                    const barPct =
                      isPositive || isNegative
                        ? Math.max(4, Math.min(100, (Math.abs(net) / heatmapData.maxAbsNet) * 100))
                        : 0;
                    const isActiveBucket =
                      heatmapData.activePrice !== null &&
                      Math.abs(bucket.priceDollars - heatmapData.activePrice) < 1e-6;

                    return (
                      <button
                        key={`hm-${bucket.priceDollars.toFixed(4)}`}
                        type="button"
                        onClick={() => {
                          const target = resolveChartDockTradeTarget(
                            normalizedSymbol,
                            bucket.priceDollars,
                          );
                          onOpenTradeDrawer?.(
                            target.assetClass,
                            target.limitPriceDollars,
                            target.side,
                          );
                        }}
                        title={`${formatPriceDollars(bucket.priceDollars)} · Net Est: ${formatSignedFlowDollars(net)} · Buy Vol: ${formatCompactQty(bucket.buyVolume)} · Sell Vol: ${formatCompactQty(bucket.sellVolume)}`}
                        className={`w-full grid grid-cols-[68px_1fr] items-center gap-1.5 px-2.5 py-[3.5px] text-[10px] font-mono-num transition-colors text-left ${
                          isActiveBucket
                            ? 'bg-white/[0.07] ring-1 ring-inset ring-[#38BDF8]/35'
                            : 'hover:bg-white/[0.04]'
                        }`}
                      >
                        <span
                          className={`inline-flex items-center gap-1 truncate ${
                            isActiveBucket
                              ? 'text-[#E8EAEE] font-bold'
                              : 'text-[#8F95A0]'
                          }`}
                        >
                          {isActiveBucket && (
                            <span
                              aria-hidden="true"
                              className="w-1.5 h-1.5 rounded-full bg-[#38BDF8] shrink-0"
                            />
                          )}
                          <span>{formatPricePlain(bucket.priceDollars)}</span>
                        </span>

                        <div className="relative h-4 flex items-center justify-end overflow-hidden rounded-[2px]">
                          {barPct > 0 && (
                            <span
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-y-[1px] right-0 rounded-[2px]"
                              style={{
                                width: `${barPct.toFixed(1)}%`,
                                background: isPositive
                                  ? 'linear-gradient(90deg, rgba(38, 166, 154, 0.24) 0%, rgba(56, 189, 248, 0.42) 100%)'
                                  : 'rgba(209, 89, 77, 0.34)',
                              }}
                            />
                          )}
                          <span
                            className={`relative z-10 pr-1 font-semibold ${
                              isPositive
                                ? 'text-[#26A69A]'
                                : isNegative
                                  ? 'text-[#D1594D]'
                                  : 'text-[#646A75]'
                            }`}
                          >
                            {formatSignedFlowDollars(net)}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TRADES TAB */}
          {tapeTab === 'trades' && (
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              <div className="shrink-0 grid grid-cols-[78px_1fr_60px] px-2.5 py-1 text-[9px] font-semibold uppercase tracking-wider text-[#646A75] border-b border-white/[0.05]">
                <span>TIME</span>
                <span className="text-right">PRICE</span>
                <span className="text-right">CHG</span>
              </div>

              {sortedTapePrints.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center px-4 text-center gap-1">
                  <p className="text-[11px] font-medium text-[#8F95A0]">
                    Waiting for live session ticks…
                  </p>
                  <p className="text-[10px] text-[#646A75]">
                    Quote updates for {normalizedSymbol || 'this symbol'} stream here in real time
                  </p>
                </div>
              ) : (
                <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll divide-y divide-white/[0.035]">
                  {sortedTapePrints.map((print, idx) => {
                    const isUp = print.side === 'up';
                    const isDown = print.side === 'down';
                    const isNewest = idx === 0;
                    const deltaSign = print.delta > 0 ? '+' : print.delta < 0 ? '-' : '';
                    const deltaLabel =
                      Math.abs(print.delta) < 0.00005
                        ? '0.00'
                        : `${deltaSign}${Math.abs(print.delta).toFixed(2)}`;

                    return (
                      <button
                        key={print.id}
                        type="button"
                        onClick={() => {
                          const target = resolveChartDockTradeTarget(
                            normalizedSymbol,
                            print.priceDollars,
                          );
                          onOpenTradeDrawer?.(
                            target.assetClass,
                            target.limitPriceDollars,
                            target.side,
                          );
                        }}
                        className={`w-full grid grid-cols-[78px_1fr_60px] items-center px-2.5 py-[3px] text-[10px] font-mono-num text-left transition-colors hover:bg-white/[0.05] ${
                          isUp
                            ? isNewest
                              ? 'bg-[#26A69A]/18'
                              : 'bg-[#26A69A]/[0.06]'
                            : isDown
                              ? isNewest
                                ? 'bg-[#D1594D]/18'
                                : 'bg-[#D1594D]/[0.06]'
                              : ''
                        }`}
                      >
                        <span className="text-[#646A75] whitespace-nowrap">{formatClockTime(print.timeMs)}</span>
                        <span
                          className={`text-right font-semibold ${
                            isUp
                              ? 'text-[#26A69A]'
                              : isDown
                                ? 'text-[#D1594D]'
                                : 'text-[#E8EAEE]'
                          }`}
                        >
                          {formatPricePlain(print.priceDollars)}
                          {print.size !== null && print.size > 0 && (
                            <span className="ml-1 text-[9px] font-normal text-[#646A75]">
                              ×{formatCompactQty(print.size)}
                            </span>
                          )}
                        </span>
                        <span
                          className={`text-right ${
                            isUp
                              ? 'text-[#26A69A]'
                              : isDown
                                ? 'text-[#D1594D]'
                                : 'text-[#646A75]'
                          }`}
                        >
                          {deltaLabel}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* CHAIN TAB */}
          {tapeTab === 'chain' && (
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              {!matchingChain ? (
                <div className="flex-1 flex flex-col items-center justify-center px-4 text-center gap-2">
                  <Link2 className="w-4 h-4 text-[#646A75]" />
                  <p className="text-[11px] font-medium text-[#8F95A0]">
                    Option chain not loaded for {normalizedSymbol}
                  </p>
                  {onLoadChain && normalizedSymbol && (
                    <button
                      type="button"
                      onClick={() => onLoadChain(normalizedSymbol)}
                      className="px-3 py-1.5 rounded-[5px] text-[11px] font-semibold bg-[#181A1E] border border-white/[0.14] text-[#E8EAEE] hover:bg-[#202328] transition-colors"
                    >
                      Load {normalizedSymbol} Chain
                    </button>
                  )}
                </div>
              ) : miniChainRows.rows.length === 0 ? (
                <div className="flex-1 flex items-center justify-center px-4 text-center text-[11px] text-[#8F95A0]">
                  No strikes available for {normalizedSymbol} ({formatExpShort(matchingChain.selectedExpiration)})
                </div>
              ) : (
                <>
                  <div className="shrink-0 px-2.5 py-1 bg-[#181A1E]/60 border-b border-white/[0.05] flex items-center justify-between text-[10px]">
                    <span className="font-semibold text-[#E8EAEE]">
                      Exp {formatExpShort(matchingChain.selectedExpiration)}
                    </span>
                    <span className="text-[9px] text-[#646A75]">
                      ATM ±5 · Bid=Sell / Ask=Buy
                    </span>
                  </div>

                  <div className="shrink-0 grid grid-cols-[1fr_1fr_52px_1fr_1fr] px-1.5 py-1 text-[9px] font-semibold uppercase tracking-wider text-[#646A75] border-b border-white/[0.05] text-center">
                    <span className="text-[#26A69A]">C BID</span>
                    <span className="text-[#26A69A]">C ASK</span>
                    <span>STRIKE</span>
                    <span className="text-[#D1594D]">P BID</span>
                    <span className="text-[#D1594D]">P ASK</span>
                  </div>

                  <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll divide-y divide-white/[0.04]">
                    {miniChainRows.rows.map((row) => {
                      const isAtm =
                        miniChainRows.atmStrikeSubCents !== null &&
                        row.strikeSubCents === miniChainRows.atmStrikeSubCents;
                      const call = row.call;
                      const put = row.put;

                      return (
                        <div
                          key={`chain-row-${row.strikeSubCents}`}
                          className={`grid grid-cols-[1fr_1fr_52px_1fr_1fr] items-center px-1.5 py-[2.5px] text-[10px] font-mono-num ${
                            isAtm ? 'bg-white/[0.055]' : ''
                          }`}
                        >
                          {/* Call Bid -> Sell */}
                          <button
                            type="button"
                            disabled={!call}
                            onClick={() => call && onSelectContract?.(call, 'sell')}
                            title={call ? `Sell ${normalizedSymbol} ${formatStrikeCompact(row.strikeSubCents)}C @ Bid` : undefined}
                            className="px-1 py-0.5 rounded text-right text-[#D1594D] hover:bg-[#D1594D]/18 disabled:opacity-35 transition-colors"
                          >
                            {call && call.bidSubCents > 0 ? formatSubCentsPlain(call.bidSubCents) : '—'}
                          </button>

                          {/* Call Ask -> Buy */}
                          <button
                            type="button"
                            disabled={!call}
                            onClick={() => call && onSelectContract?.(call, 'buy')}
                            title={call ? `Buy ${normalizedSymbol} ${formatStrikeCompact(row.strikeSubCents)}C @ Ask` : undefined}
                            className="px-1 py-0.5 rounded text-right text-[#26A69A] hover:bg-[#26A69A]/18 disabled:opacity-35 transition-colors"
                          >
                            {call && call.askSubCents > 0 ? formatSubCentsPlain(call.askSubCents) : '—'}
                          </button>

                          {/* Strike center */}
                          <div className="text-center px-0.5 flex flex-col items-center leading-none">
                            <span
                              className={`text-[10px] ${
                                isAtm ? 'font-bold text-[#E8EAEE]' : 'font-medium text-[#8F95A0]'
                              }`}
                            >
                              {formatStrikeCompact(row.strikeSubCents)}
                            </span>
                            {(row.heldCallQty !== 0 || row.heldPutQty !== 0) && (
                              <span className="text-[8px] text-[#D4A14B] font-semibold mt-0.5">
                                {privacyMode
                                  ? PRIVACY_MASK_QTY
                                  : [
                                      row.heldCallQty !== 0 ? `${row.heldCallQty > 0 ? '+' : ''}${row.heldCallQty}C` : '',
                                      row.heldPutQty !== 0 ? `${row.heldPutQty > 0 ? '+' : ''}${row.heldPutQty}P` : '',
                                    ]
                                      .filter(Boolean)
                                      .join(' ')}
                              </span>
                            )}
                          </div>

                          {/* Put Bid -> Sell */}
                          <button
                            type="button"
                            disabled={!put}
                            onClick={() => put && onSelectContract?.(put, 'sell')}
                            title={put ? `Sell ${normalizedSymbol} ${formatStrikeCompact(row.strikeSubCents)}P @ Bid` : undefined}
                            className="px-1 py-0.5 rounded text-right text-[#D1594D] hover:bg-[#D1594D]/18 disabled:opacity-35 transition-colors"
                          >
                            {put && put.bidSubCents > 0 ? formatSubCentsPlain(put.bidSubCents) : '—'}
                          </button>

                          {/* Put Ask -> Buy */}
                          <button
                            type="button"
                            disabled={!put}
                            onClick={() => put && onSelectContract?.(put, 'buy')}
                            title={put ? `Buy ${normalizedSymbol} ${formatStrikeCompact(row.strikeSubCents)}P @ Ask` : undefined}
                            className="px-1 py-0.5 rounded text-right text-[#26A69A] hover:bg-[#26A69A]/18 disabled:opacity-35 transition-colors"
                          >
                            {put && put.askSubCents > 0 ? formatSubCentsPlain(put.askSubCents) : '—'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      </aside>
    );
  },
);

ChartRightDock.displayName = 'ChartRightDock';
