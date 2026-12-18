import { contextBridge } from 'electron';

// CommonJS preload (.cts -> .cjs) required under Electron sandbox: true.
// Minimal read-only desktop metadata bridge; all trading/auth flows use standard same-origin HTTP/WS with CSRF.
contextBridge.exposeInMainWorld('betterRobinhoodDesktop', {
  isDesktop: true,
  platform: process.platform,
  arch: process.arch,
});
