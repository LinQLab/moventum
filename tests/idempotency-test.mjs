/**
 * Moventum 幂等加固 — write-ahead intent 崩溃恢复测试（T-IDEM）。
 *
 * node tests/idempotency-test.mjs
 *
 * 场景：节点执行前写 started 意图，执行后原地 UPDATE 终态。
 * 模拟"handler 已产生副作用、意图未落定就崩溃"的残留：
 *   非幂等节点 → recover 置 INTENT_UNRESOLVED（不自动重跑）
 *   幂等节点（idempotent:true）→ recover 复用记录自动重跑 → success
 *   无残留的 crashed → 原断点续跑行为不变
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

/** 模拟崩溃残留：写 started 意图 + 实例置 crashed + current_node_id 指向该节点 */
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
  // 验证残留确实存在
  assert.equal(getNodeExecution(db, nodeExecutionId(instanceId, nodeId, 1)).status, "started");
}

describe("T-IDEM: write-ahead intent", () => {
  test("正常执行：意图落定为终态（同一条记录，幂等键不漂移）", async () => {
    const { engine, instanceId } = setup("idem-ok", [
      { id: asTrainId("s1"), type: "train.action.toolStart", name: "步骤", params: {} },
    ], "s1");

    await engine.run(instanceId);

    const execs = getNodeExecutions(db, instanceId);
    assert.equal(execs.length, 1); // 一条记录
    assert.equal(execs[0].status, "success"); // 原地落定
    assert.equal(execs[0].id, nodeExecutionId(instanceId, "s1", 1)); // 稳定 ID
    // 不存在 started 残留
    assert.equal(db.prepare("SELECT COUNT(*) c FROM node_executions WHERE status='started'").get().c, 0);
  });

  test("非幂等节点 + 崩溃残留 → INTENT_UNRESOLVED（不自动重跑）", async () => {
    const { engine, instanceId } = setup("idem-nonidem", [
      { id: asTrainId("risky"), type: "train.action.toolStart", name: "危险动作", params: {} }, // 未声明 idempotent
    ], "risky");

    simulateCrashMidExecution(instanceId, "risky", "train.action.toolStart");

    const result = await engine.recover(instanceId);
    assert.equal(result.status, "error");
    assert.equal(result.error.code, "INTENT_UNRESOLVED");
    assert.ok(result.error.message.includes("idempotent"));

    // 关键断言：handler 没有被再次执行——意图记录保持 started（副作用未重复）
    const rec = getNodeExecution(db, nodeExecutionId(instanceId, "risky", 1));
    assert.equal(rec.status, "started");
  });

  test("幂等节点（idempotent:true）+ 崩溃残留 → 自动重跑 → success", async () => {
    const { engine, instanceId } = setup("idem-safe", [
      { id: asTrainId("w"), type: "train.action.toolStart", name: "可重跑动作", params: {}, idempotent: true },
    ], "w");

    simulateCrashMidExecution(instanceId, "w", "train.action.toolStart");

    const result = await engine.recover(instanceId);
    assert.equal(result.status, "success");

    // 复用同一条记录落定终态（不产生第二条）
    const rec = getNodeExecution(db, nodeExecutionId(instanceId, "w", 1));
    assert.equal(rec.status, "success");
    assert.equal(getNodeExecutions(db, instanceId).length, 1);
  });

  test("无残留的 crashed → 原断点续跑行为不变", async () => {
    const { engine, instanceId } = setup("idem-clean", [
      { id: asTrainId("s1"), type: "train.action.toolStart", name: "步骤1", params: {}, next: [asTrainId("s2")] },
      { id: asTrainId("s2"), type: "train.action.toolResult", name: "步骤2", params: {}, dependsOn: [asTrainId("s1")] },
    ], "s1");

    // 崩溃在 s1 完成之后、s2 之前（无 intent 残留）
    run(db, "UPDATE workflow_instances SET status = 'crashed', current_node_id = 's1' WHERE id = ?", [instanceId]);

    const result = await engine.recover(instanceId);
    assert.equal(result.status, "success");

    const execs = getNodeExecutions(db, instanceId);
    assert.equal(execs.length, 2);
    assert.equal(execs[0].status, "success");
    assert.equal(execs[1].status, "success");
  });

  test("终态保护：已 success 的实例再 run → 状态机拒绝（fail-closed）", async () => {
    const { engine, instanceId } = setup("idem-skip", [
      { id: asTrainId("done"), type: "train.action.toolStart", name: "已完成", params: {}, next: [asTrainId("next")] },
      { id: asTrainId("next"), type: "train.action.toolResult", name: "下一节点", params: {}, dependsOn: [asTrainId("done")] },
    ], "done");

    // 正常跑一遍
    await engine.run(instanceId);
    assert.equal(getNodeExecutions(db, instanceId).length, 2);

    // 终态不可再执行（状态机 fail-closed；断点续跑走 recover 路径）
    await assert.rejects(
      () => engine.run(instanceId),
      (err) => {
        assert.ok(err.message.includes("invalid transition: success"));
        return true;
      },
    );
    assert.equal(getNodeExecutions(db, instanceId).length, 2); // 记录不变，无重复副作用
  });
});
