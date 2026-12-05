/**
 * Moventum Escapement — 执行引擎。
 *
 * 按 DAG 拓扑序执行节点，每节点写 Barrel，支持 HITL 审批拦截（waiting）。
 *
 * 设计：
 *   - 节点处理器通过 registerHandler 注册（依赖注入，引擎不持有具体实现）
 *   - 拓扑排序用 Kahn's algorithm（从 entryNodeId 可达子图）
 *   - 状态迁移唯一入口是 state.ts 的 transfer()（fail-closed）
 *   - 每节点执行前后写 Barrel（崩溃恢复依据）
 */

import type { TrainDefinition, TrainNode, TrainId, WorkflowInstance, NodeExecutionResult, MoventumNodeType, ExecutionStatus } from "../train/types.ts";
import { transfer, canTransfer, isTerminal } from "./state.ts";
import { insertInstance, getInstance, getDefinition, insertNodeExecution, updateInstanceStatus, getApproval, insertApproval, nodeExecutionId, getNodeExecution, insertNodeIntent, resolveNodeIntent } from "../barrel/repository.ts";
import { run } from "../barrel/sqlite.ts";
import { requiresGate, type GateProvider } from "../regulator/gate.ts";
import type { StrikeEvent, StrikeEmitter } from "../strike/events.ts";

// ── 类型 ─────────────────────────────────────────────────
export interface ExecutionContext {
  instanceId: string;
  workflowId: string;
  inputs: Record<string, unknown>;
  previousOutputs: Map<string, Record<string, unknown>>;
}

export type NodeHandler = (node: TrainNode, ctx: ExecutionContext) => Promise<NodeExecutionResult>;

// ── 节点处理器注册表 ─────────────────────────────────────
const handlers = new Map<MoventumNodeType, NodeHandler>();

export function registerHandler(type: MoventumNodeType, handler: NodeHandler): void {
  handlers.set(type, handler);
}

export function getHandler(type: MoventumNodeType): NodeHandler | undefined {
  return handlers.get(type);
}

// ── 拓扑排序（Kahn's algorithm，从 entryNodeId 可达子图）──
export function topoSort(nodes: TrainNode[], entryId: TrainId): TrainNode[] {
  const nodeMap = new Map<TrainId, TrainNode>(nodes.map((n) => [n.id, n]));

  // BFS 找可达节点
  const reachable = new Set<TrainId>();
  const queue: TrainId[] = [entryId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    const node = nodeMap.get(id);
    for (const nextId of node?.next ?? []) {
      if (nodeMap.has(nextId)) queue.push(nextId);
    }
  }

  // 在可达子图上做 Kahn's
  const inDegree = new Map<TrainId, number>();
  const adjList = new Map<TrainId, TrainId[]>();
  for (const id of reachable) {
    inDegree.set(id, 0);
    adjList.set(id, []);
  }
  for (const id of reachable) {
    const node = nodeMap.get(id)!;
    for (const nextId of node.next ?? []) {
      if (reachable.has(nextId)) {
        inDegree.set(nextId, (inDegree.get(nextId) ?? 0) + 1);
        adjList.get(id)!.push(nextId);
      }
    }
  }

  const q: TrainId[] = [];
  for (const id of reachable) {
    if (inDegree.get(id) === 0) q.push(id);
  }

  const sorted: TrainNode[] = [];
  while (q.length > 0) {
    const id = q.shift()!;
    sorted.push(nodeMap.get(id)!);
    for (const nextId of adjList.get(id) ?? []) {
      const deg = inDegree.get(nextId)! - 1;
      inDegree.set(nextId, deg);
      if (deg === 0) q.push(nextId);
    }
  }

  return sorted;
}

// ── 引擎 ─────────────────────────────────────────────────
export class MoventumEngine {
  private db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>;
  private defs: Map<string, TrainDefinition> = new Map();
  /** 可选门禁（Regulator）：requiresGate 节点执行前拦截，fail-closed */
  private gate: GateProvider | null;
  /** 可选报时（Strike）：实例级事件发射器，上报失败不阻塞引擎 */
  private strike: StrikeEmitter | null;

  constructor(
    db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>,
    options: { gate?: GateProvider; strike?: StrikeEmitter } = {},
  ) {
    this.db = db;
    this.gate = options.gate ?? null;
    this.strike = options.strike ?? null;
  }

  /** 发射报时事件：吞掉一切异常（上报永不阻塞引擎）。 */
  private report(event: StrikeEvent): void {
    if (!this.strike) return;
    try {
      this.strike.emit(event);
    } catch {
      // 上报失败永不阻塞引擎（reporter 侧还有队列重试兜底）
    }
  }

  private now(): string {
    return new Date().toISOString();
  }

  /** 注册工作流定义（内存缓存，引擎执行时使用） */
  registerDefinition(def: TrainDefinition): void {
    this.defs.set(def.id, def);
  }

  /** 创建工作流实例并写入 Barrel */
  createInstance(workflowId: string, inputs: Record<string, unknown> = {}): string {
    const def = this.defs.get(workflowId);
    if (!def) throw new Error(`workflow definition not found: ${workflowId}`);

    const instanceId = `${workflowId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    insertInstance(this.db, {
      id: instanceId,
      workflow_id: workflowId,
      status: "new",
      inputs: JSON.stringify(inputs),
      trace_id: instanceId,
    });

    return instanceId;
  }

  /**
   * 执行工作流实例。
   *
   * 从 entryNodeId 或 currentNodeId（断点恢复）开始，按拓扑序执行。
   * 遇到 approval.hitl 节点时，如果未决议，实例 → waiting 并返回。
   * 所有节点完成后，实例 → success。
   */
  async run(instanceId: string): Promise<WorkflowInstance> {
    // 加载实例
    const row = getInstance(this.db, instanceId);
    if (!row) throw new Error(`instance not found: ${instanceId}`);

    const instance: WorkflowInstance = {
      id: row.id,
      workflowId: row.workflow_id,
      status: row.status,
      currentNodeId: row.current_node_id ?? undefined,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? undefined,
      inputs: JSON.parse(row.inputs || "{}"),
      outputs: JSON.parse(row.outputs || "{}"),
      traceId: row.trace_id ?? undefined,
    };

    // 加载定义
    const defRow = getDefinition(this.db, instance.workflowId);
    if (!defRow) throw new Error(`definition not found: ${instance.workflowId}`);
    const def: TrainDefinition = JSON.parse(defRow.definition);

    // 拓扑排序
    const sorted = topoSort(def.nodes, def.entryNodeId);
    if (sorted.length === 0) {
      throw new Error("no reachable nodes from entry");
    }

    // 状态迁移：new → running
    if (instance.status === "new") {
      instance.status = transfer("new", "running");
      updateInstanceStatus(this.db, instanceId, "running");
      this.report({ kind: "instance.started", instanceId, workflowId: instance.workflowId, ts: this.now() });
    }

    const ctx: ExecutionContext = {
      instanceId,
      workflowId: instance.workflowId,
      inputs: instance.inputs,
      previousOutputs: new Map(),
    };

    // 跳过已执行的节点（断点恢复时从 currentNodeId 续跑）
    let startIndex = 0;
    if (instance.currentNodeId) {
      const idx = sorted.findIndex((n) => n.id === instance.currentNodeId);
      if (idx >= 0) startIndex = idx;
    }

    for (let i = startIndex; i < sorted.length; i++) {
      // ── 协作取消检查点：每节点边界从 Barrel 重读实例状态 ──
      // 跨进程取消（CLI/WebUI 置 canceled）同样生效；当前节点已完成、
      // 意图已落定，无半截副作用。正在执行的节点不会被中断。
      const live = getInstance(this.db, instanceId);
      if (live && live.status === "canceled") {
        instance.status = "canceled";
        this.report({ kind: "instance.terminal", instanceId, outcome: "canceled", ts: this.now() });
        return instance;
      }

      const node = sorted[i];

      // 检查 dependsOn 依赖是否满足
      if (node.dependsOn) {
        for (const depId of node.dependsOn) {
          if (!ctx.previousOutputs.has(depId)) {
            // 依赖未执行，跳过此节点
            continue;
          }
        }
      }

      // HITL 审批节点
      if (node.type === "train.approval.hitl") {
        const approval = getApproval(this.db, instanceId);
        if (approval && approval.decision === "allow") {
          // 已批准，跳过
          continue;
        }
        if (approval && approval.decision === "deny") {
          // 已拒绝 → canceled
          instance.status = transfer(instance.status, "canceled");
          updateInstanceStatus(this.db, instanceId, "canceled");
          this.report({ kind: "instance.terminal", instanceId, outcome: "canceled", ts: this.now() });
          return instance;
        }

        // 未决议 → 持久化 waiting，返回
        instance.status = transfer(instance.status, "waiting");
        instance.currentNodeId = node.id;
        updateInstanceStatus(this.db, instanceId, "waiting", node.id);

        // 写入审批请求
        const reason = (node.params.reason as string) ?? "HITL 审批请求";
        insertApproval(this.db, {
          id: `${instanceId}-${node.id}-approval`,
          instance_id: instanceId,
          node_id: node.id,
          decision: "pending",
          reason,
        });
        this.report({ kind: "instance.waiting", instanceId, nodeId: node.id, reason, ts: this.now() });

        return instance;
      }

      // ── 幂等闸口（write-ahead intent）──────────────────────
      // 每个副作用节点执行前先查执行记录：
      //   终态已存在 → 断点恢复跳过；started 残留 → 崩溃于执行中途，
      //   副作用结果未知：非幂等节点 fail-safe 置 error，幂等节点复用记录重跑。
      const attempt = 1; // 重试策略实装后递增
      const execId = nodeExecutionId(instanceId, node.id, attempt);
      const existing = getNodeExecution(this.db, execId);

      if (existing && existing.status !== "started") {
        // 已有终态（断点恢复）→ 不重复执行
        continue;
      }

      if (existing && existing.status === "started" && !node.idempotent) {
        // 副作用可能已发生且不可安全重跑 → fail-safe 交人工
        instance.status = transfer(instance.status, "error");
        updateInstanceStatus(this.db, instanceId, "error");
        this.report({ kind: "instance.terminal", instanceId, outcome: "error", ts: this.now() });
        instance.error = {
          nodeId: node.id,
          message:
            `节点 "${node.id}" 存在未决执行意图（崩溃于副作用执行中途，结果未知），` +
            `且未声明 idempotent。人工确认后可：删除该执行记录重试，或在定义中声明 idempotent: true。`,
          code: "INTENT_UNRESOLVED",
          timestamp: this.now(),
          retryable: false,
        };
        return instance;
      }

      if (!existing) {
        // 首次执行：写执行前意图（崩溃恢复依据）
        insertNodeIntent(this.db, {
          id: execId,
          instance_id: instanceId,
          node_id: node.id,
          node_type: node.type,
          input: JSON.stringify(node.params),
          attempt,
        });
      }
      // existing.started + idempotent → 复用同一条记录，直接重跑

      // ── Regulator：requiresGate 节点执行前拦截（pre 阶段，fail-closed）──
      if (this.gate && requiresGate(node.type)) {
        const gateResult = await this.gate.check({
          phase: "pre",
          nodeId: node.id,
          nodeType: node.type,
          action: node.type.split(".").pop() ?? node.type,
          payload: node.params,
        });

        if (!gateResult.passed) {
          const findingText = gateResult.findings.map((f) => `${f.rule}: ${f.message}`).join("; ");
          // gate 拦截 = 节点未执行、无副作用：意图记录直接落定为 error
          resolveNodeIntent(
            this.db,
            execId,
            "error",
            JSON.stringify({ findings: gateResult.findings, provider: gateResult.provider }),
            0,
          );
          instance.status = transfer(instance.status, "error");
          updateInstanceStatus(this.db, instanceId, "error");
          this.report({ kind: "instance.terminal", instanceId, outcome: "error", ts: this.now() });
          instance.error = {
            nodeId: node.id,
            message: findingText || "gate blocked",
            code: "GATE_BLOCKED",
            timestamp: new Date().toISOString(),
            retryable: false,
          };
          return instance;
        }
      }

      // 普通节点：执行
      const handler = handlers.get(node.type);
      if (!handler) {
        // 无 handler，标记为 skipped（无副作用，意图直接落定）
        resolveNodeIntent(this.db, execId, "skipped", JSON.stringify({ reason: "no handler registered" }), 0);
        continue;
      }

      const startTime = Date.now();
      let result: NodeExecutionResult;

      try {
        result = await handler(node, ctx);
      } catch (err) {
        result = {
          nodeId: node.id,
          status: "error",
          output: { error: String(err) },
          durationMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
        };
      }

      // 意图落定：原地 UPDATE 为终态（同一条记录，幂等键不漂移）
      resolveNodeIntent(
        this.db,
        execId,
        result.status,
        JSON.stringify(result.output),
        result.durationMs,
      );

      // 保存输出供后续节点使用
      ctx.previousOutputs.set(node.id, result.output);

      // 如果节点失败，实例 → error
      if (result.status === "error") {
        instance.status = transfer(instance.status, "error");
        updateInstanceStatus(this.db, instanceId, "error");
        this.report({ kind: "instance.terminal", instanceId, outcome: "error", ts: this.now() });
        instance.error = {
          nodeId: node.id,
          message: (result.output.error as string) ?? "node execution failed",
          code: "NODE_ERROR",
          timestamp: result.timestamp,
          retryable: false,
        };
        return instance;
      }

      // 更新当前节点（供断点恢复）
      instance.currentNodeId = node.id;
      updateInstanceStatus(this.db, instanceId, "running", node.id);
    }

    // 所有节点执行完毕 → success
    instance.status = transfer(instance.status, "success");
    updateInstanceStatus(this.db, instanceId, "success");
    this.report({ kind: "instance.terminal", instanceId, outcome: "success", ts: this.now() });

    return instance;
  }

  /**
   * 取消实例（协作式）。
   *
   * 立即把实例置为 canceled；正在执行的节点不会被中断（无半截副作用），
   * run 循环在下一个节点边界检测到 canceled 后停止。
   * new/running/waiting/unknown/crashed → canceled 均为合法迁移。
   */
  async cancel(instanceId: string): Promise<WorkflowInstance> {
    const row = getInstance(this.db, instanceId);
    if (!row) throw new Error(`instance not found: ${instanceId}`);

    const status = row.status as ExecutionStatus;
    if (isTerminal(status)) {
      throw new Error(`instance is terminal (status: ${status}), cannot cancel`);
    }

    const instance: WorkflowInstance = {
      id: row.id,
      workflowId: row.workflow_id,
      status: transfer(status, "canceled"),
      currentNodeId: row.current_node_id ?? undefined,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? undefined,
      inputs: JSON.parse(row.inputs || "{}"),
      outputs: JSON.parse(row.outputs || "{}"),
      traceId: row.trace_id ?? undefined,
    };

    updateInstanceStatus(this.db, instanceId, "canceled");
    this.report({ kind: "instance.terminal", instanceId, outcome: "canceled", ts: this.now() });
    return instance;
  }

  /**
   * 恢复 waiting 实例（用户决议后调用）。
   *
   * @param decision 用户决议（allow/deny）
   */
  async resume(instanceId: string, decision: "allow" | "deny"): Promise<WorkflowInstance> {
    const row = getInstance(this.db, instanceId);
    if (!row) throw new Error(`instance not found: ${instanceId}`);

    const instance: WorkflowInstance = {
      id: row.id,
      workflowId: row.workflow_id,
      status: row.status,
      currentNodeId: row.current_node_id ?? undefined,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? undefined,
      inputs: JSON.parse(row.inputs || "{}"),
      outputs: JSON.parse(row.outputs || "{}"),
      traceId: row.trace_id ?? undefined,
    };

    if (instance.status !== "waiting") {
      throw new Error(`instance is not waiting (current: ${instance.status})`);
    }

    // 更新审批记录
    const approval = getApproval(this.db, instanceId);
    if (approval) {
      run(this.db, "UPDATE approvals SET decision = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?", [decision, "user", approval.id]);
    }

    if (decision === "deny") {
      // 拒绝 → canceled
      instance.status = transfer("waiting", "canceled");
      updateInstanceStatus(this.db, instanceId, "canceled");
      this.report({ kind: "instance.resolved", instanceId, nodeId: instance.currentNodeId ?? "unknown", decision: "deny", ts: this.now() });
      this.report({ kind: "instance.terminal", instanceId, outcome: "canceled", ts: this.now() });
      return instance;
    }

    // 批准 → 恢复执行
    instance.status = transfer("waiting", "running");
    updateInstanceStatus(this.db, instanceId, "running");
    this.report({ kind: "instance.resolved", instanceId, nodeId: instance.currentNodeId ?? "unknown", decision: "allow", ts: this.now() });

    // 从当前节点继续（跳过审批节点）
    const def = this.defs.get(instance.workflowId);
    if (!def) throw new Error("definition not found");

    // 找下一个节点（跳过当前审批节点）
    const sorted = topoSort(def.nodes, def.entryNodeId);
    const currentIdx = sorted.findIndex((n) => n.id === instance.currentNodeId);
    if (currentIdx >= 0 && currentIdx + 1 < sorted.length) {
      instance.currentNodeId = sorted[currentIdx + 1].id;
      updateInstanceStatus(this.db, instanceId, "running", instance.currentNodeId);
    }

    return this.run(instanceId);
  }

  /**
   * 从断点恢复（进程重启后调用）。
   *
   * 扫描 Barrel 中 status='running' 或 'crashed' 的实例，尝试恢复。
   */
  async recover(instanceId: string): Promise<WorkflowInstance> {
    const row = getInstance(this.db, instanceId);
    if (!row) throw new Error(`instance not found: ${instanceId}`);

    const instance: WorkflowInstance = {
      id: row.id,
      workflowId: row.workflow_id,
      status: row.status,
      currentNodeId: row.current_node_id ?? undefined,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? undefined,
      inputs: JSON.parse(row.inputs || "{}"),
      outputs: JSON.parse(row.outputs || "{}"),
      traceId: row.trace_id ?? undefined,
    };

    if (isTerminal(instance.status)) {
      throw new Error(`instance is terminal (status: ${instance.status}), cannot recover`);
    }

    // crashed → running
    if (instance.status === "crashed") {
      instance.status = transfer("crashed", "running");
      updateInstanceStatus(this.db, instanceId, "running");
    }

    return this.run(instanceId);
  }
}
