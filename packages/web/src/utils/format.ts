import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import {
  formatCentsDisplay,
  formatIntegerWithCommas,
  SUBCENTS_PER_CENT,
  SUBCENTS_PER_DOLLAR,
  type OptionAction,
  type OptionType,
} from '@better-robinhood/shared';

const enUsMax4Formatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });

export const GTH_MARK_BADGE_LABEL = 'GTH 1.5s';
export const GTH_MARK_TOOLTIP_LABEL =
  'Live 1.5s overnight mark via Robinhood 24/5 feed (Robinhood MCP option NBBO pauses outside RTH)';

export function formatIntEnUs(value: number): string {
  return formatIntegerWithCommas(value);
}

export function formatMax4EnUs(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (Number.isInteger(value)) return formatIntegerWithCommas(value);
  return enUsMax4Formatter.format(value);
}

/** RFC 4122 UUIDv4 generator for per-order idempotency `refId` */
export function generateUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function formatStrike(strikeSubCents: number): string {
  const dollars = strikeSubCents / SUBCENTS_PER_DOLLAR;
  if (Number.isInteger(dollars)) return `$${dollars.toFixed(0)}`;
  if (Math.round(dollars * 10) === dollars * 10) return `$${dollars.toFixed(1)}`;
  return `$${dollars.toFixed(2)}`;
}

export function formatStrikeCompact(strikeSubCents: number): string {
  const dollars = strikeSubCents / SUBCENTS_PER_DOLLAR;
  if (Number.isInteger(dollars)) return dollars.toFixed(0);
  if (Math.round(dollars * 10) === dollars * 10) return dollars.toFixed(1);
  return dollars.toFixed(2);
}

export function formatSubCentsPlain(subCents: number): string {
  if (!Number.isFinite(subCents)) return '0.00';
  const rounded = Math.round(subCents);
  const abs = Math.abs(rounded);
  const sign = rounded < 0 ? '-' : '';
  if (abs > 0 && abs < SUBCENTS_PER_DOLLAR && abs % SUBCENTS_PER_CENT !== 0) {
    return `${sign}0.${String(abs).padStart(4, '0')}`;
  }
  const cents = Math.round(abs / SUBCENTS_PER_CENT);
  const dollars = Math.floor(cents / 100);
  const remCents = cents % 100;
  return `${sign}${dollars}.${String(remCents).padStart(2, '0')}`;
}

export function formatCompactDollars(cents: number, signed = false): string {
  const abs = Math.abs(cents) / 100;
  const prefix = cents < 0 ? '-' : signed && cents > 0 ? '+' : '';
  if (abs >= 1_000_000) return `${prefix}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 100_000) return `${prefix}$${(abs / 1_000).toFixed(1)}k`;
  return formatCentsDisplay(cents, signed);
}

export function formatPct(pct: number, signed = true, decimals = 2): string {
  const safe = Number.isFinite(pct) ? pct : 0;
  const fixed = Math.abs(safe).toFixed(decimals);
  // Prevent "-0.0%" / "-0.00%" when a tiny negative value rounds to zero at the chosen precision
  const isZero = Number(fixed) === 0;
  const prefix = isZero ? '' : safe < 0 ? '-' : signed && safe > 0 ? '+' : '';
  return `${prefix}${fixed}%`;
}

export function formatExpShort(expirationDate: string): string {
  const parts = expirationDate.split('-');
  if (parts.length !== 3) return expirationDate;
  const monthIdx = Number(parts[1]) - 1;
  const day = Number(parts[2]);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[monthIdx] ?? parts[1]} ${day}`;
}

export function formatExpNumeric(expirationDate: string): string {
  const parts = expirationDate.split('-');
  if (parts.length !== 3) return expirationDate;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

export function formatContractLabel(params: {
  symbol: string;
  strikeSubCents: number;
  optionType: OptionType;
  expirationDate: string;
}): string {
  const cp = params.optionType === 'call' ? 'C' : 'P';
  return `${params.symbol} ${formatStrikeCompact(params.strikeSubCents)}${cp} ${formatExpNumeric(params.expirationDate)}`;
}

export function formatDteBadge(dte: number): string {
  if (dte <= 0) return '0DTE';
  if (dte === 1) return '1DTE';
  return `${dte}DTE`;
}

export function maskAccountNumber(accountNumber: string | null | undefined): string {
  if (!accountNumber) return '••••';
  const clean = accountNumber.trim();
  if (clean.length <= 4) return `••${clean}`;
  return `••${clean.slice(-4)}`;
}

export function formatCountdownSec(totalSec: number): string {
  const safe = Math.max(0, Math.ceil(totalSec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const EASTERN_CLOCK_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
  hour12: true,
});

export function formatClockTime(tsMs: number): string {
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  let hh = '12';
  let mm = '00';
  let ss = '00';
  let period = 'AM';
  for (const part of EASTERN_CLOCK_FMT.formatToParts(d)) {
    if (part.type === 'hour') hh = part.value === '0' ? '12' : part.value;
    else if (part.type === 'minute') mm = part.value.padStart(2, '0');
    else if (part.type === 'second') ss = part.value.padStart(2, '0');
    else if (part.type === 'dayPeriod') period = part.value.toUpperCase();
  }
  return `${hh}:${mm}:${ss} ${period}`;
}

export type FreshnessLevel = 'LIVE' | 'STALE' | 'FROZEN';

export function computeFreshness(
  lastSuccessMs: number,
  nowMs: number,
  staleMs: number,
  frozenMs: number,
): { level: FreshnessLevel; ageSec: number; label: string } {
  if (lastSuccessMs <= 0) {
    return { level: 'FROZEN', ageSec: 999, label: 'NO DATA' };
  }
  const ageMs = Math.max(0, nowMs - lastSuccessMs);
  const ageSec = Math.floor(ageMs / 1000);
  if (ageMs >= frozenMs) {
    return { level: 'FROZEN', ageSec, label: `FROZEN · ${ageSec}s` };
  }
  if (ageMs >= staleMs) {
    return { level: 'STALE', ageSec, label: `Stale · ${ageSec}s` };
  }
  return { level: 'LIVE', ageSec, label: `Live · ${ageSec}s` };
}

export function getActionMeta(action: OptionAction): {
  label: string;
  shortLabel: string;
  verb: string;
  colorText: string;
  colorBg: string;
  colorBorder: string;
  glowColor: string;
} {
  switch (action) {
    case 'BTO':
      return {
        label: 'Buy to Open',
        shortLabel: 'BTO',
        verb: 'Buy',
        colorText: 'text-emerald-300',
        colorBg: 'bg-emerald-500/18',
        colorBorder: 'border-emerald-500/50',
        glowColor: '#10B981',
      };
    case 'STC':
      return {
        label: 'Sell to Close',
        shortLabel: 'STC',
        verb: 'Sell',
        colorText: 'text-rose-300',
        colorBg: 'bg-rose-500/18',
        colorBorder: 'border-rose-500/50',
        glowColor: '#F43F5E',
      };
    case 'STO':
      return {
        label: 'Sell to Open (SHORT)',
        shortLabel: 'STO',
        verb: 'Short',
        colorText: 'text-orange-300',
        colorBg: 'bg-orange-500/20',
        colorBorder: 'border-orange-500/60',
        glowColor: '#F97316',
      };
    case 'BTC':
      return {
        label: 'Buy to Cover',
        shortLabel: 'BTC',
        verb: 'Cover',
        colorText: 'text-cyan-300',
        colorBg: 'bg-cyan-500/18',
        colorBorder: 'border-cyan-400/55',
        glowColor: '#22D3EE',
      };
  }
}

/**
 * Tracks live price changes and triggers a crisp 280ms GPU opacity/transform tick flash.
 * Returns a key + direction so React replays the CSS animation cleanly without reflows.
 */
export function usePriceFlash(value: number | null | undefined): {
  dir: 'up' | 'down' | null;
  flashKey: number;
} {
  const prevRef = useRef<number | null | undefined>(value);
  const [flash, setFlash] = useState<{ dir: 'up' | 'down' | null; flashKey: number }>({
    dir: null,
    flashKey: 0,
  });

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = value;
    if (
      prev === undefined ||
      prev === null ||
      value === undefined ||
      value === null ||
      prev === value
    ) {
      return;
    }
    const dir = value > prev ? 'up' : 'down';
    setFlash((cur) => ({ dir, flashKey: cur.flashKey + 1 }));
  }, [value]);

  return flash;
}

const FLASH_UP_BG =
  'radial-gradient(circle at center, rgba(16, 185, 129, 0.38) 0%, rgba(16, 185, 129, 0.08) 100%)';
const FLASH_UP_SHADOW = 'inset 0 0 0 1px rgba(52, 211, 153, 0.52)';
const FLASH_DOWN_BG =
  'radial-gradient(circle at center, rgba(244, 63, 94, 0.38) 0%, rgba(244, 63, 94, 0.08) 100%)';
const FLASH_DOWN_SHADOW = 'inset 0 0 0 1px rgba(251, 113, 133, 0.52)';

let cachedReducedMotion: boolean | null = null;

function isReducedMotionPreferred(): boolean {
  if (cachedReducedMotion !== null) return cachedReducedMotion;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
  cachedReducedMotion = mql.matches;
  const onChange = (ev: MediaQueryListEvent) => {
    cachedReducedMotion = ev.matches;
  };
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', onChange);
  }
  return cachedReducedMotion;
}

/**
 * Zero-rerender Web Animations API price tick flash hook.
 * Attach the returned ref to a `.tick-flash-overlay` span (or inline price span).
 * Resets cleanly when `contractKey` changes so switching expirations or symbols never triggers false flashes.
 */
export function usePriceFlashRef(
  value: number | null | undefined,
  contractKey?: string,
): React.RefObject<HTMLSpanElement | null> {
  const elRef = useRef<HTMLSpanElement | null>(null);
  const prevValRef = useRef<number | null | undefined>(value);
  const prevKeyRef = useRef<string | undefined>(contractKey);
  const animRef = useRef<Animation | null>(null);

  useEffect(() => {
    if (prevKeyRef.current !== contractKey) {
      prevKeyRef.current = contractKey;
      prevValRef.current = value;
      animRef.current?.cancel();
      animRef.current = null;
      return;
    }

    const prev = prevValRef.current;
    prevValRef.current = value;

    if (
      prev === undefined ||
      prev === null ||
      value === undefined ||
      value === null ||
      prev === value
    ) {
      return;
    }

    const el = elRef.current;
    if (!el || typeof el.animate !== 'function') return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (isReducedMotionPreferred()) {
      return;
    }

    const isUp = value > prev;
    animRef.current?.cancel();

    if (el.classList.contains('tick-flash-overlay')) {
      el.style.background = isUp ? FLASH_UP_BG : FLASH_DOWN_BG;
      el.style.boxShadow = isUp ? FLASH_UP_SHADOW : FLASH_DOWN_SHADOW;
      animRef.current = el.animate(
        [
          { opacity: 0.92, transform: isUp ? 'scale(1.02)' : 'scale(0.985)' },
          { opacity: 0, transform: 'scale(1)' },
        ],
        {
          duration: 280,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'none',
        },
      );
    } else {
      animRef.current = el.animate(
        [
          {
            backgroundColor: isUp ? 'rgba(16, 185, 129, 0.32)' : 'rgba(244, 63, 94, 0.32)',
            transform: isUp ? 'scale(1.02)' : 'scale(0.985)',
          },
          {
            backgroundColor: 'rgba(0, 0, 0, 0)',
            transform: 'scale(1)',
          },
        ],
        {
          duration: 280,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'none',
        },
      );
    }
  }, [value, contractKey]);

  useEffect(() => {
    return () => {
      animRef.current?.cancel();
      animRef.current = null;
    };
  }, []);

  return elRef;
}
