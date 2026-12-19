# Changelog

All notable changes to **Better Robinhood** are documented in this file.

## [Unreleased]

- Harden live quote freshness, overnight GTH safety, and adaptive background polling (`#1`).
- Overhaul README with hero banner, live UI screenshots, animated demo, keyboard shortcuts cheat sheet, Mermaid architecture diagram, FAQ, roadmap, and Star History tracking.
- Add community health files (`SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `CODE_OF_CONDUCT.md`), structured GitHub issue/PR templates, and automatic release notes categorization.

## [0.1.5] — 2026-12-18

- **OS `safeStorage` Credential Encryption:** Store Robinhood OAuth tokens encrypted using OS Keychain / Credential Manager via Electron `safeStorage` (with AES-256-GCM fallback).
- **1-Click Roll Position Modal:** Roll existing option positions to new strikes/expirations directly from the holdings exit bar.
- **Chart Double-Click Reset:** Double-click price/time scales to snap charts back to auto-fit.
- **Desktop Fill Alerts:** Native OS notifications for order fills and rejections.
- **Execution Audit Trail CSV Export:** Export full order & execution audit records directly to CSV.

## [0.1.4] — 2026-12-18

- **Guided 4-Step Setup Wizard:** Live-checked Setup Guide modal with Agentic account switcher, LIVE 2-step enablement, and Day-1 troubleshooting.
- **Privacy Mode (`Shift+P`):** Mask Net Liq, Option BP, account IDs, dollar P&L, and position sizes across the entire workstation.
- **Copy Redacted Diagnostics:** One-click zero-PII diagnostics export in TopBar Tools menu.
- **UX & Error Polish:** Fix narrow Active Trader header clipping, add Retry / Switch-to-5m empty chart actions, expandable Desk Feed rejection rows, and control-plane `/downloads` quickstart.

## [0.1.3] — 2026-12-18

- **Better Robinhood Rebrand:** Shipped official emerald split-feather logo, macOS `.icns`, Windows `.ico`, tray icons, and updated window/app titles.
- **15m Equity Candles Sync:** Improved intraday candle alignment across Desk and ToS Grid charts.

## [0.1.2] — 2026-12-18

- **Trailing-Stop TP/SL & OCO Brackets:** Expanded local server-side trigger engine with trailing-stop exits and atomic SQLite single-fire locks.
- **Execution & Flatten Hardening:** Hardened SMART midpoint chase, partial fill reconciliation, and Flatten All safety paths.
- **Multi-Chart & Active Trader Sync:** Tightened Desk and ToS Flexible Grid quote deltas and ladder rendering.

## [0.1.1] — 2026-12-18

- **Public GitHub Releases Auto-Updater:** Added multi-arch `latest-mac.yml` (Apple Silicon & Intel) and `latest.yml` (Windows x64) auto-update feeds directly from GitHub Releases.
- Silenced `/healthz` log spam in the local BFF.

## [0.1.0] — 2026-12-18

- **Initial Public Release:** Open-core local-first desktop options workstation for official Robinhood MCP (`macOS arm64/x64` `.dmg` and `Windows x64` `.exe` installers with `SHA256SUMS.txt`).
- Bundled staged desktop runtime dependencies in `extraResources` with automated packaged-app smoke tests.
