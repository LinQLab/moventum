/**
 * Moventum 内置节点包 — 开箱即用的通用动作。
 *
 * 设计：纯 Node 实现，零依赖；动作失败 = handler 抛错（引擎统一捕获
 * 置为节点 error）。宿主可全部替换：不调用 registerBuiltinHandlers()
 * 就不会注册任何一个。
 *
 *   readFile  { path }                          → { content, size }
 *   writeFile { path, content }                 → { path, bytes }   ※默认门禁覆盖
 *   runShell  { command, cwd?, timeoutMs? }     → { stdout, stderr, exitCode }
 *               非零退出 = 节点失败
 *   wait      { ms } (上限 5 分钟防呆)           → { waitedMs }
 *   log       { message }                       → stderr 打印
 */

import { readFileSync, writeFileSync } from "node:fs";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { registerHandler } from "../escapement/engine.ts";
import type { NodeHandler } from "../escapement/engine.ts";

const execAsync = promisify(exec);

const WAIT_MAX_MS = 5 * 60 * 1000;

// ── readFile ─────────────────────────────────────────────
const readFileHandler: NodeHandler = async (node) => {
  const path = String(node.params.path ?? "");
  if (!path) throw new Error("readFile: params.path is required");
  const content = readFileSync(path, "utf-8");
  return {
    nodeId: node.id,
    status: "success",
    output: { path, content, size: Buffer.byteLength(content) },
    durationMs: 0,
    timestamp: new Date().toISOString(),
  };
};

// ── writeFile ────────────────────────────────────────────
const writeFileHandler: NodeHandler = async (node) => {
  const path = String(node.params.path ?? "");
  const content = String(node.params.content ?? "");
  if (!path) throw new Error("writeFile: params.path is required");
  writeFileSync(path, content, "utf-8");
  return {
    nodeId: node.id,
    status: "success",
    output: { path, bytes: Buffer.byteLength(content) },
    durationMs: 0,
    timestamp: new Date().toISOString(),
  };
};

// ── runShell ─────────────────────────────────────────────
const runShellHandler: NodeHandler = async (node) => {
  const command = String(node.params.command ?? "");
  if (!command) throw new Error("runShell: params.command is required");
  const cwd = node.params.cwd ? String(node.params.cwd) : undefined;
  const timeoutMs = node.params.timeoutMs ? Number(node.params.timeoutMs) : 60_000;

  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    const result = await execAsync(command, { cwd, timeout: timeoutMs, windowsHide: true });
    stdout = result.stdout ?? "";
    stderr = result.stderr ?? "";
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    stdout = e.stdout ?? "";
    stderr = e.stderr ?? String(err);
    exitCode = typeof e.code === "number" ? e.code : 1;
  }

  // 非零退出 = 节点失败（引擎捕获后置实例 error）
  if (exitCode !== 0) {
    throw new Error(`runShell exited ${exitCode}: ${stderr.slice(0, 500) || command}`);
  }

  return {
    nodeId: node.id,
    status: "success",
    output: { stdout: stdout.slice(0, 10_000), stderr: stderr.slice(0, 10_000), exitCode },
    durationMs: 0,
    timestamp: new Date().toISOString(),
  };
};

// ── wait ─────────────────────────────────────────────────
const waitHandler: NodeHandler = async (node) => {
  const ms = Math.min(Math.max(Number(node.params.ms ?? 0), 0), WAIT_MAX_MS);
  if (ms > 0) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
  return {
    nodeId: node.id,
    status: "success",
    output: { waitedMs: ms },
    durationMs: ms,
    timestamp: new Date().toISOString(),
  };
};

// ── log ──────────────────────────────────────────────────
const logHandler: NodeHandler = async (node) => {
  const message = String(node.params.message ?? "");
  console.error(`[moventum] ${message}`);
  return {
    nodeId: node.id,
    status: "success",
    output: { logged: true },
    durationMs: 0,
    timestamp: new Date().toISOString(),
  };
};

/** 是否已注册（幂等保护） */
let registered = false;

/** 注册全部内置节点（幂等；宿主不调用则一个都不注册）。 */
export function registerBuiltinHandlers(): void {
  if (registered) return;
  registerHandler("train.action.readFile", readFileHandler);
  registerHandler("train.action.writeFile", writeFileHandler);
  registerHandler("train.action.runShell", runShellHandler);
  registerHandler("train.action.wait", waitHandler);
  registerHandler("train.action.log", logHandler);
  registered = true;
}
