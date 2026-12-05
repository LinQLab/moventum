/**
 * Moventum Barrel — table creation script.
 *
 * Usage: node scripts/init-barrel.mjs
 * Idempotent: rerunning never recreates tables (schema.sql is all IF NOT EXISTS).
 *
 * The data directory is controlled by MOVENTUM_DATA_DIR, default ~/.moventum/storage/moventum.sqlite.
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
