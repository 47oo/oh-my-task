import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { installTaskAgentBinding } from './agent/main-chat-binding.ts'
import { TaskAiSessionService } from './agent/task-session.ts'
import { Config, resolveTaskConfig, type ResolvedTaskConfig, type TaskPluginConfig } from './host/config.ts'
import { TaskError, TaskToolError } from './host/errors.ts'
import { TaskEventBus } from './host/events-stream.ts'
import { ReminderScheduler } from './host/reminder-scheduler.ts'
import { registerTaskHostTransport, type HostLifecycleGate } from './host/rpc.ts'
import { TaskSettingsStore } from './host/settings-store.ts'
import { TaskSqliteStore } from './host/sqlite-store.ts'
import { TaskDomainService } from './host/task-service.ts'

export { Config, TaskError, TaskToolError }
export type { ResolvedTaskConfig, TaskPluginConfig }

/** Stable Cordis plugin name. */
export const name = 'oh-my-task'

/**
 * Read the package version from `package.json` across both source and bundled runs.
 * @returns Package semver string, or `'0.0.0'` if unreadable.
 */
export function readPluginPackageVersion(): string {
  let raw: string
  try {
    raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  } catch (_readFailed) {
    return '0.0.0'
  }
  try {
    const parsed = JSON.parse(raw) as { readonly version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim() !== '') {
      return parsed.version.trim()
    }
  } catch (_invalidManifest) {
    return '0.0.0'
  }
  return '0.0.0'
}

const PLUGIN_VERSION = readPluginPackageVersion()

/**
 * Mount the `oh-my-task` Host Cordis plugin.
 * Initializes live settings, `node:sqlite` storage, core domain service, isolated AI side session,
 * model-facing `task_*` tools, tiered reminder scheduler, SSE event bus, and Fetch/RPC transport.
 * @param ctx - Cordis plugin context.
 * @param input - Validated plugin configuration.
 */
export async function apply(ctx: Context, input: Partial<TaskPluginConfig> = {}): Promise<void> {
  const config = resolveTaskConfig(input)
  const readyAt = Date.now()
  const settings = new TaskSettingsStore(config)
  const liveSettings = await settings.load()

  const store = new TaskSqliteStore(liveSettings.storageDir)
  store.open()

  const service = new TaskDomainService(store)
  const events = new TaskEventBus()
  const aiSessions = new TaskAiSessionService(ctx, config.metaDir, service)

  let disposed = false
  const inflightOps = new Set<Promise<unknown>>()
  const gate: HostLifecycleGate = {
    isDisposed: () => disposed,
    runTracked: async <T>(op: () => Promise<T>): Promise<T> => {
      if (disposed) {
        throw new TaskError('task/disposed', 'oh-my-task plugin is shutting down')
      }
      const task = Promise.resolve().then(op)
      inflightOps.add(task)
      try {
        return await task
      } finally {
        inflightOps.delete(task)
      }
    },
  }

  const scheduler = new ReminderScheduler({
    service,
    events,
    getSettings: () => settings.getSnapshot(),
    onTriggerDailyAiBriefing: async (todayDate) => {
      if (disposed) return undefined
      const { sessionId } = await aiSessions.triggerBriefing(todayDate)
      return sessionId
    },
    onWarn: (message, error) => {
      ctx.logger?.warn?.(`[oh-my-task] ${message}`, { error })
    },
  })

  const agentBinding = installTaskAgentBinding(ctx, {
    service,
    settings,
    events,
    aiSessions,
    gate,
  })

  registerTaskHostTransport(ctx, {
    pluginVersion: PLUGIN_VERSION,
    readyAt,
    service,
    settings,
    events,
    scheduler,
    aiSessions,
    gate,
    onSettingsChanged: (storageDirChanged) => {
      if (disposed) return
      const current = settings.getSnapshot()
      if (storageDirChanged) {
        store.reopenAt(current.storageDir)
      }
      agentBinding.syncAllAgents()
      scheduler.reschedule()
    },
  })

  scheduler.start()

  // Ordered quiescent teardown: stop new admission first, drain reminder ticks, AI side sessions,
  // and all in-flight RPC/tool calls while SQLite stays usable, then close SSE and dispose SQLite.
  ctx.effect(() => async () => {
    disposed = true
    await scheduler.dispose()
    await aiSessions.disposeAll()
    await Promise.allSettled([...inflightOps])
    events.close()
    store.dispose()
  }, 'oh-my-task: ordered host shutdown')
}
