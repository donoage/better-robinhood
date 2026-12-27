import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isAllowedExternalUrl,
  isAuthorizedDesktopIpcSender,
  isLocalAppUrl,
  loadDesktopBuildConfig,
  parseGitHubRepoSlug,
  parseReadyIpcLine,
  resolvePlatformUpdateSlug,
  sanitizeChildEnv,
} from './security.js';
import { TRAY_ICON_1X_PNG_B64, TRAY_ICON_2X_PNG_B64 } from './trayIcon.js';
import { COMPANION_TOOLS } from '../../web/src/lib/companionTools.js';

describe('Desktop shell security guards', () => {
  it('strictly allowlists HTTPS external URLs for Robinhood OAuth, GitHub, and companion tools only', () => {
    expect(isAllowedExternalUrl('https://robinhood.com/oauth?client_id=abc')).toBe(true);
    expect(isAllowedExternalUrl('https://www.robinhood.com/login')).toBe(true);
    expect(isAllowedExternalUrl('https://github.com/donoage/better-robinhood/releases')).toBe(true);
    expect(
      isAllowedExternalUrl('https://bigearnings.ai/?utm_source=better-robinhood&utm_medium=app'),
    ).toBe(true);
    expect(
      isAllowedExternalUrl('https://bigtape.app/?utm_source=better-robinhood&utm_medium=app'),
    ).toBe(true);
    // Keep desktop external-URL allowlist aligned with every web companion tool entry
    for (const tool of COMPANION_TOOLS) {
      expect(isAllowedExternalUrl(tool.url)).toBe(true);
    }

    // Rejects Discord, HTTP downgrade, arbitrary hosts, subdomains, file/javascript schemes
    expect(isAllowedExternalUrl('https://discord.com/oauth2/authorize?state=1')).toBe(false);
    expect(isAllowedExternalUrl('http://robinhood.com/oauth')).toBe(false);
    expect(isAllowedExternalUrl('http://bigearnings.ai/')).toBe(false);
    expect(isAllowedExternalUrl('http://bigtape.app/')).toBe(false);
    expect(isAllowedExternalUrl('https://evil.bigearnings.ai/')).toBe(false);
    expect(isAllowedExternalUrl('https://bigtape.app.evil.com/')).toBe(false);
    expect(isAllowedExternalUrl('https://evil.example.com/phish')).toBe(false);
    expect(isAllowedExternalUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedExternalUrl('https://robinhood.com.evil.com/auth')).toBe(false);
  });

  it('restricts in-window navigation strictly to the bound 127.0.0.1 loopback port', () => {
    expect(isLocalAppUrl('http://127.0.0.1:41973/', 41973)).toBe(true);
    expect(isLocalAppUrl('http://127.0.0.1:41973/#code=abc', 41973)).toBe(true);
    expect(isLocalAppUrl('http://127.0.0.1:41974/', 41973)).toBe(false);
    expect(isLocalAppUrl('http://localhost:41973/', 41973)).toBe(false);
    expect(isLocalAppUrl('https://127.0.0.1:41973/', 41973)).toBe(false);
  });

  it('authorizes desktop IPC strictly for the main window top frame on the bound loopback port', () => {
    expect(
      isAuthorizedDesktopIpcSender({
        isMainWindowSender: true,
        isMainFrame: true,
        senderFrameUrl: 'http://127.0.0.1:41973/',
        boundPort: 41973,
      }),
    ).toBe(true);
    expect(
      isAuthorizedDesktopIpcSender({
        isMainWindowSender: false,
        isMainFrame: true,
        senderFrameUrl: 'http://127.0.0.1:41973/',
        boundPort: 41973,
      }),
    ).toBe(false);
    expect(
      isAuthorizedDesktopIpcSender({
        isMainWindowSender: true,
        isMainFrame: false,
        senderFrameUrl: 'http://127.0.0.1:41973/',
        boundPort: 41973,
      }),
    ).toBe(false);
    expect(
      isAuthorizedDesktopIpcSender({
        isMainWindowSender: true,
        isMainFrame: true,
        senderFrameUrl: 'data:text/html,splash',
        boundPort: 41973,
      }),
    ).toBe(false);
    expect(
      isAuthorizedDesktopIpcSender({
        isMainWindowSender: true,
        isMainFrame: true,
        senderFrameUrl: 'http://127.0.0.1:41973/',
        boundPort: null,
      }),
    ).toBe(false);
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

    // Rejects non-loopback or port-mismatched IPC URLs
    expect(
      parseReadyIpcLine(
        JSON.stringify({
          type: 'BETTER_ROBINHOOD_READY',
          url: 'https://evil.example.com',
          port: 41973,
          bootstrapUrl: 'http://127.0.0.1:41973/#code=test123',
        }),
      ),
    ).toBeNull();
    expect(
      parseReadyIpcLine(
        JSON.stringify({
          type: 'BETTER_ROBINHOOD_READY',
          url: 'http://127.0.0.1:41973',
          port: 41973,
          bootstrapUrl: 'http://127.0.0.1:41974/#code=test123',
        }),
      ),
    ).toBeNull();
  });

  it('sanitizes child env case-insensitively (stripping RH_* when packaged and dangerous Node/TLS vars always)', () => {
    const raw: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/Users/trader',
      RH_MCP_URL: 'https://evil.example.com',
      rh_mcp_url: 'https://evil-lower.example.com',
      Rh_Allow_Loopback_Session: '1',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      node_tls_reject_unauthorized: '0',
      SSL_CERT_FILE: '/tmp/evil.pem',
      OPENSSL_CONF: '/tmp/openssl.cnf',
      NODE_USE_ENV_PROXY: '1',
      https_proxy: 'http://127.0.0.1:8888',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      ELECTRON_RUN_AS_NODE: '1',
    };

    const packaged = sanitizeChildEnv(raw, true);
    expect(packaged.PATH).toBe('/usr/bin');
    expect(packaged.HOME).toBe('/Users/trader');
    expect(packaged.RH_MCP_URL).toBeUndefined();
    expect(packaged['rh_mcp_url']).toBeUndefined();
    expect(packaged['Rh_Allow_Loopback_Session']).toBeUndefined();
    expect(packaged.NODE_OPTIONS).toBeUndefined();
    expect(packaged['node_tls_reject_unauthorized']).toBeUndefined();
    expect(packaged.SSL_CERT_FILE).toBeUndefined();
    expect(packaged.OPENSSL_CONF).toBeUndefined();
    expect(packaged.NODE_USE_ENV_PROXY).toBeUndefined();
    expect(packaged['https_proxy']).toBeUndefined();
    expect(packaged.LD_PRELOAD).toBeUndefined();
    expect(packaged.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(packaged.ELECTRON_RUN_AS_NODE).toBeUndefined();

    // Unpackaged dev builds preserve RH_* overrides while still stripping Node/TLS injection vars
    const unpackaged = sanitizeChildEnv(raw, false);
    expect(unpackaged.RH_MCP_URL).toBe('https://evil.example.com');
    expect(unpackaged.NODE_OPTIONS).toBeUndefined();
    expect(unpackaged['node_tls_reject_unauthorized']).toBeUndefined();
  });

  it('maps OS/arch to release update slugs cleanly', () => {
    expect(resolvePlatformUpdateSlug('darwin', 'arm64')).toBe('mac-arm64');
    expect(resolvePlatformUpdateSlug('darwin', 'x64')).toBe('mac-x64');
    expect(resolvePlatformUpdateSlug('win32', 'x64')).toBe('win-x64');
    expect(resolvePlatformUpdateSlug('linux', 'x64')).toBe('linux-x64');
    expect(resolvePlatformUpdateSlug('linux', 'arm64')).toBe('linux-arm64');
    expect(resolvePlatformUpdateSlug('linux', 'ia32')).toBeNull();
    expect(resolvePlatformUpdateSlug('freebsd', 'x64')).toBeNull();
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
          githubUpdateRepo: 'example-org/better-robinhood',
        }),
      );
      const loaded = loadDesktopBuildConfig(cfgPath);
      expect(loaded.githubUpdateRepo).toEqual({
        owner: 'example-org',
        repo: 'better-robinhood',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('embeds valid 18x18 (@1x) and 36x36 (@2x) raster PNGs for Electron tray icon', () => {
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const buf1x = Buffer.from(TRAY_ICON_1X_PNG_B64, 'base64');
    const buf2x = Buffer.from(TRAY_ICON_2X_PNG_B64, 'base64');

    expect(buf1x.subarray(0, 8).equals(pngSignature)).toBe(true);
    expect(buf1x.readUInt32BE(16)).toBe(18);
    expect(buf1x.readUInt32BE(20)).toBe(18);

    expect(buf2x.subarray(0, 8).equals(pngSignature)).toBe(true);
    expect(buf2x.readUInt32BE(16)).toBe(36);
    expect(buf2x.readUInt32BE(20)).toBe(36);
  });
});
