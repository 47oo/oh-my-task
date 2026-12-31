import { describe, expect, it } from 'vitest'
import { formatTaskCitationUrl, parseTaskCitationUrl } from '../../src/shared/citation.ts'
import { computeNextRecurrenceFollowUp } from '../../src/shared/recurrence.ts'
import {
  buildFollowUpTime,
  classifyFollowUpBucket,
  computeQuickRescheduleDate,
  evaluateDeadlineRisk,
  parseFollowUpString,
} from '../../src/shared/time.ts'
import { createDefaultAcceptanceTriad, validateLeafTriad } from '../../src/shared/triad.ts'
import { SELF_PERSON_ID, type TaskId } from '../../src/shared/types.ts'

describe('shared Follow-up Triad, time, recurrence, and citation rules', () => {
  it('enforces Follow-up Triad strictly on unfinished tracked leaf tasks', () => {
    for (const status of ['tracking', 'blocked', 'on_hold'] as const) {
      const missingAll = validateLeafTriad(status, false, {
        nextAction: null,
        actorId: null,
        followUp: null,
      })
      expect(missingAll.ok).toBe(false)
      if (!missingAll.ok) {
        expect(missingAll.missing).toEqual(['nextAction', 'actorId', 'followUp'])
      }

      const complete = validateLeafTriad(status, false, {
        nextAction: 'Review API contract',
        actorId: SELF_PERSON_ID,
        followUp: { kind: 'date', date: '2026-05-05' },
      })
      expect(complete.ok).toBe(true)

      // Parent tasks with active children aggregate from subtasks instead of requiring own triad.
      const parentAgg = validateLeafTriad(status, true, {
        nextAction: null,
        actorId: null,
        followUp: null,
      })
      expect(parentAgg.ok).toBe(true)
    }

    // Only needs_clarification and terminal states exempt the triad.
    expect(validateLeafTriad('needs_clarification', false, { nextAction: null, actorId: null, followUp: null }).ok).toBe(true)
    expect(validateLeafTriad('completed', false, { nextAction: null, actorId: null, followUp: null }).ok).toBe(true)
    expect(validateLeafTriad('cancelled', false, { nextAction: null, actorId: null, followUp: null }).ok).toBe(true)
  })

  it('classifies date-only vs exact-time follow-ups accurately in local time', () => {
    const may5Noon = new Date(2026, 4, 5, 12, 0, 0, 0).getTime()
    const may5End = new Date(2026, 4, 5, 23, 59, 0, 0).getTime()
    const may6Start = new Date(2026, 4, 6, 0, 0, 0, 0).getTime()

    const dateOnly = buildFollowUpTime({ kind: 'date', date: '2026-05-05' })!
    expect(classifyFollowUpBucket(dateOnly, may5Noon)).toBe('due_today')
    expect(classifyFollowUpBucket(dateOnly, may5End)).toBe('due_today')
    expect(classifyFollowUpBucket(dateOnly, may6Start)).toBe('overdue')

    const exact14 = buildFollowUpTime({ kind: 'datetime', date: '2026-05-05', time: '14:00' })!
    expect(classifyFollowUpBucket(exact14, may5Noon)).toBe('due_today')
    expect(classifyFollowUpBucket(exact14, new Date(2026, 4, 5, 14, 0, 0, 0).getTime())).toBe('overdue')

    expect(parseFollowUpString('2026-05-05 14:30')?.kind).toBe('datetime')
    expect(parseFollowUpString('2026-02-30')).toBeNull()
  })

  it('computes workday quick reschedules and deadline risks', () => {
    const fri = new Date(2026, 4, 8, 10, 0, 0, 0).getTime() // 2026-05-08 is Friday
    expect(computeQuickRescheduleDate('tomorrow', fri)).toBe('2026-05-09')
    expect(computeQuickRescheduleDate('next_workday', fri)).toBe('2026-05-11') // Monday
    expect(computeQuickRescheduleDate('next_monday', fri)).toBe('2026-05-11')

    const risk = evaluateDeadlineRisk('2026-05-10', { kind: 'date', date: '2026-05-12' }, fri)
    expect(risk.isDeadlineOverdue).toBe(false)
    expect(risk.isFollowUpAfterDeadline).toBe(true)
  })

  it('anchors recurring follow-ups to the original schedule when completed late', () => {
    // Weekly Friday 2026-05-08 completed late on Monday 2026-05-11 -> next occurrence is still Friday 2026-05-15!
    const mon = new Date(2026, 4, 11, 10, 0, 0, 0).getTime()
    const nextWeekly = computeNextRecurrenceFollowUp({ kind: 'date', date: '2026-05-08' }, 'weekly', mon)
    expect(nextWeekly).toEqual({ kind: 'date', date: '2026-05-15' })

    // Monthly Jan 31 clamps cleanly to Feb 28 on non-leap year 2026.
    const jan31 = new Date(2026, 0, 31, 10, 0, 0, 0).getTime()
    const nextMonthly = computeNextRecurrenceFollowUp({ kind: 'date', date: '2026-01-31' }, 'monthly', jan31)
    expect(nextMonthly).toEqual({ kind: 'date', date: '2026-02-28' })

    // Weekdays skips Saturday and Sunday.
    const fri = new Date(2026, 4, 8, 10, 0, 0, 0).getTime()
    const nextWorkday = computeNextRecurrenceFollowUp({ kind: 'date', date: '2026-05-08' }, 'weekdays', fri)
    expect(nextWorkday).toEqual({ kind: 'date', date: '2026-05-11' })
  })

  it('parses task:// citation links and synthesizes default parent acceptance triad', () => {
    const id = 'task_abc123' as TaskId
    const url = formatTaskCitationUrl(id)
    expect(url).toBe('task://task_abc123')
    expect(parseTaskCitationUrl(url)).toBe(id)
    expect(parseTaskCitationUrl('https://example.com')).toBeUndefined()

    const now = new Date(2026, 4, 5, 9, 30, 0, 0).getTime()
    const accept = createDefaultAcceptanceTriad(now, 'zh')
    expect(accept.actorId).toBe(SELF_PERSON_ID)
    expect(accept.followUp).toEqual({ kind: 'date', date: '2026-05-05' })
    expect(accept.nextAction.length).toBeGreaterThan(0)
  })
})
