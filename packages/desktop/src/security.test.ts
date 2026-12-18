import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isAllowedExternalUrl,
  isLocalAppUrl,
  loadDesktopBuildConfig,
  parseGitHubRepoSlug,
  parseReadyIpcLine,
  resolvePlatformUpdateSlug,
} from './security.js';

describe('Desktop shell security guards', () => {
  it('strictly allowlists HTTPS external URLs for OAuth and configured control plane only', () => {
    const cp = 'https://rh.example.com';
    expect(isAllowedExternalUrl('https://robinhood.com/oauth?client_id=abc', cp)).toBe(true);
    expect(isAllowedExternalUrl('https://discord.com/oauth2/authorize?state=1', cp)).toBe(true);
    expect(isAllowedExternalUrl('https://rh.example.com/auth/discord?mode=desktop', cp)).toBe(true);

    // Rejects HTTP downgrade, arbitrary hosts, file/javascript schemes
    expect(isAllowedExternalUrl('http://robinhood.com/oauth', cp)).toBe(false);
    expect(isAllowedExternalUrl('https://evil.example.com/phish', cp)).toBe(false);
    expect(isAllowedExternalUrl('file:///etc/passwd', cp)).toBe(false);
    expect(isAllowedExternalUrl('javascript:alert(1)', cp)).toBe(false);
    expect(isAllowedExternalUrl('https://rh.example.com.evil.com/auth', cp)).toBe(false);
  });

  it('restricts in-window navigation strictly to the bound 127.0.0.1 loopback port', () => {
    expect(isLocalAppUrl('http://127.0.0.1:41973/', 41973)).toBe(true);
    expect(isLocalAppUrl('http://127.0.0.1:41973/#code=abc', 41973)).toBe(true);
    expect(isLocalAppUrl('http://127.0.0.1:41974/', 41973)).toBe(false);
    expect(isLocalAppUrl('http://localhost:41973/', 41973)).toBe(false);
    expect(isLocalAppUrl('https://127.0.0.1:41973/', 41973)).toBe(false);
  });

  it('parses structured READY IPC lines and ignores regular stdout logs', () => {
    expect(parseReadyIpcLine('Starting Better Robinhood...')).toBeNull();
    expect(parseReadyIpcLine('{"type":"OTHER"}')).toBeNull();
    const ok = parseReadyIpcLine(
      JSON.stringify({
        type: 'BETTER_ROBINHOOD_READY',
        url: 'http://127.0.0.1:41973',
        port: 41973,
        bootstrapUrl: 'http://127.0.0.1:41973/#code=test123',
      }),
    );
    expect(ok).toEqual({
      type: 'BETTER_ROBINHOOD_READY',
      url: 'http://127.0.0.1:41973',
      port: 41973,
      bootstrapUrl: 'http://127.0.0.1:41973/#code=test123',
    });
  });

  it('maps OS/arch to release update slugs cleanly', () => {
    expect(resolvePlatformUpdateSlug('darwin', 'arm64')).toBe('mac-arm64');
    expect(resolvePlatformUpdateSlug('darwin', 'x64')).toBe('mac-x64');
    expect(resolvePlatformUpdateSlug('win32', 'x64')).toBe('win-x64');
    expect(resolvePlatformUpdateSlug('linux', 'x64')).toBeNull();
  });

  it('validates GitHub update repo slugs and loads build-config.json safely', () => {
    expect(parseGitHubRepoSlug('example-org/better-robinhood')).toEqual({
      owner: 'example-org',
      repo: 'better-robinhood',
    });
    expect(parseGitHubRepoSlug({ owner: 'example-org', repo: 'app.v2' })).toEqual({
      owner: 'example-org',
      repo: 'app.v2',
    });
    expect(parseGitHubRepoSlug('../evil/repo')).toBeNull();
    expect(parseGitHubRepoSlug('https://github.com/a/b')).toBeNull();
    expect(parseGitHubRepoSlug('only-one-part')).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'brh-cfg-test-'));
    try {
      const cfgPath = join(dir, 'build-config.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          entitlementRequired: true,
          controlPlaneUrl: 'https://rh.example.com/',
          githubUpdateRepo: 'example-org/better-robinhood',
        }),
      );
      const loaded = loadDesktopBuildConfig(cfgPath);
      expect(loaded.entitlementRequired).toBe(true);
      expect(loaded.controlPlaneUrl).toBe('https://rh.example.com');
      expect(loaded.githubUpdateRepo).toEqual({
        owner: 'example-org',
        repo: 'better-robinhood',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
