<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/lockup-dark.svg">
    <img src="assets/brand/lockup.svg" alt="Moventum" width="560">
  </picture>
</p>

<p align="center">
  <strong>Local trusted automation.</strong><br>
  Dangerous operations wait for your approval. Every step stays on a replayable timeline.
</p>

<p align="center">
  <a href="https://github.com/LinQLab/moventum/actions/workflows/ci.yml"><img src="https://github.com/LinQLab/moventum/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-13211F?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.18-2f6f4f?style=flat-square" alt="Node >= 22.18">
  <img src="https://img.shields.io/badge/platform-windows%20%7C%20macos%20%7C%20linux-2f6f4f?style=flat-square" alt="platform">
  <img src="https://img.shields.io/badge/dependencies-zero-13211F?style=flat-square" alt="zero dependencies">
  <img src="https://img.shields.io/badge/cloud-never-C9A227?style=flat-square" alt="no cloud">
</p>

<p align="center">
  <a href="#-quick-start">Quick start</a> ·
  <a href="#-the-safety-model">Safety model</a> ·
  <a href="#-webui">WebUI</a> ·
  <a href="#-triggers">Triggers</a> ·
  <a href="#-cli">CLI</a> ·
  <a href="#-embed-as-a-library">Embed</a>
</p>

---

Moventum runs on **your machine**, described in **one JSON file**: run shell commands, write files,
wait for a human to approve the risky part, recover from a power loss — with every step auditable
and side effects **never duplicated**. No cloud, no account, no daemon; SQLite is the only state.

<p align="center">
  <img src="assets/screens/home.png" alt="Moventum WebUI — approval-first instance list" width="100%">
</p>

## ✦ Why Moventum

| The usual pain | Moventum's answer |
|---|---|
| Automation scripts that delete/move/publish *before anyone looks* | `train.approval.hitl` node pauses the run; **Allow / Deny** from the WebUI or CLI, with the reason attached to the decision |
| A crash mid-run: did step 3 already happen? | Write-ahead **intent ledger** in SQLite; on recovery, unresolved intents route by the node's `idempotent` declaration — non-idempotent work goes to a human, never auto-reruns |
| Cron job missed while the machine was off | Missed schedules become visible **debts** — *Run now* or *Dismiss* — never silently auto-replayed |
| "It worked yesterday, what changed?" | Every instance keeps a per-node execution timeline; every approval, retry and trigger firing lands in one cross-instance **audit trail** |
| Tools that need a server, an account, or the internet | Zero runtime dependencies, binds `127.0.0.1`, works fully offline, data in `~/.moventum/storage` |

## ⚡ Quick start

```bash
# 0. Requires Node >= 22.18
node --version

# 1. Initialize (idempotent; data lands in ~/.moventum/storage)
node src/cli/cli.ts init

# 2. Run a sample workflow — executes shell, writes a file, then blocks on human approval
node src/cli/cli.ts run examples/release-with-approval.workflow.json
# ⏸ waiting for approval  release-with-approval-...
#    next: moventum approve <id> allow   (or deny)

# 3. Inspect instances
node src/cli/cli.ts list
node src/cli/cli.ts show <instanceId>

# 4. Resolve (new process is fine — state restores from SQLite and execution continues)
node src/cli/cli.ts approve <instanceId> allow
# ✓ success
```

Or open the WebUI — nothing to install:

```bash
node src/cli/cli.ts serve            # → http://127.0.0.1:7788
```

### The approval moment

Waiting instances surface the exact context a human needs — what will run, what it affects,
why it paused — then one click resumes or kills the flow:

<p align="center">
  <img src="assets/screens/approval.png" alt="Approval drawer — review, then Allow or Deny" width="100%">
</p>

## 🛡 The safety model

Three rules, enforced by the engine, not by discipline:

1. **Fail closed.** When the engine is unsure, it stops and waits for a human. Gates are
   pluggable (`GateProvider`), and the default gate covers dangerous built-ins like
   `writeFile`. No route to "just proceed" on ambiguity.
2. **Side effects never duplicate.** An intent record is written *before* node execution and
   settled afterwards. Crash recovery routes unresolved intents by the node's `idempotent`
   declaration: idempotent work auto-resumes; non-idempotent work raises `INTENT_UNRESOLVED`
   to a human. Retrying a failed instance forks a new run that inherits every completed step —
   the idempotency gate skips them, so effects never run twice.
3. **Replay is always a human decision.** Missed cron schedules become debts; recovery from
   kill/power-loss goes through `recover`; nothing re-executes on its own.

## 🖥 WebUI

`moventum serve` → `http://127.0.0.1:7788` (zero-dependency single-file UI, vendored CodeMirror).

- **Approval-first list** — waiting instances get inline **Allow / Deny** with the approval
  reason above the fold; running instances get cooperative **Cancel**; failed instances get
  one-click **Recover** and retry-from-failed-node (inheriting completed steps).
- **The machine finds you** — browser notification + title badge `(N waiting)` + chime when a
  run needs you (toggle in the header, preference persisted).
- **Code is the flow** — paste workflow JSON into `+ New Run` with CodeMirror highlighting and
  **live lint** (syntax inline, structural errors pointed at the offending node's line);
  scenario templates ship ready-to-edit: `daily-backup`, `safe-cleanup` (with approval),
  `release-gate` — each with a doc explaining what to change.
- **Audit trail** — one cross-instance event timeline: every finished/failed/waiting instance,
  every node execution, every approval decision with its reason. Click a row to open its drawer.
- **Every action responds** — toasts for start/approve/deny/cancel/recover/rerun; API validation
  errors land inline in the editor.

## ⏱ Triggers

Three trigger kinds, all fired by `moventum serve` through the **same engine path as manual
runs** — approvals, audit and retries all inherit. Trigger events land in the audit trail too.

<p align="center">
  <img src="assets/screens/triggers.png" alt="Triggers page — cron, webhook and file watch" width="100%">
</p>

| Kind | Behavior |
|---|---|
| **cron** | Timezone-aware (`0 9 * * *` @ `Asia/Shanghai`); a schedule missed while serve was closed becomes a **debt banner** — *Run now* or *Dismiss*, never auto-replayed |
| **webhook** | Arming generates a secret-token URL (`POST /api/hooks/whk-…`); the JSON body (≤ 1 MiB) becomes the instance's top-level inputs; unknown/disabled tokens are indistinguishable from no route (404) |
| **file watch** | stat-fingerprint polling (never `fs.watch`), debounced (default 500 ms); a serve restart records a baseline instead of replaying old changes |

Per-node **retry policy**: `retry: { maxAttempts, backoffMs, backoffMultiplier, retryOn }` on any
node — failed attempts stay in history, backoff waits between attempts, `retryOn` keywords filter
which errors retry.

## ⌨ CLI

| Command | What it does |
|------|------|
| `moventum init` | Create tables (idempotent) |
| `moventum run <workflow.json>` | Import the definition and execute; prints the next command when blocked on approval |
| `moventum list [--limit N]` | Recent instances at a glance |
| `moventum show <instanceId>` | Instance details + node execution timeline |
| `moventum approve <id> <allow\|deny>` | Resolve HITL and resume execution |
| `moventum recover <id>` | Recovery after crash/kill (unresolved intents routed by the idempotent declaration) |
| `moventum cancel <id>` | Cooperative cancel: stops once the in-flight node completes — no half-applied side effects |
| `moventum serve [--port N]` | Local WebUI (default 7788, binds 127.0.0.1 only) + trigger scheduler |
| `moventum triggers list` | List triggers (+ missed debts with a resolve hint) |
| `moventum triggers add <workflowId> --expr "0 9 * * *" [--tz ...] [--inputs JSON]` | Arm a cron trigger |
| `moventum triggers add <workflowId> --kind webhook` | Arm a webhook trigger; prints its hook URL |
| `moventum triggers add <workflowId> --kind file --path <p> [--debounceMs 500]` | Arm a file-watch trigger |
| `moventum triggers enable\|disable\|show\|remove <id>` | Arm/disarm, inspect, delete |
| `moventum triggers dismiss <runId>` | Dismiss one missed-run debt |

## 📦 Portable build (Windows, unzip and run)

```bash
node scripts/build-portable.mjs   # → dist/moventum-portable-<version>.zip
```

Bundled Node runtime (win-x64): the target machine needs **nothing preinstalled**.
`START-HERE.cmd` starts the WebUI and opens a browser; data stays in the package's `data/`;
delete the folder to uninstall — no registry, no services, nothing written outside the package.

## 🧩 Built-in nodes

| Node type | params | Behavior |
|----------|--------|------|
| `train.action.readFile` | `{ path }` | Read a file → `{ content, size }` |
| `train.action.writeFile` | `{ path, content }` | Write a file → `{ path, bytes }` (covered by the default gate) |
| `train.action.runShell` | `{ command, cwd?, timeoutMs? }` | Run a shell command; **non-zero exit = node failure** |
| `train.action.wait` | `{ ms }` | Wait (capped at 5 minutes) |
| `train.action.log` | `{ message }` | Log to stderr |
| `train.approval.hitl` | `{ reason }` | **Human approval gate**: instance → waiting, until `approve` or a host resolution |

Hosts can replace the whole pack via `registerHandler`.

## 🏗 Brand chain (directory names are the brands)

| Module | Directory | Responsibility |
|------|------|------|
| **Train** | `src/train/` | Workflow definition DSL (JSON/TS + fail-closed validator) |
| **Escapement** | `src/escapement/` | Execution engine (8-state machine + HITL + checkpoint recovery + idempotent replay) |
| **Barrel** | `src/barrel/` | SQLite persistence (`node:sqlite`, zero native dependencies) |
| **Regulator** | `src/regulator/` | Pluggable gates (fail-closed; official provider: nornpass) |
| **Strike** | `src/strike/` | Instance-level event reporting (queued; failures retry without blocking the engine) |
| **Tick** | `src/tick/` | Event source adaptation (`adapters/` holds official adapters) |
| **Tempo** | `src/tempo/` | Trigger scheduler (tz-aware cron + missed-debt ledger, lives inside serve) |
| **Nodes** | `src/nodes/` | Built-in node pack |
| **CLI** | `src/cli/` | Every command above; run the whole flow with no code |
| **Serve** | `src/serve/` | WebUI (zero-dependency single-file HTML) |

## 🔌 Embed as a library

```js
import { initBarrel } from "moventum/src/barrel/repository.ts";
import { MoventumEngine, registerHandler } from "moventum/src/escapement/engine.ts";

const engine = new MoventumEngine(initBarrel(), {
  gate: myGateProvider,    // optional: gate (fail-closed)
  strike: myEmitter,       // optional: instance event reporting
});
registerHandler("my.action.custom", async (node, ctx) => ({ ... })); // custom node
```

The engine only knows contracts: node handlers, the `GateProvider` gate, the `HostEvent`
envelope — host/platform differences all live at the boundary layer. `src/tick/adapters/`
holds official adapters (first: the **dewpoint** protocol — SSE frames → HostEvents with
`Last-Event-ID` resume and zero frame loss); other platforms implement their own.

**Architecture discipline (non-negotiable):**
- The single entry point for state transitions is **Escapement commands** — no host bridge
  bypasses the engine to mutate instance state directly (two parallel implementations always drift).
- All external integrations are **pluggable providers, not dependencies**: dewpoint (reference
  event dictionary), nornpass (one official gate provider), fleet-console (strike sink) —
  lacking any of them, the product still works.
- Data is local-first (`~/.moventum/storage/moventum.sqlite`), offline-capable, never cloud.

## 🗺 Positioning

Moventum is an independent open-source product (AgentForge portfolio: nornpass / moventum /
fleet-console / quality-layer), **not an appendage of any host product**. The narrative is
vertical — **local trusted automation** — not "generic workflow engine"; that battlefield
belongs to n8n/Windmill.

## 📚 Documentation

- [`docs/MOVENTUM-PLAN.md`](docs/MOVENTUM-PLAN.md) — detailed plan (single source of truth)
- [`KNOWN-LIMITATIONS.md`](KNOWN-LIMITATIONS.md) — what this version does **not** claim (read first)
- [`CHANGELOG.md`](CHANGELOG.md) — notable changes per release
- [`examples/`](examples/) — runnable workflows · [`templates/`](templates/) — scenario templates
- Contributing: [`CONTRIBUTING.md`](CONTRIBUTING.md) · Security: [`SECURITY.md`](SECURITY.md)

---

<p align="center">
  <sub>Built to be trusted with the jobs you can't watch. MIT licensed.</sub>
</p>
