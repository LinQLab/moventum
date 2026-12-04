/**
 * Moventum Barrel — 建表脚本。
 *
 * 用法：node scripts/init-barrel.mjs
 * 幂等：重复执行不会重复建表（schema.sql 全部 IF NOT EXISTS）。
 *
 * 数据目录由 MOVENTUM_DATA_DIR 控制，默认 ~/.moventum/storage/moventum.sqlite。
 */

import { openDatabase } from "../src/barrel/sqlite.ts";
import { initBarrel } from "../src/barrel/repository.ts";

const db = initBarrel();

console.log("[Moventum Barrel] schema applied OK");
console.log("[Moventum Barrel] tables:");
for (const row of db
  .prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%workflow%' OR name LIKE '%node_execut%' OR name LIKE '%approval%')",
  )
  .all()) {
  console.log("  -", row.name);
}
db.close();
