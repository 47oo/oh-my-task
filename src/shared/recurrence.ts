import { addCalendarDays, buildFollowUpTime, formatLocalDate, parseIsoDate } from './time.ts'
import type { FollowUpTime, RecurrenceKind } from './types.ts'

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate()
}

function stepDateOnce(date: string, rule: Exclude<RecurrenceKind, 'none'>, anchorDay: number): string {
  if (rule === 'daily') {
    return addCalendarDays(date, 1)
  }
  if (rule === 'weekly') {
    return addCalendarDays(date, 7)
  }
  if (rule === 'weekdays') {
    let next = addCalendarDays(date, 1)
    for (let guard = 0; guard < 7; guard += 1) {
      const parsed = parseIsoDate(next)
      if (parsed === null) return next
      const dow = new Date(parsed.year, parsed.month - 1, parsed.day).getDay()
      if (dow !== 0 && dow !== 6) return next
      next = addCalendarDays(next, 1)
    }
    return next
  }
  // monthly: preserve anchor day-of-month clamped to the target month's length
  const parsed = parseIsoDate(date)
  if (parsed === null) return addCalendarDays(date, 30)
  const rawMonth = parsed.month + 1
  const year = rawMonth > 12 ? parsed.year + 1 : parsed.year
  const month = rawMonth > 12 ? 1 : rawMonth
  const day = Math.min(anchorDay, daysInMonth(year, month))
  const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n))
  return `${year}-${pad2(month)}-${pad2(day)}`
}

/**
 * Compute the next recurrence follow-up anchored to the task's original schedule.
 * Advances in whole rule steps until the resulting occurrence is strictly in the future relative to `nowMs`.
 * Example: a weekly Friday task completed late on Monday still schedules for the upcoming Friday.
 * @param current - Current occurrence's follow-up time.
 * @param rule - Non-`'none'` recurrence rule.
 * @param nowMs - Completion timestamp in epoch milliseconds.
 * @returns Next future {@link FollowUpTime}.
 */
export function computeNextRecurrenceFollowUp(
  current: FollowUpTime,
  rule: Exclude<RecurrenceKind, 'none'>,
  nowMs: number,
): FollowUpTime {
  const today = formatLocalDate(nowMs)
  const parsedAnchor = parseIsoDate(current.date)
  const anchorDay = parsedAnchor?.day ?? 1

  let candidateDate = current.date
  // Safety upper bound covers >50 years of daily steps even if an ancient task is completed.
  for (let steps = 0; steps < 20_000; steps += 1) {
    candidateDate = stepDateOnce(candidateDate, rule, anchorDay)
    if (current.kind === 'date') {
      if (candidateDate > today) {
        return { kind: 'date', date: candidateDate }
      }
    } else {
      const built = buildFollowUpTime({ kind: 'datetime', date: candidateDate, time: current.time })
      if (built !== null && built.kind === 'datetime' && built.at > nowMs) {
        return built
      }
    }
  }

  // Fallback if an unrealistic historical date somehow exhausted the guard loop.
  const fallbackDate = addCalendarDays(today, 1)
  if (current.kind === 'datetime') {
    return buildFollowUpTime({ kind: 'datetime', date: fallbackDate, time: current.time }) ?? {
      kind: 'date',
      date: fallbackDate,
    }
  }
  return { kind: 'date', date: fallbackDate }
}
