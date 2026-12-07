/**
 * Moventum Tick — dewpoint adapter tests (SSE frame parsing / resume / reconnect).
 *
 * node tests/dewpoint-adapter-test.mjs
 *
 * Coverage:
 *   1. Frame translation: `id: <seq>\ndata: <JSON>` → HostEvent with seq, lastSeq watermark
 *   2. TickSubscriber integration: adapter → subscriber → tick sink end to end
 *   3. Abrupt drop → reconnect carries Last-Event-ID, server replays the gap, no frame lost
 *   4. Normal [DONE] end → no reconnect (connection count stops growing)
 *   5. Unsubscribe → loop exits (done() resolves)
 *   6. Resume 404 → fail-closed stop (no infinite retry)
 *
 * The mock server mirrors the verified dewpoint.mjs protocol surface:
 *   POST /v1/chat body { resumeRunId, lastEventId } → replay seq > lastEventId, then [DONE].
 */

import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createDewpointSource } from "../src/tick/adapters/dewpoint/dewpoint.ts";
import { TickSubscriber } from "../src/tick/subscriber.ts";

// ── Mock dewpoint protocol fixture ───────────────────────
const RUN_EVENTS = [
  { seq: 1, runId: "run_test", threadId: "t1", type: "run_start" },
  { seq: 2, runId: "run_test", threadId: "t1", type: "tool_start", callId: "c1", name: "read_file" },
  { seq: 3, runId: "run_test", threadId: "t1", type: "tool_result", callId: "c1", ok: true, output: "ok" },
  { seq: 4, runId: "run_test", threadId: "t1", type: "done" },
];

function sseFrame(ev) {
  return `id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`;
}

function startMock() {
  const state = { resumeWaters: [], connections: 0, dropAfter: null };
  const server = createServer((req, res) => {
    if (req.url !== "/v1/chat" || req.method !== "POST") {
      res.statusCode = 404;
      res.end();
      return;
    }
    let raw = "";
    req.on("data", (c) => {
      raw += c.toString();
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      state.connections += 1;

      if (body.resumeRunId === "run_gone") {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "run not found or already finished" }));
        return;
      }
      if (body.resumeRunId && body.resumeRunId !== "run_test") {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "非法 runId" }));
        return;
      }
      if (body.resumeRunId) state.resumeWaters.push(Number(body.lastEventId ?? 0));

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const from = Number(body.lastEventId ?? 0);
      const events = RUN_EVENTS.filter((e) => e.seq > from);
      for (let i = 0; i < events.length; i++) {
        res.write(sseFrame(events[i]));
        if (state.dropAfter !== null && i + 1 >= state.dropAfter) {
          state.dropAfter = null; // drop only once — later connections stream normally
          // abrupt mid-stream drop — but let the frames flush first, otherwise the
          // client sees RST before any byte (a different scenario than mid-stream drop)
          setTimeout(() => res.destroy(), 30);
          return;
        }
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port, state });
    });
  });
}

// ── Shared fixtures ──────────────────────────────────────
let mock;
const servers = [];

beforeEach(async () => {
  mock = await startMock();
  servers.push(mock.server);
});

after(async () => {
  await Promise.all(
    servers.map(
      (s) =>
        new Promise((r) => {
          s.closeAllConnections?.();
          s.close(() => r());
        }),
    ),
  );
});

function makeSource(overrides = {}) {
  return createDewpointSource({
    baseUrl: `http://127.0.0.1:${mock.port}`,
    sleep: async () => {}, // tests: no real backoff wait
    ...overrides,
  });
}

// ── Tests ────────────────────────────────────────────────
describe("dewpoint adapter", () => {
  test("1. frames → HostEvents with seq, lastSeq watermark, runId captured", async () => {
    const source = makeSource();
    const received = [];
    const unsub = source.subscribe((e) => received.push(e));
    await source.done();

    assert.equal(received.length, 4);
    assert.deepEqual(
      received.map((e) => e.type),
      ["run_start", "tool_start", "tool_result", "done"],
    );
    assert.equal(received[0].seq, 1);
    assert.equal(received[2].seq, 3);
    assert.equal(received[2].ok, true);
    assert.equal(source.getLastSeq(), 4);
    assert.equal(source.getRunId(), "run_test");
    unsub();
  });

  test("2. TickSubscriber integration: adapter feeds mapper and sink", async () => {
    const source = makeSource();
    const ticks = [];
    const sub = new TickSubscriber(source, { onTick: (t) => void ticks.push(t) });
    sub.start();
    await source.done();
    sub.stop();

    const kinds = ticks.map((t) => t.kind);
    assert.ok(kinds.includes("node"));
    assert.ok(kinds.includes("instance"));
    const done = ticks.find((t) => t.kind === "instance");
    assert.equal(done.status, "success");
    assert.equal(sub.getLastSeq(), 4);
  });

  test("3. abrupt drop → reconnect with Last-Event-ID → gap filled, no frame lost", async () => {
    mock.state.dropAfter = 2; // server sends seq 1,2 then destroys the socket
    const source = makeSource();
    const received = [];
    source.subscribe((e) => received.push(e));
    await source.done();

    // First connection delivered seq 1,2; reconnect resumed from 2 → got 3,4 (dedup-free full stream)
    assert.deepEqual(
      received.map((e) => e.seq),
      [1, 2, 3, 4],
    );
    assert.deepEqual(mock.state.resumeWaters, [2]); // reconnect carried Last-Event-ID = 2
    assert.equal(mock.state.connections, 2);
    assert.equal(source.getLastSeq(), 4);
  });

  test("4. normal [DONE] end → exactly one connection, no reconnect", async () => {
    const source = makeSource();
    source.subscribe(() => {});
    await source.done();
    await new Promise((r) => setTimeout(r, 50)); // give a would-be reconnect a chance to fire
    assert.equal(mock.state.connections, 1);
  });

  test("5. unsubscribe exits the loop (done resolves even mid-stream)", async () => {
    // Keep the stream open forever so the loop is blocked on reader.read()
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sseFrame(RUN_EVENTS[0]));
      // never end
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = server.address().port;

    const source = createDewpointSource({ baseUrl: `http://127.0.0.1:${port}` });
    const unsub = source.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 50)); // let the first frame arrive
    assert.equal(source.getLastSeq(), 1);
    unsub();
    await source.done(); // resolves → loop exited cleanly
    server.closeAllConnections?.();
    server.close();
  });

  test("6. resume 404 → fail-closed stop, no infinite retry", async () => {
    const source = makeSource({ resumeRunId: "run_gone" });
    const statuses = [];
    const s2 = makeSource({ resumeRunId: "run_gone", onStatus: (st) => statuses.push(st) });
    s2.subscribe(() => {});
    await s2.done();

    assert.equal(mock.state.connections, 1); // no retry storm
    assert.equal(statuses.at(-1), "closed");
    // source without onStatus also terminates
    source.subscribe(() => {});
    await source.done();
  });
});
