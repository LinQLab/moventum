/**
 * Moventum Train — definition validator tests.
 *
 * node tests/train-test.mjs
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { validateDefinition } from "../src/train/validate.ts";
import { asTrainId } from "../src/train/types.ts";

// ── Legal definitions ────────────────────────────────────
function validDef() {
  return {
    id: "test-wf",
    name: "Test workflow",
    version: "1.0.0",
    nodes: [
      {
        id: asTrainId("trigger"),
        type: "train.trigger.agentRun",
        name: "Trigger",
        params: {},
        next: [asTrainId("read")],
      },
      {
        id: asTrainId("read"),
        type: "train.action.toolStart",
        name: "Read file",
        params: {},
        next: [asTrainId("write")],
        dependsOn: [asTrainId("trigger")],
      },
      {
        id: asTrainId("write"),
        type: "train.action.writeFile",
        name: "Write file",
        params: {},
        dependsOn: [asTrainId("read")],
      },
    ],
    entryNodeId: asTrainId("trigger"),
    settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: true },
  };
}

describe("T2: Train validator", () => {
  test("legal definition passes", () => {
    const result = validateDefinition(validDef());
    assert.ok(result.ok, `unexpected errors: ${JSON.stringify(result.errors)}`);
    assert.equal(result.errors.length, 0);
  });

  test("entryNodeId does not exist → rejected", () => {
    const def = validDef();
    def.entryNodeId = asTrainId("nonexistent");
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.path === "entryNodeId"));
  });

  test("dangling next reference → rejected with a path", () => {
    const def = validDef();
    def.nodes[0].next = [asTrainId("nonexistent")];
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    const err = result.errors.find(e => e.path.includes("next"));
    assert.ok(err, "expected next-path error");
    assert.ok(err.message.includes("nonexistent"));
  });

  test("dangling dependsOn reference → rejected", () => {
    const def = validDef();
    def.nodes[1].dependsOn = [asTrainId("ghost")];
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.path.includes("dependsOn")));
  });

  test("cyclic definition → rejected", () => {
    const def = validDef();
    // trigger → read → write → trigger forms a cycle
    def.nodes[2].next = [asTrainId("trigger")];
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.message.includes("cycle")));
  });

  test("retry.maxAttempts < 1 → rejected", () => {
    const def = validDef();
    def.nodes[0].retry = { maxAttempts: 0, backoffMs: 1000, backoffMultiplier: 2, retryOn: ["timeout"] };
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.path.includes("maxAttempts")));
  });

  test("retry.backoffMultiplier <= 0 → rejected", () => {
    const def = validDef();
    def.nodes[0].retry = { maxAttempts: 3, backoffMs: 1000, backoffMultiplier: 0, retryOn: ["timeout"] };
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.path.includes("backoffMultiplier")));
  });

  test("duplicate node id → rejected", () => {
    const def = validDef();
    def.nodes.push({ ...def.nodes[0] }); // duplicate the trigger; id repeats
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.some(e => e.message.includes("duplicate")));
  });

  test("multiple errors reported together", () => {
    const def = validDef();
    def.entryNodeId = asTrainId("ghost");       // error 1
    def.nodes[0].next = [asTrainId("ghost2")];   // error 2
    def.nodes[1].dependsOn = [asTrainId("ghost3")]; // error 3
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.ok(result.errors.length >= 3, `expected >=3 errors, got ${result.errors.length}`);
  });
});

describe("T2b: reachability warnings (non-blocking)", () => {
  test("orphan node (no next chain) → warning, still ok", () => {
    // the exact mistake that bit the e2e run: nodes present but the next chain stops early
    const def = validDef();
    def.nodes.push({
      id: asTrainId("orphan"),
      type: "train.action.log",
      name: "Forgotten node",
      params: {},
    });
    const result = validateDefinition(def);
    assert.ok(result.ok, "unreachable node must NOT reject the definition");
    assert.equal(result.errors.length, 0);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0].path, /nodes\.orphan/);
    assert.match(result.warnings[0].message, /unreachable node/);
  });

  test("dependsOn alone does NOT create reachability", () => {
    // mirrors release-gate's shape: build has dependsOn on test, but reachability comes from next
    const def = validDef();
    def.nodes.push({
      id: asTrainId("sideguy"),
      type: "train.action.log",
      name: "Only dependsOn",
      params: {},
      dependsOn: [asTrainId("read")],
    });
    const result = validateDefinition(def);
    assert.ok(result.ok);
    assert.ok(result.warnings.some((w) => w.path.includes("sideguy")), "dependsOn must not rescue reachability");
  });

  test("fully linked chain → zero warnings", () => {
    const result = validateDefinition(validDef());
    assert.equal(result.warnings.length, 0);
  });

  test("missing entryNodeId → reachability check skipped, no crash", () => {
    const def = validDef();
    def.entryNodeId = asTrainId("ghost");
    const result = validateDefinition(def);
    assert.ok(!result.ok);
    assert.equal(result.warnings.length, 0, "no reachability pass without a real entry");
  });
});
