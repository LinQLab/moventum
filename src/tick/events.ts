/**
 * Moventum Tick — event contract (discriminated union).
 *
 * TickEvent is the intermediate representation between host event streams and engine actions:
 *   node     → one node execution record (started/success/error/skipped)
 *   waiting  → HITL approval interception (maps to the engine waiting state)
 *   resolved → approval resolved (allow/deny)
 *   instance → instance-level state transition (terminal semantics such as success/canceled)
 *
 * One host event can produce zero to many TickEvents (see map.ts).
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

/** TickEvent discriminated guard: host-side sink implementations narrow via switch (event.kind). */
export function isTickEvent(value: unknown): value is TickEvent {
  if (typeof value !== "object" || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "node" || kind === "waiting" || kind === "resolved" || kind === "instance";
}
