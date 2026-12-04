/**
 * Moventum CLI — 端到端测试（T-CLI）。
 *
 * node tests/cli-test.mjs
 *
 * 完整场景（无代码跑通审批流程）：
 *   1. cmdInit 建表
 *   2. cmdRun 一个含 runShell/writeFile/HITL 的 JSON 工作流 → waiting
 *   3. cmdList 看到 waiting 实例
 *   4. cmdApprove allow → 恢复执行 → success（跨进程语义：新 engine 从 Barrel 读定义）
 *   5. cmdShow 显示节点时间线
 *   另覆盖：runShell 非零退出 → 实例 error；定义校验失败 fail-closed
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 临时数据目录 + 临时工作区
const dataDir = mkdtempSync(join(tmpdir(), "moventum-cli-data-"));
const workDir = mkdtempSync(join(tmpdir(), "moventum-cli-work-"));
process.env.MOVENTUM_DATA_DIR = dataDir;

import { initBarrel, clearAll } from "../src/barrel/repository.ts";
import { cmdInit, cmdRun, cmdList, cmdShow, cmdApprove, loadDefinitionFile } from "../src/cli/cli.ts";

let db;

before(() => {
  db = initBarrel();
});

after(() => {
  if (db) db.close();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { rmSync(workDir, { recursive: true, force: true }); } catch {}
});

// 工作流 JSON：runShell → 写文件 → HITL 审批 → 收尾
// （writeFile 用绝对路径——handler 按进程 cwd 解析相对路径，这是正确行为）
const productPath = join(workDir, "PRODUCT.md");
const workflow = {
  id: "cli-release",
  name: "CLI 发布流程",
  version: "1.0.0",
  nodes: [
    {
      id: "gen",
      type: "train.action.runShell",
      name: "生成内容",
      params: { command: 'node -e "process.stdout.write(\'hello from shell\')"', timeoutMs: 15000 },
      next: ["save"],
    },
    {
      id: "save",
      type: "train.action.writeFile",
      name: "写产物",
      params: { path: productPath, content: "# release notes\n" },
      next: ["approve"],
    },
    {
      id: "approve",
      type: "train.approval.hitl",
      name: "发布审批",
      params: { reason: "确认发布 PRODUCT.md？" },
    },
  ],
  entryNodeId: "gen",
  settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
};

describe("T-CLI: 端到端（run → waiting → approve → success）", () => {
  test("cmdInit 幂等建表", () => {
    const out1 = cmdInit();
    const out2 = cmdInit();
    assert.match(out1, /schema applied/);
    assert.match(out2, /schema applied/);
  });

  test("run：跑到 HITL 卡住 → waiting + 提示 approve 命令", async () => {
    const wfPath = join(workDir, "workflow.json");
    writeFileSync(wfPath, JSON.stringify(workflow));

    const out = await cmdRun(wfPath, db);
    assert.match(out, /waiting for approval/);
    assert.match(out, /moventum approve .* allow/);
    assert.match(out, /approve/); // 卡在审批节点
  });

  test("shell 真跑 + 产物真落盘", () => {
    assert.ok(existsSync(productPath), "writeFile handler should have created PRODUCT.md");
    assert.equal(readFileSync(productPath, "utf-8"), "# release notes\n");
  });

  test("cmdList：可见 waiting 实例", async () => {
    const out = cmdList(db);
    assert.match(out, /⏸/);
    assert.match(out, /cli-release/);
    assert.match(out, /\[waiting\]/);
  });

  test("cmdApprove allow：恢复执行 → success（跨进程语义）", async () => {
    // 从 list 输出解析实例 ID（模拟真实用户操作）
    const listOut = cmdList(db);
    const m = listOut.match(/(cli-release-\d+-[a-z0-9]+)/);
    assert.ok(m, "instance id should appear in list output");
    const instanceId = m[1];

    const out = await cmdApprove(db, instanceId, "allow");
    assert.match(out, /✓ success/);
  });

  test("cmdShow：节点时间线完整（runShell/writeFile 成功）", async () => {
    const listOut = cmdList(db);
    const m = listOut.match(/(cli-release-\d+-[a-z0-9]+)/);
    const instanceId = m[1];

    const out = cmdShow(db, instanceId);
    assert.match(out, /node timeline:/);
    assert.match(out, /生成内容 \(gen\)\s+\[success\]/);
    assert.match(out, /写产物 \(save\)\s+\[success\]/);
    assert.match(out, /\[success\]/);
  });
});

describe("T-CLI: 失败路径", () => {
  test("runShell 非零退出 → 实例 error（fail-fast）", async () => {
    clearAll(db);
    const badWorkflow = {
      id: "cli-bad",
      name: "会失败的流程",
      version: "1.0.0",
      nodes: [
        { id: "boom", type: "train.action.runShell", name: "必失败", params: { command: "node -e \"process.exit(3)\"" } },
      ],
      entryNodeId: "boom",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const wfPath = join(workDir, "bad.json");
    writeFileSync(wfPath, JSON.stringify(badWorkflow));

    const out = await cmdRun(wfPath, db);
    assert.match(out, /✗ error/);
    assert.match(out, /exited 3/);
  });

  test("定义校验失败 → fail-closed，错误带路径定位", async () => {
    const badDef = {
      id: "cli-invalid",
      name: "悬空边",
      version: "1.0.0",
      nodes: [{ id: "a", type: "train.action.log", name: "a", params: {}, next: ["ghost"] }],
      entryNodeId: "a",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const wfPath = join(workDir, "invalid.json");
    writeFileSync(wfPath, JSON.stringify(badDef));

    assert.throws(() => loadDefinitionFile(wfPath), (err) => {
      assert.ok(err.message.includes("workflow definition invalid"));
      assert.ok(err.message.includes("nodes.a.next"));
      return true;
    });
  });

  test("approve 非 waiting 实例 → 明确报错", async () => {
    clearAll(db);
    const okWorkflow = {
      id: "cli-ok",
      name: "直接成功",
      version: "1.0.0",
      nodes: [{ id: "s", type: "train.action.log", name: "日志", params: { message: "hi" } }],
      entryNodeId: "s",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const wfPath = join(workDir, "ok.json");
    writeFileSync(wfPath, JSON.stringify(okWorkflow));

    await cmdRun(wfPath, db);
    const listOut = cmdList(db);
    const m = listOut.match(/(cli-ok-\d+-[a-z0-9]+)/);
    await assert.rejects(
      () => cmdApprove(db, m[1], "allow"),
      /not waiting/,
    );
  });
});
