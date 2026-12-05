/**
 * Moventum Escapement — execution state machine (8-state transition table).
 *
 * Modeled on n8n execution-status.ts, with waiting refined into HITL approval interception.
 * The transition table is the single source of truth; transfer() is the only state-change entry point.
 */

import type { ExecutionStatus } from "../train/types.ts";

// ── Legal transition table ───────────────────────────────
export const TRANSITIONS: Readonly<Record<ExecutionStatus, readonly ExecutionStatus[]>> = {
  new: ["running", "canceled"],
  running: ["waiting", "success", "error", "crashed", "canceled"],
  waiting: ["running", "canceled"],
  success: [],
  error: [],
  canceled: [],
  crashed: ["running", "error", "canceled"], // recovery found residue that cannot auto-resolve (non-idempotent side effect pending) → error
  unknown: ["running", "canceled"],
};

// ── Crash-recoverable set (modeled on n8n CRASHABLE_EXECUTION_STATUSES) ──
export const CRASHABLE: ReadonlySet<ExecutionStatus> = new Set<ExecutionStatus>(["new", "running", "unknown"]);

// ── Terminal set ─────────────────────────────────────────
export const TERMINAL: ReadonlySet<ExecutionStatus> = new Set<ExecutionStatus>(["success", "error", "canceled"]);

// ── Waiting sentinel (modeled on n8n constants.ts) ──────
export const WAIT_INDEFINITELY = "3000-01-01";
export const MAX_IN_PROCESS_WAIT_MS = 65_000;

// ── Transition error ─────────────────────────────────────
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

// ── Single state-change entry point ──────────────────────
export function transfer(from: ExecutionStatus, to: ExecutionStatus): ExecutionStatus {
  const allowed = TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new TransferError(from, to, allowed);
  }
  return to;
}

// ── Helper queries ───────────────────────────────────────
export function canTransfer(from: ExecutionStatus, to: ExecutionStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(status: ExecutionStatus): boolean {
  return TERMINAL.has(status);
}

export function isCrashable(status: ExecutionStatus): boolean {
  return CRASHABLE.has(status);
}
