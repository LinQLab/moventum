/**
 * Moventum Train — workflow definition validator (fail-closed, zero external dependencies).
 *
 * Validation rules:
 *   1. entryNodeId must exist in nodes
 *   2. ids referenced by next / dependsOn must exist (dangling edges are rejected on import)
 *   3. no cycles (DFS three-color marking)
 *   4. retry constraints: maxAttempts >= 1, backoffMultiplier > 0
 *   5. reachability (warning only): every node must be reachable from entryNodeId via next
 *      edges — the engine walks next links only, so an unreachable node would be silently
 *      skipped at run time (this actually bit a user who forgot the next chain)
 *
 * All errors carry a path so callers can report precisely. Warnings never block import.
 */

import type { TrainDefinition, TrainNode, TrainId } from "./types";

export interface ValidationError {
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
  /** non-blocking findings (e.g. unreachable nodes) — shown in lint/CLI, never reject the definition */
  warnings: ValidationError[];
}

export function validateDefinition(def: TrainDefinition): ValidationResult {
  const errors: ValidationError[] = [];
  const nodeMap = new Map<TrainId, TrainNode>();

  // Build the index
  for (const node of def.nodes) {
    if (nodeMap.has(node.id)) {
      errors.push({ path: `nodes.${node.id}`, message: `duplicate node id: ${node.id}` });
    }
    nodeMap.set(node.id, node);
  }

  // 1. entryNodeId must exist
  if (!nodeMap.has(def.entryNodeId)) {
    errors.push({
      path: "entryNodeId",
      message: `entryNodeId "${def.entryNodeId}" not found in nodes`,
    });
  }

  // 2. next / dependsOn references must exist
  for (const node of def.nodes) {
    if (node.next) {
      for (const nextId of node.next) {
        if (!nodeMap.has(nextId)) {
          errors.push({
            path: `nodes.${node.id}.next`,
            message: `dangling reference: next "${nextId}" not found in nodes`,
          });
        }
      }
    }
    if (node.dependsOn) {
      for (const depId of node.dependsOn) {
        if (!nodeMap.has(depId)) {
          errors.push({
            path: `nodes.${node.id}.dependsOn`,
            message: `dangling reference: dependsOn "${depId}" not found in nodes`,
          });
        }
      }
    }
    // 4. retry constraints
    if (node.retry) {
      if (node.retry.maxAttempts < 1) {
        errors.push({
          path: `nodes.${node.id}.retry.maxAttempts`,
          message: "maxAttempts must be >= 1",
        });
      }
      if (node.retry.backoffMultiplier <= 0) {
        errors.push({
          path: `nodes.${node.id}.retry.backoffMultiplier`,
          message: "backoffMultiplier must be > 0",
        });
      }
    }
  }

  // 3. cycle detection (DFS three-color marking: white=unvisited, gray=visiting, black=done)
  const color = new Map<TrainId, "white" | "gray" | "black">();
  for (const id of nodeMap.keys()) color.set(id, "white");

  function dfs(id: TrainId): boolean {
    // true = cycle found
    color.set(id, "gray");
    const node = nodeMap.get(id);
    if (node?.next) {
      for (const nextId of node.next) {
        if (color.get(nextId) === "gray") return true;
        if (color.get(nextId) === "white") {
          if (dfs(nextId)) return true;
        }
      }
    }
    color.set(id, "black");
    return false;
  }

  if (nodeMap.has(def.entryNodeId)) {
    if (dfs(def.entryNodeId)) {
      errors.push({ path: "nodes", message: "cycle detected in DAG" });
    }
  }

  // 5. reachability (warning): walk next edges from entry; anything left out is dead code the
  //    engine will silently skip. dependsOn deliberately does NOT create reachability — it only
  //    orders nodes that are already on a next chain (see release-gate's build/test pair).
  const warnings: ValidationError[] = [];
  if (nodeMap.has(def.entryNodeId)) {
    const reachable = new Set<TrainId>([def.entryNodeId]);
    const queue: TrainId[] = [def.entryNodeId];
    while (queue.length > 0) {
      const node = nodeMap.get(queue.shift() as TrainId);
      for (const nextId of node?.next ?? []) {
        if (!reachable.has(nextId) && nodeMap.has(nextId)) {
          reachable.add(nextId);
          queue.push(nextId);
        }
      }
    }
    for (const id of nodeMap.keys()) {
      if (!reachable.has(id)) {
        warnings.push({
          path: `nodes.${id}`,
          message: `unreachable node: "${id}" is never referenced by any next chain from entryNodeId — the engine will skip it at run time`,
        });
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}
