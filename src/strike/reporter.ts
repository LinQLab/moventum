/**
 * Moventum Strike — 上报器（独立队列，上报失败永不阻塞引擎）。
 *
 * 纪律（计划书 §4.6）：
 *   - emit() 同步入队，永不抛错、永不 await——引擎调用零风险；
 *   - flush() 异步推 sink：失败 → 事件塞回队头，下次 flush 重试；
 *   - 周期 flush 默认 5s（start/stop 由宿主控制，如 Electron 生命周期）。
 *
 * 用法：
 *   const reporter = new StrikeReporter(memorySink().sink);
 *   reporter.start();                       // 周期 flush（可选）
 *   reporter.emit({ kind: "instance.started", ... });  // 引擎/宿主随时发射
 *   await reporter.stop();                  // 停止前最后一次 flush
 */

import type { StrikeEvent, StrikeSink, StrikeEmitter } from "./events.ts";

export interface StrikeReporterOptions {
  /** 周期 flush 间隔（ms），默认 5000；0 = 不自动 flush（仅手动） */
  flushIntervalMs?: number;
  /** 队列上限，超出丢弃最旧事件（防内存膨胀），默认 10000 */
  maxQueue?: number;
}

export class StrikeReporter implements StrikeEmitter {
  private queue: StrikeEvent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 诊断：累计成功上报数 / 累计丢弃数 */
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

  /** 同步入队：永不抛错、永不 await（引擎调用零风险）。 */
  emit(event: StrikeEvent): void {
    this.queue.push(event);
    if (this.queue.length > this.maxQueue) {
      this.queue.shift(); // 丢最旧
      this.droppedCount += 1;
    }
  }

  /**
   * 把队列整体推给 sink。
   * sink 失败 → 未推事件塞回队头（保持顺序），下次 flush 重试；永不抛错。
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
      // 失败：未推的（含当前失败这条）塞回队头，下次重试
      this.queue = batch.slice(pushed).concat(this.queue);
    } finally {
      this.flushing = false;
    }
  }

  /** 启动周期 flush。 */
  start(): void {
    if (this.timer || this.flushIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    // 不阻塞进程退出
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  /** 停止周期 flush 并做最后一次 flush。 */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  /** 诊断快照。 */
  stats(): { queued: number; flushed: number; dropped: number } {
    return { queued: this.queue.length, flushed: this.flushedCount, dropped: this.droppedCount };
  }
}
