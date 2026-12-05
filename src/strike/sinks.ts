/**
 * Moventum Strike — official sinks.
 *
 *   fileSink   → JSONL log file (in-process MVP, one event per line, replayable)
 *   memorySink → in-memory array (tests/diagnostics)
 *   httpSink   → reserved interface shape (implemented when fleet-console integration lands, zero engine changes)
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { StrikeEvent, StrikeSink } from "./events.ts";

// ── fileSink: JSONL log ──────────────────────────────────
export function fileSink(filePath: string): StrikeSink {
  return {
    emit(event: StrikeEvent): void {
      mkdirSync(dirname(filePath), { recursive: true });
      appendFileSync(filePath, JSON.stringify(event) + "\n", "utf-8");
    },
  };
}

// ── memorySink: in-memory array (tests/diagnostics) ─────
export function memorySink(): { events: StrikeEvent[]; sink: StrikeSink } {
  const events: StrikeEvent[] = [];
  return {
    events,
    sink: {
      emit(event: StrikeEvent): void {
        events.push(event);
      },
    },
  };
}

// ── httpSink shape reserved (implemented when fleet-console integration lands) ──
export interface HttpSinkOptions {
  /** fleet-console receiver endpoint (POST JSONL or single event) */
  endpoint: string;
  /** Request headers (e.g. auth) */
  headers?: Record<string, string>;
}

/**
 * HTTP sink skeleton: the current version throws "not implemented" — the reporter catches it and
 * re-enqueues, so configuring it before integration does not crash the engine; events just sit in the queue.
 * The fetch implementation lands once the fleet-console endpoint is decided (plan §7 open question).
 */
export function httpSink(_options: HttpSinkOptions): StrikeSink {
  return {
    emit(): void {
      throw new Error("httpSink not implemented yet — fleet-console endpoint pending");
    },
  };
}
