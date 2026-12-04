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

  test("unknown route → 404 JSON", async () => {
    const res = await fetch(`${base()}/api/nope`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.ok(body.error);
  });
});
