-- Moventum Barrel：工作流定义、实例、节点执行、审批 四表
-- 独立数据文件 moventum.sqlite（MOVENTUM_DATA_DIR 控制，默认 ~/.moventum/storage）。
-- 执行方式：由 src/barrel/sqlite.ts 的 openDatabase 打开后 exec 本文件（同仓库）。

CREATE TABLE IF NOT EXISTS workflow_definitions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  version TEXT NOT NULL DEFAULT '1.0.0',
  definition TEXT NOT NULL,            -- JSON: TrainDefinition
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS workflow_instances (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflow_definitions(id),
  status TEXT NOT NULL DEFAULT 'new',
  current_node_id TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  inputs TEXT NOT NULL DEFAULT '{}',
  outputs TEXT NOT NULL DEFAULT '{}',
  trace_id TEXT,
  error TEXT
);

-- 幂等唯一键：崩溃恢复重跑不产生重复副作用
CREATE TABLE IF NOT EXISTS node_executions (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES workflow_instances(id),
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  status TEXT NOT NULL,
  input TEXT NOT NULL DEFAULT '{}',
  output TEXT NOT NULL DEFAULT '{}',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  timestamp TEXT NOT NULL DEFAULT (datetime('now')),
  attempt INTEGER NOT NULL DEFAULT 1,
  UNIQUE(instance_id, node_id, attempt)
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES workflow_instances(id),
  node_id TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'pending',
  decided_by TEXT,
  decided_at TEXT,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_instances_workflow ON workflow_instances(workflow_id);
CREATE INDEX IF NOT EXISTS idx_instances_status ON workflow_instances(status);
CREATE INDEX IF NOT EXISTS idx_executions_instance ON node_executions(instance_id);
CREATE INDEX IF NOT EXISTS idx_approvals_instance ON approvals(instance_id);