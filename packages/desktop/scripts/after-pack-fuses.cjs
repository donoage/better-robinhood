'use strict';

// electron-builder afterPack hook: flips Electron fuses on the packaged binary.
// Runs before electron-builder code-signs the app, so the ad-hoc signature reset
// on macOS arm64 is safe (the real signature is applied afterwards).
//
// RunAsNode MUST stay enabled: main.ts spawns the local BFF with
// ELECTRON_RUN_AS_NODE=1. OnlyLoadAppFromAsar and EnableEmbeddedAsarIntegrityValidation
// stay untouched because the staged runtime ships in extraResources, outside asar.

const path = require('node:path');
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');

// builder-util Arch enum value for arm64.
const ARCH_ARM64 = 3;

function resolveElectronBinary(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  const productFilename = packager.appInfo.productFilename;
  switch (electronPlatformName) {
    case 'darwin':
    case 'mas':
      return path.join(appOutDir, `${productFilename}.app`);
    case 'win32':
      return path.join(appOutDir, `${productFilename}.exe`);
    case 'linux':
      return path.join(appOutDir, packager.executableName);
    default:
      throw new Error(`after-pack-fuses: unsupported platform ${electronPlatformName}`);
  }
}

module.exports = async function afterPack(context) {
  const electronBinary = resolveElectronBinary(context);
  const isMacArm64 =
    (context.electronPlatformName === 'darwin' || context.electronPlatformName === 'mas') &&
    context.arch === ARCH_ARM64;

  await flipFuses(electronBinary, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: isMacArm64,
    [FuseV1Options.RunAsNode]: true,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  });
};
