/**
 * Moventum Escapement — 执行状态机（8 态迁移表）。
 *
 * 套 n8n execution-status.ts，细化 waiting 为 HITL 审批拦截。
 * 迁移表为唯一事实源，transfer 函数是唯一状态变更入口。
 */

import type { ExecutionStatus } from "../train/types.ts";

// ── 合法迁移表 ───────────────────────────────────────────
export const TRANSITIONS: Readonly<Record<ExecutionStatus, readonly ExecutionStatus[]>> = {
  new: ["running", "canceled"],
  running: ["waiting", "success", "error", "crashed", "canceled"],
  waiting: ["running", "canceled"],
  success: [],
  error: [],
  canceled: [],
  crashed: ["running", "error", "canceled"], // 恢复发现不可自动解决的残留（非幂等副作用未决）→ error
  unknown: ["running", "canceled"],
};

// ── 崩溃可恢复集合（参考 n8n CRASHABLE_EXECUTION_STATUSES）──
export const CRASHABLE: ReadonlySet<ExecutionStatus> = new Set<ExecutionStatus>(["new", "running", "unknown"]);

// ── 终态集合 ─────────────────────────────────────────────
export const TERMINAL: ReadonlySet<ExecutionStatus> = new Set<ExecutionStatus>(["success", "error", "canceled"]);

// ── 等待哨兵（参考 n8n constants.ts）──────────────────────
export const WAIT_INDEFINITELY = "3000-01-01";
export const MAX_IN_PROCESS_WAIT_MS = 65_000;

// ── 迁移异常 ─────────────────────────────────────────────
export class TransferError extends Error {
  from: ExecutionStatus;
  to: ExecutionStatus;
  allowed: readonly ExecutionStatus[];

  constructor(from: ExecutionStatus, to: ExecutionStatus, allowed: readonly ExecutionStatus[]) {
    super(`invalid transition: ${from} → ${to} (allowed: ${allowed.join(", ") || "none"})`);
    this.name = "TransferError";
    this.from = from;
    this.to = to;
    this.allowed = allowed;
  }
}

// ── 唯一状态变更入口 ─────────────────────────────────────
export function transfer(from: ExecutionStatus, to: ExecutionStatus): ExecutionStatus {
  const allowed = TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new TransferError(from, to, allowed);
  }
  return to;
}

// ── 辅助查询 ─────────────────────────────────────────────
export function canTransfer(from: ExecutionStatus, to: ExecutionStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(status: ExecutionStatus): boolean {
  return TERMINAL.has(status);
}

export function isCrashable(status: ExecutionStatus): boolean {
  return CRASHABLE.has(status);
}
