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

// ── httpSink: fleet-console (or any HTTP receiver) ───────
export interface HttpSinkOptions {
  /** fleet-console receiver endpoint (POST JSON, e.g. http://127.0.0.1:7780/api/strike) */
  endpoint: string;
  /** Request headers (e.g. { authorization: "Bearer <token>" }) */
  headers?: Record<string, string>;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
}

/**
 * HTTP sink: POSTs each StrikeEvent as one JSON object to the receiver endpoint
 * (fleet-console `POST /api/strike` accepts single objects, arrays and JSONL).
 * A failed emit throws — the reporter catches it and re-enqueues (5s flush cycle),
 * so a temporarily down receiver never blocks or loses events; configuring this
 * sink before the receiver exists is safe: events just sit in the queue.
 */
export function httpSink(options: HttpSinkOptions): StrikeSink {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async emit(event: StrikeEvent): Promise<void> {
      const res = await fetchImpl(options.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...options.headers },
        body: JSON.stringify(event),
      });
      if (!res.ok && res.status !== 207) {
        // 207 = partial batch verdict (single event rejected) → surface as failure so
        // the reporter retries; the receiver is append-only so a retry never duplicates.
        throw new Error(`strike http sink: receiver returned HTTP ${res.status}`);
      }
    },
  };
}
