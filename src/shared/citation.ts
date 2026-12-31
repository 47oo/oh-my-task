import type { TaskId } from './types.ts'

/**
 * Format an internal `task://<taskId>` citation link for AI replies and cross-view navigation.
 * @param taskId - Target task identifier.
 * @returns Citation URI string.
 */
export function formatTaskCitationUrl(taskId: TaskId): string {
  return `task://${encodeURIComponent(taskId)}`
}

/**
 * Parse a `task://<taskId>` link back into a {@link TaskId}.
 * @param href - Raw link href.
 * @returns Decoded {@link TaskId}, or `undefined` if not a valid `task://` URL.
 */
export function parseTaskCitationUrl(href: string): TaskId | undefined {
  const trimmed = href.trim()
  if (!trimmed.toLowerCase().startsWith('task://')) return undefined
  const body = trimmed.slice('task://'.length).split(/[?#]/, 1)[0] ?? ''
  if (body === '') return undefined
  try {
    const decoded = decodeURIComponent(body).trim()
    return decoded === '' ? undefined : (decoded as TaskId)
  } catch (_invalidEncoding) {
    // Reject malformed percent-encoding instead of matching arbitrary text.
    return undefined
  }
}
