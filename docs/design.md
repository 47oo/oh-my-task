# oh-my-task 技术架构与实施设计

> 面向 DeepSeek Harness（DSH）的独立外部任务交办与跟进插件。面向单人管理者/交办人视角，以「下一步行动、当前行动人、下次跟进时间」三要素为硬性不变量，提供本地 SQLite 持久台账、Web/Desktop 独立工作台、分层提醒与 AI 跟进助理。

## 1. 领域模型与权威文档

- 领域词汇表：[CONTEXT.md](../CONTEXT.md)
- 架构决策记录：
  - [ADR-0001：叶子任务强制三要素不变量与待澄清/父任务边界](adr/0001-leaf-task-triad-and-parent-aggregation.md)
  - [ADR-0002：采用 Node 内置 node:sqlite 作为可配置路径主库](adr/0002-builtin-sqlite-storage-with-configurable-path.md)
  - [ADR-0003：外部 IM 协同复用 DSH 连接器经 AI 确认代发](adr/0003-reuse-dsh-im-connectors-via-ai-confirmation.md)

## 2. 系统总体架构

```mermaid
flowchart TB
  subgraph Client["Browser / Electron Client (./client)"]
    SB["Sidebar Entry + Live Badge\nsidebar.panellist + sidebar.panellist.trailing"]
    Page["Task Workspace Page (main: oh-my-task)"]
    Queue["Today Follow-up Queue\n(Clarify / Overdue / Due Today)"]
    ByPerson["By-Person Alignment View"]
    Projects["Projects & All Tasks View"]
    People["People Registry (Merge / Archive)"]
    Archive["Completed & Cancelled Archive"]
    SideAI["Right Collapsible AI Assistant\n(origin: side, default preset)"]
    ToolCard["Chat Tool Card\n(Task Summary + Open + Undo)"]
    CfgPanel["Plugin Config Panel\n(plugins.bundle.config)"]
    Page --> Queue
    Page --> ByPerson
    Page --> Projects
    Page --> People
    Page --> Archive
    Page --> SideAI
  end

  subgraph Transport["Authenticated Transport"]
    RPC["POST /api/oh-my-task/rpc\n(+ connection.rpc fallback)"]
    SSE["GET /api/oh-my-task/events\n(Live tasks, badge, reminder events)"]
    EXP["GET /api/oh-my-task/export\n(Markdown / JSON download)"]
  end

  subgraph Host["DSH Node Host (./index)"]
    Service["TaskDomainService\nTriad Gate, Check-in, Parent Rollup, Recurrence"]
    Store["TaskSqliteStore\nnode:sqlite (WAL + PRAGMA user_version)"]
    Undo["TaskUndoStore\nSnapshot Undo Log for AI/UI Revert"]
    Settings["TaskSettingsStore\nLive Config (storageDir, mainChatTools, reminders)"]
    Sched["ReminderScheduler\nDue Scan + Daily Notice + Optional AI Briefing"]
    Tools["Task AI Tools\nMain Chat Global + Side Assistant + Approval Gate"]
    SideSess["TaskAiSessionService\nIsolated Side Session + Briefing Delivery"]
    DB[("tasks.sqlite\n$DSH_HOME/storage/oh-my-task/ or custom dir")]
  end

  Client --> RPC
  Client --> SSE
  Client --> EXP
  RPC --> Service
  RPC --> Undo
  RPC --> Settings
  RPC --> SideSess
  EXP --> Service
  Tools --> Service
  Tools --> Undo
  Sched --> Service
  Sched --> SideSess
  Sched --> SSE
  Service --> Store
  Store --> DB
```

## 3. SQLite 持久化设计（`PRAGMA user_version = 1`）

数据库文件默认存于 `$DSH_HOME/storage/oh-my-task/tasks.sqlite`，允许在插件设置或 `cordis.yml` 中配置 `storageDir` 覆盖目录。所有写操作在单事务中完成，开启 `PRAGMA foreign_keys = ON` 与 `PRAGMA journal_mode = WAL`。

### 3.1 核心表结构

- `projects`：`id`, `name`（唯一不区分大小写）, `description`, `color`, `archived`, `created_at`, `updated_at`
- `people`：`id`（内置固定 `person_self` 表示「我自己」）, `is_self`, `name`, `aliases_json`, `team`, `role`, `im_channel`, `im_handle`, `notes`, `archived`, `created_at`, `updated_at`
- `tasks`：
  - 基础：`id`, `project_id`, `parent_id`（最多 2 层，禁止给子任务再挂子任务）, `title`, `description`, `status`（`needs_clarification | tracking | blocked | on_hold | completed | cancelled`）
  - 三要素：`next_action`, `actor_id`, `follow_up_kind`（`date | datetime`）, `follow_up_date`（`YYYY-MM-DD`）, `follow_up_at`（精确时刻的 epoch ms 或 date 结束参考值）
  - 责任与时间：`owner_id`（可选，展示与查询时未填回退到 `actor_id`）, `deadline_date`（可选 `YYYY-MM-DD`）, `priority`（`p0 | p1 | p2 | p3`）, `tags_json`, `source_channel`, `delegated_at`
  - 上下文与重复：`links_json`（URL / DSH Session / `kb://` 引用）, `recurrence_kind`（`none | daily | weekdays | weekly | monthly`）, `recurrence_series_id`
  - 审计：`created_at`, `updated_at`, `completed_at`, `cancelled_at`
- `checkins`（不可变追加时间线）：
  - `id`, `task_id`, `created_at`, `summary`, `source`（`manual | ai | im_sent | system`）
  - `before_snapshot_json`, `after_snapshot_json`（完整记录三要素与状态变更前后快照）
- `undo_entries`：
  - `id`, `op`, `summary`, `task_ids_json`, `before_state_json`, `created_at`, `reverted_at`（保留最近 200 条）
- `reminder_marks`：
  - `mark_key`（如 `exact:<taskId>:<followUpAt>`、`daily_notice:<YYYY-MM-DD>`、`daily_briefing:<YYYY-MM-DD>`）, `fired_at`（防止重启或重复扫描重复弹窗/重复触发简报）

## 4. 关键领域规则与不变量

1. **叶子任务三要素硬门禁**：
   - 判定「是否有未完成子任务」：`hasActiveChildren = COUNT(children WHERE status NOT IN ('completed', 'cancelled')) > 0`。
   - 凡 `status IN ('tracking', 'blocked', 'on_hold')` 且 `!hasActiveChildren` 的任务，写入前必须校验 `next_action.trim() !== ''`、`actor_id` 指向有效存在人员、且 `follow_up_kind + follow_up_date (+ follow_up_at for datetime)` 合法。
   - 仅 `status === 'needs_clarification'` 允许三要素为空或部分填写。
2. **父任务聚合与末子任务终结衔接**：
   - 当 `hasActiveChildren` 为真时，读取视图自动计算 `effectiveFollowUp`（所有活跃子任务中最早的下次跟进时间）、`childProgress`（已完成/活跃/总数）与 `involvedActors`。
   - 当把某父任务下最后一条未完成子任务更新为 `completed` 或 `cancelled` 时：
     - 若父任务自身处于正式跟进态，服务支持调用方显式传入 `parentResolution`：`'complete'`（直接关闭父任务）、`'triad'`（写入指定验收三要素）或省略/默认 `'default_accept'`（写入「确认整体验收并关闭 / 我自己 / 今日」，并追加一条系统 Check-in 说明全部子任务已终结）。
     - 若未传 `parentResolution` 且处于 UI 交互，前端弹出确认模态框让用户直接二选一。
3. **到期与逾期判定**：
   - 全部按宿主机本地时区计算今日 `YYYY-MM-DD`。
   - `follow_up_kind === 'date'`：`follow_up_date === today` 为「今日到期」，`follow_up_date < today`（即次日 `00:00` 起）为「已逾期」。
   - `follow_up_kind === 'datetime'`：`follow_up_at <= now` 即为「已逾期」；`follow_up_at > now` 且本地日期等于 `today` 为「今日到期」。
   - 快捷顺延提供：`明天`、`下个工作日`（周一至周五）、`下周一`、`自定义`。
4. **周期重复任务**：
   - 仅 `parent_id === null` 且无子任务的独立任务允许设置 `recurrence_kind !== 'none'`。
   - 当期任务标记为 `completed` 时，以原定 `follow_up_date`（及 `datetime` 时刻）为锚点循环步进（`daily` +1 天、`weekdays` 跳周末、`weekly` +7 天、`monthly` 同日夹紧月末），直到得到严格晚于今天（或晚于当前时刻）的最近一期，创建新任务并沿用标题、项目、下一步、行动人、总负责人、优先级、标签、来源渠道、上下文链接与重复规则。
   - 标记为 `cancelled` 终止系列，不生成下期。
5. **人员合并与归档**：
   - 合并 `sourcePersonId -> targetPersonId` 在单事务内迁移所有任务的 `actor_id`、`owner_id`，并把 `source` 的姓名与别名并入 `target.aliases`，保留不可变 `checkins` 原始快照并在人员表中移除被合并记录（禁止合并「我自己」为被删源）。
   - 归档人员将其 `archived = 1`，从新建/修改默认候选列表隐藏，但历史任务与时间线完整保留。

## 5. AI 工具与安全边界

| 工具名 | 权限级别 | 作用 |
| --- | --- | --- |
| `task_query` | 只读 | 按视图（今日跟进队列/待澄清/逾期/按人/按项目/归档/搜索）分页查询任务与计数 |
| `task_detail` | 只读 | 读取单条任务详情、子任务列表、父任务摘要与完整跟进时间线 |
| `task_people` | 只读 | 查询人员名录（含 IM 线索、所属团队与各自名下未完成/逾期任务统计） |
| `task_briefing` | 只读 | 生成结构化今日跟进简报（待澄清、已逾期、今日到期、截止临期风险、按人汇总） |
| `task_create` | 直接写 + 可撤销 | 创建独立任务或子任务（缺三要素且显式指定 `needs_clarification` 入收集箱，否则严格校验三要素） |
| `task_checkin` | 直接写 + 可撤销 | 记录跟进进展并同步刷新三要素或更新状态/完结任务 |
| `task_update` | 直接写 + 可撤销 | 更新任务元信息（标题、项目、总负责人、优先级、标签、截止时间、链接、重复规则等） |
| `task_complete` | 直接写 + 可撤销 | 完成或取消单条任务（支持周期自动生成下期与末子任务父任务衔接） |
| `task_delete` | DSH 确认审批 + 可撤销 | 删除任务（若含子任务可指定级联删除或先提升子任务），必须通过 `ctx.approval` 一次性审批 |
| `task_batch_update` | DSH 确认审批 + 可撤销 | 批量变更/取消/改期多条任务，必须通过 `ctx.approval` 一次性审批 |

- **主对话全局注入**：默认对主对话开放（通过 `settings.mainChatToolsEnabled` 可实时开关，关闭时对非任务侧栏 Agent 使用 `agent.ctx.tools.restrict({ deny })` 隐藏以省 schema token）。
- **右侧专属 AI 侧栏**：采用 `origin: 'side'` 隔离会话并挂载 DSH 默认 Agent 预设，自动继承宿主已安装的 `oh-my-knowledge` 工具与飞书/企微/钉钉连接器；同时清除 `sidechat:policy` 只读限制。

## 6. 分层提醒与每日简报

- **左侧栏角标**：注册 `sidebar.panellist.trailing`，通过 SSE 实时同步 `overdue + dueToday + needsClarification` 总数。
- **提醒扫描器（`ReminderScheduler`）**：每 30 秒检查一次（支持配置扫描间隔）：
  - 精确时刻任务到点触发 `reminder/due` SSE 事件（去重记录于 `reminder_marks`），前端展示页内通知并在获得权限时触发浏览器/Electron 桌面 `Notification`。
  - 每日固定提醒时刻（默认 `09:00`，可配置）在当日存在待处理项时触发一次 `reminder/daily-summary` 通知。
  - 若用户在插件设置中开启「每日 AI 跟进简报」（默认关闭，可配时间如 `09:00`），到点时向工作台专属 AI 侧栏会话自动投递简报生成提示并触发通知（严格通过 `reminder_marks` 去重，绝不自动对外发 IM）。

## 7. 扩展点与目录布局

参照 `oh-my-knowledge` 双面打包规范（Host `tsconfig.host.json` + Client `tsconfig.client.json`，`tsdown` 打包 Git 追踪的 `lib/index.js` 与 `lib/client.js`），完整支持通过 GitHub URL、`link:` 本地调试与 `.tgz` 安装到 DSH Web 与 Desktop。
