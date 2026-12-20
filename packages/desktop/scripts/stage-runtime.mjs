import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, '..');
const repoRoot = resolve(desktopDir, '..', '..');
const stageDir = join(desktopDir, 'staged-runtime');

const RUNTIME_ONLY_FILTER = (src) =>
  !src.endsWith('.map') && !src.endsWith('.d.ts');

const ALLOWED_OS = new Set(['darwin', 'linux', 'win32']);
const ALLOWED_CPU = new Set(['arm64', 'x64']);
const ALLOWED_LIBC = new Set(['glibc', 'musl']);

function parseCliFlags(argv) {
  const parsed = {};
  const allowedFlags = new Set(['os', 'cpu', 'libc']);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument "${arg}" (expected --os, --cpu, or --libc)`);
    }
    const eqIdx = arg.indexOf('=');
    let name;
    let value;
    if (eqIdx !== -1) {
      name = arg.slice(2, eqIdx);
      value = arg.slice(eqIdx + 1);
    } else {
      name = arg.slice(2);
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error(`Flag --${name} requires a value`);
      }
      value = argv[i + 1];
      i += 1;
    }
    if (!allowedFlags.has(name)) {
      throw new Error(`Unknown CLI flag "--${name}" (allowed: --os, --cpu, --libc)`);
    }
    if (!value.trim()) {
      throw new Error(`Flag --${name} cannot be empty`);
    }
    parsed[name] = value.trim();
  }
  return parsed;
}

const cliFlags = parseCliFlags(process.argv.slice(2));
const targetOs = (cliFlags.os ?? process.env['BRH_TARGET_OS'] ?? process.platform).trim();
const targetCpu = (cliFlags.cpu ?? process.env['BRH_TARGET_CPU'] ?? process.arch).trim();
const targetLibc = (
  cliFlags.libc ??
  process.env['BRH_TARGET_LIBC'] ??
  (targetOs === 'linux' ? 'glibc' : '')
).trim();

if (!ALLOWED_OS.has(targetOs)) {
  throw new Error(`Unsupported target --os="${targetOs}" (expected one of: darwin, linux, win32)`);
}
if (!ALLOWED_CPU.has(targetCpu)) {
  throw new Error(`Unsupported target --cpu="${targetCpu}" (expected one of: arm64, x64)`);
}
if (targetOs === 'linux' && !ALLOWED_LIBC.has(targetLibc)) {
  throw new Error(`Unsupported target --libc="${targetLibc}" for linux (expected one of: glibc, musl)`);
}

function resolveExpectedKeyringPkg(os, cpu, libc) {
  if (os === 'darwin') return `keyring-darwin-${cpu}`;
  if (os === 'win32') return `keyring-win32-${cpu}-msvc`;
  if (os === 'linux') return `keyring-linux-${cpu}-${libc === 'musl' ? 'musl' : 'gnu'}`;
  throw new Error(`No keyring mapping for ${os}/${cpu}`);
}

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(join(stageDir, 'packages'), { recursive: true });

// Copy root manifests + lockfile and every workspace package.json so `npm ci --omit=dev`
// installs the exact locked dependency graph from package-lock.json (zero floating installs).
cpSync(join(repoRoot, 'package.json'), join(stageDir, 'package.json'));
cpSync(join(repoRoot, 'package-lock.json'), join(stageDir, 'package-lock.json'));
for (const pkg of ['shared', 'fake-robinhood-mcp', 'server', 'web', 'desktop']) {
  const dstPkg = join(stageDir, 'packages', pkg);
  mkdirSync(dstPkg, { recursive: true });
  cpSync(join(repoRoot, 'packages', pkg, 'package.json'), join(dstPkg, 'package.json'));
}

const npmArgs = [
  'ci',
  '--omit=dev',
  '--workspace=@better-robinhood/shared',
  '--workspace=@better-robinhood/server',
  '--include-workspace-root=false',
  `--os=${targetOs}`,
  `--cpu=${targetCpu}`,
  ...(targetOs === 'linux' ? [`--libc=${targetLibc}`] : []),
  '--no-audit',
  '--no-fund',
];
if (process.platform === 'win32') {
  execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd', ...npmArgs], {
    cwd: stageDir,
    stdio: 'inherit',
    shell: false,
  });
} else {
  execFileSync('npm', npmArgs, {
    cwd: stageDir,
    stdio: 'inherit',
    shell: false,
  });
}

const expectedKeyringPkg = resolveExpectedKeyringPkg(targetOs, targetCpu, targetLibc);
const expectedKeyringDir = join(stageDir, 'node_modules', '@napi-rs', expectedKeyringPkg);
if (!existsSync(expectedKeyringDir)) {
  throw new Error(
    `Cross-staging verification failed: expected @napi-rs/${expectedKeyringPkg} under ${stageDir}/node_modules/@napi-rs for target ${targetOs}/${targetCpu}`,
  );
}

// Remove lockfile and non-runtime workspace stubs now that locked node_modules are installed
rmSync(join(stageDir, 'package-lock.json'), { force: true });
rmSync(join(stageDir, 'packages', 'desktop'), { recursive: true, force: true });
rmSync(join(stageDir, 'packages', 'fake-robinhood-mcp'), { recursive: true, force: true });
rmSync(join(stageDir, 'packages', 'web', 'package.json'), { force: true });

// Copy compiled server runtime + static web SPA (stripping .map and .d.ts debug artifacts)
cpSync(join(repoRoot, 'packages', 'server', 'dist'), join(stageDir, 'packages', 'server', 'dist'), {
  recursive: true,
  filter: RUNTIME_ONLY_FILTER,
});
cpSync(join(repoRoot, 'packages', 'web', 'dist'), join(stageDir, 'packages', 'web', 'dist'), {
  recursive: true,
  filter: RUNTIME_ONLY_FILTER,
});

// Materialize runtime internal workspace packages directly under node_modules/@better-robinhood/
// (no symlinks/junctions that break electron-builder, and no dev/sim fake-mcp in packaged apps).
const scopeDir = join(stageDir, 'node_modules', '@better-robinhood');
if (existsSync(scopeDir)) {
  rmSync(scopeDir, { recursive: true, force: true });
}
mkdirSync(scopeDir, { recursive: true });
for (const [pkgDir, pkgName] of [['shared', 'shared']]) {
  const targetDir = join(scopeDir, pkgName);
  mkdirSync(targetDir, { recursive: true });
  cpSync(join(repoRoot, 'packages', pkgDir, 'package.json'), join(targetDir, 'package.json'));
  cpSync(join(repoRoot, 'packages', pkgDir, 'dist'), join(targetDir, 'dist'), {
    recursive: true,
    filter: RUNTIME_ONLY_FILTER,
  });
  rmSync(join(stageDir, 'packages', pkgDir), { recursive: true, force: true });
}

console.log(
  `Staged clean locked production desktop runtime (${targetOs}/${targetCpu}, @napi-rs/${expectedKeyringPkg}) in ${stageDir}`,
);
