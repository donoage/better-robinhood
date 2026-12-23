import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  computeDte,
  computeMidSubCents,
  formatCentsDisplay,
  resolveIndexQuoteSymbol,
  roundToTick,
  SUBCENTS_PER_DOLLAR,
  type ChainSnapshot,
  type OptionContractQuote,
  type OptionPosition,
} from '@better-robinhood/shared';
import { ArrowRight, RefreshCw, Repeat, X } from 'lucide-react';
import { cockpitApi } from '../api/client';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import {
  PRIVACY_MASK_AMOUNT,
  PRIVACY_MASK_QTY,
  redactSensitiveMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import {
  formatContractLabel,
  formatDteBadge,
  formatExpNumeric,
  formatStrikeCompact,
  formatSubCentsPlain,
} from '../utils/format';
import { HoldConfirmButton } from './HoldConfirmButton';
import { TickerLogo } from './TickerLogo';

export interface RollPositionModalProps {
  position: OptionPosition;
  safetyMode: ExecutionSafetyMode;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  isAccountTradable: boolean;
  isContractLocked?: boolean;
  onStageTargetInTicket: (target: OptionContractQuote, sourcePos: OptionPosition) => void;
  onFlattenAndStageRoll: (
    sourcePos: OptionPosition,
    target: OptionContractQuote,
  ) => Promise<boolean>;
  onClose: () => void;
}

function getEffectiveMid(q: OptionContractQuote): number {
  if (q.bidSubCents <= 0 && q.askSubCents <= 0) {
    return q.markSubCents > 0 ? roundToTick(q.markSubCents, q.minTicks, 'nearest') : 0;
  }
  return computeMidSubCents(q.bidSubCents, q.askSubCents, q.minTicks, undefined, q.markSubCents);
}

export const RollPositionModal: React.FC<RollPositionModalProps> = ({
  position,
  safetyMode,
  isLiveMode,
  isFrozenQuotes,
  isAccountTradable,
  isContractLocked = false,
  onStageTargetInTicket,
  onFlattenAndStageRoll,
  onClose,
}) => {
  const privacyMode = usePrivacyMode();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const expScrollRef = useRef<HTMLDivElement | null>(null);
  const strikeRowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lastScrolledExpRef = useRef<string>('');
  const fetchAbortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef<number>(0);
  const executingRef = useRef<boolean>(false);
  const [chain, setChain] = useState<ChainSnapshot | null>(null);
  const [selectedExp, setSelectedExp] = useState<string>('');
  const [selectedTargetId, setSelectedTargetId] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [executing, setExecuting] = useState<boolean>(false);

  const isShort = position.positionType === 'short';
  const currentLabel = formatContractLabel(position);
  const currentMidSubCents = useMemo(() => {
    if (position.bidSubCents <= 0 && position.askSubCents <= 0) {
      return position.markSubCents > 0
        ? roundToTick(position.markSubCents, position.minTicks, 'nearest')
        : 0;
    }
    return computeMidSubCents(
      position.bidSubCents,
      position.askSubCents,
      position.minTicks,
      undefined,
      position.markSubCents,
    );
  }, [position.bidSubCents, position.askSubCents, position.minTicks, position.markSubCents]);

  useEffect(() => {
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => dialogRef.current?.focus());
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!executingRef.current) onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown, true);
      if (prevFocus && document.contains(prevFocus)) prevFocus.focus();
    };
  }, []);

  // Convert vertical mouse wheel over the horizontal expiration strip into smooth horizontal scroll
  useEffect(() => {
    const el = expScrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
        if (e.cancelable) e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const loadExpirationChain = async (expOverride?: string) => {
    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const snap = await cockpitApi.selectChain(
        {
          symbol: position.symbol,
          expiration: expOverride || undefined,
          minExpirationAfter: expOverride ? undefined : position.expirationDate,
          strikeRadius: 12,
          previewOnly: true,
        },
        controller.signal,
      );
      if (controller.signal.aborted || seq !== reqSeqRef.current) return;
      if (
        !snap ||
        resolveIndexQuoteSymbol(snap.symbol) !== resolveIndexQuoteSymbol(position.symbol) ||
        (expOverride && snap.selectedExpiration !== expOverride)
      ) {
        setErrorMsg(`Unable to load option chain for ${position.symbol}.`);
        setLoading(false);
        return;
      }
      setChain(snap);
      setSelectedExp(snap.selectedExpiration);
      setLoading(false);
    } catch (err) {
      if (controller.signal.aborted || seq !== reqSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load roll candidates');
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadExpirationChain(undefined);
    return () => {
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [position.symbol, position.expirationDate]);

  const candidateContracts = useMemo(() => {
    if (!chain) return [];
    const list: OptionContractQuote[] = [];
    for (const row of chain.strikes) {
      const q = position.optionType === 'call' ? row.call : row.put;
      if (q && q.optionId !== position.optionId) {
        list.push(q);
      }
    }
    return list.sort((a, b) => a.strikeSubCents - b.strikeSubCents);
  }, [chain, position.optionType, position.optionId]);

  // Default to the strike closest to the current position's strike whenever expiration changes
  useEffect(() => {
    if (candidateContracts.length === 0) {
      setSelectedTargetId('');
      return;
    }
    if (candidateContracts.some((c) => c.optionId === selectedTargetId)) return;
    let closest = candidateContracts[0]!;
    let bestDist = Math.abs(closest.strikeSubCents - position.strikeSubCents);
    for (const c of candidateContracts) {
      const dist = Math.abs(c.strikeSubCents - position.strikeSubCents);
      if (dist < bestDist) {
        closest = c;
        bestDist = dist;
      }
    }
    setSelectedTargetId(closest.optionId);
  }, [candidateContracts, position.strikeSubCents, selectedTargetId]);

  // Center-scroll the selected strike row on open and whenever target expiration changes
  useEffect(() => {
    if (!selectedTargetId || !selectedExp) return;
    if (lastScrolledExpRef.current === selectedExp) return;
    const rowEl = strikeRowRefs.current.get(selectedTargetId);
    if (!rowEl) return;
    lastScrolledExpRef.current = selectedExp;
    const frame = requestAnimationFrame(() => {
      rowEl.scrollIntoView({ block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedTargetId, selectedExp, candidateContracts]);

  const selectedTarget = useMemo(
    () => candidateContracts.find((c) => c.optionId === selectedTargetId) ?? null,
    [candidateContracts, selectedTargetId],
  );

  const targetMidSubCents = selectedTarget ? getEffectiveMid(selectedTarget) : 0;
  // Positive netCashFlowSubCents = Net Credit; negative = Net Debit
  // Long roll: Sell current (+currentMid), Buy target (-targetMid) => currentMid - targetMid
  // Short roll: Buy current (-currentMid), Sell target (+targetMid) => targetMid - currentMid
  const netPerShareSubCents =
    selectedTarget && currentMidSubCents > 0 && targetMidSubCents > 0
      ? isShort
        ? targetMidSubCents - currentMidSubCents
        : currentMidSubCents - targetMidSubCents
      : null;
  const totalNetCents =
    netPerShareSubCents !== null
      ? Math.round((netPerShareSubCents * position.quantity * position.multiplier) / 100)
      : null;

  // Natural (marketable) net roll:
  // Long roll: Sell current at bid (+position.bidSubCents), Buy target at ask (-selectedTarget.askSubCents)
  // Short roll: Buy current at ask (-position.askSubCents), Sell target at bid (+selectedTarget.bidSubCents)
  const naturalNetPerShareSubCents = useMemo(() => {
    if (!selectedTarget) return null;
    if (isShort) {
      if (selectedTarget.bidSubCents > 0 && position.askSubCents > 0) {
        return selectedTarget.bidSubCents - position.askSubCents;
      }
      return null;
    }
    if (position.bidSubCents > 0 && selectedTarget.askSubCents > 0) {
      return position.bidSubCents - selectedTarget.askSubCents;
    }
    return null;
  }, [selectedTarget, isShort, position.bidSubCents, position.askSubCents]);
  const naturalTotalNetCents =
    naturalNetPerShareSubCents !== null
      ? Math.round((naturalNetPerShareSubCents * position.quantity * position.multiplier) / 100)
      : null;

  const expirations = useMemo(() => {
    if (!chain) return [];
    const later = chain.expirations.filter((e) => e >= position.expirationDate);
    return later.length > 0 ? later : chain.expirations;
  }, [chain, position.expirationDate]);

  const canExecuteLiveRoll =
    Boolean(selectedTarget) &&
    isLiveMode &&
    isAccountTradable &&
    position.tradable &&
    !isFrozenQuotes &&
    !isContractLocked &&
    !executing;

  const handleCloseAndStage = async () => {
    if (!selectedTarget || !canExecuteLiveRoll || executingRef.current) return;
    executingRef.current = true;
    setExecuting(true);
    setErrorMsg(null);
    try {
      const ok = await onFlattenAndStageRoll(position, selectedTarget);
      if (ok) {
        onCloseRef.current();
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to close current leg and stage roll',
      );
    } finally {
      executingRef.current = false;
      setExecuting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`Roll ${currentLabel}`}
        className="animate-mode-pop w-full max-w-[540px] max-h-[88vh] flex flex-col rounded-[6px] cockpit-elevated border border-white/[0.11] overflow-hidden focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="shrink-0 px-4 py-3 border-b border-white/[0.075] bg-[#181A1E] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Repeat className="w-4 h-4 text-[#26A69A] shrink-0" />
            <TickerLogo symbol={position.symbol} size={16} />
            <h2 className="font-display font-bold text-sm text-[#E8EAEE] truncate">
              Roll {currentLabel}
            </h2>
            <span
              className={`px-1.5 py-0.5 rounded-[4px] border font-mono-num text-compact font-semibold shrink-0 ${
                isShort
                  ? 'bg-[#3B1E1C] border-[#D1594D]/40 text-[#F2BCB6]'
                  : 'bg-[#163834] border-[#26A69A]/40 text-[#A7E6DF]'
              }`}
            >
              {isShort ? 'SHORT' : 'LONG'} {privacyMode ? PRIVACY_MASK_QTY : position.quantity}×
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close roll modal"
            className="p-1.5 rounded-[4px] hover:bg-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll p-4 space-y-3.5 text-xs bg-[#141517]">
          {/* Target Expiration Picker */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-compact uppercase tracking-wider font-semibold text-[#858C98]">
                Target Expiration
              </span>
              <button
                type="button"
                disabled={loading}
                onClick={() => void loadExpirationChain(selectedExp || undefined)}
                className="text-compact font-mono-num text-[#9BA1AE] hover:text-[#E8EAEE] inline-flex items-center gap-1 disabled:opacity-40"
              >
                <RefreshCw className={`w-3 h-3 ${loading ? 'motion-safe:animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>
            <div
              ref={expScrollRef}
              className="flex items-center gap-1 overflow-x-auto cockpit-scroll pb-1"
            >
              {expirations.map((exp) => {
                const active = exp === selectedExp;
                const dte = computeDte(exp, Date.now());
                const isSameExp = exp === position.expirationDate;
                return (
                  <button
                    key={exp}
                    type="button"
                    disabled={loading}
                    onClick={() => void loadExpirationChain(exp)}
                    className={`h-6 px-2 shrink-0 whitespace-nowrap rounded-[4px] border font-mono-num text-compact transition-colors ${
                      active
                        ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517] font-bold'
                        : 'bg-[#181A1E] border-white/[0.08] text-[#9BA1AE] hover:text-[#E8EAEE] hover:border-white/[0.16]'
                    }`}
                  >
                    {formatExpNumeric(exp)} · {formatDteBadge(dte)}
                    {isSameExp ? ' (cur)' : ''}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Target Strike Picker */}
          <div className="space-y-1.5">
            <div className="text-compact uppercase tracking-wider font-semibold text-[#858C98]">
              Target Strike ({position.optionType === 'call' ? 'Calls' : 'Puts'})
            </div>
            {errorMsg && (
              <div
                role="alert"
                className="rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/40 px-3 py-2 text-data text-[#F2BCB6]"
              >
                {privacyMode ? redactSensitiveMessage(errorMsg) : errorMsg}
              </div>
            )}
            {loading && candidateContracts.length === 0 ? (
              <div className="py-6 text-center font-mono-num text-data text-[#646A75]">
                Loading roll strikes…
              </div>
            ) : candidateContracts.length === 0 ? (
              !errorMsg && (
                <div className="py-6 text-center font-mono-num text-data text-[#646A75]">
                  No alternative {position.optionType} strikes available for this expiration.
                </div>
              )
            ) : (
              <div className="max-h-[190px] overflow-y-auto cockpit-scroll rounded-[6px] border border-white/[0.08] divide-y divide-white/[0.05] bg-[#181A1E]/70">
                {candidateContracts.map((q) => {
                  const isSelected = q.optionId === selectedTargetId;
                  const mid = getEffectiveMid(q);
                  const strikeDiff = (q.strikeSubCents - position.strikeSubCents) / SUBCENTS_PER_DOLLAR;
                  const diffLabel =
                    strikeDiff === 0
                      ? 'Same'
                      : `${strikeDiff > 0 ? '+' : ''}${Number.isInteger(strikeDiff) ? strikeDiff : strikeDiff.toFixed(1)}`;
                  return (
                    <button
                      key={q.optionId}
                      ref={(el) => {
                        if (el) strikeRowRefs.current.set(q.optionId, el);
                        else strikeRowRefs.current.delete(q.optionId);
                      }}
                      type="button"
                      onClick={() => setSelectedTargetId(q.optionId)}
                      className={`w-full px-3 py-1.5 flex items-center justify-between gap-2 font-mono-num text-data transition-colors ${
                        isSelected
                          ? 'bg-[#26A69A]/18 text-[#E8EAEE]'
                          : 'hover:bg-white/[0.04] text-[#C4C9D4]'
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <strong className="text-[#E8EAEE]">
                          ${formatStrikeCompact(q.strikeSubCents)}
                          {q.optionType === 'call' ? 'C' : 'P'}
                        </strong>
                        <span className="text-2xs px-1 py-px rounded bg-white/[0.06] text-[#9BA1AE]">
                          {diffLabel}
                        </span>
                        {q.delta != null && Number.isFinite(q.delta) && (
                          <span className="text-2xs text-[#7A8190]">Δ {q.delta.toFixed(2)}</span>
                        )}
                      </span>
                      <span className="flex items-center gap-2 tabular-nums">
                        <span className="text-[#33B8AB]">
                          {q.bidSubCents > 0 ? formatSubCentsPlain(q.bidSubCents) : '—'}
                        </span>
                        <span className="text-[#5E6472]">/</span>
                        <span className="text-[#DE6E62]">
                          {q.askSubCents > 0 ? formatSubCentsPlain(q.askSubCents) : '—'}
                        </span>
                        <span className="text-[#E8EAEE] font-semibold min-w-[44px] text-right">
                          {mid > 0 ? `$${formatSubCentsPlain(mid)}` : '—'}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Net Roll Preview */}
          {selectedTarget && (
            <div className="rounded-[6px] bg-[#181A1E] border border-white/[0.08] p-3 space-y-2 font-mono-num">
              <div className="flex items-center justify-between gap-2 text-data">
                <span className="text-[#C4C9D4] truncate">
                  {isShort ? 'BTC' : 'STC'} {currentLabel}
                </span>
                <ArrowRight className="w-3.5 h-3.5 text-[#26A69A] shrink-0" />
                <span className="text-[#E8EAEE] font-semibold truncate">
                  {isShort ? 'STO' : 'BTO'} {formatContractLabel(selectedTarget)}
                </span>
              </div>
              <div className="space-y-1 pt-1 border-t border-white/[0.06]">
                <div className="flex items-center justify-between text-compact">
                  <span className="text-[#858C98]">Est. Net Roll (Mid)</span>
                  {netPerShareSubCents !== null && totalNetCents !== null ? (
                    <span
                      className={`font-bold ${
                        netPerShareSubCents >= 0 ? 'text-[#33B8AB]' : 'text-[#E6C27D]'
                      }`}
                    >
                      {netPerShareSubCents >= 0 ? 'Credit' : 'Debit'} $
                      {formatSubCentsPlain(Math.abs(netPerShareSubCents))}/sh ·{' '}
                      {privacyMode
                        ? PRIVACY_MASK_AMOUNT
                        : `${totalNetCents >= 0 ? '+' : '-'}${formatCentsDisplay(Math.abs(totalNetCents))}`}
                    </span>
                  ) : (
                    <span className="text-[#858C98]">—</span>
                  )}
                </div>
                <div className="flex items-center justify-between text-compact">
                  <span className="text-[#7A8190]">Est. Net Roll (Natural)</span>
                  {naturalNetPerShareSubCents !== null && naturalTotalNetCents !== null ? (
                    <span
                      className={`font-semibold ${
                        naturalNetPerShareSubCents >= 0 ? 'text-[#33B8AB]/85' : 'text-[#E6C27D]/85'
                      }`}
                    >
                      {naturalNetPerShareSubCents >= 0 ? 'Credit' : 'Debit'} $
                      {formatSubCentsPlain(Math.abs(naturalNetPerShareSubCents))}/sh ·{' '}
                      {privacyMode
                        ? PRIVACY_MASK_AMOUNT
                        : `${naturalTotalNetCents >= 0 ? '+' : '-'}${formatCentsDisplay(Math.abs(naturalTotalNetCents))}`}
                    </span>
                  ) : (
                    <span className="text-[#646A75]">—</span>
                  )}
                </div>
              </div>
              <p className="font-sans text-2xs text-[#7A8190] leading-snug">
                Robinhood MCP routes single-leg orders sequentially: closing your current leg first
                (cancelling working orders &amp; triggers) and loading the target leg into Quick
                Ticket for immediate confirmation.
              </p>
            </div>
          )}

          {/* Action Footer */}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-[4px] border border-white/[0.11] text-[#8F95A0] hover:bg-white/[0.06] hover:text-[#E8EAEE] transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!selectedTarget || executing}
              onClick={() => {
                if (!selectedTarget) return;
                onStageTargetInTicket(selectedTarget, position);
                onClose();
              }}
              className="px-3 py-1.5 rounded-[4px] border border-white/[0.14] bg-[#1E2025] hover:bg-[#262930] text-[#E8EAEE] font-display font-semibold transition-colors disabled:opacity-40"
            >
              Stage Target Only
            </button>
            <HoldConfirmButton
              key={`${position.accountNumber}:${position.optionId}:${selectedTarget?.optionId ?? ''}`}
              mode={safetyMode}
              tone="emerald"
              size="md"
              requireHoldEvenWhenOneClick={true}
              holdDurationMs={220}
              disabled={!canExecuteLiveRoll}
              disabledTitle={
                !isAccountTradable || !position.tradable
                  ? 'Switch to Agentic account to route live roll'
                  : !isLiveMode
                    ? 'Enable LIVE mode to close current leg automatically'
                    : isFrozenQuotes
                      ? 'Quotes are frozen — refresh first'
                      : isContractLocked
                        ? 'Contract has an in-flight order or flatten'
                        : 'Select a target roll contract first'
              }
              idleTitle="Flatten current leg & load target roll contract into Quick Ticket"
              label="Close Current & Stage Roll →"
              confirmLabel="Confirm Close & Stage"
              executingLabel="Closing Leg…"
              onExecute={() => handleCloseAndStage()}
              className="font-display font-bold"
            />
          </div>
        </div>
      </div>
    </div>
  );
};
