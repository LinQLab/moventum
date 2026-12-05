#!/usr/bin/env node
/**
 * Moventum CLI — 无代码跑通工作流与审批。
 *
 *   moventum init                        建表（幂等）
 *   moventum run <workflow.json>         导入定义并执行；卡审批时打印下一步命令
 *   moventum list [--limit N]            最近实例（状态一览）
 *   moventum show <instanceId>           实例详情 + 节点时间线
 *   moventum approve <instanceId> <allow|deny>   HITL 决议并恢复执行
 *   moventum recover <instanceId>        崩溃/杀进程后的实例恢复
 *   moventum cancel <instanceId>         协作式取消（当前节点跑完即停）
 *
 * 设计：零依赖（node:util parseArgs）；内置节点包默认注册（宿主嵌入时可不注册）。
 * 库复用：cmd* 函数全部导出，main() 只做 parse + dispatch。
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { initBarrel, upsertDefinition, listInstances, getNodeExecutions, getInstance, getDefinition } from "../barrel/repository.ts";
import { MoventumEngine } from "../escapement/engine.ts";
import { registerBuiltinHandlers } from "../nodes/index.ts";
import { validateDefinition } from "../train/validate.ts";
import type { TrainDefinition, WorkflowInstance } from "../train/types.ts";

// ── 符号与格式化 ─────────────────────────────────────────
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

/** 从 JSON 文件加载并校验定义（fail-closed：校验失败抛可定位错误）。 */
export function loadDefinitionFile(filePath: string): TrainDefinition {
  const raw = JSON.parse(readFileSync(filePath, "utf-8"));
  const result = validateDefinition(raw);
  if (!result.ok) {
    const detail = result.errors.map((e) => `  - ${e.path}: ${e.message}`).join("\n");
    throw new Error(`workflow definition invalid:\n${detail}`);
  }
  return raw as TrainDefinition;
}

/** 构建带内置节点的引擎（CLI 场景统一入口）。 */
export function createCliEngine(db: ReturnType<typeof initBarrel>): MoventumEngine {
  registerBuiltinHandlers();
  return new MoventumEngine(db);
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
  // 跨进程恢复：定义从 Barrel 读回（引擎内存缓存为空）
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
  // 跨进程恢复：定义从 Barrel 读回（引擎内存缓存为空）
  const defRow = getDefinition(db, String(row.workflow_id));
  if (!defRow) throw new Error(`definition not found: ${row.workflow_id}`);
  engine.registerDefinition(JSON.parse(defRow.definition));

  const instance = await engine.recover(instanceId);
  return renderInstanceOutcome(instance);
}

// ── cmd: cancel ───────────────────────────────────────────
/**
 * 协作式取消实例：立即置 canceled。
 * 正在执行的节点不会被中断，run 循环在下一个节点边界停止（无半截副作用）。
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
      return 0; // server.listen 持有活跃句柄，进程不会退出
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

// 直接执行入口（import 时不触发）
const isDirectRun =
  process.argv[1] && /cli\.(ts|js)$/.test(process.argv[1].replace(/\\/g, "/"));
if (isDirectRun) {
  const exit = await main(process.argv.slice(2));
  process.exitCode = exit;
}
