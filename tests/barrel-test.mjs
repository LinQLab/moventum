/**
 * Moventum Barrel — schema + CRUD + idempotency tests.
 *
 * node tests/barrel-test.mjs
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";

// Temporary data directory
const tmpDir = join(process.cwd(), ".test-moventum-" + process.pid);
process.env.MOVENTUM_DATA_DIR = tmpDir;

import { initBarrel, insertDefinition, getDefinition, insertInstance, getInstance, updateInstanceStatus, insertNodeExecution, getNodeExecutions, insertApproval, getApproval, clearAll } from "../src/barrel/repository.ts";
import { openDatabase } from "../src/barrel/sqlite.ts";

let db;

before(() => {
  db = initBarrel();
});

after(() => {
  if (db) db.close();
  try { unlinkSync(join(tmpDir, "storage/history.sqlite")); } catch {}
  try { unlinkSync(join(tmpDir, "storage/history.sqlite-wal")); } catch {}
  try { unlinkSync(join(tmpDir, "storage/history.sqlite-shm")); } catch {}
});

describe("T1: Barrel schema and CRUD", () => {
  test("four tables exist", () => {
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%workflow%' OR name LIKE '%node_execut%' OR name LIKE '%approval%')"
    ).all().map(r => r.name).sort();
    assert.deepEqual(tables, ["approvals", "node_executions", "workflow_definitions", "workflow_instances"]);
  });

  test("insert and query a definition", () => {
    clearAll(db);
    insertDefinition(db, {
      id: "def-1",
      name: "Test workflow",
      description: "End-to-end test",
      version: "1.0.0",
      definition: JSON.stringify({ id: "def-1", name: "Test workflow", nodes: [] }),
    });
    const row = getDefinition(db, "def-1");
    assert.equal(row.name, "Test workflow");
    assert.equal(row.version, "1.0.0");
  });

  test("insert an instance and update status", () => {
    clearAll(db);
    insertDefinition(db, {
      id: "def-1",
      name: "Test",
      definition: "{}",
    });
    insertInstance(db, { id: "inst-1", workflow_id: "def-1" });
    let inst = getInstance(db, "inst-1");
    assert.equal(inst.status, "new");

    updateInstanceStatus(db, "inst-1", "running", "node-a");
    inst = getInstance(db, "inst-1");
    assert.equal(inst.status, "running");
    assert.equal(inst.current_node_id, "node-a");
  });

  test("node execution idempotency: same attempt rejected", () => {
    clearAll(db);
    insertDefinition(db, { id: "def-1", name: "Test", definition: "{}" });
    insertInstance(db, { id: "inst-1", workflow_id: "def-1" });

    insertNodeExecution(db, {
      id: "exec-1",
      instance_id: "inst-1",
      node_id: "node-a",
      node_type: "train.action.toolStart",
      status: "success",
      attempt: 1,
    });

    // same attempt should throw the UNIQUE constraint
    assert.throws(() => {
      insertNodeExecution(db, {
        id: "exec-1-dup",
        instance_id: "inst-1",
        node_id: "node-a",
        node_type: "train.action.toolStart",
        status: "success",
        attempt: 1,
      });
    }, /UNIQUE/);
  });

  test("attempt increment works", () => {
    insertNodeExecution(db, {
      id: "exec-2",
      instance_id: "inst-1",
      node_id: "node-a",
      node_type: "train.action.toolStart",
      status: "success",
      attempt: 2,
    });
    const execs = getNodeExecutions(db, "inst-1");
    assert.equal(execs.length, 2);
    assert.equal(execs[0].attempt, 1);
    assert.equal(execs[1].attempt, 2);
  });

  test("approval record insert and query", () => {
    insertApproval(db, {
      id: "appr-1",
      instance_id: "inst-1",
      node_id: "node-hitl",
      decision: "allow",
      decided_by: "user",
      reason: "Test approval",
    });
    const appr = getApproval(db, "inst-1");
    assert.equal(appr.decision, "allow");
    assert.equal(appr.decided_by, "user");
  });
});

// ── Webhook token lookup: correctness + fail-closed semantics ──
import { insertTrigger, findEnabledWebhookTriggerByToken } from "../src/barrel/repository.ts";

describe("webhook token lookup", () => {
  before(() => {
    insertTrigger(db, { id: "trg-token-ok", kind: "webhook", workflow_id: "def-1",
      enabled: 1, spec: JSON.stringify({ token: "whk-correct-token" }) });
    insertTrigger(db, { id: "trg-token-off", kind: "webhook", workflow_id: "def-1",
      enabled: 0, spec: JSON.stringify({ token: "whk-disabled-token" }) });
  });
  test("matches the armed token", () => {
    const hit = findEnabledWebhookTriggerByToken(db, "whk-correct-token");
    assert.ok(hit);
    assert.equal(hit.id, "trg-token-ok");
  });
  test("rejects unknown and disabled tokens (fail-closed 404)", () => {
    assert.equal(findEnabledWebhookTriggerByToken(db, "whk-unknown-token"), undefined);
    assert.equal(findEnabledWebhookTriggerByToken(db, "whk-disabled-token"), undefined);
  });
  test("rejects empty and prefix-collision tokens", () => {
    assert.equal(findEnabledWebhookTriggerByToken(db, ""), undefined);
    assert.equal(findEnabledWebhookTriggerByToken(db, "whk-correct-toke"), undefined);
  });
});
