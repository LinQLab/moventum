/**
 * Moventum Train — workflow definition DSL (declarative TS).
 *
 * Node type enums follow the real dewpoint.mjs event semantics (AgentEventType in src/state/types.ts);
 * no invented toolCall names. The validator lives in validate.ts, zero external dependencies.
 */

// ── Brand IDs ────────────────────────────────────────────
export type TrainId = string & { readonly __brand: "TrainId" };

export function asTrainId(id: string): TrainId {
  return id as TrainId;
}

// ── Node type enums ──────────────────────────────────────
export type MoventumNodeType =
  | "train.trigger.agentRun" // run_start
  | "train.action.toolStart" // tool_start (name/args/risk)
  | "train.action.toolResult" // tool_result (ok/output/callId)
  | "train.action.readFile" // general: read a file (built-in node pack)
  | "train.action.writeFile" // general: write a file (built-in node pack; covered by default gate)
  | "train.action.runShell" // general: run a shell command (built-in node pack)
  | "train.action.log" // general: log a line (built-in node pack)
  | "train.approval.hitl" // approval_required → waiting
  | "train.action.wait" // control: fixed duration or external wake-up
  | "train.control.branch" // conditional branch
  | "train.output.trace"; // write to the execution trace

// ── Node definition ──────────────────────────────────────
export interface TrainNode {
  id: TrainId;
  type: MoventumNodeType;
  name: string;
  params: Record<string, unknown>;
  next?: TrainId[];
  dependsOn?: TrainId[];
  retry?: RetryPolicy;
  /**
   * Idempotency declaration (for crash recovery): true = side effects are safe to rerun (readFile/writeFile/log);
   * absent means non-idempotent (runShell etc.) — after a crash, if the record shows "intent written, outcome
   * unknown", non-idempotent nodes are never auto-rerun; the instance is set to INTENT_UNRESOLVED for manual confirmation.
   */
  idempotent?: boolean;
}

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
  backoffMultiplier: number;
  retryOn: string[];
}

// ── Top-level definition ─────────────────────────────────
export interface TrainDefinition {
  id: string;
  name: string;
  version: string;
  nodes: TrainNode[];
  entryNodeId: TrainId;
  settings: TrainSettings;
}

export interface TrainSettings {
  allowAutoApprove: boolean;
  persistTrace: boolean;
  nornpassGate: boolean;
}

// ── Execution instance ───────────────────────────────────
export type ExecutionStatus = "new" | "running" | "waiting" | "success" | "error" | "crashed" | "canceled" | "unknown";

export interface WorkflowInstance {
  id: string;
  workflowId: string;
  status: ExecutionStatus;
  currentNodeId?: string;
  startedAt: string;
  finishedAt?: string;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  traceId?: string;
  error?: WorkflowError;
}

export interface WorkflowError {
  nodeId: string;
  message: string;
  code: string;
  timestamp: string;
  retryable: boolean;
}

// ── Node execution result ────────────────────────────────
export interface NodeExecutionResult {
  nodeId: string;
  status: "success" | "error" | "skipped";
  output: Record<string, unknown>;
  durationMs: number;
  timestamp: string;
}

// ── Approval records ─────────────────────────────────────
export interface ApprovalRecord {
  nodeId: string;
  decision: "allow" | "deny" | "pending";
  decidedBy: string;
  decidedAt?: string;
  reason?: string;
}
