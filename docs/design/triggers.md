# 触发器设计稿（Triggers）

状态：设计稿，未实施。Phase 3 产出。
结论先行：**cron 先行（M-T1），webhook 次之（M-T2），file-watch 最后（M-T3）**；触发器作为「执行意图」写入 Barrel，由 `moventum serve` 常驻进程内的调度循环消费——不引入新的守护进程，不引入外部依赖（crontab / 计划任务都不碰）。

## 1. 问题

本地可信自动化没有自动触发就少半条命：用户必须手动 `moventum run` 或在 WebUI 点按钮。真正想要的是"每天 9 点跑备份流程 / 镜像目录一变就同步 / HTTP 回调进来就开跑"。Tick 层（`src/tick/`）当初就是给这个预留的位置。

## 2. 核心决策

### D-T1 常驻宿主 = `moventum serve`，不新开守护进程

- 调度循环挂在 serve 进程内（`setInterval` 驱动，周期 1s 粒度即可）。
- 理由：serve 已经是用户日常开着的 WebUI；单独守护进程会带来生命周期、端口、日志三套新问题。
- 代价：`moventum serve` 没开时触发器不跑——这是**有意为之**的语义（见 D-T3）。
- CLI 侧提供 `moventum triggers list/add/remove/enable/disable/pause`（暂停 N 小时）。

### D-T2 触发器是 Barrel 一等实体（表 `triggers`）

```sql
CREATE TABLE IF NOT EXISTS triggers (
  id            TEXT PRIMARY KEY,          -- trg-<ulid>
  kind          TEXT NOT NULL,             -- 'cron' | 'webhook' | 'file'
  workflow_id   TEXT NOT NULL REFERENCES workflow_definitions(id),
  spec          TEXT NOT NULL,             -- JSON: 各 kind 的参数（见下）
  enabled       INTEGER NOT NULL DEFAULT 1,
  inputs        TEXT,                      -- JSON: 触发时传给实例的 inputs
  created_at    TEXT NOT NULL,
  last_fired_at TEXT,
  next_due_at   TEXT                       -- cron 专用：预计算的下次触发时间
);
```

- 定义与实例解耦：触发器引用 workflow_id，定义更新后下次触发自动用新版（与 Run again 同语义）。
- spec JSON 按 kind：
  - cron：`{ "expr": "0 9 * * *", "tz": "Asia/Shanghai" }`
  - webhook：`{ "token": "<random-32hex>", "path": "/hook/<token>" }`（token 生成后不可读回，只显示一次）
  - file：`{ "paths": ["C:/data/in"], "glob": "*.csv", "debounceMs": 1500, "event": "add|change|all" }`

### D-T3 错过补跑（missed-run）语义：**记欠账，人决定**

- serve 没开导致 cron 错过：启动时对比 `next_due_at < now && enabled`，把错过的触发记成一条**欠账事件**（event kind `trigger.missed`，进 /api/events），**不自动补跑**。
- WebUI 欠账横幅列出 missed 触发器，一键「Run now」或「Dismiss」。
- 理由：本地自动化场景里"机器关了三天，回来后 30 个积压任务同时开跑"是灾难；自动补跑只对幂等流程安全，而 Trigger 层不知道流程是否幂等——**把决定权留给人**，与产品"危险步骤等人审批"主张一致。
- 未来可加 per-trigger 开关 `catchUp: "ask" | "skip" | "run"`，默认 ask。

### D-T4 webhook 安全边界：127.0.0.1 内不做匿名

- webhook 端点 = serve 现有 HTTP server 上的 `POST /hook/<token>`，token 必须（404 fail-closed，不回 401 以免探测）。
- 暴露到 LAN 是另一档安全模型（配对 token、来源审计），**明确不在本设计内**——与第一轮比选时"LAN 审批必须先过安全评审"同一条线。
- webhook 触发默认携带 body 作为实例 inputs（JSON body，Content-Type 校验），上限 1MB。

### D-T5 file-watch：轮询 stat，不用 fs.watch

- `fs.watch` 在 Windows 网络盘/OneDrive 目录上不可靠（recursive、事件丢失、句柄泄漏都是已知坑）。
- 调度循环每 tick 对 `paths` 做 `stat` 快照（mtime+size）， diff 出 add/change；debounce 合并抖动。
- 目录数量预期 < 50，性能无虞；每 tick 全量 stat 的成本可忽略。

### D-T6 触发产生的实例与手动实例同权

- 触发器创建实例走与 `/api/run` 完全相同的路径（validate → upsertDefinition 已在 → insertInstance），`inputs` 里带 `trigger: { id, kind, firedAt }` 便于流程内分支。
- HITL、取消、审计、重试等能力全部天然继承——触发器只是"谁按了启动键"的差异。

## 3. 调度循环（伪代码）

```
每 1s（serve 进程内）:
  if pausedAll: return                      // 全局暂停开关（UI 提供）
  for trg of enabledTriggers:
    switch trg.kind:
      cron:   if now >= nextDue(trg): fire(trg); recompute nextDue (tz-aware)
      file:   stat 快照 diff → 命中 glob 且过 debounce → fire(trg)
      webhook: 无循环职责（HTTP 端点直接 fire）
fire(trg):
  instance = runWorkflow(trg.workflow_id, trg.inputs + trigger 元数据)
  写 event: trigger.fired (进 /api/events)
  失败（validate/insert）写 event: trigger.error —— 永不静默
```

## 4. 分期

> 状态（2026-12-07）：**M-T1 已实装**（commit 4267062，`src/tempo/cron.ts` + `scheduler.ts`，
> 实测欠账语义与到点自动 fire 均验证通过）。注意一处与原设计的偏差：UI 触发器页
> （列表/开关/立即触发/欠账横幅）提前随 M-T1 一起交付了（原计划在 M-T2）。

| 期 | 内容 | 规模 | 状态 |
|----|------|------|------|
| M-T1 | triggers 表 + cron（tz-aware 解析器自带，~80 行）+ 调度循环 + CLI 四命令 + 欠账事件 | 2-3 天 | ✅ 已实装（4267062） |
| M-T2 | webhook 端点（token 鉴权、body→inputs、1MB 上限）+ UI 触发器页增补（webhook 类型） | 2 天 | 待做 |
| M-T3 | file-watch（stat diff + debounce）+ per-trigger catchUp 语义 | 1-2 天 | 待做 |

## 5. 明确不做（本轮）

- LAN / 公网暴露 webhook（安全模型未过评审）
- 事件管道外的消息队列、外部调度器依赖（crontab / Task Scheduler）
- 触发器级重试策略（实例失败后的重试沿用 Phase 2 的 retryFrom，人按）
