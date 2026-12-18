import React, { useEffect, useRef, useState } from 'react';
import { resolveIndexQuoteSymbol } from '@better-robinhood/shared';

export interface TickerLogoProps {
  symbol: string;
  size?: number;
  className?: string;
}

const FALLBACK_HUES = [174, 10, 34, 214, 262, 162, 24, 194];

function hashSymbolHue(sym: string): number {
  let hash = 0;
  for (let i = 0; i < sym.length; i++) {
    hash = (hash * 31 + sym.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_HUES[hash % FALLBACK_HUES.length] ?? 174;
}

/**
 * Crisp company/ETF ticker logo served via same-origin `/api/v1/logos/:symbol`
 * (optional upstream logo proxy with 24h cache + matte editorial monogram fallback).
 */
export const TickerLogo: React.FC<TickerLogoProps> = React.memo(({ symbol, size = 16, className = '' }) => {
  const normalized = resolveIndexQuoteSymbol(symbol).replace(/^\^/, '').trim().toUpperCase();
  const [errored, setErrored] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    setErrored(false);
    setLoaded(Boolean(imgRef.current?.complete && imgRef.current.naturalWidth > 0));
  }, [normalized]);

  if (!normalized) return null;

  const radiusClass = size >= 18 ? 'rounded-[5px]' : 'rounded-[4px]';

  if (errored) {
    const hue = hashSymbolHue(normalized);
    const label = normalized.slice(0, 3);
    return (
      <span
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
  }

  return (
    <img
      ref={imgRef}
      src={`/api/v1/logos/${encodeURIComponent(normalized)}`}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      onLoad={() => setLoaded(true)}
      onError={() => setErrored(true)}
      style={{ width: size, height: size }}
      className={`shrink-0 ${radiusClass} object-contain bg-white/[0.05] ring-1 ring-white/[0.1] select-none transition-opacity duration-150 ${
        loaded ? 'opacity-100' : 'opacity-0'
      } ${className}`}
    />
  );
});

TickerLogo.displayName = 'TickerLogo';
