# Daily backup (template)

A no-approval, fully automatic backup run — the shape every "scheduled housekeeping" workflow takes. Once cron triggers land (see `docs/design/triggers.md`), this template fires every night without anyone opening the UI.

## What it does

1. **prepare** — creates the backup folder (idempotent: safe to re-run)
2. **copy** — `robocopy /E` mirrors the source folder into the backup
3. **verify** — reads the backup back to prove it is readable
4. **record** — logs a completion line (visible in the audit trail)

## Edit before running

| Node | Param | Change to |
|------|-------|-----------|
| `copy` | `command` | your real source folder (and keep the target) |
| `verify` | `path` | a file that actually exists after copying (e.g. `C:/backups/moventum-demo/<known-file>`) |

## Failure behavior

- Any step fails → instance goes `error`; use **Retry from failure** in the drawer to resume at the failed node — completed steps are inherited, nothing runs twice.
- `copy` is a shell command (non-idempotent by default). If a crash leaves its outcome unknown, the engine refuses to auto-rerun and asks for manual confirmation instead — that is the fail-safe contract.

## Extension points

- **cron**: fire nightly (`0 2 * * *`) once triggers land.
- **approval**: add a `train.approval.hitl` node before `copy` if backups should be gated.
