/**
 * runtime.ts — runtime assembly: standard composition of Barrel + engine + built-in nodes.
 *
 * Why a standalone module: cli.ts and serve/server.ts used to import each other (server needs
 * createCliEngine, cli needs startServe), forming a dependency cycle where dynamic import
 * deadlocked. Assembly belongs to neither CLI nor serve; both take it from here.
 */
import type { initBarrel } from "./barrel/repository.ts";
import { registerBuiltinHandlers } from "./nodes/index.ts";
import { MoventumEngine } from "./escapement/engine.ts";

/** Build an engine with built-in nodes (unified entry for CLI / serve). */
export function createCliEngine(db: ReturnType<typeof initBarrel>): MoventumEngine {
  registerBuiltinHandlers();
  return new MoventumEngine(db);
}
