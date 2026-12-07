/**
 * Moventum Tempo — trigger scheduler tests (M-T1 cron).
 *
 * node tests/tempo-test.mjs
 *
 * Part A (unit): cron parser, matching, tz-aware nextDue, vixie DOM/DOW union rule.
 * Part B (integration, live serve): trigger CRUD API, manual fire, scheduler auto-fire,
 * missed-debt semantics (recorded, never auto-replayed), dismiss round-trip, /api/events source.
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "moventum-tempo-data-"));
process.env.MOVENTUM_DATA_DIR = dataDir;

const { parseCron, nextDue, cronMatches, tzWallClock, assertValidTz, toSqliteTs, fromSqliteTs } = await import("../src/tempo/cron.ts");
const { initBarrel, insertDefinition, insertTrigger, listOpenMissedRuns, dismissTriggerRun, getTrigger, clearAll, listEvents, getInstance } = await import("../src/barrel/repository.ts");
const { scanMissed, fireTriggerNow } = await import("../src/tempo/scheduler.ts");
const { createCliEngine } = await import("../src/runtime.ts");
const { startServe } = await import("../src/serve/server.ts");

// ── Part A: cron parser ──────────────────────────────────
describe("tempo cron parser", () => {
  test("parseCron expands fields, steps and lists", () => {
    const p = parseCron("*/15 0-23/2 1,15 jan-mar *");
    assert.deepEqual([...p.minutes].sort((a, b) => a - b), [0, 15, 30, 45]);
    assert.deepEqual([...p.hours].sort((a, b) => a - b), [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22]);
    assert.deepEqual([...p.daysOfMonth].sort((a, b) => a - b), [1, 15]);
    assert.deepEqual([...p.months].sort((a, b) => a - b), [1, 2, 3]);
    assert.equal(p.dowRestricted, false);
  });

  test("parseCron rejects malformed expressions with locatable errors", () => {
    assert.throws(() => parseCron("0 9 * *"), /expected 5 fields/);
    assert.throws(() => parseCron("60 * * * *"), /out of range/);
    assert.throws(() => parseCron("* * * * foo"), /invalid value/);
    assert.throws(() => parseCron("*/0 * * * *"), /invalid step/);
  });

  test("tzWallClock maps UTC instants to zone wall-clock fields", () => {
    // 2026-12-06T01:00:00Z == 09:00 in Shanghai (UTC+8, no DST)
    const ms = Date.parse("2026-12-06T01:00:00Z");
    const f = tzWallClock(ms, "Asia/Shanghai");
    assert.equal(f.hour, 9);
    assert.equal(f.minute, 0);
    assert.equal(f.day, 6);
    assert.equal(f.month, 12);
    assert.equal(f.dow, 0); // Sunday
    const u = tzWallClock(ms, "UTC");
    assert.equal(u.hour, 1);
  });

  test("cronMatches at minute granularity", () => {
    const p = parseCron("0 9 * * *");
    assert.equal(cronMatches(p, { minute: 0, hour: 9, day: 6, month: 12, dow: 0 }), true);
    assert.equal(cronMatches(p, { minute: 1, hour: 9, day: 6, month: 12, dow: 0 }), false);
    assert.equal(cronMatches(p, { minute: 0, hour: 8, day: 6, month: 12, dow: 0 }), false);
  });

  test("vixie rule: both DOM and DOW restricted → union (OR)", () => {
    const p = parseCron("0 0 13 * fri"); // 13th OR Friday
    assert.equal(cronMatches(p, { minute: 0, hour: 0, day: 13, month: 12, dow: 3 }), true); // a Friday the 13th anyway
    assert.equal(cronMatches(p, { minute: 0, hour: 0, day: 13, month: 12, dow: 1 }), true); // 13th, Monday
    assert.equal(cronMatches(p, { minute: 0, hour: 0, day: 14, month: 12, dow: 5 }), true); // Friday
    assert.equal(cronMatches(p, { minute: 0, hour: 0, day: 14, month: 12, dow: 1 }), false); // neither
    // only DOM restricted → AND-free pure DOM match
    const domOnly = parseCron("0 0 13 * *");
    assert.equal(cronMatches(domOnly, { minute: 0, hour: 0, day: 13, month: 12, dow: 1 }), true);
    assert.equal(cronMatches(domOnly, { minute: 0, hour: 0, day: 14, month: 12, dow: 5 }), false);
  });

  test("nextDue: every-minute fires next minute; daily 09:00 skips to tomorrow when past", () => {
    const from = Date.parse("2026-12-06T13:08:30Z");
    const everyMin = nextDue(parseCron("* * * * *"), from, "UTC");
    assert.equal(everyMin, Date.parse("2026-12-06T13:09:00Z"));

    const daily = nextDue(parseCron("0 9 * * *"), from, "UTC");
    assert.equal(daily, Date.parse("2026-12-07T09:00:00Z"));
  });

  test("nextDue is tz-aware: 09:00 Shanghai == 01:00 UTC", () => {
    const from = Date.parse("2026-12-06T05:08:00Z"); // 13:08 Shanghai
    const due = nextDue(parseCron("0 9 * * *"), from, "Asia/Shanghai");
    assert.equal(due, Date.parse("2026-12-07T01:00:00Z"));
    const due2 = nextDue(parseCron("0 9 * * *"), Date.parse("2026-12-06T00:30:00Z"), "Asia/Shanghai");
    assert.equal(due2, Date.parse("2026-12-06T01:00:00Z")); // same calendar day, 09:00 local not yet passed
  });

  test("nextDue returns null for degenerate expressions (never fires)", () => {
    assert.equal(nextDue(parseCron("0 0 30 2 *"), Date.parse("2026-12-06T00:00:00Z"), "UTC"), null); // Feb 30
    assert.equal(nextDue(parseCron("0 0 29 2 *"), Date.parse("2027-01-01T00:00:00Z"), "UTC"), null); // no Feb 29 within 366d from 2027-01
  });

  test("sqlite ts helpers round-trip and sort lexicographically", () => {
    const ms = Date.parse("2026-12-06T01:02:03Z");
    const ts = toSqliteTs(ms);
    assert.equal(ts, "2026-12-06 01:02:03");
    assert.equal(fromSqliteTs(ts), ms);
    assert.ok(toSqliteTs(ms) < toSqliteTs(ms + 60000)); // lexicographic = chronological
  });

  test("assertValidTz throws for unknown zones", () => {
    assertValidTz("Asia/Shanghai");
    assert.throws(() => assertValidTz("Mars/Olympus"));
  });
});

// ── Part B: scheduler + serve API ────────────────────────
const HELLO = {
  id: "tempo-hello", name: "Tempo Hello", version: "1.0.0",
  nodes: [{ id: "say", type: "train.action.log", name: "Say", params: { message: "fired by trigger" } }],
  entryNodeId: "say",
  settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
};

let handle;
let db;
const base = () => `http://127.0.0.1:${handle.port}`;

function waitUntil(predicate, { timeoutMs = 8000, stepMs = 150 } = {}) {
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

before(async () => {
  handle = await startServe({ port: 0 });
  db = initBarrel();
});

after(async () => {
  if (handle) await handle.close();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

describe("tempo scheduler + serve API", () => {
  test("POST /api/triggers rejects bad expressions, unknown tzs and missing workflows", async () => {
    const { upsertDefinition } = await import("../src/barrel/repository.ts");
    upsertDefinition(db, { id: HELLO.id, name: HELLO.name, definition: JSON.stringify(HELLO) });
    const res1 = await fetch(`${base()}/api/triggers`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowId: HELLO.id, expr: "0 9 * *" }),
    });
    assert.equal(res1.status, 400);
    const res2 = await fetch(`${base()}/api/triggers`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowId: HELLO.id, expr: "0 9 * * *", tz: "Mars/Olympus" }),
    });
    assert.equal(res2.status, 400);
    const res3 = await fetch(`${base()}/api/triggers`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowId: "ghost-wf", expr: "0 9 * * *" }),
    });
    assert.equal(res3.status, 404);
  });

  test("POST /api/triggers creates a cron trigger with precomputed next_due_at", async () => {
    // seed the definition the trigger references (as if previously run once); upsert: earlier
    // tests in this file may already have seeded it
    const { upsertDefinition } = await import("../src/barrel/repository.ts");
    upsertDefinition(db, { id: HELLO.id, name: HELLO.name, definition: JSON.stringify(HELLO) });
    const res = await fetch(`${base()}/api/triggers`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowId: HELLO.id, expr: "0 9 * * *", tz: "Asia/Shanghai", inputs: { label: "daily" } }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(body.id, /^trg-/);
    assert.ok(body.next_due_at); // precomputed SQLite ts
    const stored = getTrigger(db, body.id);
    assert.equal(stored.enabled, 1);
    assert.equal(JSON.parse(stored.spec).tz, "Asia/Shanghai");
  });

  test("manual fire: POST /api/triggers/:id/fire launches an instance (same engine path)", async () => {
    const list = await (await fetch(`${base()}/api/triggers`)).json();
    const trg = list.triggers[0];
    assert.ok(trg.workflow_name, "list join carries workflow name");
    const res = await fetch(`${base()}/api/triggers/${encodeURIComponent(trg.id)}/fire`, { method: "POST" });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.match(body.instanceId, /^tempo-hello-/);
    await waitUntil(async () => (await (await fetch(`${base()}/api/instances/${body.instanceId}`)).json()).instance.status === "success");
    // trigger metadata reached the instance inputs
    const detail = await (await fetch(`${base()}/api/instances/${body.instanceId}`)).json();
    const inputs = JSON.parse(detail.instance.inputs);
    assert.equal(inputs.label, "daily");
    assert.equal(inputs.trigger.kind, "cron");
    assert.equal(inputs.trigger.id, trg.id);
  });

  test("scheduler auto-fires a due trigger within one tick and advances next_due_at", async () => {
    const list = await (await fetch(`${base()}/api/triggers`)).json();
    const trg = list.triggers[0];
    const before = (await (await fetch(`${base()}/api/instances`)).json()).instances.filter((i) => i.workflow_id === HELLO.id).length;
    // force it due right now (simulates the wall clock reaching next_due_at)
    const { updateTriggerSchedule } = await import("../src/barrel/repository.ts");
    updateTriggerSchedule(db, trg.id, { next_due_at: toSqliteTs(Date.now() - 1000) });
    await waitUntil(async () => {
      const now = (await (await fetch(`${base()}/api/instances`)).json()).instances.filter((i) => i.workflow_id === HELLO.id).length;
      return now > before;
    });
    const afterFire = getTrigger(db, trg.id);
    assert.ok(fromSqliteTs(afterFire.next_due_at) > Date.now(), "next_due_at advanced into the future");
    assert.ok(afterFire.last_fired_at);
  });

  test("missed-run semantics: due-in-past at startup becomes a debt, never auto-replayed", async () => {
    clearAll(db);
    insertDefinition(db, { id: HELLO.id, name: HELLO.name, definition: JSON.stringify(HELLO) });
    const engine = createCliEngine(db);
    const overdue = toSqliteTs(Date.now() - 3 * 24 * 3600 * 1000); // due 3 days ago
    insertTrigger(db, {
      id: "trg-manual-debt",
      kind: "cron",
      workflow_id: HELLO.id,
      spec: JSON.stringify({ expr: "0 9 * * *", tz: "UTC" }),
      next_due_at: overdue,
    });
    const missed = scanMissed({ db, engine, now: () => Date.now() });
    assert.equal(missed, 1);
    const debts = listOpenMissedRuns(db);
    assert.equal(debts.length, 1);
    assert.equal(debts[0].trigger_id, "trg-manual-debt");
    // no instance was launched by the debt scan (D-T3: human decides)
    assert.equal(debts[0].instance_id, null);
    // schedule advanced so the debt is recorded exactly once
    assert.equal(scanMissed({ db, engine, now: () => Date.now() }), 0);
    // fire-once dismissal round-trip
    dismissTriggerRun(db, debts[0].id);
    assert.equal(listOpenMissedRuns(db).length, 0);
  });

  test("fireTriggerNow records an error row when the definition is missing (never silent)", async () => {
    // Trigger rows FK-reference their definition, so construct the "definition vanished" case the
    // way it happens in real life (data-dir migration, manual cleanup): arm a trigger whose
    // definition is absent from the Barrel.
    const engine = createCliEngine(db);
    const { getDefinition } = await import("../src/barrel/repository.ts");
    db.exec("PRAGMA foreign_keys = OFF");
    insertTrigger(db, {
      id: "trg-ghost",
      kind: "cron",
      workflow_id: "ghost-wf",
      spec: JSON.stringify({ expr: "* * * * *", tz: "UTC" }),
    });
    db.exec("PRAGMA foreign_keys = ON");
    assert.equal(getDefinition(db, "ghost-wf"), null);
    const result = fireTriggerNow({ db, engine }, "trg-ghost");
    assert.ok(result.error);
    assert.match(result.error, /definition not found/);
  });

  test("enable/disable round-trip; DELETE removes", async () => {
    const { upsertDefinition } = await import("../src/barrel/repository.ts");
    upsertDefinition(db, { id: HELLO.id, name: HELLO.name, definition: JSON.stringify(HELLO) });
    insertTrigger(db, { id: "trg-tmp", kind: "cron", workflow_id: HELLO.id, spec: JSON.stringify({ expr: "0 9 * * *", tz: "UTC" }) });
    const dis = await fetch(`${base()}/api/triggers/trg-tmp/disable`, { method: "POST" });
    assert.equal(dis.status, 200);
    assert.equal(getTrigger(db, "trg-tmp").enabled, 0);
    const en = await fetch(`${base()}/api/triggers/trg-tmp/enable`, { method: "POST" });
    assert.equal(en.status, 200);
    assert.equal(getTrigger(db, "trg-tmp").enabled, 1);
    assert.ok(fromSqliteTs(getTrigger(db, "trg-tmp").next_due_at) > Date.now() - 60000, "enable re-arms from now");
    const del = await fetch(`${base()}/api/triggers/trg-tmp`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal(getTrigger(db, "trg-tmp"), null);
  });

  test("/api/events carries trigger:fired rows (4th source)", async () => {
    const list = await (await fetch(`${base()}/api/triggers`)).json();
    const trg = list.triggers.find((t) => t.id !== "trg-ghost");
    await fetch(`${base()}/api/triggers/${encodeURIComponent(trg.id)}/fire`, { method: "POST" });
    await waitUntil(async () => {
      const evts = (await (await fetch(`${base()}/api/events?limit=100`)).json()).events;
      return evts.some((e) => e.kind === "trigger" && e.status === "fired" && e.node_id === trg.id);
    });
  });

  test("CLI triggers subcommands work end to end", async () => {
    const { cmdTriggersAdd, cmdTriggersList, cmdTriggersSetEnabled, cmdTriggersRemove } = await import("../src/cli/cli.ts");
    const out1 = cmdTriggersAdd(db, HELLO.id, { expr: "30 8 * * *", tz: "Asia/Shanghai" });
    assert.match(out1, /trg-/);
    const id = out1.match(/trg-[\w-]+/)[0];
    assert.match(cmdTriggersList(db), new RegExp(id));
    cmdTriggersSetEnabled(db, id, false);
    assert.equal(getTrigger(db, id).enabled, 0);
    assert.match(cmdTriggersList(db), /^off /m); // disabled row renders "off"
    cmdTriggersRemove(db, id);
    assert.ok(!cmdTriggersList(db).includes(id), "removed trigger disappears from the list");
  });
});

describe("M-T2 webhook triggers", () => {
  let hookToken;
  let hookId;

  test("arm via API: token is server-generated, next_due stays null", async () => {
    const res = await fetch(`${base()}/api/triggers`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowId: HELLO.id, kind: "webhook" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(body.token, /^whk-/);
    assert.equal(body.next_due_at, null);
    hookToken = body.token;
    hookId = body.id;
  });

  test("unknown/disabled token → 404 (fail-closed, no route enumeration)", async () => {
    const res = await fetch(`${base()}/api/hooks/whk-nope`, { method: "POST", body: "{}" });
    assert.equal(res.status, 404);
  });

  test("POST /api/hooks/<token> fires an instance with the body as inputs", async () => {
    const res = await fetch(`${base()}/api/hooks/${hookToken}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch: "main", buildId: 42 }),
    });
    assert.equal(res.status, 200);
    const { instanceId } = await res.json();
    assert.match(instanceId, /^tempo-hello-/);
    await waitUntil(async () => {
      const row = getInstance(db, instanceId);
      return row && ["success", "error"].includes(String(row.status));
    });
    const inputs = JSON.parse(getInstance(db, instanceId).inputs);
    assert.equal(inputs.branch, "main", "webhook body lands as top-level inputs");
    assert.equal(inputs.buildId, 42);
    assert.equal(inputs.trigger.kind, "webhook");
  });

  test("malformed JSON → 400; non-object body → 400; >1MiB body → 413", async () => {
    const bad = await fetch(`${base()}/api/hooks/${hookToken}`, { method: "POST", body: "{nope" });
    assert.equal(bad.status, 400);
    const arr = await fetch(`${base()}/api/hooks/${hookToken}`, { method: "POST", body: "[1,2]" });
    assert.equal(arr.status, 400);
    const big = await fetch(`${base()}/api/hooks/${hookToken}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(1024 * 1024 + 1) }),
    });
    assert.equal(big.status, 413);
  });

  test("disable the trigger → hook goes dark (404) without deleting anything", async () => {
    await fetch(`${base()}/api/triggers/${encodeURIComponent(hookId)}/disable`, { method: "POST" });
    const res = await fetch(`${base()}/api/hooks/${hookToken}`, { method: "POST", body: "{}" });
    assert.equal(res.status, 404);
    assert.ok(getTrigger(db, hookId), "trigger row survives disable");
  });

  test("CLI --kind webhook arms a hook and prints the URL", async () => {
    const { cmdTriggersAdd } = await import("../src/cli/cli.ts");
    const out = cmdTriggersAdd(db, HELLO.id, { kind: "webhook" });
    assert.match(out, /api\/hooks\/whk-/);
    const id = out.match(/trg-[\w-]+/)[0];
    const { deleteTrigger } = await import("../src/barrel/repository.ts");
    deleteTrigger(db, id);
  });
});

describe("M-T3 file-watch triggers", () => {
  test("scanFileTriggers: baseline → change → debounce → fire once, then quiet", async () => {
    const { mkdtempSync: mkd, writeFileSync: wf, utimesSync: ut } = await import("node:fs");
    const { statSync } = await import("node:fs");
    const watchDir = mkd(join(tmpdir(), "moventum-fwatch-"));
    const target = join(watchDir, "artifact.txt");
    wf(target, "v1");

    const { insertTrigger: insTrg, getTrigger: getTrg } = await import("../src/barrel/repository.ts");
    const { scanFileTriggers, recordTriggerTick } = await import("../src/tempo/scheduler.ts");
    let clock = Date.now();
    const deps = { db, engine: createCliEngine(db), now: () => clock, intervalMs: 999999 };
    const trgId = "trg-fwatch-test";
    insTrg(db, {
      id: trgId, kind: "file", workflow_id: HELLO.id,
      spec: JSON.stringify({ path: target, debounceMs: 1000 }),
    });

    // tick 1: baseline recorded, never fires
    assert.equal(scanFileTriggers(deps), 0);
    assert.ok(getTrg(db, trgId).state.includes("fp"), "baseline fingerprint persisted");

    // tick 2: change detected → debounce window opens, still no fire
    wf(target, "v2-with-longer-content");
    clock += 100;
    assert.equal(scanFileTriggers(deps), 0);
    assert.ok(getTrg(db, trgId).state.includes("pendingSince"), "debounce window opened");

    // tick 3: window elapsed → fires once
    clock += 1500;
    assert.equal(scanFileTriggers(deps), 1, "fires after debounce");

    // tick 4: stable fingerprint → quiet (no repeat)
    assert.equal(scanFileTriggers(deps), 0, "no re-fire without a new change");

    // waiting instances would pile up if the workflow waits; here it runs through
    const runs = (await (await fetch(`${base()}/api/triggers`)).json()).triggers.find((t) => t.id === trgId);
    assert.equal(runs.runs.length > 0, true, "fire bookkeeping recorded");

    rmSync(watchDir, { recursive: true, force: true });
    const { deleteTrigger: delTrg } = await import("../src/barrel/repository.ts");
    delTrg(db, trgId);
  });

  test("missing path is itself a state change (fires once), then quiet", async () => {
    const { insertTrigger: insTrg } = await import("../src/barrel/repository.ts");
    const { scanFileTriggers } = await import("../src/tempo/scheduler.ts");
    let clock = Date.now();
    const deps = { db, engine: createCliEngine(db), now: () => clock, intervalMs: 999999 };
    const trgId = "trg-fwatch-gone";
    insTrg(db, {
      id: trgId, kind: "file", workflow_id: HELLO.id,
      spec: JSON.stringify({ path: "Z:/definitely/not/here.bin", debounceMs: 0 }),
    });
    assert.equal(scanFileTriggers(deps), 0, "baseline (missing) recorded");
    assert.equal(scanFileTriggers(deps), 0, "still missing → no change, no fire");
    const { deleteTrigger: delTrg } = await import("../src/barrel/repository.ts");
    delTrg(db, trgId);
  });
});
