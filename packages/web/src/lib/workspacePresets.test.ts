import { describe, expect, it } from 'vitest';
import { loadHotkeyOverrides, type StorageLike } from './hotkeyConfig';
import {
  applyWorkspacePresetToStorage,
  BUILTIN_WORKSPACE_PRESETS,
  captureCurrentWorkspaceLayout,
  createDefaultWorkspaceLayout,
  deleteWorkspacePreset,
  exportWorkspacePresetJson,
  exportWorkspacePresetsBundleJson,
  importWorkspacePresetJson,
  loadCustomWorkspacePresets,
  loadWorkspacePresets,
  renameWorkspacePreset,
  saveCurrentWorkspacePreset,
  WORKSPACE_PRESETS_STORAGE_KEY,
} from './workspacePresets';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, val) => {
      map.set(key, val);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe('workspacePresets', () => {
  it('provides built-in starter presets and protects them from rename/delete', () => {
    const storage = createMemoryStorage();
    const all = loadWorkspacePresets(storage);

    expect(all.length).toBe(BUILTIN_WORKSPACE_PRESETS.length);
    expect(all.some((p) => p.name === 'Default Desk')).toBe(true);
    expect(all.some((p) => p.name === 'Scalper ToS 2x2')).toBe(true);
    expect(all.some((p) => p.name === 'Options Flow & Chain')).toBe(true);

    const builtInId = BUILTIN_WORKSPACE_PRESETS[0]!.id;
    expect(renameWorkspacePreset(builtInId, 'Hacked Name', storage)).toBeNull();
    expect(deleteWorkspacePreset(builtInId, storage)).toBe(false);
  });

  it('saves, loads, renames, and deletes custom workspace presets with bundled hotkeys', () => {
    const storage = createMemoryStorage();
    const layout = createDefaultWorkspaceLayout();
    layout.workspaceView = 'tos';
    layout.tos.podCount = 6;
    layout.preferences.strikeRadius = 20;

    const saved = saveCurrentWorkspacePreset('Morning 0DTE', layout, {
      description: '6-pod ToS grid for opening bell',
      hotkeyOverrides: { toggle_theme: 'Alt+T' },
      storage,
    });

    expect(saved.builtIn).toBe(false);
    expect(saved.name).toBe('Morning 0DTE');
    expect(saved.hotkeyOverrides).toEqual({ toggle_theme: 'Alt+T' });
    expect(storage.getItem(WORKSPACE_PRESETS_STORAGE_KEY)).toBeTruthy();

    const loaded = loadCustomWorkspacePresets(storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.id).toBe(saved.id);
    expect(loaded[0]!.layout.tos.podCount).toBe(6);

    const renamed = renameWorkspacePreset(saved.id, 'Power Hour 0DTE', storage);
    expect(renamed?.name).toBe('Power Hour 0DTE');
    expect(loadCustomWorkspacePresets(storage)[0]!.name).toBe('Power Hour 0DTE');

    expect(deleteWorkspacePreset(saved.id, storage)).toBe(true);
    expect(loadCustomWorkspacePresets(storage)).toHaveLength(0);
  });

  it('captures current layout from storage and applies a preset back to storage + preferences patch', () => {
    const storage = createMemoryStorage();
    const scalper = BUILTIN_WORKSPACE_PRESETS.find((p) => p.id === 'builtin-scalper-tos-2x2')!;
    const presetWithHotkeys = {
      ...scalper,
      hotkeyOverrides: { cancel_all: 'Mod+Shift+X' },
    };

    const patch = applyWorkspacePresetToStorage(presetWithHotkeys, {
      applyHotkeys: true,
      storage,
    });

    expect(patch.workspaceView).toBe('tos');
    expect(patch.tosPodCount).toBe(4);
    expect(patch.strikeRadius).toBe(6);
    expect(patch.smartFastPace).toBe(true);
    expect(loadHotkeyOverrides(storage)).toEqual({ cancel_all: 'Mod+Shift+X' });

    const captured = captureCurrentWorkspaceLayout(
      { workspaceView: 'tos', strikeRadius: 6, orderType: 'smart_chase' },
      storage,
    );
    expect(captured.workspaceView).toBe('tos');
    expect(captured.tos.podCount).toBe(4);
    expect(captured.tos.bounds).toBe('extended');
    expect(captured.desk.leftPaneView).toBe('ladder');
    expect(captured.preferences.smartFastPace).toBe(true);
  });

  it('round-trips single preset and bundle JSON exports cleanly', () => {
    const flowPreset = BUILTIN_WORKSPACE_PRESETS.find(
      (p) => p.id === 'builtin-options-flow-chain',
    )!;
    const singleJson = exportWorkspacePresetJson({
      ...flowPreset,
      hotkeyOverrides: { peg_mid: 'Shift+M' },
    });

    const singleImported = importWorkspacePresetJson(singleJson);
    expect(singleImported.ok).toBe(true);
    if (singleImported.ok) {
      expect(singleImported.presets).toHaveLength(1);
      const p = singleImported.presets[0]!;
      expect(p.builtIn).toBe(false);
      // Should not reuse built-in ID
      expect(p.id).not.toBe(flowPreset.id);
      expect(p.name).toBe('Options Flow & Chain');
      expect(p.layout.desk.deskChainWidthPx).toBe(620);
      expect(p.layout.preferences.strikeRadius).toBe(20);
      expect(p.hotkeyOverrides).toEqual({ peg_mid: 'Shift+M' });
    }

    const bundleJson = exportWorkspacePresetsBundleJson(BUILTIN_WORKSPACE_PRESETS.slice(0, 2));
    const bundleImported = importWorkspacePresetJson(bundleJson);
    expect(bundleImported.ok).toBe(true);
    if (bundleImported.ok) {
      expect(bundleImported.presets).toHaveLength(2);
    }
  });

  it('strictly rejects malformed JSON, invalid schemas, and prototype-pollution payloads', () => {
    expect(importWorkspacePresetJson('').ok).toBe(false);
    expect(importWorkspacePresetJson('{broken').ok).toBe(false);
    expect(importWorkspacePresetJson('[]').ok).toBe(false);
    expect(importWorkspacePresetJson('{"version":2,"preset":{}}').ok).toBe(false);
    expect(
      importWorkspacePresetJson(
        JSON.stringify({
          name: 'Bad Mode',
          layout: { workspaceView: 'invalid_mode' },
        }),
      ).ok,
    ).toBe(false);

    // Prototype-pollution payload must be rejected
    const protoPayload = '{"name":"Evil","__proto__":{"polluted":true},"layout":{"workspaceView":"desk"}}';
    expect(importWorkspacePresetJson(protoPayload).ok).toBe(false);
  });

  it('supports 1-pod ToS layout and normalizes legacy D/Wk/Mo/12h pod timeframes on import', () => {
    const storage = createMemoryStorage();
    const layout = createDefaultWorkspaceLayout();
    layout.workspaceView = 'tos';
    layout.tos.podCount = 1;
    layout.tos.podTimeframes = ['30s', '1m', '5m', '1h', '4h', '1w'];

    const saved = saveCurrentWorkspacePreset('Single Focus ToS', layout, { storage });
    expect(saved.layout.tos.podCount).toBe(1);
    const patch = applyWorkspacePresetToStorage(saved, { storage });
    expect(patch.tosPodCount).toBe(1);

    const captured = captureCurrentWorkspaceLayout({ workspaceView: 'tos' }, storage);
    expect(captured.tos.podCount).toBe(1);
    expect(captured.tos.podTimeframes).toEqual(['30s', '1m', '5m', '1h', '4h', '1w']);

    const legacyJson = JSON.stringify({
      version: 1,
      kind: 'brh-workspace-preset',
      preset: {
        name: 'Legacy ToS Preset',
        layout: {
          workspaceView: 'tos',
          tos: {
            podCount: 4,
            podTimeframes: ['5m', '15m', '12h', 'D', 'Wk', 'Mo'],
          },
          preferences: {
            chartInterval: '30second',
          },
        },
      },
    });
    const imported = importWorkspacePresetJson(legacyJson);
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.presets[0]!.layout.tos.podTimeframes).toEqual([
        '5m',
        '15m',
        '4h',
        '1d',
        '1w',
        '1w',
      ]);
      expect(imported.presets[0]!.layout.preferences.chartInterval).toBe('30second');
    }
  });

  it('sanitizes out-of-range numeric dimensions, control characters, and invalid hotkeys on import', () => {
    const raw = JSON.stringify({
      version: 1,
      kind: 'brh-workspace-preset',
      preset: {
        name: '  \u0000Desk\u0007 Extreme  ',
        description: 'Line\u0000break test',
        layout: {
          workspaceView: 'desk',
          desk: {
            leftPaneView: 'chain',
            deskChartPct: 999,
            deskChainWidthPx: 10,
            deskTicketWidthPx: 9999,
          },
          tos: {
            leftRailWidthPx: 9999,
            podSplits: [5, 100, 50, 50, 50, 50],
          },
        },
        hotkeyOverrides: {
          toggle_theme: 'alt+t',
          bogus_action: 'Alt+9',
          peg_bid: 'Escape',
        },
      },
    });

    const res = importWorkspacePresetJson(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      const p = res.presets[0]!;
      expect(p.name).toBe('Desk Extreme');
      expect(p.description).toBe('Linebreak test');
      expect(p.layout.desk.deskChartPct).toBe(76);
      expect(p.layout.desk.deskChainWidthPx).toBe(452);
      expect(p.layout.desk.deskTicketWidthPx).toBe(520);
      expect(p.layout.tos.leftRailWidthPx).toBe(380);
      expect(p.layout.tos.podSplits[0]).toBe(30);
      expect(p.layout.tos.podSplits[1]).toBe(72);
      expect(p.hotkeyOverrides).toEqual({ toggle_theme: 'Alt+T' });
      expect(res.warnings.length).toBe(2);
    }
  });
});
