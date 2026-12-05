/**
 * Moventum Escapement — 引擎核心测试（T4-T6）。
 *
 * node tests/engine-test.mjs
 *
 * 覆盖：
 *   T4：单节点/多节点 DAG 端到端，状态终态正确落库
 *   T5：HITL waiting → resume 恢复链，拒绝 → canceled
 *   T6：幂等重放，UNIQUE 约束，attempt 递增
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";

// 临时数据目录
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

// ── 测试用 handler ───────────────────────────────────────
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

// ── T4: 引擎骨架 ─────────────────────────────────────────
describe("T4: 引擎骨架", () => {
  test("单节点工作流端到端", async () => {
    clearAll(db);

    const def = {
      id: "wf-single",
      name: "单节点",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("only"),
          type: "train.action.toolStart",
          name: "唯一节点",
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

  test("多节点 DAG 端到端", async () => {
    clearAll(db);

    const def = {
      id: "wf-dag",
      name: "DAG",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("trigger"),
          type: "train.trigger.agentRun",
          name: "触发",
          params: {},
          next: [asTrainId("read")],
        },
        {
          id: asTrainId("read"),
          type: "train.action.toolStart",
          name: "读文件",
          params: { tool: "read_file" },
          next: [asTrainId("write")],
          dependsOn: [asTrainId("trigger")],
        },
        {
          id: asTrainId("write"),
          type: "train.action.toolResult",
          name: "写文件",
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
    // trigger 无 handler → skipped，read 和 write 有 handler → success
    assert.equal(execs.length, 3);
    assert.equal(execs[0].node_id, "trigger");
    assert.equal(execs[0].status, "skipped");
    assert.equal(execs[1].node_id, "read");
    assert.equal(execs[1].status, "success");
    assert.equal(execs[2].node_id, "write");
    assert.equal(execs[2].status, "success");
  });

  test("节点失败 → 实例 error", async () => {
    clearAll(db);

    // 注册一个总是失败的 handler
    registerHandler("train.action.toolStart", async () => {
      throw new Error("intentional failure");
    });

    const def = {
      id: "wf-fail",
      name: "失败",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("bad"),
          type: "train.action.toolStart",
          name: "坏节点",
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

    // 恢复正常 handler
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
  test("审批拦截 → waiting → resume → success", async () => {
    clearAll(db);

    const def = {
      id: "wf-hitl",
      name: "HITL",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("trigger"),
          type: "train.trigger.agentRun",
          name: "触发",
          params: {},
          next: [asTrainId("approve")],
        },
        {
          id: asTrainId("approve"),
          type: "train.approval.hitl",
          name: "审批",
          params: { reason: "需要写入文件" },
          next: [asTrainId("write")],
        },
        {
          id: asTrainId("write"),
          type: "train.action.toolResult",
          name: "写文件",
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

    // 第一次运行：遇到审批节点，实例 → waiting
    const waiting = await engine.run(instanceId);
    assert.equal(waiting.status, "waiting");
    assert.equal(waiting.currentNodeId, "approve");

    // 验证审批记录已写入
    const { getApproval } = await import("../src/barrel/repository.ts");
    const approval = getApproval(db, instanceId);
    assert.ok(approval);
    assert.equal(approval.decision, "pending");
    assert.equal(approval.node_id, "approve");

    // 用户决议：allow → resume → 继续执行 → success
    const result = await engine.resume(instanceId, "allow");
    assert.equal(result.status, "success");

    // 验证所有节点都执行了
    const execs = getNodeExecutions(db, instanceId);
    // trigger（skipped）+ approve（hitl，不写入 node_executions）+ write（success）
    assert.ok(execs.length >= 2);
    assert.equal(execs[execs.length - 1].node_id, "write");
    assert.equal(execs[execs.length - 1].status, "success");
  });

  test("审批拒绝 → canceled", async () => {
    clearAll(db);

    const def = {
      id: "wf-hitl-deny",
      name: "HITL 拒绝",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("approve"),
          type: "train.approval.hitl",
          name: "审批",
          params: { reason: "危险操作" },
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

    // 运行 → waiting
    const waiting = await engine.run(instanceId);
    assert.equal(waiting.status, "waiting");

    // 用户决议：deny → canceled
    const result = await engine.resume(instanceId, "deny");
    assert.equal(result.status, "canceled");
  });

  test("断点恢复：crashed → running → success", async () => {
    clearAll(db);

    const def = {
      id: "wf-recover",
      name: "断点恢复",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("step1"),
          type: "train.action.toolStart",
          name: "步骤1",
          params: {},
          next: [asTrainId("step2")],
        },
        {
          id: asTrainId("step2"),
          type: "train.action.toolResult",
          name: "步骤2",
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

    // 手动标记为 crashed（模拟进程崩溃）
    const { run } = await import("../src/barrel/sqlite.ts");
    run(db, "UPDATE workflow_instances SET status = 'crashed', current_node_id = 'step1' WHERE id = ?", [instanceId]);

    // 恢复执行
    const result = await engine.recover(instanceId);
    assert.equal(result.status, "success");

    const execs = getNodeExecutions(db, instanceId);
    assert.equal(execs.length, 2);
  });
});

// ── T6: 幂等重放 ─────────────────────────────────────────
describe("T6: 幂等重放", () => {
  test("同一 attempt 二次写入被 UNIQUE 约束拒绝", async () => {
    clearAll(db);

    const def = {
      id: "wf-idem",
      name: "幂等",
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

    // 第一次写入 attempt=1
    insertNodeExecution(db, {
      id: "exec-idem-1",
      instance_id: instanceId,
      node_id: "n1",
      node_type: "train.action.toolStart",
      status: "success",
      attempt: 1,
    });

    // 第二次写入 attempt=1（同 id 不同 exec-id）→ 应该抛 UNIQUE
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

  test("attempt 递增正常", async () => {
    // 需要先有实例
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

// ── 协作取消 ─────────────────────────────────────────────
describe("协作取消（write-ahead + 节点边界检查）", () => {
  test("cancel: running 实例置 canceled，后续节点不执行", async () => {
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

    // 三个节点的慢速流：每个节点 handler 里给取消留窗口
    const { registerHandler: reg } = await import("../src/escapement/engine.ts");
    let ran = [];
    reg("train.action.slowStep", async (node) => {
      ran.push(node.id);
      await new Promise((r) => setTimeout(r, 30));
      return { nodeId: node.id, status: "success", output: {}, durationMs: 30, timestamp: new Date().toISOString() };
    });

    engine.registerDefinition(def);

    const runPromise = engine.run("test-inst-cancel");
    // 节点 a 执行中取消（协作式：a 完成后，边界检查停住 b/c）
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

  test("cancel: 终态实例拒绝取消", async () => {
    const { insertInstance, upsertDefinition } = await import("../src/barrel/repository.ts");
    upsertDefinition(db, { id: "wf-cancel", name: "cancel demo", version: "1.0.0", definition: "{}" });
    insertInstance(db, { id: "test-inst-done", workflow_id: "wf-cancel", status: "success" });
    await assert.rejects(() => engine.cancel("test-inst-done"), /terminal/);
  });

  test("cancel: 不存在的实例报错", async () => {
    await assert.rejects(() => engine.cancel("no-such-instance"), /not found/);
  });
});
