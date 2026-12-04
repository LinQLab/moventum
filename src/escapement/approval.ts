/**
 * Moventum Escapement — HITL 审批管理。
 *
 * 职责：
 *   1. 创建审批请求（写入 approvals 表，实例状态 → waiting）
 *   2. 决议审批（更新 approvals 表，实例状态 → running 或 canceled）
 *   3. 查询当前等待中的审批
 *
 * 与 interactionStore（前端）的对接：
 *   引擎调用 requestApproval() → 写入 Barrel → 前端监听 dewpoint SSE
 *   收到 approval_required 事件 → 显示 HitlCard → 用户决议 →
 *   调用 resolveApproval() → 更新 Barrel → 引擎恢复执行
 */

import { insertApproval, updateInstanceStatus, getApproval } from "../barrel/repository.ts";
// 
import { run, all } from "../barrel/sqlite.ts";

// ── 类型 ─────────────────────────────────────────────────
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

// ── 审批请求 ─────────────────────────────────────────────
export function requestApproval(db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>, instanceId: string, nodeId: string, reason: string): void {
  // 写入审批请求
  insertApproval(db, {
    id: `${instanceId}-${nodeId}-approval`,
    instance_id: instanceId,
    node_id: nodeId,
    decision: "pending",
    reason,
  });

  // 实例状态 → waiting
  updateInstanceStatus(db, instanceId, "waiting", nodeId);
}

// ── 审批决议 ─────────────────────────────────────────────
export function resolveApproval(db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>, instanceId: string, decision: "allow" | "deny", decidedBy: string = "user"): void {
  const approval = getApproval(db, instanceId);
  if (!approval) {
    throw new Error(`no pending approval for instance: ${instanceId}`);
  }

  // 更新审批记录
  run(db, "UPDATE approvals SET decision = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?", [decision, decidedBy, approval.id]);
}

// ── 查询当前等待中的审批 ─────────────────────────────────
export function getPendingApproval(db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>, instanceId: string) {
  return getApproval(db, instanceId);
}

// ── 查询实例的所有审批记录 ───────────────────────────────
export function listApprovals(db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>, instanceId: string) {
  return all(db, "SELECT * FROM approvals WHERE instance_id = ? ORDER BY created_at DESC", [instanceId]);
}
