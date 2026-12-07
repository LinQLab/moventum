# Changelog

All notable changes to Moventum are documented here. Format based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning follows semver.

## [Unreleased]

### Added
- **Cron triggers (M-T1)** — arm any definition on a schedule: tz-aware cron parser (zero deps),
  in-`serve` scheduler loop, missed schedules become a **debt banner** (Run now / Dismiss, never
  auto-replayed), trigger events (`fired/missed/error`) join the audit trail as a fourth source.
  UI `#triggers` page + CLI `moventum triggers add|list|enable|disable|remove|show` + 6 API endpoints.
- **Scenario template library** — three ready-to-run workflows (daily-backup, safe-cleanup,
  release-gate) with docs; lazily scanned from `templates/` (edit without restarting serve).
- **Live lint warnings** — the validator now returns non-blocking `warnings` next to `errors`;
  unreachable nodes (forgotten `next` chain) render yellow in the editor instead of being
  silently skipped at run time. CLI import prints them to stderr; `/api/validate` exposes them.

### Fixed
- `daily-backup` template: verify node read a *directory* with readFile (EISDIR); source folder
  was machine-specific. Both nodes are now self-contained (demo source + file-count check).
- `safe-cleanup` template: listing a missing directory exited 1 (PowerShell swallowed the error
  but not the process exit code); the purge dry-run echo contained bare `<...>` which cmd parsed
  as redirection. Templates now create their demo data on first run.
- `release-gate` template: build node ran `npm run build` (a script this repo does not have) with
  a machine-specific `cwd`. Now `npx tsc --noEmit`, no `cwd` (gates whatever repo you started
  `serve` from).

## [0.1.0] - 2026-12-06

First tagged build. Core engine (DAG execution, idempotency gate, approvals, cancel/recover),
Barrel persistence (SQLite), WebUI (editor with live lint, drawer, audit trail), portable zip
distribution. English codebase throughout.
