import React from 'react';
import { type ExecutionSafetyMode, useHoldAction } from '../hooks/useHoldAction';

export type HoldButtonTone = 'emerald' | 'crimson' | 'orange' | 'cyan' | 'amber' | 'slate';

export interface HoldConfirmButtonProps {
  mode: ExecutionSafetyMode;
  tone: HoldButtonTone;
  label: React.ReactNode;
  confirmLabel?: React.ReactNode;
  executingLabel?: React.ReactNode;
  holdHint?: string;
  idleTitle?: string;
  disabled?: boolean;
  disabledTitle?: string;
  requireHoldEvenWhenOneClick?: boolean;
  holdDurationMs?: number;
  liveShimmer?: boolean;
  isLiveAccent?: boolean;
  onExecute: () => void | Promise<void>;
  onInteractionActiveChange?: (active: boolean) => void;
  onWarmStart?: () => void;
  className?: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  dataTestId?: string;
}

const TONE_STYLES: Record<
  HoldButtonTone,
  {
    idle: string;
    idleLg: string;
    idleLgLive: string;
    disabledAccent: string;
    confirm: string;
    confirmBadge: string;
    holdText: string;
    fillTone: 'emerald' | 'crimson' | 'orange' | 'amber' | 'slate';
    glow: string;
  }
> = {
  emerald: {
    idle: 'bg-[#163834] border-[#26A69A]/40 text-[#A7E6DF] hover:bg-[#1D4943] hover:border-[#26A69A]/60',
    idleLg:
      'bg-[#163834] border-[#26A69A]/45 text-[#E8EAEE] hover:bg-[#1D4943] hover:border-[#26A69A]/65',
    idleLgLive:
      'bg-[#1E7E74] border-[#26A69A]/60 text-[#F0FAF9] font-bold hover:bg-[#249186]',
    disabledAccent: 'border-l-[#26A69A]/35',
    confirm: 'bg-[#1E7E74] border-[#26A69A]/70 text-[#F0FAF9] font-bold',
    confirmBadge: 'bg-black/25 text-[#F0FAF9]',
    holdText: 'text-[#F0FAF9] font-bold',
    fillTone: 'emerald',
    glow: 'border-[#26A69A]/70',
  },
  crimson: {
    idle: 'bg-[#3B1E1C] border-[#D1594D]/40 text-[#F2BCB6] hover:bg-[#4C2623] hover:border-[#D1594D]/60',
    idleLg:
      'bg-[#3B1E1C] border-[#D1594D]/45 text-[#E8EAEE] hover:bg-[#4C2623] hover:border-[#D1594D]/65',
    idleLgLive:
      'bg-[#9A3D34] border-[#D1594D]/60 text-[#FAF0EF] font-bold hover:bg-[#AD453B]',
    disabledAccent: 'border-l-[#D1594D]/35',
    confirm: 'bg-[#9A3D34] border-[#D1594D]/70 text-[#FAF0EF] font-bold',
    confirmBadge: 'bg-black/25 text-[#FAF0EF]',
    holdText: 'text-[#FAF0EF] font-bold',
    fillTone: 'crimson',
    glow: 'border-[#D1594D]/70',
  },
  orange: {
    idle: 'bg-[#3B2018] border-[#C96545]/45 text-[#F2C4B2] hover:bg-[#4C2A20] hover:border-[#C96545]/65',
    idleLg:
      'bg-[#3B2018] border-[#C96545]/50 text-[#E8EAEE] hover:bg-[#4C2A20] hover:border-[#C96545]/70',
    idleLgLive:
      'bg-[#94442C] border-[#C96545]/65 text-[#FAF0EC] font-bold hover:bg-[#A64E33]',
    disabledAccent: 'border-l-[#C96545]/40',
    confirm: 'bg-[#94442C] border-[#C96545]/75 text-[#FAF0EC] font-bold',
    confirmBadge: 'bg-black/25 text-[#FAF0EC]',
    holdText: 'text-[#FAF0EC] font-bold',
    fillTone: 'orange',
    glow: 'border-[#C96545]/75',
  },
  cyan: {
    idle: 'bg-[#1E2025] border-white/[0.12] text-[#E8EAEE] hover:bg-[#262930] hover:border-white/[0.22]',
    idleLg:
      'bg-[#1E2025] border-white/[0.16] text-[#E8EAEE] hover:bg-[#262930] hover:border-white/[0.28]',
    idleLgLive: 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517] font-bold hover:bg-white',
    disabledAccent: 'border-l-white/[0.18]',
    confirm: 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517] font-bold',
    confirmBadge: 'bg-black/20 text-[#141517]',
    holdText: 'text-[#141517] font-bold',
    fillTone: 'emerald',
    glow: 'border-white/50',
  },
  amber: {
    idle: 'bg-[#352814] border-[#D4A14B]/40 text-[#E8C684] hover:bg-[#43331A] hover:border-[#D4A14B]/60',
    idleLg:
      'bg-[#352814] border-[#D4A14B]/45 text-[#E8C684] hover:bg-[#43331A] hover:border-[#D4A14B]/65',
    idleLgLive:
      'bg-[#D4A14B] border-[#E0B366] text-[#141517] font-bold hover:bg-[#DFB162]',
    disabledAccent: 'border-l-[#D4A14B]/40',
    confirm: 'bg-[#D4A14B] border-[#E0B366] text-[#141517] font-bold',
    confirmBadge: 'bg-black/20 text-[#141517]',
    holdText: 'text-[#141517] font-bold',
    fillTone: 'amber',
    glow: 'border-[#D4A14B]/70',
  },
  slate: {
    idle: 'bg-[#1E2025] border-white/[0.08] text-[#9AA1AC] hover:bg-[#262930] hover:border-white/[0.16] hover:text-[#E8EAEE]',
    idleLg:
      'bg-[#1E2025] border-white/[0.1] text-[#E8EAEE] hover:bg-[#262930] hover:border-white/[0.18]',
    idleLgLive:
      'bg-[#22252C] border-white/[0.16] text-[#E8EAEE] hover:bg-[#2A2E37]',
    disabledAccent: 'border-l-white/[0.14]',
    confirm: 'bg-white/[0.14] border-white/[0.35] text-[#E8EAEE] font-semibold',
    confirmBadge: 'bg-black/30 text-[#E8EAEE]',
    holdText: 'text-[#E8EAEE] font-semibold',
    fillTone: 'slate',
    glow: 'border-white/35',
  },
};

const SIZE_CLASSES: Record<'xs' | 'sm' | 'md' | 'lg', string> = {
  xs: 'h-6 px-2 text-compact rounded-[4px]',
  sm: 'h-7 px-2.5 text-data rounded-[4px]',
  md: 'h-8 px-3 text-xs rounded-[5px]',
  lg: 'h-9 px-3.5 text-xs rounded-[5px]',
};

/**
 * Tactile execution button supporting:
 * - SAFE 2-step inline confirmation (180ms anti-bounce + 10s countdown)
 * - ARMED Hold 220ms pure-CSS GPU kinetic charge sweep + leading spark (0 rAF React renders)
 * - ARMED 1-Click immediate fire with synchronous in-flight double-submit guard
 * Fixed height guarantees CLS = 0 across all state transitions.
 */
export const HoldConfirmButton: React.FC<HoldConfirmButtonProps> = React.memo(
  ({
    mode,
    tone,
    label,
    confirmLabel,
    executingLabel,
    holdHint,
    idleTitle,
    disabled = false,
    disabledTitle,
    requireHoldEvenWhenOneClick = false,
    holdDurationMs: customHoldDurationMs,
    liveShimmer = false,
    isLiveAccent = false,
    onExecute,
    onInteractionActiveChange,
    onWarmStart,
    className = '',
    size = 'sm',
    dataTestId,
  }) => {
    const {
      effectiveMode,
      isHolding,
      isExecuting,
      holdDurationMs,
      isConfirming,
      confirmRemainingSec,
      confirmLocked,
      handlers,
    } = useHoldAction({
      mode,
      disabled,
      requireHoldEvenWhenOneClick,
      holdDurationMs: customHoldDurationMs,
      onExecute,
      onActiveChange: onInteractionActiveChange,
      onWarmStart,
    });

    const palette = TONE_STYLES[tone];
    const isEffectivelyDisabled = disabled || isExecuting;

    const baseIdle =
      size === 'lg' ? (isLiveAccent ? palette.idleLgLive : palette.idleLg) : palette.idle;

    const stateClass = disabled
      ? `bg-[#141517] border-white/[0.06] border-l-2 ${palette.disabledAccent} text-[#686F7B] cursor-not-allowed`
      : isExecuting
        ? `${baseIdle} opacity-80 cursor-wait`
        : isConfirming
          ? palette.confirm
          : isHolding
            ? `${baseIdle} ${palette.glow}`
            : baseIdle;

    const shimmerClass =
      liveShimmer && !isEffectivelyDisabled && !isHolding && !isConfirming ? 'cta-live-shimmer' : '';

    return (
      <button
        type="button"
        disabled={isEffectivelyDisabled}
        aria-busy={isExecuting || undefined}
        title={
          disabled
            ? disabledTitle
            : isExecuting
              ? 'Dispatching order…'
              : effectiveMode === 'ARMED_HOLD'
                ? holdHint ??
                  (idleTitle
                    ? `${idleTitle} · Hold ${holdDurationMs}ms to send`
                    : `Hold ${holdDurationMs}ms to send immediately`)
                : effectiveMode === 'SAFE'
                  ? idleTitle
                    ? `${idleTitle} · Click once to confirm, again to send`
                    : 'Click once to arm confirmation, click again to send'
                  : idleTitle
                    ? `${idleTitle} · 1-Click immediate send`
                    : 'Armed 1-Click — fires immediately'
        }
        data-testid={dataTestId}
        className={`relative inline-flex items-center justify-center gap-1.5 font-medium border select-none overflow-hidden transition-colors duration-150 shrink-0 ${SIZE_CLASSES[size]} ${stateClass} ${shimmerClass} ${className}`}
        {...handlers}
      >
        {/* Clean flat GPU 220ms Hold Progress Fill Bar */}
        {effectiveMode === 'ARMED_HOLD' && !isEffectivelyDisabled && isHolding && (
          <span
            aria-hidden="true"
            data-tone={palette.fillTone}
            className="pointer-events-none absolute inset-0 hold-progress-fill hold-sweep-active"
            style={{ ['--hold-ms' as string]: `${holdDurationMs}ms` }}
          />
        )}

        <span
          className={`relative z-10 inline-flex items-center justify-center gap-1.5 min-w-0 max-w-full whitespace-nowrap ${
            isHolding ? palette.holdText : ''
          }`}
        >
          {isExecuting ? (
            <span className="truncate">{executingLabel ?? label}</span>
          ) : isConfirming ? (
            <>
              <span className="truncate">{confirmLabel ?? 'Confirm'}</span>
              <span
                className={`font-mono-num shrink-0 px-1 rounded ${
                  size === 'xs' ? 'text-2xs py-0' : 'text-compact py-0.5'
                } ${palette.confirmBadge} ${confirmLocked ? 'opacity-60' : 'opacity-100'}`}
              >
                {confirmRemainingSec}s
              </span>
            </>
          ) : (
            label
          )}
        </span>
      </button>
    );
  },
);
HoldConfirmButton.displayName = 'HoldConfirmButton';
