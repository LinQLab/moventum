/**
 * Moventum Strike — 报时事件契约（discriminated union）。
 *
 * StrikeEvent 是工作流实例对外的可观测事件（"整点报时"），
 * 是 fleet-console / 任何监控面板的消费契约。四类实例级事件：
 *
 *   instance.started   → 实例开始执行
 *   instance.waiting   → HITL 审批拦截（等待外部决定）
 *   instance.resolved  → 审批决议（allow/deny）
 *   instance.terminal  → 终态（success/error/canceled）
 *
 * 设计纪律：
 *   - 只发实例级事件（报时不逐秒报）；节点级细节走 Barrel 查询
 *   - 全部字段只增不改（向前兼容，新字段可选）
 *   - ts 为 ISO 8601 字符串
 */

export type StrikeOutcome = "success" | "error" | "canceled";

export type StrikeEvent =
  | { kind: "instance.started"; instanceId: string; workflowId: string; ts: string }
  | { kind: "instance.waiting"; instanceId: string; nodeId: string; reason: string; ts: string }
  | { kind: "instance.resolved"; instanceId: string; nodeId: string; decision: "allow" | "deny"; ts: string }
  | { kind: "instance.terminal"; instanceId: string; outcome: StrikeOutcome; ts: string };

export type StrikeEventKind = StrikeEvent["kind"];

/** sink 契约：emit 允许返回 void 或 Promise；失败由 reporter 捕获重试，不外泄 */
export interface StrikeSink {
  emit(event: StrikeEvent): Promise<void> | void;
}

/** 引擎侧持有的最小发射器（同步入队，永不抛错） */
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
    kind === "instance.terminal"
  );
}
