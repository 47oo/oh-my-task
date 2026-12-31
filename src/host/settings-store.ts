import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { TaskSettingsSnapshot } from '../shared/protocol.ts'
import { parseTimeHm } from '../shared/time.ts'
import { resolveStorageDir, type ResolvedTaskConfig } from './config.ts'
import { TaskError } from './errors.ts'

export interface LiveTaskSettings {
  readonly storageDir: string
  readonly mainChatToolsEnabled: boolean
  readonly dailyReminderEnabled: boolean
  readonly dailyReminderTime: string
  readonly dailyAiBriefingEnabled: boolean
  readonly dailyAiBriefingTime: string
  readonly reminderPollSeconds: number
}

interface PersistedSettingsFile {
  readonly version: 1
  readonly storageDir?: string
  readonly mainChatToolsEnabled?: boolean
  readonly dailyReminderEnabled?: boolean
  readonly dailyReminderTime?: string
  readonly dailyAiBriefingEnabled?: boolean
  readonly dailyAiBriefingTime?: string
  readonly reminderPollSeconds?: number
}

export interface TaskSettingsPatch {
  readonly storageDir?: string | null
  readonly mainChatToolsEnabled?: boolean
  readonly dailyReminderEnabled?: boolean
  readonly dailyReminderTime?: string
  readonly dailyAiBriefingEnabled?: boolean
  readonly dailyAiBriefingTime?: string
  readonly reminderPollSeconds?: number
}

/**
 * Live-configurable settings store persisted at `<dshHome>/storage/oh-my-task/settings.json`.
 * Keeps plugin configuration changes independent of the active SQLite path so switching `storageDir`
 * survives restarts cleanly.
 */
export class TaskSettingsStore {
  private readonly filePath: string
  private readonly defaults: LiveTaskSettings
  private readonly dshHome: string
  private current: LiveTaskSettings
  private loaded = false
  private writeChain: Promise<void> = Promise.resolve()

  constructor(config: ResolvedTaskConfig) {
    this.dshHome = config.dshHome
    this.filePath = join(config.metaDir, 'settings.json')
    this.defaults = {
      storageDir: config.storageDir,
      mainChatToolsEnabled: config.mainChatToolsEnabled,
      dailyReminderEnabled: config.dailyReminderEnabled,
      dailyReminderTime: config.dailyReminderTime,
      dailyAiBriefingEnabled: config.dailyAiBriefingEnabled,
      dailyAiBriefingTime: config.dailyAiBriefingTime,
      reminderPollSeconds: config.reminderPollSeconds,
    }
    this.current = { ...this.defaults }
  }

  /**
   * Synchronously read the latest in-memory settings snapshot.
   * @returns Current effective settings.
   */
  getSnapshot(): LiveTaskSettings {
    return { ...this.current }
  }

  /**
   * Build the full RPC snapshot including both active values and baseline defaults.
   * @returns Snapshot ready for the Plugin Config Panel.
   */
  toRpcSnapshot(): TaskSettingsSnapshot {
    return {
      ...this.current,
      defaults: { ...this.defaults },
    }
  }

  /**
   * Load persisted overrides from disk once (tolerating absent files).
   * @returns Effective live settings.
   */
  async load(): Promise<LiveTaskSettings> {
    if (this.loaded) return this.getSnapshot()
    this.loaded = true
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return this.getSnapshot()
      }
      throw new TaskError('task/storage-error', 'Failed to read plugin settings', {}, { cause: error })
    }
    let parsed: PersistedSettingsFile
    try {
      parsed = JSON.parse(raw) as PersistedSettingsFile
    } catch (_corruptJson) {
      // Fall back to validated config defaults when a hand-edited settings.json is malformed.
      return this.getSnapshot()
    }
    this.current = this.mergePersisted(parsed)
    return this.getSnapshot()
  }

  /**
   * Validate, apply, and atomically persist a settings patch.
   * @param patch - Partial settings update.
   * @returns Updated settings and whether `storageDir` changed.
   */
  async update(patch: TaskSettingsPatch): Promise<{ readonly settings: LiveTaskSettings; readonly storageDirChanged: boolean }> {
    let result: { readonly settings: LiveTaskSettings; readonly storageDirChanged: boolean } | undefined
    const run = this.writeChain.then(async () => {
      result = await this.updateInternal(patch)
    })
    this.writeChain = run.catch(() => undefined)
    await run
    return result!
  }

  private async updateInternal(patch: TaskSettingsPatch): Promise<{ readonly settings: LiveTaskSettings; readonly storageDirChanged: boolean }> {
    await this.load()
    const prev = this.current
    let nextStorageDir = prev.storageDir
    if (patch.storageDir !== undefined) {
      if (patch.storageDir === null || patch.storageDir.trim() === '') {
        nextStorageDir = this.defaults.storageDir
      } else {
        nextStorageDir = resolveStorageDir(patch.storageDir, this.dshHome)
      }
    }

    const nextDailyReminderTime = patch.dailyReminderTime ?? prev.dailyReminderTime
    if (parseTimeHm(nextDailyReminderTime) === null) {
      throw new TaskError('task/bad-request', `Invalid dailyReminderTime "${nextDailyReminderTime}"`)
    }
    const nextBriefingTime = patch.dailyAiBriefingTime ?? prev.dailyAiBriefingTime
    if (parseTimeHm(nextBriefingTime) === null) {
      throw new TaskError('task/bad-request', `Invalid dailyAiBriefingTime "${nextBriefingTime}"`)
    }
    const nextPoll = patch.reminderPollSeconds ?? prev.reminderPollSeconds
    if (!Number.isInteger(nextPoll) || nextPoll < 10 || nextPoll > 3600) {
      throw new TaskError('task/bad-request', `Invalid reminderPollSeconds "${String(nextPoll)}"`)
    }

    const next: LiveTaskSettings = {
      storageDir: nextStorageDir,
      mainChatToolsEnabled: patch.mainChatToolsEnabled ?? prev.mainChatToolsEnabled,
      dailyReminderEnabled: patch.dailyReminderEnabled ?? prev.dailyReminderEnabled,
      dailyReminderTime: nextDailyReminderTime,
      dailyAiBriefingEnabled: patch.dailyAiBriefingEnabled ?? prev.dailyAiBriefingEnabled,
      dailyAiBriefingTime: nextBriefingTime,
      reminderPollSeconds: nextPoll,
    }

    const fileData: PersistedSettingsFile = {
      version: 1,
      ...(next.storageDir !== this.defaults.storageDir ? { storageDir: next.storageDir } : {}),
      ...(next.mainChatToolsEnabled !== this.defaults.mainChatToolsEnabled ? { mainChatToolsEnabled: next.mainChatToolsEnabled } : {}),
      ...(next.dailyReminderEnabled !== this.defaults.dailyReminderEnabled ? { dailyReminderEnabled: next.dailyReminderEnabled } : {}),
      ...(next.dailyReminderTime !== this.defaults.dailyReminderTime ? { dailyReminderTime: next.dailyReminderTime } : {}),
      ...(next.dailyAiBriefingEnabled !== this.defaults.dailyAiBriefingEnabled ? { dailyAiBriefingEnabled: next.dailyAiBriefingEnabled } : {}),
      ...(next.dailyAiBriefingTime !== this.defaults.dailyAiBriefingTime ? { dailyAiBriefingTime: next.dailyAiBriefingTime } : {}),
      ...(next.reminderPollSeconds !== this.defaults.reminderPollSeconds ? { reminderPollSeconds: next.reminderPollSeconds } : {}),
    }

    await mkdir(dirname(this.filePath), { recursive: true })
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`
    await writeFile(tempPath, `${JSON.stringify(fileData, null, 2)}\n`, 'utf8')
    await rename(tempPath, this.filePath)

    this.current = next
    return {
      settings: this.getSnapshot(),
      storageDirChanged: prev.storageDir !== next.storageDir,
    }
  }

  private mergePersisted(parsed: PersistedSettingsFile): LiveTaskSettings {
    const storageDir = typeof parsed.storageDir === 'string' && parsed.storageDir.trim() !== ''
      ? resolveStorageDir(parsed.storageDir, this.dshHome)
      : this.defaults.storageDir
    const dailyReminderTime = typeof parsed.dailyReminderTime === 'string' && parseTimeHm(parsed.dailyReminderTime) !== null
      ? parsed.dailyReminderTime.trim()
      : this.defaults.dailyReminderTime
    const dailyAiBriefingTime = typeof parsed.dailyAiBriefingTime === 'string' && parseTimeHm(parsed.dailyAiBriefingTime) !== null
      ? parsed.dailyAiBriefingTime.trim()
      : this.defaults.dailyAiBriefingTime
    const reminderPollSeconds = typeof parsed.reminderPollSeconds === 'number'
      && Number.isInteger(parsed.reminderPollSeconds)
      && parsed.reminderPollSeconds >= 10
      && parsed.reminderPollSeconds <= 3600
      ? parsed.reminderPollSeconds
      : this.defaults.reminderPollSeconds

    return {
      storageDir,
      mainChatToolsEnabled: typeof parsed.mainChatToolsEnabled === 'boolean'
        ? parsed.mainChatToolsEnabled
        : this.defaults.mainChatToolsEnabled,
      dailyReminderEnabled: typeof parsed.dailyReminderEnabled === 'boolean'
        ? parsed.dailyReminderEnabled
        : this.defaults.dailyReminderEnabled,
      dailyReminderTime,
      dailyAiBriefingEnabled: typeof parsed.dailyAiBriefingEnabled === 'boolean'
        ? parsed.dailyAiBriefingEnabled
        : this.defaults.dailyAiBriefingEnabled,
      dailyAiBriefingTime,
      reminderPollSeconds,
    }
  }
}
