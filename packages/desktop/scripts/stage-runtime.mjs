import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, '..');
const repoRoot = resolve(desktopDir, '..', '..');
const stageDir = join(desktopDir, 'staged-runtime');

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(join(stageDir, 'packages'), { recursive: true });

// Copy compiled workspace artifacts (zero test files, zero source maps if omitted)
for (const pkg of ['shared', 'fake-robinhood-mcp', 'server']) {
  const srcPkg = join(repoRoot, 'packages', pkg);
  const dstPkg = join(stageDir, 'packages', pkg);
  mkdirSync(dstPkg, { recursive: true });
  cpSync(join(srcPkg, 'package.json'), join(dstPkg, 'package.json'));
  cpSync(join(srcPkg, 'dist'), join(dstPkg, 'dist'), { recursive: true });
}

// Copy built static web SPA
cpSync(join(repoRoot, 'packages', 'web', 'dist'), join(stageDir, 'packages', 'web', 'dist'), {
  recursive: true,
});

// Minimal workspace manifest containing only runtime workspaces (excludes desktop/control-plane/web devDeps)
writeFileSync(
  join(stageDir, 'package.json'),
  JSON.stringify(
    {
      name: 'better-robinhood-runtime',
      version: '0.1.0',
      private: true,
      type: 'module',
      workspaces: ['packages/shared', 'packages/fake-robinhood-mcp', 'packages/server'],
    },
    null,
    2,
  ) + '\n',
);

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
execFileSync(npmCmd, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
  cwd: stageDir,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

// Dereference workspace package links inside staged-runtime/node_modules/@better-robinhood/
// so electron-builder packaging never bundles broken relative symlinks or Windows runner junctions.
const scopeDir = join(stageDir, 'node_modules', '@better-robinhood');
if (existsSync(scopeDir)) {
  rmSync(scopeDir, { recursive: true, force: true });
}
mkdirSync(scopeDir, { recursive: true });
for (const [pkgDir, pkgName] of [
  ['shared', 'shared'],
  ['fake-robinhood-mcp', 'fake-mcp'],
  ['server', 'server'],
]) {
  cpSync(join(stageDir, 'packages', pkgDir), join(scopeDir, pkgName), { recursive: true });
}

console.log(`Staged clean production desktop runtime in ${stageDir}`);
