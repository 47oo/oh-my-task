import { formatFollowUpLabel, formatLocalDate, formatLocalTime } from '../shared/time.ts'
import type { TaskEventBus } from './events-stream.ts'
import type { LiveTaskSettings } from './settings-store.ts'
import type { TaskDomainService } from './task-service.ts'

export interface ReminderSchedulerDeps {
  readonly service: TaskDomainService
  readonly events: TaskEventBus
  readonly getSettings: () => LiveTaskSettings
  readonly onTriggerDailyAiBriefing?: (todayDate: string) => Promise<string | undefined>
  readonly onWarn?: (message: string, error: unknown) => void
  readonly now?: () => number
}

/**
 * Managed Host polling scheduler driving tiered follow-up notifications:
 * 1. Exact-time (`kind === 'datetime'`) task reminders (deduped per task + scheduled timestamp)
 * 2. One daily summary notification at `dailyReminderTime` when actionable tasks exist
 * 3. Optional automatic daily AI briefing delivered to the isolated Task AI assistant at `dailyAiBriefingTime`
 */
export class ReminderScheduler {
  private readonly deps: ReminderSchedulerDeps
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | undefined
  private pollIntervalMs = 30_000
  private running = false
  private disposed = false
  private inflight: Promise<void> | undefined

  constructor(deps: ReminderSchedulerDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
  }

  /**
   * Start (or reschedule) the polling loop based on current settings.
   */
  start(): void {
    if (this.disposed) return
    const nextMs = Math.max(10, this.deps.getSettings().reminderPollSeconds) * 1000
    if (this.timer !== undefined && this.pollIntervalMs === nextMs) return
    this.stopTimer()
    this.pollIntervalMs = nextMs
    this.timer = setInterval(() => {
      void this.tick()
    }, nextMs)
    this.timer.unref?.()
    // Run an initial check promptly after startup.
    void this.tick()
  }

  /**
   * Re-apply polling interval after live settings updates.
   */
  reschedule(): void {
    if (this.disposed) return
    this.stopTimer()
    this.start()
  }

  /**
   * Execute one evaluation pass (safe to call directly in unit tests).
   */
  async tick(): Promise<void> {
    if (this.disposed || this.running) return
    this.running = true
    const run = this.evaluate()
    this.inflight = run
    try {
      await run
    } finally {
      this.running = false
      if (this.inflight === run) this.inflight = undefined
    }
  }

  /**
   * Stop scheduling new passes and await any in-flight evaluation pass.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.stopTimer()
    if (this.inflight !== undefined) {
      await this.inflight.catch(() => undefined)
    }
  }

  private stopTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  private async evaluate(): Promise<void> {
    const nowMs = this.now()
    const todayDate = formatLocalDate(nowMs)
    const currentHm = formatLocalTime(nowMs)
    const settings = this.deps.getSettings()

    // 1. Exact-time task follow-ups.
    try {
      const dueTasks = this.deps.service.findDueExactTasks()
      for (const task of dueTasks) {
        if (this.disposed) return
        if (task.followUp?.kind !== 'datetime') continue
        const markKey = `exact:${task.id}:${task.followUp.at}`
        if (this.deps.service.hasReminderMark(markKey)) continue
        this.deps.service.setReminderMark(markKey, nowMs)
        this.deps.events.emit({
          type: 'reminder/due',
          taskId: task.id,
          title: task.title,
          nextAction: task.nextAction ?? '',
          actorName: task.actor?.name ?? '',
          followUpLabel: formatFollowUpLabel(task.followUp) ?? '',
          firedAt: nowMs,
        })
      }
    } catch (error: unknown) {
      this.deps.onWarn?.('Failed while evaluating exact-time task reminders', error)
    }

    // 2. Daily summary notification.
    if (settings.dailyReminderEnabled && currentHm >= settings.dailyReminderTime) {
      try {
        const markKey = `daily_notice:${todayDate}`
        if (!this.deps.service.hasReminderMark(markKey)) {
          const counts = this.deps.service.getCounts()
          if (counts.badgeTotal > 0) {
            this.deps.service.setReminderMark(markKey, nowMs)
            this.deps.events.emit({
              type: 'reminder/daily-summary',
              todayDate,
              counts,
              firedAt: nowMs,
            })
          }
        }
      } catch (error: unknown) {
        this.deps.onWarn?.('Failed while evaluating daily summary reminder', error)
      }
    }

    // 3. Optional daily AI briefing delivered to isolated Task side session.
    if (
      settings.dailyAiBriefingEnabled
      && currentHm >= settings.dailyAiBriefingTime
      && this.deps.onTriggerDailyAiBriefing !== undefined
    ) {
      const markKey = `daily_briefing:${todayDate}`
      if (!this.deps.service.hasReminderMark(markKey)) {
        try {
          const sessionId = await this.deps.onTriggerDailyAiBriefing(todayDate)
          if (sessionId !== undefined && !this.disposed) {
            this.deps.service.setReminderMark(markKey, nowMs)
            this.deps.events.emit({
              type: 'briefing/ready',
              todayDate,
              sessionId,
              firedAt: nowMs,
            })
          }
        } catch (error: unknown) {
          this.deps.onWarn?.('Failed while triggering daily AI follow-up briefing', error)
        }
      }
    }
  }
}
