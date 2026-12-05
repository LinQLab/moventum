/**
 * Moventum Tick — host event mapper.
 *
 * HostEvent is the minimal envelope contract for dewpoint.mjs AgentEvents (Moventum only consumes
 * these fields and never imports host types — agent-agnostic). Mapping rules align with real event names:
 *
 *   Core mappings (with actions):
 *     run_start         → node(trigger, success)
 *     tool_start        → node(tool, started)          nodeId derived from callId
 *     tool_result       → node(tool, success|error)    based on the ok field
 *     diff              → node(writeFile, success)
 *     git_summary       → node(writeFile, success)     added/removed line summary
 *     approval_required → waiting                      enters HITL interception
 *     approval_resolved → resolved                     allow/deny
 *     error             → node(tool, error)
 *     aborted           → instance(canceled)
 *     done              → instance(success)
 *
 *   Silent passthrough (recorded but never asserted, extensible): text_delta / dry_run / checkpoint /
 *   rollback / context_compact / hook_result / verify_result / git_preflight /
 *   isolation_* / plan_steps / step_update / loop_break / usage → []
 *
 *   Unknown events → [] (fail-open: the branch is recorded, no throw, forward compatible)
 *
 * nodeId derivation rules (stability contract):
 *   - tool_start and tool_result pair via the same callId (tick-tool-<callId>);
 *   - approval_required and approval_resolved pair via the same callId
 *     (tick-approval-<callId>); when resolved lacks a callId it falls back to tick-approval-latest —
 *     hosts should keep pairing fields consistent wherever possible.
 */

import type { TickEvent } from "./events.ts";

// ── Host event minimal envelope ──────────────────────────
export interface HostEvent {
  /** dewpoint AgentEventType string */
  type: string;
  /** SSE id: line; basis for Last-Event-ID gap fill */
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

// ── nodeId derivation ────────────────────────────────────
const TRIGGER_NODE_ID = "tick-trigger";
const GIT_SUMMARY_NODE_ID = "tick-git-summary";
const APPROVAL_FALLBACK_ID = "tick-approval-latest";

function toolNodeId(callId?: string, seq?: number): string {
  return `tick-tool-${callId ?? seq ?? "unknown"}`;
}

function approvalNodeId(callId?: string): string {
  return callId ? `tick-approval-${callId}` : APPROVAL_FALLBACK_ID;
}

// ── Mapper (pure function; one host event → zero to many TickEvents) ──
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
          reason: (event.args?.reason as string) ?? event.reason ?? "HITL approval request",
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
      // Silent passthrough: unknown/non-core events are recorded but never asserted (forward compatible)
      return [];
  }
}

// ── Event classification helpers (for tests and host diagnostics) ──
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
