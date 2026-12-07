# Moventum 详细计划书

> **Moventum**：**本地可信自动化引擎**——把危险操作拦在人工审批后面，把每一步留在可回放的时间线上。目标用户 A 类（本地自动化个人开发者）为主；B 类（Agent 编排者）经适配层验证需求。**独立开源产品定位**（对齐 nornpass：开源、宿主无关），引擎能力保持通用，产品叙事垂直（不说"通用工作流引擎"）。MistCode 是第一个宿主适配器的目标平台，不是产品归属。
>
> 本计划取代并归档 `WORKFLOW-MVP.md`（其结论全部继承，契约层按真实事件名重写）。
>
> Source spec: `docs/archive/WORKFLOW-MVP.md`（首版）+ n8n/Temporal/Airflow 调研（品牌链见 §一）。

> **仓库拓扑（2026-12-04 独立化）**：Moventum 是 **AgentForge 组合内的独立仓库**（`AgentForge/moventum/`，与 nornpass/fleet-console 平级），不与 MistCode 主库混布。引擎契约 agent 无关——任何宿主通过 handler 注册表接入：事件源适配器（`src/tick/adapters/`）、HITL 审批回调都在**宿主侧或适配器层**实现，引擎零改动。本仓库自带 SQLite 驱动（`src/barrel/sqlite.ts`，node:sqlite + `MOVENTUM_DATA_DIR`），零原生依赖。

## 〇-A、架构纪律（2026-12-04 审查冻结，不可漂移）

1. **状态迁移唯一入口是 Escapement 命令**。`run()/resume()/recover()` + `transfer()` 是仅有的状态变更通道。Tick 只做输入适配与记录（产出 TickEvent），宿主桥接层不得绕过引擎直改实例状态（不直接调 Barrel 的 updateInstanceStatus）——两套状态逻辑必然漂移。
2. **外部集成全部降级为可插拔 provider，不是依赖**：
   - dewpoint：事件源**参考词典**（map.ts 默认 mapper），任何平台可注入自定义 mapper 替换；
   - nornpass：官方门禁 provider **之一**（providers/nornpass.ts，注入式），核心验收用 fake provider；
   - fleet-console：未来 Strike sink 之一（httpSink 骨架），端点未定不影响任何功能。
   - **核心验收标准 = fake provider + CLI 示例跑通**，缺任何外部件产品照常工作、测试照常全绿。
3. **副作用幂等（write-ahead intent）**：`UNIQUE(instance_id, node_id, attempt)` 只防记录重复，不防副作用重复。执行前先写 `started` 意图记录（稳定 execId），完成后原地 UPDATE 终态；崩溃恢复时未决意图按 `idempotent` 声明分流——非幂等不自动重跑（INTENT_UNRESOLVED 交人工），幂等复用记录自动续跑。

## 〇、仓库结构

```
AgentForge/moventum/
├── package.json          # type:module，零运行时依赖
├── tsconfig.json         # ES2022 strict，allowImportingTsExtensions
├── src/
│   ├── train/            # Train：DSL 类型 + 校验器
│   ├── escapement/       # Escapement：状态机 + 引擎 + 审批
│   ├── barrel/           # Barrel：sqlite.ts + schema.sql + repository.ts
│   ├── regulator/        # Regulator：nornpass 门禁（T9）
│   ├── strike/           # Strike：上报契约（T10）
│   └── tick/             # Tick：宿主适配层接口（T7-T8）
├── tests/                # node:test 风格（barrel/train/state/engine）
├── scripts/init-barrel.mjs
└── docs/                 # 本计划书 + 身份方案 + 归档
```

---

## 一、品牌链（命名纪律：整体 > 模块，代码组织原则）

| 层级 | 名 | 隐喻 | 落点目录（本仓库） | 职责 |
|------|----|------|----------|------|
| 整体产品 | **Moventum** | 使之动者（拉丁词根 + 动量） | `AgentForge/moventum/` | 品牌母体 |
| 1 | **Train** | 齿轮列（齿轮序列） | `src/train/` | 工作流定义 DSL（TS 声明式） |
| 2 | **Escapement** | 擒纵机构（节拍控制） | `src/escapement/` | 执行引擎状态机 |
| 3 | **Tick** | 滴答（滴答声） |  `src/tick/`（官方适配器在 `adapters/`）| dewpoint SSE 事件绑定 |
| 4 | **Barrel** | 发条盒（储能） | `src/barrel/` | SQLite 持久层 |
| 5 | **Regulator** | 调速器（擒纵调速） | `src/regulator/` | nornpass 门禁集成 |
| 6 | **Strike** | 报时（整点报时） | `src/strike/` | fleet-console 事件上报 |
| 7 | **Case** | 表壳 | 宿主打包清单 | 随宿主产品集成 |

命名纪律：模块名是钟表零件（Train/Escapement/Tick 是小件，Barrel/Regulator 是中枢件），整体名 Moventum 是整座机械钟。**目录即品牌**：每个模块在其目录内自带类型、校验、单测，不互相穿透。

## 二、红线与复用边界

### 不做（红线）

| 不做 | 原因 |
|------|------|
| 拖拽画布 UI | n8n 地盘；与代码优先（code-first）调性相悖 |
| 跨 SaaS 集成节点库 | 非垂直场景，维护成本极高 |
| 云端调度 / 多租户 / 计费 | 本地优先 |
| 通用 DAG 编排器（重做 Airflow） | 过重 |

### 直接复用（不自研）

| 项 | 来源 | 用法 |
|----|------|------|
| 26 种真实 Agent 事件 | `src/state/types.ts` `AgentEventType` | Tick 直接消费真实事件，不做二次发明 |
| SSE 增量补帧 | dewpoint.mjs `id:` 行 + `seq` | Last-Event-ID 断线续传 |
| HITL 审批面 | `HitlCard` + `interactionStore`（`hitl`/`hitlDecision`） | `approval_required` 事件直接触发，等 decide 事件 |
| SQLite 驱动模式 | MistCode `server/storage/sqlite.mjs`（node:sqlite + WAL） | 已移植为本仓库 `src/barrel/sqlite.ts`（MOVENTUM_DATA_DIR） |
| nornpass 契约 | v1.0.0 `run(task, scenario) → RunResult`，场景域 `dogfood-mistcode` | 门禁调用面 |
| 测试链路 | node:test（`node tests/xxx.mjs`） | 零依赖原生链路 |

## 三、架构与依赖图

```
宿主事件流（经适配器翻译为 HostEvent）
    └─ Tick ──订阅─▶ 事件→节点记录映射（真实事件名）
                          │
Train（DSL 定义）──编译──▶ 引擎 AST
                          │
                      Escapement（状态机：8 态迁移 + waiting 持久化）
                          │
              ┌───────────┼────────────┐
              ▼           ▼            ▼
           Barrel      Regulator      Strike
         （SQLite）   （nornpass）   （fleet 上报）
              │           │
              └───▶ Case（随宿主打包）
```

依赖顺序（由下而上建）：Barrel（表结构）→ Train（DSL）→ Escapement（引擎）→ Tick（SSE 绑定）→ Regulator（门禁）→ Strike（上报）→ Case（打包）。**每一层可用假数据自测，不等上层。**

## 四、契约层（Contract First，先冻结后实现）

### 4.1 Train — DSL 类型（`src/moventum/train/types.ts`）

```ts
// 节点类型枚举：沿用现有 Agent 事件语义命名，不再自造 toolCall 名
export type MoventumNodeType =
  | 'train.trigger.agentRun'      // 触发：Agent run_start
  | 'train.action.toolStart'     // 动作：tool_start（name/args/risk）
  | 'train.action.toolResult'     // 动作：tool_result（ok/output/callId）
  | 'train.action.writeFile'     // 动作：writeFile（diff 事件派生，需门禁）
  | 'train.approval.hitl'        // 审批：approval_required → waiting
  | 'train.action.wait'          // 控制：等待（固定时长或外部唤醒）
  | 'train.control.branch'       // 控制：条件分支
  };

// 品牌 ID：防串用
export type TrainId = string & { readonly __brand: 'TrainId' };

export interface TrainNode {
  id: TrainId;                    // 工作流内唯一
  type: MoventumNodeType;
  name: string;
  params: Record<string, unknown>;
  next?: TrainId[];
  dependsOn?: TrainId[];          // DAG 边
  retry?: RetryPolicy;
}

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
  backoffMultiplier: number;
  retryOn: string[];              // ['timeout','network','tool_failure']
}

export interface TrainDefinition {
  id: string;
  name: string;
  version: string;
  nodes: TrainNode[];
  entryNodeId: TrainId;
  settings: {
    allowAutoApprove: boolean;
    persistTrace: boolean;
    nornpassGate: boolean;
  };
}
```

**边界校验（Train 自带，零依赖手写 fail-closed，不引 zod）**：
- `entryNodeId` 必须在 nodes 内；`next`/`dependsOn` 引用的 id 必须存在（悬空边 → 拒绝导入）；
- 无环检测（DFS 三色标记），有环 → 拒绝；
- `retry.maxAttempts ≥ 1`，`backoffMultiplier > 0`；
- 校验失败返回 `{ ok: false, errors: [{ path, message }] }`，`errors[0].path` 可定位。

### 4.2 Escapement — 状态机（`src/moventum/escapement/state.ts`）

8 态（套 n8n），迁移表为唯一事实源：

| 态 | 含义 | 可恢复 | 典型迁移 |
|----|------|--------|----------|
| `new` | 已定义未触发 | ✅ | → running |
| `running` | 执行中 | ✅ | → waiting / success / error / crashed |
| `waiting` | **等外部决定（HITL）** | ✅ | → running / canceled |
| `success` | 成功（终态） | ❌ | — |
| `error` | 失败（终态） | ❌ | — |
| `crashed` | 进程崩溃 | ⚠️ | → running（断点恢复） |
| `canceled` | 用户取消（终态） | ❌ | — |
| `unknown` | 状态不明 | ✅ | → running（按 running 处理） |

**真实事件映射（区别于首版，按 state/types.ts 重写）**：

| dewpoint 事件 | 迁移 |
|---------------|------|
| `run_start` | new → running |
| `approval_required` | running → waiting（持久化实例） |
| `approval_resolved`（decision=allow） | waiting → running |
| `aborted`（用户拒绝/中止） | waiting/running → canceled |
| `done` | running → success |
| `error` | running → error |
| 进程退出且无终态事件 | running → crashed |

```ts
export type ExecutionStatus =
  | 'new' | 'running' | 'waiting' | 'success'
  | 'error' | 'crashed' | 'canceled' | 'unknown';

export const TRANSITIONS: Readonly<Record<ExecutionStatus, readonly ExecutionStatus[]>> = {
  new:      ['running', 'canceled'],
  running:  ['waiting', 'success', 'error', 'crashed', 'canceled'],
  waiting:  ['running', 'canceled'],
  success:  [],
  error:    [],
  canceled: [],
  crashed:  ['running', 'canceled'],   // 断点恢复或放弃
  unknown:  ['running', 'canceled'],
};
// 迁移函数：非法迁移抛 TransferError（含 from/to/allowed）
```

### 4.3 Tick — 事件映射表（`src/moventum/tick/map.ts`）

真实事件 → 节点记录（discriminated union）：

```ts
export type TickEvent =
  | { kind: 'node'; nodeId: string; type: MoventumNodeType;
      status: 'success' | 'error' | 'skipped'; output: unknown }
  | { kind: 'waiting'; nodeId: string; reason: string }       // approval_required
  | { kind: 'resolved'; nodeId: string; decision: 'allow'|'deny' }
  | { kind: 'instance'; instanceId: string; status: ExecutionStatus };
```

| AgentEventType | Tick 输出 |
|----------------|-----------|
| `run_start` | node（trigger）success |
| `tool_start` | node（toolStart）running→（tool_result）success |
| `tool_result` | node（toolResult）success/error（ok 字段） |
| `diff` | node（writeFile）success，派生文件清单 |
| `git_summary` | 追加到 writeFile 节点 output（增删行数） |
| `approval_required` | **waiting**（reason=args.reason） |
| `approval_resolved` | **resolved**（decision=opts.scopePatterns?'allow':'deny'） |
| `error` | node error + instance error |
| `aborted` | instance canceled |
| `done` | node（trigger）success + instance success |

**断线补帧**：订阅维护 `lastSeq`（SSE `id:` 行 = 事件 `seq` 字段），重连带 `Last-Event-ID`，`seq` 缺失则全量重订。

### 4.4 Barrel — 完整 DDL（`src/moventum/barrel/schema.sql`）

```sql
-- 独立数据文件 moventum.sqlite，schema 全部 IF NOT EXISTS
CREATE TABLE IF NOT EXISTS workflow_definitions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  version TEXT NOT NULL DEFAULT '1.0.0',
  definition TEXT NOT NULL,            -- JSON: TrainDefinition
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS workflow_instances (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflow_definitions(id),
  status TEXT NOT NULL DEFAULT 'new',
  current_node_id TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  inputs TEXT NOT NULL DEFAULT '{}',
  outputs TEXT NOT NULL DEFAULT '{}',
  trace_id TEXT,
  error TEXT
);

-- 幂等唯一键：崩溃恢复重跑不产生重复副作用
CREATE TABLE IF NOT EXISTS node_executions (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES workflow_instances(id),
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  status TEXT NOT NULL,
  input TEXT NOT NULL DEFAULT '{}',
  output TEXT NOT NULL DEFAULT '{}',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  timestamp TEXT NOT NULL DEFAULT (datetime('now')),
  attempt INTEGER NOT NULL DEFAULT 1,
  UNIQUE(instance_id, node_id, attempt)     -- 崩溃恢复防护
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES workflow_instances(id),
  node_id TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'pending',
  decided_by TEXT,
  decided_at TEXT,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_instances_workflow ON workflow_instances(workflow_id);
CREATE INDEX IF NOT EXISTS idx_instances_status ON workflow_instances(status);
CREATE INDEX IF NOT EXISTS idx_executions_instance ON node_executions(instance_id);
CREATE INDEX IF NOT EXISTS idx_approvals_instance ON approvals(instance_id);
```

### 4.5 Regulator — nornpass 门禁（`src/moventum/regulator/gate.ts`）

```ts
interface GateInput { task: string; scenario: Record<string, unknown>; }
interface GateResult {
  passed: boolean;
  finding?: { rule: string; message: string };   // block 时必填，可定位
  traceId?: string;
}
export async function runGate(input: GateInput): Promise<GateResult>;
```

- 调 nornpass runner `run(task, scenario) → RunResult`，场景域 `dogfood-mistcode`；
- **fail-closed**：gate 调用失败（异常/超时）→ `passed: false`，finding 提示"门禁不可用，拒绝执行"；
- 调用点：`train.action.writeFile` 执行前（写前门禁）+ `git_summary` 后（验证门禁，verifyDiff 语义）；
- finding 全量写入 `node_executions.error` 与 `WorkflowTrace.nornpassReport`。

### 4.6 Strike — fleet-console 上报（`src/moventum/strike/events.ts`）

```ts
// fleet-console 契约（预定义，平台侧实现待定，见 §八 开放问题）
export type StrikeEvent =
  | { kind: 'instance.started'; instanceId: string; workflowId: string; ts: string }
  | { kind: 'instance.waiting'; instanceId: string; nodeId: string; reason: string; ts: string }
  | { kind: 'instance.resolved'; instanceId: string; nodeId: string; decision: 'allow'|'deny'; ts: string }
  | { kind: 'instance.terminal'; instanceId: string; outcome: 'success'|'error'|'canceled'; ts: string };

export interface StrikeSink { emit(event: StrikeEvent): Promise<void>; }
```

- 进程内 sink（写本地日志文件）作为 MVP，与 fleet-console HTTP sink 同接口，**平台侧接入零改引擎**；
- 上报失败不阻塞引擎（独立队列，flush 周期 5s）。

### 4.7 Case — 打包（随宿主分发）

- Moventum 本体是零依赖库（`npm pack` 可独立分发）；打包进宿主产品是**宿主集成动作**，不是 Moventum 的发布义务；
- 当宿主为 MistCode 时：登记打包清单 + 随 NSIS 出包，版本对齐由宿主侧决定；
- 出包验证标准（任何宿主同构）：安装后引擎四模块（Train/Escapement/Barrel/Regulator）可加载，冒烟工作流可跑通。

## 五、任务分解（垂直切片，每任务单会话可完成）

### Phase 1：Barrel + Train 契约（基础）

- [ ] **T1 · 建骨架**：`src/moventum/` 目录 + 7 模块子目录 + `barrel/schema.sql` 落盘并执行建表
  - 验收：`PRAGMA table_info` 四表齐全；`workflow_definitions` 可插入可查询；biome/tsc 全绿
  - 验证：手写一次性脚本建表→插入→查询→删除，跑完即弃
  - 文件：`src/moventum/barrel/schema.sql`（1 文件，S）
  - 依赖：无
- [ ] **T2 · Train 类型 + 校验器**：`train/types.ts`（§4.1 全部类型）+ `validate.ts`（悬空边/环检测/retry 约束）
  - 验收：三组用例——合法定义通过；悬空 next 拒绝且 errors[0].path 定位；环定义拒绝
  - 验证：`vitest run src/moventum/train`；tsc --noEmit 全绿
  - 文件：`src/moventum/train/types.ts`、`validate.ts`、`tests/moventum/train.test.ts`（3 文件，S）
  - 依赖：无

### Phase 2：Escapement 引擎核心

- [ ] **T3 · 状态机**：`escapement/state.ts`（8 态 + TRANSITIONS + transfer 函数）
  - 验收：合法迁移全过；非法迁移抛 TransferError（from/to/allowed 三字段）
  - 验证：迁移表矩阵单测（8×8 逐一断言）
  - 文件：`state.ts` + `tests/moventum/state.test.ts`（2 文件，S）
  - 依赖：无
- [ ] **T4 · 引擎骨架**：`escapement/engine.ts`：按 DAG 顺序执行（无等待态），每节点写 Barrel
  - 验收：单节点、多节点 DAG 端到端跑通；节点执行记录与状态终态正确落库
  - 验证：vitest 双用例（成功链、超限重试→error）
  - 文件：`engine.ts` + `tests/moventum/engine.test.ts`（2 文件，S）
  - 依赖：T1 T2 T3
- [ ] **T5 · HITL waiting**：`approval_required` → 实例持久化 waiting，前端 interactionStore 决议 → `approval_resolved` 恢复
  - 验收：`running→waiting→running` 复现；waiting 期间杀进程，重启后从 `current_node_id` 恢复（断点）
  - 验证：vitest 双用例（恢复链、决议拒绝→canceled）+ 一次手动 kill 验证
  - 文件：`engine.ts`（续）、`approval.ts`、`tests/moventum/approval.test.ts`（3 文件，M）
  - 依赖：T4
- [ ] **T6 · 幂等重放**：`UNIQUE(instance_id, node_id, attempt)` 生效；崩溃重跑不重复副作用
  - 验收：同一 attempt 二次写入被约束拒绝；attempt 递增正常
  - 验证：vitest 用例 + 注入异常验证 attempt 计数
  - 文件：`barrel/repository.ts`、`engine.ts`（续）（2 文件，S）
  - 依赖：T5

### Phase 3：Tick SSE 绑定

- [ ] **T7 · 事件映射器**：`tick/map.ts`（§4.3 映射表 + 真实事件名）
  - 验收：26 事件逐一过映射器，核心 10 事件有单测断言（run_start/tool_start/tool_result/diff/git_summary/approval_required/approval_resolved/error/aborted/done）
  - 验证：vitest 用例矩阵
  - 文件：`map.ts` + `tests/moventum/tick.test.ts`（2 文件，M）
  - 依赖：T2 T3
- [ ] **T8 · dewpoint 集成**：`tick/subscriber.ts` 订阅真实宿主事件流，维护 lastSeq，Last-Event-ID 补帧
  - 验收（核心）：fake 事件源 + TickSubscriber 端到端（补帧/静默/映射）全绿；验收（可选增强）：dewpoint 适配器实装后接真实宿主会话，事件流落 Barrel 为节点记录，断线重连无丢帧
  - 验证：真实会话端到端 + vitest 补帧用例
  - 文件：`subscriber.ts` + `tests/moventum/subscriber.test.ts`（2 文件，M）
  - 依赖：T7

### Phase 4：Regulator + Strike + Case

- [ ] **T9 · nornpass 门禁**：`regulator/gate.ts`（§4.5 契约），writeFile 写前拦截
  - 验收：secret-lock 场景越权写出被真实拦截且 finding 可定位；gate 异常时 fail-closed 拒绝
  - 验证：vitest 用例（pass/block/fail-closed 三态）+ 一次真实 dogfood 场景
  - 文件：`gate.ts` + `tests/moventum/gate.test.ts`（2 文件，S）
  - 依赖：T4
- [ ] **T10 · Strike + Case**：`strike/events.ts` 进程内 sink + flush；宿主集成适配（当宿主为 MistCode 时登记打包清单）
  - 验收：四类 StrikeEvent 产出可观测（日志文件）；出包含 Moventum 模块，验证 `npm run build` + installer 冒烟
  - 验证：vitest sink 用例 + build + installer 安装启动冒烟
  - 文件：`strike/events.ts` + `tests/moventum/strike.test.ts` + `package.json`（版本 bump）（3 文件，M）
  - 依赖：T5 T8

### Checkpoint

- **CP1（T1–T3 后）**：Barrel 建表 + Train 校验 + 状态机矩阵全绿
- **CP2（T4–T6 后）**：引擎端到端（成功/重试/waiting 恢复）全绿，可手动 kill 验证断点
- **CP3（T7–T8 后）**：真实 Agent 会话固化出可重放 trace，Tick 补帧无丢帧
- **CP4（T9–T10 后 · 总验收）**：门禁拦截有效、Strike 产出、宿主集成冒烟通过

## 六、风险与对策

| 风险 | 影响 | 对策 |
|------|------|------|
| 宿主事件词典漂移（适配器平台增删事件） | Tick 映射失效 | Tick 对未知事件走"记录但不断言"分支，映射表可扩展；契约单测锁核心 10 事件 |
| waiting 态 Electron 重启 | 恢复语义复杂 | Barrel 持久化 + T5 断点恢复单测覆盖；unknown 态兜底按 running 处理 |
| nornpass schema 变更 | 门禁契约破坏 | 只依赖 `run → RunResult`，不碰内部 schema（v1.0.0 冻结纪律） |
| fleet-console 代码位置未知 | Strike 落地受阻 | StrikeSink 接口先行（T10），HTTP sink 平台侧后接，引擎零改动 |
| 无 zod | 校验手写易漏 | T2 校验器 fail-closed + 三组强制用例（通过/悬空/环） |

## 七、开放问题

1. ~~**fleet-console 代码位置**（AgentForge 下未命中）~~ **已解决（2026-12-07）**：`AgentForge/fleet-console/` 已立独立仓库（零依赖 node http 接收端，`POST /api/strike` + `GET /api/events`，契约即 StrikeEvent 五类）；Moventum `httpSink` 已实装对接。
2. **域名/组织 T+0**：按 `MOVENTUM-OPEN-IDENTITY-PLAN.md` 执行（组织 + moventum.dev + npm 锁名）。
3. **UI 落点**：`AutomationPage.tsx` 已存在，Tick 订阅状态（如"本会话已固化为工作流 X"）是否进该页留作 Phase 5 讨论，不阻塞 MVP。

## 八、MVP 完成定义

- [ ] `src/moventum/` 七模块目录齐全，Train/Escapement/Tick/Barrel/Regulator/Strike 各有类型与单测
- [ ] 真实宿主会话固化为可重放工作流（可选增强：经 dewpoint 适配器；核心验收用 fake 事件源 + CLI 完成）
- [ ] HITL 审批点正确暂停（waiting）/恢复（running），kill 进程可断点恢复
- [ ] nornpass 门禁拦截越权写出，finding 可定位
- [ ] Strike 四类事件产出可观测；fleet-console 接口（预定义）可对接
- [ ] `vitest run src/moventum` / `tsc --noEmit` / `npm run build` 全绿，preflight 0 BLOCK
- [ ] 宿主集成安装包冒烟通过（当宿主为 MistCode 时：NSIS 出包）
- [ ] WORKFLOW-MVP.md 标记为归档，本计划书为唯一事实源