#!/usr/bin/env bash
set -euo pipefail

# Clean workspace and reuse lockfile-matched node_modules when valid.
# Usage: .github/scripts/ensure-deps.sh [required-bin ...]
# Example: .github/scripts/ensure-deps.sh tsc vitest playwright

git reset --hard HEAD

LOCK_KEY=$(node -e '
  const crypto = require("crypto");
  const fs = require("fs");
  const os = require("os");
  const hash = crypto.createHash("sha256");
  hash.update(`${process.version}\0${os.platform()}\0${os.arch()}\0`);
  const files = [
    "package.json",
    "package-lock.json",
    ...fs.readdirSync("packages").sort().map((d) => `packages/${d}/package.json`).filter((p) => fs.existsSync(p)),
  ];
  for (const f of files) {
    hash.update(f + "\0");
    const parsed = JSON.parse(fs.readFileSync(f, "utf8"));
    // Strip only root/workspace "version" fields so release version bumps do not bust node_modules.
    delete parsed.version;
    if (f === "package-lock.json" && parsed.packages && typeof parsed.packages === "object") {
      for (const [k, pkg] of Object.entries(parsed.packages)) {
        if (
          (k === "" || (k.startsWith("packages/") && !k.includes("/node_modules/"))) &&
          pkg &&
          typeof pkg === "object"
        ) {
          delete pkg.version;
        }
      }
    }
    hash.update(JSON.stringify(parsed));
    hash.update("\0");
  }
  process.stdout.write(hash.digest("hex"));
')

STAMP_FILE="node_modules/.brh-ci-lock-key"
if [ "$#" -gt 0 ]; then
  REQUIRED_BINS=("$@")
else
  REQUIRED_BINS=(tsc)
fi

BINS_OK=1
for bin in "${REQUIRED_BINS[@]}"; do
  if [ ! -x "node_modules/.bin/$bin" ]; then
    BINS_OK=0
    break
  fi
done

if [ -f "$STAMP_FILE" ] && [ "$(cat "$STAMP_FILE")" = "$LOCK_KEY" ] && [ "$BINS_OK" -eq 1 ]; then
  echo "Reusing lockfile-matched node_modules (${LOCK_KEY:0:12})"
  git clean -ffdx -e '/node_modules/' -e '/packages/*/node_modules/'
  rm -rf node_modules/.vite node_modules/.vite-temp node_modules/.cache packages/*/node_modules/.vite packages/*/node_modules/.vite-temp packages/*/node_modules/.cache
else
  echo "Lockfile/runtime changed or cold runner (${LOCK_KEY:0:12}); running clean npm ci"
  rm -f "$STAMP_FILE"
  git clean -ffdx
  npm ci --prefer-offline --no-audit --no-fund
  printf '%s' "$LOCK_KEY" > "$STAMP_FILE"
fi
