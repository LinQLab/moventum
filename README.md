# Moventum

**使之动者**——可重放、可审计、可回滚的本地工作流引擎。AgentForge 组合成员（nornpass / moventum / fleet-console / quality-layer）。**独立开源产品**：任何人在自己的机器上，用一份 JSON 描述工作流，跑 shell、写文件、卡人工审批、断电恢复。

## Quick Start（3 分钟，无需写代码）

```bash
# 0. 要求 Node >= 22.18
node --version

# 1. 初始化（幂等建表，数据落 ~/.moventum/storage）
node src/cli/cli.ts init

# 2. 跑一个示例工作流（执行 shell、写文件、然后卡在人工审批）
node src/cli/cli.ts run examples/release-with-approval.workflow.json
# ⏸ waiting for approval  release-with-approval-...
#    next: moventum approve <id> allow   (or deny)

# 3. 查看实例列表与详情
node src/cli/cli.ts list
node src/cli/cli.ts show <instanceId>

# 4. 人工决议（新进程，从 SQLite 恢复现场继续执行）
node src/cli/cli.ts approve <instanceId> allow
# ✓ success
```

## CLI 命令

| 命令 | 作用 |
|------|------|
| `moventum init` | 建表（幂等） |
| `moventum run <workflow.json>` | 导入定义并执行；卡审批时打印下一步命令 |
| `moventum list [--limit N]` | 最近实例一览 |
| `moventum show <instanceId>` | 实例详情 + 节点执行时间线 |
| `moventum approve <id> <allow\|deny>` | HITL 决议并恢复执行 |

## 内置节点（开箱即用）

| 节点类型 | params | 行为 |
|----------|--------|------|
| `train.action.readFile` | `{ path }` | 读文件 → `{ content, size }` |
| `train.action.writeFile` | `{ path, content }` | 写文件 → `{ path, bytes }`（接门禁默认覆盖） |
| `train.action.runShell` | `{ command, cwd?, timeoutMs? }` | 跑 shell，**非零退出 = 节点失败** |
| `train.action.wait` | `{ ms }` | 等待（上限 5 分钟） |
| `train.action.log` | `{ message }` | stderr 打日志 |
| `train.approval.hitl` | `{ reason }` | **人工审批拦截**：实例 → waiting，等 `approve` 命令或宿主决议 |

## 品牌链（目录即品牌）

| 模块 | 目录 | 职责 |
|------|------|------|
| **Train** | `src/train/` | 工作流定义 DSL（JSON/TS + fail-closed 校验器） |
| **Escapement** | `src/escapement/` | 执行引擎（8 态状态机 + HITL + 断点恢复 + 幂等重放） |
| **Barrel** | `src/barrel/` | SQLite 持久层（`node:sqlite`，零原生依赖） |
| **Regulator** | `src/regulator/` | 可插拔门禁（fail-closed；官方 provider：nornpass） |
| **Strike** | `src/strike/` | 实例级事件上报（队列化，失败重试不阻塞引擎） |
| **Tick** | `src/tick/` | 事件源适配层（`adapters/` 放官方适配器） |
| **Nodes** | `src/nodes/` | 内置节点包（上表六个，宿主可全部替换） |
| **CLI** | `src/cli/` | 五命令，无代码跑通全流程 |

## 作为库嵌入（宿主接入）

```js
import { initBarrel } from "moventum/src/barrel/repository.ts";
import { MoventumEngine, registerHandler } from "moventum/src/escapement/engine.ts";

const engine = new MoventumEngine(initBarrel(), {
  gate: myGateProvider,    // 可选：门禁（fail-closed）
  strike: myEmitter,       // 可选：实例事件上报
});
registerHandler("my.action.custom", async (node, ctx) => ({ ... })); // 自定义节点
```

- 引擎只认契约：节点 handler、门禁 `GateProvider`、事件 `HostEvent` 信封——宿主/平台差异全部在边界层；
- `src/tick/adapters/` 放官方适配器（首个：dewpoint 协议），其他平台照契约自行实现。

## 定位声明

Moventum 是独立开源产品（AgentForge 组合成员），**不是任何宿主产品的附属模块**。数据本地优先（`~/.moventum/storage/moventum.sqlite`，测试用 `MOVENTUM_DATA_DIR` 隔离），离线可用，不碰云端多租户。

## 命令

```bash
npm test          # 全量测试（node:test，零依赖）
npm run typecheck # tsc --noEmit
npm pack          # 独立分发冒烟
```

## 文档

- `docs/MOVENTUM-PLAN.md` — 详细计划书（唯一事实源）
- `docs/OPEN-IDENTITY-PLAN.md` — 开源身份备忘
- `examples/` — 可直接跑的工作流示例
