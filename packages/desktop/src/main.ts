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
import {
  app,
  autoUpdater as nativeElectronAutoUpdater,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  safeStorage,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron';
import {
  createBeforeQuitHandler,
  createBffStopController,
  createWindowUrlResolver,
  focusWindowIfAlive,
  handleStartupFailure,
} from './lifecycle.js';
import {
  isAllowedExternalUrl,
  isAuthorizedDesktopIpcSender,
  isLocalAppUrl,
  loadDesktopBuildConfig,
  parseReadyIpcLine,
  resolvePlatformUpdateSlug,
  sanitizeChildEnv,
  type ReadyIpcMessage,
} from './security.js';
import { buildDesktopSplashDataUrl } from './splashHtml.js';
import { TRAY_ICON_1X_PNG_B64, TRAY_ICON_2X_PNG_B64 } from './trayIcon.js';
import {
  createDesktopUpdateController,
  DESKTOP_UPDATE_CHANNELS,
  type DesktopUpdateController,
  type DesktopUpdateState,
  type ManualUpdateCheckResult,
  type RestartToUpdateResult,
} from './updater.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let bffChild: ChildProcess | null = null;
let bffReady: ReadyIpcMessage | null = null;
const windowUrlResolver = createWindowUrlResolver();
let updateController: DesktopUpdateController | null = null;
let autoUpdateConfigured = false;
let manualCheckInFlight = false;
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

function buildSanitizedChildEnv(): {
  env: NodeJS.ProcessEnv;
  safeMasterKeyB64: string | null;
} {
  const baseEnv = sanitizeChildEnv(process.env, app.isPackaged);

  const userDataDir = app.getPath('userData');
  const { masterKeyB64: safeMasterKeyB64, sealedKeyLocked } =
    loadOrCreateSafeStorageMasterKey(userDataDir);
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'production',
    RH_START_SERVER: '1',
    RH_DESKTOP_IPC: '1',
    RH_HOST: '127.0.0.1',
    RH_PORT: app.isPackaged ? '41973' : (process.env.RH_PORT ?? '41973'),
    RH_DATA_DIR: userDataDir,
    RH_PG_DISABLED: '1',
    // Deliver master key over private stdin pipe instead of child env (not exposed to `ps eww`)
    ...(safeMasterKeyB64 ? { RH_SAFE_STORAGE_MASTER_KEY_STDIN: '1' } : {}),
    ...(sealedKeyLocked ? { RH_SAFE_STORAGE_SEALED_KEY_LOCKED: '1' } : {}),
  };

  return { env: childEnv, safeMasterKeyB64 };
}

function spawnLocalBff(): Promise<ReadyIpcMessage> {
  return new Promise((resolveReady, rejectReady) => {
    const serverEntry = resolveServerEntryPath();
    if (!existsSync(serverEntry)) {
      rejectReady(new Error(`Server build not found at ${serverEntry}. Run npm run build first.`));
      return;
    }

    const { env: childEnv, safeMasterKeyB64 } = buildSanitizedChildEnv();
    const child = spawn(process.execPath, [serverEntry], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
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
    let readyResolved = false;
    let stdoutBuf = '';
    const stderrLines: string[] = [];

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectReady(new Error(`Timed out waiting for local BFF startup (${stderrLines.slice(-4).join(' | ')})`));
    }, 20_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const msg = parseReadyIpcLine(line);
        if (msg && !settled) {
          settled = true;
          readyResolved = true;
          stdoutBuf = '';
          clearTimeout(timeout);
          resolveReady(msg);
          break;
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
      if (bffChild === child) {
        bffChild = null;
      }
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        rejectReady(
          new Error(
            `Local BFF exited early (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${stderrLines.slice(-4).join(' | ')}`,
          ),
        );
      } else if (readyResolved && !isQuitting) {
        isQuitting = true;
        const tail = stderrLines.slice(-4).join(' | ');
        const detailSuffix = tail ? `\n\nDetails: ${tail}` : '';
        dialog.showErrorBox(
          'Better Robinhood — Local Engine Stopped',
          `The local trading engine stopped unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'}). Any armed local price triggers are now inactive. Please check your live positions on Robinhood and relaunch Better Robinhood.${detailSuffix}`,
        );
        app.quit();
      }
    });
  });
}

const stopLocalBff = createBffStopController({
  getChild: () => bffChild,
  clearChild: (child) => {
    if (bffChild === child) {
      bffChild = null;
    }
  },
  clearUpdateTimer: () => {
    updateController?.stop();
  },
});

function formatUpdateVersionTag(version: string): string {
  return version.startsWith('v') || version.startsWith('V') ? version : `v${version}`;
}

function isAuthorizedIpcEvent(event: IpcMainInvokeEvent): boolean {
  const mainContents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  const senderFrame = event.senderFrame;
  return isAuthorizedDesktopIpcSender({
    isMainWindowSender: Boolean(mainContents && event.sender === mainContents),
    isMainFrame: Boolean(mainContents && senderFrame && senderFrame === mainContents.mainFrame),
    senderFrameUrl: senderFrame?.url ?? null,
    boundPort: bffReady?.port ?? null,
  });
}

function broadcastUpdateState(state: DesktopUpdateState): void {
  refreshTrayMenu(state);
  if (!mainWindow || mainWindow.isDestroyed() || !bffReady) return;
  const currentUrl = mainWindow.webContents.getURL();
  if (!isLocalAppUrl(currentUrl, bffReady.port)) return;
  mainWindow.webContents.send(DESKTOP_UPDATE_CHANNELS.stateChanged, state);
}

function registerDesktopUpdateIpc(): void {
  ipcMain.handle(DESKTOP_UPDATE_CHANNELS.getState, (event): DesktopUpdateState => {
    if (!isAuthorizedIpcEvent(event)) {
      return { status: 'idle' };
    }
    return updateController?.getState() ?? { status: 'idle' };
  });

  ipcMain.handle(
    DESKTOP_UPDATE_CHANNELS.checkNow,
    async (event): Promise<ManualUpdateCheckResult> => {
      if (!isAuthorizedIpcEvent(event)) {
        return { status: 'unavailable', reason: 'Unauthorized IPC sender.' };
      }
      if (!updateController) {
        return { status: 'unavailable', reason: 'Auto-updater is not initialized.' };
      }
      return updateController.checkNow();
    },
  );

  ipcMain.handle(
    DESKTOP_UPDATE_CHANNELS.restartToInstall,
    async (event): Promise<RestartToUpdateResult> => {
      if (!isAuthorizedIpcEvent(event)) {
        return { ok: false, error: 'Unauthorized IPC sender.' };
      }
      if (!updateController) {
        return { ok: false, error: 'Auto-updater is not initialized.' };
      }
      return updateController.restartToInstall();
    },
  );
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 960,
    minHeight: 680,
    title: 'Better Robinhood',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#111214' : '#E8E4DA',
    webPreferences: {
      preload: join(currentDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const handleNavigationGuard = (event: Electron.Event, url: string) => {
    if (bffReady && isLocalAppUrl(url, bffReady.port)) {
      return;
    }
    event.preventDefault();
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url);
    }
  };

  win.webContents.on('will-navigate', handleNavigationGuard);
  win.webContents.on('will-redirect', handleNavigationGuard);

  win.on('close', (event) => {
    if (!isQuitting && tray) {
      // Keep BFF running in tray so armed local price triggers stay alive
      event.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  void win.loadURL(buildDesktopSplashDataUrl());
  return win;
}

async function handleManualCheckForUpdates(): Promise<void> {
  if (!updateController || manualCheckInFlight || isQuitting) return;
  manualCheckInFlight = true;
  try {
    const result = await updateController.checkNow();
    if (isQuitting) return;
    if (result.status === 'downloaded' || result.status === 'verifying') {
      focusWindowIfAlive(mainWindow);
      return;
    }
    if (result.status === 'up-to-date') {
      await dialog.showMessageBox({
        type: 'info',
        title: 'Better Robinhood',
        message: 'You are up to date.',
        detail: `Better Robinhood v${app.getVersion()} is the latest version.`,
      });
      return;
    }
    if (result.status === 'error') {
      await dialog.showMessageBox({
        type: 'warning',
        title: 'Update check failed',
        message: 'Could not check for updates.',
        detail: result.error,
      });
    }
  } finally {
    manualCheckInFlight = false;
  }
}

function showOrRecreateMainWindow(): void {
  if (focusWindowIfAlive(mainWindow)) return;
  if (isQuitting) return;
  mainWindow = createMainWindow();
  if (bffReady && mainWindow && !mainWindow.isDestroyed()) {
    void mainWindow.loadURL(windowUrlResolver.nextUrl(bffReady));
  }
}

function refreshTrayMenu(updateState: DesktopUpdateState = { status: 'idle' }): void {
  if (!tray) return;
  const versionLabel =
    updateState.status === 'downloaded' || updateState.status === 'downloading'
      ? formatUpdateVersionTag(updateState.version)
      : null;
  const downloadPctLabel =
    updateState.status === 'downloading' && updateState.percent !== null
      ? ` (${updateState.percent}%)`
      : '';
  tray.setToolTip(
    updateState.status === 'downloaded' && versionLabel
      ? updateState.installing
        ? `Better Robinhood (Restarting to Install ${versionLabel}…)`
        : `Better Robinhood (Update ${versionLabel} Ready)`
      : updateState.status === 'downloading' && versionLabel
        ? `Better Robinhood (Downloading ${versionLabel}${downloadPctLabel}…)`
        : 'Better Robinhood (Local Engine Active)',
  );

  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Open Better Robinhood',
      click: () => {
        showOrRecreateMainWindow();
      },
    },
  ];

  if (updateState.status === 'downloaded' && versionLabel) {
    template.push(
      { type: 'separator' },
      {
        label: updateState.installing
          ? `Restarting to Install ${versionLabel}…`
          : `Restart to Install Update (${versionLabel})`,
        enabled: !updateState.installing,
        click: () => {
          void updateController?.restartToInstall();
        },
      },
    );
  } else if (updateState.status === 'downloading' && versionLabel) {
    template.push(
      { type: 'separator' },
      {
        label: `Downloading Update ${versionLabel}${downloadPctLabel}…`,
        enabled: false,
      },
    );
  } else if (autoUpdateConfigured) {
    const isChecking = updateController?.isChecking() === true;
    template.push(
      { type: 'separator' },
      {
        label: isChecking ? 'Checking for Updates…' : 'Check for Updates…',
        enabled: !isChecking,
        click: () => {
          void handleManualCheckForUpdates();
        },
      },
    );
  }

  template.push(
    { type: 'separator' },
    {
      label: 'Quit Better Robinhood',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  );

  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function setupTray(): void {
  if (tray) return;
  tray = new Tray(buildTrayIcon());
  refreshTrayMenu(updateController?.getState());
  tray.on('double-click', () => {
    showOrRecreateMainWindow();
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showOrRecreateMainWindow();
  });

  app.on('activate', () => {
    showOrRecreateMainWindow();
  });

  app.on(
    'before-quit',
    createBeforeQuitHandler({
      setQuitting: () => {
        isQuitting = true;
      },
      hasLiveBff: () => Boolean(bffChild && bffChild.exitCode === null),
      stopLocalBff,
      quitApp: () => app.quit(),
    }),
  );

  app
    .whenReady()
    .then(async () => {
      // Default-deny Electron renderer permissions except native fill notifications from our loopback origin
      const isAllowedPermission = (permission: string, requestingOrigin: string): boolean =>
        permission === 'notifications' && Boolean(bffReady && isLocalAppUrl(requestingOrigin, bffReady.port));
      session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
        callback(isAllowedPermission(permission, webContents.getURL()));
      });
      session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) =>
        isAllowedPermission(permission, requestingOrigin),
      );

      const config = loadDesktopBuildConfig();
      const platformSlug = resolvePlatformUpdateSlug();
      autoUpdateConfigured =
        app.isPackaged && config.githubUpdateRepo !== null && platformSlug !== null;
      updateController = createDesktopUpdateController({
        config,
        isPackaged: app.isPackaged,
        platformSlug,
        isQuitting: () => isQuitting,
        setQuitting: () => {
          isQuitting = true;
        },
        stopLocalBff,
        loadAutoUpdater: async () => {
          const mod = (await import('electron-updater')) as {
            autoUpdater?: typeof import('electron-updater').autoUpdater;
            default?: { autoUpdater?: typeof import('electron-updater').autoUpdater };
          };
          const updater = mod.autoUpdater ?? mod.default?.autoUpdater;
          if (!updater) {
            throw new Error('electron-updater did not export autoUpdater');
          }
          return updater;
        },
        nativeMacUpdater: process.platform === 'darwin' ? nativeElectronAutoUpdater : null,
        beforeQuitAndInstall: () => {
          app.releaseSingleInstanceLock();
        },
        onStateChange: broadcastUpdateState,
        onCheckingChange: () => {
          refreshTrayMenu(updateController?.getState());
        },
        onInstallFailure: (err) => {
          const msg =
            err instanceof Error && err.message.trim()
              ? err.message.trim()
              : String(err ?? 'Unknown error');
          dialog.showErrorBox(
            'Better Robinhood update failed',
            `Could not finish installing the update automatically (${msg}). Relaunch Better Robinhood or download the latest installer from GitHub Releases.`,
          );
          app.quit();
        },
      });
      registerDesktopUpdateIpc();
      // Start local BFF immediately in parallel with tray & window creation to cut startup latency
      const bffPromise = spawnLocalBff();
      setupTray();
      mainWindow = createMainWindow();
      bffReady = await bffPromise;
      if (isQuitting) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        void mainWindow.loadURL(windowUrlResolver.nextUrl(bffReady));
      }
      // Defer background auto-updater check so initial SPA paint & WebSocket connect have full priority
      const updateStartTimer = setTimeout(() => {
        if (!isQuitting) updateController?.start();
      }, 15_000);
      updateStartTimer.unref?.();
    })
    .catch((err: unknown) => {
      void handleStartupFailure({
        err,
        isQuitting: () => isQuitting,
        stopLocalBff,
        showErrorBox: (title, content) => dialog.showErrorBox(title, content),
        exitApp: (code) => app.exit(code),
      });
    });
}
