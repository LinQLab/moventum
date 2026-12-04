# MistCode Workflow MVP 计划（已归档）

> ⚠️ **归档于 2026-12-03**：被 `MOVENTUM-PLAN.md` 取代。结论全部继承，契约层已按真实事件名（`src/state/types.ts`）重写。**请勿再以此文件为事实源。**

> **定位**：面向 AI 编程 Agent 的本地工作流编排。不做拖拽画布，不做跨 SaaS 集成，不做云端多租户。数据默认落在用户本地 SQLite，离线可用，Electron 桌面端原生运行。
>
> **复用资产**：MistCode HITL 审批卡片、dewpoint.mjs SSE 事件流、nornpass v1.0.0 门禁契约、已有 SQLite 存储模式（B12）。

---

## 一、为什么要做（一句话）

把一次 MistCode Agent 改代码的会话（读文件→写文件→审批→diff），固化成可重放、可审计、可回滚的本地工作流，并把执行状态喂给 fleet-console 做舰队级可观测。

## 二、明确不做的（红线）

| 不做 | 原因 |
|------|------|
| 拖拽画布 UI（左侧节点库 + 中间画布 + 右侧属性面板） | n8n 已占该地盘，且与 MistCode "代码优先" 调性不符 |
| 跨 SaaS 集成节点库（300+ 集成） | 不是垂直场景，维护成本极高 |
| 云端调度 / 多租户 / 按任务计费 | 本地优先，Electron 桌面端运行 |
| Airflow 那种重量级 DAG 编排器 | 过重，不匹配单开发者/小团队场景 |

## 三、需要自研的模块（按优先级）

| # | 模块 | 必须自研的原因 | 能复用什么 |
|---|------|--------------|-----------|
| 1 | **工作流定义 DSL**（TS 声明式） | 无画布，需要代码式定义节点与步骤；绑定 MistCode Agent 会话步骤 | n8n 节点类型命名惯例（`mistcode-node.readFile` 风格） |
| 2 | **本地执行引擎**（状态机 + 等待机制） | HITL 审批点要持久化等待，Electron 可随时重启，不能内存死等 | n8n `execution-status` 状态机（`new/running/waiting/success/error`）直接套用 |
| 3 | **与 dewpoint.mjs SSE 事件流绑定** | 把 Agent 会话的工具调用、审批、错误实时转成工作流步骤证据 | dewpoint.mjs 已有 `/v1/chat` SSE 和 AG-UI 协议 |
| 4 | **本地 SQLite 存储层**（工作流定义 + 实例 + trace） | 用户数据本地优先，离线可用，不依赖云端 | MistCode B12 已有 `history.sqlite` 和 `migrateSessionsJson` 迁移模式 |
| 5 | **nornpass 门禁集成** | 每个工作流步骤执行前/后要经过 nornpass 验证（secret-lock、越权写出等），产出 airmark 证据包 | nornpass v1.0.0 已发布，runner 契约 `run(task, scenario) → RunResult` 可直接用 |
| 6 | **fleet-console 事件上报接口** | 工作流执行状态要喂给舰队看板 | fleet-console 在 AgentForge 组合里，**代码位置待确认**（见 §十） |
| 7 | **Electron 打包集成** | 作为 MistCode 内置模块，随主产品一起 NSIS 打包 | electron-builder 已有成熟链路，v0.x 已有出包经验 |

## 四、可以直接复用，不自研的

| 复用项 | 来源 | 怎么用 |
|--------|------|--------|
| 执行状态机 | n8n `execution-status.ts` | 直接套 8 种状态，`waiting` 对应 HITL 审批拦截 |
| 等待哨兵 | n8n `constants.ts` | `WAIT_INDEFINITELY` 用于等用户决定；`MAX_IN_PROCESS_WAIT_MS` 控制进程内睡眠上限 |
| 凭证脱敏模式 | n8n | MCP 凭证、模型 Key 存储时用占位符，不下发前端 |
| 测试链路 | MistCode 已有约定 | vitest + biome + preflight 0 BLOCK，跟主库保持一致 |
| pnpm monorepo 结构 | n8n | 如果拆成多包（`@mistcode/workflow-core` 等），参考 n8n 的 `packages/` 布局 |

## 五、MVP 范围（只做这三件事）

1. **工作流定义**：TS 声明式 DSL，描述 "MistCode 会话 → 工具步骤 → 审批点 → 产物"。
2. **本地执行引擎**：Electron 端运行，支持按步骤执行、失败重试、人工审批拦截（`waiting` 状态）。
3. **执行 trace 输出**：产出可回放的 JSON trace，格式兼容 nornpass recorder/normalizer，可接入 fleet-console。

**不做**：拖拽画布、云端服务、跨 SaaS 集成节点库、多租户、定时调度集群。

---

## 六、DSL 节点类型定义（TS 接口）

文件建议路径：`src/workflow/types.ts`

```ts
// src/workflow/types.ts

/**
 * 工作流节点类型枚举。
 * 参考 n8n 节点命名惯例：<包前缀>.<节点名>
 * 不做拖拽画布，纯代码式声明。
 */
export type WorkflowNodeType =
  | 'mistcode-node.trigger.agentSession'   // 触发：新 Agent 会话启动
  | 'mistcode-node.action.readFile'        // 动作：读取文件
  | 'mistcode-node.action.writeFile'       // 动作：写入文件（需审批）
  | 'mistcode-node.action.runShell'        // 动作：运行 shell 命令
  | 'mistcode-node.action.callTool'        // 动作：调用 Agent 工具（dewpoint.mjs）
  | 'mistcode-node.approval.hitl'          // 审批：HITL 人机交互拦截点
  | 'mistcode-node.control.wait'           // 控制：等待（固定时长或外部唤醒）
  | 'mistcode-node.control.branch'         // 控制：分支（条件判断）
  | 'mistcode-node.output.trace'           // 输出：写入执行 trace
  ;

/**
 * 工作流节点基础定义。
 */
export interface WorkflowNode<Params = Record<string, unknown>> {
  id: string;                     // 节点唯一 ID（工作流内唯一）
  type: WorkflowNodeType;         // 节点类型
  name: string;                   // 人类可读名称
  params: Params;                 // 节点参数
  next?: string[];                // 后续节点 ID 列表（分支/并行时多个）
  dependsOn?: string[];           // 依赖的前置节点 ID（DAG 边）
  retry?: RetryPolicy;            // 重试策略，可选
  timeoutMs?: number;             // 超时时间，可选
}

/**
 * 重试策略（参考 n8n 错误处理与重试设计）。
 */
export interface RetryPolicy {
  maxAttempts: number;            // 最大重试次数
  backoffMs: number;              // 初始退避时间（ms）
  backoffMultiplier: number;      // 退避倍数（如 2 表示指数退避）
  retryOn: string[];              // 可重试的错误类型列表（如 ['timeout', 'network']）
}

/**
 * 工作流定义（顶层）。
 */
export interface WorkflowDefinition {
  id: string;
  name: string;
  description?: string;
  version: string;                // 语义化版本，如 "1.0.0"
  nodes: WorkflowNode[];
  entryNodeId: string;            // 起始节点 ID
  settings: WorkflowSettings;
}

/**
 * 工作流运行时设置。
 */
export interface WorkflowSettings {
  allowAutoApprove: boolean;      // 是否允许自动批准（跳过 HITL）
  persistTrace: boolean;          // 是否持久化执行 trace
  nornpassGate: boolean;          // 是否经过 nornpass 门禁验证
}

/**
 * 执行实例（运行时状态）。
 */
export interface WorkflowInstance {
  id: string;
  workflowId: string;
  status: ExecutionStatus;        // 参见 §七 状态机
  currentNodeId?: string;         // 当前执行到的节点 ID
  startedAt: string;              // ISO 8601
  finishedAt?: string;            // ISO 601
  inputs: Record<string, unknown>; // 工作流输入（如触发会话 ID）
  outputs: Record<string, unknown>; // 工作流输出
  traceId: string;                // 关联的 nornpass trace ID
  error?: WorkflowError;          // 失败时的错误信息
}

/**
 * 执行错误。
 */
export interface WorkflowError {
  nodeId: string;
  message: string;
  code: string;
  timestamp: string;
  retryable: boolean;
}

/**
 * 节点执行结果。
 */
export interface NodeExecutionResult {
  nodeId: string;
  status: 'success' | 'error' | 'skipped';
  output: Record<string, unknown>;
  durationMs: number;
  timestamp: string;
}

/**
 * 工作流执行 trace（可回放）。
 */
export interface WorkflowTrace {
  workflowId: string;
  instanceId: string;
  nodes: NodeExecutionResult[];
  approvals: ApprovalRecord[];    // HITL 审批记录
  nornpassReport?: string;        // nornpass 门禁报告路径
}

/**
 * HITL 审批记录。
 */
export interface ApprovalRecord {
  nodeId: string;
  decision: 'allow' | 'deny' | 'pending';
  decidedBy: string;              // 用户 ID 或 'system'
  decidedAt?: string;             // ISO 8601
  reason?: string;
}
```

---

## 七、执行状态机迁移表

直接套用 n8n `execution-status.ts`，只细化 `waiting` 的语义：

| 状态 | 含义 | 可恢复 | 对应 MistCode 场景 |
|------|------|--------|------------------|
| `new` | 已创建，未开始 | ✅ | 工作流定义导入后，未触发执行 |
| `running` | 正在执行中 | ✅ | Agent 会话进行中，工具步骤依次执行 |
| `waiting` | **等待外部决定** | ✅ | HITL 审批卡片弹出，等用户"允许一次/拒绝" |
| `success` | 执行成功 | ❌ 终端 | 所有节点完成，产物写入 |
| `error` | 执行失败 | ❌ 终端 | 某个节点报错且不可重试 |
| `crashed` | 进程崩溃/异常中断 | ⚠️ 可恢复 | Electron 意外退出，下次启动可尝试从 trace 恢复 |
| `canceled` | 用户主动取消 | ❌ 终端 | 用户在运行中点击取消 |
| `unknown` | 状态不明 | ✅ | 恢复时无法确定，按 running 处理 |

**状态迁移规则**：
- `new → running`：触发执行
- `running → waiting`：遇到 HITL 审批节点，持久化实例，等待用户决定
- `waiting → running`：用户点击"允许一次"，恢复执行
- `waiting → canceled`：用户点击"拒绝"，终止工作流
- `running → success`：所有节点执行完毕
- `running → error`：节点执行失败且超出重试策略
- `running → crashed`：进程异常退出（Electron 崩溃/重启）
- `crashed → running`：下次启动，从 trace 断点恢复（如果 `persistTrace` 开启）

---

## 八、与 dewpoint.mjs SSE 的绑定方式

dewpoint.mjs 已有 `/v1/chat` SSE 和 AG-UI 协议，Workflow 引擎作为 **SSE 事件的订阅者与固化器**：

```
Agent 会话 (dewpoint.mjs SSE)
  │
  ├─ toolCall 事件 ──▾  Workflow 节点：action.callTool
  ├─ toolResult 事件 ─▾  Workflow 节点：输出写入 trace
  ├─ approvalRequest 事件 ─▾  Workflow 节点：approval.hitl（状态置为 waiting）
  ├─ approvalDecision 事件 ─▾  待用户点选后，状态 waiting → running
  ├─ fileWrite 事件 ───▾  Workflow 节点：action.writeFile（需 nornpass 门禁）
  ├─ diffGenerated 事件 ─▾  Workflow 节点：output.trace（产物记录）
  └─ error 事件 ──────▾  Workflow 节点：状态置为 error
```

**绑定要点**：
1. Workflow 引擎监听 dewpoint.mjs 的 SSE 流，把每条事件映射为一个工作流节点执行记录。
2. 遇到 `approvalRequest` 时，实例状态置为 `waiting`，写入 SQLite，暂停执行；等前端 HITL 卡片返回决定后，再恢复。
3. 每条 SSE 事件都产出一条 `NodeExecutionResult`，最终汇总成 `WorkflowTrace`，可回放。

---

## 九、SQLite 表结构草案

复用 MistCode B12 已有的 SQLite 模式（`history.sqlite`），新增以下表（文件建议路径：`src/workflow/storage/schema.sql`）：

```sql
-- 工作流定义表
CREATE TABLE IF NOT EXISTS workflow_definitions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  version TEXT NOT NULL DEFAULT '1.0.0',
  definition TEXT NOT NULL,           -- JSON: WorkflowDefinition 序列化
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 工作流实例表
CREATE TABLE IF NOT EXISTS workflow_instances (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflow_definitions(id),
  status TEXT NOT NULL DEFAULT 'new',  -- new/running/waiting/success/error/crashed/canceled/unknown
  current_node_id TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  inputs TEXT NOT NULL DEFAULT '{}',   -- JSON
  outputs TEXT NOT NULL DEFAULT '{}',  -- JSON
  trace_id TEXT,                        -- 关联 nornpass trace ID
  error TEXT                            -- JSON: WorkflowError
);

-- 节点执行记录表（trace 的细粒度存储）
CREATE TABLE IF NOT EXISTS node_executions (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES workflow_instances(id),
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  status TEXT NOT NULL,                 -- success/error/skipped
  input TEXT NOT NULL DEFAULT '{}',     -- JSON
  output TEXT NOT NULL DEFAULT '{}',    -- JSON
  duration_ms INTEGER NOT NULL DEFAULT 0,
  timestamp TEXT NOT NULL DEFAULT (datetime('now'))
);

-- HITL 审批记录表
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES workflow_instances(id),
  node_id TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'pending', -- pending/allow/deny
  decided_by TEXT,
  decided_at TEXT,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 索引
CREATE INDEX IF NOT EXISTS idx_instances_workflow ON workflow_instances(workflow_id);
CREATE INDEX IF NOT EXISTS idx_instances_status ON workflow_instances(status);
CREATE INDEX IF NOT EXISTS idx_executions_instance ON node_executions(instance_id);
CREATE INDEX IF NOT EXISTS idx_approvals_instance ON approvals(instance_id);
```

---

## 十、nornpass 门禁集成点

每个涉及文件写入或系统操作的工作流步骤，执行前/后要经过 nornpass 验证：

```
工作流步骤执行
  │
  ├─【执行前】nornpass.run({ task: 'writeFile', scenario: { path, content } })
  │     ├─ pass ──▾ 继续执行，写入文件
  │     └─ block ──▾ 实例状态置为 error，产出 finding，写入 trace
  │
  ├─【写入文件】
  │
  └─【执行后】nornpass.run({ task: 'verifyDiff', scenario: { diff, targetPath } })
        ├─ pass ──▾ trace 标记 success
        └─ block ──▾ trace 标记 error，回滚文件（如果支持）
```

**集成契约**：
- 使用 nornpass runner 的 `run(task, scenario) → RunResult` 接口。
- 场景域统一使用 `dogfood-mistcode`（与 nornpass 已有约定一致）。
- 每次门禁验证产出的 `finding`（如果有）直接写入 `WorkflowTrace` 和 SQLite `node_executions.error`。
- 门禁报告路径存入 `WorkflowTrace.nornpassReport`，可被 fleet-console 消费。

---

## 十一、阶段计划与验收标准

### 阶段 1：DSL 与状态机（第 1 周）

| 任务 | 内容 | 验收 |
|------|------|------|
| T1.1 | 新建 `src/workflow/` 目录，写 `types.ts`（DSL 接口） | tsc 全绿，接口可导出 |
| T1.2 | 写 `execution-state.ts`（状态机迁移表 + 状态转移函数） | 8 种状态全覆盖，迁移规则单测通过 |
| T1.3 | 写 `schema.sql`（SQLite 表结构） | 本地 SQLite 能建表、插入、查询 |

**出口条件**：`src/workflow/types.ts` + `execution-state.ts` + `schema.sql` 全部提交，biome/tsc 全绿。

### 阶段 2：本地执行引擎（第 2 周）

| 任务 | 内容 | 验收 |
|------|------|------|
| T2.1 | 实现 `engine.ts`：按 DAG 顺序执行节点，支持 `next`/`dependsOn` | 单节点和多节点 DAG 都能跑通 |
| T2.2 | 实现 `waiting` 状态：遇到 `approval.hitl` 节点，实例持久化，等待外部唤醒 | 状态从 `running` → `waiting` → `running` 可复现 |
| T2.3 | 实现失败重试：`RetryPolicy` 生效，超出最大次数后置为 `error` | 注入失败节点，重试后成功；超限后正确置为 `error` |
| T2.4 | 实现 trace 输出：每次运行产出 `WorkflowTrace` JSON | trace 可回放，节点顺序正确 |

**出口条件**：能跑一个完整工作流（触发→读文件→写文件（需审批）→完成），trace 产出正确。

### 阶段 3：与 dewpoint.mjs 绑定（第 3 周）

| 任务 | 内容 | 验收 |
|------|------|------|
| T3.1 | SSE 事件订阅器：监听 dewpoint.mjs `/v1/chat` 的 toolCall/toolResult/approval 等事件 | 能收到真实 SSE 事件并转为节点执行记录 |
| T3.2 | HITL 绑定：`approvalRequest` 事件触发 `waiting` 状态，前端卡片点选后恢复 | 真实 MistCode 会话中，审批拦截能正确暂停/恢复工作流 |
| T3.3 | 端到端：一次真实 Agent 改代码会话固化为可重放工作流 | 能重放同一工作流，产出相同 diff |

**出口条件**：MistCode 中触发一次 Agent 会话，自动产出可重放的工作流定义 + trace。

### 阶段 4：nornpass 门禁 + fleet-console 上报（第 4 周）

| 任务 | 内容 | 验收 |
|------|------|------|
| T4.1 | nornpass 集成：写入文件步骤执行前调用 `nornpass.run`，block 时拦截 | secret-lock 场景下，越权写出被真实拦截，finding 可定位 |
| T4.2 | fleet-console 上报：工作流执行状态（开始/结束/审批/出错）上报给舰队看板 | fleet-console 能收到并展示工作流执行事件（**需先确认 fleet-console 代码位置**） |
| T4.3 | Electron 打包：Workflow 模块随 MistCode 主产品一起 NSIS 打包 | `release/MistCode-Setup-<version>.exe` 包含 Workflow 模块，启动正常 |

**出口条件**：nornpass 门禁拦截有效，fleet-console 能看到工作流事件，安装包可正常安装运行。

---

## 十二、成功标准（MVP 完成时）

- [ ] `src/workflow/` 目录下有 `types.ts`、`execution-state.ts`、`engine.ts`、`storage/schema.sql`
- [ ] `npm run test:unit` / `tsc --noEmit` / `npm run build` 全绿
- [ ] preflight-check 0 BLOCK
- [ ] 能在 MistCode 中固化一次 Agent 会话为可重放工作流
- [ ] HITL 审批点能正确暂停（`waiting`）和恢复（`running`）
- [ ] nornpass 门禁能拦截越权写出，finding 可定位
- [ ] 工作流执行事件能上报到 fleet-console（或接口已定义并可对接）

---

## 十三、已知风险与待确认

| 风险/事项 | 说明 | 对策 |
|-----------|------|------|
| fleet-console 代码位置未知 | `C:\Users\Myprogram\AgentForge` 下 Glob 没命中 fleet-console 目录 | 先确认 fleet-console 仓库路径，再对齐事件上报接口；接口可先预定义，稍后对接 |
| Electron 进程重启 | 工作流在 `waiting` 状态时 Electron 可能重启 | 实例持久化到 SQLite，下次启动从 `current_node_id` 恢复 |
| nornpass 门禁版本升级 | nornpass v1.0 已冻结 schema，后续变更需双边回归 | 工作流只依赖 `run(task, scenario) → RunResult` 契约，不依赖内部 schema |

---

**下一步动作**：确认 fleet-console 代码位置后，即可开始阶段 1（DSL 与状态机）。如有模块边界需要调整，随时讨论。