/**
 * Moventum Train — 定义校验器测试。
 *
 * node tests/train-test.mjs
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { validateDefinition } from "../src/train/validate.ts";
import { asTrainId } from "../src/train/types.ts";

// ── 合法定义 ─────────────────────────────────────────────
function validDef() {
  return {
    id: "test-wf",
    name: "测试工作流",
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
        params: {},
        next: [asTrainId("write")],
        dependsOn: [asTrainId("trigger")],
      },
      {
        id: asTrainId("write"),
        type: "train.action.writeFile",
        name: "写文件",
        params: {},
        dependsOn: [asTrainId("read")],
      },
    ],
    entryNodeId: asTrainId("trigger"),
    settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: true },
  };
}

describe("T2: Train 校验器", () => {
  test("合法定义通过", () => {
    const result = validateDefinition(validDef());
    assert.ok(result.ok, `unexpected errors: ${JSON.stringify(result.errors)}`);
    assert.equal(result.errors.length, 0);
  });

  test("entryNodeId 不存在 → 拒绝", () => {
    const def = validDef();
    def.entryNodeId = asTrainId("nonexistent");
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.path === "entryNodeId"));
  });

  test("悬空 next 引用 → 拒绝且带路径", () => {
    const def = validDef();
    def.nodes[0].next = [asTrainId("nonexistent")];
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    const err = result.errors.find(e => e.path.includes("next"));
    assert.ok(err, "expected next-path error");
    assert.ok(err.message.includes("nonexistent"));
  });

  test("悬空 dependsOn 引用 → 拒绝", () => {
    const def = validDef();
    def.nodes[1].dependsOn = [asTrainId("ghost")];
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.path.includes("dependsOn")));
  });

  test("环定义 → 拒绝", () => {
    const def = validDef();
    // trigger → read → write → trigger 成环
    def.nodes[2].next = [asTrainId("trigger")];
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.message.includes("cycle")));
  });

  test("retry.maxAttempts < 1 → 拒绝", () => {
    const def = validDef();
    def.nodes[0].retry = { maxAttempts: 0, backoffMs: 1000, backoffMultiplier: 2, retryOn: ["timeout"] };
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.path.includes("maxAttempts")));
  });

  test("retry.backoffMultiplier <= 0 → 拒绝", () => {
    const def = validDef();
    def.nodes[0].retry = { maxAttempts: 3, backoffMs: 1000, backoffMultiplier: 0, retryOn: ["timeout"] };
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.path.includes("backoffMultiplier")));
  });

  test("重复节点 id → 拒绝", () => {
    const def = validDef();
    def.nodes.push({ ...def.nodes[0] }); // 复制 trigger，id 重复
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.message.includes("duplicate")));
  });

  test("多个错误同时报告", () => {
    const def = validDef();
    def.entryNodeId = asTrainId("ghost");       // 错误 1
    def.nodes[0].next = [asTrainId("ghost2")];   // 错误 2
    def.nodes[1].dependsOn = [asTrainId("ghost3")]; // 错误 3
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.length >= 3, `expected >=3 errors, got ${result.errors.length}`);
  });
});
