/**
 * Moventum Train — 工作流定义 DSL（TS 声明式）。
 *
 * 节点类型枚举沿用 dewpoint.mjs 真实事件语义（src/state/types.ts AgentEventType），
 * 不自造 toolCall 名。校验器在 validate.ts 内建，零外部依赖。
 */

// ── 品牌 ID ──────────────────────────────────────────────
export type TrainId = string & { readonly __brand: "TrainId" };

export function asTrainId(id: string): TrainId {
  return id as TrainId;
}

// ── 节点类型枚举 ─────────────────────────────────────────
export type MoventumNodeType =
  | "train.trigger.agentRun" // run_start
  | "train.action.toolStart" // tool_start（name/args/risk）
  | "train.action.toolResult" // tool_result（ok/output/callId）
  | "train.action.readFile" // 通用：读文件（内置节点包）
  | "train.action.writeFile" // 通用：写文件（内置节点包；默认门禁覆盖）
  | "train.action.runShell" // 通用：跑 shell 命令（内置节点包）
  | "train.action.log" // 通用：打日志（内置节点包）
  | "train.approval.hitl" // approval_required → waiting
  | "train.action.wait" // 控制：固定时长或外部唤醒
  | "train.control.branch" // 条件分支
  | "train.output.trace"; // 写入执行 trace

// ── 节点定义 ─────────────────────────────────────────────
export interface TrainNode {
  id: TrainId;
  type: MoventumNodeType;
  name: string;
  params: Record<string, unknown>;
  next?: TrainId[];
  dependsOn?: TrainId[];
  retry?: RetryPolicy;
  /**
   * 幂等声明（崩溃恢复用）：true = 副作用可安全重跑（readFile/writeFile/log）；
   * 缺省视为非幂等（runShell 等）——崩溃后若发现"意图已记录、结果未知"，
   * 非幂等节点不会自动重跑，实例置 INTENT_UNRESOLVED 等人工确认。
   */
  idempotent?: boolean;
}

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
  backoffMultiplier: number;
  retryOn: string[];
}

// ── 顶层定义 ─────────────────────────────────────────────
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

// ── 执行实例 ─────────────────────────────────────────────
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

// ── 节点执行结果 ─────────────────────────────────────────
export interface NodeExecutionResult {
  nodeId: string;
  status: "success" | "error" | "skipped";
  output: Record<string, unknown>;
  durationMs: number;
  timestamp: string;
}

// ── 审批记录 ─────────────────────────────────────────────
export interface ApprovalRecord {
  nodeId: string;
  decision: "allow" | "deny" | "pending";
  decidedBy: string;
  decidedAt?: string;
  reason?: string;
}
