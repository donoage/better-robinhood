import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { shouldDeferTopBarEscape } from './TopBar.js';

const dir = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(dir, 'TopBar.tsx'), 'utf8');

function fakeElement(tagName: string, matchingSelectors: readonly string[] = []): EventTarget {
  return {
    tagName,
    closest: (selector: string) => {
      const parts = selector.split(',').map((s) => s.trim());
      return parts.some((p) => matchingSelectors.includes(p)) ? {} : null;
    },
  } as unknown as EventTarget;
}

describe('[P1-W11] TopBar capture-phase Escape deferral for nested controls and popovers', () => {
  it('defers Escape when an inner CockpitSelect menu is open inside RiskSettingsPopover', () => {
    expect(
      shouldDeferTopBarEscape({
        openMenu: 'settings',
        target: fakeElement('BUTTON'),
        hasOpenCockpitSelectMenu: true,
        hasMountedPresetsPopover: false,
      }),
    ).toBe(true);
  });

  it('defers Escape when WorkspacePresetsPopover is mounted so rename/import/close handles Escape in order', () => {
    expect(
      shouldDeferTopBarEscape({
        openMenu: 'presets',
        target: fakeElement('INPUT', ['[data-testid="workspace-presets-popover"]']),
        hasOpenCockpitSelectMenu: false,
        hasMountedPresetsPopover: true,
      }),
    ).toBe(true);

    // Fallback: if presets popover is still loading or errored out (not mounted), TopBar still closes on Escape
    expect(
      shouldDeferTopBarEscape({
        openMenu: 'presets',
        target: fakeElement('DIV'),
        hasOpenCockpitSelectMenu: false,
        hasMountedPresetsPopover: false,
      }),
    ).toBe(false);
  });

  it('defers Escape for native <select>, listbox options, and inline rename/import inputs inside presets popover', () => {
    expect(
      shouldDeferTopBarEscape({
        openMenu: 'settings',
        target: fakeElement('SELECT'),
        hasOpenCockpitSelectMenu: false,
        hasMountedPresetsPopover: false,
      }),
    ).toBe(true);

    expect(
      shouldDeferTopBarEscape({
        openMenu: 'settings',
        target: fakeElement('OPTION', ['select']),
        hasOpenCockpitSelectMenu: false,
        hasMountedPresetsPopover: false,
      }),
    ).toBe(true);

    expect(
      shouldDeferTopBarEscape({
        openMenu: 'settings',
        target: fakeElement('BUTTON', ['[role="listbox"]']),
        hasOpenCockpitSelectMenu: false,
        hasMountedPresetsPopover: false,
      }),
    ).toBe(true);

    expect(
      shouldDeferTopBarEscape({
        openMenu: 'settings',
        target: fakeElement('TEXTAREA', ['[data-testid="workspace-presets-popover"]']),
        hasOpenCockpitSelectMenu: false,
        hasMountedPresetsPopover: false,
      }),
    ).toBe(true);
  });

  it('allows Escape to close RiskSettingsPopover or Tools popover when no nested select/listbox is active', () => {
    expect(
      shouldDeferTopBarEscape({
        openMenu: 'settings',
        target: fakeElement('INPUT'),
        hasOpenCockpitSelectMenu: false,
        hasMountedPresetsPopover: false,
      }),
    ).toBe(false);

    expect(
      shouldDeferTopBarEscape({
        openMenu: 'tools',
        target: null,
        hasOpenCockpitSelectMenu: false,
        hasMountedPresetsPopover: false,
      }),
    ).toBe(false);
  });

  it('wires shouldDeferTopBarEscape into the capture-phase onEsc listener before preventDefault/stopPropagation', () => {
    const onEscStart = source.indexOf('const onEsc = (e: KeyboardEvent) => {');
    const onEscEnd = source.indexOf("document.addEventListener('mousedown', onDocClick);", onEscStart);
    expect(onEscStart).toBeGreaterThan(-1);
    const block = source.slice(onEscStart, onEscEnd);
    const deferIdx = block.indexOf('shouldDeferTopBarEscape(');
    const preventIdx = block.indexOf('e.preventDefault();');
    expect(deferIdx).toBeGreaterThan(-1);
    expect(preventIdx).toBeGreaterThan(deferIdx);
    expect(block).toContain('[data-cockpit-select-menu="true"]');
    expect(block).toContain('[data-testid="workspace-presets-popover"]');
  });
});
