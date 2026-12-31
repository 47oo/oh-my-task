import type { FollowUpTime, TaskDueBucket } from './types.ts'

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_HM_RE = /^(\d{2}):(\d{2})$/

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/**
 * Format an epoch timestamp as a local-timezone calendar date (`YYYY-MM-DD`).
 * @param ms - Epoch milliseconds.
 * @returns Local `YYYY-MM-DD` string.
 */
export function formatLocalDate(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/**
 * Format an epoch timestamp as a local-timezone 24-hour clock string (`HH:mm`).
 * @param ms - Epoch milliseconds.
 * @returns Local `HH:mm` string.
 */
export function formatLocalTime(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/**
 * Validate and decompose an ISO calendar date string (`YYYY-MM-DD`), rejecting invalid calendar days.
 * @param raw - Date string to validate.
 * @returns Parsed `{ year, month, day }` components, or `null` if invalid.
 */
export function parseIsoDate(raw: string): { readonly year: number; readonly month: number; readonly day: number } | null {
  const match = ISO_DATE_RE.exec(raw.trim())
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const check = new Date(year, month - 1, day)
  if (check.getFullYear() !== year || check.getMonth() !== month - 1 || check.getDate() !== day) {
    return null
  }
  return { year, month, day }
}

/**
 * Validate and decompose a 24-hour wall-clock time string (`HH:mm`).
 * @param raw - Time string to validate.
 * @returns Parsed `{ hour, minute }` components, or `null` if invalid.
 */
export function parseTimeHm(raw: string): { readonly hour: number; readonly minute: number } | null {
  const match = TIME_HM_RE.exec(raw.trim())
  if (match === null) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return { hour, minute }
}

/**
 * Convert a local calendar date and wall-clock time into local epoch milliseconds.
 * @param date - Validated `YYYY-MM-DD`.
 * @param time - Validated `HH:mm`.
 * @returns Local epoch milliseconds, or `null` if either part is invalid.
 */
export function localDateTimeToMs(date: string, time: string): number | null {
  const d = parseIsoDate(date)
  const t = parseTimeHm(time)
  if (d === null || t === null) return null
  return new Date(d.year, d.month - 1, d.day, t.hour, t.minute, 0, 0).getTime()
}

/**
 * Construct a normalized {@link FollowUpTime} from raw date or date+time inputs.
 * @param input - Either `{ kind: 'date', date }` or `{ kind: 'datetime', date, time }`.
 * @returns Validated {@link FollowUpTime}, or `null` when invalid.
 */
export function buildFollowUpTime(
  input:
    | { readonly kind: 'date'; readonly date: string }
    | { readonly kind: 'datetime'; readonly date: string; readonly time: string; readonly at?: number },
): FollowUpTime | null {
  const trimmedDate = input.date.trim()
  if (parseIsoDate(trimmedDate) === null) return null
  if (input.kind === 'date') {
    return { kind: 'date', date: trimmedDate }
  }
  const trimmedTime = input.time.trim()
  const at = typeof input.at === 'number' && Number.isFinite(input.at)
    ? Math.floor(input.at)
    : localDateTimeToMs(trimmedDate, trimmedTime)
  if (at === null || parseTimeHm(trimmedTime) === null) return null
  return {
    kind: 'datetime',
    date: trimmedDate,
    time: trimmedTime,
    at,
  }
}

/**
 * Parse a shorthand follow-up input string (`YYYY-MM-DD` or `YYYY-MM-DD HH:mm` / `YYYY-MM-DDTHH:mm`).
 * @param raw - User or AI supplied follow-up string.
 * @returns Validated {@link FollowUpTime}, or `null` when malformed.
 */
export function parseFollowUpString(raw: string): FollowUpTime | null {
  const trimmed = raw.trim()
  if (ISO_DATE_RE.test(trimmed)) {
    return buildFollowUpTime({ kind: 'date', date: trimmed })
  }
  const dtMatch = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?$/.exec(trimmed)
  if (dtMatch !== null && dtMatch[1] !== undefined && dtMatch[2] !== undefined) {
    return buildFollowUpTime({ kind: 'datetime', date: dtMatch[1], time: dtMatch[2] })
  }
  return null
}

/**
 * Format a {@link FollowUpTime} into a compact human-readable label (`YYYY-MM-DD` or `YYYY-MM-DD HH:mm`).
 * @param followUp - Follow-up timestamp or `null`.
 * @returns Formatted label or `null`.
 */
export function formatFollowUpLabel(followUp: FollowUpTime | null): string | null {
  if (followUp === null) return null
  return followUp.kind === 'datetime' ? `${followUp.date} ${followUp.time}` : followUp.date
}

/**
 * Classify a task's follow-up urgency bucket using local-timezone rules:
 * - Date-only tasks stay `due_today` for the full calendar day and become `overdue` at 00:00 the next day.
 * - Datetime tasks become `overdue` once `at <= nowMs`, and are `due_today` when still ahead later today.
 * @param followUp - Effective follow-up time.
 * @param nowMs - Current epoch milliseconds.
 * @returns Urgency bucket.
 */
export function classifyFollowUpBucket(followUp: FollowUpTime | null, nowMs: number): TaskDueBucket {
  if (followUp === null) return 'none'
  const today = formatLocalDate(nowMs)
  if (followUp.kind === 'date') {
    if (followUp.date < today) return 'overdue'
    if (followUp.date === today) return 'due_today'
    return 'upcoming'
  }
  if (followUp.at <= nowMs) return 'overdue'
  if (followUp.date === today) return 'due_today'
  return 'upcoming'
}

/**
 * Order two optional {@link FollowUpTime} values chronologically (earliest first; `null` last).
 * On the same calendar day, exact-time tasks sort before date-only tasks so time-sensitive follow-ups surface first.
 * @param a - First follow-up time.
 * @param b - Second follow-up time.
 * @returns Negative if `a < b`, positive if `a > b`, zero if equal.
 */
export function compareFollowUp(a: FollowUpTime | null, b: FollowUpTime | null): number {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  if (a.date !== b.date) return a.date < b.date ? -1 : 1
  if (a.kind === 'datetime' && b.kind === 'datetime') {
    return a.at - b.at
  }
  if (a.kind === 'datetime') return -1
  if (b.kind === 'datetime') return 1
  return 0
}

/**
 * Add calendar days to a validated `YYYY-MM-DD` date string.
 * @param date - Base `YYYY-MM-DD`.
 * @param days - Signed integer day delta.
 * @returns Resulting `YYYY-MM-DD`.
 */
export function addCalendarDays(date: string, days: number): string {
  const parsed = parseIsoDate(date)
  if (parsed === null) return date
  const next = new Date(parsed.year, parsed.month - 1, parsed.day + days)
  return formatLocalDate(next.getTime())
}

/**
 * Compute quick-reschedule target dates (`tomorrow`, `next_workday`, `next_monday`) in local time.
 * @param preset - Quick reschedule preset.
 * @param nowMs - Current epoch milliseconds.
 * @returns Target `YYYY-MM-DD`.
 */
export function computeQuickRescheduleDate(
  preset: 'today' | 'tomorrow' | 'next_workday' | 'next_monday',
  nowMs: number,
): string {
  const today = formatLocalDate(nowMs)
  if (preset === 'today') return today
  if (preset === 'tomorrow') return addCalendarDays(today, 1)

  const d = new Date(nowMs)
  const dow = d.getDay() // 0 = Sun, 1 = Mon, ..., 6 = Sat
  if (preset === 'next_workday') {
    if (dow === 5) return addCalendarDays(today, 3) // Fri -> Mon
    if (dow === 6) return addCalendarDays(today, 2) // Sat -> Mon
    return addCalendarDays(today, 1)
  }
  // next_monday: always strictly after today
  const daysUntilMon = dow === 0 ? 1 : (8 - dow)
  return addCalendarDays(today, daysUntilMon)
}

/**
 * Evaluate deadline risk flags for an unfinished task.
 * @param deadlineDate - Optional target deadline `YYYY-MM-DD`.
 * @param effectiveFollowUp - Current or aggregated follow-up time.
 * @param nowMs - Current epoch milliseconds.
 * @returns `{ isDeadlineOverdue, isFollowUpAfterDeadline }`.
 */
export function evaluateDeadlineRisk(
  deadlineDate: string | null,
  effectiveFollowUp: FollowUpTime | null,
  nowMs: number,
): { readonly isDeadlineOverdue: boolean; readonly isFollowUpAfterDeadline: boolean } {
  if (deadlineDate === null) {
    return { isDeadlineOverdue: false, isFollowUpAfterDeadline: false }
  }
  const today = formatLocalDate(nowMs)
  const isDeadlineOverdue = deadlineDate < today
  const isFollowUpAfterDeadline = effectiveFollowUp !== null && effectiveFollowUp.date > deadlineDate
  return { isDeadlineOverdue, isFollowUpAfterDeadline }
}
