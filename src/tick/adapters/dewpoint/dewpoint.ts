/**
 * Moventum Tick — official dewpoint adapter.
 *
 * Translates the dewpoint.mjs `/v1/chat` SSE stream into HostEvents for the TickSubscriber.
 *
 * Protocol (dewpoint.mjs, verified against server source):
 *   - First connect:  POST /v1/chat  body { messages: [...] }  → new run, SSE stream.
 *   - Resume/reconnect: POST /v1/chat  body { resumeRunId, lastEventId }
 *     (or headers x-mist-run-id + Last-Event-ID) → server replays seq > lastEventId
 *     then attaches the live subscription; per-subscriber dedup keeps the stream
 *     strictly monotonic (no gaps, no duplicates).
 *   - Frame format (stratus.sseFrame): `id: <seq>\ndata: <JSON envelope>\n\n`;
 *     the envelope carries seq/runId/threadId/ts; the stream ends with `data: [DONE]`.
 *   - A finished run that still has tail frames on disk replays them then [DONE] —
 *     no 404, so the last frames (incl. done) are never lost.
 *
 * Reconnect policy:
 *   - Normal end ([DONE] or clean stream end) → stop, no reconnect (the round is over).
 *   - Abnormal drop → exponential backoff (retryBaseMs * 2^n capped at retryMaxMs),
 *     reconnect with { resumeRunId: <captured runId>, lastEventId: <lastSeq> }.
 *   - HTTP 404 on resume → run not found and no tail frames → stop (fail-closed,
 *     no infinite retry against a vanished run).
 *
 * The engine core never imports this file — hosts that do not use dewpoint inject
 * their own HostEventSource instead (see ../README.md).
 */

import type { HostEventSource } from "../../subscriber.ts";
import type { HostEvent } from "../../map.ts";

// ── Options ──────────────────────────────────────────────
export interface DewpointSourceOptions {
  /** dewpoint base URL, e.g. "http://127.0.0.1:8222" */
  baseUrl: string;
  /** Auth token → `Authorization: Bearer <token>` + `x-mist-token` */
  token?: string;
  /** First-connect body ({ messages, ... }) when starting a NEW run. */
  chat?: Record<string, unknown>;
  /** Listen to an EXISTING run from the start (resume mode). */
  resumeRunId?: string;
  /** Initial seq watermark (e.g. restored from the Barrel after a process restart). */
  resumeSeq?: number;
  /** Reconnect backoff base (default 500ms). */
  retryBaseMs?: number;
  /** Reconnect backoff cap (default 8000ms). */
  retryMaxMs?: number;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
  /** Injectable sleep (tests use 0ms). */
  sleep?: (ms: number) => Promise<void>;
  /** Connection status callback (host diagnostics). */
  onStatus?: (
    status: "connecting" | "open" | "reconnecting" | "closed",
    info?: { attempt?: number; error?: string },
  ) => void;
}

export interface DewpointSource extends HostEventSource {
  /** Current seq watermark (equals what the subscriber would report). */
  getLastSeq(): number;
  /** Restore the watermark (process restart, read back from the Barrel). */
  resumeFrom(seq: number): void;
  /** RunId captured from the event envelopes (null until the first frame). */
  getRunId(): string | null;
  /** Resolves when the connection loop has fully exited (after unsubscribe or normal end). */
  done(): Promise<void>;
}

// ── Adapter ──────────────────────────────────────────────
export function createDewpointSource(options: DewpointSourceOptions): DewpointSource {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const retryBaseMs = options.retryBaseMs ?? 500;
  const retryMaxMs = options.retryMaxMs ?? 8000;

  let lastSeq = options.resumeSeq ?? 0;
  let runId: string | null = options.resumeRunId ?? null;
  let stopped = false;
  let abort: AbortController | null = null;
  let resolveDone: () => void = () => {};
  const donePromise = new Promise<void>((r) => {
    resolveDone = r;
  });

  function buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (options.token) {
      headers["authorization"] = `Bearer ${options.token}`;
      headers["x-mist-token"] = options.token;
    }
    if (runId) headers["x-mist-run-id"] = runId;
    if (lastSeq > 0) headers["last-event-id"] = String(lastSeq);
    return headers;
  }

  function buildBody(): Record<string, unknown> {
    if (runId) return { resumeRunId: runId, lastEventId: lastSeq };
    if (options.chat) return { ...options.chat, lastEventId: lastSeq };
    return { resumeRunId: "", lastEventId: lastSeq };
  }

  /** Parse one buffered SSE stream into frames and dispatch. Returns via onFrame callbacks. */
  function makeFrameParser(onFrame: (id: number | null, data: string) => void) {
    let buf = "";
    let currentId: number | null = null;
    let dataLines: string[] = [];

    function flushFrame() {
      if (currentId === null && dataLines.length === 0) return;
      onFrame(currentId, dataLines.join("\n"));
      currentId = null;
      dataLines = [];
    }

    return {
      push(chunk: string) {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (line === "") {
            flushFrame();
          } else if (line.startsWith("id:")) {
            const n = Number(line.slice(3).trim());
            currentId = Number.isFinite(n) ? n : null;
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
          // other SSE fields (event:/retry:) intentionally ignored
        }
      },
      /** Call at stream end to dispatch a trailing frame without a final blank line. */
      end() {
        flushFrame();
      },
    };
  }

  function dispatch(handler: (event: HostEvent) => void, id: number | null, data: string): boolean {
    if (!data) return false;
    if (data === "[DONE]") return true; // normal stream end
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return false; // non-JSON frame: ignore (forward compatible)
    }
    const ev = parsed as unknown as HostEvent;
    const seq = typeof ev.seq === "number" && Number.isFinite(ev.seq)
      ? ev.seq
      : (id ?? undefined);
    if (typeof seq === "number" && seq > lastSeq) lastSeq = seq;
    if (!runId && typeof parsed.runId === "string" && parsed.runId) {
      runId = parsed.runId as string; // first frame reveals the runId → future reconnects resume
    }
    handler(seq !== undefined ? { ...ev, seq } : ev);
    return false;
  }

  async function loop(handler: (event: HostEvent) => void): Promise<void> {
    let attempt = 0;
    while (!stopped) {
      abort = new AbortController();
      options.onStatus?.(attempt === 0 ? "connecting" : "reconnecting", {
        attempt: attempt || undefined,
      });
      try {
        const res = await fetchImpl(`${options.baseUrl}/v1/chat`, {
          method: "POST",
          headers: buildHeaders(),
          body: JSON.stringify(buildBody()),
          signal: abort.signal,
        });
        if (res.status === 404 || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) {
          // 4xx is a request-level problem (run vanished, bad params): retrying cannot fix it.
          // fail-closed stop — only network errors and 5xx/408/429 are worth reconnecting.
          options.onStatus?.("closed", { error: `dewpoint HTTP ${res.status} (not retryable)` });
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`dewpoint HTTP ${res.status}`);
        }
        attempt = 0;
        options.onStatus?.("open");
        const parser = makeFrameParser((id, data) => {
          const finished = dispatch(handler, id, data);
          if (finished) {
            try {
              abort?.abort(); // [DONE]: end the read loop below
            } catch {
              /* already aborted */
            }
          }
        });
        const reader = res.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            parser.push(new TextDecoder().decode(value, { stream: true }));
          }
          parser.end();
        } finally {
          reader.releaseLock();
        }
        // Stream ended. If we saw [DONE] (or the server cleanly closed after a finished
        // run), the round is over — normal exit, no reconnect.
        options.onStatus?.("closed");
        return;
      } catch (err) {
        if (stopped || (err as Error)?.name === "AbortError") {
          options.onStatus?.("closed");
          return;
        }
        // NOTE: an abrupt mid-stream drop (server destroyed the socket) also lands here.
        // That is the reconnect path: backoff, then resume with Last-Event-ID.
        attempt += 1;
        options.onStatus?.("reconnecting", {
          attempt,
          error: (err as Error)?.message ?? String(err),
        });
        await sleep(Math.min(retryBaseMs * 2 ** (attempt - 1), retryMaxMs));
      }
    }
    options.onStatus?.("closed");
  }

  return {
    subscribe(handler) {
      if (stopped) return () => {};
      void loop(handler).then(resolveDone);
      return () => {
        stopped = true;
        try {
          abort?.abort();
        } catch {
          /* noop */
        }
      };
    },
    getLastSeq() {
      return lastSeq;
    },
    resumeFrom(seq) {
      if (seq > lastSeq) lastSeq = seq;
    },
    getRunId() {
      return runId;
    },
    done() {
      return donePromise;
    },
  };
}
