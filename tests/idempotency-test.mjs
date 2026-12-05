/**
 * Moventum idempotency hardening — write-ahead intent crash recovery tests (T-IDEM).
 *
 * node tests/idempotency-test.mjs
 *
 * Scenario: a started intent is written before node execution, then UPDATEd in place to terminal.
 * Simulates the residue of "handler already produced side effects, intent not settled when the crash hit":
 *   non-idempotent node → recover sets INTENT_UNRESOLVED (no auto-rerun)
 *   idempotent node (idempotent:true) → recover reuses the record and auto-reruns → success
 *   crashed with no residue → original checkpoint-resume behavior unchanged
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";

const tmpDir = join(process.cwd(), ".test-moventum-idem-" + process.pid);
process.env.MOVENTUM_DATA_DIR = tmpDir;

import { initBarrel, insertDefinition, insertInstance, insertNodeIntent, getNodeExecutions, getNodeExecution, clearAll, nodeExecutionId } from "../src/barrel/repository.ts";
import { MoventumEngine, registerHandler } from "../src/escapement/engine.ts";
import { asTrainId } from "../src/train/types.ts";
import { run } from "../src/barrel/sqlite.ts";

let db;

before(() => {
  db = initBarrel();
});

after(() => {
  if (db) db.close();
  try { unlinkSync(join(tmpDir, "storage/moventum.sqlite")); } catch {}
  try { unlinkSync(join(tmpDir, "storage/moventum.sqlite-wal")); } catch {}
  try { unlinkSync(join(tmpDir, "storage/moventum.sqlite-shm")); } catch {}
});

registerHandler("train.action.toolStart", async (node) => ({
  nodeId: node.id,
  status: "success",
  output: { ok: true },
  durationMs: 5,
  timestamp: new Date().toISOString(),
}));

registerHandler("train.action.toolResult", async (node) => ({
  nodeId: node.id,
  status: "success",
  output: { ok: true },
  durationMs: 5,
  timestamp: new Date().toISOString(),
}));

function setup(workflowId, nodes, entryId) {
  clearAll(db);
  const engine = new MoventumEngine(db);
  const def = {
    id: workflowId,
    name: workflowId,
    version: "1.0.0",
    nodes,
    entryNodeId: asTrainId(entryId),
    settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
  };
  insertDefinition(db, { id: def.id, name: def.name, definition: JSON.stringify(def) });
  engine.registerDefinition(def);
  const instanceId = engine.createInstance(workflowId, {});
  return { engine, instanceId };
}

/** Simulate crash residue: write a started intent + set the instance crashed + point current_node_id at the node */
function simulateCrashMidExecution(instanceId, nodeId, nodeType) {
  insertNodeIntent(db, {
    id: nodeExecutionId(instanceId, nodeId, 1),
    instance_id: instanceId,
    node_id: nodeId,
    node_type: nodeType,
    input: "{}",
    attempt: 1,
  });
  run(db, "UPDATE workflow_instances SET status = 'crashed', current_node_id = ? WHERE id = ?", [
    nodeId,
    instanceId,
  ]);
  // Verify the residue exists
  assert.equal(getNodeExecution(db, nodeExecutionId(instanceId, nodeId, 1)).status, "started");
}

describe("T-IDEM: write-ahead intent", () => {
  test("normal execution: intent settles to terminal (same record, idempotency key never drifts)", async () => {
    const { engine, instanceId } = setup("idem-ok", [
      { id: asTrainId("s1"), type: "train.action.toolStart", name: "Step", params: {} },
    ], "s1");

    await engine.run(instanceId);

    const execs = getNodeExecutions(db, instanceId);
    assert.equal(execs.length, 1); // one record
    assert.equal(execs[0].status, "success"); // settled in place
    assert.equal(execs[0].id, nodeExecutionId(instanceId, "s1", 1)); // stable ID
    // No started residue
    assert.equal(db.prepare("SELECT COUNT(*) c FROM node_executions WHERE status='started'").get().c, 0);
  });

  test("non-idempotent node + crash residue → INTENT_UNRESOLVED (no auto-rerun)", async () => {
    const { engine, instanceId } = setup("idem-nonidem", [
      { id: asTrainId("risky"), type: "train.action.toolStart", name: "Dangerous action", params: {} }, // no idempotent declared
    ], "risky");

    simulateCrashMidExecution(instanceId, "risky", "train.action.toolStart");

    const result = await engine.recover(instanceId);
    assert.equal(result.status, "error");
    assert.equal(result.error.code, "INTENT_UNRESOLVED");
    assert.ok(result.error.message.includes("idempotent"));

    // Key assertion: the handler did not run again — the intent record stays started (side effects not duplicated)
    const rec = getNodeExecution(db, nodeExecutionId(instanceId, "risky", 1));
    assert.equal(rec.status, "started");
  });

  test("idempotent node (idempotent:true) + crash residue → auto-rerun → success", async () => {
    const { engine, instanceId } = setup("idem-safe", [
      { id: asTrainId("w"), type: "train.action.toolStart", name: "Rerunnable action", params: {}, idempotent: true },
    ], "w");

    simulateCrashMidExecution(instanceId, "w", "train.action.toolStart");

    const result = await engine.recover(instanceId);
    assert.equal(result.status, "success");

    // Reuse the same record to settle terminal (no second record created)
    const rec = getNodeExecution(db, nodeExecutionId(instanceId, "w", 1));
    assert.equal(rec.status, "success");
    assert.equal(getNodeExecutions(db, instanceId).length, 1);
  });

  test("crashed with no residue → original checkpoint-resume behavior unchanged", async () => {
    const { engine, instanceId } = setup("idem-clean", [
      { id: asTrainId("s1"), type: "train.action.toolStart", name: "Step 1", params: {}, next: [asTrainId("s2")] },
      { id: asTrainId("s2"), type: "train.action.toolResult", name: "Step 2", params: {}, dependsOn: [asTrainId("s1")] },
    ], "s1");

    // Crash after s1 completed, before s2 (no intent residue)
    run(db, "UPDATE workflow_instances SET status = 'crashed', current_node_id = 's1' WHERE id = ?", [instanceId]);

    const result = await engine.recover(instanceId);
    assert.equal(result.status, "success");

    const execs = getNodeExecutions(db, instanceId);
    assert.equal(execs.length, 2);
    assert.equal(execs[0].status, "success");
    assert.equal(execs[1].status, "success");
  });

  test("terminal protection: running an already-success instance → state machine refuses (fail-closed)", async () => {
    const { engine, instanceId } = setup("idem-skip", [
      { id: asTrainId("done"), type: "train.action.toolStart", name: "Already done", params: {}, next: [asTrainId("next")] },
      { id: asTrainId("next"), type: "train.action.toolResult", name: "Next node", params: {}, dependsOn: [asTrainId("done")] },
    ], "done");

    // Run through normally once
    await engine.run(instanceId);
    assert.equal(getNodeExecutions(db, instanceId).length, 2);

    // Terminal cannot execute again (state machine fail-closed; checkpoint resume goes through the recover path)
    await assert.rejects(
      () => engine.run(instanceId),
      (err) => {
        assert.ok(err.message.includes("invalid transition: success"));
        return true;
      },
    );
    assert.equal(getNodeExecutions(db, instanceId).length, 2); // records unchanged, no duplicated side effects
  });
});
