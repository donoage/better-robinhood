import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Keyboard,
  LayoutGrid,
  Pencil,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { HotkeyOverrides } from '../lib/hotkeyConfig';
import {
  applyWorkspacePresetToStorage,
  deleteWorkspacePreset,
  exportWorkspacePresetJson,
  importWorkspacePresetJson,
  loadCustomWorkspacePresets,
  loadWorkspacePresets,
  renameWorkspacePreset,
  saveCurrentWorkspacePreset,
  saveCustomWorkspacePresets,
  type WorkspaceLayoutSnapshot,
  type WorkspacePreset,
} from '../lib/workspacePresets';

export interface WorkspacePresetsPopoverProps {
  currentLayout: WorkspaceLayoutSnapshot;
  activePresetId?: string | null;
  currentHotkeyOverrides?: HotkeyOverrides;
  onApplyPreset: (
    preset: WorkspacePreset,
    options: { applyHotkeys: boolean; preferencesPatch: Record<string, unknown> },
  ) => void;
  onClose: () => void;
}

function summarizePresetBadge(preset: WorkspacePreset): string {
  if (preset.layout.workspaceView === 'tos') {
    const pods = preset.layout.tos.podCount;
    return pods === 1 ? 'ToS 1×1' : pods === 4 ? 'ToS 2×2' : pods === 6 ? 'ToS 2×3' : 'ToS 1×2';
  }
  return preset.layout.desk.leftPaneView === 'ladder' ? 'DESK · DOM' : 'DESK';
}

export const WorkspacePresetsPopover: React.FC<WorkspacePresetsPopoverProps> = ({
  currentLayout,
  activePresetId = null,
  currentHotkeyOverrides,
  onApplyPreset,
  onClose,
}) => {
  const [presets, setPresets] = useState<WorkspacePreset[]>(() => loadWorkspacePresets());
  const [newName, setNewName] = useState('');
  const [bundleHotkeysOnSave, setBundleHotkeysOnSave] = useState(false);
  const [applyBundledHotkeys, setApplyBundledHotkeys] = useState(true);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'err';
    message: string;
  } | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const renamingIdRef = useRef<string | null>(null);
  renamingIdRef.current = renamingId;
  const importOpenRef = useRef<boolean>(false);
  importOpenRef.current = importOpen;

  useEffect(() => {
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (renamingIdRef.current !== null) {
          setRenamingId(null);
          return;
        }
        if (importOpenRef.current) {
          setImportOpen(false);
          return;
        }
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      if (prevFocus && document.contains(prevFocus)) {
        prevFocus.focus();
      }
    };
  }, []);

  const builtInPresets = useMemo(() => presets.filter((p) => p.builtIn), [presets]);
  const customPresets = useMemo(() => presets.filter((p) => !p.builtIn), [presets]);
  const hasCurrentHotkeys =
    currentHotkeyOverrides !== undefined && Object.keys(currentHotkeyOverrides).length > 0;

  const refreshPresets = () => {
    setPresets(loadWorkspacePresets());
  };

  const handleLoadPreset = (preset: WorkspacePreset) => {
    const shouldApplyHotkeys = Boolean(applyBundledHotkeys && preset.hotkeyOverrides);
    const patch = applyWorkspacePresetToStorage(preset, {
      applyHotkeys: shouldApplyHotkeys,
    });
    onApplyPreset(preset, {
      applyHotkeys: shouldApplyHotkeys,
      preferencesPatch: patch,
    });
    onClose();
  };

  const handleSaveCurrent = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    const saved = saveCurrentWorkspacePreset(trimmed, currentLayout, {
      hotkeyOverrides: bundleHotkeysOnSave ? currentHotkeyOverrides : undefined,
    });
    setNewName('');
    refreshPresets();
    setFeedback({ tone: 'ok', message: `Saved preset "${saved.name}".` });
  };

  const handleCommitRename = (id: string) => {
    const updated = renameWorkspacePreset(id, renameDraft);
    setRenamingId(null);
    setRenameDraft('');
    if (updated) {
      refreshPresets();
      setFeedback({ tone: 'ok', message: `Renamed preset to "${updated.name}".` });
    }
  };

  const handleDelete = (preset: WorkspacePreset) => {
    if (deleteWorkspacePreset(preset.id)) {
      refreshPresets();
      setFeedback({ tone: 'ok', message: `Deleted "${preset.name}".` });
    }
  };

  const handleDownloadPreset = (preset: WorkspacePreset) => {
    const json = exportWorkspacePresetJson(preset);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const slug = preset.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const link = document.createElement('a');
    link.href = url;
    link.download = `brh-preset-${slug || 'layout'}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setFeedback({ tone: 'ok', message: `Exported "${preset.name}" JSON.` });
  };

  const handleCopyPreset = async (preset: WorkspacePreset) => {
    const json = exportWorkspacePresetJson(preset);
    try {
      await navigator.clipboard.writeText(json);
      setCopiedId(preset.id);
      setTimeout(() => {
        setCopiedId((cur) => (cur === preset.id ? null : cur));
      }, 1800);
    } catch {
      setFeedback({ tone: 'err', message: 'Clipboard unavailable — use Download JSON.' });
    }
  };

  const handleImportJson = (rawJson: string) => {
    const res = importWorkspacePresetJson(rawJson);
    if (!res.ok) {
      setFeedback({ tone: 'err', message: res.error });
      return;
    }
    const existing = loadCustomWorkspacePresets();
    saveCustomWorkspacePresets([...res.presets, ...existing]);
    refreshPresets();
    setImportOpen(false);
    setImportText('');
    setFeedback({
      tone: res.warnings.length > 0 ? 'warn' : 'ok',
      message:
        res.warnings.length > 0
          ? `Imported ${res.presets.length} preset(s) with warning: ${res.warnings[0]}`
          : `Imported ${res.presets.length} workspace preset(s).`,
    });
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    void file.text().then((text) => handleImportJson(text));
  };

  const renderPresetRow = (preset: WorkspacePreset) => {
    const isActive = activePresetId === preset.id;
    const isRenaming = renamingId === preset.id;
    const hotkeyCount = preset.hotkeyOverrides ? Object.keys(preset.hotkeyOverrides).length : 0;

    return (
      <div
        key={preset.id}
        className={`rounded-[5px] border px-2.5 py-2 transition-colors ${
          isActive
            ? 'bg-[#26A69A]/12 border-[#26A69A]/45'
            : 'bg-[#141517] border-white/[0.075] hover:border-white/[0.18]'
        }`}
      >
        {isRenaming ? (
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleCommitRename(preset.id);
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setRenamingId(null);
                }
              }}
              autoFocus
              className="flex-1 h-7 px-2 rounded-[4px] bg-[#202328] border border-white/[0.16] text-xs text-[#E8EAEE] focus:outline-none"
            />
            <button
              type="button"
              onClick={() => handleCommitRename(preset.id)}
              className="p-1 rounded-[4px] bg-[#26A69A] text-[#111214]"
              aria-label="Save name"
            >
              <Check className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setRenamingId(null)}
              className="p-1 rounded-[4px] border border-white/[0.11] text-[#8F95A0]"
              aria-label="Cancel rename"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => handleLoadPreset(preset)}
              className="flex-1 min-w-0 text-left group"
            >
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-display font-semibold text-xs text-[#E8EAEE] group-hover:text-[#8BE0D7] truncate">
                  {preset.name}
                </span>
                <span className="px-1.5 py-px rounded-[3px] font-mono-num text-2xs font-bold bg-white/[0.06] text-[#9BA1AE] shrink-0">
                  {summarizePresetBadge(preset)}
                </span>
                {hotkeyCount > 0 && (
                  <span
                    className="inline-flex items-center gap-0.5 px-1 py-px rounded-[3px] font-mono-num text-2xs bg-[#26A69A]/14 text-[#8BE0D7] shrink-0"
                    title={`Includes ${hotkeyCount} custom hotkey binding(s)`}
                  >
                    <Keyboard className="w-2.5 h-2.5" />
                    {hotkeyCount}
                  </span>
                )}
              </div>
              {preset.description && (
                <div className="text-compact text-[#7D8492] truncate mt-0.5">
                  {preset.description}
                </div>
              )}
            </button>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => void handleCopyPreset(preset)}
                title="Copy preset JSON"
                aria-label={`Copy ${preset.name} JSON`}
                className="p-1 rounded-[4px] text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.06]"
              >
                {copiedId === preset.id ? (
                  <Check className="w-3 h-3 text-[#26A69A]" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
              </button>
              <button
                type="button"
                onClick={() => handleDownloadPreset(preset)}
                title="Download preset JSON"
                aria-label={`Download ${preset.name} JSON`}
                className="p-1 rounded-[4px] text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.06]"
              >
                <Download className="w-3 h-3" />
              </button>
              {!preset.builtIn && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setRenamingId(preset.id);
                      setRenameDraft(preset.name);
                    }}
                    title="Rename preset"
                    aria-label={`Rename ${preset.name}`}
                    className="p-1 rounded-[4px] text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.06]"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDelete(preset)}
                    title="Delete preset"
                    aria-label={`Delete ${preset.name}`}
                    className="p-1 rounded-[4px] text-[#8F95A0] hover:text-[#F0B4AE] hover:bg-[#D1594D]/14"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Workspace Layout Presets"
      data-testid="workspace-presets-popover"
      className="animate-mode-pop absolute right-0 top-[44px] z-50 w-[396px] max-w-[calc(100vw-1.5rem)] rounded-[6px] cockpit-elevated border border-white/[0.11] p-4 text-xs focus:outline-none"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Header */}
      <div className="flex items-center justify-between pb-3 mb-3 border-b border-white/[0.075]">
        <div className="flex items-center gap-2 min-w-0">
          <LayoutGrid className="w-4 h-4 text-[#26A69A] shrink-0" />
          <span className="font-display font-semibold text-sm text-[#E8EAEE] truncate">
            Workspace Presets
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setImportOpen((v) => !v)}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-[4px] border text-compact transition-colors ${
              importOpen
                ? 'bg-[#26A69A]/16 border-[#26A69A]/40 text-[#8BE0D7]'
                : 'border-white/[0.11] text-[#C7CCD6] hover:bg-white/[0.06]'
            }`}
          >
            <Upload className="w-3 h-3" />
            Import
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-[4px] hover:bg-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors"
            aria-label="Close workspace presets"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Save Current Layout Form */}
      <form onSubmit={handleSaveCurrent} className="mb-3 space-y-2">
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            maxLength={64}
            placeholder="Save current layout as…"
            className="flex-1 h-8 px-2.5 rounded-[4px] bg-[#202328] border border-white/[0.11] text-xs text-[#E8EAEE] placeholder:text-[#646A75] focus:border-white/[0.26] focus:outline-none"
          />
          <button
            type="submit"
            disabled={!newName.trim()}
            className="inline-flex items-center gap-1 h-8 px-3 rounded-[4px] bg-[#26A69A] text-[#111214] hover:bg-[#33B8AB] font-display font-bold transition-colors disabled:opacity-45 disabled:cursor-not-allowed shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Save
          </button>
        </div>

        <div className="flex items-center justify-between gap-2 text-compact text-[#8F95A0]">
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={bundleHotkeysOnSave}
              disabled={!hasCurrentHotkeys}
              onChange={(e) => setBundleHotkeysOnSave(e.target.checked)}
              className="w-3.5 h-3.5"
            />
            <span className={!hasCurrentHotkeys ? 'opacity-50' : ''}>
              Bundle custom hotkeys
            </span>
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={applyBundledHotkeys}
              onChange={(e) => setApplyBundledHotkeys(e.target.checked)}
              className="w-3.5 h-3.5"
            />
            <span>Apply bundled hotkeys</span>
          </label>
        </div>
      </form>

      {/* Import JSON Panel */}
      {importOpen && (
        <div className="mb-3 rounded-[5px] bg-[#181A1E] border border-white/[0.11] p-2.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-compact font-semibold text-[#E8EAEE]">
              Import Preset JSON
            </span>
            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="px-2 py-0.5 rounded-[4px] border border-white/[0.11] text-compact text-[#8BE0D7] hover:bg-white/[0.06]"
              >
                Choose .json file…
              </button>
            </div>
          </div>
          <textarea
            rows={3}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder="Paste exported workspace preset JSON…"
            className="w-full p-2 rounded-[4px] bg-[#111214] border border-white/[0.11] font-mono-num text-compact text-[#E8EAEE] placeholder:text-[#646A75] focus:border-white/[0.26] focus:outline-none"
          />
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => {
                setImportOpen(false);
                setImportText('');
              }}
              className="px-2.5 py-1 rounded-[4px] border border-white/[0.11] text-compact text-[#8F95A0] hover:text-[#E8EAEE]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!importText.trim()}
              onClick={() => handleImportJson(importText)}
              className="px-2.5 py-1 rounded-[4px] bg-[#26A69A] text-[#111214] font-display font-bold text-compact hover:bg-[#33B8AB] disabled:opacity-45"
            >
              Import
            </button>
          </div>
        </div>
      )}

      {/* Feedback Banner */}
      {feedback && (
        <div
          role={feedback.tone === 'err' ? 'alert' : 'status'}
          className={`mb-3 rounded-[4px] px-2.5 py-1.5 text-compact flex items-center justify-between gap-2 border ${
            feedback.tone === 'err'
              ? 'bg-[#D1594D]/14 border-[#D1594D]/35 text-[#F0B4AE]'
              : feedback.tone === 'warn'
                ? 'bg-[#D4A14B]/14 border-[#D4A14B]/35 text-[#F3D8A0]'
                : 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#8BE0D7]'
          }`}
        >
          <span className="flex items-center gap-1.5 min-w-0">
            {feedback.tone === 'err' && <AlertTriangle className="w-3.5 h-3.5 shrink-0" />}
            <span className="truncate">{feedback.message}</span>
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="opacity-70 hover:opacity-100 shrink-0"
            aria-label="Dismiss notification"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Presets List */}
      <div className="max-h-[320px] overflow-y-auto cockpit-scroll space-y-3 pr-0.5">
        {customPresets.length > 0 && (
          <div>
            <div className="text-2xs font-mono-num font-bold uppercase tracking-[0.14em] text-[#26A69A] mb-1.5">
              Saved Presets ({customPresets.length})
            </div>
            <div className="space-y-1.5">{customPresets.map(renderPresetRow)}</div>
          </div>
        )}

        <div>
          <div className="text-2xs font-mono-num font-bold uppercase tracking-[0.14em] text-[#8F95A0] mb-1.5">
            Starter Presets
          </div>
          <div className="space-y-1.5">{builtInPresets.map(renderPresetRow)}</div>
        </div>
      </div>
    </div>
  );
};
