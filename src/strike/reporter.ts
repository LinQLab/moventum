/**
 * Moventum Strike — reporter (independent queue; reporting failures never block the engine).
 *
 * Discipline (plan §4.6):
 *   - emit() enqueues synchronously, never throws, never awaited — zero risk for engine callers;
 *   - flush() pushes to the sink asynchronously: on failure → events go back to the queue head, retried on the next flush;
 *   - periodic flush defaults to 5s (start/stop controlled by the host, e.g. Electron lifecycle).
 *
 * Usage:
 *   const reporter = new StrikeReporter(memorySink().sink);
 *   reporter.start();                       // periodic flush (optional)
 *   reporter.emit({ kind: "instance.started", ... });  // engine/host emit at any time
 *   await reporter.stop();                  // one last flush before stopping
 */

import type { StrikeEvent, StrikeSink, StrikeEmitter } from "./events.ts";

export interface StrikeReporterOptions {
  /** Periodic flush interval (ms), default 5000; 0 = no automatic flush (manual only) */
  flushIntervalMs?: number;
  /** Queue cap; oldest events dropped beyond it (prevents memory bloat), default 10000 */
  maxQueue?: number;
}

export class StrikeReporter implements StrikeEmitter {
  private queue: StrikeEvent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Diagnostics: cumulative delivered count / cumulative dropped count */
  private flushedCount = 0;
  private droppedCount = 0;
  private readonly sink: StrikeSink;
  private readonly flushIntervalMs: number;
  private readonly maxQueue: number;
  private flushing = false;

  constructor(sink: StrikeSink, options: StrikeReporterOptions = {}) {
    this.sink = sink;
    this.flushIntervalMs = options.flushIntervalMs ?? 5000;
    this.maxQueue = options.maxQueue ?? 10000;
  }

  /** Synchronous enqueue: never throws, never awaited (zero risk for engine callers). */
  emit(event: StrikeEvent): void {
    this.queue.push(event);
    if (this.queue.length > this.maxQueue) {
      this.queue.shift(); // drop the oldest
      this.droppedCount += 1;
    }
  }

  /**
   * Push the whole queue to the sink.
   * Sink failure → undelivered events go back to the queue head (order preserved), retried on the next flush; never throws.
   */
  async flush(): Promise<void> {
    if (this.flushing || this.queue.length === 0) return;
    this.flushing = true;
    const batch = this.queue;
    this.queue = [];
    let pushed = 0;
    try {
      for (const event of batch) {
        await this.sink.emit(event);
        this.flushedCount += 1;
        pushed += 1;
      }
    } catch {
      // Failure: undelivered events (including the one that just failed) go back to the queue head, retried next time
      this.queue = batch.slice(pushed).concat(this.queue);
    } finally {
      this.flushing = false;
    }
  }

  /** Start periodic flush. */
  start(): void {
    if (this.timer || this.flushIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    // Do not block process exit
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  /** Stop periodic flush and perform one last flush. */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  /** Diagnostics snapshot. */
  stats(): { queued: number; flushed: number; dropped: number } {
    return { queued: this.queue.length, flushed: this.flushedCount, dropped: this.droppedCount };
  }
}
