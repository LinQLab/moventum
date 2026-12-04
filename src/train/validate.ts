/**
 * Moventum Train — 工作流定义校验器（fail-closed，零外部依赖）。
 *
 * 校验规则：
 *   1. entryNodeId 必须在 nodes 内
 *   2. next / dependsOn 引用的 id 必须存在（悬空边拒绝导入）
 *   3. 无环（DFS 三色标记）
 *   4. retry 约束：maxAttempts >= 1, backoffMultiplier > 0
 *
 * 所有错误带 path 定位，调用方可精确报告。
 */

import type { TrainDefinition, TrainNode, TrainId } from "./types";

export interface ValidationError {
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
}

export function validateDefinition(def: TrainDefinition): ValidationResult {
  const errors: ValidationError[] = [];
  const nodeMap = new Map<TrainId, TrainNode>();

  // 建索引
  for (const node of def.nodes) {
    if (nodeMap.has(node.id)) {
      errors.push({ path: `nodes.${node.id}`, message: `duplicate node id: ${node.id}` });
    }
    nodeMap.set(node.id, node);
  }

  // 1. entryNodeId 必须存在
  if (!nodeMap.has(def.entryNodeId)) {
    errors.push({
      path: "entryNodeId",
      message: `entryNodeId "${def.entryNodeId}" not found in nodes`,
    });
  }

  // 2. next / dependsOn 引用必须存在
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
    // 4. retry 约束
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

  // 3. 无环检测（DFS 三色标记：白=未访问，灰=访问中，黑=已完成）
  const color = new Map<TrainId, "white" | "gray" | "black">();
  for (const id of nodeMap.keys()) color.set(id, "white");

  function dfs(id: TrainId): boolean {
    // true = 发现环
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

  return { ok: errors.length === 0, errors };
}
