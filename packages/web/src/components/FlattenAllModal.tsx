import React, { useEffect, useRef } from 'react';
import {
  formatCentsDisplay,
  getEquityMarketSessionStatus,
  type EquityPosition,
  type OptionPosition,
} from '@better-robinhood/shared';
import { AlertTriangle, X } from 'lucide-react';
import { PRIVACY_MASK_AMOUNT, PRIVACY_MASK_QTY, usePrivacyMode } from '../state/privacyMode';
import { formatMax4EnUs, formatStrikeCompact } from '../utils/format';

export interface FlattenAllModalProps {
  open: boolean;
  optionPositions: OptionPosition[];
  equityPositions: EquityPosition[];
  isFlattening: boolean;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  serverNowMs?: number;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}

export const FlattenAllModal: React.FC<FlattenAllModalProps> = ({
  open,
  optionPositions,
  equityPositions,
  isFlattening,
  isLiveMode,
  isFrozenQuotes,
  serverNowMs,
  onCancel,
  onConfirm,
}) => {
  const privacyMode = usePrivacyMode();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => {
      if (prevFocus && typeof prevFocus.focus === 'function') {
        prevFocus.focus();
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!isFlattening) onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, isFlattening, onCancel]);

  if (!open) return null;

  const tradableOptions = optionPositions.filter((p) => p.tradable && p.quantity > 0);
  const tradableEquities = equityPositions.filter((p) => p.tradable && p.quantity > 0);
  const totalCount = tradableOptions.length + tradableEquities.length;
  const totalMvCents =
    tradableOptions.reduce((sum, p) => sum + p.marketValueCents, 0) +
    tradableEquities.reduce((sum, p) => sum + p.marketValueCents, 0);
  const hasCollateralShares = tradableEquities.some((p) => (p.collateralHeldQty ?? 0) > 0);
  const eqSession = getEquityMarketSessionStatus(serverNowMs ?? Date.now());

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isFlattening) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Confirm Flatten All Options and Stocks"
        data-testid="flatten-all-modal"
        className="w-full max-w-lg rounded-lg border border-[#D1594D]/45 bg-[#141517] shadow-2xl overflow-hidden outline-none"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.08] bg-[#D1594D]/12">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-5 h-5 text-[#E06D61] shrink-0" />
            <div>
              <h2 className="font-display font-bold text-sm text-[#E8EAEE]">
                Flatten ALL Options &amp; Stocks?
              </h2>
              <p className="text-compact text-[#F2B8B3]">
                This will cancel open working orders and liquidate EVERY tradable option and stock position.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isFlattening}
            onClick={onCancel}
            aria-label="Close modal"
            className="p-1 rounded text-[#8F95A0] hover:text-white disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 space-y-3 max-h-[60vh] overflow-y-auto text-xs">
          <div className="flex items-center justify-between px-3 py-2 rounded bg-[#181A1E] border border-white/[0.08] font-mono-num">
            <span className="text-[#9BA1AE]">
              Positions to Close:{' '}
              <strong className="text-[#E8EAEE]">
                {tradableOptions.length} option{tradableOptions.length === 1 ? '' : 's'} +{' '}
                {tradableEquities.length} stock{tradableEquities.length === 1 ? '' : 's'}
              </strong>
            </span>
            <span className="text-[#E8EAEE] font-semibold">
              {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(totalMvCents)}
            </span>
          </div>

          {tradableOptions.length > 0 && (
            <div className="space-y-1">
              <div className="text-2xs uppercase tracking-wider font-semibold text-[#8F95A0]">
                Options ({tradableOptions.length}) — closed first
              </div>
              <div className="rounded border border-white/[0.07] bg-[#111214] divide-y divide-white/[0.05]">
                {tradableOptions.map((p) => {
                  const cp = p.optionType === 'call' ? 'C' : 'P';
                  return (
                    <div
                      key={p.optionId}
                      className="px-2.5 py-1.5 flex items-center justify-between font-mono-num text-compact"
                    >
                      <span className="text-[#E8EAEE]">
                        <strong>{p.symbol}</strong> {formatStrikeCompact(p.strikeSubCents)}
                        {cp} {p.expirationDate.slice(5)}{' '}
                        <span className={p.positionType === 'short' ? 'text-[#E06D61]' : 'text-[#33B8AB]'}>
                          ({p.positionType === 'short'
                            ? `SHORT -${privacyMode ? PRIVACY_MASK_QTY : p.quantity}x`
                            : `LONG ${privacyMode ? PRIVACY_MASK_QTY : p.quantity}x`})
                        </span>
                      </span>
                      <span className="text-[#9BA1AE]">
                        {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(p.marketValueCents)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {tradableEquities.length > 0 && (
            <div className="space-y-1">
              <div className="text-2xs uppercase tracking-wider font-semibold text-[#8F95A0]">
                Stocks / ETFs ({tradableEquities.length}) — liquidated after options
              </div>
              <div className="rounded border border-white/[0.07] bg-[#111214] divide-y divide-white/[0.05]">
                {tradableEquities.map((p) => (
                  <div
                    key={`${p.accountNumber}-${p.symbol}`}
                    className="px-2.5 py-1.5 flex items-center justify-between font-mono-num text-compact"
                  >
                    <span className="text-[#E8EAEE]">
                      <strong>{p.symbol}</strong>{' '}
                      <span className="text-[#33B8AB]">
                        {privacyMode
                          ? `${PRIVACY_MASK_QTY} sh`
                          : `${formatMax4EnUs(p.quantity)} sh`}
                      </span>
                      {(p.collateralHeldQty ?? 0) > 0 && (
                        <span className="ml-1.5 text-2xs text-[#E5B869]">
                          ({privacyMode ? PRIVACY_MASK_QTY : p.collateralHeldQty} sh CC collateral)
                        </span>
                      )}
                    </span>
                    <span className="text-[#9BA1AE]">
                      {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(p.marketValueCents)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {hasCollateralShares && (
            <div className="px-3 py-2 rounded bg-[#D4A14B]/12 border border-[#D4A14B]/35 text-compact text-[#F5D693]">
              Short options are flattened first to release covered-call share collateral before selling shares.
            </div>
          )}

          {tradableEquities.length > 0 && !eqSession.isRegularHours && (
            <div className="px-3 py-2 rounded bg-[#D4A14B]/12 border border-[#D4A14B]/35 text-compact text-[#F5D693]">
              Outside Regular Market Hours ({eqSession.label}): whole shares exit via aggressive touch Limit orders; fractional share remainders cannot be sold until 9:30 ET.
            </div>
          )}

          {(!isLiveMode || isFrozenQuotes) && (
            <div className="px-3 py-2 rounded bg-[#3B1E1C] border border-[#D1594D]/40 text-compact text-[#F2BCB6]">
              {!isLiveMode
                ? 'READ-ONLY mode active — enable LIVE routing before flattening.'
                : 'Quotes are FROZEN — refresh telemetry before flattening.'}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-white/[0.08] bg-[#111214]">
          <button
            type="button"
            disabled={isFlattening}
            onClick={onCancel}
            className="px-3 py-1.5 rounded border border-white/[0.12] bg-[#181A1E] text-xs font-semibold text-[#D1D5DB] hover:bg-[#202328] disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isFlattening || totalCount === 0 || !isLiveMode || isFrozenQuotes}
            title={
              !isLiveMode
                ? 'Enable LIVE mode to flatten positions'
                : isFrozenQuotes
                  ? 'Quotes are frozen — refresh telemetry first'
                  : undefined
            }
            data-testid="confirm-flatten-all-btn"
            onClick={() => void onConfirm()}
            className="px-4 py-1.5 rounded bg-[#D1594D] hover:bg-[#DE6E62] text-white font-display font-bold text-xs disabled:opacity-40"
          >
            {isFlattening
              ? 'Flattening All…'
              : `Confirm Flatten All (${tradableOptions.length} Opt + ${tradableEquities.length} Stock)`}
          </button>
        </div>
      </div>
    </div>
  );
};
