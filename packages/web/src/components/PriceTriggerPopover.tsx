import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  computeDte,
  getMarketSessionStatus,
  parseDecimalToSubCents,
  resolveIndexQuoteSymbol,
  SUBCENTS_PER_DOLLAR,
  type CreatePriceTriggerRequest,
  type OptionPosition,
  type PriceTrigger,
  type TriggerCondition,
  type TriggerExitStyle,
} from '@better-robinhood/shared';
import { AlertTriangle, Crosshair, ShieldAlert, Trash2, X, Zap } from 'lucide-react';
import { formatContractLabel } from '../utils/format';
import { TickerLogo } from './TickerLogo';

export interface PriceTriggerPopoverProps {
  position: OptionPosition;
  underlyingPriceSubCents: number | null;
  existingTriggers: PriceTrigger[];
  isLiveMode: boolean;
  initialTargetSubCents?: number | null;
  onCreateTrigger: (req: CreatePriceTriggerRequest) => Promise<void>;
  onCancelTrigger: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
  onClose: () => void;
}

type TriggerMode = 'oco' | 'single';

const PCT_PRESETS = [0.5, 1, 2] as const;
const INDEX_OPTION_SYMBOLS = new Set<string>([
  'SPX',
  'SPXW',
  'XSP',
  'NDX',
  'NDXP',
  'RUT',
  'RUTW',
  'VIX',
  'VIXW',
  'DJX',
  'OEX',
  'XEO',
  'MRUT',
]);

function subCentsToInput(sc: number): string {
  return (sc / SUBCENTS_PER_DOLLAR).toFixed(2);
}

function safeParsePrice(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const sc = parseDecimalToSubCents(trimmed);
    return sc > 0 ? sc : null;
  } catch {
    return null;
  }
}

function formatPctAway(targetSubCents: number | null, spotSubCents: number | null): string | null {
  if (!targetSubCents || !spotSubCents || spotSubCents <= 0) return null;
  const pct = ((targetSubCents - spotSubCents) / spotSubCents) * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(2)}%`;
}

export const PriceTriggerPopover: React.FC<PriceTriggerPopoverProps> = ({
  position,
  underlyingPriceSubCents,
  existingTriggers,
  isLiveMode,
  initialTargetSubCents = null,
  onCreateTrigger,
  onCancelTrigger,
  onClose,
}) => {
  // Long Call or Short Put profits when underlying rises (bullish);
  // Long Put or Short Call profits when underlying falls (bearish).
  const bullishExposure =
    (position.positionType === 'long' && position.optionType === 'call') ||
    (position.positionType === 'short' && position.optionType === 'put');

  const tpCondition: TriggerCondition = bullishExposure ? 'GTE' : 'LTE';
  const slCondition: TriggerCondition = bullishExposure ? 'LTE' : 'GTE';

  const spotDollars =
    underlyingPriceSubCents && underlyingPriceSubCents > 0
      ? underlyingPriceSubCents / SUBCENTS_PER_DOLLAR
      : null;

  const hasPickedTarget = Boolean(initialTargetSubCents && initialTargetSubCents > 0);
  const pickedCondition: TriggerCondition =
    hasPickedTarget && underlyingPriceSubCents && underlyingPriceSubCents > 0
      ? initialTargetSubCents! >= underlyingPriceSubCents
        ? 'GTE'
        : 'LTE'
      : tpCondition;

  const [triggerMode, setTriggerMode] = useState<TriggerMode>(hasPickedTarget ? 'single' : 'oco');
  const [singleCondition, setSingleCondition] = useState<TriggerCondition>(pickedCondition);
  const [singleTargetStr, setSingleTargetStr] = useState<string>(() => {
    if (hasPickedTarget) {
      return subCentsToInput(initialTargetSubCents!);
    }
    if (!spotDollars) return '';
    const mult = tpCondition === 'GTE' ? 1.01 : 0.99;
    return (spotDollars * mult).toFixed(2);
  });
  const [tpStr, setTpStr] = useState<string>(() => {
    if (!spotDollars) return '';
    const mult = bullishExposure ? 1.01 : 0.99;
    return (spotDollars * mult).toFixed(2);
  });
  const [slStr, setSlStr] = useState<string>(() => {
    if (!spotDollars) return '';
    const mult = bullishExposure ? 0.99 : 1.01;
    return (spotDollars * mult).toFixed(2);
  });
  const [exitPercent, setExitPercent] = useState<50 | 100>(100);
  const [exitStyle, setExitStyle] = useState<TriggerExitStyle>('SMART');
  const [confirmTicks, setConfirmTicks] = useState<1 | 2>(1);
  const [submitting, setSubmitting] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const underlyingQuoteSymbol = resolveIndexQuoteSymbol(position.symbol);
  const isIndexOption = INDEX_OPTION_SYMBOLS.has(position.symbol.trim().toUpperCase());
  const marketHoursInfo = useMemo(() => {
    const nowMs = Date.now();
    const dte = computeDte(position.expirationDate, nowMs);
    const session = getMarketSessionStatus(
      nowMs,
      position.symbol,
      position.expirationDate,
      position.settleOnOpen,
    );
    return {
      isClosed: session.state === 'CLOSED',
      sessionLabel: session.label,
      is0DtePmIndex: isIndexOption && dte === 0 && position.settleOnOpen !== true,
    };
  }, [position.symbol, position.expirationDate, position.settleOnOpen, isIndexOption]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (prevFocus && document.contains(prevFocus)) {
        prevFocus.focus();
      }
    };
  }, []);

  const contractLabel = formatContractLabel({
    symbol: position.symbol,
    strikeSubCents: position.strikeSubCents,
    optionType: position.optionType,
    expirationDate: position.expirationDate,
  });

  const armedTriggers = useMemo(
    () =>
      existingTriggers.filter(
        (t) =>
          t.accountNumber === position.accountNumber &&
          t.optionId === position.optionId &&
          (t.status === 'ARMED' || t.status === 'TRIGGERED'),
      ),
    [existingTriggers, position.accountNumber, position.optionId],
  );

  const tpSubCents = safeParsePrice(tpStr);
  const slSubCents = safeParsePrice(slStr);
  const singleSubCents = safeParsePrice(singleTargetStr);

  // Detect invalid/malformed inputs, inverted OCO stop/target ordering, and already-breached levels
  const validationWarning = useMemo(() => {
    if (triggerMode === 'single') {
      if (singleTargetStr.trim().length > 0 && singleSubCents === null) {
        return `Enter a valid positive ${underlyingQuoteSymbol} target price.`;
      }
      if (!singleSubCents || !underlyingPriceSubCents || underlyingPriceSubCents <= 0) return null;
      const breached =
        (singleCondition === 'GTE' && underlyingPriceSubCents >= singleSubCents) ||
        (singleCondition === 'LTE' && underlyingPriceSubCents <= singleSubCents);
      return breached
        ? `Target (${underlyingQuoteSymbol} ${singleCondition === 'GTE' ? '≥' : '≤'} $${subCentsToInput(singleSubCents)}) is already crossed at spot $${subCentsToInput(underlyingPriceSubCents)}.`
        : null;
    }

    if (tpStr.trim().length > 0 && tpSubCents === null) {
      return `Enter a valid positive ${underlyingQuoteSymbol} Take Profit price (or leave blank).`;
    }
    if (slStr.trim().length > 0 && slSubCents === null) {
      return `Enter a valid positive ${underlyingQuoteSymbol} Stop Loss price (or leave blank).`;
    }

    if (tpSubCents !== null && slSubCents !== null) {
      if (bullishExposure && tpSubCents <= slSubCents) {
        return `Invalid bullish OCO bracket: Take Profit ($${subCentsToInput(tpSubCents)}) must be above Stop Loss ($${subCentsToInput(slSubCents)}).`;
      }
      if (!bullishExposure && tpSubCents >= slSubCents) {
        return `Invalid bearish OCO bracket: Take Profit ($${subCentsToInput(tpSubCents)}) must be below Stop Loss ($${subCentsToInput(slSubCents)}).`;
      }
    }

    if (!underlyingPriceSubCents || underlyingPriceSubCents <= 0) return null;
    if (tpSubCents) {
      const breached =
        (tpCondition === 'GTE' && underlyingPriceSubCents >= tpSubCents) ||
        (tpCondition === 'LTE' && underlyingPriceSubCents <= tpSubCents);
      if (breached) {
        return `Take Profit (${underlyingQuoteSymbol} ${tpCondition === 'GTE' ? '≥' : '≤'} $${subCentsToInput(tpSubCents)}) is already met at spot $${subCentsToInput(underlyingPriceSubCents)}.`;
      }
    }
    if (slSubCents) {
      const breached =
        (slCondition === 'GTE' && underlyingPriceSubCents >= slSubCents) ||
        (slCondition === 'LTE' && underlyingPriceSubCents <= slSubCents);
      if (breached) {
        return `Stop Loss (${underlyingQuoteSymbol} ${slCondition === 'GTE' ? '≥' : '≤'} $${subCentsToInput(slSubCents)}) is already met at spot $${subCentsToInput(underlyingPriceSubCents)}.`;
      }
    }
    return null;
  }, [
    underlyingPriceSubCents,
    underlyingQuoteSymbol,
    triggerMode,
    singleTargetStr,
    singleSubCents,
    singleCondition,
    tpStr,
    slStr,
    tpSubCents,
    slSubCents,
    tpCondition,
    slCondition,
    bullishExposure,
  ]);

  const applyPreset = (target: 'tp' | 'sl' | 'single', pctMagnitude: number) => {
    if (!spotDollars) return;
    if (target === 'tp') {
      const signed = bullishExposure ? pctMagnitude : -pctMagnitude;
      setTpStr((spotDollars * (1 + signed / 100)).toFixed(2));
    } else if (target === 'sl') {
      const signed = bullishExposure ? -pctMagnitude : pctMagnitude;
      setSlStr((spotDollars * (1 + signed / 100)).toFixed(2));
    } else {
      const signed = singleCondition === 'GTE' ? pctMagnitude : -pctMagnitude;
      setSingleTargetStr((spotDollars * (1 + signed / 100)).toFixed(2));
    }
    setErrorMsg(null);
  };

  const canSubmit =
    position.tradable &&
    !submitting &&
    !validationWarning &&
    (triggerMode === 'single' ? singleSubCents !== null : tpSubCents !== null || slSubCents !== null);

  const handleArm = async () => {
    setErrorMsg(null);
    if (!position.tradable) {
      setErrorMsg('Read-only position cannot arm automated exit triggers.');
      return;
    }

    const req: CreatePriceTriggerRequest =
      triggerMode === 'single'
        ? {
            accountNumber: position.accountNumber,
            optionId: position.optionId,
            exitPercent,
            exitStyle,
            confirmTicks,
            condition: singleCondition,
            targetUnderlyingSubCents: singleSubCents,
            allowImmediateTrigger: false,
          }
        : {
            accountNumber: position.accountNumber,
            optionId: position.optionId,
            exitPercent,
            exitStyle,
            confirmTicks,
            takeProfitUnderlyingSubCents: tpSubCents,
            takeProfitCondition: tpSubCents ? tpCondition : undefined,
            stopLossUnderlyingSubCents: slSubCents,
            stopLossCondition: slSubCents ? slCondition : undefined,
            allowImmediateTrigger: false,
          };

    setSubmitting(true);
    try {
      await onCreateTrigger(req);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to arm underlying price trigger');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async (triggerId: string, cancelGroup = false) => {
    setErrorMsg(null);
    setCancellingId(triggerId);
    try {
      await onCancelTrigger(triggerId, cancelGroup);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to disarm trigger');
    } finally {
      setCancellingId(null);
    }
  };

  const exitQtyPreview = Math.max(1, Math.round((position.quantity * exitPercent) / 100));

  const modal = (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="animate-mode-pop w-full max-w-[444px] rounded-[6px] bg-[#141517] border border-white/[0.09] shadow-2xl overflow-hidden text-xs"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Underlying price triggers for ${contractLabel}`}
      >
        {/* Header */}
        <div className="px-4 py-3.5 border-b border-white/[0.075] bg-[#181A1E] flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Crosshair className="w-4 h-4 text-[#D4A14B] shrink-0" />
              <TickerLogo symbol={position.symbol} size={16} />
              <span className="font-display font-bold text-sm text-[#E8EAEE] truncate">
                {contractLabel}
              </span>
              <span
                className={`text-compact font-mono-num font-semibold px-1.5 py-0.5 rounded-[4px] border shrink-0 ${
                  position.positionType === 'short'
                    ? 'bg-[#3B1E1C] border-[#D1594D]/40 text-[#F2BCB6]'
                    : 'bg-[#163834] border-[#26A69A]/40 text-[#A7E6DF]'
                }`}
              >
                {position.positionType === 'short' ? 'SHORT' : 'LONG'} {position.quantity}×
              </span>
              {hasPickedTarget && (
                <span className="text-compact font-mono-num font-semibold px-1.5 py-0.5 rounded-[4px] bg-white/[0.09] border border-white/[0.14] text-[#E8EAEE] shrink-0">
                  From Chart
                </span>
              )}
            </div>
            <div className="mt-1 flex items-center gap-2 text-data font-mono-num">
              <span className="text-[#9AA1AC]">
                Spot:{' '}
                <strong className="text-[#E8EAEE]">
                  {underlyingQuoteSymbol} {spotDollars !== null ? `$${spotDollars.toFixed(2)}` : '—'}
                </strong>
              </span>
              <span className="text-[#686F7B]">·</span>
              <span className={bullishExposure ? 'text-[#33B8AB]' : 'text-[#DE6E62]'}>
                {bullishExposure ? 'Bullish Δ (TP ≥ / SL ≤)' : 'Bearish Δ (TP ≤ / SL ≥)'}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-[4px] hover:bg-white/[0.07] text-[#9AA1AC] hover:text-[#E8EAEE] shrink-0 transition-colors"
            aria-label="Close price trigger dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3.5 max-h-[82vh] overflow-y-auto cockpit-scroll">
          {!isLiveMode && (
            <div className="rounded-[4px] bg-[#352814]/80 border border-[#D4A14B]/35 px-3 py-2 flex items-start gap-2 text-data text-[#E8C684]">
              <AlertTriangle className="w-3.5 h-3.5 text-[#D4A14B] shrink-0 mt-0.5" />
              <span>
                Cockpit is in <strong className="text-[#E8EAEE]">READ-ONLY</strong>. You can arm levels
                now, but execution requires switching to <strong className="text-[#E8EAEE]">LIVE</strong>{' '}
                before a trigger fires.
              </span>
            </div>
          )}

          {!position.tradable && (
            <div className="rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/40 px-3 py-2 flex items-start gap-2 text-data text-[#F2BCB6]">
              <ShieldAlert className="w-3.5 h-3.5 text-[#DE6E62] shrink-0 mt-0.5" />
              <span>Primary account position is read-only and cannot arm automated exits.</span>
            </div>
          )}

          {(marketHoursInfo.isClosed || marketHoursInfo.is0DtePmIndex) && (
            <div className="rounded-[4px] bg-[#181A1E] border border-white/[0.075] px-3 py-2 space-y-1 text-data text-[#9AA1AC]">
              {marketHoursInfo.isClosed && (
                <div>
                  Options market closed (<strong className="text-[#E8EAEE]">{marketHoursInfo.sessionLabel}</strong>) — triggers fire only during regular option trading hours.
                </div>
              )}
              {marketHoursInfo.is0DtePmIndex && (
                <div className="text-[#E8C684]">
                  0DTE {position.symbol} index options stop trading at <strong className="text-[#E8EAEE]">4:00 PM ET</strong> (not 4:15 PM ET) — triggers will not execute after 4:00 PM ET.
                </div>
              )}
            </div>
          )}

          {/* Mode Toggle: OCO Bracket vs Single Trigger */}
          <div className="grid grid-cols-2 gap-1 p-1 rounded-[4px] bg-[#181A1E] border border-white/[0.075]">
            <button
              type="button"
              onClick={() => {
                setTriggerMode('oco');
                setErrorMsg(null);
              }}
              className={`py-1.5 rounded-[4px] font-medium transition-colors ${
                triggerMode === 'oco'
                  ? 'bg-[#E8EAEE] text-[#141517] font-semibold'
                  : 'text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
              }`}
            >
              OCO Bracket (TP + SL)
            </button>
            <button
              type="button"
              onClick={() => {
                setTriggerMode('single');
                setErrorMsg(null);
              }}
              className={`py-1.5 rounded-[4px] font-medium transition-colors ${
                triggerMode === 'single'
                  ? 'bg-[#E8EAEE] text-[#141517] font-semibold'
                  : 'text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
              }`}
            >
              Single Price Trigger
            </button>
          </div>

          {/* Price Inputs & Directional Quick Presets */}
          {triggerMode === 'oco' ? (
            <div className="space-y-3">
              {/* Take Profit Input */}
              <div className="rounded-[4px] bg-[#181A1E] border border-[#26A69A]/30 p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-data font-semibold text-[#33B8AB]">
                    Take Profit ({underlyingQuoteSymbol} {tpCondition === 'GTE' ? '≥' : '≤'})
                  </span>
                  <div className="flex items-center gap-1">
                    {PCT_PRESETS.map((pct) => (
                      <button
                        key={`tp-${pct}`}
                        type="button"
                        disabled={!spotDollars}
                        onClick={() => applyPreset('tp', pct)}
                        className="px-1.5 py-0.5 rounded-[4px] bg-[#163834] border border-[#26A69A]/35 text-[#A7E6DF] hover:bg-[#1D4943] font-mono-num text-compact transition-colors disabled:opacity-40"
                      >
                        {bullishExposure ? `+${pct}%` : `-${pct}%`}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#858C98] font-mono-num">
                      $
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={tpStr}
                      onChange={(e) => {
                        setTpStr(e.target.value);
                        setErrorMsg(null);
                      }}
                      placeholder="Optional TP underlying $"
                      className="w-full h-8 pl-6 pr-2.5 rounded-[4px] bg-[#141517] border border-white/[0.09] font-mono-num text-[#E8EAEE] placeholder:text-[#686F7B] focus:border-[#26A69A]/55 focus:outline-none"
                    />
                  </div>
                  <span className="font-mono-num text-data min-w-[60px] text-right text-[#33B8AB]">
                    {formatPctAway(tpSubCents, underlyingPriceSubCents) ?? '—'}
                  </span>
                </div>
              </div>

              {/* Stop Loss Input */}
              <div className="rounded-[4px] bg-[#181A1E] border border-[#D1594D]/30 p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-data font-semibold text-[#DE6E62]">
                    Stop Loss ({underlyingQuoteSymbol} {slCondition === 'GTE' ? '≥' : '≤'})
                  </span>
                  <div className="flex items-center gap-1">
                    {PCT_PRESETS.map((pct) => (
                      <button
                        key={`sl-${pct}`}
                        type="button"
                        disabled={!spotDollars}
                        onClick={() => applyPreset('sl', pct)}
                        className="px-1.5 py-0.5 rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/35 text-[#F2BCB6] hover:bg-[#4C2623] font-mono-num text-compact transition-colors disabled:opacity-40"
                      >
                        {bullishExposure ? `-${pct}%` : `+${pct}%`}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#858C98] font-mono-num">
                      $
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={slStr}
                      onChange={(e) => {
                        setSlStr(e.target.value);
                        setErrorMsg(null);
                      }}
                      placeholder="Optional SL underlying $"
                      className="w-full h-8 pl-6 pr-2.5 rounded-[4px] bg-[#141517] border border-white/[0.09] font-mono-num text-[#E8EAEE] placeholder:text-[#686F7B] focus:border-[#D1594D]/55 focus:outline-none"
                    />
                  </div>
                  <span className="font-mono-num text-data min-w-[60px] text-right text-[#DE6E62]">
                    {formatPctAway(slSubCents, underlyingPriceSubCents) ?? '—'}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-[4px] bg-[#181A1E] border border-white/[0.075] p-2.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setSingleCondition('GTE')}
                    className={`px-2 py-1 rounded-[4px] font-mono-num text-data font-semibold border transition-colors ${
                      singleCondition === 'GTE'
                        ? 'bg-[#163834] border-[#26A69A]/45 text-[#A7E6DF]'
                        : 'bg-[#1E2025] border-white/[0.075] text-[#9AA1AC] hover:text-[#E8EAEE]'
                    }`}
                  >
                    ≥ Above
                  </button>
                  <button
                    type="button"
                    onClick={() => setSingleCondition('LTE')}
                    className={`px-2 py-1 rounded-[4px] font-mono-num text-data font-semibold border transition-colors ${
                      singleCondition === 'LTE'
                        ? 'bg-[#3B1E1C] border-[#D1594D]/45 text-[#F2BCB6]'
                        : 'bg-[#1E2025] border-white/[0.075] text-[#9AA1AC] hover:text-[#E8EAEE]'
                    }`}
                  >
                    ≤ Below
                  </button>
                </div>
                <div className="flex items-center gap-1">
                  {PCT_PRESETS.map((pct) => (
                    <button
                      key={`single-${pct}`}
                      type="button"
                      disabled={!spotDollars}
                      onClick={() => applyPreset('single', pct)}
                      className="px-1.5 py-0.5 rounded-[4px] bg-[#1E2025] border border-white/[0.09] text-[#E8EAEE] hover:bg-[#262930] font-mono-num text-compact transition-colors disabled:opacity-40"
                    >
                      {singleCondition === 'GTE' ? `+${pct}%` : `-${pct}%`}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#858C98] font-mono-num">
                    $
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={singleTargetStr}
                    onChange={(e) => {
                      setSingleTargetStr(e.target.value);
                      setErrorMsg(null);
                    }}
                    placeholder={`Trigger ${underlyingQuoteSymbol} price`}
                    className="w-full h-8 pl-6 pr-2.5 rounded-[4px] bg-[#141517] border border-white/[0.09] font-mono-num text-[#E8EAEE] placeholder:text-[#686F7B] focus:border-white/[0.25] focus:outline-none"
                  />
                </div>
                <span className="font-mono-num text-data min-w-[60px] text-right text-[#E8EAEE]">
                  {formatPctAway(singleSubCents, underlyingPriceSubCents) ?? '—'}
                </span>
              </div>
            </div>
          )}

          {/* Execution Options: Exit Size + Anti-Wick, then full-width Exit Style */}
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              {/* Exit Size */}
              <div>
                <div className="text-compact uppercase tracking-wider text-[#858C98] font-semibold mb-1">
                  Exit Size ({exitQtyPreview} of {position.quantity}×)
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {([50, 100] as const).map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => setExitPercent(pct)}
                      className={`h-7 rounded-[4px] font-mono-num text-data font-semibold border transition-colors ${
                        exitPercent === pct
                          ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517]'
                          : 'bg-[#1E2025] border-white/[0.075] text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-[#262930]'
                      }`}
                    >
                      {pct}%
                    </button>
                  ))}
                </div>
              </div>

              {/* Anti-Wick Confirmation */}
              <div>
                <div className="text-compact uppercase tracking-wider text-[#858C98] font-semibold mb-1">
                  Anti-Wick Confirm
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {(
                    [
                      { value: 1, label: '1st Touch' },
                      { value: 2, label: '2 Ticks' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setConfirmTicks(opt.value)}
                      className={`h-7 px-1.5 rounded-[4px] text-data font-medium border transition-colors whitespace-nowrap ${
                        confirmTicks === opt.value
                          ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517] font-semibold'
                          : 'bg-[#1E2025] border-white/[0.075] text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-[#262930]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Exit Style */}
            <div>
              <div className="text-compact uppercase tracking-wider text-[#858C98] font-semibold mb-1">
                Exit Execution Style
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { value: 'SMART', label: 'SMART ⚡' },
                    { value: 'MKT', label: 'MKT' },
                    { value: 'FLATTEN', label: 'FLATTEN' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setExitStyle(opt.value)}
                    title={
                      opt.value === 'SMART'
                        ? 'Smart Chase: starts at MID and walks to touch'
                        : opt.value === 'MKT'
                          ? 'Market option exit'
                          : exitPercent < 100
                            ? `Cancels working orders first, then flattens ${exitQtyPreview} of ${position.quantity}×`
                            : `Cancels working orders first, then flattens all ${position.quantity}×`
                    }
                    className={`h-7 px-2 rounded-[4px] font-mono-num text-data font-semibold border transition-colors whitespace-nowrap ${
                      exitStyle === opt.value
                        ? 'bg-[#352814] border-[#D4A14B]/45 text-[#E8C684]'
                        : 'bg-[#1E2025] border-white/[0.075] text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-[#262930]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {exitStyle === 'FLATTEN' && (
                <div className="mt-1.5 text-data font-mono-num text-[#E8C684] bg-[#352814]/80 border border-[#D4A14B]/30 rounded-[4px] px-2.5 py-1">
                  {exitPercent < 100
                    ? `Cancels working orders first, then flattens ${exitQtyPreview} of ${position.quantity}×`
                    : `Cancels working orders first, then flattens all ${position.quantity}×`}
                </div>
              )}
            </div>
          </div>

          {/* Inline Validation / Breach / API Error */}
          {(validationWarning || errorMsg) && (
            <div className="rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/40 px-3 py-2 text-data text-[#F2BCB6] flex items-start gap-2">
              <AlertTriangle className="w-3.5 h-3.5 text-[#DE6E62] shrink-0 mt-0.5" />
              <span>{validationWarning ?? errorMsg}</span>
            </div>
          )}

          {/* Action Footer */}
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-compact text-[#9AA1AC] bg-[#181A1E] border border-white/[0.075] rounded-[4px] px-2 py-1">
              Evaluated in local BFF every ~1.5s — keep Mac awake
            </span>
            <button
              type="button"
              disabled={!canSubmit}
              onClick={() => void handleArm()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-[6px] bg-[#D4A14B] text-[#141517] hover:bg-[#DFB162] font-display font-bold whitespace-nowrap transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Zap className="w-3.5 h-3.5 text-[#141517]" />
              {submitting
                ? 'Arming…'
                : triggerMode === 'oco' && tpSubCents && slSubCents
                  ? 'Arm OCO Bracket'
                  : 'Arm Trigger'}
            </button>
          </div>

          {/* Currently Armed Triggers on This Contract */}
          {armedTriggers.length > 0 && (
            <div className="pt-3 border-t border-white/[0.075] space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-compact uppercase tracking-wider text-[#E8C684] font-semibold">
                  Armed on This Contract ({armedTriggers.length})
                </span>
                <span className="text-compact text-[#686F7B] font-mono-num">1-Click Disarm</span>
              </div>
              <div className="space-y-1.5">
                {armedTriggers.map((trig) => {
                  const away = formatPctAway(
                    trig.targetUnderlyingSubCents,
                    underlyingPriceSubCents,
                  );
                  const isBusy = cancellingId === trig.id || trig.status === 'TRIGGERED';
                  return (
                    <div
                      key={trig.id}
                      className="rounded-[4px] bg-[#181A1E] border border-[#D4A14B]/30 px-2.5 py-2 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 font-mono-num text-xs font-semibold text-[#E8EAEE]">
                          <span
                            className={
                              trig.condition === 'GTE' ? 'text-[#33B8AB]' : 'text-[#DE6E62]'
                            }
                          >
                            {resolveIndexQuoteSymbol(trig.underlyingSymbol)} {trig.condition === 'GTE' ? '≥' : '≤'} $
                            {subCentsToInput(trig.targetUnderlyingSubCents)}
                          </span>
                          {away && <span className="text-compact text-[#9AA1AC]">({away})</span>}
                          {trig.status === 'TRIGGERED' && (
                            <span className="text-2xs px-1 py-px rounded-[3px] bg-[#163834] border border-[#26A69A]/40 text-[#A7E6DF]">
                              FIRING
                            </span>
                          )}
                          {trig.ocoGroupId && (
                            <span className="text-2xs px-1 py-px rounded-[3px] bg-[#352814] border border-[#D4A14B]/40 text-[#E8C684]">
                              OCO
                            </span>
                          )}
                        </div>
                        <div className="text-compact font-mono-num text-[#9AA1AC] mt-0.5">
                          Exit {trig.exitPercent}% · {trig.exitStyle} ·{' '}
                          {trig.confirmTicks === 1 ? '1st Touch' : `${trig.confirmTicks} Ticks`}
                          {trig.consecutiveHits > 0 && (
                            <span className="text-[#E8C684]">
                              {' '}
                              · {trig.consecutiveHits}/{trig.confirmTicks} hits
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleCancel(trig.id, false)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/40 text-[#F2BCB6] hover:bg-[#4C2623] text-data font-medium transition-colors disabled:opacity-50"
                          title="Disarm this trigger"
                        >
                          <Trash2 className="w-3 h-3" />
                          {isBusy ? '…' : 'Disarm'}
                        </button>
                        {trig.ocoGroupId && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleCancel(trig.id, true)}
                            className="px-1.5 py-1 rounded-[4px] bg-[#1E2025] border border-white/[0.09] text-[#9AA1AC] hover:text-[#F2BCB6] hover:border-[#D1594D]/40 text-compact font-mono-num transition-colors disabled:opacity-50"
                            title="Disarm both legs of this OCO bracket"
                          >
                            OCO ✕
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};
