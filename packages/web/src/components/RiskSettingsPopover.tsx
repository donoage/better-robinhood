import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatCentsDisplay,
  resolveEffectiveRiskCaps,
  type PortfolioSummary,
  type RiskPolicy,
} from '@better-robinhood/shared';
import { AlertTriangle, Check, ShieldAlert, SlidersHorizontal, X } from 'lucide-react';
import { PRIVACY_MASK_AMOUNT, redactSensitiveMessage, usePrivacyMode } from '../state/privacyMode';
import { CockpitSelect, type CockpitSelectOption } from './CockpitSelect';

const ARMED_TRIGGER_OPTIONS: readonly CockpitSelectOption<'HOLD_300MS' | 'ONE_CLICK'>[] = [
  { value: 'HOLD_300MS', label: 'Hold 160ms (Default)' },
  { value: 'ONE_CLICK', label: '1-Click Immediate' },
];

const AUTO_DISARM_OPTIONS: readonly CockpitSelectOption[] = [
  { value: '300', label: '5 min', hint: '300s' },
  { value: '600', label: '10 min', hint: '600s' },
  { value: '900', label: '15 min', hint: '900s' },
  { value: '1800', label: '30 min', hint: '1800s' },
];

interface RiskSettingsPopoverProps {
  policy: RiskPolicy;
  portfolio: PortfolioSummary | null;
  onSave: (patch: Partial<RiskPolicy>) => Promise<void>;
  onClose: () => void;
}

function parseFiniteInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function parsePositiveIntInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

export const RiskSettingsPopover: React.FC<RiskSettingsPopoverProps> = ({
  policy,
  portfolio,
  onSave,
  onClose,
}) => {
  const privacyMode = usePrivacyMode();
  // Initialize draft ONCE on mount so 1.5s WebSocket snapshots never wipe in-progress edits
  const [draft, setDraft] = useState<RiskPolicy>(() => ({ ...policy }));
  const [netLiqPctStr, setNetLiqPctStr] = useState<string>(() =>
    String(policy.maxNotionalPctOfNetLiq),
  );
  const [optBpPctStr, setOptBpPctStr] = useState<string>(() => String(policy.maxPctOfOptionsBp));
  const [fixedDollarsStr, setFixedDollarsStr] = useState<string>(() =>
    String(Math.round((policy.maxNotionalPerOrderCents ?? 250_000) / 100)),
  );
  const [maxContractsStr, setMaxContractsStr] = useState<string>(() =>
    policy.maxContractsPerOrder !== null ? String(policy.maxContractsPerOrder) : '',
  );
  const [spreadWarnBpsStr, setSpreadWarnBpsStr] = useState<string>(() =>
    String(policy.spreadWarningBps),
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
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

  const parsedValidation = useMemo(() => {
    const errors: string[] = [];

    const netLiqPct = parseFiniteInRange(netLiqPctStr, 1, 100);
    const optBpPct = parseFiniteInRange(optBpPctStr, 1, 100);
    const fixedDollars = parseFiniteInRange(fixedDollarsStr, 10, 10_000_000);
    const spreadWarnBps = parsePositiveIntInRange(spreadWarnBpsStr, 50, 5000);

    let maxContracts: number | null = null;
    if (draft.capSizingMode === 'FIXED' && maxContractsStr.trim().length > 0) {
      const parsedContracts = parsePositiveIntInRange(maxContractsStr, 1, 10_000);
      if (parsedContracts === null) {
        errors.push('Max Contracts must be a whole number between 1 and 10,000 (or blank).');
      } else {
        maxContracts = parsedContracts;
      }
    }

    if (draft.capSizingMode === 'ACCOUNT_PCT') {
      if (netLiqPct === null) {
        errors.push('Max % of Net Liq must be between 1 and 100.');
      }
      if (optBpPct === null) {
        errors.push('Max % of Opt BP must be between 1 and 100.');
      }
    } else if (fixedDollars === null) {
      errors.push('Max Notional / Order ($) must be between $10 and $10,000,000.');
    }

    if (spreadWarnBps === null) {
      errors.push('Wide Spread Warning must be an integer between 50 and 5000 bps.');
    }

    const effectivePolicy: RiskPolicy = {
      ...draft,
      maxNotionalPctOfNetLiq: netLiqPct ?? draft.maxNotionalPctOfNetLiq,
      maxPctOfOptionsBp: optBpPct ?? draft.maxPctOfOptionsBp,
      // Explicitly clear maxNotionalPerOrderCents & maxContractsPerOrder in ACCOUNT_PCT mode so
      // toggling FIXED -> ACCOUNT_PCT never leaves hidden fixed ceilings clamping auto-scaled caps!
      maxNotionalPerOrderCents:
        draft.capSizingMode === 'FIXED'
          ? Math.round((fixedDollars ?? 2500) * 100)
          : null,
      maxContractsPerOrder: draft.capSizingMode === 'FIXED' ? maxContracts : null,
      spreadWarningBps: spreadWarnBps ?? draft.spreadWarningBps,
    };

    return {
      isValid: errors.length === 0,
      firstError: errors[0] ?? null,
      spreadWarnBps,
      effectivePolicy,
    };
  }, [
    draft,
    netLiqPctStr,
    optBpPctStr,
    fixedDollarsStr,
    maxContractsStr,
    spreadWarnBpsStr,
  ]);

  const autoDisarmOptions = useMemo<readonly CockpitSelectOption[]>(() => {
    const curVal = String(draft.armedAutoDisarmSec);
    if (AUTO_DISARM_OPTIONS.some((opt) => opt.value === curVal)) {
      return AUTO_DISARM_OPTIONS;
    }
    const sec = draft.armedAutoDisarmSec;
    const customLabel =
      sec >= 60 && sec % 60 === 0 ? `${Math.trunc(sec / 60)} min` : `${sec}s`;
    const merged: CockpitSelectOption[] = [
      ...AUTO_DISARM_OPTIONS,
      { value: curVal, label: `${customLabel} (Server)`, hint: `${sec}s` },
    ];
    merged.sort((a, b) => Number(a.value) - Number(b.value));
    return merged;
  }, [draft.armedAutoDisarmSec]);

  const previewCaps = useMemo(
    () => resolveEffectiveRiskCaps(parsedValidation.effectivePolicy, portfolio),
    [parsedValidation.effectivePolicy, portfolio],
  );

  const handleSave = async () => {
    if (!parsedValidation.isValid || saving) return;
    setSaveError(null);
    setSaving(true);
    const p = parsedValidation.effectivePolicy;
    try {
      await onSave({
        capSizingMode: p.capSizingMode,
        maxNotionalPctOfNetLiq: p.maxNotionalPctOfNetLiq,
        maxPctOfOptionsBp: p.maxPctOfOptionsBp,
        maxNotionalPerOrderCents: p.maxNotionalPerOrderCents,
        maxContractsPerOrder: p.maxContractsPerOrder,
        allowShortOptions: p.allowShortOptions,
        allowMarketOrders: p.allowMarketOrders,
        require0dteAck: false,
        spreadWarningBps: p.spreadWarningBps,
        armedDefaultTrigger: p.armedDefaultTrigger,
        armedAutoDisarmSec: p.armedAutoDisarmSec,
      });
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save risk policy');
    } finally {
      setSaving(false);
    }
  };

  const isLiveMode = policy.mode === 'LIVE';

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Risk settings"
      className="animate-mode-pop absolute right-0 top-[44px] z-50 w-[378px] max-w-[calc(100vw-1.5rem)] rounded-[6px] cockpit-elevated border border-white/[0.11] p-4 text-xs focus:outline-none"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between pb-3 mb-3 border-b border-white/[0.075]">
        <div className="flex items-center gap-2 min-w-0">
          <SlidersHorizontal className="w-4 h-4 text-[#E8EAEE] shrink-0" />
          <span className="font-display font-semibold text-sm text-[#E8EAEE] truncate">
            Risk Caps &amp; Execution Policy
          </span>
          <span
            className={`px-1.5 py-px rounded-[4px] font-mono-num text-compact font-bold border shrink-0 ${
              isLiveMode
                ? 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#8BE0D7]'
                : 'bg-white/[0.06] border-white/[0.11] text-[#8F95A0]'
            }`}
          >
            {isLiveMode ? 'LIVE' : 'READ-ONLY'}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded-[4px] hover:bg-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors shrink-0"
          aria-label="Close risk settings"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Live Effective Cap Banner */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
      <div className="rounded-[6px] bg-[#141517] border border-white/[0.075] px-3 py-2.5 mb-3 flex items-center justify-between">
        <div>
          <div className="text-compact uppercase tracking-wider text-[#646A75] font-semibold">
            Effective Order Cap
          </div>
          <div className="font-mono-num text-sm font-bold text-[#E8EAEE] mt-0.5">
            ≤ {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(previewCaps.maxOrderNotionalCents)}
          </div>
        </div>
        <div className="text-right">
          <div className="text-compact uppercase tracking-wider text-[#646A75] font-semibold">
            Daily Open Cap
          </div>
          <div className="font-mono-num text-xs font-semibold text-[#8F95A0] mt-0.5">
            Unlimited
          </div>
        </div>
      </div>

      {/* Sizing Mode Switch */}
      <div className="mb-3">
        <div className="text-data text-[#8F95A0] mb-1.5 font-medium">Cap Sizing Mode</div>
        <div className="grid grid-cols-2 gap-1 p-1 rounded-[6px] bg-[#141517] border border-white/[0.075]">
          <button
            type="button"
            aria-pressed={draft.capSizingMode === 'ACCOUNT_PCT'}
            onClick={() => {
              setSaveError(null);
              setDraft((d) => ({
                ...d,
                capSizingMode: 'ACCOUNT_PCT',
                maxNotionalPerOrderCents: null,
              }));
            }}
            className={`py-1.5 rounded-[4px] font-medium transition-colors ${
              draft.capSizingMode === 'ACCOUNT_PCT'
                ? 'bg-[#E8EAEE] text-[#141517] font-semibold'
                : 'text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
            }`}
          >
            Account % Auto-Scale
          </button>
          <button
            type="button"
            aria-pressed={draft.capSizingMode === 'FIXED'}
            onClick={() => {
              setSaveError(null);
              setDraft((d) => ({
                ...d,
                capSizingMode: 'FIXED',
                maxNotionalPerOrderCents: d.maxNotionalPerOrderCents ?? 250_000,
              }));
            }}
            className={`py-1.5 rounded-[4px] font-medium transition-colors ${
              draft.capSizingMode === 'FIXED'
                ? 'bg-[#E8EAEE] text-[#141517] font-semibold'
                : 'text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
            }`}
          >
            Fixed $ / Contracts
          </button>
        </div>
      </div>

      {draft.capSizingMode === 'ACCOUNT_PCT' ? (
        <div className="grid grid-cols-2 gap-2.5 mb-3">
          <label className="block">
            <span className="text-data text-[#8F95A0] block mb-1">Max % of Net Liq</span>
            <div className="relative">
              <input
                type="text"
                inputMode="decimal"
                value={netLiqPctStr}
                onChange={(e) => {
                  setNetLiqPctStr(e.target.value);
                  setSaveError(null);
                }}
                className="w-full h-8 px-2.5 pr-7 rounded-[4px] bg-[#202328] border border-white/[0.11] font-mono-num text-[#E8EAEE] focus:border-white/[0.26]"
              />
              <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#646A75]">%</span>
            </div>
          </label>
          <label className="block">
            <span className="text-data text-[#8F95A0] block mb-1">Max % of Opt BP</span>
            <div className="relative">
              <input
                type="text"
                inputMode="decimal"
                value={optBpPctStr}
                onChange={(e) => {
                  setOptBpPctStr(e.target.value);
                  setSaveError(null);
                }}
                className="w-full h-8 px-2.5 pr-7 rounded-[4px] bg-[#202328] border border-white/[0.11] font-mono-num text-[#E8EAEE] focus:border-white/[0.26]"
              />
              <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#646A75]">%</span>
            </div>
          </label>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2.5 mb-3">
          <label className="block">
            <span className="text-data text-[#8F95A0] block mb-1">
              Max Notional / Order ($)
            </span>
            <input
              type="text"
              inputMode="decimal"
              value={fixedDollarsStr}
              onChange={(e) => {
                setFixedDollarsStr(e.target.value);
                setSaveError(null);
              }}
              className="w-full h-8 px-2.5 rounded-[4px] bg-[#202328] border border-white/[0.11] font-mono-num text-[#E8EAEE] focus:border-white/[0.26]"
            />
          </label>
          <label className="block">
            <span className="text-data text-[#8F95A0] block mb-1">Max Contracts (opt)</span>
            <input
              type="text"
              inputMode="numeric"
              placeholder="No limit"
              value={maxContractsStr}
              onChange={(e) => {
                setMaxContractsStr(e.target.value);
                setSaveError(null);
              }}
              className="w-full h-8 px-2.5 rounded-[4px] bg-[#202328] border border-white/[0.11] font-mono-num text-[#E8EAEE] placeholder:text-[#646A75] focus:border-white/[0.26]"
            />
          </label>
        </div>
      )}

      {/* Spread Warning */}
      <div className="mb-3">
        <label className="block">
          <span className="flex items-center justify-between gap-2 text-data text-[#8F95A0] mb-1">
            <span>Wide Spread Warn</span>
            <span className="font-mono-num text-compact text-[#9BA1AE]">
              {parsedValidation.spreadWarnBps !== null
                ? `${parsedValidation.spreadWarnBps} bps = ${(parsedValidation.spreadWarnBps / 100).toFixed(1)}%`
                : '50–5000 bps'}
            </span>
          </span>
          <div className="relative">
            <input
              type="text"
              inputMode="numeric"
              value={spreadWarnBpsStr}
              onChange={(e) => {
                setSpreadWarnBpsStr(e.target.value);
                setSaveError(null);
              }}
              className="w-full h-8 px-2.5 pr-9 rounded-[4px] bg-[#202328] border border-white/[0.11] font-mono-num text-[#E8EAEE] focus:border-white/[0.26]"
            />
            <span className="absolute right-2 top-1/2 -translate-y-1/2 text-compact text-[#646A75]">
              bps
            </span>
          </div>
        </label>
      </div>

      {/* ARMED Trigger & Auto-Disarm */}
      <div className="grid grid-cols-2 gap-2.5 mb-3">
        <div className="block">
          <label
            id="risk-armed-trigger-label"
            htmlFor="risk-armed-trigger"
            className="text-data text-[#8F95A0] block mb-1"
          >
            ARMED Trigger
          </label>
          <CockpitSelect
            id="risk-armed-trigger"
            aria-labelledby="risk-armed-trigger-label"
            value={draft.armedDefaultTrigger}
            options={ARMED_TRIGGER_OPTIONS}
            onChange={(next) =>
              setDraft((d) => ({
                ...d,
                armedDefaultTrigger: next,
              }))
            }
            size="md"
            triggerClassName="w-full"
          />
        </div>
        <div className="block">
          <label
            id="risk-auto-disarm-label"
            htmlFor="risk-auto-disarm"
            className="text-data text-[#8F95A0] block mb-1"
          >
            Auto-Disarm Timer
          </label>
          <CockpitSelect
            id="risk-auto-disarm"
            aria-labelledby="risk-auto-disarm-label"
            value={String(draft.armedAutoDisarmSec)}
            options={autoDisarmOptions}
            onChange={(next) => {
              const sec = Number(next);
              setDraft((d) => ({
                ...d,
                armedAutoDisarmSec:
                  Number.isFinite(sec) && sec >= 60 && sec <= 3600 ? Math.trunc(sec) : 600,
              }));
            }}
            size="md"
            mono
            triggerClassName="w-full"
          />
        </div>
      </div>

      {/* Toggles */}
      <div className="space-y-2.5 mb-3 pt-2.5 border-t border-white/[0.075]">
        <label className="flex items-center justify-between gap-2 cursor-pointer">
          <span className="flex items-center gap-1.5 text-[#E8EAEE]">
            <ShieldAlert className="w-3.5 h-3.5 text-[#D1594D]" />
            Allow Short Options (STO / BTC)
          </span>
          <input
            type="checkbox"
            checked={draft.allowShortOptions}
            onChange={(e) => setDraft((d) => ({ ...d, allowShortOptions: e.target.checked }))}
            className="checked:bg-[#D1594D] checked:border-[#D1594D] w-4 h-4"
          />
        </label>
        <label className="flex items-center justify-between gap-2 cursor-pointer">
          <span className="text-[#E8EAEE]">Allow Market Option Orders (MKT)</span>
          <input
            type="checkbox"
            checked={draft.allowMarketOrders}
            onChange={(e) => setDraft((d) => ({ ...d, allowMarketOrders: e.target.checked }))}
            className="checked:bg-[#D4A14B] checked:border-[#D4A14B] w-4 h-4"
          />
        </label>
      </div>

      {(parsedValidation.firstError || saveError) && (
        <div
          role="alert"
          className="mb-3 rounded-[4px] bg-[#D1594D]/14 border border-[#D1594D]/35 px-2.5 py-2 text-data text-[#F0B4AE] flex items-start gap-2"
        >
          <AlertTriangle className="w-3.5 h-3.5 text-[#D1594D] shrink-0 mt-0.5" />
          <span>
            {privacyMode
              ? redactSensitiveMessage(parsedValidation.firstError ?? saveError ?? '')
              : (parsedValidation.firstError ?? saveError)}
          </span>
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="px-3 py-1.5 rounded-[4px] border border-white/[0.11] text-[#8F95A0] hover:bg-white/[0.06] hover:text-[#E8EAEE] transition-colors"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={saving || !parsedValidation.isValid}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[4px] bg-[#26A69A] text-[#111214] hover:bg-[#33B8AB] font-display font-bold transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
        >
          <Check className="w-3.5 h-3.5" />
          {saving ? 'Saving…' : 'Save Policy'}
        </button>
      </div>
      </form>
    </div>
  );
};
