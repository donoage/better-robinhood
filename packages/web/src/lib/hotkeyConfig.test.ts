import { describe, expect, it } from 'vitest';
import {
  comboFromKeyboardEvent,
  detectHotkeyConflicts,
  exportHotkeyConfigJson,
  findConflictsForCombo,
  formatCombo,
  formatComboTokens,
  getDefaultHotkeyBindings,
  HOTKEY_ACTIONS,
  HOTKEYS_STORAGE_KEY,
  importHotkeyConfigJson,
  loadHotkeyOverrides,
  matchesCombo,
  normalizeCombo,
  rebindHotkey,
  resetAllHotkeys,
  resetSingleHotkey,
  resolveHotkeyBindings,
  saveHotkeyOverrides,
  type KeyboardEventLike,
  type StorageLike,
} from './hotkeyConfig';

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

function makeKeyEvent(partial: Partial<KeyboardEventLike> & { key: string }): KeyboardEventLike {
  return {
    key: partial.key,
    code: partial.code,
    metaKey: partial.metaKey ?? false,
    ctrlKey: partial.ctrlKey ?? false,
    altKey: partial.altKey ?? false,
    shiftKey: partial.shiftKey ?? false,
  };
}

describe('hotkeyConfig', () => {
  it('has unique action IDs and zero conflicts in default bindings', () => {
    const ids = new Set(HOTKEY_ACTIONS.map((a) => a.id));
    expect(ids.size).toBe(HOTKEY_ACTIONS.length);

    const defaults = getDefaultHotkeyBindings();
    expect(detectHotkeyConflicts(defaults)).toEqual([]);
  });

  it('normalizes combos into canonical cross-platform form', () => {
    expect(normalizeCombo('cmd+k')).toBe('Mod+K');
    expect(normalizeCombo('Ctrl + k')).toBe('Mod+K');
    expect(normalizeCombo('alt+1')).toBe('Alt+1');
    expect(normalizeCombo('option+arrowleft')).toBe('Alt+ArrowLeft');
    expect(normalizeCombo('shift+p')).toBe('Shift+P');
    expect(normalizeCombo('Shift+?')).toBe('?');
    expect(normalizeCombo('ctrl+shift+enter')).toBe('Mod+Shift+Enter');
    expect(normalizeCombo('/')).toBe('/');
    expect(normalizeCombo('Escape')).toBeNull();
    expect(normalizeCombo('Shift')).toBeNull();
    expect(normalizeCombo('')).toBeNull();
    expect(normalizeCombo('A+B')).toBeNull();
  });

  it('formats combos for macOS and non-macOS platforms', () => {
    expect(formatCombo('Mod+K', { mac: true })).toBe('⌘+K');
    expect(formatCombo('Mod+K', { mac: false })).toBe('Ctrl+K');
    expect(formatComboTokens('Mod+Enter', { mac: true })).toEqual(['⌘', '↵']);
    expect(formatComboTokens('Alt+ArrowLeft', { mac: false })).toEqual(['Alt', '←']);
    expect(formatComboTokens('Shift+P', { mac: false })).toEqual(['Shift', 'P']);
  });

  it('matches KeyboardEvents accurately including macOS Option-digit & shifted punctuation', () => {
    // Alt+1 on macOS emits e.key === '¡' with e.code === 'Digit1'
    expect(
      matchesCombo(makeKeyEvent({ key: '¡', code: 'Digit1', altKey: true }), 'Alt+1'),
    ).toBe(true);
    expect(
      matchesCombo(makeKeyEvent({ key: '1', code: 'Digit1', altKey: true }), 'Alt+1'),
    ).toBe(true);
    expect(matchesCombo(makeKeyEvent({ key: '1' }), 'Alt+1')).toBe(false);

    // Mod+K matches Cmd+K and Ctrl+K, rejects Shift+Cmd+K
    expect(matchesCombo(makeKeyEvent({ key: 'k', metaKey: true }), 'Mod+K')).toBe(true);
    expect(matchesCombo(makeKeyEvent({ key: 'K', ctrlKey: true }), 'Mod+K')).toBe(true);
    expect(
      matchesCombo(makeKeyEvent({ key: 'K', metaKey: true, shiftKey: true }), 'Mod+K'),
    ).toBe(false);

    // Shift+P vs plain P
    expect(matchesCombo(makeKeyEvent({ key: 'P', shiftKey: true }), 'Shift+P')).toBe(true);
    expect(matchesCombo(makeKeyEvent({ key: 'P', shiftKey: true }), 'P')).toBe(false);
    expect(matchesCombo(makeKeyEvent({ key: 'p' }), 'P')).toBe(true);
    expect(matchesCombo(makeKeyEvent({ key: 'p' }), 'Shift+P')).toBe(false);

    // Shifted punctuation `?`, `-`/`_`, `=`/`+`
    expect(matchesCombo(makeKeyEvent({ key: '?', shiftKey: true }), '?')).toBe(true);
    expect(matchesCombo(makeKeyEvent({ key: '_' , shiftKey: true }), '-')).toBe(true);
    expect(matchesCombo(makeKeyEvent({ key: '+', shiftKey: true }), '=')).toBe(true);
  });

  it('records combos from KeyboardEvent and ignores bare modifiers and Escape', () => {
    expect(comboFromKeyboardEvent(makeKeyEvent({ key: 'Shift', shiftKey: true }))).toBeNull();
    expect(comboFromKeyboardEvent(makeKeyEvent({ key: 'Escape' }))).toBeNull();
    expect(
      comboFromKeyboardEvent(makeKeyEvent({ key: 'k', metaKey: true })),
    ).toBe('Mod+K');
    expect(
      comboFromKeyboardEvent(makeKeyEvent({ key: '¡', code: 'Digit1', altKey: true })),
    ).toBe('Alt+1');
    expect(
      comboFromKeyboardEvent(makeKeyEvent({ key: 'P', shiftKey: true })),
    ).toBe('Shift+P');
    expect(
      comboFromKeyboardEvent(makeKeyEvent({ key: '?', shiftKey: true })),
    ).toBe('?');
  });

  it('detects conflicts and supports swap vs override rebinding', () => {
    const defaults = getDefaultHotkeyBindings();
    expect(findConflictsForCombo(defaults, 'peg_bid', 'M')).toEqual(['peg_mid']);

    // Override leaves both bound to M
    const overridden = rebindHotkey({}, 'peg_bid', 'M', 'override');
    const resolvedOverridden = resolveHotkeyBindings(overridden);
    expect(resolvedOverridden.peg_bid).toBe('M');
    expect(resolvedOverridden.peg_mid).toBe('M');
    expect(detectHotkeyConflicts(resolvedOverridden)).toEqual([
      { combo: 'M', actionIds: ['peg_bid', 'peg_mid'] },
    ]);

    // Swap exchanges B and M cleanly with zero conflicts
    const swapped = rebindHotkey({}, 'peg_bid', 'M', 'swap');
    const resolvedSwapped = resolveHotkeyBindings(swapped);
    expect(resolvedSwapped.peg_bid).toBe('M');
    expect(resolvedSwapped.peg_mid).toBe('B');
    expect(detectHotkeyConflicts(resolvedSwapped)).toEqual([]);
  });

  it('binds number keys 1..9 to normalized chart timeframes instead of watchlist slots', () => {
    const defaults = getDefaultHotkeyBindings();
    expect(defaults.timeframe_1).toBe('1');
    expect(defaults.timeframe_2).toBe('2');
    expect(defaults.timeframe_3).toBe('3');
    expect(defaults.timeframe_4).toBe('4');
    expect(defaults.timeframe_5).toBe('5');
    expect(defaults.timeframe_6).toBe('6');
    expect(defaults.timeframe_7).toBe('7');
    expect(defaults.timeframe_8).toBe('8');
    expect(defaults.timeframe_9).toBe('9');
    expect('watchlist_1' in defaults).toBe(false);
  });

  it('migrates legacy watchlist_1..6 overrides cleanly out of brh:hotkeys:v1 on load', () => {
    const storage = createMemoryStorage();
    storage.setItem(
      HOTKEYS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        overrides: {
          watchlist_1: 'Alt+1',
          watchlist_2: 'Alt+2',
          toggle_theme: 'Alt+T',
        },
      }),
    );

    expect(loadHotkeyOverrides(storage)).toEqual({ toggle_theme: 'Alt+T' });
    const persisted = JSON.parse(storage.getItem(HOTKEYS_STORAGE_KEY) ?? '{}') as {
      overrides?: Record<string, string>;
    };
    expect(persisted.overrides).toEqual({ toggle_theme: 'Alt+T' });

    // If ONLY legacy keys existed, the storage key is removed cleanly
    storage.setItem(
      HOTKEYS_STORAGE_KEY,
      JSON.stringify({ version: 1, overrides: { watchlist_1: 'Shift+1' } }),
    );
    expect(loadHotkeyOverrides(storage)).toEqual({});
    expect(storage.getItem(HOTKEYS_STORAGE_KEY)).toBeNull();
  });

  it('persists overrides to storage, resets single action, and resets all defaults', () => {
    const storage = createMemoryStorage();

    saveHotkeyOverrides({ toggle_theme: 'Alt+T', peg_bid: 'Shift+B' }, storage);
    expect(storage.getItem(HOTKEYS_STORAGE_KEY)).toBeTruthy();
    expect(loadHotkeyOverrides(storage)).toEqual({
      toggle_theme: 'Alt+T',
      peg_bid: 'Shift+B',
    });

    const afterSingleReset = resetSingleHotkey(loadHotkeyOverrides(storage), 'peg_bid');
    saveHotkeyOverrides(afterSingleReset, storage);
    expect(loadHotkeyOverrides(storage)).toEqual({ toggle_theme: 'Alt+T' });

    resetAllHotkeys(storage);
    expect(loadHotkeyOverrides(storage)).toEqual({});
    expect(storage.getItem(HOTKEYS_STORAGE_KEY)).toBeNull();
  });

  it('exports and imports keymap JSON with strict validation and warnings', () => {
    const json = exportHotkeyConfigJson({ toggle_theme: 'Alt+T', cancel_all: 'Mod+Shift+X' });
    const imported = importHotkeyConfigJson(json);
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.overrides).toEqual({
        toggle_theme: 'Alt+T',
        cancel_all: 'Mod+Shift+X',
      });
      expect(imported.warnings).toEqual([]);
    }

    // Malformed JSON never crashes
    expect(importHotkeyConfigJson('{not valid json').ok).toBe(false);
    expect(importHotkeyConfigJson('').ok).toBe(false);
    expect(importHotkeyConfigJson('[]').ok).toBe(false);

    // Unknown action IDs and invalid combos are safely skipped with warnings
    const partial = importHotkeyConfigJson(
      JSON.stringify({
        version: 1,
        overrides: {
          toggle_theme: 'alt+t',
          unknown_action: 'Alt+Z',
          peg_bid: 'Escape',
        },
      }),
    );
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      expect(partial.overrides).toEqual({ toggle_theme: 'Alt+T' });
      expect(partial.warnings.length).toBe(2);
    }
  });
});
