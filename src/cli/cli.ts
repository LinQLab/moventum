#!/usr/bin/env node
/**
 * Moventum CLI — run workflows and approvals end to end, no code.
 *
 *   moventum init                        Create tables (idempotent)
 *   moventum run <workflow.json>         Import definition and execute; prints next command when blocked on approval
 *   moventum list [--limit N]            Recent instances (status overview)
 *   moventum show <instanceId>           Instance details + node timeline
 *   moventum approve <instanceId> <allow|deny>   Resolve HITL and resume execution
 *   moventum recover <instanceId>        Instance recovery after crash/kill
 *   moventum cancel <instanceId>         Cooperative cancel (stops after the current node finishes)
 *
 * Design: zero dependencies (node:util parseArgs); built-in node pack registered by default (hosts may skip registration when embedding).
 * Library reuse: all cmd* functions are exported; main() only parses and dispatches.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createCliEngine } from "../runtime.ts";
import { initBarrel, upsertDefinition, listInstances, getNodeExecutions, getInstance, getDefinition } from "../barrel/repository.ts";
import { validateDefinition } from "../train/validate.ts";
import type { TrainDefinition, WorkflowInstance } from "../train/types.ts";

// ── Symbols and formatting ───────────────────────────────
const ICON: Record<string, string> = {
  new: "○",
  running: "◐",
  waiting: "⏸",
  success: "✓",
  error: "✗",
  crashed: "⚠",
  canceled: "⊘",
  unknown: "?",
  skipped: "−",
};

function fmtInstance(row: Record<string, unknown>): string {
  const icon = ICON[String(row.status)] ?? "?";
  return `${icon} ${row.id}  [${row.status}]  ${row.workflow_id}${row.current_node_id ? ` @ ${row.current_node_id}` : ""}`;
}

/** Load and validate a definition from a JSON file (fail-closed: validation failure throws a locatable error). */
export function loadDefinitionFile(filePath: string): TrainDefinition {
  const raw = JSON.parse(readFileSync(filePath, "utf-8"));
  const result = validateDefinition(raw);
  if (!result.ok) {
    const detail = result.errors.map((e) => `  - ${e.path}: ${e.message}`).join("\n");
    throw new Error(`workflow definition invalid:\n${detail}`);
  }
  return raw as TrainDefinition;
}

// ── cmd: init ────────────────────────────────────────────
export function cmdInit(): string {
  const db = initBarrel();
  db.close();
  return "schema applied (idempotent)";
}

// ── cmd: run ─────────────────────────────────────────────
export async function cmdRun(
  filePath: string,
  db: ReturnType<typeof initBarrel>,
): Promise<string> {
  const def = loadDefinitionFile(filePath);
  const engine = createCliEngine(db);
  engine.registerDefinition(def);

  upsertDefinition(db, {
    id: def.id,
    name: def.name,
    version: def.version,
    definition: JSON.stringify(def),
  });

  const instanceId = engine.createInstance(def.id, {});
  const instance = await engine.run(instanceId);
  return renderInstanceOutcome(instance);
}

function renderInstanceOutcome(instance: WorkflowInstance): string {
  if (instance.status === "waiting") {
    return [
      `⏸ waiting for approval  ${instance.id}`,
      `   node: ${instance.currentNodeId}`,
      `   next: moventum approve ${instance.id} allow   (or deny)`,
    ].join("\n");
  }
  if (instance.status === "error") {
    return [
      `✗ error  ${instance.id}`,
      `   ${instance.error?.code}: ${instance.error?.message}`,
      `   trace: moventum show ${instance.id}`,
    ].join("\n");
  }
  return `${ICON[instance.status]} ${instance.status}  ${instance.id}`;
}

// ── cmd: list ────────────────────────────────────────────
export function cmdList(db: ReturnType<typeof initBarrel>, limit = 20): string {
  const rows = listInstances(db, limit);
  if (rows.length === 0) return "(no instances yet — run a workflow first)";
  return rows.map(fmtInstance).join("\n");
}

// ── cmd: show ────────────────────────────────────────────
export function cmdShow(db: ReturnType<typeof initBarrel>, instanceId: string): string {
  const row = getInstance(db, instanceId);
  if (!row) throw new Error(`instance not found: ${instanceId}`);

  const lines = [fmtInstance(row), ""];
  const defRow = getDefinition(db, String(row.workflow_id));
  const def = defRow ? (JSON.parse(defRow.definition) as TrainDefinition) : null;
  const nodeName = (id: string | null): string => {
    if (!def || !id) return String(id ?? "—");
    const node = def.nodes.find((n) => n.id === id);
    return node ? `${node.name} (${id})` : id;
  };

  const execs = getNodeExecutions(db, instanceId);
  if (execs.length === 0) {
    lines.push("  (no node executions recorded)");
  } else {
    lines.push("  node timeline:");
    for (const e of execs) {
      const icon = ICON[String(e.status)] ?? "?";
      lines.push(`    ${icon} ${nodeName(String(e.node_id))}  [${e.status}]  ${e.duration_ms}ms  attempt=${e.attempt}`);
    }
  }

  if (row.status === "waiting") {
    lines.push("");
    lines.push(`  next: moventum approve ${instanceId} allow   (or deny)`);
  }
  return lines.join("\n");
}

// ── cmd: approve ─────────────────────────────────────────
export async function cmdApprove(
  db: ReturnType<typeof initBarrel>,
  instanceId: string,
  decision: "allow" | "deny",
): Promise<string> {
  const row = getInstance(db, instanceId);
  if (!row) throw new Error(`instance not found: ${instanceId}`);
  if (row.status !== "waiting") {
    throw new Error(`instance is not waiting (current: ${row.status})`);
  }

  const engine = createCliEngine(db);
  // Cross-process recovery: definition read back from the Barrel (engine in-memory cache is empty)
  const defRow = getDefinition(db, String(row.workflow_id));
  if (!defRow) throw new Error(`definition not found: ${row.workflow_id}`);
  engine.registerDefinition(JSON.parse(defRow.definition));

  const instance = await engine.resume(instanceId, decision);
  return renderInstanceOutcome(instance);
}

// ── cmd: recover ─────────────────────────────────────────
export async function cmdRecover(
  db: ReturnType<typeof initBarrel>,
  instanceId: string,
): Promise<string> {
  const row = getInstance(db, instanceId);
  if (!row) throw new Error(`instance not found: ${instanceId}`);

  const engine = createCliEngine(db);
  // Cross-process recovery: definition read back from the Barrel (engine in-memory cache is empty)
  const defRow = getDefinition(db, String(row.workflow_id));
  if (!defRow) throw new Error(`definition not found: ${row.workflow_id}`);
  engine.registerDefinition(JSON.parse(defRow.definition));

  const instance = await engine.recover(instanceId);
  return renderInstanceOutcome(instance);
}

// ── cmd: cancel ───────────────────────────────────────────
/**
 * Cooperatively cancel an instance: sets canceled immediately.
 * The node currently executing is not interrupted; the run loop stops at the next node boundary (no half-applied side effects).
 */
export async function cmdCancel(
  db: ReturnType<typeof initBarrel>,
  instanceId: string,
): Promise<string> {
  const row = getInstance(db, instanceId);
  if (!row) throw new Error(`instance not found: ${instanceId}`);

  const engine = createCliEngine(db);
  const instance = await engine.cancel(instanceId);
  return renderInstanceOutcome(instance);
}

// ── main: parse + dispatch ───────────────────────────────
export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;

  try {
    if (command === "init") {
      console.log(cmdInit());
      return 0;
    }

    const db = initBarrel();

    if (command === "run") {
      if (!rest[0]) throw new Error("usage: moventum run <workflow.json>");
      console.log(await cmdRun(rest[0], db));
      return 0;
    }

    if (command === "list") {
      const parsed = parseArgs({
        args: rest,
        options: { limit: { type: "string", default: "20" } },
      });
      console.log(cmdList(db, Number(parsed.values.limit ?? 20)));
      return 0;
    }

    if (command === "show") {
      if (!rest[0]) throw new Error("usage: moventum show <instanceId>");
      console.log(cmdShow(db, rest[0]));
      return 0;
    }

    if (command === "recover") {
      if (!rest[0]) throw new Error("usage: moventum recover <instanceId>");
      console.log(await cmdRecover(db, rest[0]));
      return 0;
    }

    if (command === "cancel") {
      if (!rest[0]) throw new Error("usage: moventum cancel <instanceId>");
      console.log(await cmdCancel(db, rest[0]));
      return 0;
    }

    if (command === "approve") {
      const [instanceId, decision] = rest;
      if (!instanceId || (decision !== "allow" && decision !== "deny")) {
        throw new Error("usage: moventum approve <instanceId> <allow|deny>");
      }
      console.log(await cmdApprove(db, instanceId, decision));
      return 0;
    }

    if (command === "serve") {
      const parsed = parseArgs({
        args: rest,
        options: { port: { type: "string", default: "7788" } },
      });
      const { startServe } = await import("../serve/server.ts");
      const handle = await startServe({ port: Number(parsed.values.port ?? 7788) });
      console.log(`moventum webui  →  http://127.0.0.1:${handle.port}  (ctrl+c to stop)`);
      return 0; // server.listen holds the active handle; the process will not exit
    }

    console.error(`moventum — local workflow engine
usage:
  moventum init                              apply schema (idempotent)
  moventum run <workflow.json>               import definition and execute
  moventum list [--limit N]                  recent instances
  moventum show <instanceId>                 instance detail + node timeline
  moventum approve <instanceId> <allow|deny> resolve HITL approval and resume
  moventum recover <instanceId>              recover a crashed/killed instance
  moventum cancel <instanceId>               cancel cooperatively (stops at next node boundary)
  moventum serve [--port N]                  start local webui (default port 7788)`);
    return command ? 2 : 0;
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

// Direct execution entry (not triggered on import)
const isDirectRun =
  process.argv[1] && /cli\.(ts|js)$/.test(process.argv[1].replace(/\\/g, "/"));
if (isDirectRun) {
  const exit = await main(process.argv.slice(2));
  process.exitCode = exit;
}
