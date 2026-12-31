# oh-my-task

English | [中文](README_zh.md)

Personal task delegation and follow-up ledger plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness). Built for single-manager workflows, `oh-my-task` enforces a strict **Follow-up Triad** — **Next Action**, **Current Actor** (whose ball it is), and **Next Follow-up Time** — on every active unfinished leaf task so nothing delegated ever silently stalls.

## Core features

- **Hard Follow-up Triad invariant**: Every unfinished leaf task in a tracked state (`Tracking`, `Blocked`, `On hold`) must specify a concrete next action, a current actor (`Myself` or a real colleague), and a next follow-up date or exact timestamp. Only the `Needs clarification` staging state exempts the triad while pinning items at the top of Today's Queue until triaged.
- **2-level parent/subtask rollup & acceptance gate**: Organize work by Projects and up to 2 levels of parent/subtasks. Parent tasks with unfinished subtasks aggregate the earliest follow-up time and progress automatically; when the last active subtask closes, the parent never silently auto-closes — you choose to close it or set an acceptance triad (AI/quick flows fall back to a Myself acceptance triad for today).
- **Mandatory Check-in timeline**: Every progress update appends an immutable Check-in entry capturing before/after triad snapshots and requires confirming or refreshing the triad whenever the task remains unfinished.
- **First-class People registry**: Built-in `Myself` identity plus automatic Person creation on assignment, optional aliases, team, role, and IM handle hints (`Feishu`, `WeCom`, `DingTalk`, `Email`). Supports merging duplicate people (preserving history) and archiving inactive people.
- **Schedule-anchored recurrence**: Standalone tasks support `Daily`, `Weekdays`, `Weekly`, and `Monthly` rules; completing a late recurring task still anchors the next occurrence to the original schedule, while cancelling stops the series.
- **Full Web & Desktop workspace + tiered reminders**:
  - Left sidebar entry with live `overdue + due today + needs clarification` badge count (`sidebar.panellist.trailing`).
  - Default **Today Queue** view plus **By Person** (with one-click copy alignment list & AI nudge drafting), **Projects & All**, **People**, and **Archive** views.
  - Exact-time & daily summary in-app/desktop notifications, plus optional scheduled daily AI follow-up briefings delivered to the collapsible right-hand AI assistant panel.
- **AI follow-up assistant & external DSH synergy**:
  - 10 model-facing `task_*` tools enabled globally in Main Chat by default (live-toggleable in plugin settings).
  - Single creates, check-ins, updates, and completions run immediately with undoable chat cards; deletions and batch updates require one-shot DSH approval.
  - Collapsible right-hand `origin: 'side'` AI assistant mounts the default DSH Agent preset, reusing installed `oh-my-knowledge` tools (`kb://` links) and Feishu/WeCom/DingTalk connectors (draft → human confirmation → send → Check-in writeback; never sends external IM messages automatically).
- **Zero-native-dependency SQLite storage + portable exports**: Uses Node 22+ built-in `node:sqlite` stored at `$DSH_HOME/storage/oh-my-task/tasks.sqlite` (or a custom configured directory), with one-click Markdown ledger and JSON backup exports.

## Installation

### Install from GitHub in DSH Desktop / CLI

`lib/index.js` and `lib/client.js` are tracked in Git so DSH can install directly:

```sh
dsh plugin --profile desktop add https://github.com/47oo/oh-my-task.git
```

### Local link mode (Web & Desktop development)

```sh
pnpm install
pnpm run build

dsh plugin --profile desktop add link:/absolute/path/to/oh-my-task
dsh plugin --profile web add link:/absolute/path/to/oh-my-task
```

### Standalone `.tgz` package

```sh
pnpm run build && pnpm pack
dsh plugin --profile desktop add /absolute/path/to/oh-my-task-0.1.0.tgz
```

## Configuration

Configurable via **Plugins → Tasks** (live without restart) or under `oh-my-task` in your profile `cordis.yml`:

| Field | Default | Description |
| --- | --- | --- |
| `storageDir` | `<DSH_HOME>/storage/oh-my-task` | Directory storing `tasks.sqlite`. Avoid placing a live SQLite database inside multi-device cloud-sync folders; use JSON/Markdown export to back up or share. |
| `mainChatToolsEnabled` | `true` | Expose `task_*` AI tools globally in Main Chat sessions by default. |
| `dailyReminderEnabled` | `true` | Send one daily summary notification when actionable tasks exist. |
| `dailyReminderTime` | `"09:00"` | Local `HH:mm` trigger time for the daily summary notification. |
| `dailyAiBriefingEnabled` | `false` | Automatically trigger a daily AI follow-up briefing in the Task AI assistant panel. |
| `dailyAiBriefingTime` | `"09:00"` | Local `HH:mm` trigger time for the optional automatic daily AI briefing. |
| `reminderPollSeconds` | `30` | Polling interval in seconds (`10`–`3600`) for exact-time and daily reminders. |

## Development

```sh
pnpm run typecheck     # Typecheck Host and Client compiler faces
pnpm run test          # Run unit, Host SQLite, reminder, and AI tool tests
pnpm run build         # Emit lib/types + bundle lib/index.js and lib/client.js
pnpm run test:bundle   # Smoke-test built Host ESM & Client __ModuleLoader__ bundles
```

- Domain glossary: [CONTEXT.md](CONTEXT.md)
- Architecture & schema: [docs/design.md](docs/design.md)
- Architectural decisions: [docs/adr/](docs/adr/)
