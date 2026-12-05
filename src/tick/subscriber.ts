/**
 * Moventum Tick — subscriber (lastSeq maintenance + gap-fill contract).
 *
 * Single responsibility: host events → mapHostEvent mapping → push to sinks.
 * The subscriber does not do SSE reconnection (that is the host SSE client's job);
 * it only maintains lastSeq. When the host reconnects it uses getLastSeq() as Last-Event-ID,
 * dewpoint resumes from that seq, and no frame is lost.
 *
 * Gap-fill flow:
 *   1. Host subscribes to SSE → each frame becomes a HostEvent → subscriber.onEvent()
 *   2. Network drops → host reconnects using subscriber.getLastSeq() (Last-Event-ID header)
 *   3. dewpoint resumes from seq → subscriber keeps consuming, no frame lost
 */

import type { TickEvent } from "./events.ts";
import { mapHostEvent, type HostEvent } from "./map.ts";

// ── Host event source contract ───────────────────────────
export interface HostEventSource {
  /**
   * Subscribe to the host event stream. The host implementation is responsible for:
   *   - SSE connection and reconnection (reconnects carry Last-Event-ID = subscriber.getLastSeq())
   *   - Parsing each SSE frame into a HostEvent and calling handler
   * Returns an unsubscribe function.
   */
  subscribe(handler: (event: HostEvent) => void): () => void;
}

// ── Sink contract ────────────────────────────────────────
export interface TickSink {
  onTick(event: TickEvent): Promise<void> | void;
}

// ── Subscriber ───────────────────────────────────────────
export class TickSubscriber {
  private lastSeq = 0;
  private unsubscribe: (() => void) | null = null;
  /** Silent count: events passed through that produced no TickEvent (for diagnostics) */
  private silentCount = 0;
  private readonly source: HostEventSource;
  private readonly sink: TickSink;
  private readonly mapper: (event: HostEvent) => TickEvent[];

  constructor(
    source: HostEventSource,
    sink: TickSink,
    mapper: (event: HostEvent) => TickEvent[] = mapHostEvent,
  ) {
    this.source = source;
    this.sink = sink;
    this.mapper = mapper;
  }

  /** Start subscribing. */
  start(): void {
    if (this.unsubscribe) return; // already subscribed
    this.unsubscribe = this.source.subscribe((event) => this.onEvent(event));
  }

  /** Stop subscribing (does not reset lastSeq; keeps incrementing after recovery). */
  stop(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  /**
   * Consume one host event: update lastSeq → map → push to each sink.
   * Events without seq do not advance lastSeq (keeps the contract intact when the host cannot gap-fill).
   */
  async onEvent(event: HostEvent): Promise<void> {
    if (typeof event.seq === "number" && event.seq > this.lastSeq) {
      this.lastSeq = event.seq;
    }

    const ticks = this.mapper(event);
    if (ticks.length === 0) {
      this.silentCount += 1;
      return;
    }
    for (const tick of ticks) {
      await this.sink.onTick(tick);
    }
  }

  /** The seq used as Last-Event-ID when the host reconnects. */
  getLastSeq(): number {
    return this.lastSeq;
  }

  /** Resume from a given seq (used when reading lastSeq back from the Barrel after a process restart). */
  resumeFrom(seq: number): void {
    this.lastSeq = seq;
  }

  /** Diagnostics: number of events passed through silently. */
  getSilentCount(): number {
    return this.silentCount;
  }
}
