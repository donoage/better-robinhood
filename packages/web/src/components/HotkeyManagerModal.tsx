import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  Copy,
  Download,
  Keyboard,
  RotateCcw,
  Search,
  Upload,
  X,
} from 'lucide-react';
import {
  comboFromKeyboardEvent,
  detectHotkeyConflicts,
  exportHotkeyConfigJson,
  findConflictsForCombo,
  formatComboTokens,
  HOTKEY_ACTION_BY_ID,
  HOTKEY_ACTIONS,
  HOTKEY_CATEGORY_LABELS,
  HOTKEY_CATEGORY_ORDER,
  importHotkeyConfigJson,
  loadHotkeyOverrides,
  rebindHotkey,
  resetAllHotkeys,
  resetSingleHotkey,
  resolveHotkeyBindings,
  saveHotkeyOverrides,
  type HotkeyActionId,
  type HotkeyCategory,
  type HotkeyOverrides,
} from '../lib/hotkeyConfig';

export interface HotkeyManagerModalProps {
  open: boolean;
  onClose: () => void;
  /** Optional controlled overrides map. When omitted, manages persistence directly via `brh:hotkeys:v1`. */
  overrides?: HotkeyOverrides;
  onChangeOverrides?: (nextOverrides: HotkeyOverrides) => void;
}

interface PendingConflict {
  targetActionId: HotkeyActionId;
  combo: string;
  conflictingIds: HotkeyActionId[];
}

export const HotkeyManagerModal: React.FC<HotkeyManagerModalProps> = ({
  open,
  onClose,
  overrides: controlledOverrides,
  onChangeOverrides,
}) => {
  const [internalOverrides, setInternalOverrides] = useState<HotkeyOverrides>(() =>
    loadHotkeyOverrides(),
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<HotkeyCategory | 'all'>('all');
  const [recordingActionId, setRecordingActionId] = useState<HotkeyActionId | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'err';
    message: string;
  } | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const overrides = controlledOverrides ?? internalOverrides;
  const bindings = useMemo(() => resolveHotkeyBindings(overrides), [overrides]);
  const customizedCount = Object.keys(overrides).length;
  const allConflicts = useMemo(() => detectHotkeyConflicts(bindings), [bindings]);
  const conflictedActionIds = useMemo(() => {
    const set = new Set<HotkeyActionId>();
    for (const c of allConflicts) {
      for (const id of c.actionIds) set.add(id);
    }
    return set;
  }, [allConflicts]);

  const commitOverrides = useCallback(
    (next: HotkeyOverrides) => {
      const saved = saveHotkeyOverrides(next);
      setInternalOverrides(saved);
      onChangeOverrides?.(saved);
    },
    [onChangeOverrides],
  );

  // Sync from storage whenever modal opens in uncontrolled mode
  useEffect(() => {
    if (!open) {
      setRecordingActionId(null);
      setPendingConflict(null);
      setImportOpen(false);
      setFeedback(null);
      return;
    }
    if (controlledOverrides === undefined) {
      setInternalOverrides(loadHotkeyOverrides());
    }
  }, [open, controlledOverrides]);

  // Modal focus management ([open]-only so recording/conflict state transitions never steal focus)
  useEffect(() => {
    if (!open) return;
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => {
      dialogRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      if (prevFocus && document.contains(prevFocus)) {
        prevFocus.focus();
      }
    };
  }, [open]);

  // Modal Escape handling (paused while recording so Escape cancels recording first)
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (recordingActionId !== null) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (pendingConflict) {
          setPendingConflict(null);
        } else {
          onCloseRef.current();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, recordingActionId, pendingConflict]);

  // Live key combo recorder
  useEffect(() => {
    if (!open || recordingActionId === null) return;

    const onCaptureKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape') {
        setRecordingActionId(null);
        return;
      }

      const combo = comboFromKeyboardEvent(e);
      if (!combo) return;

      const conflicts = findConflictsForCombo(bindings, recordingActionId, combo);
      if (conflicts.length > 0) {
        setPendingConflict({
          targetActionId: recordingActionId,
          combo,
          conflictingIds: conflicts,
        });
        setRecordingActionId(null);
        return;
      }

      const next = rebindHotkey(overrides, recordingActionId, combo, 'override');
      commitOverrides(next);
      setRecordingActionId(null);
      setPendingConflict(null);
      setFeedback({
        tone: 'ok',
        message: `Bound "${HOTKEY_ACTION_BY_ID[recordingActionId].label}" to ${combo}.`,
      });
    };

    window.addEventListener('keydown', onCaptureKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onCaptureKeyDown, true);
    };
  }, [open, recordingActionId, bindings, overrides, commitOverrides]);

  const filteredActions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return HOTKEY_ACTIONS.filter((action) => {
      if (selectedCategory !== 'all' && action.category !== selectedCategory) return false;
      if (!q) return true;
      const currentCombo = bindings[action.id] ?? action.defaultCombo;
      return (
        action.label.toLowerCase().includes(q) ||
        action.description.toLowerCase().includes(q) ||
        action.id.toLowerCase().includes(q) ||
        currentCombo.toLowerCase().includes(q)
      );
    });
  }, [searchQuery, selectedCategory, bindings]);

  const groupedActions = useMemo(() => {
    const groups: Array<{ category: HotkeyCategory; items: typeof filteredActions }> = [];
    for (const cat of HOTKEY_CATEGORY_ORDER) {
      const items = filteredActions.filter((a) => a.category === cat);
      if (items.length > 0) {
        groups.push({ category: cat, items });
      }
    }
    return groups;
  }, [filteredActions]);

  if (!open) return null;

  const handleResolveConflict = (mode: 'swap' | 'override') => {
    if (!pendingConflict) return;
    const next = rebindHotkey(
      overrides,
      pendingConflict.targetActionId,
      pendingConflict.combo,
      mode,
    );
    commitOverrides(next);
    const label = HOTKEY_ACTION_BY_ID[pendingConflict.targetActionId].label;
    setFeedback({
      tone: 'ok',
      message:
        mode === 'swap'
          ? `Swapped "${label}" with "${HOTKEY_ACTION_BY_ID[pendingConflict.conflictingIds[0]!].label}".`
          : `Bound "${label}" to ${pendingConflict.combo} (conflict kept).`,
    });
    setPendingConflict(null);
  };

  const handleResetSingle = (actionId: HotkeyActionId) => {
    const next = resetSingleHotkey(overrides, actionId);
    commitOverrides(next);
    setFeedback({
      tone: 'ok',
      message: `Reset "${HOTKEY_ACTION_BY_ID[actionId].label}" to default.`,
    });
  };

  const handleResetAll = () => {
    const next = resetAllHotkeys();
    setInternalOverrides(next);
    onChangeOverrides?.(next);
    setPendingConflict(null);
    setRecordingActionId(null);
    setFeedback({ tone: 'ok', message: 'All hotkeys reset to factory defaults.' });
  };

  const handleExportDownload = () => {
    const json = exportHotkeyConfigJson(overrides);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'better-robinhood-hotkeys.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setFeedback({ tone: 'ok', message: 'Exported keymap JSON file.' });
  };

  const handleCopyJson = async () => {
    const json = exportHotkeyConfigJson(overrides);
    try {
      await navigator.clipboard.writeText(json);
      setCopiedJson(true);
      setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      setFeedback({ tone: 'err', message: 'Clipboard copy unavailable — use Export File.' });
    }
  };

  const handleApplyImport = (rawJson: string) => {
    const res = importHotkeyConfigJson(rawJson);
    if (!res.ok) {
      setFeedback({ tone: 'err', message: res.error });
      return;
    }
    commitOverrides(res.overrides);
    setImportOpen(false);
    setImportText('');
    const count = Object.keys(res.overrides).length;
    setFeedback({
      tone: res.warnings.length > 0 ? 'warn' : 'ok',
      message:
        res.warnings.length > 0
          ? `Imported ${count} custom binding(s) with ${res.warnings.length} warning(s): ${res.warnings[0]}`
          : `Imported ${count} custom hotkey binding(s).`,
    });
  };

  const handleFileImport = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    void file.text().then((text) => handleApplyImport(text));
  };

  return (
    <div
      className="fixed inset-0 z-50 arc-backdrop flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Hotkey Manager"
        data-testid="hotkey-manager-modal"
        className="arc-modal w-full max-w-[680px] max-h-[88vh] flex flex-col rounded-[8px] overflow-hidden focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="shrink-0 px-4 py-3 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Keyboard className="w-4 h-4 text-[var(--om-bull)] shrink-0" />
            <h2 className="font-display font-bold text-sm text-[var(--text-primary)] truncate">
              Keyboard Shortcuts &amp; Remapping
            </h2>
            {customizedCount > 0 && (
              <span className="px-1.5 py-px rounded-[4px] font-mono-num text-2xs font-bold bg-[var(--tone-bull-bg)] border border-[var(--tone-bull-border)] text-[var(--tone-bull-text)] shrink-0">
                {customizedCount} custom
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleExportDownload}
              className="arc-pressable inline-flex items-center gap-1 px-2 py-1 rounded-[4px] border border-[var(--border-elevated)] text-compact text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title="Download keymap JSON"
            >
              <Download className="w-3 h-3" />
              Export
            </button>
            <button
              type="button"
              onClick={() => void handleCopyJson()}
              className="arc-pressable inline-flex items-center gap-1 px-2 py-1 rounded-[4px] border border-[var(--border-elevated)] text-compact text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title="Copy keymap JSON to clipboard"
            >
              {copiedJson ? (
                <Check className="w-3 h-3 text-[var(--om-bull)]" />
              ) : (
                <Copy className="w-3 h-3" />
              )}
              {copiedJson ? 'Copied' : 'Copy'}
            </button>
            <button
              type="button"
              onClick={() => setImportOpen((v) => !v)}
              className={`arc-pressable inline-flex items-center gap-1 px-2 py-1 rounded-[4px] border text-compact ${
                importOpen
                  ? 'bg-[var(--tone-bull-bg)] border-[var(--tone-bull-border)] text-[var(--tone-bull-text)]'
                  : 'border-[var(--border-elevated)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Upload className="w-3 h-3" />
              Import
            </button>
            <button
              type="button"
              onClick={onClose}
              className="arc-pressable p-1 rounded-[4px] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] ml-1"
              aria-label="Close hotkey manager"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Search & Category Filter Bar */}
        <div className="shrink-0 px-4 py-2.5 border-b border-[var(--border-hairline)] bg-[var(--bg-panel)] space-y-2">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search actions, descriptions, or keys…"
                className="w-full h-8 pl-8 pr-7 rounded-[4px] bg-[var(--bg-elevated)] border border-[var(--border-elevated)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  aria-label="Clear search"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
            <button
              type="button"
              disabled={customizedCount === 0}
              onClick={handleResetAll}
              className="arc-pressable inline-flex items-center gap-1 h-8 px-2.5 rounded-[4px] border border-[var(--border-elevated)] text-compact text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
            >
              <RotateCcw className="w-3 h-3" />
              Reset All Defaults
            </button>
          </div>

          <div className="flex items-center gap-1 flex-wrap">
            <button
              type="button"
              onClick={() => setSelectedCategory('all')}
              className={`arc-pressable px-2 py-1 rounded-[4px] text-compact font-medium ${
                selectedCategory === 'all'
                  ? 'bg-[var(--text-primary)] text-[var(--bg-panel)] font-semibold'
                  : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              All ({HOTKEY_ACTIONS.length})
            </button>
            {HOTKEY_CATEGORY_ORDER.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setSelectedCategory(cat)}
                className={`arc-pressable px-2 py-1 rounded-[4px] text-compact font-medium ${
                  selectedCategory === cat
                    ? 'bg-[var(--text-primary)] text-[var(--bg-panel)] font-semibold'
                    : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                {HOTKEY_CATEGORY_LABELS[cat]}
              </button>
            ))}
          </div>

          {/* Import JSON inline panel */}
          {importOpen && (
            <div className="rounded-[6px] bg-[var(--bg-elevated)] border border-[var(--border-elevated)] p-2.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-compact font-semibold text-[var(--text-primary)]">
                  Import Keymap JSON
                </span>
                <div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,application/json"
                    onChange={handleFileImport}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="arc-pressable px-2 py-0.5 rounded-[4px] border border-[var(--border-elevated)] text-compact text-[var(--tone-bull-text)] hover:bg-[var(--bg-hover)]"
                  >
                    Choose .json file…
                  </button>
                </div>
              </div>
              <textarea
                rows={3}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder='Paste exported JSON (e.g. {"version":1,"overrides":{"toggle_theme":"Alt+T"}})'
                className="w-full p-2 rounded-[4px] bg-[var(--bg-void)] border border-[var(--border-elevated)] font-mono-num text-compact text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setImportOpen(false);
                    setImportText('');
                  }}
                  className="arc-pressable px-2.5 py-1 rounded-[4px] border border-[var(--border-elevated)] text-compact text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!importText.trim()}
                  onClick={() => handleApplyImport(importText)}
                  className="arc-pressable px-2.5 py-1 rounded-[4px] bg-[var(--cta-bull-bg)] text-[var(--accent-foreground)] font-display font-bold text-compact hover:bg-[var(--cta-bull-hover)] disabled:opacity-45"
                >
                  Apply JSON
                </button>
              </div>
            </div>
          )}

          {/* Live Conflict Resolution Banner */}
          {pendingConflict && (
            <div
              role="alert"
              className="rounded-[6px] bg-[var(--tone-warn-bg)] border border-[var(--tone-warn-border)] px-3 py-2 text-xs text-[var(--tone-warn-text)] flex items-center justify-between gap-3 flex-wrap"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-[var(--om-warn)] shrink-0" />
                <span>
                  <strong className="font-mono-num">{pendingConflict.combo}</strong> is already
                  assigned to{' '}
                  <strong>
                    {pendingConflict.conflictingIds
                      .map((id) => HOTKEY_ACTION_BY_ID[id].label)
                      .join(', ')}
                  </strong>
                  .
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => handleResolveConflict('swap')}
                  className="arc-pressable inline-flex items-center gap-1 px-2 py-1 rounded-[4px] bg-[var(--cta-bull-bg)] text-[var(--accent-foreground)] font-display font-bold text-compact hover:bg-[var(--cta-bull-hover)]"
                >
                  <ArrowLeftRight className="w-3 h-3" />
                  Swap
                </button>
                <button
                  type="button"
                  onClick={() => handleResolveConflict('override')}
                  className="arc-pressable px-2 py-1 rounded-[4px] border border-[var(--tone-warn-border)] text-[var(--tone-warn-text)] hover:brightness-110 text-compact font-semibold"
                >
                  Override
                </button>
                <button
                  type="button"
                  onClick={() => setPendingConflict(null)}
                  className="arc-pressable px-2 py-1 rounded-[4px] border border-[var(--border-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] text-compact"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Feedback Banner */}
          {feedback && !pendingConflict && (
            <div
              role="status"
              className={`rounded-[4px] px-2.5 py-1.5 text-compact flex items-center justify-between gap-2 border ${
                feedback.tone === 'err'
                  ? 'bg-[var(--tone-bear-bg)] border-[var(--tone-bear-border)] text-[var(--tone-bear-text)]'
                  : feedback.tone === 'warn'
                    ? 'bg-[var(--tone-warn-bg)] border-[var(--tone-warn-border)] text-[var(--tone-warn-text)]'
                    : 'bg-[var(--tone-bull-bg)] border-[var(--tone-bull-border)] text-[var(--tone-bull-text)]'
              }`}
            >
              <span>{feedback.message}</span>
              <button
                type="button"
                onClick={() => setFeedback(null)}
                className="opacity-70 hover:opacity-100"
                aria-label="Dismiss message"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          )}
        </div>

        {/* Actions List */}
        <div className="flex-1 min-h-0 overflow-y-auto cockpit-scroll p-4 bg-[var(--bg-panel)] space-y-4 text-xs">
          {groupedActions.length === 0 ? (
            <div className="py-10 text-center text-[var(--text-secondary)]">
              No shortcuts match &ldquo;{searchQuery.trim()}&rdquo;.
            </div>
          ) : (
            groupedActions.map(({ category, items }) => (
              <div key={category}>
                <div className="text-2xs font-mono-num font-bold uppercase tracking-[0.14em] text-[var(--tone-bull-text)] mb-1.5">
                  {HOTKEY_CATEGORY_LABELS[category]}
                </div>
                <div className="divide-y divide-[var(--border-hairline)] border border-[var(--border-hairline)] rounded-[6px] bg-[var(--bg-elevated)]/65 px-3">
                  {items.map((action) => {
                    const currentCombo = bindings[action.id] ?? action.defaultCombo;
                    const isCustom = currentCombo !== action.defaultCombo;
                    const isRecording = recordingActionId === action.id;
                    const hasConflict = conflictedActionIds.has(action.id);
                    const tokens = formatComboTokens(currentCombo);

                    return (
                      <div
                        key={action.id}
                        className="py-2 flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-[var(--text-primary)]">{action.label}</span>
                            {isCustom && (
                              <span className="px-1 py-px rounded text-2xs font-mono-num bg-[var(--tone-bull-bg)] text-[var(--tone-bull-text)]">
                                edited
                              </span>
                            )}
                            {hasConflict && (
                              <span className="inline-flex items-center gap-0.5 px-1 py-px rounded text-2xs font-mono-num bg-[var(--tone-bear-bg)] text-[var(--tone-bear-text)]">
                                <AlertTriangle className="w-2.5 h-2.5" />
                                conflict
                              </span>
                            )}
                          </div>
                          <div className="text-compact text-[var(--text-muted)] truncate">
                            {action.description}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setPendingConflict(null);
                              setRecordingActionId(isRecording ? null : action.id);
                            }}
                            aria-label={`Remap ${action.label}`}
                            className={`arc-pressable min-w-[88px] px-2 py-1 rounded-[4px] border flex items-center justify-center gap-1 ${
                              isRecording
                                ? 'bg-[var(--tone-bull-bg)] border-[var(--om-bull)] text-[var(--tone-bull-text)] motion-safe:animate-pulse'
                                : hasConflict
                                  ? 'bg-[var(--tone-bear-bg)] border-[var(--tone-bear-border)] hover:brightness-110'
                                  : 'bg-[var(--bg-elevated)] border-[var(--border-elevated)] hover:border-[var(--border-specular)] hover:bg-[var(--bg-hover)]'
                            }`}
                          >
                            {isRecording ? (
                              <span className="font-mono-num text-compact font-semibold">
                                Press keys…
                              </span>
                            ) : (
                              tokens.map((tok, i) => (
                                <kbd key={`${tok}-${i}`} className="kbd-cap">
                                  {tok}
                                </kbd>
                              ))
                            )}
                          </button>

                          <button
                            type="button"
                            disabled={!isCustom}
                            onClick={() => handleResetSingle(action.id)}
                            title={`Reset to ${action.defaultCombo}`}
                            aria-label={`Reset ${action.label} to default`}
                            className="arc-pressable p-1 rounded-[4px] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-25 disabled:cursor-not-allowed"
                          >
                            <RotateCcw className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 px-4 py-2 border-t border-[var(--border-hairline)] bg-[var(--bg-elevated)] flex items-center justify-between text-compact text-[var(--text-muted)] gap-2">
          <span>
            Click any binding to record a new key combo. <kbd className="kbd-cap">Esc</kbd> always
            cancels recording or closes modals.
          </span>
          <span className="font-mono-num shrink-0">Saved locally</span>
        </div>
      </div>
    </div>
  );
};
