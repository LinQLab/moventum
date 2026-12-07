/**
 * Moventum Escapement — engine core tests (T4-T6).
 *
 * node tests/engine-test.mjs
 *
 * Coverage:
 *   T4: single-node / multi-node DAG end to end, terminal states persisted correctly
 *   T5: HITL waiting → resume recovery chain; deny → canceled
 *   T6: idempotent replay, UNIQUE constraint, attempt increment
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";

// Temporary data directory
const tmpDir = join(process.cwd(), ".test-moventum-engine-" + process.pid);
process.env.MOVENTUM_DATA_DIR = tmpDir;

import {
  initBarrel,
  insertDefinition,
  getInstance,
  getNodeExecutions,
  insertNodeExecution,
  clearAll,
} from "../src/barrel/repository.ts";
import { MoventumEngine, registerHandler } from "../src/escapement/engine.ts";
import { asTrainId } from "../src/train/types.ts";

let db;
let engine;

before(() => {
  db = initBarrel();
  engine = new MoventumEngine(db);
});

after(() => {
  if (db) db.close();
  try { unlinkSync(join(tmpDir, "storage/history.sqlite")); } catch {}
  try { unlinkSync(join(tmpDir, "storage/history.sqlite-wal")); } catch {}
  try { unlinkSync(join(tmpDir, "storage/history.sqlite-shm")); } catch {}
});

// ── Test handlers ────────────────────────────────────────
registerHandler("train.action.toolStart", async (node, ctx) => {
  return {
    nodeId: node.id,
    status: "success",
    output: { tool: node.params.tool, result: "executed" },
    durationMs: 10,
    timestamp: new Date().toISOString(),
  };
});

registerHandler("train.action.toolResult", async (node, ctx) => {
  return {
    nodeId: node.id,
    status: "success",
    output: { ok: true },
    durationMs: 5,
    timestamp: new Date().toISOString(),
  };
});

// ── T4: engine skeleton ──────────────────────────────────
describe("T4: engine skeleton", () => {
  test("single-node workflow end to end", async () => {
    clearAll(db);

    const def = {
      id: "wf-single",
      name: "Single node",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("only"),
          type: "train.action.toolStart",
          name: "Only node",
          params: { tool: "read_file" },
        },
      ],
      entryNodeId: asTrainId("only"),
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };

    insertDefinition(db, {
      id: def.id,
      name: def.name,
      definition: JSON.stringify(def),
    });
    engine.registerDefinition(def);

    const instanceId = engine.createInstance("wf-single", {});
    const result = await engine.run(instanceId);

    assert.equal(result.status, "success");

    const execs = getNodeExecutions(db, instanceId);
    assert.equal(execs.length, 1);
    assert.equal(execs[0].status, "success");
    assert.equal(execs[0].node_id, "only");
  });

  test("multi-node DAG end to end", async () => {
    clearAll(db);

    const def = {
      id: "wf-dag",
      name: "DAG",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("trigger"),
          type: "train.trigger.agentRun",
          name: "Trigger",
          params: {},
          next: [asTrainId("read")],
        },
        {
          id: asTrainId("read"),
          type: "train.action.toolStart",
          name: "Read file",
          params: { tool: "read_file" },
          next: [asTrainId("write")],
          dependsOn: [asTrainId("trigger")],
        },
        {
          id: asTrainId("write"),
          type: "train.action.toolResult",
          name: "Write file",
          params: {},
          dependsOn: [asTrainId("read")],
        },
      ],
      entryNodeId: asTrainId("trigger"),
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };

    insertDefinition(db, {
      id: def.id,
      name: def.name,
      definition: JSON.stringify(def),
    });
    engine.registerDefinition(def);

    const instanceId = engine.createInstance("wf-dag", {});
    const result = await engine.run(instanceId);

    assert.equal(result.status, "success");

    const execs = getNodeExecutions(db, instanceId);
    // trigger has no handler → skipped; read and write have handlers → success
    assert.equal(execs.length, 3);
    assert.equal(execs[0].node_id, "trigger");
    assert.equal(execs[0].status, "skipped");
    assert.equal(execs[1].node_id, "read");
    assert.equal(execs[1].status, "success");
    assert.equal(execs[2].node_id, "write");
    assert.equal(execs[2].status, "success");
  });

  test("node failure → instance error", async () => {
    clearAll(db);

    // Register a handler that always fails
    registerHandler("train.action.toolStart", async () => {
      throw new Error("intentional failure");
    });

    const def = {
      id: "wf-fail",
      name: "Failing",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("bad"),
          type: "train.action.toolStart",
          name: "Bad node",
          params: {},
        },
      ],
      entryNodeId: asTrainId("bad"),
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };

    insertDefinition(db, {
      id: def.id,
      name: def.name,
      definition: JSON.stringify(def),
    });
    engine.registerDefinition(def);

    const instanceId = engine.createInstance("wf-fail", {});
    const result = await engine.run(instanceId);

    assert.equal(result.status, "error");
    assert.ok(result.error);
    assert.equal(result.error.code, "NODE_ERROR");

    // Restore the normal handler
    registerHandler("train.action.toolStart", async (node) => ({
      nodeId: node.id,
      status: "success",
      output: { ok: true },
      durationMs: 5,
      timestamp: new Date().toISOString(),
    }));
  });
});

// ── T5: HITL waiting ─────────────────────────────────────
describe("T5: HITL waiting", () => {
  test("approval interception → waiting → resume → success", async () => {
    clearAll(db);

    const def = {
      id: "wf-hitl",
      name: "HITL",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("trigger"),
          type: "train.trigger.agentRun",
          name: "Trigger",
          params: {},
          next: [asTrainId("approve")],
        },
        {
          id: asTrainId("approve"),
          type: "train.approval.hitl",
          name: "Approval",
          params: { reason: "needs to write a file" },
          next: [asTrainId("write")],
        },
        {
          id: asTrainId("write"),
          type: "train.action.toolResult",
          name: "Write file",
          params: {},
          dependsOn: [asTrainId("approve")],
        },
      ],
      entryNodeId: asTrainId("trigger"),
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };

    insertDefinition(db, {
      id: def.id,
      name: def.name,
      definition: JSON.stringify(def),
    });
    engine.registerDefinition(def);

    const instanceId = engine.createInstance("wf-hitl", {});

    // First run: hits the approval node, instance → waiting
    const waiting = await engine.run(instanceId);
    assert.equal(waiting.status, "waiting");
    assert.equal(waiting.currentNodeId, "approve");

    // Verify the approval record was written
    const { getApproval } = await import("../src/barrel/repository.ts");
    const approval = getApproval(db, instanceId);
    assert.ok(approval);
    assert.equal(approval.decision, "pending");
    assert.equal(approval.node_id, "approve");

    // User decision: allow → resume → keeps executing → success
    const result = await engine.resume(instanceId, "allow");
    assert.equal(result.status, "success");

    // Verify all nodes executed
    const execs = getNodeExecutions(db, instanceId);
    // trigger (skipped) + approve (hitl, not written to node_executions) + write (success)
    assert.ok(execs.length >= 2);
    assert.equal(execs[execs.length - 1].node_id, "write");
    assert.equal(execs[execs.length - 1].status, "success");
  });

  test("approval denied → canceled", async () => {
    clearAll(db);

    const def = {
      id: "wf-hitl-deny",
      name: "HITL denied",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("approve"),
          type: "train.approval.hitl",
          name: "Approval",
          params: { reason: "dangerous operation" },
        },
      ],
      entryNodeId: asTrainId("approve"),
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };

    insertDefinition(db, {
      id: def.id,
      name: def.name,
      definition: JSON.stringify(def),
    });
    engine.registerDefinition(def);

    const instanceId = engine.createInstance("wf-hitl-deny", {});

    // Run → waiting
    const waiting = await engine.run(instanceId);
    assert.equal(waiting.status, "waiting");

    // User decision: deny → canceled
    const result = await engine.resume(instanceId, "deny");
    assert.equal(result.status, "canceled");
  });

  test("checkpoint recovery: crashed → running → success", async () => {
    clearAll(db);

    const def = {
      id: "wf-recover",
      name: "Checkpoint recovery",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("step1"),
          type: "train.action.toolStart",
          name: "Step 1",
          params: {},
          next: [asTrainId("step2")],
        },
        {
          id: asTrainId("step2"),
          type: "train.action.toolResult",
          name: "Step 2",
          params: {},
          dependsOn: [asTrainId("step1")],
        },
      ],
      entryNodeId: asTrainId("step1"),
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };

    insertDefinition(db, {
      id: def.id,
      name: def.name,
      definition: JSON.stringify(def),
    });
    engine.registerDefinition(def);

    const instanceId = engine.createInstance("wf-recover", {});

    // Manually mark as crashed (simulating a process crash)
    const { run } = await import("../src/barrel/sqlite.ts");
    run(db, "UPDATE workflow_instances SET status = 'crashed', current_node_id = 'step1' WHERE id = ?", [instanceId]);

    // Resume execution
    const result = await engine.recover(instanceId);
    assert.equal(result.status, "success");

    const execs = getNodeExecutions(db, instanceId);
    assert.equal(execs.length, 2);
  });
});

// ── T6: idempotent replay ────────────────────────────────
describe("T6: idempotent replay", () => {
  test("second write with the same attempt is rejected by the UNIQUE constraint", async () => {
    clearAll(db);

    const def = {
      id: "wf-idem",
      name: "Idempotent",
      version: "1.0.0",
      nodes: [{ id: asTrainId("n1"), type: "train.action.toolStart", params: {} }],
      entryNodeId: asTrainId("n1"),
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };

    insertDefinition(db, {
      id: def.id,
      name: def.name,
      definition: JSON.stringify(def),
    });
    engine.registerDefinition(def);

    const instanceId = engine.createInstance("wf-idem", {});

    // First write attempt=1
    insertNodeExecution(db, {
      id: "exec-idem-1",
      instance_id: instanceId,
      node_id: "n1",
      node_type: "train.action.toolStart",
      status: "success",
      attempt: 1,
    });

    // Second write attempt=1 (same id, different exec-id) → should throw UNIQUE
    assert.throws(() => {
      insertNodeExecution(db, {
        id: "exec-idem-1-dup",
        instance_id: instanceId,
        node_id: "n1",
        node_type: "train.action.toolStart",
        status: "success",
        attempt: 1,
      });
    }, /UNIQUE/);
  });

  test("attempt increment works", async () => {
    // An instance must exist first
    const { insertInstance } = await import("../src/barrel/repository.ts");
    insertInstance(db, { id: "test-inst-idem", workflow_id: "wf-idem" });

    insertNodeExecution(db, {
      id: "exec-a1",
      instance_id: "test-inst-idem",
      node_id: "n1",
      node_type: "train.action.toolStart",
      status: "success",
      attempt: 1,
    });

    insertNodeExecution(db, {
      id: "exec-a2",
      instance_id: "test-inst-idem",
      node_id: "n1",
      node_type: "train.action.toolStart",
      status: "success",
      attempt: 2,
    });

    const execs = getNodeExecutions(db, "test-inst-idem");
    assert.equal(execs.length, 2);
    assert.equal(execs[0].attempt, 1);
    assert.equal(execs[1].attempt, 2);
  });
});

// ── Cooperative cancel ───────────────────────────────────
describe("Cooperative cancel (write-ahead + node boundary checks)", () => {
  test("cancel: running instance set to canceled, later nodes not executed", async () => {
    const { insertInstance, upsertDefinition } = await import("../src/barrel/repository.ts");
    const def = {
      id: "wf-cancel", name: "cancel demo", version: "1.0.0",
      nodes: [
        { id: "a", type: "train.action.slowStep", name: "A", params: {}, next: ["b"] },
        { id: "b", type: "train.action.slowStep", name: "B", params: {}, next: ["c"] },
        { id: "c", type: "train.action.slowStep", name: "C", params: {} },
      ],
      entryNodeId: "a",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    upsertDefinition(db, { id: def.id, name: def.name, version: def.version, definition: JSON.stringify(def) });
    insertInstance(db, { id: "test-inst-cancel", workflow_id: "wf-cancel", status: "running" });

    // A three-node slow flow: each node handler leaves a window for the cancel
    const { registerHandler: reg } = await import("../src/escapement/engine.ts");
    let ran = [];
    reg("train.action.slowStep", async (node) => {
      ran.push(node.id);
      await new Promise((r) => setTimeout(r, 30));
      return { nodeId: node.id, status: "success", output: {}, durationMs: 30, timestamp: new Date().toISOString() };
    });

    engine.registerDefinition(def);

    const runPromise = engine.run("test-inst-cancel");
    // Cancel while node a executes (cooperative: once a completes, the boundary check stops b/c)
    await new Promise((r) => setTimeout(r, 10));
    const canceled = await engine.cancel("test-inst-cancel");
    assert.equal(canceled.status, "canceled");

    const inst = await runPromise;
    assert.equal(inst.status, "canceled");
    assert.ok(ran.length < 3, `expected early stop, ran=${ran.join(",")}`);
    assert.ok(ran.includes("a"), "node a should have completed");

    const row = getInstance(db, "test-inst-cancel");
    assert.equal(row.status, "canceled");
    assert.ok(row.finished_at, "canceled is terminal — finished_at stamped");
  });

  test("cancel: terminal instance refuses cancel", async () => {
    const { insertInstance, upsertDefinition } = await import("../src/barrel/repository.ts");
    upsertDefinition(db, { id: "wf-cancel", name: "cancel demo", version: "1.0.0", definition: "{}" });
    insertInstance(db, { id: "test-inst-done", workflow_id: "wf-cancel", status: "success" });
    await assert.rejects(() => engine.cancel("test-inst-done"), /terminal/);
  });

  test("cancel: nonexistent instance errors", async () => {
    await assert.rejects(() => engine.cancel("no-such-instance"), /not found/);
  });
});

// ── Node-level retry policy (RetryPolicy consumption) ────
describe("Node-level retry policy", () => {
  // dedicated handler + dedicated engine with an injectable sleep (never really wait in tests)
  registerHandler("train.action.flaky", async (node) => {
    const state = flakyState.get(node.params.key);
    const n = (state.fails ?? 0);
    if (n > 0) {
      state.fails = n - 1;
      return { nodeId: node.id, status: "error", output: { error: state.msg ?? "boom" }, durationMs: 1, timestamp: new Date().toISOString() };
    }
    return { nodeId: node.id, status: "success", output: { ok: true }, durationMs: 1, timestamp: new Date().toISOString() };
  });
  const flakyState = new Map(); // key → { fails, msg }

  function retryEngine(sleepLog) {
    return new MoventumEngine(db, { sleep: async (ms) => { sleepLog.push(ms); } });
  }

  function retryDef(id, retry, fails, msg) {
    flakyState.set(id, { fails, msg });
    return {
      id, name: id, version: "1.0.0",
      nodes: [{ id: asTrainId("n1"), type: "train.action.flaky", name: "N1", params: { key: id }, ...(retry ? { retry } : {}) }],
      entryNodeId: asTrainId("n1"),
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
  }

  test("retry succeeds on second attempt; error history + backoff visible", async () => {
    clearAll(db);
    const sleepLog = [];
    const eng = retryEngine(sleepLog);
    const def = retryDef("wf-retry-ok", { maxAttempts: 3, backoffMs: 50, backoffMultiplier: 2, retryOn: [] }, 1);
    insertDefinition(db, { id: def.id, name: def.name, definition: JSON.stringify(def) });
    eng.registerDefinition(def);

    const inst = eng.createInstance("wf-retry-ok", {});
    const result = await eng.run(inst);
    assert.equal(result.status, "success");

    const execs = getNodeExecutions(db, inst);
    assert.equal(execs.length, 2, "attempt-1 error record stays in history");
    assert.equal(execs[0].attempt, 1);
    assert.equal(execs[0].status, "error");
    assert.equal(execs[1].attempt, 2);
    assert.equal(execs[1].status, "success");
    assert.deepEqual(sleepLog, [50], "backoff = backoffMs * multiplier^(attempt-1)");
  });

  test("attempts exhausted → instance error with all attempt records", async () => {
    clearAll(db);
    const sleepLog = [];
    const eng = retryEngine(sleepLog);
    const def = retryDef("wf-retry-out", { maxAttempts: 3, backoffMs: 10, backoffMultiplier: 1, retryOn: [] }, 99);
    insertDefinition(db, { id: def.id, name: def.name, definition: JSON.stringify(def) });
    eng.registerDefinition(def);

    const inst = eng.createInstance("wf-retry-out", {});
    const result = await eng.run(inst);
    assert.equal(result.status, "error");
    assert.equal(result.error.code, "NODE_ERROR");

    const execs = getNodeExecutions(db, inst);
    assert.equal(execs.length, 3, "one record per attempt (maxAttempts honored)");
    assert.deepEqual(execs.map((e) => e.attempt), [1, 2, 3]);
    assert.deepEqual(sleepLog, [10, 10], "backoff between attempts, none after the last");
  });

  test("retryOn mismatch → no retry at all", async () => {
    clearAll(db);
    const eng = retryEngine([]);
    const def = retryDef("wf-retry-skip", { maxAttempts: 5, backoffMs: 5, backoffMultiplier: 1, retryOn: ["timeout"] }, 99, "intentional failure");
    insertDefinition(db, { id: def.id, name: def.name, definition: JSON.stringify(def) });
    eng.registerDefinition(def);

    const inst = eng.createInstance("wf-retry-skip", {});
    const result = await eng.run(inst);
    assert.equal(result.status, "error");
    assert.equal(getNodeExecutions(db, inst).length, 1, "error not matching retryOn is never retried");
  });

  test("no retry policy → single attempt (legacy behavior)", async () => {
    clearAll(db);
    const eng = retryEngine([]);
    const def = retryDef("wf-retry-none", undefined, 99);
    insertDefinition(db, { id: def.id, name: def.name, definition: JSON.stringify(def) });
    eng.registerDefinition(def);

    const inst = eng.createInstance("wf-retry-none", {});
    const result = await eng.run(inst);
    assert.equal(result.status, "error");
    assert.equal(getNodeExecutions(db, inst).length, 1);
  });

  test("matchesRetryOn: empty retries all, keywords match case-insensitively", async () => {
    const { matchesRetryOn } = await import("../src/escapement/engine.ts");
    assert.equal(matchesRetryOn([], "any error"), true);
    // substring semantics: "etimedout".includes("timedout") — users write the keyword they see in logs
    assert.equal(matchesRetryOn(["timedout"], "Error: connect ETIMEDOUT"), true);
    assert.equal(matchesRetryOn(["timeout"], "EISDIR: illegal operation"), false);
  });
});
