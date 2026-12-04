/**
 * Moventum Regulator — nornpass 官方 provider（注入式，零依赖）。
 *
 * 不 import nornpass 包：组合层/宿主负责加载 runner 模块（动态 import），
 * 把它传给 createNornpassGate()。Moventum 只做结果映射 + 防御性收窄。
 *
 * 用法（组合层）：
 *   const mod = await import("../nornpass/packages/runner/index.js"); // 组合层路径
 *   const gate = createNornpassGate(mod);
 *   const engine = new MoventumEngine(db, { gate: failClosedGate(gate) });
 *
 * 结果映射（防御式收窄，字段缺失一律按 block 处理）：
 *   RunResult.verdict === "pass"        → passed: true
 *   RunResult.verdict === "block"       → passed: false + findings 映射
 *   其他/缺失                            → passed: false + NORNPASS_MALFORMED
 */

import type { GateProvider, GateInput, GateResult, GateFinding } from "../gate.ts";

/** nornpass runner 的最小契约（结构化类型，不做硬依赖） */
export interface NornpassRunnerModule {
  run(input: { task: string; scenario: unknown }): Promise<unknown>;
}

interface RawRunResult {
  verdict?: unknown;
  finding?: unknown;
  findings?: unknown;
  traceId?: unknown;
  reportPath?: unknown;
}

export function createNornpassGate(mod: NornpassRunnerModule): GateProvider {
  return {
    name: "nornpass",

    async check(input: GateInput): Promise<GateResult> {
      // 场景域：组合级约定 dogfood-mistcode（验收包非基座）
      const raw = (await mod.run({
        task: input.action,
        scenario: { domain: "dogfood-mistcode", phase: input.phase, ...input.payload },
      })) as RawRunResult;

      return mapRunResult(raw, input);
    },
  };
}

function mapRunResult(raw: RawRunResult, input: GateInput): GateResult {
  const verdict = typeof raw?.verdict === "string" ? raw.verdict : undefined;

  if (verdict === "pass") {
    return {
      passed: true,
      findings: [],
      provider: "nornpass",
      traceId: asString(raw.traceId),
      reportPath: asString(raw.reportPath),
    };
  }

  if (verdict === "block") {
    return {
      passed: false,
      findings: mapFindings(raw, input),
      provider: "nornpass",
      traceId: asString(raw.traceId),
      reportPath: asString(raw.reportPath),
    };
  }

  // verdict 缺失/未知 → 防御性 block（fail-closed）
  return {
    passed: false,
    findings: [
      {
        rule: "NORNPASS_MALFORMED",
        message: `nornpass 返回无法识别的 verdict: ${String(raw?.verdict)}（action: ${input.action}）`,
      },
    ],
    provider: "nornpass",
  };
}

function mapFindings(raw: RawRunResult, input: GateInput): GateFinding[] {
  const list = Array.isArray(raw.findings) ? raw.findings : raw.finding != null ? [raw.finding] : [];

  const mapped = list
    .map((f) => normalizeFinding(f))
    .filter((f): f is GateFinding => f !== null);

  if (mapped.length === 0) {
    // block 但没有可读 finding → 给出可定位的占位
    return [
      {
        rule: "NORNPASS_BLOCK",
        message: `nornpass 拦截（action: ${input.action}），未返回结构化 finding`,
      },
    ];
  }
  return mapped;
}

function normalizeFinding(f: unknown): GateFinding | null {
  if (typeof f === "string") return { rule: "NORNPASS_BLOCK", message: f };
  if (typeof f === "object" && f !== null) {
    const obj = f as { rule?: unknown; message?: unknown };
    if (typeof obj.message === "string") {
      return { rule: asString(obj.rule) ?? "NORNPASS_BLOCK", message: obj.message };
    }
  }
  return null;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
