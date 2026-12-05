/**
 * Moventum built-in node pack — general-purpose actions that work out of the box.
 *
 * Design: pure Node, zero dependencies; action failure = handler throws (the engine catches and
 * marks the node as error). Hosts can replace everything: if registerBuiltinHandlers() is not
 * called, none of them get registered.
 *
 *   readFile  { path }                          → { content, size }
 *   writeFile { path, content }                 → { path, bytes }   (* covered by default gate)
 *   runShell  { command, cwd?, timeoutMs? }     → { stdout, stderr, exitCode }
 *               non-zero exit = node failure
 *   wait      { ms } (capped at 5 minutes)        → { waitedMs }
 *   log       { message }                       → prints to stderr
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

  // Non-zero exit = node failure (engine catches and marks the instance error)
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

/** Whether already registered (idempotence guard) */
let registered = false;

/** Register all built-in nodes (idempotent; hosts that never call this register none). */
export function registerBuiltinHandlers(): void {
  if (registered) return;
  registerHandler("train.action.readFile", readFileHandler);
  registerHandler("train.action.writeFile", writeFileHandler);
  registerHandler("train.action.runShell", runShellHandler);
  registerHandler("train.action.wait", waitHandler);
  registerHandler("train.action.log", logHandler);
  registered = true;
}
