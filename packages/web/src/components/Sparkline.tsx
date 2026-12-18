import React, { useId, useMemo } from 'react';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';

interface SparklineProps {
  values: number[];
  width?: number;
  height?: number;
  positive?: boolean;
  showBeacon?: boolean;
  className?: string;
}

/**
 * OpenMarket editorial area sparkline with soft vertical fill
 * and crisp endpoint dot (live Dark & Warm Paper theme aware).
 */
export const Sparkline: React.FC<SparklineProps> = React.memo(
  ({ values, width = 76, height = 22, positive, showBeacon = true, className = '' }) => {
    const gradId = useId();
    const isPaper = useIsPaperTheme();

    const geometry = useMemo(() => {
      if (!values || values.length < 2) return null;
      const finiteValues = values.filter((v) => Number.isFinite(v));
      if (finiteValues.length < 2) return null;
      const min = Math.min(...finiteValues);
      const max = Math.max(...finiteValues);
      const isFlat = max === min;
      const span = isFlat ? 1 : max - min;
      const padX = 3;
      const padY = 3.5;
      const innerW = width - padX * 2;
      const innerH = height - padY * 2;

      const coords = finiteValues.map((v, i) => {
        const x = padX + (i / (finiteValues.length - 1)) * innerW;
        const y = isFlat ? height / 2 : padY + (1 - (v - min) / span) * innerH;
        return { x, y };
      });

      const linePath = coords
        .map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
        .join(' ');

      const last = coords[coords.length - 1]!;
      const first = coords[0]!;
      const areaPath = `${linePath} L${last.x.toFixed(1)},${height} L${first.x.toFixed(1)},${height} Z`;

      const inferredPos = (finiteValues[finiteValues.length - 1] ?? 0) >= (finiteValues[0] ?? 0);
      return { linePath, areaPath, last, inferredPos };
    }, [values, width, height]);

    if (!geometry) {
      return (
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className={className}
          aria-hidden="true"
        >
          <line
            x1={2}
            y1={height / 2}
            x2={width - 2}
            y2={height / 2}
            stroke={isPaper ? 'rgba(24, 26, 30, 0.16)' : 'rgba(232, 234, 238, 0.14)'}
            strokeWidth={1.1}
            strokeDasharray="2 2.5"
          />
        </svg>
      );
    }

    const isUp = positive ?? geometry.inferredPos;
    const stroke = isPaper
      ? isUp
        ? '#1E8A7E'
        : '#C44E43'
      : isUp
        ? '#26A69A'
        : '#D1594D';
    const dotFill = isPaper
      ? isUp
        ? '#1E8A7E'
        : '#C44E43'
      : isUp
        ? '#33B8AB'
        : '#DE6E62';
    const dotRing = isPaper ? '#F6F3EB' : '#141517';
    const fillTop = isPaper
      ? isUp
        ? 'rgba(30, 138, 126, 0.16)'
        : 'rgba(196, 78, 67, 0.16)'
      : isUp
        ? 'rgba(38, 166, 154, 0.18)'
        : 'rgba(209, 89, 77, 0.18)';
    const fillMid = isPaper
      ? isUp
        ? 'rgba(30, 138, 126, 0.04)'
        : 'rgba(196, 78, 67, 0.04)'
      : isUp
        ? 'rgba(38, 166, 154, 0.05)'
        : 'rgba(209, 89, 77, 0.05)';
    const fillBottom = isPaper
      ? isUp
        ? 'rgba(30, 138, 126, 0.0)'
        : 'rgba(196, 78, 67, 0.0)'
      : isUp
        ? 'rgba(38, 166, 154, 0.0)'
        : 'rgba(209, 89, 77, 0.0)';

    return (
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className={`overflow-visible shrink-0 ${className}`}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={fillTop} />
            <stop offset="68%" stopColor={fillMid} />
            <stop offset="100%" stopColor={fillBottom} />
          </linearGradient>
        </defs>
        <path d={geometry.areaPath} fill={`url(#${gradId})`} />
        <path
          d={geometry.linePath}
          fill="none"
          stroke={stroke}
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {showBeacon && (
          <g transform={`translate(${geometry.last.x.toFixed(1)}, ${geometry.last.y.toFixed(1)})`}>
            <circle r={2.3} fill={dotFill} stroke={dotRing} strokeWidth={0.9} />
          </g>
        )}
      </svg>
    );
  },
);
Sparkline.displayName = 'Sparkline';
