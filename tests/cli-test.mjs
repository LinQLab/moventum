/**
 * Moventum CLI — end-to-end tests (T-CLI).
 *
 * node tests/cli-test.mjs
 *
 * Full scenario (approval flow with no code):
 *   1. cmdInit creates tables
 *   2. cmdRun a JSON workflow containing runShell/writeFile/HITL → waiting
 *   3. cmdList shows the waiting instance
 *   4. cmdApprove allow → resumes → success (cross-process semantics: a fresh engine reads the definition from the Barrel)
 *   5. cmdShow prints the node timeline
 *   Also covers: runShell non-zero exit → instance error; definition validation failure is fail-closed
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Temporary data dir + temp workspace
const dataDir = mkdtempSync(join(tmpdir(), "moventum-cli-data-"));
const workDir = mkdtempSync(join(tmpdir(), "moventum-cli-work-"));
process.env.MOVENTUM_DATA_DIR = dataDir;

import { initBarrel, clearAll } from "../src/barrel/repository.ts";
import { cmdInit, cmdRun, cmdList, cmdShow, cmdApprove, loadDefinitionFile } from "../src/cli/cli.ts";

let db;

before(() => {
  db = initBarrel();
});

after(() => {
  if (db) db.close();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { rmSync(workDir, { recursive: true, force: true }); } catch {}
});

// Workflow JSON: runShell → write file → HITL approval → wrap-up
// (writeFile uses an absolute path — the handler resolves relative paths against the process cwd, which is correct)
const productPath = join(workDir, "PRODUCT.md");
const workflow = {
  id: "cli-release",
  name: "CLI release flow",
  version: "1.0.0",
  nodes: [
    {
      id: "gen",
      type: "train.action.runShell",
      name: "Generate content",
      params: { command: 'node -e "process.stdout.write(\'hello from shell\')"', timeoutMs: 15000 },
      next: ["save"],
    },
    {
      id: "save",
      type: "train.action.writeFile",
      name: "Write artifact",
      params: { path: productPath, content: "# release notes\n" },
      next: ["approve"],
    },
    {
      id: "approve",
      type: "train.approval.hitl",
      name: "Publish approval",
      params: { reason: "Confirm publishing PRODUCT.md?" },
    },
  ],
  entryNodeId: "gen",
  settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
};

describe("T-CLI: end to end (run → waiting → approve → success)", () => {
  test("cmdInit idempotent table creation", () => {
    const out1 = cmdInit();
    const out2 = cmdInit();
    assert.match(out1, /schema applied/);
    assert.match(out2, /schema applied/);
  });

  test("run: blocks at HITL → waiting + prints the approve command", async () => {
    const wfPath = join(workDir, "workflow.json");
    writeFileSync(wfPath, JSON.stringify(workflow));

    const out = await cmdRun(wfPath, db);
    assert.match(out, /waiting for approval/);
    assert.match(out, /moventum approve .* allow/);
    assert.match(out, /approve/); // stuck at the approval node
  });

  test("shell actually runs + artifact actually lands", () => {
    assert.ok(existsSync(productPath), "writeFile handler should have created PRODUCT.md");
    assert.equal(readFileSync(productPath, "utf-8"), "# release notes\n");
  });

  test("cmdList: waiting instance visible", async () => {
    const out = cmdList(db);
    assert.match(out, /⏸/);
    assert.match(out, /cli-release/);
    assert.match(out, /\[waiting\]/);
  });

  test("cmdApprove allow: resumes → success (cross-process semantics)", async () => {
    // Parse the instance ID from list output (simulating a real user)
    const listOut = cmdList(db);
    const m = listOut.match(/(cli-release-\d+-[a-z0-9]+)/);
    assert.ok(m, "instance id should appear in list output");
    const instanceId = m[1];

    const out = await cmdApprove(db, instanceId, "allow");
    assert.match(out, /✓ success/);
  });

  test("cmdShow: full node timeline (runShell/writeFile success)", async () => {
    const listOut = cmdList(db);
    const m = listOut.match(/(cli-release-\d+-[a-z0-9]+)/);
    const instanceId = m[1];

    const out = cmdShow(db, instanceId);
    assert.match(out, /node timeline:/);
    assert.match(out, /Generate content \(gen\)\s+\[success\]/);
    assert.match(out, /Write artifact \(save\)\s+\[success\]/);
    assert.match(out, /\[success\]/);
  });
});

describe("T-CLI: failure paths", () => {
  test("runShell non-zero exit → instance error (fail-fast)", async () => {
    clearAll(db);
    const badWorkflow = {
      id: "cli-bad",
      name: "The flow that fails",
      version: "1.0.0",
      nodes: [
        { id: "boom", type: "train.action.runShell", name: "must fail", params: { command: "node -e \"process.exit(3)\"" } },
      ],
      entryNodeId: "boom",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const wfPath = join(workDir, "bad.json");
    writeFileSync(wfPath, JSON.stringify(badWorkflow));

    const out = await cmdRun(wfPath, db);
    assert.match(out, /✗ error/);
    assert.match(out, /exited 3/);
  });

  test("definition validation failure → fail-closed, error carries a path", async () => {
    const badDef = {
      id: "cli-invalid",
      name: "Dangling edge",
      version: "1.0.0",
      nodes: [{ id: "a", type: "train.action.log", name: "a", params: {}, next: ["ghost"] }],
      entryNodeId: "a",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const wfPath = join(workDir, "invalid.json");
    writeFileSync(wfPath, JSON.stringify(badDef));

    assert.throws(() => loadDefinitionFile(wfPath), (err) => {
      assert.ok(err.message.includes("workflow definition invalid"));
      assert.ok(err.message.includes("nodes.a.next"));
      return true;
    });
  });

  test("approve a non-waiting instance → explicit error", async () => {
    clearAll(db);
    const okWorkflow = {
      id: "cli-ok",
      name: "Direct success",
      version: "1.0.0",
      nodes: [{ id: "s", type: "train.action.log", name: "Log", params: { message: "hi" } }],
      entryNodeId: "s",
      settings: { allowAutoApprove: false, persistTrace: true, nornpassGate: false },
    };
    const wfPath = join(workDir, "ok.json");
    writeFileSync(wfPath, JSON.stringify(okWorkflow));

    await cmdRun(wfPath, db);
    const listOut = cmdList(db);
    const m = listOut.match(/(cli-ok-\d+-[a-z0-9]+)/);
    await assert.rejects(
      () => cmdApprove(db, m[1], "allow"),
      /not waiting/,
    );
  });
});
