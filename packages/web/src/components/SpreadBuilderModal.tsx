import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeDte,
  resolveIndexQuoteSymbol,
  resolveOptionSessionRouting,
  roundToTick,
  SPREAD_STRATEGY_TEMPLATES,
  stepPriceByTicks,
  SUBCENTS_PER_DOLLAR,
  type BrokerOrder,
  type LocalOrderRecord,
  type MinTicks,
  type OptionAction,
  type OptionContractQuote,
  type OptionType,
  type SpreadStrategyTemplateId,
} from '@better-robinhood/shared';
import { AlertTriangle, CheckCircle2, Layers, Minus, Plus, Trash2, X } from 'lucide-react';
import { ApiError, cockpitApi } from '../api/client';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import {
  buildStrategyPresetLegs,
  computeComboGreeks,
  computeComboPayoff,
  computeComboQuotes,
  quoteToSpreadLeg,
  resolveSpreadMinTicks,
  type SpreadLegInput,
} from '../lib/spreadAnalytics';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';
import { CockpitSelect, type CockpitSelectOption } from './CockpitSelect';
import {
  PRIVACY_MASK_ACCOUNT,
  PRIVACY_MASK_AMOUNT,
  PRIVACY_MASK_QTY,
  redactSensitiveMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import {
  formatDteBadge,
  formatExpNumeric,
  formatStrikeCompact,
  formatSubCentsPlain,
  generateUuidV4,
  maskAccountNumber,
} from '../utils/format';
import { ComboPayoffChart } from './ComboPayoffChart';
import { HoldConfirmButton } from './HoldConfirmButton';
import { TickerLogo } from './TickerLogo';

const SPREAD_ACTION_SELECT_OPTIONS: readonly CockpitSelectOption<OptionAction>[] = [
  { value: 'BTO', label: 'BTO', hint: 'Buy Open', tone: 'bull' },
  { value: 'BTC', label: 'BTC', hint: 'Buy Close', tone: 'bull' },
  { value: 'STO', label: 'STO', hint: 'Sell Open', tone: 'bear' },
  { value: 'STC', label: 'STC', hint: 'Sell Close', tone: 'bear' },
];

export interface MultiLegOrderSubmittedPayload {
  order: LocalOrderRecord;
  brokerOrder: BrokerOrder | null;
  idempotentReplay: boolean;
}

export interface SpreadBuilderModalProps {
  /** Underlying ticker symbol (e.g. 'SPY') */
  symbol: string;
  /** Current underlying spot price in sub-cents (e.g. 5850000 = $585.00) */
  underlyingPriceSubCents: number;
  /** Live option chain quotes for the active symbol (may span 1 or multiple expirations) */
  quotes: OptionContractQuote[];
  /** Currently selected expiration date (YYYY-MM-DD), used as default for strategy presets */
  selectedExpiration?: string;
  /** Active brokerage account number */
  accountNumber: string;
  /** Execution safety mode (SAFE / ARMED_HOLD / ARMED_ONE_CLICK) */
  safetyMode: ExecutionSafetyMode;
  /** Whether quotes are currently frozen */
  isFrozenQuotes: boolean;
  /** Whether LIVE trading mode is armed */
  isLiveMode: boolean;
  /** Whether the selected account is agentic-tradable */
  isAccountTradable: boolean;
  /** Optional authoritative server epoch ms (minute-bucketed) for session & DTE calculations */
  serverNowMs?: number;
  /** Optional initial strategy template to load on open */
  initialStrategy?: SpreadStrategyTemplateId;
  /** Callback fired after a multi-leg spread order is accepted by the server */
  onOrderSubmitted?: (result: MultiLegOrderSubmittedPayload) => void;
  /** Close handler */
  onClose: () => void;
}

const QUICK_QTY_PRESETS = [1, 2, 5, 10];

export const SpreadBuilderModal: React.FC<SpreadBuilderModalProps> = ({
  symbol,
  underlyingPriceSubCents,
  quotes,
  selectedExpiration,
  accountNumber,
  safetyMode,
  isFrozenQuotes,
  isLiveMode,
  isAccountTradable,
  serverNowMs,
  initialStrategy = 'bull_call_spread',
  onOrderSubmitted,
  onClose,
}) => {
  const isPaper = useIsPaperTheme();
  const privacyMode = usePrivacyMode();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [localMinuteMs, setLocalMinuteMs] = useState<number>(
    () => Math.floor(Date.now() / 60_000) * 60_000,
  );
  const effectiveNowMinuteMs =
    serverNowMs && serverNowMs > 0
      ? Math.floor(serverNowMs / 60_000) * 60_000
      : localMinuteMs;

  useEffect(() => {
    if (serverNowMs && serverNowMs > 0) return;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    const msIntoMinute = Date.now() % 60_000;
    const delayToNextMinute = Math.max(250, 60_000 - msIntoMinute + 50);
    const timeoutId = setTimeout(() => {
      setLocalMinuteMs(Math.floor(Date.now() / 60_000) * 60_000);
      intervalId = setInterval(() => {
        setLocalMinuteMs(Math.floor(Date.now() / 60_000) * 60_000);
      }, 60_000);
    }, delayToNextMinute);
    return () => {
      clearTimeout(timeoutId);
      if (intervalId !== null) clearInterval(intervalId);
    };
  }, [serverNowMs]);

  const underlyingDollars =
    Number.isFinite(underlyingPriceSubCents) && underlyingPriceSubCents > 0
      ? underlyingPriceSubCents / SUBCENTS_PER_DOLLAR
      : 100;

  const [strategy, setStrategy] = useState<SpreadStrategyTemplateId>(initialStrategy);
  const [legs, setLegs] = useState<SpreadLegInput[]>(() =>
    buildStrategyPresetLegs(initialStrategy, quotes, underlyingDollars, selectedExpiration),
  );
  const [quantity, setQuantity] = useState<number>(1);
  const [qtyInput, setQtyInput] = useState<string>('1');
  const [ratioDrafts, setRatioDrafts] = useState<Record<string, string>>({});
  const [timeInForce, setTimeInForce] = useState<'gfd' | 'gtc'>('gfd');
  const [directionOverride, setDirectionOverride] = useState<'debit' | 'credit' | null>(null);
  const [manualPriceLocked, setManualPriceLocked] = useState<boolean>(false);
  const [limitPriceSubCents, setLimitPriceSubCents] = useState<number>(() => {
    const initQuoteById = new Map<string, OptionContractQuote>();
    for (const q of quotes) initQuoteById.set(q.optionId, q);
    const initMinTicks = resolveSpreadMinTicks(
      legs.map((l) => initQuoteById.get(l.optionId)?.minTicks),
    );
    const mid = computeComboQuotes(legs, initMinTicks).midSubCents;
    return mid > 0 ? (roundToTick(Math.max(100, mid), initMinTicks, 'nearest') as number) : 0;
  });
  const [priceInput, setPriceInput] = useState<string>(() =>
    formatSubCentsPlain(limitPriceSubCents),
  );
  const [submitting, setSubmitting] = useState<boolean>(false);
  const submittingRef = useRef<boolean>(false);
  const refIdRef = useRef<{ key: string; refId: string } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submittedResult, setSubmittedResult] = useState<MultiLegOrderSubmittedPayload | null>(null);

  // Focus & Escape handling (stable onCloseRef + [] deps so WS snapshot re-renders never steal focus)
  useEffect(() => {
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => dialogRef.current?.focus());
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!submittingRef.current) onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown, true);
      if (prevFocus && document.contains(prevFocus)) prevFocus.focus();
    };
  }, []);

  // Index quotes by optionId for live refresh & fast lookups
  const quoteById = useMemo(() => {
    const map = new Map<string, OptionContractQuote>();
    for (const q of quotes) map.set(q.optionId, q);
    return map;
  }, [quotes]);

  const availableExpirations = useMemo(() => {
    return Array.from(new Set(quotes.map((q) => q.expirationDate)))
      .sort()
      .map((exp) => ({
        exp,
        label: `${formatExpNumeric(exp)} (${formatDteBadge(computeDte(exp, effectiveNowMinuteMs))})`,
      }));
  }, [quotes, effectiveNowMinuteMs]);

  // Refresh leg prices/Greeks live when quotes stream updates
  const liveLegs = useMemo<SpreadLegInput[]>(() => {
    return legs.map((leg) => {
      const fresh = quoteById.get(leg.optionId);
      if (!fresh) return leg;
      return quoteToSpreadLeg(fresh, leg.action, leg.ratio, leg.id, effectiveNowMinuteMs);
    });
  }, [legs, quoteById, effectiveNowMinuteMs]);

  const spreadMinTicks = useMemo(
    () => resolveSpreadMinTicks(liveLegs.map((l) => quoteById.get(l.optionId)?.minTicks)),
    [liveLegs, quoteById],
  );
  const comboQuotes = useMemo(
    () => computeComboQuotes(liveLegs, spreadMinTicks),
    [liveLegs, spreadMinTicks],
  );
  const effectiveDirection: 'debit' | 'credit' = directionOverride ?? comboQuotes.direction;
  const comboGreeks = useMemo(() => computeComboGreeks(liveLegs, quantity), [liveLegs, quantity]);

  const payoff = useMemo(
    () =>
      computeComboPayoff(liveLegs, {
        netPriceDollars: Math.max(0.01, limitPriceSubCents / SUBCENTS_PER_DOLLAR),
        direction: effectiveDirection,
        underlyingPrice: underlyingDollars,
        quantity,
      }),
    [liveLegs, limitPriceSubCents, effectiveDirection, underlyingDollars, quantity],
  );

  const has0dteLeg = useMemo(
    () => liveLegs.some((l) => computeDte(l.expirationDate, effectiveNowMinuteMs) === 0),
    [liveLegs, effectiveNowMinuteMs],
  );

  const { isExtendedOrAllHours, isLiveGth } = useMemo(() => {
    const nowMs = effectiveNowMinuteMs;
    const upperSym = symbol.trim().toUpperCase();
    if (liveLegs.length === 0) {
      const hasLiveOvernightMark = quotes.some(
        (q) => q.overnightMarkOnly && !q.overnightStaleRth && q.markSubCents > 0,
      );
      const routing = resolveOptionSessionRouting({
        nowMs,
        symbol: upperSym,
        expirationDate: selectedExpiration,
        overnightMarkOnly: hasLiveOvernightMark,
        markSubCents: hasLiveOvernightMark ? 1 : 0,
      });
      return {
        isExtendedOrAllHours: routing.isExtendedOrAllHours,
        isLiveGth: routing.isLiveGth,
      };
    }
    let anyExtendedCurb = false;
    let anyClosed = false;
    let anyRth = false;
    let anyLiveOvernightMark = false;
    let allLegsAllHoursEligible = true;
    for (const leg of liveLegs) {
      const legQuote = quoteById.get(leg.optionId);
      const legSym = (leg.symbol || upperSym).trim().toUpperCase();
      const routing = resolveOptionSessionRouting({
        nowMs,
        symbol: legSym,
        expirationDate: leg.expirationDate,
        settleOnOpen: legQuote?.settleOnOpen,
        overnightMarkOnly: legQuote?.overnightMarkOnly,
        overnightStaleRth: legQuote?.overnightStaleRth,
        markSubCents: legQuote?.markSubCents,
      });
      if (routing.session.state === 'EXTENDED_CURB') {
        anyExtendedCurb = true;
      } else if (routing.session.state === 'CLOSED') {
        anyClosed = true;
      } else if (routing.isRthSession) {
        anyRth = true;
      }
      if (routing.hasGthLiveMark) {
        anyLiveOvernightMark = true;
      }
      if (!routing.allHoursEligible) {
        allLegsAllHoursEligible = false;
      }
    }
    const liveGth =
      (anyExtendedCurb || (!anyRth && anyLiveOvernightMark)) && allLegsAllHoursEligible;
    const allHoursQueued = !liveGth && anyClosed && allLegsAllHoursEligible;
    return {
      isExtendedOrAllHours: liveGth || allHoursQueued,
      isLiveGth: liveGth,
    };
  }, [symbol, selectedExpiration, liveLegs, quoteById, quotes, effectiveNowMinuteMs]);
  const effectiveMarketHours: 'regular_hours' | 'regular_curb_hours' = isExtendedOrAllHours
    ? 'regular_curb_hours'
    : 'regular_hours';

  const hasDuplicateContracts = useMemo(() => {
    const seen = new Set<string>();
    for (const l of liveLegs) {
      if (seen.has(l.optionId)) return true;
      seen.add(l.optionId);
    }
    return false;
  }, [liveLegs]);

  const resolveMinTicksForLegs = useCallback(
    (targetLegs: readonly SpreadLegInput[]): MinTicks =>
      resolveSpreadMinTicks(targetLegs.map((l) => quoteById.get(l.optionId)?.minTicks)),
    [quoteById],
  );

  const syncPriceFromSubCents = useCallback(
    (subCents: number, minTicksOverride?: MinTicks) => {
      const rounded = roundToTick(
        Math.max(100, subCents),
        minTicksOverride ?? spreadMinTicks,
        'nearest',
      ) as number;
      setLimitPriceSubCents(rounded);
      setPriceInput(formatSubCentsPlain(rounded));
    },
    [spreadMinTicks],
  );

  // Auto-seed preset legs when quotes arrive after opening with an empty chain
  useEffect(() => {
    if (legs.length > 0 || quotes.length === 0) return;
    const seeded = buildStrategyPresetLegs(
      strategy,
      quotes,
      underlyingDollars,
      selectedExpiration,
    );
    if (seeded.length > 0) {
      setLegs(seeded);
      setDirectionOverride(null);
      setManualPriceLocked(false);
      const mt = resolveMinTicksForLegs(seeded);
      syncPriceFromSubCents(computeComboQuotes(seeded, mt).midSubCents, mt);
    }
  }, [
    legs.length,
    quotes,
    strategy,
    underlyingDollars,
    selectedExpiration,
    syncPriceFromSubCents,
    resolveMinTicksForLegs,
  ]);

  // If leg minTicks hydrate/change (e.g. nickel/dime options), re-align any strictly off-tick limit price
  useEffect(() => {
    if (limitPriceSubCents <= 0 || liveLegs.length === 0) return;
    const aligned = roundToTick(Math.max(100, limitPriceSubCents), spreadMinTicks, 'nearest') as number;
    if (aligned !== limitPriceSubCents) {
      setLimitPriceSubCents(aligned);
      setPriceInput(formatSubCentsPlain(aligned));
    }
  }, [limitPriceSubCents, liveLegs.length, spreadMinTicks]);

  const applyQuantity = useCallback((nextQty: number) => {
    const clamped = Math.max(1, Math.trunc(nextQty));
    setQuantity(clamped);
    setQtyInput(String(clamped));
  }, []);

  const handleSelectStrategy = (templateId: SpreadStrategyTemplateId) => {
    if (templateId === 'calendar' && availableExpirations.length < 2) {
      setErrorMsg('Calendar spread requires quotes from at least 2 expirations.');
      return;
    }
    setStrategy(templateId);
    setDirectionOverride(null);
    setManualPriceLocked(false);
    setErrorMsg(null);
    setSubmittedResult(null);
    if (templateId === 'custom') return;
    const presetLegs = buildStrategyPresetLegs(
      templateId,
      quotes,
      underlyingDollars,
      selectedExpiration,
    );
    if (presetLegs.length > 0) {
      setLegs(presetLegs);
      setRatioDrafts({});
      const mt = resolveMinTicksForLegs(presetLegs);
      const q = computeComboQuotes(presetLegs, mt);
      syncPriceFromSubCents(q.midSubCents, mt);
    }
  };

  const getQuotesForExpAndSide = useCallback(
    (exp: string, side: OptionType): OptionContractQuote[] =>
      quotes
        .filter((q) => q.expirationDate === exp && q.optionType === side)
        .sort((a, b) => a.strikeSubCents - b.strikeSubCents),
    [quotes],
  );

  const commitLegsChange = (nextLegs: SpreadLegInput[]) => {
    setLegs(nextLegs);
    setDirectionOverride(null);
    if (!manualPriceLocked && nextLegs.length > 0) {
      const mt = resolveMinTicksForLegs(nextLegs);
      syncPriceFromSubCents(computeComboQuotes(nextLegs, mt).midSubCents, mt);
    }
  };

  const handleUpdateLeg = (
    legId: string,
    patch: Partial<{
      action: OptionAction;
      optionType: OptionType;
      expirationDate: string;
      optionId: string;
      ratio: number;
    }>,
  ) => {
    setStrategy('custom');
    setSubmittedResult(null);
    setErrorMsg(null);
    const nextLegs = liveLegs.map((leg) => {
      if (leg.id !== legId) return leg;
      const nextAction = patch.action ?? leg.action;
      const nextRatio =
        patch.ratio !== undefined ? Math.max(1, Math.min(10, patch.ratio)) : leg.ratio;

      if (patch.optionId) {
        const matched = quoteById.get(patch.optionId);
        if (matched) return quoteToSpreadLeg(matched, nextAction, nextRatio, leg.id, effectiveNowMinuteMs);
      }

      if (patch.optionType !== undefined || patch.expirationDate !== undefined) {
        const targetExp = patch.expirationDate ?? leg.expirationDate;
        const targetType = patch.optionType ?? leg.optionType;
        const candidates = getQuotesForExpAndSide(targetExp, targetType);
        if (candidates.length > 0) {
          let closest = candidates[0]!;
          let bestDist = Math.abs(closest.strikeSubCents / SUBCENTS_PER_DOLLAR - leg.strike);
          for (const c of candidates) {
            const d = Math.abs(c.strikeSubCents / SUBCENTS_PER_DOLLAR - leg.strike);
            if (d < bestDist) {
              closest = c;
              bestDist = d;
            }
          }
          return quoteToSpreadLeg(closest, nextAction, nextRatio, leg.id, effectiveNowMinuteMs);
        }
      }

      return { ...leg, action: nextAction, ratio: nextRatio };
    });
    commitLegsChange(nextLegs);
  };

  const handleAddLeg = () => {
    if (liveLegs.length >= 4 || quotes.length === 0) return;
    const usedIds = new Set(liveLegs.map((l) => l.optionId));
    const defaultExp =
      selectedExpiration ?? availableExpirations[0]?.exp ?? quotes[0]!.expirationDate;
    const candidate =
      quotes.find((q) => q.expirationDate === defaultExp && !usedIds.has(q.optionId)) ??
      quotes.find((q) => !usedIds.has(q.optionId));
    if (!candidate) return;
    setStrategy('custom');
    setSubmittedResult(null);
    setErrorMsg(null);
    const nextLegs = [
      ...liveLegs,
      quoteToSpreadLeg(
        candidate,
        'BTO',
        1,
        `leg-${Date.now()}-${liveLegs.length + 1}`,
        effectiveNowMinuteMs,
      ),
    ];
    commitLegsChange(nextLegs);
  };

  const handleRemoveLeg = (legId: string) => {
    if (liveLegs.length <= 2) return;
    setStrategy('custom');
    setSubmittedResult(null);
    setErrorMsg(null);
    setRatioDrafts((prev) => {
      if (!(legId in prev)) return prev;
      const next = { ...prev };
      delete next[legId];
      return next;
    });
    const nextLegs = liveLegs.filter((l) => l.id !== legId);
    commitLegsChange(nextLegs);
  };

  const handlePriceInputChange = (val: string) => {
    setPriceInput(val);
    setManualPriceLocked(true);
    const cleaned = val.replace(/[^0-9.]/g, '');
    const parsed = Number.parseFloat(cleaned);
    if (Number.isFinite(parsed) && parsed > 0) {
      const sub = Math.round(parsed * SUBCENTS_PER_DOLLAR);
      setLimitPriceSubCents(roundToTick(sub, spreadMinTicks, 'nearest') as number);
    } else {
      setLimitPriceSubCents(0);
    }
  };

  const handlePriceInputBlur = () => {
    if (limitPriceSubCents > 0) {
      setPriceInput(formatSubCentsPlain(limitPriceSubCents));
    } else if (comboQuotes.midSubCents > 0) {
      setManualPriceLocked(false);
      syncPriceFromSubCents(comboQuotes.midSubCents);
    }
  };

  const legsKey = useMemo(
    () => liveLegs.map((l) => `${l.optionId}:${l.action}:${l.ratio}`).join('|'),
    [liveLegs],
  );
  const spreadPayloadKey = `${accountNumber}:${symbol.trim().toUpperCase()}:${strategy}:${effectiveDirection}:${quantity}:${limitPriceSubCents}:${timeInForce}:${effectiveMarketHours}:${legsKey}`;
  const hasShortOpenLeg = useMemo(
    () => liveLegs.some((l) => l.action === 'STO'),
    [liveLegs],
  );
  const hasStaleOvernightRthLeg = useMemo(
    () => liveLegs.some((l) => Boolean(quoteById.get(l.optionId)?.overnightStaleRth)),
    [liveLegs, quoteById],
  );

  const normTargetSymbol = resolveIndexQuoteSymbol(symbol);
  const allLegsMatchSymbol = liveLegs.every(
    (l) => resolveIndexQuoteSymbol(l.symbol) === normTargetSymbol && quoteById.has(l.optionId),
  );
  const canSubmit =
    !submitting &&
    !isFrozenQuotes &&
    !hasStaleOvernightRthLeg &&
    isLiveMode &&
    isAccountTradable &&
    Boolean(accountNumber) &&
    liveLegs.length >= 2 &&
    liveLegs.length <= 4 &&
    allLegsMatchSymbol &&
    !hasDuplicateContracts &&
    quantity >= 1 &&
    limitPriceSubCents > 0;

  const handleSubmit = async () => {
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    setSubmittedResult(null);

    if (!refIdRef.current || refIdRef.current.key !== spreadPayloadKey) {
      refIdRef.current = { key: spreadPayloadKey, refId: generateUuidV4() };
    }
    const refId = refIdRef.current.refId;

    try {
      const body = await cockpitApi.submitMultiLegOrder({
        refId,
        intent: {
          accountNumber,
          symbol: symbol.trim().toUpperCase(),
          strategy,
          direction: effectiveDirection,
          quantity,
          limitPriceSubCents,
          timeInForce,
          marketHours: effectiveMarketHours,
          ack0dte: true,
          ackWideSpread: false,
          legs: liveLegs.map((l) => ({
            optionId: l.optionId,
            symbol: l.symbol.trim().toUpperCase(),
            strikeSubCents: Math.round(l.strike * SUBCENTS_PER_DOLLAR),
            expirationDate: l.expirationDate,
            optionType: l.optionType,
            action: l.action,
            ratioQuantity: l.ratio,
          })),
        },
      });

      if (!body?.ok || !body.order) {
        const blockedChecks = body?.evaluation?.checks
          ?.filter((c) => !c.allowed)
          .map((c) => c.message)
          .join(' · ');
        throw new Error(blockedChecks || body?.error || body?.message || 'Spread order failed');
      }

      refIdRef.current = null;
      const result: MultiLegOrderSubmittedPayload = {
        order: body.order,
        brokerOrder: body.brokerOrder ?? null,
        idempotentReplay: Boolean(body.idempotentReplay),
      };
      setSubmittedResult(result);
      onOrderSubmitted?.(result);
    } catch (err) {
      if (err instanceof ApiError && err.details && typeof err.details === 'object') {
        const details = err.details as {
          evaluation?: { checks?: Array<{ allowed: boolean; message: string }> };
        };
        const blockedChecks = details.evaluation?.checks
          ?.filter((c) => !c.allowed)
          .map((c) => c.message)
          .join(' · ');
        if (blockedChecks) {
          setErrorMsg(blockedChecks);
          return;
        }
      }
      setErrorMsg(err instanceof Error ? err.message : 'Failed to submit multi-leg order');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const totalOrderDollars = (limitPriceSubCents / SUBCENTS_PER_DOLLAR) * quantity * 100;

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
        aria-label={`Multi-Leg Spread Builder · ${symbol}`}
        className={`animate-mode-pop w-full max-w-[820px] max-h-[92vh] flex flex-col rounded-[6px] border overflow-hidden focus:outline-none ${
          isPaper
            ? 'bg-[#F6F3EB] border-[#181A1E]/15 text-[#181A1E]'
            : 'cockpit-elevated border-white/[0.11] text-[#E8EAEE]'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className={`shrink-0 px-4 py-3 border-b flex items-center justify-between gap-2 ${
            isPaper
              ? 'bg-[#EFECE4] border-[#181A1E]/10'
              : 'bg-[#181A1E] border-white/[0.075]'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Layers className="w-4 h-4 text-[#26A69A] shrink-0" />
            <TickerLogo symbol={symbol} size={18} />
            <h2 className="font-display font-bold text-sm truncate">
              {symbol} Multi-Leg Spread Builder
            </h2>
            <span className="font-mono-num text-compact px-1.5 py-0.5 rounded-[4px] bg-white/[0.06] text-[#9BA1AE] shrink-0">
              Spot ${underlyingDollars.toFixed(2)}
            </span>
            <span
              className={`px-1.5 py-0.5 rounded-[4px] border font-mono-num text-2xs font-bold uppercase shrink-0 ${
                effectiveDirection === 'credit'
                  ? 'bg-[#163834] border-[#26A69A]/40 text-[#A7E6DF]'
                  : 'bg-[#2C2416] border-[#E6C27D]/40 text-[#F3D89E]'
              }`}
            >
              Net {effectiveDirection}
            </span>
            {isExtendedOrAllHours && (
              <span
                data-testid="spread-gth-badge"
                title={
                  isLiveGth
                    ? 'Routing via Cboe GTH / Curb extended session (regular_curb_hours)'
                    : 'Routing via All-Hours Cboe index session (regular_curb_hours)'
                }
                className={`px-1.5 py-0.5 rounded-[4px] border font-mono-num text-2xs font-bold uppercase shrink-0 ${
                  isPaper
                    ? 'bg-[#26A69A]/15 border-[#1E7E74]/40 text-[#135952]'
                    : 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#64CFC4]'
                }`}
              >
                GTH EXT
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close spread builder"
            className="p-1.5 rounded-[4px] hover:bg-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll p-4 space-y-3.5 text-xs">
          {/* Strategy Quick-Picker */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-compact uppercase tracking-wider font-semibold text-[#858C98]">
                Strategy Template
              </span>
              <span className="text-2xs text-[#7A8190]">
                {SPREAD_STRATEGY_TEMPLATES.find((t) => t.id === strategy)?.description}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {SPREAD_STRATEGY_TEMPLATES.map((tpl) => {
                const active = tpl.id === strategy;
                const disabled = tpl.id === 'calendar' && availableExpirations.length < 2;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    disabled={disabled}
                    title={
                      disabled
                        ? 'Calendar spread requires quotes from at least 2 expirations'
                        : tpl.description
                    }
                    onClick={() => handleSelectStrategy(tpl.id)}
                    className={`h-7 px-2.5 rounded-[4px] border font-mono-num text-compact transition-colors disabled:opacity-35 disabled:cursor-not-allowed ${
                      active
                        ? isPaper
                          ? 'bg-[#181A1E] border-[#181A1E] text-[#F6F3EB] font-bold'
                          : 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517] font-bold'
                        : isPaper
                          ? 'bg-[#EFECE4] border-[#181A1E]/10 text-[#5C626E] hover:text-[#181A1E]'
                          : 'bg-[#181A1E] border-white/[0.08] text-[#9BA1AE] hover:text-[#E8EAEE] hover:border-white/[0.16]'
                    }`}
                  >
                    {tpl.shortName}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Legs Table */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-compact uppercase tracking-wider font-semibold text-[#858C98]">
                Legs ({liveLegs.length} / 4)
              </span>
              <button
                type="button"
                disabled={liveLegs.length >= 4 || quotes.length === 0}
                onClick={handleAddLeg}
                className="h-6 px-2 rounded-[4px] border border-white/[0.12] bg-[#181A1E] hover:bg-white/[0.06] text-[#E8EAEE] font-mono-num text-2xs font-semibold inline-flex items-center gap-1 disabled:opacity-35"
              >
                <Plus className="w-3 h-3" />
                Add Leg
              </button>
            </div>

            {liveLegs.length === 0 ? (
              <div className="rounded-[6px] border border-white/[0.08] bg-[#181A1E]/60 py-6 text-center font-mono-num text-data text-[#7A8190]">
                No option quotes loaded for {symbol}. Open an option chain first.
              </div>
            ) : (
              <div className="rounded-[6px] border border-white/[0.08] divide-y divide-white/[0.05] bg-[#181A1E]/70 overflow-hidden">
                {liveLegs.map((leg, idx) => {
                  const strikeOptions = getQuotesForExpAndSide(leg.expirationDate, leg.optionType);
                  const legQuote = quoteById.get(leg.optionId);
                  const isLegGthMarkOnly = Boolean(
                    legQuote?.overnightMarkOnly && !legQuote.overnightStaleRth,
                  );
                  const isBuy = leg.action === 'BTO' || leg.action === 'BTC';
                  return (
                    <div
                      key={leg.id}
                      className="px-2.5 py-2 flex flex-wrap items-center gap-2 font-mono-num text-compact"
                    >
                      <span className="w-4 text-2xs text-[#646A75] font-semibold">#{idx + 1}</span>

                      {/* Action */}
                      <CockpitSelect
                        aria-label={`Leg ${idx + 1} action`}
                        value={leg.action}
                        options={SPREAD_ACTION_SELECT_OPTIONS}
                        onChange={(next) => handleUpdateLeg(leg.id, { action: next })}
                        size="sm"
                        mono
                        minMenuWidth={132}
                        triggerClassName={`font-bold ${
                          isBuy
                            ? 'cockpit-select-trigger-bull'
                            : 'cockpit-select-trigger-bear'
                        }`}
                      />

                      {/* Call / Put */}
                      <div className="inline-flex rounded-[4px] border border-white/[0.10] overflow-hidden">
                        {(['call', 'put'] as OptionType[]).map((side) => (
                          <button
                            key={side}
                            type="button"
                            onClick={() => handleUpdateLeg(leg.id, { optionType: side })}
                            className={`h-7 px-2 text-2xs font-bold uppercase transition-colors ${
                              leg.optionType === side
                                ? 'bg-[#E8EAEE] text-[#141517]'
                                : 'bg-[#141517] text-[#8F95A0] hover:text-[#E8EAEE]'
                            }`}
                          >
                            {side === 'call' ? 'C' : 'P'}
                          </button>
                        ))}
                      </div>

                      {/* Expiration */}
                      <CockpitSelect
                        aria-label={`Leg ${idx + 1} expiration`}
                        value={leg.expirationDate}
                        options={availableExpirations.map(({ exp, label }) => ({
                          value: exp,
                          label,
                        }))}
                        onChange={(next) => handleUpdateLeg(leg.id, { expirationDate: next })}
                        size="sm"
                        mono
                        minMenuWidth={128}
                      />

                      {/* Strike */}
                      <CockpitSelect
                        aria-label={`Leg ${idx + 1} strike`}
                        value={leg.optionId}
                        options={strikeOptions.map((q) => ({
                          value: q.optionId,
                          label: `$${formatStrikeCompact(q.strikeSubCents)}${q.optionType === 'call' ? 'C' : 'P'}`,
                        }))}
                        onChange={(next) => handleUpdateLeg(leg.id, { optionId: next })}
                        size="sm"
                        mono
                        minMenuWidth={108}
                        triggerClassName="font-semibold min-w-[92px]"
                      />

                      {/* Ratio */}
                      <label className="inline-flex items-center gap-1 text-2xs text-[#858C98]">
                        <span>×</span>
                        <input
                          type="text"
                          inputMode="numeric"
                          aria-label={`Leg ${idx + 1} ratio`}
                          value={ratioDrafts[leg.id] ?? String(leg.ratio)}
                          onChange={(e) => {
                            const raw = e.target.value.replace(/[^0-9]/g, '');
                            setRatioDrafts((prev) => ({ ...prev, [leg.id]: raw }));
                            const parsed = Number.parseInt(raw, 10);
                            if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 10) {
                              handleUpdateLeg(leg.id, { ratio: parsed });
                            }
                          }}
                          onBlur={() => {
                            const raw = ratioDrafts[leg.id];
                            if (raw !== undefined) {
                              const parsed = Number.parseInt(raw, 10);
                              const clamped = Number.isFinite(parsed)
                                ? Math.max(1, Math.min(10, parsed))
                                : 1;
                              if (clamped !== leg.ratio) {
                                handleUpdateLeg(leg.id, { ratio: clamped });
                              }
                              setRatioDrafts((prev) => {
                                const next = { ...prev };
                                delete next[leg.id];
                                return next;
                              });
                            }
                          }}
                          className="w-11 h-7 px-1.5 text-center rounded-[4px] border border-white/[0.10] bg-[#141517] text-[#E8EAEE]"
                        />
                      </label>

                      {/* Live Quote & Delta */}
                      <div className="ml-auto flex items-center gap-2 tabular-nums text-2xs">
                        {isLegGthMarkOnly ? (
                          <span
                            title="GTH 15s overnight mark (NBBO bid/ask paused outside RTH)"
                            className="text-[#64CFC4]"
                          >
                            Mark ${leg.mark.toFixed(2)}
                          </span>
                        ) : (
                          <>
                            <span className="text-[#33B8AB]">${leg.bid.toFixed(2)}</span>
                            <span className="text-[#5E6472]">/</span>
                            <span className="text-[#DE6E62]">${leg.ask.toFixed(2)}</span>
                          </>
                        )}
                        {leg.delta != null && Number.isFinite(leg.delta) && (
                          <span className="text-[#7A8190] min-w-[42px] text-right">
                            Δ {leg.delta.toFixed(2)}
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={liveLegs.length <= 2}
                          onClick={() => handleRemoveLeg(leg.id)}
                          aria-label={`Remove leg ${idx + 1}`}
                          className="p-1 rounded-[4px] text-[#7A8190] hover:text-[#DE6E62] hover:bg-white/[0.06] disabled:opacity-25"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {hasDuplicateContracts && (
              <div className="rounded-[4px] bg-[#3B1E1C] border border-[#D1594D]/40 px-2.5 py-1.5 text-2xs text-[#F2BCB6] flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>Duplicate contract detected — each leg must reference a distinct strike/expiration.</span>
              </div>
            )}
          </div>

          {/* Embedded Combo Payoff Diagram */}
          <ComboPayoffChart payoff={payoff} underlyingPrice={underlyingDollars} height={156} />

          {/* Combo Greeks & Net Quote Summary (scaled by contract multiplier for PortfolioGreeksFooter parity) */}
          {(() => {
            const mult = liveLegs[0]?.multiplier ?? 100;
            const shareDelta = comboGreeks.delta * mult;
            const shareGamma = comboGreeks.gamma * mult;
            const dollarThetaDay = comboGreeks.theta * mult;
            const dollarVega = comboGreeks.vega * mult;
            return (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono-num">
                <div
                  className="rounded-[6px] border border-white/[0.08] bg-[#181A1E] px-2.5 py-2"
                  title={
                    privacyMode
                      ? 'Net Delta hidden in Privacy Mode'
                      : `Share-equivalent delta (${comboGreeks.delta >= 0 ? '+' : ''}${comboGreeks.delta.toFixed(3)} per share × ${mult})`
                  }
                >
                  <div className="text-2xs text-[#7A8190] uppercase">Net Delta</div>
                  <div className="text-data font-bold text-[#E8EAEE]">
                    {privacyMode
                      ? `${PRIVACY_MASK_AMOUNT} Δ`
                      : `${shareDelta >= 0 ? '+' : ''}${shareDelta.toFixed(1)} Δ`}
                  </div>
                </div>
                <div
                  className="rounded-[6px] border border-white/[0.08] bg-[#181A1E] px-2.5 py-2"
                  title={
                    privacyMode
                      ? 'Net Gamma hidden in Privacy Mode'
                      : `Share-equivalent gamma (${comboGreeks.gamma >= 0 ? '+' : ''}${comboGreeks.gamma.toFixed(4)} per share × ${mult})`
                  }
                >
                  <div className="text-2xs text-[#7A8190] uppercase">Net Gamma</div>
                  <div className="text-data font-bold text-[#E8EAEE]">
                    {privacyMode
                      ? `${PRIVACY_MASK_AMOUNT} Γ`
                      : `${shareGamma >= 0 ? '+' : ''}${shareGamma.toFixed(2)} Γ`}
                  </div>
                </div>
                <div
                  className="rounded-[6px] border border-white/[0.08] bg-[#181A1E] px-2.5 py-2"
                  title={
                    privacyMode
                      ? 'Net Theta hidden in Privacy Mode'
                      : `Daily dollar time decay (${comboGreeks.theta >= 0 ? '+' : ''}${comboGreeks.theta.toFixed(3)}/sh × ${mult})`
                  }
                >
                  <div className="text-2xs text-[#7A8190] uppercase">Net Theta / day</div>
                  <div
                    className={`text-data font-bold ${
                      privacyMode
                        ? 'text-[#E8EAEE]'
                        : dollarThetaDay >= 0
                          ? 'text-[#33B8AB]'
                          : 'text-[#DE6E62]'
                    }`}
                  >
                    {privacyMode
                      ? `${PRIVACY_MASK_AMOUNT}/d`
                      : `${dollarThetaDay >= 0 ? '+' : '-'}$${Math.abs(dollarThetaDay).toFixed(2)}/d`}
                  </div>
                </div>
                <div
                  className="rounded-[6px] border border-white/[0.08] bg-[#181A1E] px-2.5 py-2"
                  title={
                    privacyMode
                      ? 'Net Vega hidden in Privacy Mode'
                      : `Dollar P&L per +1% IV (${comboGreeks.vega >= 0 ? '+' : ''}${comboGreeks.vega.toFixed(3)}/sh × ${mult})`
                  }
                >
                  <div className="text-2xs text-[#7A8190] uppercase">Net Vega / 1% IV</div>
                  <div className="text-data font-bold text-[#E8EAEE]">
                    {privacyMode
                      ? PRIVACY_MASK_AMOUNT
                      : `${dollarVega >= 0 ? '+' : '-'}$${Math.abs(dollarVega).toFixed(2)}`}
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Order Ticket Controls */}
          <div className="rounded-[6px] border border-white/[0.08] bg-[#181A1E] p-3 space-y-3 font-mono-num">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {/* Quantity */}
              <div className="space-y-1">
                <span className="text-2xs uppercase text-[#858C98] font-semibold">Quantity</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => applyQuantity(quantity - 1)}
                    aria-label="Decrease quantity"
                    className="h-8 w-8 rounded-[4px] border border-white/[0.10] bg-[#141517] flex items-center justify-center hover:bg-white/[0.06]"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={qtyInput}
                    aria-label="Spread quantity"
                    onChange={(e) => {
                      const raw = e.target.value.replace(/[^0-9]/g, '');
                      setQtyInput(raw);
                      const parsed = Number.parseInt(raw, 10);
                      if (Number.isFinite(parsed) && parsed >= 1) {
                        setQuantity(parsed);
                      }
                    }}
                    onBlur={() => {
                      const parsed = Number.parseInt(qtyInput, 10);
                      applyQuantity(Number.isFinite(parsed) && parsed >= 1 ? parsed : 1);
                    }}
                    className="h-8 w-full px-2 text-center rounded-[4px] border border-white/[0.10] bg-[#141517] text-[#E8EAEE] font-bold"
                  />
                  <button
                    type="button"
                    onClick={() => applyQuantity(quantity + 1)}
                    aria-label="Increase quantity"
                    className="h-8 w-8 rounded-[4px] border border-white/[0.10] bg-[#141517] flex items-center justify-center hover:bg-white/[0.06]"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="flex items-center gap-1">
                  {QUICK_QTY_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => applyQuantity(preset)}
                      className={`flex-1 h-5 rounded-[3px] text-2xs border ${
                        quantity === preset
                          ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517] font-bold'
                          : 'bg-[#141517] border-white/[0.08] text-[#8F95A0] hover:text-[#E8EAEE]'
                      }`}
                    >
                      {preset}×
                    </button>
                  ))}
                </div>
              </div>

              {/* Limit Price + Quick Bid / Mid / Ask */}
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-2xs uppercase text-[#858C98] font-semibold">
                    Limit Price ({effectiveDirection})
                  </span>
                  <div className="flex items-center gap-1.5">
                    {manualPriceLocked && (
                      <button
                        type="button"
                        onClick={() => {
                          setManualPriceLocked(false);
                          syncPriceFromSubCents(comboQuotes.midSubCents);
                        }}
                        title="Re-sync limit price to combo Mid and auto-track leg edits"
                        className="px-1.5 py-px rounded-[3px] border border-[#26A69A]/40 bg-[#163834] text-2xs text-[#A7E6DF] hover:bg-[#1D4943]"
                      >
                        Mid ↺
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        setDirectionOverride(effectiveDirection === 'debit' ? 'credit' : 'debit')
                      }
                      className="text-2xs text-[#26A69A] hover:underline"
                    >
                      {effectiveDirection === 'debit' ? '→ Credit' : '→ Debit'}
                    </button>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="Step limit price down"
                    onClick={() => {
                      setManualPriceLocked(true);
                      syncPriceFromSubCents(stepPriceByTicks(limitPriceSubCents, -1, spreadMinTicks));
                    }}
                    className="h-8 w-8 rounded-[4px] border border-white/[0.10] bg-[#141517] flex items-center justify-center hover:bg-white/[0.06]"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>
                  <input
                    type="text"
                    inputMode="decimal"
                    aria-label="Spread limit price"
                    value={priceInput}
                    onChange={(e) => handlePriceInputChange(e.target.value)}
                    onBlur={handlePriceInputBlur}
                    className="h-8 w-full px-2 text-center rounded-[4px] border border-white/[0.10] bg-[#141517] text-[#E8EAEE] font-bold"
                  />
                  <button
                    type="button"
                    aria-label="Step limit price up"
                    onClick={() => {
                      setManualPriceLocked(true);
                      syncPriceFromSubCents(stepPriceByTicks(limitPriceSubCents, 1, spreadMinTicks));
                    }}
                    className="h-8 w-8 rounded-[4px] border border-white/[0.10] bg-[#141517] flex items-center justify-center hover:bg-white/[0.06]"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setManualPriceLocked(true);
                      syncPriceFromSubCents(comboQuotes.bidSubCents);
                    }}
                    className="h-5 rounded-[3px] border border-white/[0.08] bg-[#141517] hover:border-[#26A69A]/50 text-2xs text-[#33B8AB]"
                  >
                    Bid {comboQuotes.bidDollars.toFixed(2)}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setManualPriceLocked(false);
                      syncPriceFromSubCents(comboQuotes.midSubCents);
                    }}
                    className={`h-5 rounded-[3px] border text-2xs font-semibold ${
                      !manualPriceLocked
                        ? 'border-[#26A69A]/45 bg-[#163834]/70 text-[#A7E6DF]'
                        : 'border-white/[0.08] bg-[#141517] hover:border-white/30 text-[#E8EAEE]'
                    }`}
                  >
                    Mid {comboQuotes.midDollars.toFixed(2)}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setManualPriceLocked(true);
                      syncPriceFromSubCents(comboQuotes.askSubCents);
                    }}
                    className="h-5 rounded-[3px] border border-white/[0.08] bg-[#141517] hover:border-[#DE6E62]/50 text-2xs text-[#DE6E62]"
                  >
                    Ask {comboQuotes.askDollars.toFixed(2)}
                  </button>
                </div>
              </div>

              {/* TIF + Total Est. */}
              <div className="space-y-1">
                <span className="text-2xs uppercase text-[#858C98] font-semibold">Time in Force</span>
                <div className="grid grid-cols-2 gap-1">
                  {(['gfd', 'gtc'] as const).map((tif) => (
                    <button
                      key={tif}
                      type="button"
                      onClick={() => setTimeInForce(tif)}
                      className={`h-8 rounded-[4px] border text-compact font-bold uppercase ${
                        timeInForce === tif
                          ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517]'
                          : 'bg-[#141517] border-white/[0.10] text-[#8F95A0] hover:text-[#E8EAEE]'
                      }`}
                    >
                      {tif}
                    </button>
                  ))}
                </div>
                <div className="text-2xs text-[#858C98] flex items-center justify-between pt-0.5">
                  <span>Est. {effectiveDirection === 'credit' ? 'Credit' : 'Cost'}</span>
                  <strong className="text-[#E8EAEE]">
                    {privacyMode
                      ? PRIVACY_MASK_AMOUNT
                      : `${effectiveDirection === 'credit' ? '+' : '-'}$${totalOrderDollars.toLocaleString('en-US', {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        })}`}
                  </strong>
                </div>
              </div>
            </div>

            {has0dteLeg && (
              <div
                role="status"
                className="flex items-center gap-2 rounded-[4px] border border-[#E6C27D]/35 bg-[#2C2416]/70 px-2.5 py-1.5 text-2xs text-[#F3D89E]"
              >
                <AlertTriangle className="w-3.5 h-3.5 text-[#E6C27D] shrink-0" />
                <span>0DTE Spread: Contains same-day expiration leg(s).</span>
              </div>
            )}
          </div>

          {/* Feedback Banners */}
          {hasStaleOvernightRthLeg && (
            <div
              role="alert"
              className="rounded-[6px] bg-[#3B1E1C] border border-[#D1594D]/45 px-3 py-2 text-data text-[#F2BCB6] flex items-center gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                One or more legs have a stale frozen RTH quote — wait for live 24/5 GTH marks before
                submitting.
              </span>
            </div>
          )}

          {isFrozenQuotes && (
            <div
              role="alert"
              className="rounded-[6px] bg-[#3B1E1C] border border-[#D1594D]/45 px-3 py-2 text-data text-[#F2BCB6] flex items-center gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>Quotes are FROZEN — refresh live telemetry before submitting multi-leg orders.</span>
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="rounded-[6px] bg-[#3B1E1C] border border-[#D1594D]/45 px-3 py-2 text-data text-[#F2BCB6] flex items-center gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{privacyMode ? redactSensitiveMessage(errorMsg) : errorMsg}</span>
            </div>
          )}

          {submittedResult && (
            <div
              role="status"
              className="rounded-[6px] bg-[#163834] border border-[#26A69A]/45 px-3 py-2 text-data text-[#A7E6DF] flex items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>
                  Spread order submitted ({submittedResult.order.state}) ·{' '}
                  <strong className="font-mono-num">
                    {submittedResult.order.brokerOrderId ?? submittedResult.order.id}
                  </strong>
                </span>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="px-2 py-0.5 rounded-[4px] bg-[#26A69A] text-[#111214] font-bold text-2xs"
              >
                Done
              </button>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className={`shrink-0 px-4 py-3 border-t flex items-center justify-between gap-2 ${
            isPaper
              ? 'bg-[#EFECE4] border-[#181A1E]/10'
              : 'bg-[#181A1E] border-white/[0.075]'
          }`}
        >
          <span className="font-mono-num text-2xs text-[#858C98]">
            {!isAccountTradable
              ? 'Switch to an Agentic account to submit'
              : !isLiveMode
                ? 'Arm LIVE mode to submit multi-leg orders'
                : isFrozenQuotes
                  ? 'Quotes FROZEN — refresh telemetry to submit'
                  : `${privacyMode ? PRIVACY_MASK_ACCOUNT : maskAccountNumber(accountNumber)} · ${liveLegs.length} legs · ${timeInForce.toUpperCase()}${isExtendedOrAllHours ? ' · GTH EXT' : ''}`}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-[4px] border border-white/[0.11] text-[#8F95A0] hover:bg-white/[0.06] hover:text-[#E8EAEE] transition-colors"
            >
              Cancel
            </button>
            <HoldConfirmButton
              key={spreadPayloadKey}
              mode={safetyMode}
              tone={hasShortOpenLeg ? 'orange' : 'emerald'}
              size="md"
              holdDurationMs={hasShortOpenLeg ? 220 : 160}
              requireHoldEvenWhenOneClick={hasShortOpenLeg}
              disabled={!canSubmit}
              disabledTitle={
                isFrozenQuotes
                  ? 'Quotes are frozen — refresh telemetry first'
                  : hasStaleOvernightRthLeg
                    ? 'Stale frozen RTH leg quote — wait for live 24/5 GTH mark'
                    : !isAccountTradable
                      ? 'Switch to an Agentic account to submit'
                      : !isLiveMode
                        ? 'Enable LIVE mode to submit'
                        : undefined
              }
              label={`Submit ${privacyMode ? PRIVACY_MASK_QTY : quantity}× ${effectiveDirection === 'credit' ? 'Credit' : 'Debit'} @ $${formatSubCentsPlain(limitPriceSubCents)}`}
              confirmLabel={`Confirm ${privacyMode ? PRIVACY_MASK_QTY : quantity}× ${effectiveDirection === 'credit' ? 'Credit' : 'Debit'}`}
              executingLabel="Submitting Spread…"
              onExecute={handleSubmit}
              dataTestId="spread-submit-btn"
              className="px-4 font-display font-bold"
            />
          </div>
        </div>
      </div>
    </div>
  );
};
