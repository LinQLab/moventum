/**
 * Moventum Tick — 事件契约（discriminated union）。
 *
 * TickEvent 是宿主事件流到引擎动作的中间表示：
 *   node     → 一次节点执行记录（started/success/error/skipped）
 *   waiting  → HITL 审批拦截（对应引擎 waiting 状态）
 *   resolved → 审批决议（allow/deny）
 *   instance → 实例级状态迁移（success/canceled 等终态语义）
 *
 * 一个宿主事件可产生零到多个 TickEvent（见 map.ts）。
 */

import type { ExecutionStatus, MoventumNodeType } from "../train/types.ts";

export type TickNodeStatus = "started" | "success" | "error" | "skipped";

export type TickEvent =
  | {
      kind: "node";
      nodeId: string;
      type: MoventumNodeType;
      status: TickNodeStatus;
      output: Record<string, unknown>;
    }
  | { kind: "waiting"; nodeId: string; reason: string }
  | { kind: "resolved"; nodeId: string; decision: "allow" | "deny" }
  | { kind: "instance"; status: ExecutionStatus };

/** TickEvent 判别守卫：宿主侧 sink 实现用 switch (event.kind) 窄化。 */
export function isTickEvent(value: unknown): value is TickEvent {
  if (typeof value !== "object" || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "node" || kind === "waiting" || kind === "resolved" || kind === "instance";
}
