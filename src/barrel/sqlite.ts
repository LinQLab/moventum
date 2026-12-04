/**
 * SQLite 驱动 — 单一事实来源（从 MistCode server/storage/sqlite.mjs 移植）。
 *
 * 为什么用 node:sqlite：
 *   内置 SQLite 绑定，零原生依赖、零 ABI 问题。JS API 仍标 Experimental
 *   （启动日志有一条 ExperimentalWarning，不是错误）。
 *
 * 数据目录：测试用 MOVENTUM_DATA_DIR 隔离，正式版落 ~/.moventum/storage。
 */

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** 存储根目录：测试用 MOVENTUM_DATA_DIR 隔离，正式版落 ~/.moventum/storage。 */
export function storageDir() {
  const raw = process.env.MOVENTUM_DATA_DIR || "";
  const base = raw && isAbsolute(raw) ? resolve(raw) : join(homedir(), ".moventum");
  return join(base, "storage");
}

export function openDatabase(filename: string, { directory = storageDir() } = {}) {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, filename));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  return db;
}

/** 参数化执行助手：只接受白名单 SQL，值一律走 params。 */
export function run(db: DatabaseSync, sql: string, params: any[] = []) {
  return db.prepare(sql).run(...params);
}

export function get(db: DatabaseSync, sql: string, params: any[] = []): any {
  return db.prepare(sql).get(...params) ?? null;
}

export function all(db: DatabaseSync, sql: string, params: any[] = []): any[] {
  return db.prepare(sql).all(...params) ?? [];
}
