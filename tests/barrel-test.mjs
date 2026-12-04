/**
 * Moventum Barrel — 建表 + CRUD + 幂等 测试。
 *
 * node tests/barrel-test.mjs
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";

// 临时数据目录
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

describe("T1: Barrel 建表与 CRUD", () => {
  test("四表存在", () => {
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%workflow%' OR name LIKE '%node_execut%' OR name LIKE '%approval%')"
    ).all().map(r => r.name).sort();
    assert.deepEqual(tables, ["approvals", "node_executions", "workflow_definitions", "workflow_instances"]);
  });

  test("插入并查询定义", () => {
    clearAll(db);
    insertDefinition(db, {
      id: "def-1",
      name: "测试工作流",
      description: "端到端测试",
      version: "1.0.0",
      definition: JSON.stringify({ id: "def-1", name: "测试工作流", nodes: [] }),
    });
    const row = getDefinition(db, "def-1");
    assert.equal(row.name, "测试工作流");
    assert.equal(row.version, "1.0.0");
  });

  test("插入实例并更新状态", () => {
    clearAll(db);
    insertDefinition(db, {
      id: "def-1",
      name: "测试",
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

  test("节点执行幂等：同 attempt 拒绝", () => {
    clearAll(db);
    insertDefinition(db, { id: "def-1", name: "测试", definition: "{}" });
    insertInstance(db, { id: "inst-1", workflow_id: "def-1" });

    insertNodeExecution(db, {
      id: "exec-1",
      instance_id: "inst-1",
      node_id: "node-a",
      node_type: "train.action.toolStart",
      status: "success",
      attempt: 1,
    });

    // 同 attempt 应该抛 UNIQUE 约束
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

  test("attempt 递增正常", () => {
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

  test("审批记录插入与查询", () => {
    insertApproval(db, {
      id: "appr-1",
      instance_id: "inst-1",
      node_id: "node-hitl",
      decision: "allow",
      decided_by: "user",
      reason: "测试审批",
    });
    const appr = getApproval(db, "inst-1");
    assert.equal(appr.decision, "allow");
    assert.equal(appr.decided_by, "user");
  });
});
