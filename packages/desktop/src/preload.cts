import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  DesktopUpdateState,
  ManualUpdateCheckResult,
  RestartToUpdateResult,
} from './updater.js';

// CommonJS preload (.cts -> .cjs) required under Electron sandbox: true.
// Keep zero non-electron runtime imports so sandboxed preload stays self-contained.
// All trading/auth flows use standard same-origin HTTP/WS with CSRF; IPC is strictly
// scoped to desktop metadata and downloaded auto-update restart coordination.
const UPDATE_GET_STATE_CHANNEL = 'desktop:update:get-state';
const UPDATE_CHECK_NOW_CHANNEL = 'desktop:update:check-now';
const UPDATE_RESTART_CHANNEL = 'desktop:update:restart-to-install';
const UPDATE_STATE_CHANGED_CHANNEL = 'desktop:update:state-changed';

contextBridge.exposeInMainWorld('betterRobinhoodDesktop', {
  isDesktop: true,
  platform: process.platform,
  arch: process.arch,
  getUpdateState: (): Promise<DesktopUpdateState> =>
    ipcRenderer.invoke(UPDATE_GET_STATE_CHANNEL) as Promise<DesktopUpdateState>,
  checkForUpdates: (): Promise<ManualUpdateCheckResult> =>
    ipcRenderer.invoke(UPDATE_CHECK_NOW_CHANNEL) as Promise<ManualUpdateCheckResult>,
  onUpdateState: (listener: (state: DesktopUpdateState) => void): (() => void) => {
    if (typeof listener !== 'function') {
      return () => {};
    }
    const wrapped = (_event: IpcRendererEvent, state: DesktopUpdateState) => {
      listener(state);
    };
    ipcRenderer.on(UPDATE_STATE_CHANGED_CHANNEL, wrapped);
    return () => {
      ipcRenderer.removeListener(UPDATE_STATE_CHANGED_CHANNEL, wrapped);
    };
  },
  restartToUpdate: (): Promise<RestartToUpdateResult> =>
    ipcRenderer.invoke(UPDATE_RESTART_CHANNEL) as Promise<RestartToUpdateResult>,
});
