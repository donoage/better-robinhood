# Contributing to Better Robinhood

Thank you for your interest in contributing to **Better Robinhood**! Bug fixes, execution improvements, UI polish, documentation updates, and test coverage are all welcome.

## Prerequisites

- **Node.js 22+** and **npm**
- **Git**
- macOS, Windows, or Linux (Playwright E2E tests use Chromium/Chrome)

## Local Development Setup

```bash
git clone https://github.com/donoage/better-robinhood.git
cd better-robinhood
npm install
npm run build
```

### Run Offline Simulation Mode (Recommended for Development)

No Robinhood account or credentials are required:

```bash
npm run dev:sim
```

Open `http://127.0.0.1:41974`. Simulation Mode uses the deterministic in-process `FakeRobinhoodMcpServer` (`packages/fake-robinhood-mcp`) with seeded options positions, live ticking quotes, and zero external broker requests.

### Run the Desktop App Locally

```bash
npm run build
npm run dev:desktop
```

## Monorepo Layout

| Package | Workspace Name | Purpose |
| :--- | :--- | :--- |
| `packages/shared` | `@better-robinhood/shared` | Zod contracts, WS schemas, sub-cent money math, tick rounding, market hours |
| `packages/server` | `@better-robinhood/server` | Loopback Fastify BFF, OAuth 2.1 + MCP client, `RateGovernor`, `ExecutionEngine`, `TriggerEngine`, SQLite WAL ledger |
| `packages/web` | `@better-robinhood/web` | React 19 + Vite + Tailwind v4 workstation UI |
| `packages/desktop` | `@better-robinhood/desktop` | Electron shell, tray persistence, OS `safeStorage`, auto-updater |
| `packages/control-plane` | `@better-robinhood/control-plane` | Optional self-hosted Discord OAuth2 + Ed25519 JWKS entitlement server |
| `packages/fake-robinhood-mcp` | `@better-robinhood/fake-mcp` | Deterministic in-process mock Robinhood MCP server |

Before changing execution logic, rate limiting, or trust boundaries, please read:
- [docs/architecture.md](docs/architecture.md)
- [docs/execution-architecture.md](docs/execution-architecture.md)

## Verification Checklist Before Opening a PR

Run all checks locally and make sure everything passes cleanly:

```bash
# 1. Build all workspaces
npm run build

# 2. Typecheck all workspaces
npm run typecheck

# 3. Run deterministic Vitest unit & integration tests
npm test

# 4. Run Playwright browser E2E suite (for UI / BFF / execution changes)
npm run test:e2e
```

### Coding & Safety Guidelines

- **Preserve safety invariants:** Never bypass `READ-ONLY` default mode, press-and-hold confirmations on high-risk actions, or Exit-Only Recovery Mode protections.
- **Keep tests deterministic:** Avoid arbitrary sleeps in Vitest/Playwright tests; wait on explicit UI/state transitions or fake clocks.
- **No secret leakage:** Never commit tokens, account IDs, `.env` files, or raw broker logs.
- **Small, focused PRs:** Keep commits scoped and describe *why* the change was made plus how you verified it.

## Reporting Bugs & Requesting Features

- **Bugs:** Use the [Bug Report form](https://github.com/donoage/better-robinhood/issues/new?template=bug_report.yml) and attach output from **Tools → Copy Redacted Diagnostics** inside the app.
- **Feature ideas & setup Q&A:** Use [GitHub Discussions](https://github.com/donoage/better-robinhood/discussions) or the [Feature Request form](https://github.com/donoage/better-robinhood/issues/new?template=feature_request.yml).
- **Security vulnerabilities:** Follow [SECURITY.md](SECURITY.md) rather than opening a public issue.
