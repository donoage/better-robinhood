#!/usr/bin/env node
/**
 * Builds public GitHub Release notes for Better Robinhood by combining the
 * matching version section from CHANGELOG.md with the platform download table
 * and install instructions.
 *
 * Also supports idempotently prepending the changelog section onto an existing
 * GitHub Release body (--existing-body-file) when backfilling older releases
 * whose platform asset matrix differs from the current release.
 */
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ANY_H2_RE = /^##\s+/;
const DOWNLOAD_HEADING_RE = /^## Download Better Robinhood\b/m;
const FULL_CHANGELOG_LINE_RE = /\n*\*\*Full Changelog\*\*:[^\n]*\s*$/;
const LEADING_WHATS_CHANGED_RE = /^## What's Changed\b[\s\S]*?(?:\n+---\n+|$)/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const VERSION_HEADING_RE = /^## \[([^\]\r\n]+)\](?:\([^)\r\n]*\))?(?:\s|$)/;

/**
 * Normalize a git tag or bare version ("v0.2.11" or "0.2.11") to bare semver ("0.2.11").
 * Preserves non-semver labels like "Unreleased" unchanged.
 */
export function normalizeVersion(tagOrVersion) {
  const trimmed = String(tagOrVersion ?? '').trim();
  const withoutV = trimmed.replace(/^v(?=\d+\.\d+\.\d+)/i, '');
  return withoutV;
}

/**
 * Parse all bracketed H2 sections from CHANGELOG.md in document order (newest first).
 * Terminates a section cleanly on any subsequent H2 heading (bracketed or plain).
 * Returns Array<{ version: string, body: string }>.
 */
export function parseChangelogSections(changelogText) {
  const lines = String(changelogText ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const sections = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    sections.push({
      version: current.version,
      body: current.lines.join('\n').trim(),
    });
    current = null;
  };

  for (const line of lines) {
    const match = VERSION_HEADING_RE.exec(line);
    if (match) {
      flush();
      current = { version: normalizeVersion(match[1]), lines: [] };
      continue;
    }
    if (ANY_H2_RE.test(line)) {
      flush();
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }

  flush();
  return sections;
}

/**
 * Extract the trimmed markdown body under `## [X.Y.Z]` from CHANGELOG.md, or null if absent.
 */
export function extractChangelogSection(changelogText, tagOrVersion) {
  const target = normalizeVersion(tagOrVersion);
  if (!target) return null;
  const found = parseChangelogSections(changelogText).find((s) => s.version === target);
  return found?.body ? found.body : null;
}

/**
 * Find the immediately preceding distinct semver version listed below `tagOrVersion` in CHANGELOG.md.
 */
export function findPreviousVersion(changelogText, tagOrVersion) {
  const target = normalizeVersion(tagOrVersion);
  if (!target) return null;
  const sections = parseChangelogSections(changelogText);
  const idx = sections.findIndex((s) => s.version === target);
  if (idx < 0) return null;
  for (let i = idx + 1; i < sections.length; i += 1) {
    const candidate = sections[i].version;
    if (candidate !== target && SEMVER_RE.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

function buildCompareFooter({ repo, tag, prevTag }) {
  if (prevTag && prevTag !== tag) {
    return `**Full Changelog**: https://github.com/${repo}/compare/${prevTag}...${tag}`;
  }
  return `**Full Changelog**: https://github.com/${repo}/blob/${tag}/CHANGELOG.md`;
}

/**
 * Build full GitHub Release notes for a new release publish.
 */
export function buildReleaseNotes({
  tag,
  repo = 'donoage/better-robinhood',
  changelogText = '',
  macSigned = false,
  winSigned = false,
  prevTag = null,
}) {
  const cleanTag = String(tag ?? '').trim();
  const cleanRepo = String(repo ?? '').trim();
  if (!cleanTag) throw new Error('tag is required');
  if (!cleanRepo) throw new Error('repo is required');

  const section = extractChangelogSection(changelogText, cleanTag);
  const resolvedPrevTag =
    prevTag !== undefined && prevTag !== null && String(prevTag).trim() !== ''
      ? String(prevTag).trim()
      : (() => {
          const prevVer = findPreviousVersion(changelogText, cleanTag);
          return prevVer ? `v${prevVer}` : null;
        })();

  const macNote = macSigned
    ? '**macOS (Apple Signed & Notarized):** Open the `.dmg`, drag **Better Robinhood** into **Applications**, and double-click to launch. Automatic in-app updates are enabled.'
    : '**macOS (Unsigned Preview Build):** Open the `.dmg`, drag **Better Robinhood** into **Applications**, then allow via **System Settings → Privacy & Security → Open Anyway**.';
  const winNote = winSigned
    ? '**Windows (Authenticode Code-Signed):** Run the `.exe` installer to install and launch.'
    : '**Windows:** Run the `.exe`. If Windows SmartScreen appears on unsigned preview builds, click **More info** → **Run anyway**.';
  const linuxNote =
    '**Linux:** Make the `.AppImage` executable (`chmod +x Better-Robinhood-Linux-x64.AppImage`) and run it, or install the `.deb` package with `sudo apt install ./Better-Robinhood-Linux-x64.deb`.';

  const whatsChanged = section
    ? `## What's Changed\n\n${section}`
    : `## What's Changed\n\nSee [CHANGELOG.md](https://github.com/${cleanRepo}/blob/${cleanTag}/CHANGELOG.md) for the full list of changes in ${cleanTag}.`;

  const downloadSection = [
    `## Download Better Robinhood ${cleanTag} (No Coding or Terminal Required)`,
    '',
    '| Your Computer | Direct Download |',
    '| :--- | :--- |',
    `| **Mac (Apple Silicon — M1 / M2 / M3 / M4)** | [**Download Better-Robinhood-mac-Apple-Silicon.dmg**](https://github.com/${cleanRepo}/releases/download/${cleanTag}/Better-Robinhood-mac-Apple-Silicon.dmg) |`,
    `| **Mac (Intel — older Macs)** | [**Download Better-Robinhood-mac-Intel.dmg**](https://github.com/${cleanRepo}/releases/download/${cleanTag}/Better-Robinhood-mac-Intel.dmg) |`,
    `| **Windows (64-bit PC)** | [**Download Better-Robinhood-Windows.exe**](https://github.com/${cleanRepo}/releases/download/${cleanTag}/Better-Robinhood-Windows.exe) |`,
    `| **Linux (AppImage — Universal 64-bit)** | [**Download Better-Robinhood-Linux-x64.AppImage**](https://github.com/${cleanRepo}/releases/download/${cleanTag}/Better-Robinhood-Linux-x64.AppImage) |`,
    `| **Linux (Debian / Ubuntu \`.deb\` — 64-bit)** | [**Download Better-Robinhood-Linux-x64.deb**](https://github.com/${cleanRepo}/releases/download/${cleanTag}/Better-Robinhood-Linux-x64.deb) |`,
    '',
    '> **Install (No Terminal Required):**',
    `> - ${macNote}`,
    `> - ${winNote}`,
    `> - ${linuxNote}`,
    '',
    'Includes automatic in-app update manifests (`latest-mac.yml` / `latest.yml` / `latest-linux.yml`). Verify downloads against `SHA256SUMS.txt`.',
  ].join('\n');

  const compareFooter = buildCompareFooter({
    repo: cleanRepo,
    tag: cleanTag,
    prevTag: resolvedPrevTag,
  });

  return `${whatsChanged}\n\n---\n\n${downloadSection}\n\n${compareFooter}\n`;
}

/**
 * Idempotently prepend `## What's Changed` from CHANGELOG.md onto an existing
 * GitHub Release body while preserving that release's exact Download/Install block
 * (or any custom body without a Download heading).
 */
export function mergeChangelogIntoExistingBody({
  existingBody,
  tag,
  repo = 'donoage/better-robinhood',
  changelogText = '',
  prevTag = null,
}) {
  const cleanTag = String(tag ?? '').trim();
  const cleanRepo = String(repo ?? '').trim();
  if (!cleanTag) throw new Error('tag is required');
  if (!cleanRepo) throw new Error('repo is required');

  const section = extractChangelogSection(changelogText, cleanTag);
  if (!section) {
    throw new Error(`No CHANGELOG.md section found for ${cleanTag}`);
  }
  const normalized = String(existingBody ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  const withoutFooter = normalized.replace(FULL_CHANGELOG_LINE_RE, '').trim();
  const downloadMatch = DOWNLOAD_HEADING_RE.exec(withoutFooter);
  const preservedBody = downloadMatch
    ? withoutFooter.slice(downloadMatch.index).trim()
    : withoutFooter.replace(LEADING_WHATS_CHANGED_RE, '').trim();

  const resolvedPrevTag =
    prevTag !== undefined && prevTag !== null && String(prevTag).trim() !== ''
      ? String(prevTag).trim()
      : (() => {
          const prevVer = findPreviousVersion(changelogText, cleanTag);
          return prevVer ? `v${prevVer}` : null;
        })();

  const compareFooter = buildCompareFooter({
    repo: cleanRepo,
    tag: cleanTag,
    prevTag: resolvedPrevTag,
  });
  const parts = [`## What's Changed\n\n${section}`];
  if (preservedBody) {
    parts.push('---', preservedBody);
  }
  parts.push(compareFooter);
  return `${parts.join('\n\n')}\n`;
}

function parseCliArgs(argv) {
  const opts = {
    tag: '',
    repo: process.env.GITHUB_REPOSITORY || 'donoage/better-robinhood',
    changelog: 'CHANGELOG.md',
    macSigned: process.env.MACOS_SIGNED === 'true',
    winSigned: process.env.WIN_SIGNED === 'true',
    prevTag: null,
    existingBodyFile: null,
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return argv[i];
    };
    if (arg === '--tag') opts.tag = next();
    else if (arg === '--repo') opts.repo = next();
    else if (arg === '--changelog') opts.changelog = next();
    else if (arg === '--prev-tag') opts.prevTag = next();
    else if (arg === '--existing-body-file') opts.existingBodyFile = next();
    else if (arg === '--out') opts.out = next();
    else if (arg === '--mac-signed') opts.macSigned = next() === 'true';
    else if (arg === '--win-signed') opts.winSigned = next() === 'true';
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const tag = opts.tag.trim();
  const repo = opts.repo.trim();
  if (!tag) {
    throw new Error('--tag is required');
  }
  if (!repo) {
    throw new Error('--repo must be non-empty');
  }
  const changelogText = readFileSync(resolve(opts.changelog), 'utf8');
  const section = extractChangelogSection(changelogText, tag);
  if (!section && !opts.existingBodyFile) {
    process.stderr.write(
      `::warning::No CHANGELOG.md section found for ${tag}; falling back to CHANGELOG.md link.\n`,
    );
  }
  const output = opts.existingBodyFile
    ? mergeChangelogIntoExistingBody({
        existingBody: readFileSync(resolve(opts.existingBodyFile), 'utf8'),
        tag,
        repo,
        changelogText,
        prevTag: opts.prevTag,
      })
    : buildReleaseNotes({
        tag,
        repo,
        changelogText,
        macSigned: opts.macSigned,
        winSigned: opts.winSigned,
        prevTag: opts.prevTag,
      });

  if (opts.out) {
    writeFileSync(resolve(opts.out), output, 'utf8');
  } else {
    process.stdout.write(output);
  }
}

function canonicalPath(p) {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  return canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url));
}

if (isDirectExecution()) {
  main();
}
