import { afterEach, describe, expect, it } from 'vitest';
import {
  formatUpdateVersionLabel,
  getDesktopUpdateBridge,
  parseDesktopUpdateState,
  parseRestartToUpdateResult,
  shouldShowDesktopUpdateBanner,
} from './desktopUpdate.js';

describe('Desktop update web bridge helpers', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('parses and sanitizes desktop update states defensively', () => {
    expect(parseDesktopUpdateState(null)).toEqual({ status: 'idle' });
    expect(parseDesktopUpdateState({ status: 'idle' })).toEqual({ status: 'idle' });
    expect(parseDesktopUpdateState({ status: 'downloaded', version: '   ' })).toEqual({
      status: 'idle',
    });
    expect(
      parseDesktopUpdateState({
        status: 'downloaded',
        version: ' 0.2.9 ',
        releaseName: ' Better Robinhood v0.2.9 ',
        releaseDate: '2026-12-22T15:00:00Z',
        installing: true,
        error: '  ',
      }),
    ).toEqual({
      status: 'downloaded',
      version: '0.2.9',
      releaseName: 'Better Robinhood v0.2.9',
      releaseDate: '2026-12-22T15:00:00Z',
      installing: true,
      error: null,
    });
  });

  it('parses restartToUpdate IPC responses safely', () => {
    expect(parseRestartToUpdateResult({ ok: true })).toEqual({ ok: true });
    expect(parseRestartToUpdateResult({ ok: false, error: 'Unauthorized IPC sender.' })).toEqual({
      ok: false,
      error: 'Unauthorized IPC sender.',
    });
    expect(parseRestartToUpdateResult(undefined)).toEqual({
      ok: false,
      error: 'Unexpected response from desktop updater.',
    });
  });

  it('formats version labels without duplicating a leading v', () => {
    expect(formatUpdateVersionLabel('0.2.9')).toBe('v0.2.9');
    expect(formatUpdateVersionLabel('v0.2.9')).toBe('v0.2.9');
    expect(formatUpdateVersionLabel('V1.0.0')).toBe('V1.0.0');
    expect(formatUpdateVersionLabel('  ')).toBe('');
  });

  it('computes banner visibility across dismissal, newer versions, installing, and errors', () => {
    expect(shouldShowDesktopUpdateBanner({ status: 'idle' }, null)).toBe(false);

    const v029 = {
      status: 'downloaded' as const,
      version: '0.2.9',
      releaseName: null,
      releaseDate: null,
      installing: false,
      error: null,
    };
    expect(shouldShowDesktopUpdateBanner(v029, null)).toBe(true);
    expect(shouldShowDesktopUpdateBanner(v029, '0.2.9')).toBe(false);
    // Newer release re-surfaces the banner even after dismissing an older version
    expect(shouldShowDesktopUpdateBanner({ ...v029, version: '0.2.10' }, '0.2.9')).toBe(true);
    // Tray-initiated restart or install error re-surfaces even if dismissed
    expect(shouldShowDesktopUpdateBanner({ ...v029, installing: true }, '0.2.9')).toBe(true);
    expect(
      shouldShowDesktopUpdateBanner({ ...v029, error: 'Installer failed' }, '0.2.9'),
    ).toBe(true);
  });

  it('returns desktop update bridge only when running inside Electron with complete update methods', () => {
    expect(getDesktopUpdateBridge()).toBeNull();

    (globalThis as { window?: unknown }).window = {
      betterRobinhoodDesktop: { isDesktop: true, platform: 'darwin', arch: 'arm64' },
    };
    expect(getDesktopUpdateBridge()).toBeNull();

    const completeBridge = {
      isDesktop: true,
      platform: 'darwin',
      arch: 'arm64',
      getUpdateState: async () => ({ status: 'idle' }),
      onUpdateState: () => () => {},
      restartToUpdate: async () => ({ ok: true }),
    };
    (globalThis as { window?: unknown }).window = { betterRobinhoodDesktop: completeBridge };
    expect(getDesktopUpdateBridge()).toBe(completeBridge);
  });
});
