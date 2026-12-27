# Feature 05 — Security Boundaries, Desktop URL Guards & Cross-Platform Boot

## How to reach it
- BFF security hooks: `packages/server/src/api/createApp.ts` + `packages/server/src/api/loopbackSecurity.ts` (`Host`, `Origin`, `Sec-Fetch-Site`, HttpOnly cookie, `X-CSRF-Token`).
- Desktop shell guards & lifecycle: `packages/desktop/src/security.ts` (`isAllowedExternalUrl`, `isLocalAppUrl`, `parseReadyIpcLine`, `resolvePlatformUpdateSlug`) and `packages/desktop/src/lifecycle.ts` (child-process cleanup, timer lifecycle guards, and single-use `bootstrapUrl` via `createWindowUrlResolver`).
- Preferences persistence resilience: `GET /api/v1/preferences` and `PATCH /api/v1/preferences` (`packages/server/src/api/routes/preferencesRoutes.ts`) fall back to SQLite when Postgres writes fail.

## How to drive it
1. Run security & fault-injection suites:
   ```bash
   cd "$REPO_ROOT"
   npx vitest run \
     packages/desktop/src/security.test.ts \
     packages/desktop/src/lifecycle.test.ts \
     packages/server/src/api/routes/preferencesRoutes.test.ts \
     packages/server/src/server.test.ts \
     tests/integration/fault-injection.test.ts
   ```
2. Against running `$BASE_URL`, verify cross-origin rejection and CSRF enforcement:
   - `POST $BASE_URL/api/v1/policy` with `Origin: https://evil.example.com` → HTTP `403` (`FORBIDDEN_ORIGIN`).
   - `POST $BASE_URL/api/v1/policy` with valid session cookie + `Origin: $BASE_URL` but missing `X-CSRF-Token` → HTTP `403` (`INVALID_CSRF`).
   - `GET $BASE_URL/api/v1/logos/SPY` without session → HTTP `401` (`SESSION_REQUIRED`; external logo proxy removed).

## Result that proves it works
- Every cross-origin / missing-CSRF / forbidden-scheme request is rejected (`403` / `401`) without mutating state.
- Desktop shell rejects `http://`, `file://`, `javascript:`, Discord OAuth URLs, and spoofed subdomains (`robinhood.com.evil.com`), permitting only allowlisted HTTPS Robinhood/GitHub URLs in `shell.openExternal` and only the exact bound `127.0.0.1:<port>` inside `BrowserWindow`.

## Known gotchas
- `packages/server/src/index.ts` uses `/[/\\]index\.(ts|js)$/` so direct startup works on both macOS/Linux (`/`) and Windows (`\`).
- Electron passes OS `safeStorage` master keys to the BFF child via single-line JSON on stdin (`RH_SAFE_STORAGE_MASTER_KEY_STDIN=1`) rather than environment variables.
- `createWindowUrlResolver` in `packages/desktop/src/lifecycle.ts` (covered by `packages/desktop/src/lifecycle.test.ts`) ensures `bootstrapUrl` is single-use so subsequent window opens/reloads do not replay bootstrap credentials.
- `GET/PATCH /api/v1/preferences` falls back to SQLite when Postgres writes fail (covered by `packages/server/src/api/routes/preferencesRoutes.test.ts`).
