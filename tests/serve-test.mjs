/**
 * Moventum WebUI serve — end-to-end tests (T-SERVE).
 *
 * node tests/serve-test.mjs
 *
 * Scenarios (zero-dependency HTTP smoke + approval loop):
 *   1. GET /            → single-file HTML
 *   2. GET /api/instances → initially empty
 *   3. POST /api/run    → log workflow → poll to success
 *   4. POST /api/run    → HITL workflow → waiting → POST approve allow → success
 *   5. POST /api/run    → invalid definition → 400 fail-closed
 *   6. GET /api/definitions(/:id) → definition library + rerun round-trip
 *   7. POST /api/validate → structured validation, no side effects
 *   8. POST /api/instances/:id/retry → fork failed instance, inherit nodes, resume
 *   9. GET /api/events → global audit trail (merged, newest first)
 *  10. GET /api/templates → scenario template library (bundled JSON + doc summaries)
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
  handle = await startServe({ port: 0 }); // random port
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

    // Terminal must stamp finished_at (the UI's Took depends on it)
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

    // Visible in the list (the frontend grid data source)
    const listRes = await fetch(`${base()}/api/instances`);
    const list = (await listRes.json()).instances;
    assert.ok(list.some((r) => r.id === instanceId && r.status === "waiting"));

    // Approval → success
    const approveRes = await fetch(`${base()}/api/instances/${instanceId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "allow" }),
    });
    assert.equal(approveRes.status, 200);
    const approveBody = await approveRes.json();
    assert.equal(approveBody.status, "success");
  });

  test("GET /api/definitions lists imported definitions; :id returns the workflow JSON", async () => {
    const res = await fetch(`${base()}/api/definitions`);
    assert.equal(res.status, 200);
    const body = await res.json();
    const row = body.definitions.find((d) => d.id === "serve-hello");
    assert.ok(row, "definition imported via /api/run must be listed");
    assert.equal(row.name, "Serve Hello");
    assert.ok(row.created_at);
    assert.equal(row.workflow, undefined, "list must not carry the definition body");

    const one = await fetch(`${base()}/api/definitions/serve-hello`);
    assert.equal(one.status, 200);
    const oneBody = await one.json();
    assert.equal(oneBody.workflow.id, "serve-hello");
    assert.ok(Array.isArray(oneBody.workflow.nodes));

    const missing = await fetch(`${base()}/api/definitions/ghost`);
    assert.equal(missing.status, 404);
  });

  test("rerun flow: definition detail can be posted back to /api/run", async () => {
    const one = await (await fetch(`${base()}/api/definitions/serve-hello`)).json();
    const res = await fetch(`${base()}/api/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow: one.workflow }),
    });
    assert.equal(res.status, 200);
    const { instanceId } = await res.json();
    await waitUntil(async () => (await getInstanceStatus(instanceId)) === "success");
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

    // The run loop stops at the boundary after node a completes; b never executes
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
    // The serve-hello instance is already success
    const list = (await (await fetch(`${base()}/api/instances`)).json()).instances;
    const done = list.find((r) => r.status === "success");
    if (!done) return; // skip when earlier cases have not run (no hard dependency on execution order)
    const res = await fetch(`${base()}/api/instances/${done.id}/cancel`, { method: "POST" });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.match(body.error, /terminal/);
  });

  test("GET /api/instances keeps active instances visible beyond the 50-terminal cap", async () => {
    // Pour 55 success instances + 1 waiting straight into the Barrel; waiting must still appear in the list
    const { initBarrel, insertInstance, upsertDefinition, clearAll } = await import("../src/barrel/repository.ts");
    // serve uses its own initBarrel connection; here reopen the same data directory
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
    // The waiting instance left by case 4 (before approve; it may already be approved here) —
    // create another one and assert the reason field exists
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
    // Non-waiting rows do not carry the field
    const done = list.find((r) => r.status === "success");
    if (done) assert.equal(done.approval_reason, undefined);
    assert.ok(waiting.length >= 0); // queries above stayed exception-free
  });

  test("POST /api/validate returns structured errors without side effects", async () => {
    const good = {
      id: "validate-good",
      name: "Validate Good",
      version: "1.0.0",
      nodes: [{ id: "a", type: "train.action.log", name: "A", params: { message: "hi" } }],
      entryNodeId: "a",
    };
    const okRes = await fetch(`${base()}/api/validate`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow: good }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.valid, true);
    assert.deepEqual(okBody.errors, []);
    assert.deepEqual(okBody.warnings, [], "fully linked definition carries no warnings");

    // unreachable node → warning in the payload (the editor lint renders it yellow, non-blocking)
    const warnDef = {
      ...good,
      nodes: [
        ...good.nodes,
        { id: "orphan", type: "train.action.log", name: "Orphan", params: {} },
      ],
    };
    const warnRes = await fetch(`${base()}/api/validate`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow: warnDef }),
    });
    const warnBody = await warnRes.json();
    assert.equal(warnBody.valid, true, "warning must not block");
    assert.ok(warnBody.warnings.some((w) => w.path === "nodes.orphan" && /unreachable/.test(w.message)));

    const bad = { ...good, entryNodeId: "ghost" };
    const badRes = await fetch(`${base()}/api/validate`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow: bad }),
    });
    assert.equal(badRes.status, 200, "validation result itself is a 200 resource");
    const badBody = await badRes.json();
    assert.equal(badBody.valid, false);
    assert.ok(badBody.errors.some((e) => e.path === "entryNodeId" && /not found/.test(e.message)));

    // Nothing must have been imported or executed
    const defs = (await (await fetch(`${base()}/api/definitions`)).json()).definitions;
    assert.ok(!defs.some((d) => d.id === "validate-good"), "validate must not import the definition");

    const malformed = await fetch(`${base()}/api/validate`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nope: true }),
    });
    assert.equal(malformed.status, 400);
  });

  test("POST retry: fork a failed instance, inherit completed nodes, resume at the failure", async () => {
    const realFile = fileURLToPath(new URL("../package.json", import.meta.url));
    const wf = {
      id: "retry-chain",
      name: "Retry Chain",
      version: "1.0.0",
      nodes: [
        { id: "a", type: "train.action.log", name: "A", params: { message: "step-a" }, next: ["b"] },
        { id: "b", type: "train.action.readFile", name: "B", params: { path: "" }, next: ["c"] }, // fails: path required
        { id: "c", type: "train.action.log", name: "C", params: { message: "step-c" } },
      ],
      entryNodeId: "a",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const runRes = await fetch(`${base()}/api/run`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflow: wf }),
    });
    const { instanceId: parentId } = await runRes.json();
    await waitUntil(async () => (await getInstanceStatus(parentId)) === "error");

    // Parent detail: a=success, b=error, c never ran
    const parentDetail = await (await fetch(`${base()}/api/instances/${parentId}`)).json();
    const parentA = parentDetail.executions.find((e) => e.node_id === "a");
    assert.equal(parentA.status, "success");
    assert.ok(parentDetail.executions.some((e) => e.node_id === "b" && e.status === "error"));
    assert.ok(!parentDetail.executions.some((e) => e.node_id === "c"));

    // Retry with a params override fixing node b
    const retryRes = await fetch(`${base()}/api/instances/${parentId}/retry`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ overrides: { b: { params: { path: realFile } } } }),
    });
    assert.equal(retryRes.status, 200);
    const { instanceId: childId } = await retryRes.json();
    assert.notEqual(childId, parentId, "retry must fork a new instance");
    await waitUntil(async () => (await getInstanceStatus(childId)) === "success");

    // Parent stays terminal error (history immutable, no resurrection)
    assert.equal(await getInstanceStatus(parentId), "error");

    // Child detail: a inherited (same timestamp/duration as parent — not re-executed), b/c fresh
    const childDetail = await (await fetch(`${base()}/api/instances/${childId}`)).json();
    const childA = childDetail.executions.find((e) => e.node_id === "a");
    assert.equal(childA.status, "success");
    assert.equal(childA.timestamp, parentA.timestamp, "inherited node keeps the parent's execution record");
    assert.equal(childA.duration_ms, parentA.duration_ms);
    assert.ok(childDetail.executions.some((e) => e.node_id === "b" && e.status === "success"), "fixed node must succeed");
    assert.ok(childDetail.executions.some((e) => e.node_id === "c" && e.status === "success"), "downstream must run after retry");
    assert.ok(childDetail.instance.id.startsWith("retry-chain-retry-"), "overridden retry snapshots a new definition id");

    // The snapshot definition landed in the library
    const defs = (await (await fetch(`${base()}/api/definitions`)).json()).definitions;
    assert.ok(defs.some((d) => d.id === childDetail.instance.workflow_id && /retry/.test(d.name)));

    // Retrying a non-error instance must be rejected
    const badRetry = await fetch(`${base()}/api/instances/${childId}/retry`, { method: "POST" });
    assert.equal(badRetry.status, 500);
    assert.match((await badRetry.json()).error, /only failed/);
  });

  test("GET /api/events merges instance, node and approval events, newest first", async () => {
    const res = await fetch(`${base()}/api/events?limit=200`);
    assert.equal(res.status, 200);
    const { events } = await res.json();
    assert.ok(Array.isArray(events) && events.length > 0, "earlier cases produced events");

    // Shape: every event carries the common fields
    for (const e of events) {
      assert.ok(e.ts, "event must have ts");
      assert.ok(["instance", "node", "approval"].includes(e.kind), "kind must be one of the three sources");
      assert.ok(e.instance_id, "event must reference an instance");
    }
    // Ordering: ts descending (lexicographic = chronological for SQLite datetime strings)
    for (let i = 1; i < events.length; i++) {
      assert.ok(events[i - 1].ts >= events[i].ts, "events must be newest first");
    }
    // Coverage: earlier scenarios must show up in all three kinds
    assert.ok(events.some((e) => e.kind === "node"), "node executions recorded");
    assert.ok(events.some((e) => e.kind === "approval"), "approval decisions recorded");
    // limit is honored
    const one = await (await fetch(`${base()}/api/events?limit=1`)).json();
    assert.equal(one.events.length, 1);
    // Nonsense limit fails closed to the default instead of throwing
    const weird = await (await fetch(`${base()}/api/events?limit=99999`)).json();
    assert.ok(weird.events.length <= 500);
  });

  test("GET /api/templates serves the scenario template library with doc summaries", async () => {
    const res = await fetch(`${base()}/api/templates`);
    assert.equal(res.status, 200);
    const { templates } = await res.json();
    assert.ok(Array.isArray(templates) && templates.length >= 3, "at least the three bundled templates");
    const ids = templates.map((t) => t.id);
    for (const expected of ["daily-backup", "safe-cleanup", "release-gate"]) {
      assert.ok(ids.includes(expected), `template ${expected} present`);
    }
    const cleanup = templates.find((t) => t.id === "safe-cleanup");
    assert.ok(cleanup.summary.length > 20, "summary extracted from the sibling .md");
    assert.equal(cleanup.workflow.nodes[1].type, "train.approval.hitl", "workflow body is included");
    // every bundled template must pass the same validation /api/run enforces
    for (const t of templates) {
      const v = await fetch(`${base()}/api/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflow: t.workflow }),
      });
      assert.equal((await v.json()).valid, true, `template ${t.id} validates`);
    }
  });

  test("GET /vendor/* serves vendored CodeMirror assets", async () => {
    const js = await fetch(`${base()}/vendor/codemirror.min.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /CodeMirror/);
    const css = await fetch(`${base()}/vendor/codemirror.min.css`);
    assert.equal(css.status, 200);
    const mode = await fetch(`${base()}/vendor/json-mode.min.js`);
    assert.equal(mode.status, 200);
    // Path traversal protection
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
      // Wait for the CLI to print the actual port (--port 0 → random port, parsed from stdout)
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
      // TLA deadlock regression: the process must actually hold the server (able to respond to requests)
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
