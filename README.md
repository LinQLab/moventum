<p align="center"><img src="assets/brand/lockup.svg" alt="Moventum" width="420"></p>

# Moventum

**Moventum** — **local trusted automation engine**: dangerous operations go behind human approval, and every step stays on a replayable timeline. AgentForge portfolio member (nornpass / moventum / fleet-console / quality-layer). **Independent open-source product**: anyone, on their own machine, describes a flow in one JSON file — run shell, write files, pause for human approval, recover from power loss — every step auditable, side effects never duplicated.

## Quick Start (3 minutes, no code required)

```bash
# 0. Requires Node >= 22.18
node --version

# 1. Initialize (idempotent table creation, data lands in ~/.moventum/storage)
node src/cli/cli.ts init

# 2. Run a sample workflow (executes shell, writes a file, then blocks on human approval)
node src/cli/cli.ts run examples/release-with-approval.workflow.json
# ⏸ waiting for approval  release-with-approval-...
#    next: moventum approve <id> allow   (or deny)

# 3. Inspect the instance list and details
node src/cli/cli.ts list
node src/cli/cli.ts show <instanceId>

# 4. Resolve manually (new process; state is restored from SQLite and execution continues)
node src/cli/cli.ts approve <instanceId> allow
# ✓ success
```

## WebUI (browser interface, nothing to install)

```bash
node src/cli/cli.ts serve            # → http://127.0.0.1:7788
```

- **Timeline/Grid**: status overview cards (one-click filtering) + instance table (plain-language status, relative time, true duration, workflow display name, click-to-copy id) + node execution timeline drawer (auto-refreshes with polling); waiting instances get inline **Allow / Deny** buttons above the fold (approval reason shown right in the row); running instances get one-click **Cancel** (cooperative);
- **The machine finds you**: new waiting instances trigger a browser notification + title badge `(N waiting)` + soft chime (toggle in the header, preference persisted; permission requested on first interaction);
- **Code is the flow**: paste workflow JSON into `+ New Run` and execute directly (CodeMirror highlighting, **live lint** — JSON syntax errors marked inline, structural errors validated server-side and pointed at the offending node's line; two built-in examples, deep links `#example=approval` / `#example=hello` to prefill); recently run definitions load from a dropdown; **scenario templates** (`templates/`, also via `GET /api/templates`) ship ready-to-edit real workflows — daily backup, safe cleanup with approval, release gate — each with a doc explaining what to change;
- **Fail forward, never re-run side effects**: a failed instance can be **retried from the failed node** — the retry forks a new instance inheriting every completed step (the idempotency gate skips them, so side effects never run twice), the parent stays terminal for audit, and the failed node's params can be edited inline before resuming;
- **Every action responds**: start / approve / deny / cancel / recover / rerun give toast feedback; validation errors from `/api/run` land inline in the editor;
- **Audit trail (`#audit`)**: one cross-instance event timeline (newest first) — every finished/failed/waiting instance, every node execution, every approval decision with its reason; click a row to open that instance's drawer;
- **Triggers (`#triggers`)**: three kinds, all fired by `moventum serve` through the same engine path as manual runs (approvals, audit and retries all inherit); trigger events land in the audit trail too;
  - **cron** — timezone-aware (`0 9 * * *` @ `Asia/Shanghai` etc.); a schedule missed while serve was closed becomes a **debt banner** in the UI — *Run now* or *Dismiss*, never auto-replayed;
  - **webhook** — arming generates a secret token URL `POST /api/hooks/whk-…`; the JSON body (≤1 MiB) becomes the instance's top-level inputs; unknown or disabled tokens are indistinguishable from no route (404);
  - **file watch** — poll a file or directory via stat fingerprints (never fs.watch), debounced (default 500 ms); a serve restart records a baseline instead of replaying old changes; note: if the watched path does not exist yet at arm time, its first appearance counts as a change and fires;
- **Per-node retry policy**: declare `retry: { maxAttempts, backoffMs, backoffMultiplier, retryOn }` on any node — failed attempts each stay in the execution history, backoff waits between attempts, `retryOn` keywords (substring, case-insensitive) filter which errors retry (empty = all); with no policy, behavior is exactly as before;
- One-click **Recover** for crashed instances; active instances (waiting/running) are never pushed out of the list by old terminal ones; empty states / editor ship a built-in node-type cheat sheet (six built-in nodes); zero dependencies (node:http + vendored CodeMirror, see `src/serve/vendor/`), binds 127.0.0.1 only, works offline.

## CLI Commands

| Command | What it does |
|------|------|
| `moventum init` | Create tables (idempotent) |
| `moventum run <workflow.json>` | Import the definition and execute; prints the next command when blocked on approval |
| `moventum list [--limit N]` | Recent instances at a glance |
| `moventum show <instanceId>` | Instance details + node execution timeline |
| `moventum approve <id> <allow\|deny>` | Resolve HITL and resume execution |
| `moventum recover <id>` | Instance recovery after crash/kill (unresolved intents routed by the idempotent declaration) |
| `moventum cancel <id>` | Cooperative cancel: set canceled immediately; stops once the in-flight node completes (no half-applied side effects) |
| `moventum serve [--port N]` | Start the local WebUI (default 7788, binds 127.0.0.1 only) — this process also runs the trigger scheduler |
| `moventum triggers list` | List triggers (+ missed debts with a resolve hint) |
| `moventum triggers add <workflowId> --expr "0 9 * * *" [--tz Asia/Shanghai] [--inputs JSON]` | Arm a cron trigger (fired by `moventum serve`) |
| `moventum triggers add <workflowId> --kind webhook` | Arm a webhook trigger; prints its hook URL (body ≤1 MiB becomes instance inputs) |
| `moventum triggers add <workflowId> --kind file --path <p> [--debounceMs 500]` | Arm a file-watch trigger (stat-poll + debounce, restart-safe baseline) |
| `moventum triggers enable\|disable <id>` | Arm/disarm (enable re-arms the next due from now) |
| `moventum triggers show <id>` | Trigger detail + recent runs |
| `moventum triggers remove <id>` | Delete a trigger |
| `moventum triggers dismiss <runId>` | Dismiss one missed-run debt |

## Portable build (Windows, unzip and run)

```bash
node scripts/build-portable.mjs   # produces dist/moventum-portable-<version>.zip
```

- **Bundled Node runtime** (win-x64): the target machine needs **no preinstalled environment at all**, unzip and run
- `START-HERE.cmd` double-click → starts the WebUI and opens a browser automatically; data lands in the package's `data/`
- `moventum.cmd` / `moventum.ps1` are CLI launchers (using the package's data directory too)
- Delete the folder to uninstall: no registry, no services, nothing written outside the package

## Built-in nodes (out of the box)

| Node type | params | Behavior |
|----------|--------|------|
| `train.action.readFile` | `{ path }` | Read a file → `{ content, size }` |
| `train.action.writeFile` | `{ path, content }` | Write a file → `{ path, bytes }` (covered by the default gate) |
| `train.action.runShell` | `{ command, cwd?, timeoutMs? }` | Run a shell command; **non-zero exit = node failure** |
| `train.action.wait` | `{ ms }` | Wait (capped at 5 minutes) |
| `train.action.log` | `{ message }` | Log to stderr |
| `train.approval.hitl` | `{ reason }` | **Human approval interception**: instance → waiting, until the `approve` command or a host resolution |

## Brand chain (directory names are the brands)

| Module | Directory | Responsibility |
|------|------|------|
| **Train** | `src/train/` | Workflow definition DSL (JSON/TS + fail-closed validator) |
| **Escapement** | `src/escapement/` | Execution engine (8-state machine + HITL + checkpoint recovery + idempotent replay) |
| **Barrel** | `src/barrel/` | SQLite persistence layer (`node:sqlite`, zero native dependencies) |
| **Regulator** | `src/regulator/` | Pluggable gates (fail-closed; official provider: nornpass) |
| **Strike** | `src/strike/` | Instance-level event reporting (queued; failures retry without blocking the engine) |
| **Tick** | `src/tick/` | Event source adaptation layer (`adapters/` holds official adapters) |
| **Tempo** | `src/tempo/` | Trigger scheduler (tz-aware cron + missed-debt ledger, lives inside serve) |
| **Nodes** | `src/nodes/` | Built-in node pack (the six in the table above; hosts can replace all of them) |
| **CLI** | `src/cli/` | Six commands (including serve); run the whole flow with no code |
| **Serve** | `src/serve/` | WebUI (zero-dependency single-file HTML, default 127.0.0.1:7788) |

## Embedding as a library (host integration)

```js
import { initBarrel } from "moventum/src/barrel/repository.ts";
import { MoventumEngine, registerHandler } from "moventum/src/escapement/engine.ts";

const engine = new MoventumEngine(initBarrel(), {
  gate: myGateProvider,    // optional: gate (fail-closed)
  strike: myEmitter,       // optional: instance event reporting
});
registerHandler("my.action.custom", async (node, ctx) => ({ ... })); // custom node
```

- The engine only knows contracts: node handlers, the `GateProvider` gate, the `HostEvent` envelope — host/platform differences all live at the boundary layer;
- `src/tick/adapters/` holds official adapters (first: the dewpoint protocol — implemented, see `adapters/dewpoint/`); other platforms implement their own against the contract.

## Positioning statement

Moventum is an independent open-source product (AgentForge portfolio member), **not an appendage of any host product**. The product narrative is vertical: **local trusted automation** (approval for dangerous operations + replayable audit). Engine capabilities stay generic, but we do not call it a "generic workflow engine" — that is n8n/Windmill's battlefield.

**Architecture discipline (non-negotiable)**:
- **The single entry point for state transitions is Escapement commands** (run/resume/recover + transfer()). Tick only adapts inputs and records (producing TickEvents); no host bridge may bypass the engine and mutate instance state directly — two parallel implementations always drift.
- **All external integrations are pluggable providers, not dependencies**: dewpoint (reference event dictionary), nornpass (one official gate provider), fleet-console (future sink) — core acceptance only uses a fake provider + CLI; lacking any of them, the product still works.
- **Side-effect idempotency**: an intent record (write-ahead intent) is written before node execution and settled in place to a terminal status afterwards; at crash recovery, unresolved intents are routed by the `idempotent` declaration — non-idempotent never auto-reruns (INTENT_UNRESOLVED goes to a human), idempotent auto-resumes.

Data is local-first (`~/.moventum/storage/moventum.sqlite`; tests isolate via `MOVENTUM_DATA_DIR`), works offline, and never touches cloud multi-tenancy.

## Commands

```bash
npm test          # full test suite (node:test, zero dependencies)
npm run typecheck # tsc --noEmit
npm pack          # standalone distribution smoke test
```

## Documentation

- `docs/MOVENTUM-PLAN.md` — detailed plan (single source of truth)
- `docs/OPEN-IDENTITY-PLAN.md` — open-source identity notes
- `examples/` — runnable workflow examples
