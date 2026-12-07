-- Moventum Barrel: four tables — workflow definitions, instances, node executions, approvals
-- Standalone data file moventum.sqlite (MOVENTUM_DATA_DIR controls location, default ~/.moventum/storage).
-- Applied by src/barrel/sqlite.ts openDatabase (same repository) which execs this file.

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

-- Idempotent unique keys: crash-recovery replays never duplicate side effects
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

-- Triggers (M-T1 cron, M-T2 webhook, M-T3 file-watch). spec JSON is kind-specific:
--   cron → { "expr": "0 9 * * *", "tz": "Asia/Shanghai" }
--   webhook → { "token": "whk-..." }          (fired by POST /api/hooks/<token>)
--   file → { "path": "...", "debounceMs": 500 } (fired when stat fingerprint changes)
-- next_due_at is precomputed at create/enable/fire time; the serve-side scheduler loop only compares strings.
-- state is scheduler-private (file-watch fingerprint / debounce bookkeeping), never exposed via the API.
CREATE TABLE IF NOT EXISTS triggers (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,             -- 'cron' | 'webhook' | 'file'
  workflow_id   TEXT NOT NULL REFERENCES workflow_definitions(id),
  spec          TEXT NOT NULL,             -- JSON: kind-specific parameters
  enabled       INTEGER NOT NULL DEFAULT 1,
  inputs        TEXT,                      -- JSON: passed to the instance on fire
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_fired_at TEXT,
  next_due_at   TEXT,                      -- cron only, SQLite datetime format (UTC)
  state         TEXT                       -- JSON: scheduler-private state (file-watch fingerprint)
);

-- Trigger run ledger: fired (instance launched), missed (serve was closed, debt recorded for a human
-- decision — never auto-replayed), error (fire failed; never silent). Also feeds /api/events (4th source).
CREATE TABLE IF NOT EXISTS trigger_runs (
  id          TEXT PRIMARY KEY,
  trigger_id  TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  status      TEXT NOT NULL,               -- 'fired' | 'missed' | 'error'
  detail      TEXT,
  instance_id TEXT,
  ts          TEXT NOT NULL DEFAULT (datetime('now')),
  dismissed   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_trigger_runs_trigger ON trigger_runs(trigger_id);
CREATE INDEX IF NOT EXISTS idx_trigger_runs_status ON trigger_runs(status);