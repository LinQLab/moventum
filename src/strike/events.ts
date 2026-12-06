/**
 * Moventum Strike — reporting event contract (discriminated union).
 *
 * StrikeEvent is the externally observable event stream of a workflow instance (the "hourly chime"),
 * the consumption contract for fleet-console / any monitoring dashboard. Four instance-level events:
 *
 *   instance.started   → instance started executing
 *   instance.waiting   → HITL approval interception (waiting on an external decision)
 *   instance.resolved  → approval resolved (allow/deny)
 *   instance.retried   → failed instance forked for retry-from-failure (new instance)
 *   instance.terminal  → terminal state (success/error/canceled)
 *
 * Design discipline:
 *   - Instance-level events only (the chime does not tick per second); node-level detail goes through Barrel queries
 *   - Fields are append-only (forward compatible, new fields optional)
 *   - ts is an ISO 8601 string
 */

export type StrikeOutcome = "success" | "error" | "canceled";

export type StrikeEvent =
  | { kind: "instance.started"; instanceId: string; workflowId: string; ts: string }
  | { kind: "instance.waiting"; instanceId: string; nodeId: string; reason: string; ts: string }
  | { kind: "instance.resolved"; instanceId: string; nodeId: string; decision: "allow" | "deny"; ts: string }
  | { kind: "instance.retried"; instanceId: string; parentInstanceId: string; resumeFrom: string; ts: string }
  | { kind: "instance.terminal"; instanceId: string; outcome: StrikeOutcome; ts: string };

export type StrikeEventKind = StrikeEvent["kind"];

/** Sink contract: emit may return void or a Promise; failures are caught and retried by the reporter, never leaked */
export interface StrikeSink {
  emit(event: StrikeEvent): Promise<void> | void;
}

/** Minimal emitter held engine-side (synchronous enqueue, never throws) */
export interface StrikeEmitter {
  emit(event: StrikeEvent): void;
}

export function isStrikeEvent(value: unknown): value is StrikeEvent {
  if (typeof value !== "object" || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return (
    kind === "instance.started" ||
    kind === "instance.waiting" ||
    kind === "instance.resolved" ||
    kind === "instance.retried" ||
    kind === "instance.terminal"
  );
}
