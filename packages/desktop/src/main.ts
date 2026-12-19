import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, Menu, nativeImage, safeStorage, shell, Tray } from 'electron';
import {
  isAllowedExternalUrl,
  isLocalAppUrl,
  loadDesktopBuildConfig,
  parseReadyIpcLine,
  resolvePlatformUpdateSlug,
  type DesktopBuildConfig,
  type ReadyIpcMessage,
} from './security.js';
import { buildDesktopSplashDataUrl } from './splashHtml.js';
import { TRAY_ICON_1X_PNG_B64, TRAY_ICON_2X_PNG_B64 } from './trayIcon.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const desktopIpcSecret = randomBytes(24).toString('base64url');
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let bffChild: ChildProcess | null = null;
let bffReady: ReadyIpcMessage | null = null;
let updateRetryTimer: ReturnType<typeof setTimeout> | null = null;
let isQuitting = false;

function resolveServerEntryPath(): string {
  const packagedCandidate = join(process.resourcesPath, 'app-runtime', 'packages', 'server', 'dist', 'index.js');
  if (app.isPackaged && existsSync(packagedCandidate)) {
    return packagedCandidate;
  }
  return resolve(currentDir, '..', '..', 'server', 'dist', 'index.js');
}

function buildTrayIcon() {
  const img = nativeImage.createEmpty();
  img.addRepresentation({
    scaleFactor: 1,
    width: 18,
    height: 18,
    buffer: Buffer.from(TRAY_ICON_1X_PNG_B64, 'base64'),
  });
  img.addRepresentation({
    scaleFactor: 2,
    width: 18,
    height: 18,
    buffer: Buffer.from(TRAY_ICON_2X_PNG_B64, 'base64'),
  });
  return img;
}

function loadOrCreateSafeStorageMasterKey(userDataDir: string): {
  masterKeyB64: string | null;
  sealedKeyLocked: boolean;
} {
  const sealedPath = join(userDataDir, '.safe-master.key.enc');
  const hasExistingSealed = existsSync(sealedPath);
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      return { masterKeyB64: null, sealedKeyLocked: hasExistingSealed };
    }
    if (hasExistingSealed) {
      const decrypted = safeStorage.decryptString(readFileSync(sealedPath)).trim();
      const raw = Buffer.from(decrypted, 'base64');
      if (raw.length === 32) {
        return { masterKeyB64: raw.toString('base64'), sealedKeyLocked: false };
      }
      return { masterKeyB64: null, sealedKeyLocked: true };
    }
    const masterB64 = randomBytes(32).toString('base64');
    const sealed = safeStorage.encryptString(masterB64);
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${sealedPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmpPath, sealed, { flag: 'wx', mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, sealedPath);
    } catch (writeErr) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore ENOENT cleanup error
      }
      throw writeErr;
    }
    return { masterKeyB64: masterB64, sealedKeyLocked: false };
  } catch {
    return { masterKeyB64: null, sealedKeyLocked: hasExistingSealed };
  }
}

function buildSanitizedChildEnv(config: DesktopBuildConfig): {
  env: NodeJS.ProcessEnv;
  safeMasterKeyB64: string | null;
} {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  if (app.isPackaged) {
    // Strip user-supplied RH_* overrides in packaged builds so build-config.json security invariants cannot be bypassed
    for (const key of Object.keys(baseEnv)) {
      if (key.startsWith('RH_')) {
        delete baseEnv[key];
      }
    }
  }

  const userDataDir = app.getPath('userData');
  const { masterKeyB64: safeMasterKeyB64, sealedKeyLocked } =
    loadOrCreateSafeStorageMasterKey(userDataDir);
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'production',
    RH_START_SERVER: '1',
    RH_DESKTOP_IPC: '1',
    RH_DESKTOP_IPC_SECRET: desktopIpcSecret,
    RH_HOST: '127.0.0.1',
    RH_PORT: app.isPackaged ? '41973' : (process.env['RH_PORT'] ?? '41973'),
    RH_DATA_DIR: userDataDir,
    RH_PG_DISABLED: '1',
    // Deliver master key over private stdin pipe instead of child env (not exposed to `ps eww`)
    ...(safeMasterKeyB64 ? { RH_SAFE_STORAGE_MASTER_KEY_STDIN: '1' } : {}),
    ...(sealedKeyLocked ? { RH_SAFE_STORAGE_SEALED_KEY_LOCKED: '1' } : {}),
  };

  if (config.logoApiUrl) {
    childEnv['RH_LOGO_API_URL'] = config.logoApiUrl;
  }
  return { env: childEnv, safeMasterKeyB64 };
}

function spawnLocalBff(config: DesktopBuildConfig): Promise<ReadyIpcMessage> {
  return new Promise((resolveReady, rejectReady) => {
    const serverEntry = resolveServerEntryPath();
    if (!existsSync(serverEntry)) {
      rejectReady(new Error(`Server build not found at ${serverEntry}. Run npm run build first.`));
      return;
    }

    const { env: childEnv, safeMasterKeyB64 } = buildSanitizedChildEnv(config);
    const child = spawn(process.execPath, [serverEntry], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    bffChild = child;

    if (child.stdin) {
      // Absorb async EPIPE if child exits before consuming stdin (child exit handler rejects cleanly)
      child.stdin.on('error', () => {});
      if (safeMasterKeyB64) {
        try {
          child.stdin.end(`${JSON.stringify({ safeStorageMasterKeyB64: safeMasterKeyB64 })}\n`);
        } catch {
          // ignore synchronous write error
        }
      } else {
        child.stdin.end();
      }
    }

    let settled = false;
    let stdoutBuf = '';
    const stderrLines: string[] = [];

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectReady(new Error(`Timed out waiting for local BFF startup (${stderrLines.slice(-4).join(' | ')})`));
    }, 20_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const msg = parseReadyIpcLine(line);
        if (msg && !settled) {
          settled = true;
          clearTimeout(timeout);
          resolveReady(msg);
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        stderrLines.push(text.slice(0, 300));
        if (stderrLines.length > 20) stderrLines.shift();
      }
    });

    child.once('exit', (code, signal) => {
      bffChild = null;
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        rejectReady(
          new Error(
            `Local BFF exited early (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${stderrLines.slice(-4).join(' | ')}`,
          ),
        );
      } else if (!isQuitting) {
        app.quit();
      }
    });
  });
}

async function stopLocalBff(): Promise<void> {
  if (updateRetryTimer) {
    clearTimeout(updateRetryTimer);
    updateRetryTimer = null;
  }
  const child = bffChild;
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolveStop) => {
    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore already exited
      }
      resolveStop();
    }, 5_000);

    child.once('exit', () => {
      clearTimeout(killTimer);
      resolveStop();
    });

    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(killTimer);
      resolveStop();
    }
  });
  bffChild = null;
}

async function tryCheckForUpdates(
  ready: ReadyIpcMessage,
  config: DesktopBuildConfig,
): Promise<boolean> {
  if (!app.isPackaged || (!config.githubUpdateRepo && !config.updateFeedUrl)) return true;
  const slug = resolvePlatformUpdateSlug();
  if (!slug) return true;
  try {
    const { autoUpdater } = await import('electron-updater');
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    if (config.githubUpdateRepo) {
      autoUpdater.requestHeaders = null;
      autoUpdater.setFeedURL({
        provider: 'github',
        owner: config.githubUpdateRepo.owner,
        repo: config.githubUpdateRepo.repo,
      });
    } else if (config.updateFeedUrl) {
      autoUpdater.requestHeaders = null;
      autoUpdater.setFeedURL({
        provider: 'generic',
        url: `${config.updateFeedUrl}/api/v1/updates/${slug}`,
      });
    }
    await autoUpdater.checkForUpdates();
    return true;
  } catch {
    return false;
  }
}

const UPDATE_RETRY_DELAY_MS = 5 * 60_000;
const UPDATE_POLL_INTERVAL_MS = 60 * 60_000;

function scheduleAutoUpdater(ready: ReadyIpcMessage, config: DesktopBuildConfig): void {
  if (!app.isPackaged || (!config.githubUpdateRepo && !config.updateFeedUrl)) return;
  const runCheck = () => {
    if (isQuitting) return;
    void tryCheckForUpdates(ready, config).then((checked) => {
      if (isQuitting) return;
      const nextDelayMs = checked ? UPDATE_POLL_INTERVAL_MS : UPDATE_RETRY_DELAY_MS;
      updateRetryTimer = setTimeout(runCheck, nextDelayMs);
      updateRetryTimer.unref();
    });
  };
  runCheck();
}

function createMainWindow(config: DesktopBuildConfig): BrowserWindow {
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 960,
    minHeight: 680,
    title: 'Better Robinhood',
    backgroundColor: '#090B0E',
    webPreferences: {
      preload: join(currentDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url, config.controlPlaneUrl)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (bffReady && isLocalAppUrl(url, bffReady.port)) {
      return;
    }
    event.preventDefault();
    if (isAllowedExternalUrl(url, config.controlPlaneUrl)) {
      void shell.openExternal(url);
    }
  });

  win.on('close', (event) => {
    if (!isQuitting && tray) {
      // Keep BFF running in tray so armed local price triggers stay alive
      event.preventDefault();
      win.hide();
    }
  });

  void win.loadURL(buildDesktopSplashDataUrl());
  return win;
}

function setupTray(): void {
  if (tray) return;
  tray = new Tray(buildTrayIcon());
  tray.setToolTip('Better Robinhood (Local Engine Active)');
  const menu = Menu.buildFromTemplate([
    {
      label: 'Open Better Robinhood',
      click: () => {
        mainWindow?.show();
        mainWindow?.focus();
      },
    },
    { type: 'separator' },
    {
      label: 'Quit Better Robinhood',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.on('activate', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.on('before-quit', (event) => {
    if (!isQuitting) {
      isQuitting = true;
    }
    if (bffChild && bffChild.exitCode === null) {
      event.preventDefault();
      void stopLocalBff().finally(() => {
        app.exit(0);
      });
    }
  });

  app
    .whenReady()
    .then(async () => {
      const config = loadDesktopBuildConfig();
      setupTray();
      // Open animated splash window immediately while local BFF boots in parallel
      mainWindow = createMainWindow(config);
      bffReady = await spawnLocalBff(config);
      if (isQuitting) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        void mainWindow.loadURL(bffReady.bootstrapUrl);
      }
      scheduleAutoUpdater(bffReady, config);
    })
    .catch((err: unknown) => {
      if (isQuitting) return;
      const msg = err instanceof Error ? err.message : String(err);
      dialog.showErrorBox('Better Robinhood failed to start', msg);
      void stopLocalBff().finally(() => {
        app.exit(1);
      });
    });
}
