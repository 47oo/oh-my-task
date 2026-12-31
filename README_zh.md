# oh-my-task

[English](README.md) | 中文

面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的单人管理者任务交办与跟进台账插件。以「**下一步行动、当前行动人、下次跟进时间**」三要素为硬性不变量，确保每一项正式跟进中的未完成任务都有清晰推进方向、明确落责人与确定复查节点，彻底杜绝交办出去的任务悬空失联。

## 核心特性

- **叶子任务三要素硬约束**：所有处于正式跟进态（`跟进中` / `已阻塞` / `暂缓搁置`）的未完成叶子任务必须同时具备「下一步行动 + 当前行动人 + 下次跟进时间」，即使阻塞或搁置也不豁免复查日期；另设独立的 `待澄清` 暂存态承接会议/聊天中的快速录入，并持续在今日队列置顶与角标中提示补齐。
- **两层父子任务聚合与验收把关**：支持按项目归组及最多两层父子拆分。存在未完成子任务的父任务自动聚合最早跟进时间与完成进度；全部子任务终结时不自动关闭，弹窗让你选择「直接关闭父任务」或「填写验收三要素」（AI 或快捷关闭则自动落为面向「我自己」的当日验收三要素）。
- **不可变跟进记录闭环（Check-in）**：每次跟进追加一条不可变时间线记录（保留三要素与状态变更前后快照），只要任务未完结就必须同步确认或刷新三要素。
- **一等人员名录与按人对齐**：内置「我自己」身份，新建任务输入新人名自动建档，支持别名、团队、角色与飞书/企微/钉钉线索；支持合并重复人员（无缝归并任务与历史）与归档停用，禁止物理删除仍有历史引用的外部人员。
- **排期锚定型周期任务**：独立任务支持 `每日 / 工作日 / 每周 / 每月` 重复规则；逾期完成时按原定排期推进至最近一个未来周期（例如周一完成上周五周报，下期仍排在本周五），标记 `已取消` 即终止系列。
- **完整 Web/Desktop 工作台与分层提醒**：
  - 左侧栏常驻实时角标（`已逾期 + 今日到期 + 待澄清` 总数）。
  - 默认首页为「今日跟进队列」，并列提供「按人汇总（一键复制对齐清单 / 让 AI 起草催办）」「项目与全部」「人员名录」「已完结归档」与右侧详情抽屉。
  - 精确时刻与每日固定时段页内/桌面通知，支持按需开启「每日 AI 跟进简报」自动投递至工作台右侧 AI 侧栏。
- **AI 跟进助理与 DSH 生态联动**：
  - 10 个 `task_*` 工具默认在主对话全局可用（可在 **插件 → 任务交办** 实时开关）。
  - 单条新增、跟进、修改与完结直接执行并展示带「一键撤销」的对话卡片；删除与批量变更必须经过 DSH 一次性确认审批。
  - 工作台右侧可折叠 `origin: 'side'` AI 侧栏挂载 DSH 默认 Agent 预设，天然复用已安装的 `oh-my-knowledge`（支持任务关联 `kb://` 引用）与飞书/企微/钉钉连接器——AI 起草催办并经你明确确认后代发，同时自动写回一条跟进记录（绝不静默自动对外发消息）。
- **零原生编译依赖 SQLite 存储与便携导出**：基于 Node 22+ 原生内置 `node:sqlite`，默认存于 `$DSH_HOME/storage/oh-my-task/tasks.sqlite` 并支持自定义存储目录，内置一键导出可读 Markdown 台账与结构化 JSON 备份。

## 在 DeepSeek Harness 中安装

### 方式一：通过 GitHub 直接安装

仓库直接追踪构建好的 `lib/index.js` 与 `lib/client.js`，可在 DSH Desktop **插件 → 添加插件** 中直接填写仓库地址或使用 CLI 安装：

```sh
dsh plugin --profile desktop add https://github.com/47oo/oh-my-task.git
```

### 方式二：本地链接模式（Web 与 Desktop 开发调试）

```sh
pnpm install
pnpm run build

dsh plugin --profile desktop add link:/absolute/path/to/oh-my-task
dsh plugin --profile web add link:/absolute/path/to/oh-my-task
```

### 方式三：打包 `.tgz` 分发安装

```sh
pnpm run build && pnpm pack
dsh plugin --profile desktop add /absolute/path/to/oh-my-task-0.1.0.tgz
```

## 配置项

可在 **插件 → 任务交办** 实时修改（无需重启），或在对应 profile 的 `cordis.yml` 中 `oh-my-task` 节点下配置：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `storageDir` | `<DSH_HOME>/storage/oh-my-task` | `tasks.sqlite` 所在目录。请勿将运行中的 SQLite 活库目录直接置于多端并发写入的网盘同步文件夹，多机共享或备份请使用导出 JSON / Markdown。 |
| `mainChatToolsEnabled` | `true` | 是否在主对话中默认全局注入 `task_*` AI 工具。 |
| `dailyReminderEnabled` | `true` | 每天在存在待处理项时是否触发一次汇总提醒。 |
| `dailyReminderTime` | `"09:00"` | 每日汇总提醒的本地时刻（`HH:mm`）。 |
| `dailyAiBriefingEnabled` | `false` | 是否开启每日定时在右侧 AI 侧栏自动生成跟进简报（默认关闭）。 |
| `dailyAiBriefingTime` | `"09:00"` | 每日自动 AI 简报的本地触发时刻（`HH:mm`）。 |
| `reminderPollSeconds` | `30` | 精确时刻到期与每日提醒的扫描间隔（`10`–`3600` 秒）。 |

## 开发与测试

```sh
pnpm run typecheck     # 校验 Host 与 Client 双编译面类型
pnpm run test          # 运行共享领域规则、SQLite、提醒与 AI 工具测试
pnpm run build         # 生成类型声明并打包 lib/index.js 与 lib/client.js
pnpm run test:bundle   # 校验构建后的 Host ESM 与 Client __ModuleLoader__ 产物
```

- 领域词汇表：[CONTEXT.md](CONTEXT.md)
- 技术架构设计：[docs/design.md](docs/design.md)
- 架构决策记录：[docs/adr/](docs/adr/)
