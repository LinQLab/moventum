/**
 * Moventum Regulator — 门禁契约 + nornpass provider + 引擎集成测试（T9）。
 *
 * node tests/regulator-test.mjs
 *
 * 覆盖：
 *   契约：failClosedGate 三态（pass 透传 / block 透传 / 异常→GATE_UNAVAILABLE / 坏数据→GATE_UNAVAILABLE）
 *   provider：nornpass 结果映射（verdict=pass/block/malformed/finding 变体）
 *   引擎：writeFile 被 block → 实例 error + GATE_BLOCKED + finding 落库可定位
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";

const tmpDir = join(process.cwd(), ".test-moventum-reg-" + process.pid);
process.env.MOVENTUM_DATA_DIR = tmpDir;

import { initBarrel, insertDefinition, getNodeExecutions, clearAll } from "../src/barrel/repository.ts";
import { MoventumEngine, registerHandler } from "../src/escapement/engine.ts";
import { failClosedGate, requiresGate } from "../src/regulator/gate.ts";
import { createNornpassGate } from "../src/regulator/providers/nornpass.ts";
import { asTrainId } from "../src/train/types.ts";

let db;
let engine;

before(() => {
  db = initBarrel();
  engine = new MoventumEngine(db);
});

after(() => {
  if (db) db.close();
  try { unlinkSync(join(tmpDir, "storage/moventum.sqlite")); } catch {}
  try { unlinkSync(join(tmpDir, "storage/moventum.sqlite-wal")); } catch {}
  try { unlinkSync(join(tmpDir, "storage/moventum.sqlite-shm")); } catch {}
});

// ── 契约测试：failClosedGate ─────────────────────────────
describe("T9: failClosedGate 契约", () => {
  const input = {
    phase: "pre",
    nodeId: "n1",
    nodeType: "train.action.writeFile",
    action: "writeFile",
    payload: { path: "a.ts", content: "x" },
  };

  test("pass 透传", async () => {
    const provider = {
      name: "stub",
      check: async () => ({ passed: true, findings: [], provider: "stub" }),
    };
    const result = await failClosedGate(provider).check(input);
    assert.equal(result.passed, true);
  });

  test("block 透传（findings 原样）", async () => {
    const provider = {
      name: "stub",
      check: async () => ({
        passed: false,
        findings: [{ rule: "secret-lock", message: "越权写出" }],
        provider: "stub",
      }),
    };
    const result = await failClosedGate(provider).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "secret-lock");
    assert.equal(result.findings[0].message, "越权写出");
  });

  test("provider 抛异常 → GATE_UNAVAILABLE（fail-closed）", async () => {
    const provider = {
      name: "stub",
      check: async () => {
        throw new Error("connection refused");
      },
    };
    const result = await failClosedGate(provider).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "GATE_UNAVAILABLE");
    assert.ok(result.findings[0].message.includes("connection refused"));
  });

  test("provider 返回坏数据 → GATE_UNAVAILABLE（fail-closed）", async () => {
    const provider = {
      name: "stub",
      // @ts-ignore 故意返回坏形状
      check: async () => ({ foo: "bar" }),
    };
    const result = await failClosedGate(provider).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "GATE_UNAVAILABLE");
    assert.ok(result.findings[0].message.includes("malformed"));
  });
});

// ── requiresGate 规则 ────────────────────────────────────
describe("T9: requiresGate 规则", () => {
  test("writeFile 需要门禁，toolStart 不需要", () => {
    assert.equal(requiresGate("train.action.writeFile"), true);
    assert.equal(requiresGate("train.action.toolStart"), false);
    assert.equal(requiresGate("train.approval.hitl"), false);
  });
});

// ── nornpass provider 映射 ───────────────────────────────
describe("T9: nornpass provider", () => {
  const input = {
    phase: "pre",
    nodeId: "n1",
    nodeType: "train.action.writeFile",
    action: "writeFile",
    payload: { path: "a.ts" },
  };

  test("verdict=pass → passed", async () => {
    const mod = { run: async () => ({ verdict: "pass", traceId: "t-1" }) };
    const result = await createNornpassGate(mod).check(input);
    assert.equal(result.passed, true);
    assert.equal(result.provider, "nornpass");
    assert.equal(result.traceId, "t-1");
  });

  test("verdict=block + finding 对象 → 映射 findings", async () => {
    const mod = {
      run: async () => ({
        verdict: "block",
        finding: { rule: "secret-lock", message: "检测到密钥泄漏" },
      }),
    };
    const result = await createNornpassGate(mod).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "secret-lock");
    assert.equal(result.findings[0].message, "检测到密钥泄漏");
  });

  test("verdict=block + finding 字符串 → 降级映射", async () => {
    const mod = { run: async () => ({ verdict: "block", finding: "plain string reason" }) };
    const result = await createNornpassGate(mod).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].message, "plain string reason");
  });

  test("verdict=block 无 finding → 占位 finding（可定位）", async () => {
    const mod = { run: async () => ({ verdict: "block" }) };
    const result = await createNornpassGate(mod).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "NORNPASS_BLOCK");
  });

  test("verdict 未知 → NORNPASS_MALFORMED 防御性 block", async () => {
    const mod = { run: async () => ({ verdict: "weird" }) };
    const result = await createNornpassGate(mod).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "NORNPASS_MALFORMED");
  });

  test("scenario 带组合级场景域 dogfood-mistcode", async () => {
    let captured = null;
    const mod = {
      run: async (inp) => {
        captured = inp;
        return { verdict: "pass" };
      },
    };
    await createNornpassGate(mod).check(input);
    assert.equal(captured.task, "writeFile");
    assert.equal(captured.scenario.domain, "dogfood-mistcode");
  });
});

// ── 引擎集成：writeFile 被 block ─────────────────────────
describe("T9: 引擎集成（门禁拦截）", () => {
  function setupBlockingWorkflow(gate) {
    clearAll(db);
    const gatedEngine = new MoventumEngine(db, { gate });

    const def = {
      id: "wf-gate",
      name: "门禁",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("write"),
          type: "train.action.writeFile",
          name: "写文件",
          params: { path: "/etc/hosts", content: "malicious" },
        },
      ],
      entryNodeId: asTrainId("write"),
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: true },
    };
    insertDefinition(db, { id: def.id, name: def.name, definition: JSON.stringify(def) });
    gatedEngine.registerDefinition(def);

    return { gatedEngine, run: () => gatedEngine.run(gatedEngine.createInstance("wf-gate", {})) };
  }

  test("block → 实例 error + GATE_BLOCKED + finding 落库可定位", async () => {
    const gate = {
      name: "stub-gate",
      check: async () => ({
        passed: false,
        findings: [{ rule: "secret-lock", message: "越权写出 /etc/hosts" }],
        provider: "stub-gate",
      }),
    };

    const { run } = setupBlockingWorkflow(failClosedGate(gate));
    const result = await run();

    assert.equal(result.status, "error");
    assert.ok(result.error);
    assert.equal(result.error.code, "GATE_BLOCKED");
    assert.ok(result.error.message.includes("secret-lock"));
    assert.ok(result.error.message.includes("越权写出 /etc/hosts"));

    // finding 落库：node_executions 里 status=error，output 带 findings
    const instanceId = result.id;
    const execs = getNodeExecutions(db, instanceId);
    assert.equal(execs.length, 1);
    assert.equal(execs[0].status, "error");
    const output = JSON.parse(execs[0].output);
    assert.equal(output.provider, "stub-gate");
    assert.equal(output.findings[0].rule, "secret-lock");
  });

  test("gate 异常 → fail-closed 拒绝（实例 error，不执行节点）", async () => {
    const gate = {
      name: "broken-gate",
      check: async () => {
        throw new Error("gate down");
      },
    };

    const { run } = setupBlockingWorkflow(failClosedGate(gate));
    const result = await run();

    assert.equal(result.status, "error");
    assert.equal(result.error.code, "GATE_BLOCKED");
    assert.ok(result.error.message.includes("GATE_UNAVAILABLE"));
    assert.ok(result.error.message.includes("gate down"));
  });

  test("pass → 正常执行（无 handler 则 skipped，不拦截）", async () => {
    const gate = {
      name: "ok-gate",
      check: async () => ({ passed: true, findings: [], provider: "ok-gate" }),
    };

    const { run } = setupBlockingWorkflow(failClosedGate(gate));
    const result = await run();

    // writeFile 无 handler 注册 → skipped，但门禁没拦
    assert.equal(result.status, "success");
    const execs = getNodeExecutions(db, result.id);
    assert.equal(execs[0].status, "skipped");
  });
});
