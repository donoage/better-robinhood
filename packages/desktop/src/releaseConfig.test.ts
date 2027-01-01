import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml') as { load: (input: string) => unknown };
const { validateConfiguration } = require('app-builder-lib/out/util/config/config') as {
  validateConfiguration: (config: unknown) => Promise<void>;
};

const srcDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(srcDir, '..');
const repoRoot = resolve(desktopDir, '..', '..');

const electronBuilderPath = resolve(desktopDir, 'electron-builder.yml');
const workflowsDir = resolve(repoRoot, '.github', 'workflows');
const releaseWorkflowPath = resolve(workflowsDir, 'release-desktop.yml');
const smokeScriptPath = resolve(desktopDir, 'scripts', 'smoke-staged-runtime.mjs');

interface WorkflowStep {
  name?: string;
  if?: string;
  uses?: string;
  shell?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  run?: string;
}

interface WorkflowJob {
  name?: string;
  if?: string;
  'runs-on'?: string | string[];
  needs?: string[];
  'timeout-minutes'?: number;
  permissions?: Record<string, string>;
  strategy?: {
    'max-parallel'?: number;
    matrix?: {
      os?: unknown[];
      arch?: unknown[];
      runner?: unknown[];
      include?: Array<Record<string, unknown>>;
    };
  };
  steps?: WorkflowStep[];
}

interface ReleaseWorkflow {
  on?: {
    workflow_dispatch?: {
      inputs?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };
  };
  jobs: Record<string, WorkflowJob>;
}

interface ElectronBuilderConfig {
  win: {
    icon: string;
    artifactName: string;
    verifyUpdateCodeSignature?: boolean;
    signtoolOptions?: {
      signingHashAlgorithms?: string[];
      rfc3161TimeStampServer?: string;
    };
    target: Array<{ target: string; arch: string[] }>;
  };
  linux: {
    icon: string;
    executableName: string;
    category: string;
    maintainer: string;
    synopsis: string;
    description: string;
    artifactName: string;
    desktop?: {
      entry?: Record<string, string>;
    };
    target: Array<{ target: string; arch: string[] }>;
  };
}

describe('Desktop release & packaging configuration', () => {
  const ebConfig = yaml.load(readFileSync(electronBuilderPath, 'utf8')) as ElectronBuilderConfig;
  const workflow = yaml.load(readFileSync(releaseWorkflowPath, 'utf8')) as ReleaseWorkflow;

  it('electron-builder.yml passes app-builder-lib schema validation', async () => {
    await expect(validateConfiguration(ebConfig)).resolves.toBeUndefined();
  });

  it('configures Windows Authenticode signtoolOptions and icon asset', () => {
    expect(existsSync(resolve(desktopDir, ebConfig.win.icon))).toBe(true);
    expect(ebConfig.win.verifyUpdateCodeSignature).toBe(true);
    expect(ebConfig.win.signtoolOptions?.signingHashAlgorithms).toContain('sha256');
    expect(ebConfig.win.signtoolOptions?.rfc3161TimeStampServer).toBe('http://timestamp.digicert.com');
  });

  it('configures Linux AppImage and deb targets with desktop metadata, homepage, and icon', () => {
    const desktopPkg = JSON.parse(readFileSync(resolve(desktopDir, 'package.json'), 'utf8')) as {
      homepage?: string;
    };
    expect(desktopPkg.homepage).toMatch(/^https:\/\//);
    expect(existsSync(resolve(desktopDir, ebConfig.linux.icon))).toBe(true);
    expect(ebConfig.linux.executableName).toBe('better-robinhood');
    expect(ebConfig.linux.category).toBe('Finance');
    expect(ebConfig.linux.maintainer.length).toBeGreaterThan(0);
    expect(ebConfig.linux.synopsis.length).toBeGreaterThan(0);
    expect(ebConfig.linux.description.length).toBeGreaterThan(0);
    expect(ebConfig.linux.artifactName).toBe('Better-Robinhood-${version}-linux-${arch}.${ext}');
    expect(ebConfig.linux.desktop?.entry?.['Name']).toBe('Better Robinhood');
    expect(ebConfig.linux.desktop?.entry?.['StartupWMClass']).toBe('Better Robinhood');
    expect(ebConfig.linux.desktop?.entry?.['Categories']).toContain('Finance');

    const targets = new Map(ebConfig.linux.target.map((t) => [t.target, t.arch]));
    expect(targets.get('AppImage')).toContain('x64');
    expect(targets.get('deb')).toContain('x64');
  });

  it('wires Windows Authenticode signing and verification in package-win without breaking unsigned builds', () => {
    const winJob = workflow.jobs['package-win'];
    expect(winJob).toBeDefined();
    const steps = winJob.steps ?? [];

    const stageStep = steps.find((s) => s.name === 'Stage desktop runtime');
    expect(stageStep?.run).toContain('stage-runtime.mjs --os=win32 --cpu=x64');

    const buildStep = steps.find((s) => s.name === 'Build Windows installer');
    expect(buildStep).toBeDefined();
    expect(buildStep?.env?.['WIN_CSC_LINK']).toBe('${{ secrets.WIN_CSC_LINK }}');
    expect(buildStep?.env?.['WIN_CSC_KEY_PASSWORD']).toBe('${{ secrets.WIN_CSC_KEY_PASSWORD }}');
    expect(buildStep?.env?.['WIN_RFC3161_TIME_STAMP_SERVER']).toBe('${{ secrets.WIN_RFC3161_TIME_STAMP_SERVER }}');
    expect(buildStep?.env?.['CSC_IDENTITY_AUTO_DISCOVERY']).toContain('secrets.WIN_CSC_LINK');
    expect(buildStep?.run).toContain('unset WIN_CSC_LINK WIN_CSC_KEY_PASSWORD');
    expect(buildStep?.run).toContain('http://timestamp.digicert.com');
    expect(buildStep?.run).toContain('-c.win.signtoolOptions.rfc3161TimeStampServer=');

    const verifyStep = steps.find((s) => s.name === 'Verify Windows Authenticode signature');
    expect(verifyStep).toBeDefined();
    expect(verifyStep?.if).toBeUndefined();
    expect(verifyStep?.env?.['WIN_SIGNED']).toContain('secrets.WIN_CSC_LINK');
    expect(verifyStep?.run).toContain('osslsigncode verify');
  });

  it('wires package-linux job for AppImage and deb with smoke test and artifact upload', () => {
    const linuxJob = workflow.jobs['package-linux'];
    expect(linuxJob).toBeDefined();
    expect(linuxJob['runs-on']).toEqual(['self-hosted', 'better-robinhood']);

    const steps = linuxJob.steps ?? [];
    const stageStep = steps.find((s) => s.name === 'Stage desktop runtime');
    expect(stageStep?.run).toContain('stage-runtime.mjs --os=linux --cpu=x64 --libc=glibc');

    const buildStep = steps.find((s) => s.name === 'Build Linux installers (x64)');
    expect(buildStep).toBeDefined();
    expect(buildStep?.run).toContain('electron-builder --linux AppImage deb --x64 --publish never');

    const smokeStep = steps.find((s) => s.name === 'Smoke-test packaged Linux app bundle (x64)');
    expect(smokeStep).toBeDefined();
    expect(smokeStep?.env?.['BRH_SMOKE_REQUIRE_PACKAGED']).toBe('1');
    expect(smokeStep?.run).toContain('smoke-staged-runtime.mjs');

    const uploadStep = steps.find((s) => s.uses?.startsWith('actions/upload-artifact'));
    expect(uploadStep).toBeDefined();
    const uploadPath = String(uploadStep?.with?.['path'] ?? '');
    expect(uploadPath).toContain('*.AppImage');
    expect(uploadPath).toContain('*.deb');
    expect(uploadPath).toContain('*.blockmap');
    expect(uploadPath).toContain('latest-linux.yml');
  });

  it('wires publish-release to depend on verify-ci and package jobs and include Linux artifacts & notes', () => {
    const verifyCiJob = workflow.jobs['verify-ci'];
    expect(verifyCiJob).toBeDefined();
    expect(verifyCiJob['runs-on']).toEqual(['self-hosted', 'better-robinhood']);
    expect(verifyCiJob.needs).toEqual(['package-mac', 'package-win', 'package-linux']);
    expect(verifyCiJob.if).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(verifyCiJob.if).toContain("inputs.release_tag != ''");
    expect(verifyCiJob['timeout-minutes']).toBe(25);
    expect(verifyCiJob.permissions).toEqual({ actions: 'read' });

    const skipInput = workflow.on?.workflow_dispatch?.inputs?.['skip_ci_gate'];
    expect(skipInput?.type).toBe('boolean');
    expect(skipInput?.default).toBe(false);

    const verifyStep = (verifyCiJob.steps ?? []).find((s) => s.run?.includes('workflows/ci.yml/runs'));
    expect(verifyStep).toBeDefined();
    expect(verifyStep?.env?.['TARGET_SHA']).toBe('${{ github.sha }}');
    expect(verifyStep?.env?.['SKIP_CI_GATE']).toContain("github.event_name == 'workflow_dispatch'");
    expect(verifyStep?.env?.['SKIP_CI_GATE']).toContain('inputs.skip_ci_gate == true');
    expect(verifyStep?.run).toContain('"event": "push"');
    expect(verifyStep?.run).toContain('"branch": "main"');
    expect(verifyStep?.run).toContain('r.get("event") == "push"');
    expect(verifyStep?.run).toContain('r.get("head_branch") == "main"');
    expect(verifyStep?.run).toContain('Build & Vitest (Linux)');
    expect(verifyStep?.run).toContain('Playwright Browser E2E (Sim Mode)');
    expect(verifyStep?.run).toContain('Refusing to publish release');

    const publishJob = workflow.jobs['publish-release'];
    expect(publishJob).toBeDefined();
    expect(publishJob['runs-on']).toEqual(['self-hosted', 'better-robinhood']);
    expect(publishJob.needs).toEqual(['verify-ci', 'package-mac', 'package-win', 'package-linux']);

    const publishSteps = publishJob.steps ?? [];
    const publishCheckout = publishSteps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(publishCheckout?.with?.['path']).toBe('release-meta');
    expect(String(publishCheckout?.with?.['sparse-checkout'] ?? '')).toContain('build-release-notes.mjs');
    expect(publishCheckout?.with?.['sparse-checkout-cone-mode']).toBe(false);

    const downloadIdx = publishSteps.findIndex((s) => s.uses?.startsWith('actions/download-artifact@'));
    const cleanAssetsIdx = publishSteps.findIndex((s) => s.run?.includes('rm -rf release-assets'));
    expect(downloadIdx).toBeGreaterThan(0);
    expect(cleanAssetsIdx).toBeGreaterThanOrEqual(0);
    expect(cleanAssetsIdx).toBeLessThan(downloadIdx);

    const publishStep = publishSteps.find((s) => s.run?.includes('SHA256SUMS.txt'));
    expect(publishStep?.env?.['GH_REPO']).toBe('${{ github.repository }}');
    expect(publishStep?.run).toContain('Better-Robinhood-Linux-x64.AppImage');
    expect(publishStep?.run).toContain('Better-Robinhood-Linux-x64.deb');
    expect(publishStep?.run).toContain('*.AppImage *.deb');
    expect(publishStep?.run).toContain('latest-linux.yml');
    expect(publishStep?.run).toContain('build-release-notes.mjs');
    expect(publishStep?.run).toContain('--changelog ../release-meta/CHANGELOG.md');
    expect(publishStep?.run).toContain('--notes-file "$NOTES_FILE"');
    expect(publishStep?.run).toContain('ln -f "$f" Better-Robinhood-mac-Apple-Silicon.dmg');
    expect(publishStep?.run).toContain('--draft');
    expect(publishStep?.run).toContain('xargs -0 -n 1 -P 4');
    expect(publishStep?.run).toContain('gh release upload "$tag" --clobber -- "$file"');
    expect(publishStep?.run).toContain('--draft=false');
    const releaseNotesSrc = readFileSync(
      resolve(desktopDir, 'scripts', 'build-release-notes.mjs'),
      'utf8',
    );
    expect(releaseNotesSrc).toContain('latest-linux.yml');
  });

  it('smoke-staged-runtime.mjs targets linux-unpacked binary matching electron-builder executableName', () => {
    const smokeSrc = readFileSync(smokeScriptPath, 'utf8');
    expect(smokeSrc).toContain(`'linux-unpacked', '${ebConfig.linux.executableName}'`);
  });

  it('uses self-hosted runners exclusively across all GitHub Actions workflows', () => {
    const hostedRunnerPattern = /\b(ubuntu|macos|windows)-[a-z0-9.-]+/i;
    const workflowFiles = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
    expect(workflowFiles.length).toBeGreaterThan(0);

    for (const file of workflowFiles) {
      const raw = readFileSync(resolve(workflowsDir, file), 'utf8');
      expect(raw, `${file} must not reference GitHub-hosted runner labels`).not.toMatch(hostedRunnerPattern);

      const parsed = yaml.load(raw) as ReleaseWorkflow;
      for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
        const runsOn = job['runs-on'];
        if (Array.isArray(runsOn)) {
          expect(runsOn, `${file}:${jobName} must target self-hosted`).toContain('self-hosted');
        } else if (typeof runsOn === 'string' && runsOn.trim() === '${{ matrix.runner }}') {
          const matrixRunners = job.strategy?.matrix?.runner ?? [];
          for (const entry of matrixRunners) {
            expect(Array.isArray(entry), `${file}:${jobName} matrix.runner entries must be label arrays`).toBe(true);
            expect(entry).toContain('self-hosted');
          }
          const includes = job.strategy?.matrix?.include ?? [];
          expect(matrixRunners.length + includes.length, `${file}:${jobName} matrix must define runner labels`).toBeGreaterThan(0);
          for (const entry of includes) {
            expect(Array.isArray(entry['runner']), `${file}:${jobName} matrix.include runner must be a label array`).toBe(true);
            expect(entry['runner']).toContain('self-hosted');
          }
        } else {
          expect.fail(`${file}:${jobName} must use a self-hosted runner array or matrix.runner of self-hosted arrays`);
        }
      }
    }

    const macJob = workflow.jobs['package-mac'];
    expect(macJob['runs-on']).toEqual(['self-hosted', 'macOS', 'arm64', 'better-robinhood-release']);
    expect(macJob.strategy?.['max-parallel']).toBeUndefined();
    expect(macJob.strategy?.matrix?.arch).toEqual(['arm64', 'x64']);
    const macStageStep = (macJob.steps ?? []).find((s) => s.name === 'Stage desktop runtime');
    expect(macStageStep?.run).toContain('stage-runtime.mjs --os=darwin --cpu=${{ matrix.arch }}');
    const macBuildStep = (macJob.steps ?? []).find((s) =>
      s.name?.startsWith('Build macOS installers'),
    );
    expect(macBuildStep?.run).toContain('/tmp/brh-mac-sign.lock');
    expect(macBuildStep?.run).toContain('mkdir "$LOCK_DIR"');
    expect(macBuildStep?.run).toContain('trap release_sign_lock EXIT');
    expect(macBuildStep?.run).toContain("trap 'release_sign_lock; exit 143' TERM");
    expect(macBuildStep?.run).toContain('printf \'%s\\n\' "$$" > "$LOCK_DIR/.pid.$$" && mv -f "$LOCK_DIR/.pid.$$" "$LOCK_DIR/pid"');
    expect(macBuildStep?.run).toContain('if [[ "$holder_pid" =~ ^[1-9][0-9]*$ ]]; then');
    expect(macBuildStep?.run).toContain('elif is_dir_older_than "$LOCK_DIR" 30; then');
    expect(macBuildStep?.run).toContain('RECOVER_OWNED=0');
    expect(macBuildStep?.run).toContain('RECOVER_OWNED=1');
    expect(macBuildStep?.run).toContain('if [ "$RECOVER_OWNED" -eq 1 ]; then');
    expect(macBuildStep?.run).toContain('elif is_dir_older_than "${LOCK_DIR}.recover" 60; then');
    expect(macBuildStep?.run).toContain('electron-builder --mac dir');
    expect(macBuildStep?.run).toContain('-c.mac.notarize=false');
    expect(macBuildStep?.run).toContain('@electron/notarize');
    expect(macBuildStep?.run).toContain('--prepackaged "$APP_PATH"');
    expect(workflow.jobs['package-win']['runs-on']).toEqual([
      'self-hosted',
      'macOS',
      'arm64',
      'better-robinhood-release',
    ]);
  });

  it('flips hardening Electron fuses in an afterPack hook while keeping RunAsNode', () => {
    const raw = yaml.load(readFileSync(electronBuilderPath, 'utf8')) as { afterPack?: string };
    expect(raw.afterPack).toBe('./scripts/after-pack-fuses.cjs');
    const hookPath = resolve(desktopDir, raw.afterPack ?? '');
    expect(existsSync(hookPath)).toBe(true);

    const hook = readFileSync(hookPath, 'utf8');
    expect(hook).toMatch(/require\('@electron\/fuses'\)/);
    expect(hook).toMatch(/version:\s*FuseVersion\.V1/);
    expect(hook).toMatch(/\[FuseV1Options\.EnableNodeOptionsEnvironmentVariable\]:\s*false/);
    expect(hook).toMatch(/\[FuseV1Options\.EnableNodeCliInspectArguments\]:\s*false/);
    expect(hook).toMatch(/\[FuseV1Options\.GrantFileProtocolExtraPrivileges\]:\s*false/);
    expect(hook).toMatch(/\[FuseV1Options\.EnableCookieEncryption\]:\s*true/);
    // main.ts spawns the BFF with ELECTRON_RUN_AS_NODE=1, so RunAsNode must stay on.
    expect(hook).toMatch(/\[FuseV1Options\.RunAsNode\]:\s*true/);
    // The staged runtime lives in extraResources, outside asar.
    expect(hook).not.toMatch(/\[FuseV1Options\.OnlyLoadAppFromAsar\]/);
    expect(hook).not.toMatch(/\[FuseV1Options\.EnableEmbeddedAsarIntegrityValidation\]/);

    const smokeSrc = readFileSync(smokeScriptPath, 'utf8');
    expect(smokeSrc).toContain('GrantFileProtocolExtraPrivileges');
  });

  it('enforces release tag-to-package.json version parity in packaging and publish jobs', () => {
    for (const jobName of ['package-mac', 'package-win', 'package-linux', 'publish-release']) {
      const job = workflow.jobs[jobName];
      expect(job, `${jobName} must exist`).toBeDefined();
      const parityStep = (job.steps ?? []).find(
        (s) => s.name === 'Verify release tag matches package versions',
      );
      expect(parityStep, `${jobName} must verify tag/package version parity`).toBeDefined();
      expect(parityStep?.run).toContain('packages/desktop/package.json');
    }

    const ensureDepsPath = resolve(repoRoot, '.github', 'scripts', 'ensure-deps.sh');
    expect(existsSync(ensureDepsPath), '.github/scripts/ensure-deps.sh must exist').toBe(true);
    const ensureDepsSrc = readFileSync(ensureDepsPath, 'utf8');
    expect(ensureDepsSrc).toContain("git clean -ffdx -e '/node_modules/' -e '/packages/*/node_modules/'");
    expect(ensureDepsSrc).toContain('rm -f "$STAMP_FILE"\n  git clean -ffdx');
    expect(ensureDepsSrc).toContain('node_modules/.vite-temp');
    expect(ensureDepsSrc).toContain('delete parsed.version');

    const ciParsed = yaml.load(readFileSync(resolve(workflowsDir, 'ci.yml'), 'utf8')) as ReleaseWorkflow;
    expect(ciParsed.jobs['build-and-test']?.name).toBe('Build & Vitest (Linux)');
    expect(ciParsed.jobs['e2e']?.name).toBe('Playwright Browser E2E (Sim Mode)');
    for (const ciJobName of ['build-and-test', 'e2e']) {
      const steps = ciParsed.jobs[ciJobName]?.steps ?? [];
      const checkoutStep = steps.find((s) => s.uses?.startsWith('actions/checkout@'));
      expect(checkoutStep?.with?.['clean'], `ci.yml:${ciJobName} must set checkout clean: false`).toBe(false);
      const installStep = steps.find((s) => s.name === 'Clean workspace & install dependencies');
      expect(installStep?.run).toContain('.github/scripts/ensure-deps.sh');
    }
  });

  it('pins Node 24-native GitHub Actions SHAs across all workflows without legacy Node 20 v4 pins', () => {
    const legacyNode20Pins = [
      '11d5960a326750d5838078e36cf38b85af677262', // actions/checkout v4
      '49933ea5288caeca8642d1e84afbd3f7d6820020', // actions/setup-node v4
      'ea165f8d65b6e75b540449e92b4886f43607fa02', // actions/upload-artifact v4
      'd3f86a106a0bac45b974a628896c90dbdf5c8093', // actions/download-artifact v4
    ];
    const workflowFiles = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
    for (const file of workflowFiles) {
      const raw = readFileSync(resolve(workflowsDir, file), 'utf8');
      for (const oldSha of legacyNode20Pins) {
        expect(raw, `${file} must not reference legacy Node 20 action SHA ${oldSha}`).not.toContain(oldSha);
      }
      const parsed = yaml.load(raw) as ReleaseWorkflow;
      for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (step.uses) {
            expect(step.uses, `${file}:${jobName} action ${step.uses} must be pinned to a full 40-char SHA`).toMatch(
              /@[0-9a-f]{40}$/,
            );
          }
        }
      }
    }
  });
});
