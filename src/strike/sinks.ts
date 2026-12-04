/**
 * Moventum Strike — 官方 sinks。
 *
 *   fileSink   → JSONL 日志文件（进程内 MVP，一行一个事件，可回放）
 *   memorySink → 内存数组（测试/诊断）
 *   httpSink   → 预留接口形状（fleet-console 对接时实现，引擎零改动）
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { StrikeEvent, StrikeSink } from "./events.ts";

// ── fileSink：JSONL 日志 ─────────────────────────────────
export function fileSink(filePath: string): StrikeSink {
  return {
    emit(event: StrikeEvent): void {
      mkdirSync(dirname(filePath), { recursive: true });
      appendFileSync(filePath, JSON.stringify(event) + "\n", "utf-8");
    },
  };
}

// ── memorySink：内存数组（测试/诊断用）───────────────────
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

// ── httpSink 形状预留（fleet-console 对接时实现）─────────
export interface HttpSinkOptions {
  /** fleet-console 接收端点（POST JSONL 或单事件） */
  endpoint: string;
  /** 请求头（如鉴权） */
  headers?: Record<string, string>;
}

/**
 * HTTP sink 骨架：当前版本抛"未实现"——reporter 会捕获并重试入队，
 * 所以接入前配置它不会炸引擎，只是事件滞留队列。
 * fleet-console 端点确定后补 fetch 实现（计划书 §七 开放问题）。
 */
export function httpSink(_options: HttpSinkOptions): StrikeSink {
  return {
    emit(): void {
      throw new Error("httpSink not implemented yet — fleet-console endpoint pending");
    },
  };
}
