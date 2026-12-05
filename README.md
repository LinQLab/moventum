# Moventum

**使之动者**——**本地可信自动化引擎**：把危险操作拦在人工审批后面，把每一步留在可回放的时间线上。AgentForge 组合成员（nornpass / moventum / fleet-console / quality-layer）。**独立开源产品**：任何人在自己的机器上，用一份 JSON 描述流程，跑 shell、写文件、卡人工审批、断电恢复——每一步可审计、副作用不重复。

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

## WebUI（免装浏览器界面）

```bash
node src/cli/cli.ts serve            # → http://127.0.0.1:7788
```

- **时间线/网格**：状态总览卡（一键筛选）+ 实例表（人话状态、相对时间、真实耗时、workflow 显示名、点击复制 id）+ 节点执行时间线抽屉（随轮询自动刷新）；waiting 实例第一屏内联 **Allow / Deny** 按钮（行内直接显示审批原因）；running 实例一键 **Cancel**（协作式）；
- **代码即流程**：`＋ New Run` 粘贴工作流 JSON 直接执行（CodeMirror 高亮，内置两个示例，可深链 `#example=approval` / `#example=hello` 预填）；
- 崩溃实例一键 **Recover**；活跃实例（waiting/running）在列表中永不被旧终态挤出；空态/编辑器内置节点类型速查（六个内置节点）；零依赖（node:http + vendored CodeMirror，见 `src/serve/vendor/`），只绑 127.0.0.1，离线可用。

## CLI 命令

| 命令 | 作用 |
|------|------|
| `moventum init` | 建表（幂等） |
| `moventum run <workflow.json>` | 导入定义并执行；卡审批时打印下一步命令 |
| `moventum list [--limit N]` | 最近实例一览 |
| `moventum show <instanceId>` | 实例详情 + 节点执行时间线 |
| `moventum approve <id> <allow\|deny>` | HITL 决议并恢复执行 |
| `moventum recover <id>` | 崩溃/杀进程后的实例恢复（未决意图按幂等声明分流） |
| `moventum cancel <id>` | 协作式取消：立即置 canceled，正在跑的节点完成后停止（无半截副作用） |
| `moventum serve [--port N]` | 启动本地 WebUI（默认 7788，只绑 127.0.0.1） |

## 绿色便携版（Windows，解压即用）

```bash
node scripts/build-portable.mjs   # 产出 dist/moventum-portable-<version>.zip
```

- **内置 Node 运行时**（win-x64）：目标机器**无需预装任何环境**，解压即用
- `START-HERE.cmd` 双击 → 起 WebUI 并自动打开浏览器，数据落包内 `data/`
- `moventum.cmd` / `moventum.ps1` 是 CLI 启动器（同样用包内数据目录）
- 删除文件夹即卸载：无注册表、无服务、不写包外任何路径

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
| **CLI** | `src/cli/` | 六命令（含 serve），无代码跑通全流程 |
| **Serve** | `src/serve/` | WebUI（零依赖单文件 HTML，默认 127.0.0.1:7788） |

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

Moventum 是独立开源产品（AgentForge 组合成员），**不是任何宿主产品的附属模块**。产品叙事垂直：**本地可信自动化**（危险操作审批 + 可回放审计）；引擎能力保持通用，但不说"通用工作流引擎"——那是 n8n/Windmill 的战场。

**架构纪律（不可漂移）**：
- **状态迁移唯一入口是 Escapement 命令**（run/resume/recover + transfer()）。Tick 只做输入适配与记录（产出 TickEvent），任何宿主桥接层不得绕过引擎直改实例状态——两套逻辑必然漂移。
- **外部集成全部是可插拔 provider，不是依赖**：dewpoint（事件源参考词典）、nornpass（官方门禁 provider 之一）、fleet-console（未来 sink）——核心验收只用 fake provider + CLI 跑通，缺任何一个产品照常工作。
- **副作用幂等**：节点执行前写意图记录（write-ahead intent），完成后原地落定终态；崩溃恢复时未决意图按 `idempotent` 声明分流——非幂等不自动重跑（INTENT_UNRESOLVED 交人工），幂等自动续跑。

数据本地优先（`~/.moventum/storage/moventum.sqlite`，测试用 `MOVENTUM_DATA_DIR` 隔离），离线可用，不碰云端多租户。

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
