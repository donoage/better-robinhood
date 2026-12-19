# Feature 04 — Discord Entitlement Control Plane, R2 Downloads & Exit-Only Mode

## How to reach it
- Control Plane (`packages/control-plane`): `GET /healthz`, `GET /.well-known/jwks.json`, `GET /auth/discord`, `POST /api/v1/entitlement/exchange`, `POST /api/v1/entitlement/refresh`, `GET /api/v1/releases/download/:platform`, `GET /api/v1/updates/:platform/:file`.
- Local Desktop BFF (`packages/server`): `GET /api/v1/entitlement`, `POST /api/v1/entitlement/start`, `GET /auth/control-plane/callback`, `POST /api/v1/entitlement/refresh`, `GET /internal/entitlement-token`.

## How to drive it
Run the deterministic end-to-end Vitest suites for both halves (zero live Discord/R2 network calls):
```bash
cd "$REPO_ROOT"
npx vitest run \
  packages/control-plane/src/app.test.ts \
  packages/server/src/auth/entitlementManager.test.ts
```
To drive against the live local `$BASE_URL` sim instance, verify `GET /api/v1/entitlement` returns `required: false, mode: "disabled"` in source/sim builds.

## Result that proves it works
- Control plane issues PKCE S256 loopback codes strictly to `http://127.0.0.1:<port>/auth/control-plane/callback`, rejects invalid ports (`<1024`), rotates refresh tokens atomically (blocking replays), publishes Ed25519 OKP JWKS, and presigns R2/S3 download URLs only for active Discord members.
- Desktop `EntitlementManager` verifies Ed25519 JWTs offline, rejects forged keys, and transitions to `mode: "exit_only"` when membership lapses — blocking opening orders (`BTO`/`STO`) and `ENTRY_*` triggers (`403 MEMBERSHIP_EXPIRED`) while keeping closing orders (`STC`/`BTC`), `EXIT` triggers, Flatten, and Cancel allowed.

## Known gotchas
- Both source builds and public desktop releases (`.github/workflows/release-desktop.yml` writes `entitlementRequired: false` to `packages/desktop/build-config.json`) default to `mode: "disabled"` (no Discord gate). Entitlement gating is opt-in via `entitlementRequired: true` in `build-config.json` or `RH_ENTITLEMENT_REQUIRED=1`.
- Transient Discord 5xx errors preserve already-active member entitlements within the 15-minute grace window so open trades are never locked out.
