/**
 * runtime.ts — 运行时装配：Barrel + 引擎 + 内置节点的标准组装。
 *
 * 独立成模块的原因：cli.ts 与 serve/server.ts 曾互相 import（server 要
 * createCliEngine，cli 要 startServe）形成循环依赖，动态 import 在环上
 * 死锁。装配逻辑不属于 CLI，也不属于 serve，两边共同从这里拿。
 */
import type { initBarrel } from "./barrel/repository.ts";
import { registerBuiltinHandlers } from "./nodes/index.ts";
import { MoventumEngine } from "./escapement/engine.ts";

/** 构建带内置节点的引擎（CLI / serve 场景统一入口）。 */
export function createCliEngine(db: ReturnType<typeof initBarrel>): MoventumEngine {
  registerBuiltinHandlers();
  return new MoventumEngine(db);
}
