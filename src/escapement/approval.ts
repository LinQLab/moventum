/**
 * Moventum Escapement — HITL approval management.
 *
 * Responsibilities:
 *   1. Create approval request (writes the approvals table, instance status → waiting)
 *   2. Resolve approval (updates the approvals table, instance status → running or canceled)
 *   3. Query currently waiting approvals
 *
 * Integration with the (frontend) interactionStore:
 *   engine calls requestApproval() → written to Barrel → frontend listens on dewpoint SSE
 *   receives approval_required event → shows HitlCard → user resolves →
 *   calls resolveApproval() → updates Barrel → engine resumes execution
 */

import { insertApproval, updateInstanceStatus, getApproval } from "../barrel/repository.ts";
// 
import { run, all } from "../barrel/sqlite.ts";

// ── Types ────────────────────────────────────────────────
export interface ApprovalRequest {
  instanceId: string;
  nodeId: string;
  reason: string;
  createdAt: string;
}

export interface ApprovalDecision {
  decision: "allow" | "deny";
  decidedBy: string;
  decidedAt: string;
}

// ── Approval request ─────────────────────────────────────
export function requestApproval(db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>, instanceId: string, nodeId: string, reason: string): void {
  // Write the approval request
  insertApproval(db, {
    id: `${instanceId}-${nodeId}-approval`,
    instance_id: instanceId,
    node_id: nodeId,
    decision: "pending",
    reason,
  });

  // Instance status → waiting
  updateInstanceStatus(db, instanceId, "waiting", nodeId);
}

// ── Approval resolution ──────────────────────────────────
export function resolveApproval(db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>, instanceId: string, decision: "allow" | "deny", decidedBy: string = "user"): void {
  const approval = getApproval(db, instanceId);
  if (!approval) {
    throw new Error(`no pending approval for instance: ${instanceId}`);
  }

  // Update the approval record
  run(db, "UPDATE approvals SET decision = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?", [decision, decidedBy, approval.id]);
}

// ── Query currently waiting approvals ────────────────────
export function getPendingApproval(db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>, instanceId: string) {
  return getApproval(db, instanceId);
}

// ── Query all approval records for an instance ───────────
export function listApprovals(db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>, instanceId: string) {
  return all(db, "SELECT * FROM approvals WHERE instance_id = ? ORDER BY created_at DESC", [instanceId]);
}
