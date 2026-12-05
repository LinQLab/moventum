/**
 * Moventum Regulator — official nornpass provider (injectable, zero dependencies).
 *
 * Does not import the nornpass package: the portfolio/host layer loads the runner module (dynamic
 * import) and passes it to createNornpassGate(). Moventum only maps results + defensive narrowing.
 *
 * Usage (portfolio layer):
 *   const mod = await import("../nornpass/packages/runner/index.js"); // portfolio-layer path
 *   const gate = createNornpassGate(mod);
 *   const engine = new MoventumEngine(db, { gate: failClosedGate(gate) });
 *
 * Result mapping (defensive narrowing; missing fields are always treated as block):
 *   RunResult.verdict === "pass"        → passed: true
 *   RunResult.verdict === "block"       → passed: false + mapped findings
 *   anything else / missing             → passed: false + NORNPASS_MALFORMED
 */

import type { GateProvider, GateInput, GateResult, GateFinding } from "../gate.ts";

/** Minimal contract of the nornpass runner (structural type, no hard dependency) */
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
      // Scenario domain: portfolio-level convention dogfood-mistcode (acceptance suite, not the base product)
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

  // verdict missing/unknown → defensive block (fail-closed)
  return {
    passed: false,
    findings: [
      {
        rule: "NORNPASS_MALFORMED",
        message: `nornpass returned an unrecognized verdict: ${String(raw?.verdict)} (action: ${input.action})`,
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
    // block without a readable finding → emit a locatable placeholder
    return [
      {
        rule: "NORNPASS_BLOCK",
        message: `nornpass blocked (action: ${input.action}) but returned no structured finding`,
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
