import { HarnessError } from '@deepseek-ai/dsh-error'
import { ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { TaskErrorCode } from '../shared/protocol.ts'

/** Structured Host domain error mapped cleanly to RPC error envelopes and HTTP status codes. */
export class TaskError extends Error {
  readonly code: TaskErrorCode
  readonly details: Record<string, unknown>

  constructor(
    code: TaskErrorCode,
    message: string,
    details: Record<string, unknown> = {},
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'TaskError'
    this.code = code
    this.details = details
  }
}

/** Machine-routable `UPPER_SNAKE_CASE` error codes surfaced by Task AI tools on `tool/result`. */
export type TaskToolErrorCode =
  | 'TASK_TRIAD_REQUIRED'
  | 'TASK_NOT_FOUND'
  | 'TASK_PARENT_DEPTH_EXCEEDED'
  | 'TASK_HAS_ACTIVE_SUBTASKS'
  | 'TASK_RECURRENCE_DISALLOWED'
  | 'TASK_PERSON_NOT_FOUND'
  | 'TASK_PERSON_INVALID_OP'
  | 'TASK_PROJECT_NOT_FOUND'
  | 'TASK_UNDO_FAILED'
  | 'TASK_APPROVAL_REQUIRED'
  | 'TASK_APPROVAL_DENIED'
  | 'TASK_INVALID_REQUEST'
  | 'TASK_STORAGE_FAILED'
  | 'TASK_DISPOSED'
  | 'TASK_OPERATION_FAILED'

/**
 * Domain `HarnessError` subclass thrown by Task Agent tools so `dsh-tools` preserves
 * `error.info = { name: 'TaskToolError', code }` in durable `tool/result` records.
 */
export class TaskToolError extends HarnessError {
  declare readonly code: TaskToolErrorCode

  constructor(code: TaskToolErrorCode, message: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'TaskToolError'
  }
}

function mapTaskCodeToToolCode(code: TaskErrorCode): TaskToolErrorCode {
  switch (code) {
    case 'task/triad-required':
      return 'TASK_TRIAD_REQUIRED'
    case 'task/not-found':
      return 'TASK_NOT_FOUND'
    case 'task/parent-depth-exceeded':
      return 'TASK_PARENT_DEPTH_EXCEEDED'
    case 'task/has-active-subtasks':
      return 'TASK_HAS_ACTIVE_SUBTASKS'
    case 'task/recurrence-disallowed':
      return 'TASK_RECURRENCE_DISALLOWED'
    case 'task/person-not-found':
      return 'TASK_PERSON_NOT_FOUND'
    case 'task/person-invalid-op':
      return 'TASK_PERSON_INVALID_OP'
    case 'task/project-not-found':
    case 'task/project-duplicate':
      return 'TASK_PROJECT_NOT_FOUND'
    case 'task/undo-not-found':
    case 'task/undo-already-reverted':
    case 'task/undo-conflict':
      return 'TASK_UNDO_FAILED'
    case 'task/approval-required':
      return 'TASK_APPROVAL_REQUIRED'
    case 'task/approval-denied':
      return 'TASK_APPROVAL_DENIED'
    case 'task/storage-error':
      return 'TASK_STORAGE_FAILED'
    case 'task/internal':
      return 'TASK_OPERATION_FAILED'
    case 'task/disposed':
      return 'TASK_DISPOSED'
    case 'task/bad-request':
    case 'task/unknown-method':
    case 'task/session-unavailable':
      return 'TASK_INVALID_REQUEST'
  }
}

/**
 * Normalize an exception caught inside a Task tool body into a `HarnessError`
 * while preserving caller cancellation (`AbortError`) and `dsh-tools` native error classes.
 * @param error - Caught failure.
 * @param signal - Optional tool abort signal.
 * @returns Structured error ready to rethrow.
 */
export function toTaskToolError(error: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted) return error
  if (
    error instanceof TaskToolError
    || error instanceof ToolArgsError
    || error instanceof ToolContextUnavailableError
    || (error instanceof Error && error.name === 'AbortError')
  ) {
    return error
  }
  if (error instanceof TaskError) {
    return new TaskToolError(mapTaskCodeToToolCode(error.code), error.message, { cause: error })
  }
  return new TaskToolError(
    'TASK_OPERATION_FAILED',
    error instanceof Error ? error.message : String(error),
    { cause: error },
  )
}

/**
 * Map a {@link TaskErrorCode} to an appropriate HTTP status code for Fetch routes.
 * @param code - Domain error code.
 * @returns HTTP status code.
 */
export function httpStatusForTaskError(code: TaskErrorCode): number {
  switch (code) {
    case 'task/not-found':
    case 'task/person-not-found':
    case 'task/project-not-found':
    case 'task/undo-not-found':
      return 404
    case 'task/approval-required':
    case 'task/approval-denied':
      return 403
    case 'task/project-duplicate':
    case 'task/undo-already-reverted':
    case 'task/undo-conflict':
    case 'task/has-active-subtasks':
      return 409
    case 'task/triad-required':
    case 'task/parent-depth-exceeded':
    case 'task/recurrence-disallowed':
    case 'task/person-invalid-op':
    case 'task/bad-request':
    case 'task/unknown-method':
      return 400
    case 'task/session-unavailable':
    case 'task/disposed':
      return 503
    case 'task/storage-error':
    case 'task/internal':
      return 500
  }
}
