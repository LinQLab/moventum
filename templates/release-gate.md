# Release gate with human sign-off (template)

A mid-flow approval: automation does the heavy lifting first (tests + build), then **stops in the middle** for a human sign-off, and only then records the release decision. This is the "machine does the work, human makes the call" shape.

## What it does

1. **test** — runs `npm test` (output captured in the drawer)
2. **build** — runs `npx tsc --noEmit` (type-gate); declared `dependsOn: test` so it never runs on a red suite
3. **signoff** — HITL stop: the reviewer reads the test/build outputs in the drawer and allows or denies
4. **announce** — logs the approval decision (permanent audit record)

## Why it is safe

- Both commands are read/build operations on your repo — the only side effect is the build output, and the approval sits *after* it, not before.
- Denying at `signoff` ends the run without publishing anything; the decision and its evidence stay in the audit trail.
- Non-idempotent shell nodes mean a crash mid-run asks for manual confirmation instead of blindly re-running tests.

## Edit before running

| Node | Param | Change to |
|------|-------|-----------|
| `test` / `build` | `command` | your test / type-gate commands |

Both nodes omit `cwd`, so they run in the directory where you started `moventum serve` — the project you gate is whichever repo you launched the engine from. Add an explicit `cwd` param if you prefer to pin one.

## Extension points

- **webhook trigger**: a CI system calls the webhook, the gate runs, your phone gets the approval notification.
- **branch**: on a failed suite, route to a log node and skip the approval entirely (fail fast, no human ping).
