import React, { useId } from 'react';

export type BrandMarkTone = 'sim' | 'oneclick' | 'hold' | 'live' | 'readonly';

export const BetterRobinhoodMark: React.FC<{
  size?: number;
  tone?: BrandMarkTone;
}> = React.memo(({ size = 24, tone = 'live' }) => {
  const uid = useId();
  const accentColor = {
    sim: '#D4A14B',
    oneclick: '#D1594D',
    hold: '#D4A14B',
    live: '#10B981',
    readonly: '#10B981',
  }[tone];
  const showStatusPip = tone === 'sim' || tone === 'oneclick' || tone === 'hold';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      className="shrink-0 block"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`${uid}-bg`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#17221E" />
          <stop offset="100%" stopColor="#0A0E0D" />
        </linearGradient>
        <radialGradient id={`${uid}-glow`} cx="76%" cy="22%" r="58%">
          <stop offset="0%" stopColor={accentColor} stopOpacity="0.28" />
          <stop offset="100%" stopColor={accentColor} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-upper`} x1="16%" y1="84%" x2="86%" y2="12%">
          <stop offset="0%" stopColor="#059669" />
          <stop offset="48%" stopColor="#10B981" />
          <stop offset="100%" stopColor="#6EE7B7" />
        </linearGradient>
        <linearGradient id={`${uid}-lower`} x1="20%" y1="85%" x2="85%" y2="18%">
          <stop offset="0%" stopColor="#0C5950" />
          <stop offset="55%" stopColor="#0F8A7B" />
          <stop offset="100%" stopColor="#2DD4BF" />
        </linearGradient>
        <linearGradient id={`${uid}-spine`} x1="0%" y1="100%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#10B981" />
          <stop offset="55%" stopColor="#A7F3D0" />
          <stop offset="100%" stopColor="#ECFDF5" />
        </linearGradient>
      </defs>
      <rect
        x={1}
        y={1}
        width={30}
        height={30}
        rx={7.5}
        fill={`url(#${uid}-bg)`}
        stroke="#234237"
        strokeWidth={1}
      />
      <rect x={1.5} y={1.5} width={29} height={29} rx={7} fill={`url(#${uid}-glow)`} />
      <path
        d="M9.6 21.8 C8.5 18.0, 9.7 14.0, 12.6 11.1 L12.0 13.7 L14.5 9.8 C17.4 7.7, 21.0 6.6, 25.0 6.8 C21.8 10.6, 16.4 15.8, 10.2 22.0 Z"
        fill={`url(#${uid}-upper)`}
      />
      <path
        d="M25.0 6.8 C24.8 11.7, 23.0 15.9, 19.8 18.8 L17.3 18.1 L18.4 20.0 C15.8 21.8, 13.0 22.6, 10.2 22.2 C16.4 16.0, 21.8 10.8, 25.0 6.8 Z"
        fill={`url(#${uid}-lower)`}
      />
      <path
        d="M6.4 24.7 C6.0 25.1, 6.9 26.0, 7.3 25.6 L24.2 7.8 C24.4 7.6, 24.2 7.4, 24.0 7.6 Z"
        fill={`url(#${uid}-spine)`}
      />
      {showStatusPip && (
        <circle
          cx={25.5}
          cy={25.5}
          r={2.4}
          fill={accentColor}
          stroke="#0A0E0D"
          strokeWidth={1}
        />
      )}
    </svg>
  );
});
BetterRobinhoodMark.displayName = 'BetterRobinhoodMark';
