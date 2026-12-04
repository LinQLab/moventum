/**
 * Moventum Tick — 订阅器（lastSeq 维护 + 补帧契约）。
 *
 * 职责单一：宿主事件 → mapHostEvent 映射 → 推给 sink。
 * subscriber 不做 SSE 重连（那是宿主 SSE 客户端的职责）；
 * 它只维护 lastSeq，宿主断线重连时用 getLastSeq() 作为 Last-Event-ID，
 * dewpoint 从该 seq 续传，实现无丢帧。
 *
 * 补帧流程：
 *   1. 宿主订阅 SSE → 每帧构造 HostEvent → subscriber.onEvent()
 *   2. 网络断开 → 宿主用 subscriber.getLastSeq() 发起重连（Last-Event-ID 头）
 *   3. dewpoint 按 seq 续传 → subscriber 继续消费，无丢帧
 */

import type { TickEvent } from "./events.ts";
import { mapHostEvent, type HostEvent } from "./map.ts";

// ── 宿主事件源契约 ───────────────────────────────────────
export interface HostEventSource {
  /**
   * 订阅宿主事件流。宿主实现负责：
   *   - SSE 连接与重连（重连时带 Last-Event-ID = subscriber.getLastSeq()）
   *   - 把每帧 SSE 解析为 HostEvent 调 handler
   * 返回取消订阅函数。
   */
  subscribe(handler: (event: HostEvent) => void): () => void;
}

// ── sink 契约 ────────────────────────────────────────────
export interface TickSink {
  onTick(event: TickEvent): Promise<void> | void;
}

// ── 订阅器 ───────────────────────────────────────────────
export class TickSubscriber {
  private lastSeq = 0;
  private unsubscribe: (() => void) | null = null;
  /** 静默计数：透传但未产生 TickEvent 的事件数（诊断用） */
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

  /** 开始订阅。 */
  start(): void {
    if (this.unsubscribe) return; // 已订阅
    this.unsubscribe = this.source.subscribe((event) => this.onEvent(event));
  }

  /** 停止订阅（不重置 lastSeq，恢复后继续递增）。 */
  stop(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  /**
   * 消费一个宿主事件：更新 lastSeq → 映射 → 逐个推 sink。
   * seq 缺失的事件不推进 lastSeq（宿主无补帧能力时不破坏契约）。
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

  /** 宿主重连时用作 Last-Event-ID 的 seq。 */
  getLastSeq(): number {
    return this.lastSeq;
  }

  /** 从指定 seq 恢复（进程重启后从 Barrel 读回 lastSeq 时用）。 */
  resumeFrom(seq: number): void {
    this.lastSeq = seq;
  }

  /** 诊断：静默透传的事件数。 */
  getSilentCount(): number {
    return this.silentCount;
  }
}
