import React, { useEffect, useId, useState } from 'react';
import type { BootReadiness } from '../lib/bootReadiness';

export const BOOT_SPLASH_HARD_CAP_MS = 20_000;
const BOOT_SPLASH_SKIP_HINT_DELAY_MS = 4_000;

export interface BootSplashProps {
  /** Real background hydration readiness computed by computeBootReadiness() */
  readiness: BootReadiness;
}

const CANDLES = [
  { x: 78, y: 146, h: 24, bull: true, delay: '60ms' },
  { x: 118, y: 132, h: 32, bull: true, delay: '110ms' },
  { x: 158, y: 138, h: 20, bull: false, delay: '160ms' },
  { x: 198, y: 112, h: 38, bull: true, delay: '210ms' },
  { x: 238, y: 98, h: 30, bull: true, delay: '260ms' },
  { x: 278, y: 106, h: 22, bull: false, delay: '310ms' },
  { x: 542, y: 94, h: 34, bull: true, delay: '360ms' },
  { x: 582, y: 78, h: 42, bull: true, delay: '410ms' },
  { x: 622, y: 86, h: 24, bull: false, delay: '460ms' },
  { x: 662, y: 62, h: 46, bull: true, delay: '510ms' },
  { x: 702, y: 48, h: 40, bull: true, delay: '560ms' },
  { x: 742, y: 38, h: 34, bull: true, delay: '610ms' },
] as const;

function shouldBypassSplash(): boolean {
  if (typeof window === 'undefined') return true;
  // Never delay automated Playwright/WebDriver tests or users requesting reduced motion
  if (navigator.webdriver) return true;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return true;
  return false;
}

/**
 * Cinema-grade "Emerald Ignition" startup overlay shown once per page boot while
 * the local engine & Robinhood MCP telemetry hydrate, then dissolves smoothly into the cockpit.
 */
export const BootSplash: React.FC<BootSplashProps> = ({ readiness }) => {
  const uid = useId();
  const [bypassed] = useState<boolean>(() => shouldBypassSplash());
  const [minShowcaseDone, setMinShowcaseDone] = useState<boolean>(() => shouldBypassSplash());
  const [showSkipHint, setShowSkipHint] = useState<boolean>(false);
  const [exiting, setExiting] = useState<boolean>(false);
  const [unmounted, setUnmounted] = useState<boolean>(() => shouldBypassSplash());

  useEffect(() => {
    if (bypassed) return;
    const isDesktop =
      typeof window !== 'undefined' &&
      Boolean((window as unknown as { betterRobinhoodDesktop?: { isDesktop?: boolean } }).betterRobinhoodDesktop?.isDesktop);
    let isRepeatReload = false;
    try {
      isRepeatReload = window.sessionStorage.getItem('brh_boot_splash_played') === '1';
      window.sessionStorage.setItem('brh_boot_splash_played', '1');
    } catch {
      // ignore storage restrictions
    }
    if (isDesktop || isRepeatReload) {
      // Electron already showed the native splash; don't add an artificial showcase lockout once data is ready
      setMinShowcaseDone(true);
    }
    const tMin = window.setTimeout(() => setMinShowcaseDone(true), isDesktop || isRepeatReload ? 0 : 280);
    const tHint = window.setTimeout(() => setShowSkipHint(true), BOOT_SPLASH_SKIP_HINT_DELAY_MS);
    // Long safety cap so an offline/degraded backend never permanently traps the user
    const tMax = window.setTimeout(() => setExiting(true), BOOT_SPLASH_HARD_CAP_MS);
    return () => {
      window.clearTimeout(tMin);
      window.clearTimeout(tHint);
      window.clearTimeout(tMax);
    };
  }, [bypassed]);

  useEffect(() => {
    if (bypassed || exiting) return;
    if (readiness.ready && (minShowcaseDone || readiness.needsBrokerAuth)) {
      setExiting(true);
    }
  }, [bypassed, exiting, readiness.ready, readiness.needsBrokerAuth, minShowcaseDone]);

  useEffect(() => {
    if (!exiting) return;
    const t = window.setTimeout(() => setUnmounted(true), 420);
    return () => window.clearTimeout(t);
  }, [exiting]);

  useEffect(() => {
    if (bypassed || unmounted) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') {
        setExiting(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bypassed, unmounted]);

  if (unmounted) return null;

  const progressPct = exiting ? 100 : readiness.progressPct;
  const stages = readiness.stages;

  return (
    <div
      role="status"
      aria-label="Loading Better Robinhood"
      onClick={() => setExiting(true)}
      className={`fixed inset-0 z-[100] flex flex-col items-center justify-center overflow-hidden select-none cursor-pointer transition-all duration-[420ms] ease-out ${
        exiting ? 'opacity-0 scale-[1.035] blur-[4px] pointer-events-none' : 'opacity-100 scale-100'
      }`}
      style={{
        background:
          'radial-gradient(ellipse 68% 58% at 50% 46%, rgba(16,185,129,0.13) 0%, rgba(11,16,18,0.95) 56%, #080A0D 100%)',
      }}
    >
      {/* Tactical micro-grid backdrop */}
      <div className="brh-boot-grid pointer-events-none" />
      {/* Drifting emerald aurora glow */}
      <div className="brh-boot-aurora pointer-events-none" />

      {/* Animated candlestick + rising momentum laser curve */}
      <svg
        className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-[56%] w-[min(840px,92vw)] h-[215px] opacity-75"
        viewBox="0 0 820 210"
        fill="none"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={`${uid}-wave`} x1="0" y1="0" x2="820" y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#10B981" stopOpacity="0" />
            <stop offset="20%" stopColor="#10B981" stopOpacity="0.55" />
            <stop offset="50%" stopColor="#6EE7B7" stopOpacity="0.98" />
            <stop offset="82%" stopColor="#2DD4BF" stopOpacity="0.6" />
            <stop offset="100%" stopColor="#2DD4BF" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={`${uid}-fill`} x1="0" y1="24" x2="0" y2="210" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#10B981" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#10B981" stopOpacity="0" />
          </linearGradient>
        </defs>

        {/* Rising candlesticks */}
        <g opacity="0.34">
          {CANDLES.map((c) => (
            <g key={c.x}>
              <line
                x1={c.x + 2.5}
                y1={c.y - 8}
                x2={c.x + 2.5}
                y2={c.y + c.h + 7}
                stroke={c.bull ? '#10B981' : '#D1594D'}
                strokeWidth="1"
                opacity="0.65"
              />
              <rect
                className="brh-boot-candle"
                x={c.x}
                y={c.y}
                width="5"
                height={c.h}
                rx="1.5"
                fill={c.bull ? '#10B981' : '#D1594D'}
                style={{ animationDelay: c.delay }}
              />
            </g>
          ))}
        </g>

        {/* Soft area wash under curve */}
        <path
          d="M 10 164 C 95 162, 130 132, 195 138 C 255 144, 295 96, 355 104 C 415 112, 445 78, 505 84 C 565 90, 610 56, 680 62 C 735 66, 772 34, 812 28 L 812 210 L 10 210 Z"
          fill={`url(#${uid}-fill)`}
          className="brh-boot-fade-in"
        />

        {/* Laser momentum stroke */}
        <path
          className="brh-boot-wave"
          d="M 10 164 C 95 162, 130 132, 195 138 C 255 144, 295 96, 355 104 C 415 112, 445 78, 505 84 C 565 90, 610 56, 680 62 C 735 66, 772 34, 812 28"
          stroke={`url(#${uid}-wave)`}
          strokeWidth="2.2"
          strokeLinecap="round"
        />
      </svg>

      {/* Centerpiece Emblem + Rotating Precision HUD Reticle */}
      <div className="relative w-[164px] h-[164px] flex items-center justify-center mb-6">
        <div className="brh-boot-sonar" />
        <div className="brh-boot-sonar brh-boot-sonar-2" />

        {/* Outer dashed azimuth ring (CW) */}
        <svg className="absolute inset-0 brh-boot-spin-cw pointer-events-none" viewBox="0 0 164 164" fill="none" aria-hidden="true">
          <circle cx="82" cy="82" r="76" stroke="rgba(52,211,153,0.24)" strokeWidth="1" strokeDasharray="6 9" />
          <circle cx="82" cy="6" r="2.4" fill="#6EE7B7" />
          <circle cx="82" cy="158" r="1.8" fill="#2DD4BF" opacity="0.7" />
        </svg>

        {/* Inner segmented arc (CCW) */}
        <svg className="absolute inset-0 brh-boot-spin-ccw pointer-events-none" viewBox="0 0 164 164" fill="none" aria-hidden="true">
          <circle
            cx="82"
            cy="82"
            r="62"
            stroke="rgba(45,212,191,0.36)"
            strokeWidth="1.35"
            strokeDasharray="38 66 20 74"
            strokeLinecap="round"
          />
        </svg>

        {/* Split-Feather Badge with Spring Pop + Spine Trace + Holographic Sheen */}
        <div className="brh-boot-badge relative w-[88px] h-[88px] rounded-[22px] overflow-hidden">
          <svg width="88" height="88" viewBox="0 0 32 32" fill="none" aria-hidden="true">
            <defs>
              <linearGradient id={`${uid}-bg`} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#17221E" />
                <stop offset="100%" stopColor="#0A0E0D" />
              </linearGradient>
              <radialGradient id={`${uid}-gl`} cx="76%" cy="22%" r="58%">
                <stop offset="0%" stopColor="#10B981" stopOpacity="0.38" />
                <stop offset="100%" stopColor="#10B981" stopOpacity="0" />
              </radialGradient>
              <linearGradient id={`${uid}-up`} x1="16%" y1="84%" x2="86%" y2="12%">
                <stop offset="0%" stopColor="#059669" />
                <stop offset="48%" stopColor="#10B981" />
                <stop offset="100%" stopColor="#6EE7B7" />
              </linearGradient>
              <linearGradient id={`${uid}-lo`} x1="20%" y1="85%" x2="85%" y2="18%">
                <stop offset="0%" stopColor="#0C5950" />
                <stop offset="55%" stopColor="#0F8A7B" />
                <stop offset="100%" stopColor="#2DD4BF" />
              </linearGradient>
              <linearGradient id={`${uid}-sp`} x1="0%" y1="100%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#10B981" />
                <stop offset="55%" stopColor="#A7F3D0" />
                <stop offset="100%" stopColor="#ECFDF5" />
              </linearGradient>
            </defs>
            <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" fill={`url(#${uid}-bg)`} stroke="#234237" strokeWidth="1" />
            <rect x="1" y="1" width="30" height="30" rx="7" fill={`url(#${uid}-gl)`} />
            <path
              d="M9.6 21.8 C8.5 18.0, 9.7 14.0, 12.6 11.1 L12.0 13.7 L14.5 9.8 C17.4 7.7, 21.0 6.6, 25.0 6.8 C21.8 10.6, 16.4 15.8, 10.2 22.0 Z"
              fill={`url(#${uid}-up)`}
            />
            <path
              d="M25.0 6.8 C24.8 11.7, 23.0 15.9, 19.8 18.8 L17.3 18.1 L18.4 20.0 C15.8 21.8, 13.0 22.6, 10.2 22.2 C16.4 16.0, 21.8 10.8, 25.0 6.8 Z"
              fill={`url(#${uid}-lo)`}
            />
            <path
              d="M6.4 24.7 C6.0 25.1, 6.9 26.0, 7.3 25.6 L24.2 7.8 C24.4 7.6, 24.2 7.4, 24.0 7.6 Z"
              fill={`url(#${uid}-sp)`}
            />
            <path
              className="brh-boot-spine"
              d="M6.8 25.2 L24.1 7.7"
              stroke="#ECFDF5"
              strokeWidth="0.95"
              strokeLinecap="round"
            />
          </svg>
        </div>
      </div>

      {/* Shimmer Wordmark */}
      <div className="brh-boot-title font-display font-bold text-[21px] tracking-[0.26em] pl-[0.26em]">
        BETTER ROBINHOOD
      </div>
      <div className="mt-1.5 text-[10.5px] font-mono-num font-semibold tracking-[0.28em] pl-[0.28em] text-[#7D8694] brh-boot-fade-up">
        OPTIONS &amp; SHARES WORKSTATION
      </div>

      {/* Laser Progress Bar */}
      <div className="mt-6 w-[272px] h-[2.5px] rounded-full bg-white/[0.08] overflow-hidden relative">
        <div
          className="h-full rounded-full transition-all duration-500 ease-out"
          style={{
            width: `${progressPct}%`,
            background: 'linear-gradient(90deg, rgba(16,185,129,0.35), #10B981 65%, #A7F3D0 100%)',
            boxShadow: '0 0 14px rgba(52,211,153,0.9)',
          }}
        />
      </div>

      {/* Live Hydration Status + 4-Stage Telemetry Pills */}
      <div className="mt-3 text-[11px] font-mono-num tracking-[0.06em] text-[#9BA1AE]">
        {readiness.statusText}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-center gap-2.5 px-4 font-mono-num text-[10px] tracking-[0.12em]">
        {stages.map((s) => (
          <div
            key={s.num}
            className={`flex items-center gap-1.5 px-2 py-0.5 rounded border transition-colors duration-300 ${
              s.done
                ? 'border-[#10B981]/40 bg-[#10B981]/10 text-[#A7F3D0]'
                : 'border-white/[0.07] bg-white/[0.02] text-[#646D7A]'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full transition-all duration-300 ${
                s.done
                  ? 'bg-[#10B981] shadow-[0_0_8px_#10B981]'
                  : 'bg-[#4B5360] animate-pulse'
              }`}
            />
            <span className="opacity-60">{s.num}</span>
            <span>{s.label}</span>
          </div>
        ))}
      </div>

      {showSkipHint && !exiting && (
        <div className="mt-4 text-[10px] font-mono-num tracking-[0.14em] uppercase text-[#646D7A]">
          Click or press Esc to enter early
        </div>
      )}
    </div>
  );
};
