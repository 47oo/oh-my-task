---
status: accepted
---

# 采用 Node 内置 node:sqlite 作为可配置路径主库

`oh-my-task` 使用 Node 22+ 原生内置的 `node:sqlite` 将任务、父子关系、不可变跟进时间线、项目与人员名录存储在单文件 SQLite 数据库中，默认位于 `$DSH_HOME/storage/oh-my-task/`，并允许用户在插件设置或 `cordis.yml` 中指定自定义目录；跨工具阅读与分享通过内置的一键导出 Markdown 汇总与 JSON 快照满足。选择 `node:sqlite` 既获得了事务一致性与多维组合查询（按今日队列、按人、按项目、按逾期与时间线历史）的可靠性，又避免外部插件安装时编译原生 C++ 扩展（如 `better-sqlite3`）。

## Considered Options

- **纯 Markdown + YAML Frontmatter 文件库（类似 `oh-my-knowledge`）**：适合长文知识库与 Git 协作，但难以可靠承载父子关系、不可变 Check-in 时间线、人员合并外键归并、精确时刻提醒扫描以及频繁的状态变更。
- **结构化 JSON / JSONL 文件组**：对 Git 与网盘同步更友好，但随跟进记录增长后的全量读写、局部更新锁与复合筛选维护成本更高。
- **复用 DSH 宿主 `ctx.storageDomain`**：强耦合宿主存储后端路由，无法自由提供用户指定的自定义存储目录与独立关系型查询能力。

## Consequences

- 构建产物 `lib/index.js` 保持纯 ESM 零原生依赖，可直接通过 GitHub URL 或 `.tgz` 安装到 DSH Web 与 Desktop。
- 需在插件设置页与文档中明确提示：不要将正在运行的 SQLite 活库目录直接置于多端并发写入的网盘同步文件夹中，多机迁移或共享应使用 JSON 备份或 Markdown 导出。
- 数据库 Schema 须采用单调递增版本号并做向前兼容迁移管理。
