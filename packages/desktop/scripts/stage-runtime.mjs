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

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(join(stageDir, 'packages'), { recursive: true });

// Copy root manifests + lockfile and every workspace package.json so `npm ci --omit=dev`
// installs the exact locked dependency graph from package-lock.json (zero floating installs).
cpSync(join(repoRoot, 'package.json'), join(stageDir, 'package.json'));
cpSync(join(repoRoot, 'package-lock.json'), join(stageDir, 'package-lock.json'));
for (const pkg of ['shared', 'fake-robinhood-mcp', 'server', 'web', 'control-plane', 'desktop']) {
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

// Remove lockfile and non-runtime workspace stubs now that locked node_modules are installed
rmSync(join(stageDir, 'package-lock.json'), { force: true });
rmSync(join(stageDir, 'packages', 'control-plane'), { recursive: true, force: true });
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

console.log(`Staged clean locked production desktop runtime in ${stageDir}`);
