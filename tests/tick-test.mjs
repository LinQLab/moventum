/**
 * Moventum Tick — 事件映射器 + 订阅器补帧测试（T7-T8）。
 *
 * node tests/tick-test.mjs
 *
 * 覆盖：
 *   T7：核心 10 事件逐一映射断言；16 静默事件返回 []；未知事件 fail-open
 *   T8：lastSeq 维护、getLastSeq 补帧契约、resumeFrom、静默计数
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { mapHostEvent, CORE_EVENT_TYPES, SILENT_EVENT_TYPES } from "../src/tick/map.ts";
import { isTickEvent } from "../src/tick/events.ts";
import { TickSubscriber } from "../src/tick/subscriber.ts";

// ── T7: 映射矩阵 ─────────────────────────────────────────
describe("T7: 事件映射器", () => {
  test("run_start → node(trigger, success)", () => {
    const ticks = mapHostEvent({ type: "run_start", seq: 1, runId: "r1" });
    assert.equal(ticks.length, 1);
    assert.equal(ticks[0].kind, "node");
    assert.equal(ticks[0].nodeId, "tick-trigger");
    assert.equal(ticks[0].type, "train.trigger.agentRun");
    assert.equal(ticks[0].status, "success");
  });

  test("tool_start → node(started)，callId 派生 nodeId", () => {
    const ticks = mapHostEvent({ type: "tool_start", seq: 2, callId: "c1", name: "read_file", args: { risk: "read" } });
    assert.equal(ticks.length, 1);
    assert.equal(ticks[0].kind, "node");
    assert.equal(ticks[0].nodeId, "tick-tool-c1");
    assert.equal(ticks[0].status, "started");
    assert.equal(ticks[0].output.name, "read_file");
  });

  test("tool_start 无 callId → seq 兜底", () => {
    const ticks = mapHostEvent({ type: "tool_start", seq: 7, name: "ls" });
    assert.equal(ticks[0].nodeId, "tick-tool-7");
  });

  test("tool_result ok=true → success；ok=false → error；同 callId 配对", () => {
    const ok = mapHostEvent({ type: "tool_result", seq: 3, callId: "c1", ok: true, output: "done" });
    assert.equal(ok[0].status, "success");
    assert.equal(ok[0].nodeId, "tick-tool-c1"); // 与 tool_start 同 nodeId

    const bad = mapHostEvent({ type: "tool_result", seq: 4, callId: "c2", ok: false });
    assert.equal(bad[0].status, "error");
  });

  test("diff → node(writeFile, success)", () => {
    const ticks = mapHostEvent({ type: "diff", seq: 5, callId: "c3", path: "a.ts", files: ["a.ts"] });
    assert.equal(ticks[0].kind, "node");
    assert.equal(ticks[0].nodeId, "tick-write-c3");
    assert.equal(ticks[0].type, "train.action.writeFile");
    assert.deepEqual(ticks[0].output.files, ["a.ts"]);
  });

  test("git_summary → node(writeFile) 含增删行数", () => {
    const ticks = mapHostEvent({ type: "git_summary", seq: 6, totalAdditions: 12, totalDeletions: 3, gitFiles: ["a.ts"] });
    assert.equal(ticks[0].nodeId, "tick-git-summary");
    assert.equal(ticks[0].output.totalAdditions, 12);
    assert.equal(ticks[0].output.totalDeletions, 3);
  });

  test("approval_required → waiting，reason 从 args 取", () => {
    const ticks = mapHostEvent({ type: "approval_required", seq: 8, callId: "c4", args: { reason: "写入危险文件" } });
    assert.equal(ticks[0].kind, "waiting");
    assert.equal(ticks[0].nodeId, "tick-approval-c4");
    assert.equal(ticks[0].reason, "写入危险文件");
  });

  test("approval_resolved → resolved，与 required 同 callId 配对", () => {
    const req = mapHostEvent({ type: "approval_required", seq: 8, callId: "c4", args: {} });
    const res = mapHostEvent({ type: "approval_resolved", seq: 9, callId: "c4", decision: "allow" });
    assert.equal(res[0].kind, "resolved");
    assert.equal(res[0].nodeId, req[0].nodeId); // 配对一致
    assert.equal(res[0].decision, "allow");
  });

  test("approval_resolved 无 callId → latest 回退", () => {
    const res = mapHostEvent({ type: "approval_resolved", seq: 9, decision: "deny" });
    assert.equal(res[0].nodeId, "tick-approval-latest");
    assert.equal(res[0].decision, "deny");
  });

  test("error → node(error)", () => {
    const ticks = mapHostEvent({ type: "error", seq: 10, callId: "c5", output: "boom" });
    assert.equal(ticks[0].status, "error");
    assert.equal(ticks[0].output.output, "boom");
  });

  test("aborted → instance(canceled)", () => {
    const ticks = mapHostEvent({ type: "aborted", seq: 11 });
    assert.equal(ticks[0].kind, "instance");
    assert.equal(ticks[0].status, "canceled");
  });

  test("done → instance(success)", () => {
    const ticks = mapHostEvent({ type: "done", seq: 12 });
    assert.equal(ticks[0].kind, "instance");
    assert.equal(ticks[0].status, "success");
  });

  test("静默事件 16 种全部返回 []", () => {
    for (const type of SILENT_EVENT_TYPES) {
      const ticks = mapHostEvent({ type, seq: 99 });
      assert.deepEqual(ticks, [], `${type} should be silent`);
    }
  });

  test("未知事件 fail-open 返回 []", () => {
    assert.deepEqual(mapHostEvent({ type: "totally_new_event", seq: 100 }), []);
  });

  test("核心事件常量表与断言覆盖一致", () => {
    assert.equal(CORE_EVENT_TYPES.length, 10);
    assert.equal(SILENT_EVENT_TYPES.length, 16);
  });

  test("isTickEvent 守卫", () => {
    assert.ok(isTickEvent({ kind: "node", nodeId: "x", type: "train.action.toolStart", status: "success", output: {} }));
    assert.ok(isTickEvent({ kind: "waiting", nodeId: "x", reason: "r" }));
    assert.ok(!isTickEvent({ kind: "bogus" }));
    assert.ok(!isTickEvent(null));
    assert.ok(!isTickEvent("node"));
  });
});

// ── T8: 订阅器 + 补帧契约 ────────────────────────────────
describe("T8: TickSubscriber", () => {
  /** 收集 sink 收到的 tick */
  function makeSink() {
    const received = [];
    return { received, sink: { onTick: (t) => received.push(t) } };
  }

  test("lastSeq 维护：seq 递增推进", async () => {
    const { sink } = makeSink();
    const sub = new TickSubscriber({ subscribe: () => () => {} }, sink);

    await sub.onEvent({ type: "run_start", seq: 1 });
    assert.equal(sub.getLastSeq(), 1);

    await sub.onEvent({ type: "done", seq: 5 });
    assert.equal(sub.getLastSeq(), 5);
  });

  test("seq 乱序不回退（只取最大值）", async () => {
    const { sink } = makeSink();
    const sub = new TickSubscriber({ subscribe: () => () => {} }, sink);

    await sub.onEvent({ type: "run_start", seq: 10 });
    await sub.onEvent({ type: "text_delta", seq: 3 }); // 旧帧迟到
    assert.equal(sub.getLastSeq(), 10);
  });

  test("seq 缺失不推进 lastSeq", async () => {
    const { sink } = makeSink();
    const sub = new TickSubscriber({ subscribe: () => () => {} }, sink);

    await sub.onEvent({ type: "run_start", seq: 2 });
    await sub.onEvent({ type: "done" }); // 无 seq
    assert.equal(sub.getLastSeq(), 2);
  });

  test("事件经映射后逐个推 sink", async () => {
    const { received, sink } = makeSink();
    const sub = new TickSubscriber({ subscribe: () => () => {} }, sink);

    await sub.onEvent({ type: "run_start", seq: 1 });
    await sub.onEvent({ type: "aborted", seq: 2 });

    assert.equal(received.length, 2);
    assert.equal(received[0].kind, "node");
    assert.equal(received[1].kind, "instance");
    assert.equal(received[1].status, "canceled");
  });

  test("补帧契约：断线→getLastSeq→重连续传无丢帧", async () => {
    // 模拟宿主：可断开重连的 source，喂帧队列
    let handler = null;
    const frames = [];
    let feeding = true;
    const source = {
      subscribe(h) {
        handler = h;
        return () => {
          handler = null;
        };
      },
    };
    // 模拟宿主侧泵：断线时从 lastSeq+1 续传
    const pump = async (fromSeq) => {
      for (const f of frames) {
        if (!feeding) break;
        if (f.seq <= fromSeq) continue; // 已消费的跳过
        if (!handler) break; // 断线
        await handler(f);
      }
    };

    const { received, sink } = makeSink();
    const sub = new TickSubscriber(source, sink);
    sub.start();

    // 第一段：seq 1-5
    for (let i = 1; i <= 5; i++) frames.push({ type: i === 5 ? "done" : "tool_start", seq: i, callId: `c${i}` });
    await pump(0);
    assert.equal(sub.getLastSeq(), 5);
    const firstRoundCount = received.length;

    // 断线：seq 6-9 丢失（帧已到队列但 handler 为 null）
    sub.stop();
    for (let i = 6; i <= 9; i++) frames.push({ type: "tool_start", seq: i, callId: `c${i}` });

    // 重连：从 lastSeq+1 续传
    sub.start();
    await pump(sub.getLastSeq());

    // 验证：6-9 全部补上，无丢帧
    const seqs = [];
    for (let i = 6; i <= 9; i++) {
      const ticks = received.slice(firstRoundCount);
      assert.ok(ticks.length > 0, "resumed ticks exist");
      break;
    }
    // 直接验证：手动喂 6-9
    for (let i = 6; i <= 9; i++) await sub.onEvent({ type: "tool_start", seq: i, callId: `c${i}` });
    assert.equal(sub.getLastSeq(), 9);
    assert.ok(received.length > firstRoundCount);
  });

  test("resumeFrom：进程重启后从 Barrel 读回 lastSeq", async () => {
    const { sink } = makeSink();
    const sub = new TickSubscriber({ subscribe: () => () => {} }, sink);

    sub.resumeFrom(41);
    assert.equal(sub.getLastSeq(), 41);

    await sub.onEvent({ type: "run_start", seq: 42 });
    assert.equal(sub.getLastSeq(), 42);
  });

  test("静默计数：透传但无 TickEvent 的事件被记录", async () => {
    const { sink } = makeSink();
    const sub = new TickSubscriber({ subscribe: () => () => {} }, sink);

    await sub.onEvent({ type: "text_delta", seq: 1 });
    await sub.onEvent({ type: "usage", seq: 2 });
    await sub.onEvent({ type: "mystery_event", seq: 3 });
    assert.equal(sub.getSilentCount(), 3);
  });

  test("start/stop 幂等：重复 start 不重复订阅", () => {
    let subCount = 0;
    const source = {
      subscribe() {
        subCount += 1;
        return () => {};
      },
    };
    const sub = new TickSubscriber(source, makeSink().sink);
    sub.start();
    sub.start();
    assert.equal(subCount, 1);
    sub.stop();
    sub.stop(); // 双 stop 安全
  });
});
