/**
 * Moventum Escapement — execution engine.
 *
 * Executes nodes in DAG topological order, writes the Barrel at every node, supports HITL approval interception (waiting).
 *
 * Design:
 *   - Node handlers registered via registerHandler (dependency injection; engine holds no concrete implementations)
 *   - Topological sort via Kahn's algorithm (reachable subgraph from entryNodeId)
 *   - The single entry point for state transitions is transfer() in state.ts (fail-closed)
 *   - Barrel written before and after every node (basis for crash recovery)
 */

import type { TrainDefinition, TrainNode, TrainId, WorkflowInstance, NodeExecutionResult, MoventumNodeType, ExecutionStatus } from "../train/types.ts";
import { transfer, canTransfer, isTerminal } from "./state.ts";
import { insertInstance, getInstance, getDefinition, insertNodeExecution, updateInstanceStatus, getApproval, insertApproval, nodeExecutionId, getNodeExecution, insertNodeIntent, resolveNodeIntent, getNodeExecutions, copyTerminalExecutions, findLastErrorNodeId, upsertDefinition } from "../barrel/repository.ts";
import { run } from "../barrel/sqlite.ts";
import { requiresGate, type GateProvider } from "../regulator/gate.ts";
import type { StrikeEvent, StrikeEmitter } from "../strike/events.ts";

// ── Types ────────────────────────────────────────────────
export interface ExecutionContext {
  instanceId: string;
  workflowId: string;
  inputs: Record<string, unknown>;
  previousOutputs: Map<string, Record<string, unknown>>;
}

export type NodeHandler = (node: TrainNode, ctx: ExecutionContext) => Promise<NodeExecutionResult>;

// ── Node handler registry ────────────────────────────────
const handlers = new Map<MoventumNodeType, NodeHandler>();

export function registerHandler(type: MoventumNodeType, handler: NodeHandler): void {
  handlers.set(type, handler);
}

export function getHandler(type: MoventumNodeType): NodeHandler | undefined {
  return handlers.get(type);
}

// ── Node retry policy: retryOn matcher ──────────────────
/**
 * Should an error message trigger the next attempt?
 * Empty/absent retryOn retries every error; otherwise the message (lowercased) must contain
 * at least one keyword (also lowercased) — e.g. retryOn: ["timeout", "econn"].
 */
export function matchesRetryOn(retryOn: string[], message: string): boolean {
  if (!retryOn || retryOn.length === 0) return true;
  const msg = message.toLowerCase();
  return retryOn.some((kw) => msg.includes(kw.toLowerCase()));
}

// ── Topological sort (Kahn's algorithm, reachable subgraph from entryNodeId) ──
export function topoSort(nodes: TrainNode[], entryId: TrainId): TrainNode[] {
  const nodeMap = new Map<TrainId, TrainNode>(nodes.map((n) => [n.id, n]));

  // BFS to find reachable nodes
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

  // Run Kahn's on the reachable subgraph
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

// ── Engine ───────────────────────────────────────────────
export class MoventumEngine {
  private db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>;
  private defs: Map<string, TrainDefinition> = new Map();
  /** Optional gate (Regulator): intercepts requiresGate nodes before execution, fail-closed */
  private gate: GateProvider | null;
  /** Optional reporting (Strike): instance-level event emitter; reporting failures never block the engine */
  private strike: StrikeEmitter | null;

  constructor(
    db: ReturnType<typeof import("../barrel/repository.ts").initBarrel>,
    options: { gate?: GateProvider; strike?: StrikeEmitter; sleep?: (ms: number) => Promise<void> } = {},
  ) {
    this.db = db;
    this.gate = options.gate ?? null;
    this.strike = options.strike ?? null;
    this.sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  /** Backoff wait between node retry attempts (injectable for tests). */
  private sleep: (ms: number) => Promise<void>;

  /** Emit a Strike event: swallow every exception (reporting never blocks the engine). */
  private report(event: StrikeEvent): void {
    if (!this.strike) return;
    try {
      this.strike.emit(event);
    } catch {
      // Reporting failures never block the engine (the reporter also has queue-retry as backstop)
    }
  }

  private now(): string {
    return new Date().toISOString();
  }

  /** Register a workflow definition (in-memory cache, used during engine execution) */
  registerDefinition(def: TrainDefinition): void {
    this.defs.set(def.id, def);
  }

  /** Create a workflow instance and write it to the Barrel */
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
   * Execute a workflow instance.
   *
   * Starts from entryNodeId or currentNodeId (checkpoint recovery), executing in topological order.
   * On an approval.hitl node, if unresolved, the instance → waiting and the engine returns.
   * After all nodes complete, the instance → success.
   */
  async run(instanceId: string): Promise<WorkflowInstance> {
    // Load instance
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

    // Load definition
    const defRow = getDefinition(this.db, instance.workflowId);
    if (!defRow) throw new Error(`definition not found: ${instance.workflowId}`);
    const def: TrainDefinition = JSON.parse(defRow.definition);

    // Topological sort
    const sorted = topoSort(def.nodes, def.entryNodeId);
    if (sorted.length === 0) {
      throw new Error("no reachable nodes from entry");
    }

    // State transition: new → running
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

    // Pre-fill upstream outputs from terminal node executions. Checkpoint recovery and
    // retry-from-failure start mid-DAG: earlier nodes are skipped by the idempotency gate
    // and must still be visible to downstream nodes without re-running their side effects.
    for (const exec of getNodeExecutions(this.db, instanceId)) {
      if (exec.status === "success") {
        try {
          ctx.previousOutputs.set(exec.node_id as string, JSON.parse((exec.output as string) || "{}"));
        } catch {
          // Unparseable stored output — downstream node sees no output rather than crashing
        }
      }
    }

    // Skip already-executed nodes (checkpoint recovery resumes from currentNodeId)
    let startIndex = 0;
    if (instance.currentNodeId) {
      const idx = sorted.findIndex((n) => n.id === instance.currentNodeId);
      if (idx >= 0) startIndex = idx;
    }

    for (let i = startIndex; i < sorted.length; i++) {
      // ── Cooperative cancel checkpoint: re-read instance status from the Barrel at every node boundary ──
      // Cross-process cancels (CLI/WebUI setting canceled) take effect the same way; the current node is
      // already finished, the intent already settled — no half-applied side effects. A node mid-execution is not interrupted.
      const live = getInstance(this.db, instanceId);
      if (live && live.status === "canceled") {
        instance.status = "canceled";
        this.report({ kind: "instance.terminal", instanceId, outcome: "canceled", ts: this.now() });
        return instance;
      }

      const node = sorted[i];

      // Check whether dependsOn dependencies are satisfied
      if (node.dependsOn) {
        for (const depId of node.dependsOn) {
          if (!ctx.previousOutputs.has(depId)) {
            // Dependency not executed — skip this node
            continue;
          }
        }
      }

      // HITL approval node
      if (node.type === "train.approval.hitl") {
        const approval = getApproval(this.db, instanceId);
        if (approval && approval.decision === "allow") {
          // Already approved — skip
          continue;
        }
        if (approval && approval.decision === "deny") {
          // Already denied → canceled
          instance.status = transfer(instance.status, "canceled");
          updateInstanceStatus(this.db, instanceId, "canceled");
          this.report({ kind: "instance.terminal", instanceId, outcome: "canceled", ts: this.now() });
          return instance;
        }

        // Unresolved → persist waiting and return
        instance.status = transfer(instance.status, "waiting");
        instance.currentNodeId = node.id;
        updateInstanceStatus(this.db, instanceId, "waiting", node.id);

        // Write the approval request
        const reason = (node.params.reason as string) ?? "HITL approval request";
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

      // ── Idempotency gate + node execution, with per-node retry policy ──
      // Each attempt gets its own execution record (`<instance>:<node>:<attempt>`), so a retry
      // never collides with the idempotency gate and the full attempt history stays visible.
      // A failed attempt is settled as error (history), then — if the node declares a retry
      // policy, attempts remain and the error matches retryOn — the engine waits backoff and
      // starts the next attempt through the same gate. Empty retryOn retries every error.
      let attempt = 1;

      while (true) {
        const execId = nodeExecutionId(instanceId, node.id, attempt);
        const existing = getNodeExecution(this.db, execId);

        if (existing && existing.status !== "started") {
          // Terminal already exists (checkpoint recovery) → do not execute again
          break;
        }

        if (existing && existing.status === "started" && !node.idempotent) {
          // Side effect may have happened and cannot be safely rerun → fail-safe to a human
          instance.status = transfer(instance.status, "error");
          updateInstanceStatus(this.db, instanceId, "error");
          this.report({ kind: "instance.terminal", instanceId, outcome: "error", ts: this.now() });
          instance.error = {
            nodeId: node.id,
            message:
              `Node "${node.id}" has an unresolved execution intent (crashed mid-side-effect, outcome unknown) ` +
              `and does not declare idempotent. After manual review: delete the execution record to retry, or declare idempotent: true in the definition.`,
            code: "INTENT_UNRESOLVED",
            timestamp: this.now(),
            retryable: false,
          };
          return instance;
        }

        if (!existing) {
          // First execution: write the pre-execution intent (basis for crash recovery)
          insertNodeIntent(this.db, {
            id: execId,
            instance_id: instanceId,
            node_id: node.id,
            node_type: node.type,
            input: JSON.stringify(node.params),
            attempt,
          });
        }
        // existing.started + idempotent → reuse the same record and rerun directly

        // ── Regulator: intercept requiresGate nodes before execution (pre phase, fail-closed) ──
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
            // Gate block = node not executed, no side effects: settle the intent record directly as error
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

        // Regular node: execute
        const handler = handlers.get(node.type);
        if (!handler) {
          // No handler — mark as skipped (no side effects, intent settles directly)
          resolveNodeIntent(this.db, execId, "skipped", JSON.stringify({ reason: "no handler registered" }), 0);
          break;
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

        // Intent settle: UPDATE in place to terminal (same record, idempotency key never drifts)
        resolveNodeIntent(
          this.db,
          execId,
          result.status,
          JSON.stringify(result.output),
          result.durationMs,
        );

        // If the node failed: retry per the node's policy, else instance → error
        if (result.status === "error") {
          const retry = node.retry;
          const errMsg = String((result.output as { error?: unknown }).error ?? "node execution failed");
          if (retry && attempt < retry.maxAttempts && matchesRetryOn(retry.retryOn, errMsg)) {
            const delayMs = Math.round(retry.backoffMs * Math.pow(retry.backoffMultiplier, attempt - 1));
            if (delayMs > 0) await this.sleep(delayMs);
            attempt++;
            continue; // next attempt re-enters the gate with a fresh execId; error record stays in history
          }
          ctx.previousOutputs.set(node.id, result.output);
          instance.status = transfer(instance.status, "error");
          updateInstanceStatus(this.db, instanceId, "error");
          this.report({ kind: "instance.terminal", instanceId, outcome: "error", ts: this.now() });
          instance.error = {
            nodeId: node.id,
            message: errMsg,
            code: "NODE_ERROR",
            timestamp: result.timestamp,
            retryable: false,
          };
          return instance;
        }

        // Save output for downstream nodes
        ctx.previousOutputs.set(node.id, result.output);
        break; // attempt settled successfully — move on to the next node
      }

      // Update current node (for checkpoint recovery)
      instance.currentNodeId = node.id;
      updateInstanceStatus(this.db, instanceId, "running", node.id);
    }

    // All nodes executed → success
    instance.status = transfer(instance.status, "success");
    updateInstanceStatus(this.db, instanceId, "success");
    this.report({ kind: "instance.terminal", instanceId, outcome: "success", ts: this.now() });

    return instance;
  }

  /**
   * Retry a failed instance by forking, not resurrecting.
   *
   * The parent instance stays terminal (history is immutable); a new instance is created
   * inheriting the parent's completed node executions — the idempotency gate then skips
   * those nodes without re-running side effects — and execution resumes at the failed node.
   *
   * With `overrides` ({ nodeId: { params } }), the definition is snapshotted under a new id
   * (`<orig>-retry-<ts>`) so the historical definition is never mutated.
   *
   * @param parentInstanceId terminal error instance to retry from
   * @param options.fromNodeId resume point (default: most recent failed node)
   * @param options.overrides per-node params patches applied to the snapshot
   */
  async retryFrom(
    parentInstanceId: string,
    options: {
      fromNodeId?: string;
      overrides?: Record<string, { params?: Record<string, unknown> }>;
    } = {},
  ): Promise<WorkflowInstance> {
    const row = getInstance(this.db, parentInstanceId);
    if (!row) throw new Error(`instance not found: ${parentInstanceId}`);
    if (row.status !== "error") {
      throw new Error(`only failed (error) instances can be retried (current: ${row.status})`);
    }

    const defRow = getDefinition(this.db, row.workflow_id);
    if (!defRow) throw new Error(`definition not found: ${row.workflow_id}`);
    const parentDef: TrainDefinition = JSON.parse(defRow.definition);

    // Resolve the resume point before forking
    const fromNodeId = options.fromNodeId ?? findLastErrorNodeId(this.db, parentInstanceId);
    if (!fromNodeId || !parentDef.nodes.some((n) => n.id === fromNodeId)) {
      throw new Error(`cannot determine retry resume point: node "${fromNodeId ?? "?"}" not found in definition`);
    }

    // Snapshot the definition when params are overridden (history stays immutable);
    // otherwise reuse the parent definition as-is.
    let effDef = parentDef;
    const overrides = options.overrides ?? {};
    const hasOverrides = Object.keys(overrides).length > 0;
    if (hasOverrides) {
      effDef = JSON.parse(JSON.stringify(parentDef)) as TrainDefinition;
      for (const [nodeId, patch] of Object.entries(overrides)) {
        const node = effDef.nodes.find((n) => n.id === nodeId);
        if (!node) throw new Error(`override targets unknown node: ${nodeId}`);
        node.params = { ...(node.params ?? {}), ...(patch.params ?? {}) };
      }
      effDef = { ...effDef, id: `${parentDef.id}-retry-${Date.now().toString(36)}`, name: `${parentDef.name} (retry)` };
      upsertDefinition(this.db, {
        id: effDef.id,
        name: effDef.name,
        description: `retry snapshot of ${parentDef.id} (instance ${parentInstanceId})`,
        version: effDef.version,
        definition: JSON.stringify(effDef),
      });
      this.registerDefinition(effDef);
    }

    // Fork: new instance inheriting the parent's terminal executions
    const instanceId = `${effDef.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    insertInstance(this.db, {
      id: instanceId,
      workflow_id: effDef.id,
      status: "new",
      current_node_id: fromNodeId,
      inputs: row.inputs ?? undefined,
      trace_id: instanceId,
    });
    copyTerminalExecutions(this.db, parentInstanceId, instanceId);
    this.report({ kind: "instance.retried", instanceId, parentInstanceId, resumeFrom: fromNodeId, ts: this.now() });

    return this.run(instanceId);
  }

  /**
   * Cancel an instance (cooperative).
   *
   * Sets the instance to canceled immediately; the node currently executing is not interrupted (no half-applied
   * side effects), and the run loop stops once it detects canceled at the next node boundary.
   * new/running/waiting/unknown/crashed → canceled are all legal transitions.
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
   * Resume a waiting instance (called after the user resolves).
   *
   * @param decision user decision (allow/deny)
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

    // Update the approval record
    const approval = getApproval(this.db, instanceId);
    if (approval) {
      run(this.db, "UPDATE approvals SET decision = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?", [decision, "user", approval.id]);
    }

    if (decision === "deny") {
      // Denied → canceled
      instance.status = transfer("waiting", "canceled");
      updateInstanceStatus(this.db, instanceId, "canceled");
      this.report({ kind: "instance.resolved", instanceId, nodeId: instance.currentNodeId ?? "unknown", decision: "deny", ts: this.now() });
      this.report({ kind: "instance.terminal", instanceId, outcome: "canceled", ts: this.now() });
      return instance;
    }

    // Approved → resume execution
    instance.status = transfer("waiting", "running");
    updateInstanceStatus(this.db, instanceId, "running");
    this.report({ kind: "instance.resolved", instanceId, nodeId: instance.currentNodeId ?? "unknown", decision: "allow", ts: this.now() });

    // Continue from the current node (skip the approval node)
    const def = this.defs.get(instance.workflowId);
    if (!def) throw new Error("definition not found");

    // Find the next node (skip the current approval node)
    const sorted = topoSort(def.nodes, def.entryNodeId);
    const currentIdx = sorted.findIndex((n) => n.id === instance.currentNodeId);
    if (currentIdx >= 0 && currentIdx + 1 < sorted.length) {
      instance.currentNodeId = sorted[currentIdx + 1].id;
      updateInstanceStatus(this.db, instanceId, "running", instance.currentNodeId);
    }

    return this.run(instanceId);
  }

  /**
   * Recover from checkpoints (called after a process restart).
   *
   * Scans the Barrel for instances with status='running' or 'crashed' and attempts recovery.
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
