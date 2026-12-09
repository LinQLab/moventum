# Known limitations (v0.2.0, pre-1.0)

Moventum is a young, local-first engine. This list is the honest boundary of what 0.2.0
does *not* claim. If something here is a dealbreaker for your use case, please open an
issue — that's exactly the signal that drives 1.0.

## Scope

- **One machine, one operator.** State lives in a single SQLite file
  (`~/.moventum/storage`, or `MOVENTUM_DATA_DIR`). No team sharing, no multi-machine
  sync, no multi-user access control. The WebUI binds `127.0.0.1` by design.
- **Authoring is code-first (JSON).** The WebUI `+ New Run` editor is a JSON editor with
  live lint, not a visual canvas. Drag-and-drop flow design is an explicit non-goal.
- **Built-in nodes are a small pack** (readFile / writeFile / runShell / wait / log /
  approval.hitl). Anything else is a host-registered handler — register your own.
- **Gate providers are pluggable, not bundled.** The engine only knows the
  `GateProvider` contract; a default gate covers `writeFile`. There is no hosted service
  and no account anywhere.

## Triggers

- **Only three trigger kinds** (cron / webhook / file watch). No queue, email or chat
  channel triggers yet.
- **File watch is stat-polling, not instant.** A change is detected at the poll interval;
  `--debounceMs` adds deliberate batching. It is restart-safe (baseline on restart), but
  sub-second latency is not its job.
- **A missed cron schedule becomes a debt, never an auto-replay.** If `serve` was closed
  when a schedule came due, the UI shows a banner — *Run now* or *Dismiss*. Unattended
  catch-up is deliberately not implemented.
- **Webhook bodies ≤ 1 MiB** become the instance's top-level inputs; larger gets 413.

## Recovery & safety

- **Unresolved non-idempotent intents stop at a human** (`INTENT_UNRESOLVED`); the engine
  will not guess whether a side effect already happened. This is the core promise — it is
  also why some crashes require you to look at the instance.
- **Cooperative cancel** stops at node boundaries: an in-flight node finishes first. A
  process `kill -9` mid-node relies on the intent ledger at next start.
- **`runShell` executes commands with your privileges**, on your machine, on purpose.
  The safety boundary is the approval gate — keep `train.action.runShell` behind a
  `train.approval.hitl` node unless the command is provably inert.

## Distribution

- **The bundled portable package is Windows x64 only** (bundled Node runtime, unzip and
  run). On macOS/Linux run from source with Node ≥ 22.18.
- **Templates are Windows-shell flavored** (PowerShell/cmd in `runShell` nodes); other
  platforms can run the same workflows via `moventum run` with the shell adjusted.
- **No installer/registry/service.** Portable = unzip, run, delete. This is a feature.

## Process

- **Schema may evolve between 0.x releases.** Breaking storage changes are announced in
  the CHANGELOG with the release, not silently.
- **CLI output and WebUI copy are English-only** for now.

If a limitation here bites you, that's a bug in our assumptions — tell us.