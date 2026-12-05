/**
 * Moventum Regulator — gate contract (pluggable, fail-closed).
 *
 * Design (aligned with the nornpass D-004 contract-first spirit):
 *   - The Regulator only knows the GateProvider interface, never any concrete gate implementation;
 *   - nornpass is the official provider (providers/nornpass.ts, injectable, zero dependencies);
 *   - hosts/the portfolio layer choose a provider or ship their own;
 *   - every provider is wrapped by failClosedGate(): gate unavailable = deny execution,
 *     never "the gate is down so let it through".
 *
 * Call sites:
 *   - pre  phase: intercept before execution (default requiresGate: writeFile-type nodes)
 *   - post phase: verify after execution (provider-specific; wired into the engine after T10)
 */

import type { MoventumNodeType } from "../train/types.ts";

// ── Contract ─────────────────────────────────────────────
export type GatePhase = "pre" | "post";

export interface GateInput {
  phase: GatePhase;
  nodeId: string;
  nodeType: MoventumNodeType;
  /** Action semantic name, e.g. "writeFile" */
  action: string;
  /** Action payload, e.g. { path, content } or { diff, targetPath } */
  payload: Record<string, unknown>;
}

export interface GateFinding {
  /** Rule identifier, e.g. "secret-lock", "GATE_UNAVAILABLE" */
  rule: string;
  message: string;
}

export interface GateResult {
  passed: boolean;
  findings: GateFinding[];
  /** Provider identifier, e.g. "nornpass" */
  provider: string;
  /** Gate evidence trace ID (e.g. nornpass trace id), optional */
  traceId?: string;
  /** Gate report file path, optional */
  reportPath?: string;
}

export interface GateProvider {
  readonly name: string;
  check(input: GateInput): Promise<GateResult>;
}

// ── fail-closed wrapper ──────────────────────────────────
/**
 * Any provider exception/timeout/bad payload → always converted to "deny execution".
 * The finding rule is uniformly GATE_UNAVAILABLE; the message includes the original cause (locatable).
 */
export function failClosedGate(provider: GateProvider): GateProvider {
  return {
    name: provider.name,
    async check(input: GateInput): Promise<GateResult> {
      try {
        const result = await provider.check(input);
        // Defense: provider returning bad data (missing fields) also counts as unavailable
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
        message: `Gate unavailable, execution denied (provider: ${providerName}): ${reason}`,
      },
    ],
    provider: providerName,
  };
}

// ── Default gate rules ───────────────────────────────────
/**
 * Which node types must pass the pre gate.
 * Default: writeFile (writing files is the highest-risk action).
 * Hosts can extend (e.g. exec-type nodes).
 */
const GATED_NODE_TYPES: ReadonlySet<string> = new Set(["train.action.writeFile"]);

export function requiresGate(nodeType: MoventumNodeType): boolean {
  return GATED_NODE_TYPES.has(nodeType);
}
