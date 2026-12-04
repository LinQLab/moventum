# Moventum

**使之动者**——可重放、可审计、可回滚的本地工作流引擎。AgentForge 组合成员（nornpass / moventum / fleet-console / quality-layer）。

## 品牌链（目录即品牌）

| 模块 | 目录 | 职责 |
|------|------|------|
| **Train** | `src/train/` | 工作流定义 DSL（TS 声明式 + fail-closed 校验器） |
| **Escapement** | `src/escapement/` | 执行引擎（8 态状态机 + HITL 审批拦截 + 断点恢复） |
| **Barrel** | `src/barrel/` | SQLite 持久层（`node:sqlite`，零原生依赖） |
| **Regulator** | `src/regulator/` | nornpass 门禁集成（T9） |
| **Strike** | `src/strike/` | 舰队上报事件契约（T10） |
| **Tick** | `src/tick/` | 通用宿主事件源适配层（事件契约 + 映射器 + 订阅器；`adapters/` 放官方适配器，首个为 dewpoint） |
| **Case** | — | 打包（随宿主产品，T10） |

## 命令

```bash
npm run test          # 全量测试（node:test，零依赖）
npm run init:barrel   # 建表（幂等）
npm run typecheck     # tsc --noEmit
```

## 数据目录

默认 `~/.moventum/storage/moventum.sqlite`，测试用 `MOVENTUM_DATA_DIR` 隔离。

## 宿主接入（任何人可用）

Moventum 引擎只认节点 handler 契约（`registerHandler(type, handler)`），任何宿主通过注册 handler 接入——你的 agent 平台、脚本运行时、CI 流水线都可以是宿主。事件源走 `HostEvent` 最小信封 + `TickSubscriber`（自带 lastSeq 断线补帧）；`src/tick/adapters/` 提供官方适配器（首个：dewpoint 协议），其他平台照着写自己的适配器即可，引擎零改动。

## 定位声明

Moventum 是独立开源产品（AgentForge 组合成员），**不是任何宿主产品的附属模块**。宿主（如 MistCode）通过契约接入；适配器属于 Moventum 的能力，放在本仓库。

## 文档

- `docs/MOVENTUM-PLAN.md` — 详细计划书（唯一事实源）
- `docs/OPEN-IDENTITY-PLAN.md` — 开源身份备忘
- `docs/archive/` — 历史文档（MistCode 时期的首版 MVP 等）
