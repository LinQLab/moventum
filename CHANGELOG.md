# Changelog

All notable changes to Moventum are documented here. Format based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning follows semver.

## [Unreleased]

### Fixed
- **Portable package now ships brand assets** — `scripts/build-portable.mjs` stages
  `assets/` into the zip, so the packaged WebUI renders the favicon, header mark and
  lockup routes (`/brand/*`) instead of 404ing. Verified end-to-end: unzip → bundled
  node runs the CLI → approval workflow waits/resumes → serve serves UI + brand assets
  on a packaged copy.

### Security
- Webhook trigger tokens are now compared in **constant time** (`crypto.timingSafeEqual`,
  `src/barrel/repository.ts`) — an armed token can no longer be discovered byte-by-byte
  via response-latency timing on `POST /api/hooks/<token>`. Empty/prefix-collision tokens
  rejected; disabled triggers still fail-closed 404. 3 regression tests added.

### Changed
- **Release hygiene (pre-publication scrub)** — internal planning docs sanitized:/n  repository topology, host-platform references and scenario-domain naming in
  `docs/MOVENTUM-PLAN.md` / `docs/OPEN-IDENTITY-PLAN.md`; superseded internal MVP draft
  (`docs/archive/`) removed from the tree (history retained in git). README/CLI unchanged.

### Added
- **Brand system** — full icon set (`assets/brand/`, 16→1024, `.ico`, SVG sources), dual-mode
  lockup (light/dark variants for README), and a 1280×640 social preview card. `moventum serve`
  now serves brand assets from a fixed allow-list (`/brand/icon.svg`, `/brand/icon-*.png`,
  `/brand/lockup*.svg`, `/favicon.ico`); the WebUI topbar shows the real mark (was a diamond
  placeholder) and the page sets favicon + apple-touch-icon.
- **Release-ready repo scaffolding** — MIT LICENSE, CONTRIBUTING, SECURITY policy, CI workflow
  (typecheck + tests), issue/PR templates, README overhaul with screenshot-driven docs.

## [0.2.0] - 2026-12-09

### Added
- **Official dewpoint adapter** (`src/tick/adapters/dewpoint/`) — subscribes to the dewpoint
  `/v1/chat` SSE stream (`id: <seq>` + `data: <JSON>` frames) and translates it into HostEvents
  for the TickSubscriber. First connect starts a new run (`{ messages }`) or resumes an existing
  one (`{ resumeRunId, lastEventId }`); the runId is captured from event envelopes, reconnects
  carry `Last-Event-ID` and resume with zero frame loss (server-side per-subscriber dedup);
  `[DONE]` ends the loop cleanly, 4xx stops fail-closed (no retry against a vanished run),
  network errors/5xx reconnect with exponential backoff. Injectable fetch/sleep for tests
  (mock SSE server: 6 cases incl. mid-stream drop → gap-fill).
- **HTTP strike sink implemented** (`src/strike/sinks.ts`) — `httpSink` now POSTs StrikeEvents
  to a receiver endpoint (fleet-console `POST /api/strike`, accepts single/JSONL), replacing the
  throw-skeleton. Failures throw → the reporter re-enqueues (5s cycle), so a down receiver never
  blocks or drops events. Paired with the new AgentForge `fleet-console` minimal receiver
  (independent repo, `POST /api/strike` + `GET /api/events`, optional bearer auth, JSONL store).
- **Webhook triggers (M-T2)** — arming generates a secret-token URL (`POST /api/hooks/whk-…`);
  the JSON body (≤1 MiB) becomes the instance's top-level inputs; unknown or disabled tokens are
  indistinguishable from no route (404); oversized bodies get 413.
- **File-watch triggers (M-T3)** — stat-fingerprint polling (never fs.watch), debounced (default
  500 ms), restart-safe baseline (a serve restart never replays old changes); a vanished path is
  itself a state change.
- **Per-node retry policy** — `retry: { maxAttempts, backoffMs, backoffMultiplier, retryOn }` on
  any node is now consumed by the engine: each attempt keeps its own execution record (full
  history), backoff waits between attempts (`backoffMs * multiplier^(attempt-1)`), `retryOn`
  keywords (substring, case-insensitive) filter which errors retry (empty = all). Without a
  policy, behavior is unchanged.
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
