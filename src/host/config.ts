import { homedir } from 'node:os'
import { isAbsolute, join, normalize, resolve } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { parseTimeHm } from '../shared/time.ts'
import { TaskError } from './errors.ts'

/** Raw user-configurable plugin options validated by Cordis at load time. */
export interface TaskPluginConfig {
  /** Directory storing `tasks.sqlite`. Defaults to `<dshHome>/storage/oh-my-task`. */
  readonly storageDir?: string
  /** Whether `task_*` tools are globally available in Main Chat sessions by default. */
  readonly mainChatToolsEnabled: boolean
  /** Whether a daily reminder notification fires once per day when pending follow-ups exist. */
  readonly dailyReminderEnabled: boolean
  /** Local wall-clock time (`HH:mm`) for the daily reminder summary. */
  readonly dailyReminderTime: string
  /** Whether the isolated Task AI assistant automatically generates a daily briefing at `dailyAiBriefingTime`. */
  readonly dailyAiBriefingEnabled: boolean
  /** Local wall-clock time (`HH:mm`) for the optional automatic daily AI briefing. */
  readonly dailyAiBriefingTime: string
  /** Polling interval in seconds for checking exact-time follow-ups and daily triggers. */
  readonly reminderPollSeconds: number
}

/** Resolved runtime configuration with concrete paths and validated bounds. */
export interface ResolvedTaskConfig {
  readonly dshHome: string
  readonly metaDir: string
  readonly storageDir: string
  readonly mainChatToolsEnabled: boolean
  readonly dailyReminderEnabled: boolean
  readonly dailyReminderTime: string
  readonly dailyAiBriefingEnabled: boolean
  readonly dailyAiBriefingTime: string
  readonly reminderPollSeconds: number
}

const DEFAULT_DAILY_TIME = '09:00'
const DEFAULT_POLL_SECONDS = 30

/** Cordis schema validating `oh-my-task` configuration at load time. */
export const Config: Schema<Partial<TaskPluginConfig>, TaskPluginConfig> = Schema.object({
  storageDir: Schema.string().description(
    'Directory storing tasks.sqlite. Defaults to <dshHome>/storage/oh-my-task.',
  ),
  mainChatToolsEnabled: Schema.boolean()
    .default(true)
    .description('Expose task_* AI tools globally in Main Chat sessions by default.'),
  dailyReminderEnabled: Schema.boolean()
    .default(true)
    .description('Send one daily summary notification when overdue, due-today, or clarification tasks exist.'),
  dailyReminderTime: Schema.string()
    .default(DEFAULT_DAILY_TIME)
    .description('Local wall-clock HH:mm time for the daily summary notification.'),
  dailyAiBriefingEnabled: Schema.boolean()
    .default(false)
    .description('Automatically generate a daily AI follow-up briefing in the Task sidebar assistant.'),
  dailyAiBriefingTime: Schema.string()
    .default(DEFAULT_DAILY_TIME)
    .description('Local wall-clock HH:mm time for the automatic daily AI briefing.'),
  reminderPollSeconds: Schema.natural()
    .min(10)
    .max(3600)
    .default(DEFAULT_POLL_SECONDS)
    .description('Polling interval in seconds for due follow-up and daily schedule checks.'),
})

/**
 * Resolve DSH home directory from environment or user home.
 * @param env - Process environment mapping.
 * @returns Absolute DSH home path.
 */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_HOME !== undefined && env.DSH_HOME.trim() !== ''
    ? resolve(env.DSH_HOME.trim())
    : join(homedir(), '.dsh')
}

/**
 * Resolve an optional user storage directory path against `dshHome`.
 * @param raw - User-supplied path string or undefined.
 * @param dshHome - Base DSH home directory.
 * @returns Normalized absolute storage directory path.
 */
export function resolveStorageDir(raw: string | undefined | null, dshHome: string): string {
  const trimmed = raw?.trim() ?? ''
  if (trimmed === '') {
    return join(dshHome, 'storage', 'oh-my-task')
  }
  return isAbsolute(trimmed) ? normalize(trimmed) : resolve(dshHome, trimmed)
}

/**
 * Validate and resolve raw plugin config into concrete runtime defaults.
 * @param input - Partial plugin config supplied by Cordis.
 * @param env - Process environment mapping.
 * @returns Resolved configuration object.
 */
export function resolveTaskConfig(
  input: Partial<TaskPluginConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTaskConfig {
  const dshHome = resolveDshHome(env)
  const metaDir = join(dshHome, 'storage', 'oh-my-task')
  const storageDir = resolveStorageDir(input.storageDir, dshHome)
  const mainChatToolsEnabled = input.mainChatToolsEnabled ?? true
  const dailyReminderEnabled = input.dailyReminderEnabled ?? true
  const dailyReminderTime = (input.dailyReminderTime ?? DEFAULT_DAILY_TIME).trim()
  const dailyAiBriefingEnabled = input.dailyAiBriefingEnabled ?? false
  const dailyAiBriefingTime = (input.dailyAiBriefingTime ?? DEFAULT_DAILY_TIME).trim()
  const reminderPollSeconds = input.reminderPollSeconds ?? DEFAULT_POLL_SECONDS

  if (parseTimeHm(dailyReminderTime) === null) {
    throw new TaskError('task/bad-request', `oh-my-task: invalid dailyReminderTime "${dailyReminderTime}" (expected HH:mm)`)
  }
  if (parseTimeHm(dailyAiBriefingTime) === null) {
    throw new TaskError('task/bad-request', `oh-my-task: invalid dailyAiBriefingTime "${dailyAiBriefingTime}" (expected HH:mm)`)
  }
  if (!Number.isInteger(reminderPollSeconds) || reminderPollSeconds < 10 || reminderPollSeconds > 3600) {
    throw new TaskError('task/bad-request', `oh-my-task: invalid reminderPollSeconds "${String(reminderPollSeconds)}" (expected 10-3600)`)
  }

  return {
    dshHome,
    metaDir,
    storageDir,
    mainChatToolsEnabled,
    dailyReminderEnabled,
    dailyReminderTime,
    dailyAiBriefingEnabled,
    dailyAiBriefingTime,
    reminderPollSeconds,
  }
}
