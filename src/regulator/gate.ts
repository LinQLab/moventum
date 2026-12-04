/**
 * Moventum Regulator — 门禁契约（可插拔，fail-closed）。
 *
 * 设计（对齐 nornpass D-004 契约优先精神）：
 *   - Regulator 只认 GateProvider 接口，不知道任何具体门禁实现；
 *   - nornpass 是官方 provider（providers/nornpass.ts，注入式，零依赖）；
 *   - 宿主/组合层选择 provider 或自带实现；
 *   - 所有 provider 经 failClosedGate() 包装：门禁不可用 = 拒绝执行，
 *     绝不"门禁挂了就放行"。
 *
 * 调用点：
 *   - pre  阶段：执行前拦截（默认 requiresGate：writeFile 类节点）
 *   - post 阶段：执行后校验（provider 自行支持，引擎侧 T10 后接入）
 */

import type { MoventumNodeType } from "../train/types.ts";

// ── 契约 ─────────────────────────────────────────────────
export type GatePhase = "pre" | "post";

export interface GateInput {
  phase: GatePhase;
  nodeId: string;
  nodeType: MoventumNodeType;
  /** 动作语义名，如 "writeFile" */
  action: string;
  /** 动作载荷，如 { path, content } 或 { diff, targetPath } */
  payload: Record<string, unknown>;
}

export interface GateFinding {
  /** 规则标识，如 "secret-lock"、"GATE_UNAVAILABLE" */
  rule: string;
  message: string;
}

export interface GateResult {
  passed: boolean;
  findings: GateFinding[];
  /** provider 标识，如 "nornpass" */
  provider: string;
  /** 门禁证据追踪 ID（如 nornpass trace id），可选 */
  traceId?: string;
  /** 门禁报告落盘路径，可选 */
  reportPath?: string;
}

export interface GateProvider {
  readonly name: string;
  check(input: GateInput): Promise<GateResult>;
}

// ── fail-closed 包装器 ───────────────────────────────────
/**
 * 任何 provider 抛异常/超时/返回坏数据 → 一律转为"拒绝执行"。
 * finding 规则统一 GATE_UNAVAILABLE，message 含原始原因（可定位）。
 */
export function failClosedGate(provider: GateProvider): GateProvider {
  return {
    name: provider.name,
    async check(input: GateInput): Promise<GateResult> {
      try {
        const result = await provider.check(input);
        // 防御：provider 返回坏数据（缺字段）也视为不可用
        if (!result || typeof result.passed !== "boolean" || !Array.isArray(result.findings)) {
          return unavailableResult(provider.name, "provider returned malformed result");
        }
        return result;
      } catch (err) {
        return unavailableResult(provider.name, String(err));
      }
    },
  };
}

function unavailableResult(providerName: string, reason: string): GateResult {
  return {
    passed: false,
    findings: [
      {
        rule: "GATE_UNAVAILABLE",
        message: `门禁不可用，拒绝执行（provider: ${providerName}）：${reason}`,
      },
    ],
    provider: providerName,
  };
}

// ── 默认门禁规则 ─────────────────────────────────────────
/**
 * 哪些节点类型必须过 pre 门禁。
 * 默认：writeFile（写文件是最高风险动作）。
 * 宿主可扩展（如 exec 类）。
 */
const GATED_NODE_TYPES: ReadonlySet<string> = new Set(["train.action.writeFile"]);

export function requiresGate(nodeType: MoventumNodeType): boolean {
  return GATED_NODE_TYPES.has(nodeType);
}
