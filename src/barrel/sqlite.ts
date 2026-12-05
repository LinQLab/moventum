/**
 * SQLite driver — single source of truth (self-contained port; zero native dependencies).
 *
 * Why node:sqlite:
 *   Built-in SQLite bindings, zero native dependencies, zero ABI issues. The JS API is still
 *   marked Experimental (one ExperimentalWarning at startup — not an error).
 *
 * Data directory: tests isolate via MOVENTUM_DATA_DIR; production falls back to ~/.moventum/storage.
 */

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Storage root: tests isolate via MOVENTUM_DATA_DIR; production falls back to ~/.moventum/storage. */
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

/** Parameterized execution helper: accepts whitelisted SQL only, values always go through params. */
export function run(db: DatabaseSync, sql: string, params: any[] = []) {
  return db.prepare(sql).run(...params);
}

export function get(db: DatabaseSync, sql: string, params: any[] = []): any {
  return db.prepare(sql).get(...params) ?? null;
}

export function all(db: DatabaseSync, sql: string, params: any[] = []): any[] {
  return db.prepare(sql).all(...params) ?? [];
}
