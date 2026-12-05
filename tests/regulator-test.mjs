/**
 * Moventum Regulator — gate contract + nornpass provider + engine integration tests (T9).
 *
 * node tests/regulator-test.mjs
 *
 * Coverage:
 *   contract: failClosedGate three states (pass through / block through / exception→GATE_UNAVAILABLE / bad data→GATE_UNAVAILABLE)
 *   provider: nornpass result mapping (verdict=pass/block/malformed/finding variants)
 *   engine: writeFile blocked → instance error + GATE_BLOCKED + finding persisted and locatable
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

// ── Contract tests: failClosedGate ───────────────────────
describe("T9: failClosedGate contract", () => {
  const input = {
    phase: "pre",
    nodeId: "n1",
    nodeType: "train.action.writeFile",
    action: "writeFile",
    payload: { path: "a.ts", content: "x" },
  };

  test("pass passes through", async () => {
    const provider = {
      name: "stub",
      check: async () => ({ passed: true, findings: [], provider: "stub" }),
    };
    const result = await failClosedGate(provider).check(input);
    assert.equal(result.passed, true);
  });

  test("block passes through (findings verbatim)", async () => {
    const provider = {
      name: "stub",
      check: async () => ({
        passed: false,
        findings: [{ rule: "secret-lock", message: "unauthorized write" }],
        provider: "stub",
      }),
    };
    const result = await failClosedGate(provider).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "secret-lock");
    assert.equal(result.findings[0].message, "unauthorized write");
  });

  test("provider throws → GATE_UNAVAILABLE (fail-closed)", async () => {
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

  test("provider returns bad data → GATE_UNAVAILABLE (fail-closed)", async () => {
    const provider = {
      name: "stub",
      // @ts-ignore deliberately return a bad shape
      check: async () => ({ foo: "bar" }),
    };
    const result = await failClosedGate(provider).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "GATE_UNAVAILABLE");
    assert.ok(result.findings[0].message.includes("malformed"));
  });
});

// ── requiresGate rules ───────────────────────────────────
describe("T9: requiresGate rules", () => {
  test("writeFile requires a gate, toolStart does not", () => {
    assert.equal(requiresGate("train.action.writeFile"), true);
    assert.equal(requiresGate("train.action.toolStart"), false);
    assert.equal(requiresGate("train.approval.hitl"), false);
  });
});

// ── nornpass provider mapping ────────────────────────────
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

  test("verdict=block + finding object → maps findings", async () => {
    const mod = {
      run: async () => ({
        verdict: "block",
        finding: { rule: "secret-lock", message: "secret leak detected" },
      }),
    };
    const result = await createNornpassGate(mod).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "secret-lock");
    assert.equal(result.findings[0].message, "secret leak detected");
  });

  test("verdict=block + finding string → degraded mapping", async () => {
    const mod = { run: async () => ({ verdict: "block", finding: "plain string reason" }) };
    const result = await createNornpassGate(mod).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].message, "plain string reason");
  });

  test("verdict=block without finding → placeholder finding (locatable)", async () => {
    const mod = { run: async () => ({ verdict: "block" }) };
    const result = await createNornpassGate(mod).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "NORNPASS_BLOCK");
  });

  test("unknown verdict → NORNPASS_MALFORMED defensive block", async () => {
    const mod = { run: async () => ({ verdict: "weird" }) };
    const result = await createNornpassGate(mod).check(input);
    assert.equal(result.passed, false);
    assert.equal(result.findings[0].rule, "NORNPASS_MALFORMED");
  });

  test("scenario carries the portfolio-level scenario domain dogfood-mistcode", async () => {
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

// ── Engine integration: writeFile blocked ────────────────
describe("T9: engine integration (gate interception)", () => {
  function setupBlockingWorkflow(gate) {
    clearAll(db);
    const gatedEngine = new MoventumEngine(db, { gate });

    const def = {
      id: "wf-gate",
      name: "Gate",
      version: "1.0.0",
      nodes: [
        {
          id: asTrainId("write"),
          type: "train.action.writeFile",
          name: "Write file",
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

  test("block → instance error + GATE_BLOCKED + finding persisted and locatable", async () => {
    const gate = {
      name: "stub-gate",
      check: async () => ({
        passed: false,
        findings: [{ rule: "secret-lock", message: "unauthorized write to /etc/hosts" }],
        provider: "stub-gate",
      }),
    };

    const { run } = setupBlockingWorkflow(failClosedGate(gate));
    const result = await run();

    assert.equal(result.status, "error");
    assert.ok(result.error);
    assert.equal(result.error.code, "GATE_BLOCKED");
    assert.ok(result.error.message.includes("secret-lock"));
    assert.ok(result.error.message.includes("unauthorized write to /etc/hosts"));

    // finding persisted: node_executions has status=error, output carries findings
    const instanceId = result.id;
    const execs = getNodeExecutions(db, instanceId);
    assert.equal(execs.length, 1);
    assert.equal(execs[0].status, "error");
    const output = JSON.parse(execs[0].output);
    assert.equal(output.provider, "stub-gate");
    assert.equal(output.findings[0].rule, "secret-lock");
  });

  test("gate exception → fail-closed denial (instance error, node not executed)", async () => {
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

  test("pass → executes normally (skipped when no handler, no interception)", async () => {
    const gate = {
      name: "ok-gate",
      check: async () => ({ passed: true, findings: [], provider: "ok-gate" }),
    };

    const { run } = setupBlockingWorkflow(failClosedGate(gate));
    const result = await run();

    // writeFile has no handler registered → skipped, but the gate did not block
    assert.equal(result.status, "success");
    const execs = getNodeExecutions(db, result.id);
    assert.equal(execs[0].status, "skipped");
  });
});
