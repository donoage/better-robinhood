import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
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

const child = spawn(target.bin, [target.entry], {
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

const timeout = setTimeout(() => {
  void finish(
    1,
    `Smoke timeout (${target.label}) waiting for BETTER_ROBINHOOD_READY. stderr=${stderrBuf.slice(-800)}`,
  );
}, 20_000);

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
