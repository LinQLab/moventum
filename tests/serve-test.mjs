/**
 * Moventum WebUI serve — 端到端测试（T-SERVE）。
 *
 * node tests/serve-test.mjs
 *
 * 场景（零依赖 HTTP 冒烟 + 审批闭环）：
 *   1. GET /            → 单文件 HTML
 *   2. GET /api/instances → 初始为空
 *   3. POST /api/run    → log 工作流 → 轮询到 success
 *   4. POST /api/run    → HITL 工作流 → waiting → POST approve allow → success
 *   5. POST /api/run    → 非法定义 → 400 fail-closed
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const dataDir = mkdtempSync(join(tmpdir(), "moventum-serve-data-"));
process.env.MOVENTUM_DATA_DIR = dataDir;

const { startServe } = await import("../src/serve/server.ts");

let handle;

before(async () => {
  handle = await startServe({ port: 0 }); // 随机端口
});

after(async () => {
  if (handle) await handle.close();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

const base = () => `http://127.0.0.1:${handle.port}`;

function waitUntil(predicate, { timeoutMs = 8000, stepMs = 120 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = async () => {
      try {
        if (await predicate()) return resolve(true);
      } catch (e) {
        return reject(e);
      }
      if (Date.now() - started > timeoutMs) return reject(new Error("waitUntil timeout"));
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

async function getInstanceStatus(id) {
  const res = await fetch(`${base()}/api/instances/${id}`);
  const body = await res.json();
  return body.instance.status;
}

describe("moventum serve", () => {
  test("GET / serves the single-file webui", async () => {
    const res = await fetch(`${base()}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /moventum/);
    assert.match(html, /New Run/);
  });

  test("GET /api/instances starts empty", async () => {
    const res = await fetch(`${base()}/api/instances`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.instances.length, 0);
  });

  test("POST /api/run executes a log workflow to success", async () => {
    const workflow = {
      id: "serve-hello",
      name: "Serve Hello",
      version: "1.0.0",
      nodes: [
        { id: "say", type: "train.action.log", name: "Say", params: { message: "hi" } },
      ],
      entryNodeId: "say",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const res = await fetch(`${base()}/api/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow }),
    });
    assert.equal(res.status, 200);
    const { instanceId } = await res.json();
    assert.ok(instanceId);

    await waitUntil(async () => (await getInstanceStatus(instanceId)) === "success");

    // 终态必须落 finished_at（UI 的 Took 依赖它）
    const detailRes = await fetch(`${base()}/api/instances/${instanceId}`);
    const detail = await detailRes.json();
    assert.ok(detail.instance.finished_at, "terminal instance must have finished_at");
  });

  test("full approval loop: waiting → approve allow → success", async () => {
    const workflow = {
      id: "serve-approval",
      name: "Serve Approval",
      version: "1.0.0",
      nodes: [
        { id: "hold", type: "train.approval.hitl", name: "Hold", params: { reason: "webui approval" } },
      ],
      entryNodeId: "hold",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const res = await fetch(`${base()}/api/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow }),
    });
    const { instanceId } = await res.json();

    await waitUntil(async () => (await getInstanceStatus(instanceId)) === "waiting");

    // 列表里可见（前端网格数据源）
    const listRes = await fetch(`${base()}/api/instances`);
    const list = (await listRes.json()).instances;
    assert.ok(list.some((r) => r.id === instanceId && r.status === "waiting"));

    // 审批 → success
    const approveRes = await fetch(`${base()}/api/instances/${instanceId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "allow" }),
    });
    assert.equal(approveRes.status, 200);
    const approveBody = await approveRes.json();
    assert.equal(approveBody.status, "success");
  });

  test("POST /api/run rejects invalid definitions (fail-closed)", async () => {
    const res = await fetch(`${base()}/api/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow: { id: "bad", nodes: [] } }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /invalid/);
  });

  test("POST cancel: running instance → canceled, remaining nodes skipped", async () => {
    const workflow = {
      id: "serve-cancel",
      name: "Serve Cancel",
      version: "1.0.0",
      nodes: [
        { id: "a", type: "train.action.wait", name: "Slow A", params: { ms: 400 }, idempotent: true, next: ["b"] },
        { id: "b", type: "train.action.log", name: "After cancel", params: { message: "should not run" } },
      ],
      entryNodeId: "a",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const res = await fetch(`${base()}/api/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow }),
    });
    const { instanceId } = await res.json();

    await waitUntil(async () => (await getInstanceStatus(instanceId)) === "running");

    const cancelRes = await fetch(`${base()}/api/instances/${instanceId}/cancel`, { method: "POST" });
    assert.equal(cancelRes.status, 200);
    const cancelBody = await cancelRes.json();
    assert.equal(cancelBody.status, "canceled");

    // run 循环在节点 a 完成后的边界停住，b 不执行
    await waitUntil(async () => {
      const detail = await (await fetch(`${base()}/api/instances/${instanceId}`)).json();
      return detail.executions.some((e) => e.node_id === "a" && e.status === "success");
    });
    const detail = await (await fetch(`${base()}/api/instances/${instanceId}`)).json();
    assert.equal(detail.instance.status, "canceled");
    assert.ok(!detail.executions.some((e) => e.node_id === "b"), "node b must not execute after cancel");
    assert.ok(detail.instance.finished_at, "canceled instance must have finished_at");
  });

  test("POST cancel: terminal instance → error", async () => {
    // serve-hello 的实例已是 success
    const list = (await (await fetch(`${base()}/api/instances`)).json()).instances;
    const done = list.find((r) => r.status === "success");
    if (!done) return; // 前置用例未跑时跳过（不硬依赖执行顺序）
    const res = await fetch(`${base()}/api/instances/${done.id}/cancel`, { method: "POST" });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.match(body.error, /terminal/);
  });

  test("GET /api/instances keeps active instances visible beyond the 50-terminal cap", async () => {
    // 直接往 Barrel 灌 55 个 success 实例 + 1 个 waiting，waiting 必须仍出现在列表里
    const { initBarrel, insertInstance, upsertDefinition, clearAll } = await import("../src/barrel/repository.ts");
    // serve 用的是它自己 initBarrel 的连接；此处拿同一数据目录重新打开
    const db2 = initBarrel();
    upsertDefinition(db2, { id: "cap-test", name: "Cap Test", version: "1.0.0", definition: "{}" });
    for (let i = 0; i < 55; i++) {
      insertInstance(db2, { id: `cap-done-${i}`, workflow_id: "cap-test", status: "success" });
    }
    insertInstance(db2, { id: "cap-waiting", workflow_id: "cap-test", status: "waiting", current_node_id: "hold" });
    db2.close();

    const list = (await (await fetch(`${base()}/api/instances`)).json()).instances;
    assert.ok(list.some((r) => r.id === "cap-waiting"), "waiting instance must not be pushed out by 55 terminal rows");
  });

  test("GET /api/instances includes approval_reason for waiting instances", async () => {
    const res = await fetch(`${base()}/api/instances`);
    const body = await res.json();
    const waiting = body.instances.filter((r) => r.status === "waiting");
    // 第 4 个用例留下的 waiting 实例（在 approve 前，此处可能已被 approve）——
    // 再造一个并断言 reason 存在
    const wf = {
      id: "serve-reason",
      name: "Serve Reason",
      version: "1.0.0",
      nodes: [
        { id: "hold", type: "train.approval.hitl", name: "Hold", params: { reason: "verify ui reason display" } },
      ],
      entryNodeId: "hold",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const runRes = await fetch(`${base()}/api/run`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow: wf }),
    });
    const { instanceId } = await runRes.json();
    await waitUntil(async () => (await getInstanceStatus(instanceId)) === "waiting");

    const listRes = await fetch(`${base()}/api/instances`);
    const list = (await listRes.json()).instances;
    const row = list.find((r) => r.id === instanceId);
    assert.ok(row, "waiting instance should be listed");
    assert.equal(row.approval_reason, "verify ui reason display");
    // 非 waiting 行不带该字段
    const done = list.find((r) => r.status === "success");
    if (done) assert.equal(done.approval_reason, undefined);
    assert.ok(waiting.length >= 0); // 前段查询保持无异常
  });

  test("GET /vendor/* serves vendored CodeMirror assets", async () => {
    const js = await fetch(`${base()}/vendor/codemirror.min.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /CodeMirror/);
    const css = await fetch(`${base()}/vendor/codemirror.min.css`);
    assert.equal(css.status, 200);
    const mode = await fetch(`${base()}/vendor/json-mode.min.js`);
    assert.equal(mode.status, 200);
    // 路径穿越防护
    const evil = await fetch(`${base()}/vendor/..%2F..%2Fserver.ts`);
    assert.equal(evil.status, 404);
  });

  test("CLI serve branch: moventum serve boots the webui (cycle-break regression)", async () => {
    const cliPath = fileURLToPath(new URL("../src/cli/cli.ts", import.meta.url));
    const child = spawn(process.execPath, [cliPath, "serve", "--port", "0"], {
      env: { ...process.env, MOVENTUM_DATA_DIR: dataDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      // 等 CLI 打印实际端口（--port 0 → 随机端口，从 stdout 解析）
      const port = await new Promise((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error(`serve did not report a port; stdout=${buf}`)), 10_000);
        child.stdout.on("data", (c) => {
          buf += c;
          const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/);
          if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        });
        child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`serve exited early: ${code}`)); });
      });
      // TLA 死锁回归：进程必须真正持有服务（可响应请求）
      const res = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(res.status, 200);
    } finally {
      child.kill();
    }
  });

  test("unknown route → 404 JSON", async () => {
    const res = await fetch(`${base()}/api/nope`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.ok(body.error);
  });
});
