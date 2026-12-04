/**
 * Moventum Tick — 宿主事件映射器。
 *
 * HostEvent 是 dewpoint.mjs AgentEvent 的最小信封契约（Moventum 只消费这些字段，
 * 不 import 宿主类型——agent 无关）。映射规则对齐真实事件名：
 *
 *   核心映射（有动作）：
 *     run_start         → node(trigger, success)
 *     tool_start        → node(tool, started)          nodeId 由 callId 派生
 *     tool_result       → node(tool, success|error)    按 ok 字段
 *     diff              → node(writeFile, success)
 *     git_summary       → node(writeFile, success)     增删行数汇总
 *     approval_required → waiting                      进入 HITL 拦截
 *     approval_resolved → resolved                     allow/deny
 *     error             → node(tool, error)
 *     aborted           → instance(canceled)
 *     done              → instance(success)
 *
 *   静默透传（记录但不断言，可扩展）：text_delta / dry_run / checkpoint /
 *   rollback / context_compact / hook_result / verify_result / git_preflight /
 *   isolation_* / plan_steps / step_update / loop_break / usage → []
 *
 *   未知事件 → []（fail-open：记录分支存在，不抛错，向前兼容）
 *
 * nodeId 派生规则（稳定性契约）：
 *   - tool_start 与 tool_result 靠同一 callId 配对（tick-tool-<callId>）；
 *   - approval_required 与 approval_resolved 靠同一 callId 配对
 *     （tick-approval-<callId>）；resolved 缺 callId 时回退 tick-approval-latest，
 *     宿主应尽量保证配对字段一致。
 */

import type { TickEvent } from "./events.ts";

// ── 宿主事件最小信封 ─────────────────────────────────────
export interface HostEvent {
  /** dewpoint AgentEventType 字符串 */
  type: string;
  /** SSE id: 行，Last-Event-ID 补帧依据 */
  seq?: number;
  callId?: string;
  name?: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  output?: string;
  decision?: string;
  reason?: string;
  path?: string;
  files?: unknown[];
  gitFiles?: unknown[];
  totalAdditions?: number;
  totalDeletions?: number;
}

// ── nodeId 派生 ──────────────────────────────────────────
const TRIGGER_NODE_ID = "tick-trigger";
const GIT_SUMMARY_NODE_ID = "tick-git-summary";
const APPROVAL_FALLBACK_ID = "tick-approval-latest";

function toolNodeId(callId?: string, seq?: number): string {
  return `tick-tool-${callId ?? seq ?? "unknown"}`;
}

function approvalNodeId(callId?: string): string {
  return callId ? `tick-approval-${callId}` : APPROVAL_FALLBACK_ID;
}

// ── 映射器（纯函数，一个宿主事件 → 零到多个 TickEvent）──
export function mapHostEvent(event: HostEvent): TickEvent[] {
  switch (event.type) {
    case "run_start":
      return [
        {
          kind: "node",
          nodeId: TRIGGER_NODE_ID,
          type: "train.trigger.agentRun",
          status: "success",
          output: {},
        },
      ];

    case "tool_start":
      return [
        {
          kind: "node",
          nodeId: toolNodeId(event.callId, event.seq),
          type: "train.action.toolStart",
          status: "started",
          output: { name: event.name ?? "unknown", risk: (event.args?.risk as string) ?? undefined },
        },
      ];

    case "tool_result":
      return [
        {
          kind: "node",
          nodeId: toolNodeId(event.callId, event.seq),
          type: "train.action.toolResult",
          status: event.ok === false ? "error" : "success",
          output: { ok: event.ok ?? true, output: event.output ?? "" },
        },
      ];

    case "diff":
      return [
        {
          kind: "node",
          nodeId: `tick-write-${event.callId ?? event.seq ?? "unknown"}`,
          type: "train.action.writeFile",
          status: "success",
          output: { path: event.path ?? undefined, files: event.files ?? [] },
        },
      ];

    case "git_summary":
      return [
        {
          kind: "node",
          nodeId: GIT_SUMMARY_NODE_ID,
          type: "train.action.writeFile",
          status: "success",
          output: {
            totalAdditions: event.totalAdditions ?? 0,
            totalDeletions: event.totalDeletions ?? 0,
            gitFiles: event.gitFiles ?? [],
          },
        },
      ];

    case "approval_required":
      return [
        {
          kind: "waiting",
          nodeId: approvalNodeId(event.callId),
          reason: (event.args?.reason as string) ?? event.reason ?? "HITL 审批请求",
        },
      ];

    case "approval_resolved":
      return [
        {
          kind: "resolved",
          nodeId: approvalNodeId(event.callId),
          decision: event.decision === "deny" ? "deny" : "allow",
        },
      ];

    case "error":
      return [
        {
          kind: "node",
          nodeId: toolNodeId(event.callId, event.seq),
          type: "train.action.toolResult",
          status: "error",
          output: { output: event.output ?? "" },
        },
      ];

    case "aborted":
      return [{ kind: "instance", status: "canceled" }];

    case "done":
      return [{ kind: "instance", status: "success" }];

    default:
      // 静默透传：未知/非核心事件记录但不断言（向前兼容）
      return [];
  }
}

// ── 事件分类辅助（供测试与宿主诊断）─────────────────────
export const CORE_EVENT_TYPES = [
  "run_start",
  "tool_start",
  "tool_result",
  "diff",
  "git_summary",
  "approval_required",
  "approval_resolved",
  "error",
  "aborted",
  "done",
] as const;

export const SILENT_EVENT_TYPES = [
  "text_delta",
  "dry_run",
  "checkpoint",
  "rollback",
  "context_compact",
  "hook_result",
  "verify_result",
  "git_preflight",
  "isolation_start",
  "isolation_fallback",
  "isolation_deps",
  "isolation_summary",
  "plan_steps",
  "step_update",
  "loop_break",
  "usage",
] as const;
