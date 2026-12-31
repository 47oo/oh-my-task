import { formatLocalDate } from './time.ts'
import {
  SELF_PERSON_ID,
  type FollowUpTriad,
  type PartialFollowUpTriad,
  type TaskStatus,
  type TerminalTaskStatus,
  type TrackedTaskStatus,
} from './types.ts'

export type TriadMissingField = 'nextAction' | 'actorId' | 'followUp'

/**
 * Return `true` when `status` is one of the three active tracked states (`tracking`, `blocked`, `on_hold`).
 * @param status - Task lifecycle status.
 * @returns Whether the status is a tracked state.
 */
export function isTrackedStatus(status: TaskStatus): status is TrackedTaskStatus {
  return status === 'tracking' || status === 'blocked' || status === 'on_hold'
}

/**
 * Return `true` when `status` is a terminal state (`completed` or `cancelled`).
 * @param status - Task lifecycle status.
 * @returns Whether the status is terminal.
 */
export function isTerminalStatus(status: TaskStatus): status is TerminalTaskStatus {
  return status === 'completed' || status === 'cancelled'
}

/**
 * Return `true` when `status` is unfinished (either `needs_clarification` or a tracked state).
 * @param status - Task lifecycle status.
 * @returns Whether the task is unfinished.
 */
export function isUnfinishedStatus(status: TaskStatus): boolean {
  return !isTerminalStatus(status)
}

/**
 * Check the core leaf-task follow-up triad invariant (ADR-0001).
 * Every unfinished leaf task in a tracked state (`tracking`, `blocked`, `on_hold`) must supply
 * a non-empty `nextAction`, a resolved `actorId`, and a valid `followUp`.
 * @param status - Target task status.
 * @param hasActiveChildren - Whether the task currently owns at least one unfinished subtask.
 * @param triad - Candidate triad fields.
 * @returns Validation outcome listing any missing fields.
 */
export function validateLeafTriad(
  status: TaskStatus,
  hasActiveChildren: boolean,
  triad: PartialFollowUpTriad,
): { readonly ok: true } | { readonly ok: false; readonly missing: readonly TriadMissingField[] } {
  if (!isTrackedStatus(status) || hasActiveChildren) {
    return { ok: true }
  }
  const missing: TriadMissingField[] = []
  if (triad.nextAction === null || triad.nextAction.trim() === '') {
    missing.push('nextAction')
  }
  if (triad.actorId === null || String(triad.actorId).trim() === '') {
    missing.push('actorId')
  }
  if (triad.followUp === null) {
    missing.push('followUp')
  }
  if (missing.length > 0) {
    return { ok: false, missing }
  }
  return { ok: true }
}

/** Default acceptance next-action copy synthesized when a parent's last active subtask closes without explicit input. */
export const DEFAULT_PARENT_ACCEPTANCE_ACTION_ZH = '确认整体验收并关闭'
export const DEFAULT_PARENT_ACCEPTANCE_ACTION_EN = 'Confirm final acceptance and close'

/**
 * Synthesize the default parent acceptance triad assigned to Myself for today.
 * @param nowMs - Current epoch milliseconds.
 * @param locale - Optional UI locale (`'zh'` or `'en'`).
 * @returns Complete {@link FollowUpTriad}.
 */
export function createDefaultAcceptanceTriad(nowMs: number, locale: 'zh' | 'en' = 'zh'): FollowUpTriad {
  return {
    nextAction: locale === 'en' ? DEFAULT_PARENT_ACCEPTANCE_ACTION_EN : DEFAULT_PARENT_ACCEPTANCE_ACTION_ZH,
    actorId: SELF_PERSON_ID,
    followUp: {
      kind: 'date',
      date: formatLocalDate(nowMs),
    },
  }
}
