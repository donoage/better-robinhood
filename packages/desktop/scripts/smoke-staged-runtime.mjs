import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { FuseState, FuseV1Options, getCurrentFuseWire } = require('@electron/fuses');
const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, '..');

function resolvePackagedTargets() {
  const candidates = [
    // macOS arm64 packaged bundle
    {
      label: 'packaged-mac-arm64',
      bin: join(desktopDir, 'release', 'mac-arm64', 'Better Robinhood.app', 'Contents', 'MacOS', 'Better Robinhood'),
      entry: join(
        desktopDir,
        'release',
        'mac-arm64',
        'Better Robinhood.app',
        'Contents',
        'Resources',
        'app-runtime',
        'packages',
        'server',
        'dist',
        'index.js',
      ),
    },
    // macOS x64 packaged bundle
    {
      label: 'packaged-mac-x64',
      bin: join(desktopDir, 'release', 'mac', 'Better Robinhood.app', 'Contents', 'MacOS', 'Better Robinhood'),
      entry: join(
        desktopDir,
        'release',
        'mac',
        'Better Robinhood.app',
        'Contents',
        'Resources',
        'app-runtime',
        'packages',
        'server',
        'dist',
        'index.js',
      ),
    },
    // Windows x64 packaged unpacked directory
    {
      label: 'packaged-win-x64',
      bin: join(desktopDir, 'release', 'win-unpacked', 'Better Robinhood.exe'),
      entry: join(
        desktopDir,
        'release',
        'win-unpacked',
        'resources',
        'app-runtime',
        'packages',
        'server',
        'dist',
        'index.js',
      ),
    },
    // Linux x64 packaged unpacked directory
    {
      label: 'packaged-linux-x64',
      bin: join(desktopDir, 'release', 'linux-unpacked', 'better-robinhood'),
      entry: join(
        desktopDir,
        'release',
        'linux-unpacked',
        'resources',
        'app-runtime',
        'packages',
        'server',
        'dist',
        'index.js',
      ),
    },
    // Linux arm64 packaged unpacked directory
    {
      label: 'packaged-linux-arm64',
      bin: join(desktopDir, 'release', 'linux-arm64-unpacked', 'better-robinhood'),
      entry: join(
        desktopDir,
        'release',
        'linux-arm64-unpacked',
        'resources',
        'app-runtime',
        'packages',
        'server',
        'dist',
        'index.js',
      ),
    },
  ];

  const requestedTarget = (process.env['BRH_SMOKE_TARGET'] ?? '').trim();
  if (requestedTarget) {
    const matched = candidates.find((c) => c.label === requestedTarget);
    if (!matched) {
      throw new Error(`Unknown BRH_SMOKE_TARGET="${requestedTarget}"`);
    }
    if (!existsSync(matched.bin) || !existsSync(matched.entry)) {
      throw new Error(
        `Requested smoke target ${requestedTarget} not found (bin=${matched.bin}, entry=${matched.entry})`,
      );
    }
    return matched;
  }

  for (const c of candidates) {
    if (existsSync(c.bin) && existsSync(c.entry)) {
      return c;
    }
  }
  if (process.env['BRH_SMOKE_REQUIRE_PACKAGED'] === '1') {
    throw new Error(
      `Packaged app bundle not found under ${join(desktopDir, 'release')} (BRH_SMOKE_REQUIRE_PACKAGED=1)`,
    );
  }
  const stagedEntry = join(desktopDir, 'staged-runtime', 'packages', 'server', 'dist', 'index.js');
  const fallbackEntry = resolve(desktopDir, '..', 'server', 'dist', 'index.js');
  const entry = existsSync(stagedEntry) ? stagedEntry : fallbackEntry;
  const bin = process.env['BRH_SMOKE_RUNTIME_BIN'] || String(require('electron'));
  return { label: existsSync(stagedEntry) ? 'staged-runtime' : 'workspace-dist', bin, entry };
}

const target = resolvePackagedTargets();
if (!existsSync(target.entry)) {
  console.error(`Smoke test entry not found: ${target.entry}`);
  process.exit(1);
}

let spawnBin = target.bin;
if (target.label === 'packaged-win-x64' && process.platform !== 'win32') {
  // Cross-built Windows bundle on Linux/macOS: verify PE header, Electron fuses,
  // app.asar, and Windows native keyring addon, then boot the exact packaged JS/SPA
  // runtime using the host Electron binary with ELECTRON_RUN_AS_NODE=1.
  const exeHead = Buffer.alloc(2);
  let bytesRead = 0;
  const fd = openSync(target.bin, 'r');
  try {
    bytesRead = readSync(fd, exeHead, 0, 2, 0);
  } finally {
    closeSync(fd);
  }
  if (bytesRead < 2 || exeHead[0] !== 0x4d || exeHead[1] !== 0x5a) {
    console.error(`Smoke (${target.label}) invalid PE executable header in ${target.bin}`);
    process.exit(1);
  }
  const fuseWire = await getCurrentFuseWire(target.bin);
  const expectedFuses = [
    [FuseV1Options.RunAsNode, FuseState.ENABLE, 'RunAsNode'],
    [FuseV1Options.EnableCookieEncryption, FuseState.ENABLE, 'EnableCookieEncryption'],
    [
      FuseV1Options.EnableNodeOptionsEnvironmentVariable,
      FuseState.DISABLE,
      'EnableNodeOptionsEnvironmentVariable',
    ],
    [FuseV1Options.EnableNodeCliInspectArguments, FuseState.DISABLE, 'EnableNodeCliInspectArguments'],
    [
      FuseV1Options.GrantFileProtocolExtraPrivileges,
      FuseState.DISABLE,
      'GrantFileProtocolExtraPrivileges',
    ],
  ];
  for (const [opt, expected, name] of expectedFuses) {
    if (fuseWire[opt] !== expected) {
      console.error(
        `Smoke (${target.label}) unexpected Electron fuse ${name}: got=${fuseWire[opt]}, expected=${expected}`,
      );
      process.exit(1);
    }
  }
  const winResources = join(desktopDir, 'release', 'win-unpacked', 'resources');
  const appAsar = join(winResources, 'app.asar');
  const winKeyring = join(winResources, 'app-runtime', 'node_modules', '@napi-rs', 'keyring-win32-x64-msvc');
  if (!existsSync(appAsar)) {
    console.error(`Smoke (${target.label}) missing packaged app.asar at ${appAsar}`);
    process.exit(1);
  }
  if (!existsSync(winKeyring)) {
    console.error(`Smoke (${target.label}) missing Windows native addon at ${winKeyring}`);
    process.exit(1);
  }
  let hostRuntimeBin = process.env['BRH_SMOKE_RUNTIME_BIN'];
  if (!hostRuntimeBin) {
    try {
      hostRuntimeBin = String(require('electron'));
    } catch {
      hostRuntimeBin = process.execPath;
    }
  }
  spawnBin = hostRuntimeBin;
}

const tmpDir = mkdtempSync(join(tmpdir(), 'brh-smoke-'));

function waitForExit(child, graceMs = 5_000) {
  return new Promise((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit();
      return;
    }
    const forceTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolveExit();
    }, graceMs);
    child.once('exit', () => {
      clearTimeout(forceTimer);
      resolveExit();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(forceTimer);
      resolveExit();
    }
  });
}

const child = spawn(spawnBin, [target.entry], {
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'production',
    RH_START_SERVER: '1',
    RH_DESKTOP_IPC: '1',
    RH_SIM_MODE: '0',
    RH_TOKEN_STORE: 'memory',
    RH_HOST: '127.0.0.1',
    RH_PORT: '0',
    RH_DATA_DIR: tmpDir,
    RH_PG_DISABLED: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stdoutBuf = '';
let stderrBuf = '';
let settled = false;

async function finish(exitCode, message) {
  if (settled) return;
  settled = true;
  clearTimeout(timeout);
  if (message) {
    (exitCode === 0 ? console.log : console.error)(message);
  }
  await waitForExit(child);
  rmSync(tmpDir, { recursive: true, force: true });
  process.exit(exitCode);
}

// Allow up to 60s so cold Rosetta 2 AOT translation of signed x64 Electron on Apple Silicon never flakes.
const timeout = setTimeout(() => {
  void finish(
    1,
    `Smoke timeout (${target.label}) waiting for BETTER_ROBINHOOD_READY. stderr=${stderrBuf.slice(-800)}`,
  );
}, 60_000);

child.stderr?.on('data', (chunk) => {
  stderrBuf += chunk.toString('utf8');
  if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-4096);
});

child.stdout?.on('data', (chunk) => {
  if (settled) return;
  stdoutBuf += chunk.toString('utf8');
  const lines = stdoutBuf.split(/\r?\n/);
  stdoutBuf = lines.pop() ?? '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed?.type === 'BETTER_ROBINHOOD_READY' && typeof parsed.url === 'string') {
      void (async () => {
        try {
          const healthRes = await fetch(`${parsed.url}/healthz`, { signal: AbortSignal.timeout(5_000) });
          const healthBody = await healthRes.text();
          if (!healthRes.ok) {
            await finish(1, `Smoke (${target.label}) /healthz failed: HTTP ${healthRes.status} ${healthBody}`);
            return;
          }
          const spaRes = await fetch(`${parsed.url}/`, { signal: AbortSignal.timeout(5_000) });
          const spaHtml = await spaRes.text();
          if (!spaRes.ok || !spaHtml.includes('Better Robinhood')) {
            await finish(1, `Smoke (${target.label}) SPA / failed: HTTP ${spaRes.status}`);
            return;
          }
          await finish(
            0,
            `Electron BFF smoke OK (${target.label}): ${parsed.url} /healthz=${healthRes.status} SPA=${spaRes.status}`,
          );
        } catch (err) {
          await finish(
            1,
            `Smoke (${target.label}) HTTP probe threw: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })();
      return;
    }
  }
});

child.once('exit', (code, signal) => {
  if (!settled) {
    void finish(
      1,
      `Smoke (${target.label}) child exited before ready (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${stderrBuf.slice(-800)}`,
    );
  }
});
