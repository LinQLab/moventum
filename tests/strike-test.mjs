/**
 * Moventum Strike — event contract + reporter + sinks + engine integration tests (T10).
 *
 * node tests/strike-test.mjs
 *
 * Coverage:
 *   contract: isStrikeEvent guard, four event kinds' fields
 *   reporter: enqueue/flush/failure re-enqueue/queue cap/final flush on stop
 *   sinks: memorySink, fileSink (JSONL readable back), httpSink skeleton (exceptions swallowed by the reporter)
 *   engine: started+terminal event sequence; HITL → waiting+resolved; error scenarios
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const tmpDir = join(process.cwd(), ".test-moventum-strike-" + process.pid);
process.env.MOVENTUM_DATA_DIR = tmpDir;

import { initBarrel, insertDefinition, clearAll } from "../src/barrel/repository.ts";
import { MoventumEngine, registerHandler } from "../src/escapement/engine.ts";
import { isStrikeEvent } from "../src/strike/events.ts";
import { memorySink, fileSink, httpSink } from "../src/strike/sinks.ts";
import { StrikeReporter } from "../src/strike/reporter.ts";
import { asTrainId } from "../src/train/types.ts";

let db;
let engine;

before(() => {
  db = initBarrel();
  engine = new MoventumEngine(db);
});

after(() => {
  if (db) db.close();
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

// ── Test handlers ────────────────────────────────────────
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

function insertSimpleWorkflow(engineRef, id, nodes, entryId) {
  const def = {
    id,
    name: id,
    version: "1.0.0",
    nodes,
    entryNodeId: asTrainId(entryId),
    settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
  };
  insertDefinition(db, { id: def.id, name: def.name, definition: JSON.stringify(def) });
  engineRef.registerDefinition(def);
}

// ── Contract ─────────────────────────────────────────────
describe("T10: StrikeEvent contract", () => {
  test("four event kinds discriminate", () => {
    assert.ok(isStrikeEvent({ kind: "instance.started", instanceId: "i", workflowId: "w", ts: "t" }));
    assert.ok(isStrikeEvent({ kind: "instance.waiting", instanceId: "i", nodeId: "n", reason: "r", ts: "t" }));
    assert.ok(isStrikeEvent({ kind: "instance.resolved", instanceId: "i", nodeId: "n", decision: "allow", ts: "t" }));
    assert.ok(isStrikeEvent({ kind: "instance.terminal", instanceId: "i", outcome: "success", ts: "t" }));
    assert.ok(!isStrikeEvent({ kind: "bogus" }));
    assert.ok(!isStrikeEvent(null));
    assert.ok(!isStrikeEvent("instance.started"));
  });
});

// ── reporter ─────────────────────────────────────────────
describe("T10: StrikeReporter", () => {
  test("emit enqueues → flush pushes to sink", async () => {
    const { events, sink } = memorySink();
    const reporter = new StrikeReporter(sink, { flushIntervalMs: 0 });

    reporter.emit({ kind: "instance.started", instanceId: "i1", workflowId: "w1", ts: "t" });
    assert.equal(reporter.stats().queued, 1);
    assert.equal(events.length, 0); // not flushed yet

    await reporter.flush();
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "instance.started");
    assert.equal(reporter.stats().flushed, 1);
  });

  test("sink failure → re-enqueue → next flush retry succeeds", async () => {
    let failNext = true;
    const delivered = [];
    const flakySink = {
      emit(event) {
        if (failNext) throw new Error("endpoint down");
        delivered.push(event);
      },
    };
    const reporter = new StrikeReporter(flakySink, { flushIntervalMs: 0 });

    reporter.emit({ kind: "instance.started", instanceId: "i1", workflowId: "w", ts: "t" });
    await reporter.flush(); // fails
    assert.equal(delivered.length, 0);
    assert.equal(reporter.stats().queued, 1); // re-enqueued

    failNext = false;
    await reporter.flush(); // retry succeeds
    assert.equal(delivered.length, 1);
    assert.equal(reporter.stats().queued, 0);
  });

  test("queue cap drops the oldest", () => {
    const { sink } = memorySink();
    const reporter = new StrikeReporter(sink, { maxQueue: 3, flushIntervalMs: 0 });

    for (let i = 0; i < 5; i++) {
      reporter.emit({ kind: "instance.terminal", instanceId: `i${i}`, outcome: "success", ts: "t" });
    }
    assert.equal(reporter.stats().queued, 3);
    assert.equal(reporter.stats().dropped, 2);
  });

  test("stop performs one final flush", async () => {
    const { events, sink } = memorySink();
    const reporter = new StrikeReporter(sink, { flushIntervalMs: 0 });

    reporter.emit({ kind: "instance.started", instanceId: "i1", workflowId: "w", ts: "t" });
    await reporter.stop();
    assert.equal(events.length, 1);
  });

  test("httpSink skeleton: exceptions swallowed by the reporter, events retained in queue", async () => {
    const reporter = new StrikeReporter(httpSink({ endpoint: "http://localhost/x" }), { flushIntervalMs: 0 });
    reporter.emit({ kind: "instance.started", instanceId: "i1", workflowId: "w", ts: "t" });

    await reporter.flush(); // unreachable endpoint → fetch throws
    assert.equal(reporter.stats().queued, 1); // retained, not dropped
    assert.ok(reporter.stats().flushed === 0);
  });

  test("httpSink POSTs to a receiver; non-2xx throws (reporter re-enqueues)", async () => {
    const received = [];
    let mode = "ok";
    const fetchImpl = async (endpoint, init) => {
      received.push({ endpoint, body: JSON.parse(init.body) });
      return { ok: mode === "ok", status: mode === "ok" ? 202 : 500 };
    };
    const sink = httpSink({ endpoint: "http://fleet.test/api/strike", fetchImpl });

    await sink.emit({ kind: "instance.started", instanceId: "i9", workflowId: "w9", ts: "t" });
    assert.equal(received.length, 1);
    assert.equal(received[0].body.kind, "instance.started");
    assert.equal(received[0].endpoint, "http://fleet.test/api/strike");

    mode = "fail";
    await assert.rejects(
      () => sink.emit({ kind: "instance.terminal", instanceId: "i9", outcome: "error", ts: "t" }),
      /HTTP 500/,
    );
  });
});

// ── sinks ────────────────────────────────────────────────
describe("T10: sinks", () => {
  test("fileSink writes JSONL readable back", async () => {
    const filePath = join(tmpDir, "strike-log", "events.jsonl");
    const sink = fileSink(filePath);

    sink.emit({ kind: "instance.started", instanceId: "i1", workflowId: "w1", ts: "2026-12-04T10:00:00Z" });
    sink.emit({ kind: "instance.terminal", instanceId: "i1", outcome: "success", ts: "2026-12-04T10:00:05Z" });

    const lines = readFileSync(filePath, "utf-8").trim().split("\n");
    assert.equal(lines.length, 2);
    const first = JSON.parse(lines[0]);
    assert.equal(first.kind, "instance.started");
    assert.equal(first.workflowId, "w1");
  });
});

// ── Engine integration ───────────────────────────────────
describe("T10: engine integration (Strike emission)", () => {
  test("successful workflow → started + terminal(success)", async () => {
    clearAll(db);
    const { events, sink } = memorySink();
    const strikeEngine = new MoventumEngine(db, { strike: sink });

    insertSimpleWorkflow(strikeEngine, "wf-strike-ok", [
      { id: asTrainId("step1"), type: "train.action.toolStart", name: "Step 1", params: {} },
    ], "step1");

    const instanceId = strikeEngine.createInstance("wf-strike-ok", {});
    const result = await strikeEngine.run(instanceId);
    assert.equal(result.status, "success");

    assert.equal(events.length, 2);
    assert.equal(events[0].kind, "instance.started");
    assert.equal(events[0].instanceId, instanceId);
    assert.equal(events[0].workflowId, "wf-strike-ok");
    assert.equal(events[1].kind, "instance.terminal");
    assert.equal(events[1].outcome, "success");
  });

  test("HITL → waiting; resume allow → resolved + terminal(success)", async () => {
    clearAll(db);
    const { events, sink } = memorySink();
    const strikeEngine = new MoventumEngine(db, { strike: sink });

    insertSimpleWorkflow(strikeEngine, "wf-strike-hitl", [
      {
        id: asTrainId("approve"),
        type: "train.approval.hitl",
        name: "Approval",
        params: { reason: "dangerous write" },
        next: [asTrainId("step")],
      },
      { id: asTrainId("step"), type: "train.action.toolResult", name: "Execute", params: {}, dependsOn: [asTrainId("approve")] },
    ], "approve");

    const instanceId = strikeEngine.createInstance("wf-strike-hitl", {});

    const waiting = await strikeEngine.run(instanceId);
    assert.equal(waiting.status, "waiting");
    const waitingEv = events.find((e) => e.kind === "instance.waiting");
    assert.ok(waitingEv);
    assert.equal(waitingEv.nodeId, "approve");
    assert.equal(waitingEv.reason, "dangerous write");

    const result = await strikeEngine.resume(instanceId, "allow");
    assert.equal(result.status, "success");

    const resolvedEv = events.find((e) => e.kind === "instance.resolved");
    assert.ok(resolvedEv);
    assert.equal(resolvedEv.decision, "allow");
    const terminal = events.find((e) => e.kind === "instance.terminal");
    assert.ok(terminal);
    assert.equal(terminal.outcome, "success");
  });

  test("resume deny → resolved(deny) + terminal(canceled)", async () => {
    clearAll(db);
    const { events, sink } = memorySink();
    const strikeEngine = new MoventumEngine(db, { strike: sink });

    insertSimpleWorkflow(strikeEngine, "wf-strike-deny", [
      { id: asTrainId("approve"), type: "train.approval.hitl", name: "Approval", params: {} },
    ], "approve");

    const instanceId = strikeEngine.createInstance("wf-strike-deny", {});
    await strikeEngine.run(instanceId);
    const result = await strikeEngine.resume(instanceId, "deny");
    assert.equal(result.status, "canceled");

    const resolvedEv = events.find((e) => e.kind === "instance.resolved");
    assert.equal(resolvedEv.decision, "deny");
    const terminal = events.find((e) => e.kind === "instance.terminal");
    assert.equal(terminal.outcome, "canceled");
  });

  test("node failure → terminal(error)", async () => {
    clearAll(db);
    const { events, sink } = memorySink();
    const strikeEngine = new MoventumEngine(db, { strike: sink });

    registerHandler("train.action.toolStart", async () => {
      throw new Error("boom");
    });

    insertSimpleWorkflow(strikeEngine, "wf-strike-err", [
      { id: asTrainId("bad"), type: "train.action.toolStart", name: "Bad node", params: {} },
    ], "bad");

    const instanceId = strikeEngine.createInstance("wf-strike-err", {});
    const result = await strikeEngine.run(instanceId);
    assert.equal(result.status, "error");

    const started = events.find((e) => e.kind === "instance.started");
    const terminal = events.find((e) => e.kind === "instance.terminal");
    assert.ok(started);
    assert.equal(terminal.outcome, "error");

    // Restore the handler
    registerHandler("train.action.toolStart", async (node) => ({
      nodeId: node.id,
      status: "success",
      output: { ok: true },
      durationMs: 5,
      timestamp: new Date().toISOString(),
    }));
  });

  test("StrikeReporter as emitter: emit enqueues synchronously without throwing", async () => {
    clearAll(db);
    const { events, sink } = memorySink();
    const reporter = new StrikeReporter(sink, { flushIntervalMs: 0 });
    const strikeEngine = new MoventumEngine(db, { strike: reporter });

    insertSimpleWorkflow(strikeEngine, "wf-strike-rep", [
      { id: asTrainId("s1"), type: "train.action.toolStart", name: "Step", params: {} },
    ], "s1");

    const instanceId = strikeEngine.createInstance("wf-strike-rep", {});
    await strikeEngine.run(instanceId);
    await reporter.stop();

    assert.equal(events.length, 2); // started + terminal
  });
});
