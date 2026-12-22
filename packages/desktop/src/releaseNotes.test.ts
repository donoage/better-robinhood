import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error ESM script without declaration file
import {
  buildReleaseNotes,
  extractChangelogSection,
  findPreviousVersion,
  mergeChangelogIntoExistingBody,
  normalizeVersion,
} from '../scripts/build-release-notes.mjs';

const srcDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(srcDir, '..');
const repoRoot = resolve(desktopDir, '..', '..');
const changelogPath = resolve(repoRoot, 'CHANGELOG.md');
const scriptPath = resolve(desktopDir, 'scripts', 'build-release-notes.mjs');

const SAMPLE_CHANGELOG = `# Changelog

All notable changes are documented here.

## [Unreleased]

- Pending work not yet tagged.

## [0.2.11] — 2026-12-22

### Execution Safety
- **Auto-Trim Stops:** Trims excess exit triggers on partial sells.
- Handles backticks like \`CANCELLED_FLAT\` and dollar signs like \`$1.00\`.

## [0.2.10](https://github.com/donoage/better-robinhood/compare/v0.2.9...v0.2.10) — 2026-12-22

- **No-Auto-Center Ladders:** Keeps scroll position steady.

## [Legacy Notes]

- Non-semver note block between releases.

## [v0.2.9] - 2026-12-22

- **Auto-Update Banner:** Added in-app restart prompt.

## License

MIT
`;

describe('build-release-notes.mjs', () => {
  it('normalizes version tags and extracts exact CHANGELOG.md sections including linked, v-prefixed, and H2-bounded headings', () => {
    expect(normalizeVersion('v0.2.11')).toBe('0.2.11');
    expect(normalizeVersion('0.2.11')).toBe('0.2.11');
    expect(normalizeVersion('V0.2.10')).toBe('0.2.10');
    expect(normalizeVersion('Unreleased')).toBe('Unreleased');

    const s11 = extractChangelogSection(SAMPLE_CHANGELOG, 'v0.2.11');
    expect(s11).toContain('### Execution Safety');
    expect(s11).toContain('`CANCELLED_FLAT`');
    expect(s11).not.toContain('No-Auto-Center Ladders');
    expect(s11).not.toContain('Pending work');

    // Linked Keep-a-Changelog heading (`## [0.2.10](https://...)`)
    const s10 = extractChangelogSection(SAMPLE_CHANGELOG, 'v0.2.10');
    expect(s10).toBe('- **No-Auto-Center Ladders:** Keeps scroll position steady.');

    // `v`-prefixed heading with ASCII hyphen delimiter, CRLF endings, and trailing non-bracketed H2 (`## License`)
    const crlf = SAMPLE_CHANGELOG.replace(/\n/g, '\r\n');
    const s9 = extractChangelogSection(crlf, '0.2.9');
    expect(s9).toBe('- **Auto-Update Banner:** Added in-app restart prompt.');
    expect(s9).not.toContain('MIT');

    expect(extractChangelogSection(SAMPLE_CHANGELOG, 'v9.9.9')).toBeNull();
  });

  it('resolves previous distinct semver version across Unreleased, non-semver, and duplicate headings', () => {
    expect(findPreviousVersion(SAMPLE_CHANGELOG, 'v0.2.11')).toBe('0.2.10');
    // Skips intermediate non-semver `## [Legacy Notes]` to find 0.2.9
    expect(findPreviousVersion(SAMPLE_CHANGELOG, 'v0.2.10')).toBe('0.2.9');
    expect(findPreviousVersion(SAMPLE_CHANGELOG, 'v0.2.9')).toBeNull();
    expect(findPreviousVersion(SAMPLE_CHANGELOG, 'v9.9.9')).toBeNull();

    // Skips duplicate version heading rather than returning itself
    const dupChangelog = `## [0.2.11]\n- First\n\n## [0.2.11]\n- Dup\n\n## [0.2.10]\n- Prev\n`;
    expect(findPreviousVersion(dupChangelog, 'v0.2.11')).toBe('0.2.10');
  });

  it('builds complete release notes with What’s Changed, Download table, signing copy, and compare link', () => {
    const notes = buildReleaseNotes({
      tag: 'v0.2.11',
      repo: 'donoage/better-robinhood',
      changelogText: SAMPLE_CHANGELOG,
      macSigned: true,
      winSigned: false,
    });

    expect(notes.indexOf("## What's Changed")).toBe(0);
    expect(notes).toContain('### Execution Safety');
    expect(notes).toContain('## Download Better Robinhood v0.2.11');
    expect(notes.indexOf("## What's Changed")).toBeLessThan(
      notes.indexOf('## Download Better Robinhood v0.2.11'),
    );
    expect(notes).toContain('**macOS (Apple Signed & Notarized):**');
    expect(notes).toContain('Windows SmartScreen');
    expect(notes).toContain('Better-Robinhood-Linux-x64.AppImage');
    expect(notes).toContain('Better-Robinhood-Linux-x64.deb');
    expect(notes).toContain(
      '**Full Changelog**: https://github.com/donoage/better-robinhood/compare/v0.2.10...v0.2.11',
    );
  });

  it('falls back cleanly to CHANGELOG.md link when a tag has no changelog section', () => {
    const notes = buildReleaseNotes({
      tag: 'v9.9.9',
      repo: 'donoage/better-robinhood',
      changelogText: SAMPLE_CHANGELOG,
      macSigned: false,
      winSigned: true,
    });

    expect(notes).toContain(
      'See [CHANGELOG.md](https://github.com/donoage/better-robinhood/blob/v9.9.9/CHANGELOG.md)',
    );
    expect(notes).toContain('**macOS (Unsigned Preview Build):**');
    expect(notes).toContain('**Windows (Authenticode Code-Signed):**');
    expect(notes).toContain(
      '**Full Changelog**: https://github.com/donoage/better-robinhood/blob/v9.9.9/CHANGELOG.md',
    );
  });

  it('idempotently merges What’s Changed onto legacy Download bodies, custom bodies, and empty bodies', () => {
    const legacyMacWinBody = [
      '## Download Better Robinhood v0.2.1 (No Coding or Terminal Required)',
      '',
      '| Your Computer | Direct Download |',
      '| :--- | :--- |',
      '| **Mac (Apple Silicon)** | [DMG](https://example.com/mac.dmg) |',
      '| **Windows (64-bit PC)** | [EXE](https://example.com/win.exe) |',
    ].join('\n');

    const first = mergeChangelogIntoExistingBody({
      existingBody: legacyMacWinBody,
      tag: 'v0.2.10',
      repo: 'donoage/better-robinhood',
      changelogText: SAMPLE_CHANGELOG,
      prevTag: 'v0.2.9',
    });
    expect(first).toContain("## What's Changed");
    expect(first).toContain('No-Auto-Center Ladders');
    expect(first).toContain('https://example.com/mac.dmg');
    expect(first).not.toContain('Linux-x64.AppImage');
    expect(first).toContain(
      '**Full Changelog**: https://github.com/donoage/better-robinhood/compare/v0.2.9...v0.2.10',
    );
    expect(
      mergeChangelogIntoExistingBody({
        existingBody: first,
        tag: 'v0.2.10',
        repo: 'donoage/better-robinhood',
        changelogText: SAMPLE_CHANGELOG,
        prevTag: 'v0.2.9',
      }),
    ).toBe(first);

    // Custom body without `## Download Better Robinhood` heading stays idempotent
    const customFirst = mergeChangelogIntoExistingBody({
      existingBody: 'Custom older release notes without Download heading.',
      tag: 'v0.2.10',
      repo: 'donoage/better-robinhood',
      changelogText: SAMPLE_CHANGELOG,
      prevTag: 'v0.2.9',
    });
    expect(customFirst).toContain('Custom older release notes without Download heading.');
    expect(
      mergeChangelogIntoExistingBody({
        existingBody: customFirst,
        tag: 'v0.2.10',
        repo: 'donoage/better-robinhood',
        changelogText: SAMPLE_CHANGELOG,
        prevTag: 'v0.2.9',
      }),
    ).toBe(customFirst);

    // Empty body stays idempotent without duplicating headings or dividers
    const emptyFirst = mergeChangelogIntoExistingBody({
      existingBody: '',
      tag: 'v0.2.10',
      repo: 'donoage/better-robinhood',
      changelogText: SAMPLE_CHANGELOG,
      prevTag: 'v0.2.9',
    });
    expect(emptyFirst).not.toContain('\n---\n');
    expect(
      mergeChangelogIntoExistingBody({
        existingBody: emptyFirst,
        tag: 'v0.2.10',
        repo: 'donoage/better-robinhood',
        changelogText: SAMPLE_CHANGELOG,
        prevTag: 'v0.2.9',
      }),
    ).toBe(emptyFirst);
  });

  it('extracts non-empty sections for every published release version in the repository CHANGELOG.md', () => {
    const realChangelog = readFileSync(changelogPath, 'utf8');
    const publishedTags = [
      'v0.2.1',
      'v0.2.2',
      'v0.2.3',
      'v0.2.4',
      'v0.2.5',
      'v0.2.6',
      'v0.2.7',
      'v0.2.8',
      'v0.2.9',
      'v0.2.10',
      'v0.2.11',
    ];
    for (const tag of publishedTags) {
      const section = extractChangelogSection(realChangelog, tag);
      expect(section, `CHANGELOG.md must have a section for ${tag}`).toBeTruthy();
      expect(findPreviousVersion(realChangelog, tag)).toBeTruthy();
    }
  });

  it('CLI writes release notes via direct path and symlink, and rejects whitespace tag or empty repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'brh-release-notes-'));
    try {
      const outPath = join(dir, 'notes.md');
      const symlinkOutPath = join(dir, 'notes-symlink.md');
      const symlinkScriptPath = join(dir, 'build-release-notes-link.mjs');
      const samplePath = join(dir, 'CHANGELOG.md');
      writeFileSync(samplePath, SAMPLE_CHANGELOG, 'utf8');
      symlinkSync(scriptPath, symlinkScriptPath);

      for (const [entry, targetOut] of [
        [scriptPath, outPath],
        [symlinkScriptPath, symlinkOutPath],
      ]) {
        execFileSync(
          process.execPath,
          [
            entry,
            '--tag',
            'v0.2.11',
            '--repo',
            'donoage/better-robinhood',
            '--changelog',
            samplePath,
            '--mac-signed',
            'true',
            '--win-signed',
            'false',
            '--out',
            targetOut,
          ],
          { encoding: 'utf8' },
        );
        const written = readFileSync(targetOut, 'utf8');
        expect(written).toContain('`CANCELLED_FLAT`');
        expect(written).toContain('`$1.00`');
        expect(written).toContain('## Download Better Robinhood v0.2.11');
        expect(written).toContain('compare/v0.2.10...v0.2.11');
      }

      expect(() =>
        execFileSync(
          process.execPath,
          [scriptPath, '--tag', '   ', '--changelog', samplePath],
          { stdio: 'pipe' },
        ),
      ).toThrow();
      expect(() =>
        execFileSync(
          process.execPath,
          [scriptPath, '--tag', 'v0.2.11', '--repo', '   ', '--changelog', samplePath],
          { stdio: 'pipe' },
        ),
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
