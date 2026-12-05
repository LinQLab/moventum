/**
 * Moventum Barrel — SQLite 持久层。
 *
 * 复用 src/barrel/sqlite.ts 的 openDatabase（node:sqlite + WAL + MOVENTUM_DATA_DIR）。
 * 本模块负责执行 schema.sql 建表和提供 CRUD 接口。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, run, get, all } from "./sqlite.ts";

type DB = ReturnType<typeof openDatabase>;

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── 建表 ─────────────────────────────────────────────────
export function initBarrel(): DB {
  const db = openDatabase("moventum.sqlite");
  const schemaPath = join(__dirname, "schema.sql");
  const schema = readFileSync(schemaPath, "utf-8");
  db.exec(schema);
  return db;
}

// ── 工作流定义 ───────────────────────────────────────────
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

/** 列出定义（CLI run 幂等导入用 upsert，不必先查）。 */
export function listDefinitions(db: DB) {
  return all(db, "SELECT * FROM workflow_definitions ORDER BY created_at DESC");
}

/** 幂等导入定义：同 id 覆盖（CLI run 场景）。 */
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

// ── 工作流实例 ───────────────────────────────────────────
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

/** 列出实例（CLI list：最新在前）。 */
export function listInstances(db: DB, limit = 20) {
  return all(
    db,
    "SELECT * FROM workflow_instances ORDER BY started_at DESC, id DESC LIMIT ?",
    [limit],
  );
}

/** 列出实例并附 workflow 展示名（WebUI 网格用，只读 join 不经引擎）。 */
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
 * 列出全部活跃实例（非终态）并附 workflow 展示名。
 *
 * WebUI 仪表盘用：活跃实例（waiting/running 等）不允许被旧终态实例挤出视野，
 * 与 listInstancesWithWorkflowName（最近终态）在服务端合并去重。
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
  // 终态落定：顺带盖 finished_at 时间戳（幂等，重写无害）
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
  // 非终态写入：不得复活已终态的实例（终态粘滞）。
  // 例：协作取消把实例置 canceled 后，run 循环节点完成后的 running 回写必须被此守卫拦下，
  // 否则取消会被覆盖、实例"复活"并跑到 success——违反状态机迁移表。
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

// ── 节点执行（幂等）──────────────────────────────────────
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

// ── 执行意图（write-ahead）：防重复副作用的核心 ──────────
// 节点执行前先写 status='started' 意图记录（execId 稳定，同 attempt 复用同一条），
// 完成后原地 UPDATE 为终态。崩溃恢复时：started 无终态 = 副作用结果未知。

/** 稳定执行 ID：同实例同节点同 attempt 永远同一条记录。 */
export function nodeExecutionId(instanceId: string, nodeId: string, attempt: number): string {
  return `${instanceId}:${nodeId}:a${attempt}`;
}

export function getNodeExecution(db: DB, id: string) {
  return get(db, "SELECT * FROM node_executions WHERE id = ?", [id]);
}

/** 写执行前意图（status='started'）。同 id 已存在则报 UNIQUE——由引擎决定复用或报错。 */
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

/** 意图落定：原地 UPDATE 为终态（success/error/skipped）。 */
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

/** 未决意图：started 无终态 = 崩溃残留，副作用结果未知。 */
export function findUnresolvedIntents(db: DB, instanceId: string) {
  return all(db, "SELECT * FROM node_executions WHERE instance_id = ? AND status = 'started'", [
    instanceId,
  ]);
}

// ── 审批记录 ─────────────────────────────────────────────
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

// ── 测试辅助 ─────────────────────────────────────────────
export function clearAll(db: DB) {
  run(db, "DELETE FROM approvals");
  run(db, "DELETE FROM node_executions");
  run(db, "DELETE FROM workflow_instances");
  run(db, "DELETE FROM workflow_definitions");
}
