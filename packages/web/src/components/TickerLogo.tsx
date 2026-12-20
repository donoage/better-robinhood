import React from 'react';
import { resolveIndexQuoteSymbol } from '@better-robinhood/shared';

export interface TickerLogoProps {
  symbol: string;
  size?: number;
  className?: string;
}

const MONOGRAM_HUES = [174, 10, 34, 214, 262, 162, 24, 194];

function hashSymbolHue(sym: string): number {
  let hash = 0;
  for (let i = 0; i < sym.length; i++) {
    hash = (hash * 31 + sym.charCodeAt(i)) >>> 0;
  }
  return MONOGRAM_HUES[hash % MONOGRAM_HUES.length] ?? 174;
}

/**
 * Deterministic local monogram badge for tickers (zero external API or network requests).
 */
export const TickerLogo: React.FC<TickerLogoProps> = React.memo(({ symbol, size = 16, className = '' }) => {
  const normalized = resolveIndexQuoteSymbol(symbol).replace(/^\^/, '').trim().toUpperCase();
  if (!normalized) return null;

  const radiusClass = size >= 18 ? 'rounded-[5px]' : 'rounded-[4px]';
  const hue = hashSymbolHue(normalized);
  const label = normalized.slice(0, 3);

  return (
    <span
      data-ticker-logo={normalized}
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        backgroundColor: `hsl(${hue} 18% 19%)`,
        borderColor: `hsl(${hue} 28% 44% / 0.36)`,
        color: '#F4F5F7',
        fontSize: Math.max(7, Math.floor(size * 0.43)),
      }}
      className={`inline-flex items-center justify-center shrink-0 ${radiusClass} border font-display font-semibold tracking-tight text-[#E8EAEE] leading-none select-none ${className}`}
    >
      {label}
    </span>
  );
});

TickerLogo.displayName = 'TickerLogo';
