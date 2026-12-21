import React from 'react';
import { resolveIndexQuoteSymbol } from '@better-robinhood/shared';

export interface TickerLogoProps {
  symbol: string;
  size?: number;
  className?: string;
}

// Curated OpenMarket editorial muted hues (teal, terracotta, warm gold, slate blue, indigo, sage, copper, steel)
const MONOGRAM_HUES = [174, 12, 36, 212, 248, 158, 24, 196];

function hashSymbolHue(sym: string): number {
  let hash = 0;
  for (let i = 0; i < sym.length; i++) {
    hash = (hash * 31 + sym.charCodeAt(i)) >>> 0;
  }
  return MONOGRAM_HUES[hash % MONOGRAM_HUES.length] ?? 174;
}

/**
 * Deterministic local editorial monogram badge for tickers (zero external API or network requests).
 * Uses clean 1-letter initials (or full 2-letter symbol for 2-char tickers at >=15px) instead of
 * awkward truncated 3-letter prefixes (e.g. NVD NVDA). Theme colors adapt via `.ticker-monogram`.
 */
export const TickerLogo: React.FC<TickerLogoProps> = React.memo(({ symbol, size = 16, className = '' }) => {
  const normalized = resolveIndexQuoteSymbol(symbol).replace(/^\^/, '').trim().toUpperCase();
  if (!normalized) return null;

  const radiusClass = size >= 18 ? 'rounded-[5px]' : 'rounded-[4px]';
  const hue = hashSymbolHue(normalized);
  const cleanAlpha = normalized.replace(/[^A-Z0-9]/g, '');
  const useTwoChars = cleanAlpha.length === 2 && size >= 15;
  const label = useTwoChars ? cleanAlpha : (cleanAlpha[0] ?? normalized[0] ?? '?');
  const fontSize = useTwoChars
    ? Math.max(7, Math.round(size * 0.44))
    : Math.max(8, Math.round(size * 0.56));

  return (
    <span
      data-ticker-logo={normalized}
      aria-hidden="true"
      style={
        {
          width: size,
          height: size,
          fontSize,
          '--ticker-hue': hue,
        } as React.CSSProperties
      }
      className={`ticker-monogram inline-flex items-center justify-center shrink-0 ${radiusClass} border font-display font-bold tracking-[-0.02em] leading-none select-none ${className}`}
    >
      {label}
    </span>
  );
});

TickerLogo.displayName = 'TickerLogo';
