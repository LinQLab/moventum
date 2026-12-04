/**
 * Moventum Strike — 事件契约 + reporter + sinks + 引擎集成测试（T10）。
 *
 * node tests/strike-test.mjs
 *
 * 覆盖：
 *   契约：isStrikeEvent 守卫、四类事件字段
 *   reporter：入队/flush/失败重入队/队列上限/stop 终 flush
 *   sinks：memorySink、fileSink(JSONL 可读回)、httpSink 骨架（异常被 reporter 吞）
 *   引擎：started+terminal 事件序列；HITL → waiting+resolved；error 场景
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

// ── 测试用 handler ───────────────────────────────────────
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

// ── 契约 ─────────────────────────────────────────────────
describe("T10: StrikeEvent 契约", () => {
  test("四类事件判别", () => {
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
  test("emit 入队 → flush 推 sink", async () => {
    const { events, sink } = memorySink();
    const reporter = new StrikeReporter(sink, { flushIntervalMs: 0 });

    reporter.emit({ kind: "instance.started", instanceId: "i1", workflowId: "w1", ts: "t" });
    assert.equal(reporter.stats().queued, 1);
    assert.equal(events.length, 0); // 未 flush

    await reporter.flush();
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "instance.started");
    assert.equal(reporter.stats().flushed, 1);
  });

  test("sink 失败 → 重入队 → 下次 flush 重试成功", async () => {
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
    await reporter.flush(); // 失败
    assert.equal(delivered.length, 0);
    assert.equal(reporter.stats().queued, 1); // 重入队

    failNext = false;
    await reporter.flush(); // 重试成功
    assert.equal(delivered.length, 1);
    assert.equal(reporter.stats().queued, 0);
  });

  test("队列上限丢最旧", () => {
    const { sink } = memorySink();
    const reporter = new StrikeReporter(sink, { maxQueue: 3, flushIntervalMs: 0 });

    for (let i = 0; i < 5; i++) {
      reporter.emit({ kind: "instance.terminal", instanceId: `i${i}`, outcome: "success", ts: "t" });
    }
    assert.equal(reporter.stats().queued, 3);
    assert.equal(reporter.stats().dropped, 2);
  });

  test("stop 前做最后一次 flush", async () => {
    const { events, sink } = memorySink();
    const reporter = new StrikeReporter(sink, { flushIntervalMs: 0 });

    reporter.emit({ kind: "instance.started", instanceId: "i1", workflowId: "w", ts: "t" });
    await reporter.stop();
    assert.equal(events.length, 1);
  });

  test("httpSink 骨架：异常被 reporter 吞掉，事件滞留队列", async () => {
    const reporter = new StrikeReporter(httpSink({ endpoint: "http://localhost/x" }), { flushIntervalMs: 0 });
    reporter.emit({ kind: "instance.started", instanceId: "i1", workflowId: "w", ts: "t" });

    await reporter.flush(); // httpSink 抛"未实现"
    assert.equal(reporter.stats().queued, 1); // 滞留，未丢
    assert.ok(reporter.stats().flushed === 0);
  });
});

// ── sinks ────────────────────────────────────────────────
describe("T10: sinks", () => {
  test("fileSink 写 JSONL 可读回", async () => {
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

// ── 引擎集成 ─────────────────────────────────────────────
describe("T10: 引擎集成（报时发射）", () => {
  test("成功工作流 → started + terminal(success)", async () => {
    clearAll(db);
    const { events, sink } = memorySink();
    const strikeEngine = new MoventumEngine(db, { strike: sink });

    insertSimpleWorkflow(strikeEngine, "wf-strike-ok", [
      { id: asTrainId("step1"), type: "train.action.toolStart", name: "步骤1", params: {} },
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

  test("HITL → waiting；resume allow → resolved + terminal(success)", async () => {
    clearAll(db);
    const { events, sink } = memorySink();
    const strikeEngine = new MoventumEngine(db, { strike: sink });

    insertSimpleWorkflow(strikeEngine, "wf-strike-hitl", [
      {
        id: asTrainId("approve"),
        type: "train.approval.hitl",
        name: "审批",
        params: { reason: "危险写入" },
        next: [asTrainId("step")],
      },
      { id: asTrainId("step"), type: "train.action.toolResult", name: "执行", params: {}, dependsOn: [asTrainId("approve")] },
    ], "approve");

    const instanceId = strikeEngine.createInstance("wf-strike-hitl", {});

    const waiting = await strikeEngine.run(instanceId);
    assert.equal(waiting.status, "waiting");
    const waitingEv = events.find((e) => e.kind === "instance.waiting");
    assert.ok(waitingEv);
    assert.equal(waitingEv.nodeId, "approve");
    assert.equal(waitingEv.reason, "危险写入");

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
      { id: asTrainId("approve"), type: "train.approval.hitl", name: "审批", params: {} },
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

  test("节点失败 → terminal(error)", async () => {
    clearAll(db);
    const { events, sink } = memorySink();
    const strikeEngine = new MoventumEngine(db, { strike: sink });

    registerHandler("train.action.toolStart", async () => {
      throw new Error("boom");
    });

    insertSimpleWorkflow(strikeEngine, "wf-strike-err", [
      { id: asTrainId("bad"), type: "train.action.toolStart", name: "坏节点", params: {} },
    ], "bad");

    const instanceId = strikeEngine.createInstance("wf-strike-err", {});
    const result = await strikeEngine.run(instanceId);
    assert.equal(result.status, "error");

    const started = events.find((e) => e.kind === "instance.started");
    const terminal = events.find((e) => e.kind === "instance.terminal");
    assert.ok(started);
    assert.equal(terminal.outcome, "error");

    // 恢复 handler
    registerHandler("train.action.toolStart", async (node) => ({
      nodeId: node.id,
      status: "success",
      output: { ok: true },
      durationMs: 5,
      timestamp: new Date().toISOString(),
    }));
  });

  test("StrikeReporter 作为 emitter：emit 同步入队不抛错", async () => {
    clearAll(db);
    const { events, sink } = memorySink();
    const reporter = new StrikeReporter(sink, { flushIntervalMs: 0 });
    const strikeEngine = new MoventumEngine(db, { strike: reporter });

    insertSimpleWorkflow(strikeEngine, "wf-strike-rep", [
      { id: asTrainId("s1"), type: "train.action.toolStart", name: "步骤", params: {} },
    ], "s1");

    const instanceId = strikeEngine.createInstance("wf-strike-rep", {});
    await strikeEngine.run(instanceId);
    await reporter.stop();

    assert.equal(events.length, 2); // started + terminal
  });
});
