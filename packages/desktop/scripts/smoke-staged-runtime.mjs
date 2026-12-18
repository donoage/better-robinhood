import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, '..');
const stagedEntry = join(desktopDir, 'staged-runtime', 'packages', 'server', 'dist', 'index.js');
const fallbackEntry = resolve(desktopDir, '..', 'server', 'dist', 'index.js');
const entry = existsSync(stagedEntry) ? stagedEntry : fallbackEntry;

if (!existsSync(entry)) {
  console.error(`Smoke test entry not found: ${entry}`);
  process.exit(1);
}

const runtimeBin = process.env['BRH_SMOKE_RUNTIME_BIN'] || String(require('electron'));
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

const child = spawn(runtimeBin, [entry], {
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'production',
    RH_START_SERVER: '1',
    RH_DESKTOP_IPC: '1',
    RH_SIM_MODE: '1',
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
  void finish(1, `Smoke timeout waiting for BETTER_ROBINHOOD_READY. stderr=${stderrBuf.slice(-800)}`);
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
          const res = await fetch(`${parsed.url}/healthz`, { signal: AbortSignal.timeout(5_000) });
          const body = await res.text();
          if (!res.ok) {
            await finish(1, `Smoke /healthz failed: HTTP ${res.status} ${body}`);
            return;
          }
          await finish(0, `Electron BFF smoke OK: ${parsed.url} -> HTTP ${res.status} ${body}`);
        } catch (err) {
          await finish(1, `Smoke /healthz fetch threw: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();
      return;
    }
  }
});

child.once('exit', (code, signal) => {
  if (!settled) {
    void finish(1, `Smoke child exited before ready (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${stderrBuf.slice(-800)}`);
  }
});
