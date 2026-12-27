import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  computeDte,
  getMarketSessionStatus,
  getTickForPrice,
  parseDecimalToSubCents,
  resolveIndexQuoteSymbol,
  SUBCENTS_PER_DOLLAR,
  type CreatePriceTriggerRequest,
  type OptionPosition,
  type PriceTrigger,
  type TriggerCondition,
  type TriggerExitStyle,
  type TriggerPriceBasis,
} from '@better-robinhood/shared';
import { AlertTriangle, Crosshair, Minus, Plus, ShieldAlert, Trash2, X, Zap } from 'lucide-react';
import { formatContractLabel, formatSubCentsPlain } from '../utils/format';
import { PRIVACY_MASK_QTY, redactSensitiveMessage, usePrivacyMode } from '../state/privacyMode';
import { TickerLogo } from './TickerLogo';
import {
  formatTrailBps,
  TRAIL_DOLLAR_PRESETS,
  TRAIL_PERCENT_PRESETS,
  type TrailUnit,
} from './tradeLadderLogic';

export interface PriceTriggerPopoverProps {
  position: OptionPosition;
  underlyingPriceSubCents: number | null;
  existingTriggers: PriceTrigger[];
  isLiveMode: boolean;
  isFrozenQuotes?: boolean;
  initialTargetSubCents?: number | null;
  onCreateTrigger: (req: CreatePriceTriggerRequest) => Promise<void>;
  onCancelTrigger: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
  onClose: () => void;
}

type TriggerMode = 'oco' | 'trail' | 'single';

const PCT_PRESETS = [0.5, 1, 2] as const;
const OPTION_TP_PCT_PRESETS_LONG = [25, 50, 100] as const;
const OPTION_TP_PCT_PRESETS_SHORT = [25, 50, 75] as const;
const OPTION_SL_PCT_PRESETS = [20, 30, 50] as const;
const OPTION_OCO_PAIRS_LONG = [
  { label: '+50% / -25%', tpPct: 50, slPct: 25 },
  { label: '+100% / -30%', tpPct: 100, slPct: 30 },
] as const;
const OPTION_OCO_PAIRS_SHORT = [
  { label: '-50% / +25%', tpPct: 50, slPct: 25 },
  { label: '-75% / +30%', tpPct: 75, slPct: 30 },
] as const;
const EXIT_PERCENT_OPTIONS = [25, 50, 75, 100] as const;
const CONFIRM_TICKS_OPTIONS = [
  { value: 1 as const, label: '1st', title: 'Fire immediately on 1st touch' },
  { value: 2 as const, label: '2 Ticks', title: 'Require 2 consecutive ticks past level' },
  { value: 3 as const, label: '3 Ticks', title: 'Require 3 consecutive ticks past level' },
] as const;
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
  isFrozenQuotes = false,
  initialTargetSubCents = null,
  onCreateTrigger,
  onCancelTrigger,
  onClose,
}) => {
  const privacyMode = usePrivacyMode();
  const isShort = position.positionType === 'short';
  // Long Call or Short Put profits when underlying rises (bullish);
  // Long Put or Short Call profits when underlying falls (bearish).
  const bullishExposure =
    (position.positionType === 'long' && position.optionType === 'call') ||
    (position.positionType === 'short' && position.optionType === 'put');

  const optionMarkSubCents =
    position.markSubCents > 0
      ? position.markSubCents
      : position.bidSubCents > 0 && position.askSubCents > 0
        ? Math.round((position.bidSubCents + position.askSubCents) / 2)
        : 0;
  const optionTickSubCents = getTickForPrice(
    Math.max(100, optionMarkSubCents),
    position.minTicks,
  );
  const avgCostSubCents =
    position.averageCostPerShareSubCents > 0 ? position.averageCostPerShareSubCents : null;

  const spotDollars =
    underlyingPriceSubCents && underlyingPriceSubCents > 0
      ? underlyingPriceSubCents / SUBCENTS_PER_DOLLAR
      : null;

  const hasPickedTarget = Boolean(initialTargetSubCents && initialTargetSubCents > 0);
  const initialBasis: TriggerPriceBasis = 'UNDERLYING';

  const computeBasisDefaults = (basis: TriggerPriceBasis) => {
    if (basis === 'OPTION_MARK') {
      if (optionMarkSubCents <= 0) {
        return { tp: '', sl: '', single: '' };
      }
      const tpSc = isShort
        ? Math.max(100, Math.round(optionMarkSubCents * 0.5))
        : Math.round(optionMarkSubCents * 1.5);
      const slSc = isShort
        ? Math.round(optionMarkSubCents * 1.3)
        : Math.max(100, Math.round(optionMarkSubCents * 0.7));
      const singleSc = isShort
        ? Math.max(100, Math.round(optionMarkSubCents * 0.75))
        : Math.round(optionMarkSubCents * 1.25);
      return {
        tp: subCentsToInput(tpSc),
        sl: subCentsToInput(slSc),
        single: subCentsToInput(singleSc),
      };
    }
    if (!spotDollars) {
      return { tp: '', sl: '', single: '' };
    }
    return {
      tp: (spotDollars * (bullishExposure ? 1.01 : 0.99)).toFixed(2),
      sl: (spotDollars * (bullishExposure ? 0.99 : 1.01)).toFixed(2),
      single: (spotDollars * (bullishExposure ? 1.01 : 0.99)).toFixed(2),
    };
  };

  const [priceBasis, setPriceBasis] = useState<TriggerPriceBasis>(initialBasis);
  const activeProfitsOnRise = priceBasis === 'OPTION_MARK' ? !isShort : bullishExposure;
  const tpCondition: TriggerCondition = activeProfitsOnRise ? 'GTE' : 'LTE';
  const slCondition: TriggerCondition = activeProfitsOnRise ? 'LTE' : 'GTE';

  const pickedCondition: TriggerCondition =
    hasPickedTarget && underlyingPriceSubCents && underlyingPriceSubCents > 0
      ? initialTargetSubCents! >= underlyingPriceSubCents
        ? 'GTE'
        : 'LTE'
      : bullishExposure
        ? 'GTE'
        : 'LTE';

  const [triggerMode, setTriggerMode] = useState<TriggerMode>(hasPickedTarget ? 'single' : 'oco');
  const [singleCondition, setSingleCondition] = useState<TriggerCondition>(pickedCondition);
  const [singleTargetStr, setSingleTargetStr] = useState<string>(() => {
    if (hasPickedTarget) {
      return subCentsToInput(initialTargetSubCents!);
    }
    return computeBasisDefaults(initialBasis).single;
  });
  const [tpStr, setTpStr] = useState<string>(() => computeBasisDefaults(initialBasis).tp);
  const [slStr, setSlStr] = useState<string>(() => computeBasisDefaults(initialBasis).sl);
  const touchedRef = useRef<{ tp: boolean; sl: boolean; single: boolean }>({
    tp: false,
    sl: false,
    single: hasPickedTarget,
  });
  const [exitPercent, setExitPercent] = useState<25 | 50 | 75 | 100>(100);
  const [exitStyle, setExitStyle] = useState<TriggerExitStyle>('SMART');
  const [confirmTicks, setConfirmTicks] = useState<1 | 2 | 3>(1);
  const [trailUnit, setTrailUnit] = useState<TrailUnit>('percent');
  const [trailPercentInput, setTrailPercentInput] = useState<string>('10');
  const [trailDollarInput, setTrailDollarInput] = useState<string>('0.15');
  const [trailTpStr, setTrailTpStr] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef<boolean>(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [cancellingGroupId, setCancellingGroupId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const primaryInputRef = useRef<HTMLInputElement | null>(null);

  const underlyingQuoteSymbol = resolveIndexQuoteSymbol(position.symbol);
  const activeRefSubCents =
    priceBasis === 'OPTION_MARK'
      ? optionMarkSubCents > 0
        ? optionMarkSubCents
        : null
      : underlyingPriceSubCents && underlyingPriceSubCents > 0
        ? underlyingPriceSubCents
        : null;
  const activeBasisLabel = priceBasis === 'OPTION_MARK' ? 'Option Mark' : underlyingQuoteSymbol;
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
    const frame = requestAnimationFrame(() => {
      (primaryInputRef.current ?? dialogRef.current)?.focus();
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKey, true);
      if (prevFocus && document.contains(prevFocus)) {
        prevFocus.focus();
      }
    };
  }, []);

  // Hydrate untouched empty inputs when spotDollars or optionMarkSubCents first arrives
  useEffect(() => {
    const defaults = computeBasisDefaults(priceBasis);
    if (!touchedRef.current.tp && tpStr === '' && defaults.tp) {
      setTpStr(defaults.tp);
    }
    if (!touchedRef.current.sl && slStr === '' && defaults.sl) {
      setSlStr(defaults.sl);
    }
    if (!touchedRef.current.single && singleTargetStr === '' && defaults.single) {
      setSingleTargetStr(defaults.single);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [priceBasis, spotDollars, optionMarkSubCents]);

  const handleSelectPriceBasis = (nextBasis: TriggerPriceBasis) => {
    if (nextBasis === priceBasis) return;
    setPriceBasis(nextBasis);
    touchedRef.current = { tp: false, sl: false, single: false };
    const defaults = computeBasisDefaults(nextBasis);
    setTpStr(defaults.tp);
    setSlStr(defaults.sl);
    setSingleTargetStr(defaults.single);
    setSingleCondition(
      nextBasis === 'OPTION_MARK'
        ? isShort
          ? 'LTE'
          : 'GTE'
        : bullishExposure
          ? 'GTE'
          : 'LTE',
    );
    setErrorMsg(null);
  };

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

  const parsedTrailPercentBps = useMemo(() => {
    const trimmed = trailPercentInput.trim().replace(/%$/, '');
    if (!trimmed) return null;
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    return Math.round(num * 100);
  }, [trailPercentInput]);

  const parsedTrailDollarSubCents = safeParsePrice(trailDollarInput);
  const parsedTrailTpSubCents = safeParsePrice(trailTpStr);

  const trailInitialStopSubCents = useMemo(() => {
    if (optionMarkSubCents <= 0) return null;
    let offset = 0;
    if (trailUnit === 'percent') {
      if (
        parsedTrailPercentBps === null ||
        parsedTrailPercentBps < 100 ||
        parsedTrailPercentBps > 9000
      ) {
        return null;
      }
      offset = Math.max(100, Math.round(optionMarkSubCents * (parsedTrailPercentBps / 10_000)));
    } else {
      if (parsedTrailDollarSubCents === null || parsedTrailDollarSubCents <= 0) return null;
      offset = parsedTrailDollarSubCents;
    }
    return isShort
      ? optionMarkSubCents + offset
      : Math.max(100, optionMarkSubCents - offset);
  }, [
    optionMarkSubCents,
    trailUnit,
    parsedTrailPercentBps,
    parsedTrailDollarSubCents,
    isShort,
  ]);

  // Detect invalid/malformed inputs, inverted OCO stop/target ordering, and already-breached levels
  const validationWarning = useMemo(() => {
    if (triggerMode === 'trail') {
      if (optionMarkSubCents <= 0) {
        return `Live option mark unavailable for ${contractLabel} — refresh before arming a trailing stop.`;
      }
      if (trailUnit === 'percent') {
        if (parsedTrailPercentBps === null || parsedTrailPercentBps < 100 || parsedTrailPercentBps > 9000) {
          return 'Enter a trailing stop percentage between 1% and 90%.';
        }
      } else {
        if (parsedTrailDollarSubCents === null) {
          return 'Enter a valid positive dollar trail offset (e.g. 0.15).';
        }
        if (!isShort && parsedTrailDollarSubCents >= optionMarkSubCents) {
          return `Dollar trail ($${subCentsToInput(parsedTrailDollarSubCents)}) must be less than current option mark ($${subCentsToInput(optionMarkSubCents)}).`;
        }
      }
      if (
        !isShort &&
        trailInitialStopSubCents !== null &&
        trailInitialStopSubCents >= optionMarkSubCents
      ) {
        return `Option mark ($${subCentsToInput(optionMarkSubCents)}) is too low to place a trailing stop below current mark.`;
      }
      if (trailTpStr.trim().length > 0 && parsedTrailTpSubCents === null) {
        return 'Enter a valid positive option Mark Take Profit price (or leave blank).';
      }
      if (parsedTrailTpSubCents !== null) {
        if (!isShort && parsedTrailTpSubCents <= optionMarkSubCents) {
          return `Option Take Profit ($${subCentsToInput(parsedTrailTpSubCents)}) must be above current mark ($${subCentsToInput(optionMarkSubCents)}).`;
        }
        if (isShort && parsedTrailTpSubCents >= optionMarkSubCents) {
          return `Short Take Profit ($${subCentsToInput(parsedTrailTpSubCents)}) must be below current mark ($${subCentsToInput(optionMarkSubCents)}).`;
        }
      }
      return null;
    }

    if (triggerMode === 'single') {
      if (singleTargetStr.trim().length > 0 && singleSubCents === null) {
        return `Enter a valid positive ${activeBasisLabel} target price.`;
      }
      if (!singleSubCents || !activeRefSubCents || activeRefSubCents <= 0) return null;
      const breached =
        (singleCondition === 'GTE' && activeRefSubCents >= singleSubCents) ||
        (singleCondition === 'LTE' && activeRefSubCents <= singleSubCents);
      return breached
        ? `Target (${activeBasisLabel} ${singleCondition === 'GTE' ? '≥' : '≤'} $${subCentsToInput(singleSubCents)}) is already crossed at ${priceBasis === 'OPTION_MARK' ? 'mark' : 'spot'} $${subCentsToInput(activeRefSubCents)}.`
        : null;
    }

    if (tpStr.trim().length > 0 && tpSubCents === null) {
      return `Enter a valid positive ${activeBasisLabel} Take Profit price (or leave blank).`;
    }
    if (slStr.trim().length > 0 && slSubCents === null) {
      return `Enter a valid positive ${activeBasisLabel} Stop Loss price (or leave blank).`;
    }

    if (tpSubCents !== null && slSubCents !== null) {
      if (activeProfitsOnRise && tpSubCents <= slSubCents) {
        return `Invalid OCO bracket: Take Profit ($${subCentsToInput(tpSubCents)}) must be above Stop Loss ($${subCentsToInput(slSubCents)}).`;
      }
      if (!activeProfitsOnRise && tpSubCents >= slSubCents) {
        return `Invalid OCO bracket: Take Profit ($${subCentsToInput(tpSubCents)}) must be below Stop Loss ($${subCentsToInput(slSubCents)}).`;
      }
    }

    if (!activeRefSubCents || activeRefSubCents <= 0) return null;
    if (tpSubCents) {
      const breached =
        (tpCondition === 'GTE' && activeRefSubCents >= tpSubCents) ||
        (tpCondition === 'LTE' && activeRefSubCents <= tpSubCents);
      if (breached) {
        return `Take Profit (${activeBasisLabel} ${tpCondition === 'GTE' ? '≥' : '≤'} $${subCentsToInput(tpSubCents)}) is already met at ${priceBasis === 'OPTION_MARK' ? 'mark' : 'spot'} $${subCentsToInput(activeRefSubCents)}.`;
      }
    }
    if (slSubCents) {
      const breached =
        (slCondition === 'GTE' && activeRefSubCents >= slSubCents) ||
        (slCondition === 'LTE' && activeRefSubCents <= slSubCents);
      if (breached) {
        return `Stop Loss (${activeBasisLabel} ${slCondition === 'GTE' ? '≥' : '≤'} $${subCentsToInput(slSubCents)}) is already met at ${priceBasis === 'OPTION_MARK' ? 'mark' : 'spot'} $${subCentsToInput(activeRefSubCents)}.`;
      }
    }
    return null;
  }, [
    contractLabel,
    optionMarkSubCents,
    trailUnit,
    parsedTrailPercentBps,
    parsedTrailDollarSubCents,
    trailInitialStopSubCents,
    trailTpStr,
    parsedTrailTpSubCents,
    isShort,
    priceBasis,
    activeRefSubCents,
    activeBasisLabel,
    activeProfitsOnRise,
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
  ]);

  const applyPreset = (target: 'tp' | 'sl' | 'single', pctMagnitude: number) => {
    if (priceBasis === 'OPTION_MARK') {
      if (optionMarkSubCents <= 0) return;
      if (target === 'tp') {
        const mult = isShort ? 1 - pctMagnitude / 100 : 1 + pctMagnitude / 100;
        touchedRef.current.tp = true;
        setTpStr(subCentsToInput(Math.max(100, Math.round(optionMarkSubCents * mult))));
      } else if (target === 'sl') {
        const mult = isShort ? 1 + pctMagnitude / 100 : 1 - pctMagnitude / 100;
        touchedRef.current.sl = true;
        setSlStr(subCentsToInput(Math.max(100, Math.round(optionMarkSubCents * mult))));
      } else {
        const mult = singleCondition === 'GTE' ? 1 + pctMagnitude / 100 : 1 - pctMagnitude / 100;
        touchedRef.current.single = true;
        setSingleTargetStr(subCentsToInput(Math.max(100, Math.round(optionMarkSubCents * mult))));
      }
      setErrorMsg(null);
      return;
    }
    if (!spotDollars) return;
    if (target === 'tp') {
      const signed = bullishExposure ? pctMagnitude : -pctMagnitude;
      touchedRef.current.tp = true;
      setTpStr((spotDollars * (1 + signed / 100)).toFixed(2));
    } else if (target === 'sl') {
      const signed = bullishExposure ? -pctMagnitude : pctMagnitude;
      touchedRef.current.sl = true;
      setSlStr((spotDollars * (1 + signed / 100)).toFixed(2));
    } else {
      const signed = singleCondition === 'GTE' ? pctMagnitude : -pctMagnitude;
      touchedRef.current.single = true;
      setSingleTargetStr((spotDollars * (1 + signed / 100)).toFixed(2));
    }
    setErrorMsg(null);
  };

  const applyOptionOcoPair = (tpPct: number, slPct: number) => {
    if (optionMarkSubCents <= 0) return;
    const tpMult = isShort ? 1 - tpPct / 100 : 1 + tpPct / 100;
    const slMult = isShort ? 1 + slPct / 100 : 1 - slPct / 100;
    touchedRef.current.tp = true;
    touchedRef.current.sl = true;
    setTpStr(subCentsToInput(Math.max(100, Math.round(optionMarkSubCents * tpMult))));
    setSlStr(subCentsToInput(Math.max(100, Math.round(optionMarkSubCents * slMult))));
    setErrorMsg(null);
  };

  const applyBreakevenPreset = (target: 'sl' | 'single') => {
    if (!avgCostSubCents) return;
    const val = subCentsToInput(avgCostSubCents);
    if (target === 'sl') {
      touchedRef.current.sl = true;
      setSlStr(val);
    } else {
      touchedRef.current.single = true;
      setSingleTargetStr(val);
    }
    setErrorMsg(null);
  };

  const canSubmit =
    position.tradable &&
    !isFrozenQuotes &&
    !submitting &&
    !validationWarning &&
    (triggerMode === 'trail'
      ? trailInitialStopSubCents !== null
      : triggerMode === 'single'
        ? singleSubCents !== null
        : tpSubCents !== null || slSubCents !== null);

  const handleArm = async () => {
    if (submittingRef.current) return;
    setErrorMsg(null);
    if (!position.tradable) {
      setErrorMsg('Read-only position cannot arm automated exit triggers.');
      return;
    }
    if (isFrozenQuotes) {
      setErrorMsg('Quotes are frozen — refresh telemetry before arming triggers.');
      return;
    }

    const req: CreatePriceTriggerRequest =
      triggerMode === 'trail'
        ? {
            accountNumber: position.accountNumber,
            optionId: position.optionId,
            priceBasis: 'OPTION_MARK',
            triggerRole: 'EXIT',
            exitPercent,
            exitStyle,
            confirmTicks,
            condition: isShort ? 'GTE' : 'LTE',
            ...(trailUnit === 'percent'
              ? { trailPercentBps: parsedTrailPercentBps }
              : { trailOffsetSubCents: parsedTrailDollarSubCents }),
            ...(parsedTrailTpSubCents
              ? {
                  takeProfitUnderlyingSubCents: parsedTrailTpSubCents,
                  takeProfitCondition: isShort ? 'LTE' : 'GTE',
                }
              : {}),
            allowImmediateTrigger: false,
          }
        : triggerMode === 'single'
          ? {
              accountNumber: position.accountNumber,
              optionId: position.optionId,
              priceBasis,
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
              priceBasis,
              exitPercent,
              exitStyle,
              confirmTicks,
              takeProfitUnderlyingSubCents: tpSubCents,
              takeProfitCondition: tpSubCents ? tpCondition : undefined,
              stopLossUnderlyingSubCents: slSubCents,
              stopLossCondition: slSubCents ? slCondition : undefined,
              allowImmediateTrigger: false,
            };

    submittingRef.current = true;
    setSubmitting(true);
    try {
      await onCreateTrigger(req);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to arm automated exit trigger');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleCancel = async (
    triggerId: string,
    cancelGroup = false,
    ocoGroupId: string | null = null,
  ) => {
    setErrorMsg(null);
    setCancellingId(triggerId);
    if (cancelGroup && ocoGroupId) {
      setCancellingGroupId(ocoGroupId);
    }
    try {
      await onCancelTrigger(triggerId, cancelGroup);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to disarm trigger');
    } finally {
      setCancellingId(null);
      setCancellingGroupId(null);
    }
  };

  const exitQtyPreview = Math.max(1, Math.round((position.quantity * exitPercent) / 100));

  const modal = (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="animate-mode-pop w-full max-w-[444px] rounded-[6px] bg-[#141517] border border-white/[0.09] shadow-2xl overflow-hidden text-xs focus:outline-none"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={
          priceBasis === 'OPTION_MARK'
            ? `Option mark price triggers for ${contractLabel}`
            : `Underlying price triggers for ${contractLabel}`
        }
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
                {position.positionType === 'short' ? 'SHORT' : 'LONG'}{' '}
                {privacyMode ? PRIVACY_MASK_QTY : position.quantity}×
              </span>
              {hasPickedTarget && (
                <span className="text-compact font-mono-num font-semibold px-1.5 py-0.5 rounded-[4px] bg-white/[0.09] border border-white/[0.14] text-[#E8EAEE] shrink-0">
                  From Chart
                </span>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-data font-mono-num">
              <span className="text-2xs uppercase tracking-wider font-sans font-semibold px-1.5 py-px rounded bg-[#D4A14B]/14 border border-[#D4A14B]/35 text-[#E8C684]">
                Auto-Exit
              </span>
              <span className="text-[#9AA1AC]">
                Spot:{' '}
                <strong className="text-[#E8EAEE]">
                  {underlyingQuoteSymbol} {spotDollars !== null ? `$${spotDollars.toFixed(2)}` : '—'}
                </strong>
              </span>
              <span className="text-[#686F7B]">·</span>
              <span className="text-[#9AA1AC]">
                Mark:{' '}
                <strong className="text-[#E8EAEE]">
                  {optionMarkSubCents > 0 ? `$${formatSubCentsPlain(optionMarkSubCents)}` : '—'}
                </strong>
              </span>
              <span className="text-[#686F7B]">·</span>
              <span className={bullishExposure ? 'text-[#33B8AB]' : 'text-[#DE6E62]'}>
                {bullishExposure ? 'Bullish Δ' : 'Bearish Δ'}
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
                Better Robinhood is in <strong className="text-[#E8EAEE]">READ-ONLY</strong>. You can arm levels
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

          {isFrozenQuotes && (
            <div className="rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/40 px-3 py-2 flex items-start gap-2 text-data text-[#F2BCB6]">
              <ShieldAlert className="w-3.5 h-3.5 text-[#DE6E62] shrink-0 mt-0.5" />
              <span>Quotes are FROZEN — refresh telemetry before arming automated exits.</span>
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

          {/* Mode Toggle: OCO Bracket vs Trailing Stop (% / $) vs Single Price Trigger */}
          <form
            className="space-y-3.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (canSubmit) void handleArm();
            }}
          >
          <div className="grid grid-cols-3 gap-1 p-1 rounded-[4px] bg-[#181A1E] border border-white/[0.075]">
            <button
              type="button"
              data-testid="trigger-mode-oco-btn"
              onClick={() => {
                setTriggerMode('oco');
                setErrorMsg(null);
              }}
              className={`py-1.5 px-1 rounded-[4px] text-data font-medium whitespace-nowrap transition-colors ${
                triggerMode === 'oco'
                  ? 'bg-[#E8EAEE] text-[#141517] font-semibold'
                  : 'text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
              }`}
            >
              OCO Bracket
            </button>
            <button
              type="button"
              data-testid="trigger-mode-trail-btn"
              onClick={() => {
                setTriggerMode('trail');
                setErrorMsg(null);
              }}
              className={`py-1.5 px-1 rounded-[4px] text-data font-medium whitespace-nowrap transition-colors ${
                triggerMode === 'trail'
                  ? 'bg-[#D4A14B] text-[#141517] font-semibold'
                  : 'text-[#E8C684] hover:text-[#F5DFAF] hover:bg-[#D4A14B]/12'
              }`}
            >
              Trailing Stop
            </button>
            <button
              type="button"
              data-testid="trigger-mode-single-btn"
              onClick={() => {
                setTriggerMode('single');
                setErrorMsg(null);
              }}
              className={`py-1.5 px-1 rounded-[4px] text-data font-medium whitespace-nowrap transition-colors ${
                triggerMode === 'single'
                  ? 'bg-[#E8EAEE] text-[#141517] font-semibold'
                  : 'text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
              }`}
            >
              Single Price
            </button>
          </div>

          {/* Price Basis Toggle for OCO Bracket and Single Price modes */}
          {triggerMode !== 'trail' && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-compact uppercase tracking-wider text-[#858C98] font-semibold">
                Price Basis
              </span>
              <div
                role="group"
                aria-label="Trigger price basis"
                className="inline-flex items-center gap-1 p-0.5 rounded-[4px] bg-[#181A1E] border border-white/[0.075]"
              >
                <button
                  type="button"
                  data-testid="trigger-basis-option-mark-btn"
                  aria-pressed={priceBasis === 'OPTION_MARK'}
                  onClick={() => handleSelectPriceBasis('OPTION_MARK')}
                  className={`px-2 py-0.5 rounded-[3px] font-mono-num text-compact font-semibold transition-colors ${
                    priceBasis === 'OPTION_MARK'
                      ? 'bg-[#E8EAEE] text-[#141517]'
                      : 'text-[#9AA1AC] hover:text-[#E8EAEE]'
                  }`}
                >
                  Option Mark $
                </button>
                <button
                  type="button"
                  data-testid="trigger-basis-underlying-btn"
                  aria-pressed={priceBasis === 'UNDERLYING'}
                  onClick={() => handleSelectPriceBasis('UNDERLYING')}
                  className={`px-2 py-0.5 rounded-[3px] font-mono-num text-compact font-semibold transition-colors ${
                    priceBasis === 'UNDERLYING'
                      ? 'bg-[#E8EAEE] text-[#141517]'
                      : 'text-[#9AA1AC] hover:text-[#E8EAEE]'
                  }`}
                >
                  Underlying $
                </button>
              </div>
            </div>
          )}

          {/* Price Inputs & Directional Quick Presets */}
          {triggerMode === 'trail' ? (
            <div className="space-y-3">
              {/* Trailing Stop Offset (% or $) on Option Mark */}
              <div className="rounded-[4px] bg-[#181A1E] border border-[#D4A14B]/35 p-2.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-data font-semibold text-[#E8C684]">
                    Trailing Stop (Option Mark {isShort ? '≥' : '≤'})
                  </span>
                  <div
                    role="group"
                    aria-label="Trailing stop unit"
                    className="inline-flex items-center bg-[#141517] border border-white/[0.09] rounded-[4px] p-0.5 h-6 shrink-0"
                  >
                    <button
                      type="button"
                      data-testid="trail-unit-percent"
                      aria-pressed={trailUnit === 'percent'}
                      onClick={() => {
                        setTrailUnit('percent');
                        setErrorMsg(null);
                      }}
                      className={`px-2 h-full rounded-[3px] text-compact font-mono-num font-bold transition-colors ${
                        trailUnit === 'percent'
                          ? 'bg-[#D4A14B] text-[#141517]'
                          : 'text-[#9AA1AC] hover:text-[#E8EAEE]'
                      }`}
                    >
                      %
                    </button>
                    <button
                      type="button"
                      data-testid="trail-unit-dollar"
                      aria-pressed={trailUnit === 'dollar'}
                      onClick={() => {
                        setTrailUnit('dollar');
                        setErrorMsg(null);
                      }}
                      className={`px-2 h-full rounded-[3px] text-compact font-mono-num font-bold transition-colors ${
                        trailUnit === 'dollar'
                          ? 'bg-[#D4A14B] text-[#141517]'
                          : 'text-[#9AA1AC] hover:text-[#E8EAEE]'
                      }`}
                    >
                      $
                    </button>
                  </div>
                </div>

                {/* Preset Pills (5% / 10% / 15% / 20% / 25%  or  $0.05 .. $0.50) */}
                <div className="grid grid-cols-5 gap-1">
                  {trailUnit === 'percent'
                    ? TRAIL_PERCENT_PRESETS.map((presetBps) => {
                        const active = parsedTrailPercentBps === presetBps;
                        return (
                          <button
                            key={presetBps}
                            type="button"
                            onClick={() => {
                              setTrailPercentInput(String(presetBps / 100));
                              setErrorMsg(null);
                            }}
                            className={`h-6 rounded-[4px] font-mono-num text-compact font-semibold border transition-colors ${
                              active
                                ? 'bg-[#352814] border-[#D4A14B]/55 text-[#E8C684]'
                                : 'bg-[#1E2025] border-white/[0.075] text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-[#262930]'
                            }`}
                          >
                            {formatTrailBps(presetBps)}
                          </button>
                        );
                      })
                    : TRAIL_DOLLAR_PRESETS.map((presetSc) => {
                        const active = parsedTrailDollarSubCents === presetSc;
                        return (
                          <button
                            key={presetSc}
                            type="button"
                            onClick={() => {
                              setTrailDollarInput(subCentsToInput(presetSc));
                              setErrorMsg(null);
                            }}
                            className={`h-6 rounded-[4px] font-mono-num text-compact font-semibold border transition-colors ${
                              active
                                ? 'bg-[#352814] border-[#D4A14B]/55 text-[#E8C684]'
                                : 'bg-[#1E2025] border-white/[0.075] text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-[#262930]'
                            }`}
                          >
                            ${formatSubCentsPlain(presetSc)}
                          </button>
                        );
                      })}
                </div>

                {/* Custom Input + -/+ Stepper */}
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="Decrease trail amount"
                    onClick={() => {
                      if (trailUnit === 'percent') {
                        const nextBps = Math.max(100, (parsedTrailPercentBps ?? 1000) - 100);
                        setTrailPercentInput(String(nextBps / 100));
                      } else {
                        const curSc = parsedTrailDollarSubCents ?? 1500;
                        const step = curSc > optionTickSubCents ? optionTickSubCents : 100;
                        const nextSc = Math.max(100, curSc - step);
                        setTrailDollarInput(subCentsToInput(nextSc));
                      }
                      setErrorMsg(null);
                    }}
                    className="h-8 w-8 rounded-[4px] bg-[#1E2025] border border-white/[0.09] text-[#E8EAEE] hover:bg-[#262930] inline-flex items-center justify-center shrink-0"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>
                  <div className="relative flex-1">
                    {trailUnit === 'dollar' && (
                      <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#858C98] font-mono-num">
                        $
                      </span>
                    )}
                    <input
                      ref={primaryInputRef}
                      type="text"
                      inputMode="decimal"
                      aria-label={
                        trailUnit === 'percent' ? 'Trailing stop percent' : 'Trailing stop dollars'
                      }
                      value={trailUnit === 'percent' ? trailPercentInput : trailDollarInput}
                      onChange={(e) => {
                        if (trailUnit === 'percent') {
                          setTrailPercentInput(e.target.value);
                        } else {
                          setTrailDollarInput(e.target.value);
                        }
                        setErrorMsg(null);
                      }}
                      placeholder={trailUnit === 'percent' ? '10' : '0.15'}
                      className={`w-full h-8 ${
                        trailUnit === 'dollar' ? 'pl-6 pr-2.5' : 'pl-2.5 pr-7'
                      } rounded-[4px] bg-[#141517] border border-white/[0.09] font-mono-num text-[#E8EAEE] placeholder:text-[#686F7B] focus:border-[#D4A14B]/55 focus:outline-none`}
                    />
                    {trailUnit === 'percent' && (
                      <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#E8C684] font-mono-num font-semibold">
                        %
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    aria-label="Increase trail amount"
                    onClick={() => {
                      if (trailUnit === 'percent') {
                        const nextBps = Math.min(9000, (parsedTrailPercentBps ?? 1000) + 100);
                        setTrailPercentInput(String(nextBps / 100));
                      } else {
                        const rawNext = (parsedTrailDollarSubCents ?? 1500) + optionTickSubCents;
                        const nextSc =
                          !isShort && optionMarkSubCents > 0
                            ? Math.min(rawNext, Math.max(100, optionMarkSubCents - optionTickSubCents))
                            : rawNext;
                        setTrailDollarInput(subCentsToInput(nextSc));
                      }
                      setErrorMsg(null);
                    }}
                    className="h-8 w-8 rounded-[4px] bg-[#1E2025] border border-white/[0.09] text-[#E8EAEE] hover:bg-[#262930] inline-flex items-center justify-center shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Live Initial Stop Preview */}
                <div className="rounded-[4px] bg-[#141517] border border-white/[0.075] px-2.5 py-1.5 flex items-center justify-between gap-2 font-mono-num text-data">
                  <span className="text-[#9AA1AC]">
                    Live Mark{' '}
                    <strong className="text-[#E8EAEE]">
                      {optionMarkSubCents > 0 ? `$${formatSubCentsPlain(optionMarkSubCents)}` : '—'}
                    </strong>
                  </span>
                  <span className="text-[#E8C684] font-semibold">
                    Initial Stop:{' '}
                    {trailInitialStopSubCents !== null
                      ? `${isShort ? '≥' : '≤'} $${formatSubCentsPlain(trailInitialStopSubCents)}`
                      : '—'}
                  </span>
                </div>
                <p className="text-compact text-[#858C98] leading-snug">
                  Tracks live option Mark — automatically ratchets {isShort ? 'down as Mark falls' : 'up as Mark rises'} and exits if Mark pulls back by your trail.
                </p>
              </div>

              {/* Optional Paired Take-Profit on Option Mark (OCO) */}
              <div className="rounded-[4px] bg-[#181A1E] border border-[#26A69A]/25 p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-data font-semibold text-[#33B8AB]">
                    Optional Take Profit (Mark {isShort ? '≤' : '≥'})
                  </span>
                  <div className="flex items-center gap-1">
                    {(isShort ? OPTION_TP_PCT_PRESETS_SHORT : OPTION_TP_PCT_PRESETS_LONG).map(
                      (pct) => (
                        <button
                          key={`opt-tp-${pct}`}
                          type="button"
                          disabled={optionMarkSubCents <= 0}
                          onClick={() => {
                            const mult = isShort ? 1 - pct / 100 : 1 + pct / 100;
                            const targetSc = Math.max(100, Math.round(optionMarkSubCents * mult));
                            setTrailTpStr(subCentsToInput(targetSc));
                            setErrorMsg(null);
                          }}
                          className="px-1.5 py-0.5 rounded-[4px] bg-[#163834] border border-[#26A69A]/35 text-[#A7E6DF] hover:bg-[#1D4943] font-mono-num text-compact transition-colors disabled:opacity-40"
                        >
                          {isShort ? `-${pct}%` : `+${pct}%`}
                        </button>
                      ),
                    )}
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
                      aria-label="Optional option mark take profit"
                      value={trailTpStr}
                      onChange={(e) => {
                        setTrailTpStr(e.target.value);
                        setErrorMsg(null);
                      }}
                      placeholder="Leave blank for pure trailing stop"
                      className="w-full h-8 pl-6 pr-2.5 rounded-[4px] bg-[#141517] border border-white/[0.09] font-mono-num text-[#E8EAEE] placeholder:text-[#686F7B] focus:border-[#26A69A]/55 focus:outline-none"
                    />
                  </div>
                  <span className="font-mono-num text-data min-w-[60px] text-right text-[#33B8AB]">
                    {formatPctAway(parsedTrailTpSubCents, optionMarkSubCents) ?? '—'}
                  </span>
                </div>
              </div>
            </div>
          ) : triggerMode === 'oco' ? (
            <div className="space-y-3">
              {/* Quick OCO Pair Presets in Option Mark mode */}
              {priceBasis === 'OPTION_MARK' && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-2xs uppercase tracking-wider text-[#858C98] font-semibold">
                    Quick Bracket
                  </span>
                  <div className="flex items-center gap-1.5">
                    {(isShort ? OPTION_OCO_PAIRS_SHORT : OPTION_OCO_PAIRS_LONG).map((pair) => (
                      <button
                        key={pair.label}
                        type="button"
                        disabled={optionMarkSubCents <= 0}
                        onClick={() => applyOptionOcoPair(pair.tpPct, pair.slPct)}
                        className="px-2 py-0.5 rounded-[4px] bg-[#1E2025] border border-white/[0.10] text-[#E8EAEE] hover:bg-[#262930] hover:border-[#D4A14B]/45 font-mono-num text-compact font-semibold transition-colors disabled:opacity-40"
                      >
                        {pair.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Take Profit Input */}
              <div className="rounded-[4px] bg-[#181A1E] border border-[#26A69A]/30 p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-data font-semibold text-[#33B8AB]">
                    Take Profit ({activeBasisLabel} {tpCondition === 'GTE' ? '≥' : '≤'})
                  </span>
                  <div className="flex items-center gap-1">
                    {priceBasis === 'OPTION_MARK'
                      ? (isShort ? OPTION_TP_PCT_PRESETS_SHORT : OPTION_TP_PCT_PRESETS_LONG).map(
                          (pct) => (
                            <button
                              key={`tp-mark-${pct}`}
                              type="button"
                              disabled={optionMarkSubCents <= 0}
                              onClick={() => applyPreset('tp', pct)}
                              className="px-1.5 py-0.5 rounded-[4px] bg-[#163834] border border-[#26A69A]/35 text-[#A7E6DF] hover:bg-[#1D4943] font-mono-num text-compact transition-colors disabled:opacity-40"
                            >
                              {isShort ? `-${pct}%` : `+${pct}%`}
                            </button>
                          ),
                        )
                      : PCT_PRESETS.map((pct) => (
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
                      ref={primaryInputRef}
                      type="text"
                      inputMode="decimal"
                      aria-label="Take profit price"
                      value={tpStr}
                      onChange={(e) => {
                        touchedRef.current.tp = true;
                        setTpStr(e.target.value);
                        setErrorMsg(null);
                      }}
                      placeholder={
                        priceBasis === 'OPTION_MARK'
                          ? 'Optional TP option mark $'
                          : 'Optional TP underlying $'
                      }
                      className="w-full h-8 pl-6 pr-2.5 rounded-[4px] bg-[#141517] border border-white/[0.09] font-mono-num text-[#E8EAEE] placeholder:text-[#686F7B] focus:border-[#26A69A]/55 focus:outline-none"
                    />
                  </div>
                  <span className="font-mono-num text-data min-w-[60px] text-right text-[#33B8AB]">
                    {formatPctAway(tpSubCents, activeRefSubCents) ?? '—'}
                  </span>
                </div>
              </div>

              {/* Stop Loss Input */}
              <div className="rounded-[4px] bg-[#181A1E] border border-[#D1594D]/30 p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-data font-semibold text-[#DE6E62]">
                    Stop Loss ({activeBasisLabel} {slCondition === 'GTE' ? '≥' : '≤'})
                  </span>
                  <div className="flex items-center gap-1">
                    {priceBasis === 'OPTION_MARK' ? (
                      <>
                        {avgCostSubCents !== null && (
                          <button
                            type="button"
                            onClick={() => applyBreakevenPreset('sl')}
                            title={`Set Stop Loss to Breakeven ($${subCentsToInput(avgCostSubCents)} avg cost)`}
                            className="px-1.5 py-0.5 rounded-[4px] bg-[#352814] border border-[#D4A14B]/40 text-[#E8C684] hover:bg-[#46341A] font-mono-num text-compact font-semibold transition-colors"
                          >
                            BE
                          </button>
                        )}
                        {OPTION_SL_PCT_PRESETS.map((pct) => (
                          <button
                            key={`sl-mark-${pct}`}
                            type="button"
                            disabled={optionMarkSubCents <= 0}
                            onClick={() => applyPreset('sl', pct)}
                            className="px-1.5 py-0.5 rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/35 text-[#F2BCB6] hover:bg-[#4C2623] font-mono-num text-compact transition-colors disabled:opacity-40"
                          >
                            {isShort ? `+${pct}%` : `-${pct}%`}
                          </button>
                        ))}
                      </>
                    ) : (
                      PCT_PRESETS.map((pct) => (
                        <button
                          key={`sl-${pct}`}
                          type="button"
                          disabled={!spotDollars}
                          onClick={() => applyPreset('sl', pct)}
                          className="px-1.5 py-0.5 rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/35 text-[#F2BCB6] hover:bg-[#4C2623] font-mono-num text-compact transition-colors disabled:opacity-40"
                        >
                          {bullishExposure ? `-${pct}%` : `+${pct}%`}
                        </button>
                      ))
                    )}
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
                      aria-label="Stop loss price"
                      value={slStr}
                      onChange={(e) => {
                        touchedRef.current.sl = true;
                        setSlStr(e.target.value);
                        setErrorMsg(null);
                      }}
                      placeholder={
                        priceBasis === 'OPTION_MARK'
                          ? 'Optional SL option mark $'
                          : 'Optional SL underlying $'
                      }
                      className="w-full h-8 pl-6 pr-2.5 rounded-[4px] bg-[#141517] border border-white/[0.09] font-mono-num text-[#E8EAEE] placeholder:text-[#686F7B] focus:border-[#D1594D]/55 focus:outline-none"
                    />
                  </div>
                  <span className="font-mono-num text-data min-w-[60px] text-right text-[#DE6E62]">
                    {formatPctAway(slSubCents, activeRefSubCents) ?? '—'}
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
                  {priceBasis === 'OPTION_MARK' ? (
                    <>
                      {avgCostSubCents !== null && (
                        <button
                          type="button"
                          onClick={() => applyBreakevenPreset('single')}
                          title={`Set target to Breakeven ($${subCentsToInput(avgCostSubCents)} avg cost)`}
                          className="px-1.5 py-0.5 rounded-[4px] bg-[#352814] border border-[#D4A14B]/40 text-[#E8C684] hover:bg-[#46341A] font-mono-num text-compact font-semibold transition-colors"
                        >
                          BE
                        </button>
                      )}
                      {(singleCondition === 'GTE'
                        ? OPTION_TP_PCT_PRESETS_LONG
                        : OPTION_SL_PCT_PRESETS
                      ).map((pct) => (
                        <button
                          key={`single-mark-${pct}`}
                          type="button"
                          disabled={optionMarkSubCents <= 0}
                          onClick={() => applyPreset('single', pct)}
                          className="px-1.5 py-0.5 rounded-[4px] bg-[#1E2025] border border-white/[0.09] text-[#E8EAEE] hover:bg-[#262930] font-mono-num text-compact transition-colors disabled:opacity-40"
                        >
                          {singleCondition === 'GTE' ? `+${pct}%` : `-${pct}%`}
                        </button>
                      ))}
                    </>
                  ) : (
                    PCT_PRESETS.map((pct) => (
                      <button
                        key={`single-${pct}`}
                        type="button"
                        disabled={!spotDollars}
                        onClick={() => applyPreset('single', pct)}
                        className="px-1.5 py-0.5 rounded-[4px] bg-[#1E2025] border border-white/[0.09] text-[#E8EAEE] hover:bg-[#262930] font-mono-num text-compact transition-colors disabled:opacity-40"
                      >
                        {singleCondition === 'GTE' ? `+${pct}%` : `-${pct}%`}
                      </button>
                    ))
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#858C98] font-mono-num">
                    $
                  </span>
                  <input
                    ref={primaryInputRef}
                    type="text"
                    inputMode="decimal"
                    aria-label="Trigger target price"
                    value={singleTargetStr}
                    onChange={(e) => {
                      touchedRef.current.single = true;
                      setSingleTargetStr(e.target.value);
                      setErrorMsg(null);
                    }}
                    placeholder={`Trigger ${activeBasisLabel} price`}
                    className="w-full h-8 pl-6 pr-2.5 rounded-[4px] bg-[#141517] border border-white/[0.09] font-mono-num text-[#E8EAEE] placeholder:text-[#686F7B] focus:border-white/[0.25] focus:outline-none"
                  />
                </div>
                <span className="font-mono-num text-data min-w-[60px] text-right text-[#E8EAEE]">
                  {formatPctAway(singleSubCents, activeRefSubCents) ?? '—'}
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
                  Exit Size (
                  {privacyMode
                    ? `${exitPercent}% of ${PRIVACY_MASK_QTY}`
                    : `${exitQtyPreview} of ${position.quantity}×`}
                  )
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {EXIT_PERCENT_OPTIONS.map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => setExitPercent(pct)}
                      className={`h-7 px-0.5 rounded-[4px] font-mono-num text-compact font-semibold border transition-colors ${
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
                <div className="grid grid-cols-3 gap-1">
                  {CONFIRM_TICKS_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      title={opt.title}
                      onClick={() => setConfirmTicks(opt.value)}
                      className={`h-7 px-1 rounded-[4px] text-compact font-medium border transition-colors whitespace-nowrap ${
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
                          : privacyMode
                            ? exitPercent < 100
                              ? `Cancels working orders first, then flattens ${exitPercent}% of position`
                              : 'Cancels working orders first, then flattens entire position'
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
                  {privacyMode
                    ? exitPercent < 100
                      ? `Cancels working orders first, then flattens ${exitPercent}% of position`
                      : 'Cancels working orders first, then flattens entire position'
                    : exitPercent < 100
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
              <span>
                {privacyMode
                  ? redactSensitiveMessage(validationWarning ?? errorMsg ?? '')
                  : (validationWarning ?? errorMsg)}
              </span>
            </div>
          )}

          {/* Action Footer */}
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-compact text-[#9AA1AC] bg-[#181A1E] border border-white/[0.075] rounded-[4px] px-2 py-1">
              Checked locally every ~1.5s while app is running — keep computer awake
            </span>
            <button
              type="submit"
              data-testid="arm-trigger-btn"
              disabled={!canSubmit}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-[6px] bg-[#D4A14B] text-[#141517] hover:bg-[#DFB162] font-display font-bold whitespace-nowrap transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Zap className="w-3.5 h-3.5 text-[#141517]" />
              {submitting
                ? 'Arming…'
                : triggerMode === 'trail'
                  ? parsedTrailTpSubCents
                    ? 'Arm Trail + TP OCO'
                    : 'Arm Trailing Stop'
                  : triggerMode === 'oco' && tpSubCents && slSubCents
                    ? 'Arm OCO Bracket'
                    : 'Arm Trigger'}
            </button>
          </div>
          </form>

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
                  const isOptionMark = trig.priceBasis === 'OPTION_MARK';
                  const isTrail =
                    trig.trailOffsetSubCents != null || trig.trailPercentBps != null;
                  const refSpotSubCents = isOptionMark
                    ? optionMarkSubCents > 0
                      ? optionMarkSubCents
                      : (trig.lastObservedUnderlyingSubCents ?? null)
                    : underlyingPriceSubCents;
                  const away = formatPctAway(trig.targetUnderlyingSubCents, refSpotSubCents);
                  const trailBadgeText =
                    trig.trailPercentBps != null && trig.trailPercentBps > 0
                      ? `TRAIL ${formatTrailBps(trig.trailPercentBps)}`
                      : trig.trailOffsetSubCents != null && trig.trailOffsetSubCents > 0
                        ? `TRAIL ${trig.positionType === 'short' ? '+' : '-'}$${formatSubCentsPlain(trig.trailOffsetSubCents)}`
                        : null;
                  const isExit = !trig.triggerRole || trig.triggerRole === 'EXIT';
                  const trigProfitsOnRise = isOptionMark
                    ? trig.positionType === 'long'
                    : bullishExposure;
                  const isFavorableDir = isExit
                    ? trigProfitsOnRise
                      ? trig.condition === 'GTE'
                      : trig.condition === 'LTE'
                    : trig.condition === 'GTE';
                  const isBusy =
                    cancellingId === trig.id ||
                    (Boolean(cancellingGroupId) && trig.ocoGroupId === cancellingGroupId) ||
                    trig.status === 'TRIGGERED';
                  return (
                    <div
                      key={trig.id}
                      className="rounded-[4px] bg-[#181A1E] border border-[#D4A14B]/30 px-2.5 py-2 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 font-mono-num text-xs font-semibold text-[#E8EAEE]">
                          <span
                            className={
                              isTrail
                                ? 'text-[#E8C684]'
                                : isFavorableDir
                                  ? 'text-[#33B8AB]'
                                  : 'text-[#DE6E62]'
                            }
                          >
                            {isOptionMark ? 'Mark' : resolveIndexQuoteSymbol(trig.underlyingSymbol)}{' '}
                            {trig.condition === 'GTE' ? '≥' : '≤'} $
                            {subCentsToInput(trig.targetUnderlyingSubCents)}
                          </span>
                          {away && <span className="text-compact text-[#9AA1AC]">({away})</span>}
                          {trailBadgeText && (
                            <span className="text-2xs px-1 py-px rounded-[3px] bg-[#352814] border border-[#D4A14B]/45 text-[#E8C684]">
                              {trailBadgeText}
                            </span>
                          )}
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
                          {isTrail &&
                            trig.trailWatermarkSubCents != null &&
                            trig.trailWatermarkSubCents > 0 && (
                              <span className="text-[#E8C684]">
                                {' '}
                                · {trig.positionType === 'short' ? 'Low' : 'Peak'} $
                                {formatSubCentsPlain(trig.trailWatermarkSubCents)}
                              </span>
                            )}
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
                          onClick={() => void handleCancel(trig.id, false, trig.ocoGroupId)}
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
                            onClick={() => void handleCancel(trig.id, true, trig.ocoGroupId)}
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
