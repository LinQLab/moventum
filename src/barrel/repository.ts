/**
 * Moventum Barrel — SQLite persistence layer.
 *
 * Reuses openDatabase from src/barrel/sqlite.ts (node:sqlite + WAL + MOVENTUM_DATA_DIR).
 * This module executes schema.sql to create tables and provides CRUD interfaces.
 */

import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, run, get, all } from "./sqlite.ts";

type DB = ReturnType<typeof openDatabase>;

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Schema ───────────────────────────────────────────────
export function initBarrel(): DB {
  const db = openDatabase("moventum.sqlite");
  const schemaPath = join(__dirname, "schema.sql");
  const schema = readFileSync(schemaPath, "utf-8");
  db.exec(schema);
  ensureColumn(db, "triggers", "state", "TEXT"); // pre-0.2.0 databases lack the file-watch state column
  return db;
}

/** Idempotent lightweight migration: add a column if the table predates it (CREATE IF NOT EXISTS won't). */
function ensureColumn(db: DB, table: string, column: string, ddlType: string): void {
  const cols = all(db, `PRAGMA table_info(${table})`) as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    run(db, `ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`);
  }
}

// ── Workflow definitions ─────────────────────────────────
export function insertDefinition(
  db: DB,
  def: { id: string; name: string; description?: string; version?: string; definition: string },
) {
  run(
    db,
    `INSERT INTO workflow_definitions (id, name, description, version, definition)
     VALUES (?, ?, ?, ?, ?)`,
    [def.id, def.name, def.description ?? null, def.version ?? "1.0.0", def.definition],
  );
}

export function getDefinition(db: DB, id: string) {
  return get(db, "SELECT * FROM workflow_definitions WHERE id = ?", [id]);
}

/** List definitions (CLI run uses idempotent upsert import, no pre-check needed). */
export function listDefinitions(db: DB) {
  return all(db, "SELECT * FROM workflow_definitions ORDER BY created_at DESC");
}

/** Idempotent definition import: same id overwrites (CLI run scenario). */
export function upsertDefinition(
  db: DB,
  def: { id: string; name: string; description?: string; version?: string; definition: string },
) {
  run(
    db,
    `INSERT INTO workflow_definitions (id, name, description, version, definition)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       description = excluded.description,
       version = excluded.version,
       definition = excluded.definition,
       updated_at = datetime('now')`,
    [def.id, def.name, def.description ?? null, def.version ?? "1.0.0", def.definition],
  );
}

// ── Workflow instances ───────────────────────────────────
export function insertInstance(
  db: DB,
  instance: {
    id: string;
    workflow_id: string;
    status?: string;
    current_node_id?: string;
    inputs?: string;
    trace_id?: string;
  },
) {
  run(
    db,
    `INSERT INTO workflow_instances (id, workflow_id, status, current_node_id, inputs, trace_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      instance.id,
      instance.workflow_id,
      instance.status ?? "new",
      instance.current_node_id ?? null,
      instance.inputs ?? "{}",
      instance.trace_id ?? null,
    ],
  );
}

export function getInstance(db: DB, id: string) {
  return get(db, "SELECT * FROM workflow_instances WHERE id = ?", [id]);
}

/** List instances (CLI list: newest first). */
export function listInstances(db: DB, limit = 20) {
  return all(
    db,
    "SELECT * FROM workflow_instances ORDER BY started_at DESC, id DESC LIMIT ?",
    [limit],
  );
}

/** List instances with workflow display name (WebUI grid, read-only join bypassing the engine). */
export function listInstancesWithWorkflowName(db: DB, limit = 20) {
  return all(
    db,
    `SELECT i.*, d.name AS workflow_name
     FROM workflow_instances i
     LEFT JOIN workflow_definitions d ON d.id = i.workflow_id
     ORDER BY i.started_at DESC, i.id DESC LIMIT ?`,
    [limit],
  );
}

/**
 * List all active instances (non-terminal) with workflow display name.
 *
 * WebUI dashboard: active instances (waiting/running etc.) must never be pushed out of view by old
 * terminal instances; merged and deduped server-side with listInstancesWithWorkflowName (recent terminal).
 */
export function listActiveInstancesWithWorkflowName(db: DB, limit = 500) {
  return all(
    db,
    `SELECT i.*, d.name AS workflow_name
     FROM workflow_instances i
     LEFT JOIN workflow_definitions d ON d.id = i.workflow_id
     WHERE i.status IN ('new', 'running', 'waiting', 'unknown', 'crashed')
     ORDER BY i.started_at DESC, i.id DESC LIMIT ?`,
    [limit],
  );
}

export function updateInstanceStatus(
  db: DB,
  id: string,
  status: string,
  currentNodeId?: string,
) {
  // Terminal settle: also stamps finished_at (idempotent, harmless to rewrite)
  const TERMINAL = new Set(["success", "error", "crashed", "canceled"]);
  if (TERMINAL.has(status)) {
    if (currentNodeId !== undefined) {
      run(db, "UPDATE workflow_instances SET status = ?, current_node_id = ?, finished_at = datetime('now') WHERE id = ?", [
        status,
        currentNodeId,
        id,
      ]);
    } else {
      run(db, "UPDATE workflow_instances SET status = ?, finished_at = datetime('now') WHERE id = ?", [status, id]);
    }
    return;
  }
  // Non-terminal writes: must never resurrect an already-terminal instance (terminal stickiness).
  // Example: after cooperative cancel sets the instance to canceled, a running write-back from the
  // run loop after a node completes must be blocked — otherwise the cancel is overwritten, the instance "revives" and runs to success, violating the state machine table.
  const GUARD = "status NOT IN ('success', 'error', 'canceled')";
  if (currentNodeId !== undefined) {
    run(db, `UPDATE workflow_instances SET status = ?, current_node_id = ? WHERE id = ? AND ${GUARD}`, [
      status,
      currentNodeId,
      id,
    ]);
  } else {
    run(db, `UPDATE workflow_instances SET status = ? WHERE id = ? AND ${GUARD}`, [status, id]);
  }
}

// ── Node executions (idempotent) ─────────────────────────
export function insertNodeExecution(
  db: DB,
  exec: {
    id: string;
    instance_id: string;
    node_id: string;
    node_type: string;
    status: string;
    input?: string;
    output?: string;
    duration_ms?: number;
    attempt?: number;
  },
) {
  run(
    db,
    `INSERT INTO node_executions (id, instance_id, node_id, node_type, status, input, output, duration_ms, attempt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      exec.id,
      exec.instance_id,
      exec.node_id,
      exec.node_type,
      exec.status,
      exec.input ?? "{}",
      exec.output ?? "{}",
      exec.duration_ms ?? 0,
      exec.attempt ?? 1,
    ],
  );
}

export function getNodeExecutions(db: DB, instanceId: string) {
  return all(db, "SELECT * FROM node_executions WHERE instance_id = ? ORDER BY timestamp", [
    instanceId,
  ]);
}

/**
 * Copy terminal node executions (success/skipped, never started/error) from one
 * instance to another, rewriting the idempotency key for the target instance.
 *
 * Used by retry-from-failure: the fork inherits the parent's completed work so the
 * idempotency gate skips those nodes (side effects never run twice), while the
 * failed node (and anything after it) re-executes fresh.
 */
export function copyTerminalExecutions(db: DB, fromInstanceId: string, toInstanceId: string): number {
  const result = run(
    db,
    `INSERT INTO node_executions (id, instance_id, node_id, node_type, status, input, output, duration_ms, attempt, timestamp)
     SELECT ?2 || ':' || node_id || ':a' || attempt, ?2, node_id, node_type, status, input, output, duration_ms, attempt, timestamp
     FROM node_executions
     WHERE instance_id = ?1 AND status IN ('success', 'skipped')`,
    [fromInstanceId, toInstanceId],
  );
  return Number(result?.changes ?? 0);
}

/** Most recent failed node of an instance (retry resume point), or null when none. */
export function findLastErrorNodeId(db: DB, instanceId: string): string | null {
  const row = get(
    db,
    "SELECT node_id FROM node_executions WHERE instance_id = ? AND status = 'error' ORDER BY timestamp DESC LIMIT 1",
    [instanceId],
  );
  return row ? (row.node_id as string) : null;
}

/**
 * Global audit trail: one merged, most-recent-first event stream across all instances.
 *
 * Three sources share one shape — instance milestones (creation/terminal via started_at and
 * status), node executions, and approval decisions. ts is the ISO-ish SQLite datetime string
 * used across the Barrel; ordering is string-compared (uniform format, so lexicographic = chronological).
 */
export function listEvents(db: DB, limit = 100) {
  return all(
    db,
    `SELECT ts, kind, instance_id, workflow_id, status, node_id, detail FROM (
       SELECT wi.started_at AS ts, 'instance' AS kind, wi.id AS instance_id, wi.workflow_id,
              wi.status, NULL AS node_id, NULL AS detail
       FROM workflow_instances wi
       UNION ALL
       SELECT ne.timestamp AS ts, 'node' AS kind, ne.instance_id, wi.workflow_id,
              ne.status, ne.node_id, ne.node_type AS detail
       FROM node_executions ne
       JOIN workflow_instances wi ON wi.id = ne.instance_id
       UNION ALL
       SELECT COALESCE(a.decided_at, a.created_at) AS ts, 'approval' AS kind, a.instance_id, wi.workflow_id,
              a.decision AS status, a.node_id, substr(a.reason, 1, 160) AS detail
       FROM approvals a
       JOIN workflow_instances wi ON wi.id = a.instance_id
       UNION ALL
       SELECT tr.ts, 'trigger' AS kind, tr.instance_id, tr.workflow_id,
              tr.status, tr.trigger_id AS node_id, tr.detail
       FROM trigger_runs tr
     )
     WHERE ts IS NOT NULL
     ORDER BY ts DESC, kind ASC
     LIMIT ?`,
    [limit],
  );
}

// ── Execution intent (write-ahead): core defense against duplicated side effects ──
// Before executing a node, write a status='started' intent record (stable execId; same attempt reuses the same record),
// then UPDATE it in place to a terminal status. At crash recovery: started without terminal = side-effect outcome unknown.

/** Stable execution ID: same instance + node + attempt always maps to the same record. */
export function nodeExecutionId(instanceId: string, nodeId: string, attempt: number): string {
  return `${instanceId}:${nodeId}:a${attempt}`;
}

export function getNodeExecution(db: DB, id: string) {
  return get(db, "SELECT * FROM node_executions WHERE id = ?", [id]);
}

/** Write pre-execution intent (status='started'). Existing id throws UNIQUE — engine decides reuse or error. */
export function insertNodeIntent(
  db: DB,
  intent: {
    id: string;
    instance_id: string;
    node_id: string;
    node_type: string;
    input?: string;
    attempt?: number;
  },
) {
  run(
    db,
    `INSERT INTO node_executions (id, instance_id, node_id, node_type, status, input, output, duration_ms, attempt)
     VALUES (?, ?, ?, ?, 'started', ?, '{}', 0, ?)`,
    [
      intent.id,
      intent.instance_id,
      intent.node_id,
      intent.node_type,
      intent.input ?? "{}",
      intent.attempt ?? 1,
    ],
  );
}

/** Intent settle: UPDATE in place to terminal status (success/error/skipped). */
export function resolveNodeIntent(
  db: DB,
  id: string,
  status: "success" | "error" | "skipped",
  output: string,
  durationMs: number,
) {
  run(db, "UPDATE node_executions SET status = ?, output = ?, duration_ms = ? WHERE id = ?", [
    status,
    output,
    durationMs,
    id,
  ]);
}

/** Unresolved intent: started without terminal = crash residue, side-effect outcome unknown. */
export function findUnresolvedIntents(db: DB, instanceId: string) {
  return all(db, "SELECT * FROM node_executions WHERE instance_id = ? AND status = 'started'", [
    instanceId,
  ]);
}

// ── Approval records ─────────────────────────────────────
export function insertApproval(
  db: DB,
  approval: {
    id: string;
    instance_id: string;
    node_id: string;
    decision?: string;
    decided_by?: string;
    reason?: string;
  },
) {
  run(
    db,
    `INSERT INTO approvals (id, instance_id, node_id, decision, decided_by, reason)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      approval.id,
      approval.instance_id,
      approval.node_id,
      approval.decision ?? "pending",
      approval.decided_by ?? null,
      approval.reason ?? null,
    ],
  );
}

export function getApproval(db: DB, instanceId: string) {
  return get(
    db,
    "SELECT * FROM approvals WHERE instance_id = ? ORDER BY created_at DESC LIMIT 1",
    [instanceId],
  );
}

// ── Triggers (M-T1: cron) ────────────────────────────────
/** Trigger id convention follows instance ids: <prefix>-<ts>-<rand>. */
export function newTriggerId(): string {
  return `trg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function newTriggerRunId(): string {
  return `trun-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function insertTrigger(
  db: DB,
  trigger: {
    id: string;
    kind: string;
    workflow_id: string;
    spec: string;
    enabled?: number;
    inputs?: string | null;
    next_due_at?: string;
  },
) {
  run(
    db,
    `INSERT INTO triggers (id, kind, workflow_id, spec, enabled, inputs, next_due_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      trigger.id,
      trigger.kind,
      trigger.workflow_id,
      trigger.spec,
      trigger.enabled ?? 1,
      trigger.inputs ?? null,
      trigger.next_due_at ?? null,
    ],
  );
}

export function listTriggers(db: DB) {
  return all(db, "SELECT * FROM triggers ORDER BY created_at DESC, id DESC");
}

export function getTrigger(db: DB, id: string) {
  return get(db, "SELECT * FROM triggers WHERE id = ?", [id]);
}

export function listEnabledTriggers(db: DB) {
  return all(db, "SELECT * FROM triggers WHERE enabled = 1 ORDER BY id");
}

export function deleteTrigger(db: DB, id: string) {
  return run(db, "DELETE FROM triggers WHERE id = ?", [id]);
}

export function setTriggerEnabled(db: DB, id: string, enabled: boolean) {
  return run(db, "UPDATE triggers SET enabled = ? WHERE id = ?", [enabled ? 1 : 0, id]);
}

/** Advance the schedule after a fire/miss bookkeeping (both columns optional). */
export function updateTriggerSchedule(
  db: DB,
  id: string,
  stamps: { last_fired_at?: string; next_due_at?: string | null },
) {
  const sets: string[] = [];
  const args: Array<string | null> = [];
  if (stamps.last_fired_at !== undefined) { sets.push("last_fired_at = ?"); args.push(stamps.last_fired_at); }
  if (stamps.next_due_at !== undefined) { sets.push("next_due_at = ?"); args.push(stamps.next_due_at); }
  if (sets.length === 0) return;
  args.push(id);
  run(db, `UPDATE triggers SET ${sets.join(", ")} WHERE id = ?`, args);
}

/** Webhook lookup for POST /api/hooks/<token> — token match, enabled only (fail-closed 404 otherwise).
 *  Compares in constant time (timingSafeEqual) so an armed token can't be
 *  discovered byte-by-byte through response-latency differences. */
export function findEnabledWebhookTriggerByToken(db: DB, token: string) {
  const rows = all(db, "SELECT * FROM triggers WHERE kind = 'webhook' AND enabled = 1");
  const probe = Buffer.from(String(token), "utf8");
  return rows.find((r) => {
    try {
      const t = (JSON.parse(String(r.spec)) as { token?: string }).token;
      if (!t || typeof t !== "string" || t.length !== token.length) return false;
      return timingSafeEqual(Buffer.from(t, "utf8"), probe);
    } catch { return false; }
  });
}

/** Persist scheduler-private state (file-watch fingerprint / debounce bookkeeping). */
export function updateTriggerState(db: DB, id: string, state: unknown) {
  run(db, "UPDATE triggers SET state = ? WHERE id = ?", [JSON.stringify(state), id]);
}

export function insertTriggerRun(
  db: DB,
  runRec: {
    id: string;
    trigger_id: string;
    workflow_id: string;
    status: "fired" | "missed" | "error";
    detail?: string;
    instance_id?: string;
  },
) {
  run(
    db,
    `INSERT INTO trigger_runs (id, trigger_id, workflow_id, status, detail, instance_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      runRec.id,
      runRec.trigger_id,
      runRec.workflow_id,
      runRec.status,
      runRec.detail ?? null,
      runRec.instance_id ?? null,
    ],
  );
}

/** Undismissed missed runs (WebUI debt banner / CLI triggers list marker). */
export function listOpenMissedRuns(db: DB) {
  return all(db, "SELECT * FROM trigger_runs WHERE status = 'missed' AND dismissed = 0 ORDER BY ts DESC");
}

export function dismissTriggerRun(db: DB, id: string) {
  return run(db, "UPDATE trigger_runs SET dismissed = 1 WHERE id = ?", [id]);
}

/** All runs of one trigger (CLI show / future UI detail). */
export function listTriggerRuns(db: DB, triggerId: string, limit = 20) {
  return all(db, "SELECT * FROM trigger_runs WHERE trigger_id = ? ORDER BY ts DESC, id DESC LIMIT ?", [
    triggerId,
    limit,
  ]);
}

// ── Test helpers ─────────────────────────────────────────
export function clearAll(db: DB) {
  // Child tables before parents (triggers → definitions, instances → definitions)
  run(db, "DELETE FROM approvals");
  run(db, "DELETE FROM node_executions");
  run(db, "DELETE FROM trigger_runs");
  run(db, "DELETE FROM triggers");
  run(db, "DELETE FROM workflow_instances");
  run(db, "DELETE FROM workflow_definitions");
}
