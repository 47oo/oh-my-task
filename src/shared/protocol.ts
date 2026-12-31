import { z } from 'zod'
import {
  CONTEXT_LINK_KINDS,
  IM_CHANNELS,
  RECURRENCE_KINDS,
  SOURCE_CHANNELS,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type CheckinRecord,
  type DailyBriefingData,
  type PersonRecord,
  type PersonSummary,
  type ProjectRecord,
  type ProjectSummary,
  type TaskCounts,
  type TaskDetailView,
  type TaskId,
  type TaskUndoEntrySummary,
  type TaskView,
} from './types.ts'

export const TASK_PANEL_ID = 'oh-my-task'
export const TASK_LOCALE_NS = 'ohMyTask'
export const TASK_RPC_CHANNEL = '/oh-my-task'

export const TASK_FETCH_ROUTES = {
  rpc: '/api/oh-my-task/rpc',
  events: '/api/oh-my-task/events',
  export: '/api/oh-my-task/export',
} as const

export const TASK_RPC_METHODS = {
  ping: 'ping',
  settingsGet: 'settings.get',
  settingsUpdate: 'settings.update',
  countsGet: 'counts.get',
  tasksQuery: 'tasks.query',
  tasksDetail: 'tasks.detail',
  tasksCreate: 'tasks.create',
  tasksUpdate: 'tasks.update',
  tasksCheckin: 'tasks.checkin',
  tasksComplete: 'tasks.complete',
  tasksCancel: 'tasks.cancel',
  tasksReopen: 'tasks.reopen',
  tasksDelete: 'tasks.delete',
  tasksPromoteSubtask: 'tasks.promoteSubtask',
  tasksBatchUpdate: 'tasks.batchUpdate',
  briefingGet: 'briefing.get',
  peopleList: 'people.list',
  peopleUpsert: 'people.upsert',
  peopleMerge: 'people.merge',
  peopleArchive: 'people.archive',
  projectsList: 'projects.list',
  projectsUpsert: 'projects.upsert',
  projectsArchive: 'projects.archive',
  undoStatus: 'undo.status',
  undoRevert: 'undo.revert',
  undoList: 'undo.list',
  exportGenerate: 'export.generate',
  aiSessionGetOrCreate: 'aiSession.getOrCreate',
  aiSessionCreateNew: 'aiSession.createNew',
  aiSessionTriggerBriefing: 'aiSession.triggerBriefing',
} as const

export type TaskErrorCode =
  | 'task/bad-request'
  | 'task/unknown-method'
  | 'task/triad-required'
  | 'task/not-found'
  | 'task/parent-depth-exceeded'
  | 'task/has-active-subtasks'
  | 'task/recurrence-disallowed'
  | 'task/person-not-found'
  | 'task/person-invalid-op'
  | 'task/project-not-found'
  | 'task/project-duplicate'
  | 'task/undo-not-found'
  | 'task/undo-already-reverted'
  | 'task/undo-conflict'
  | 'task/approval-required'
  | 'task/approval-denied'
  | 'task/storage-error'
  | 'task/disposed'
  | 'task/session-unavailable'
  | 'task/internal'

export const followUpInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('date'),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
  z.object({
    kind: z.literal('datetime'),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    time: z.string().regex(/^\d{2}:\d{2}$/),
    at: z.number().int().optional(),
  }),
])

/**
 * Verify that a context link's target uses an allowed safe scheme for its declared kind:
 * - `url`: `http:` or `https:` only (blocks `javascript:`, `data:`, `file:`, etc.)
 * - `kb`: `kb://` citation URI
 * - `dsh_session`: non-empty session identifier without control characters
 * @param link - Candidate context link.
 * @returns Whether the link target is safe to store and render.
 */
export function isSafeContextLink(link: { readonly kind: string; readonly target: string }): boolean {
  const target = link.target.trim()
  if (target === '') return false
  if (link.kind === 'url') {
    try {
      const parsed = new URL(target)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch (_invalidUrl) {
      return false
    }
  }
  if (link.kind === 'kb') {
    return target.toLowerCase().startsWith('kb://') && target.length > 5
  }
  if (link.kind === 'dsh_session') {
    return !/[\s<>"]/u.test(target)
  }
  return false
}

export const contextLinkSchema = z.object({
  kind: z.enum(CONTEXT_LINK_KINDS),
  label: z.string().trim().min(1).max(200),
  target: z.string().trim().min(1).max(2000),
}).refine(
  link => isSafeContextLink(link),
  { message: 'Unsafe or malformed link target for the selected link kind (url requires http/https, kb requires kb://)' },
)

export const parentResolutionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('complete'),
    summary: z.string().max(2000).optional(),
  }),
  z.object({
    kind: z.literal('triad'),
    triad: z.object({
      nextAction: z.string().trim().min(1).max(500),
      actorId: z.string().trim().min(1).optional(),
      actorName: z.string().trim().min(1).max(120).optional(),
      followUp: followUpInputSchema,
    }),
    summary: z.string().max(2000).optional(),
  }),
  z.object({
    kind: z.literal('default_accept'),
  }),
])

export const pingResponseSchema = z.object({
  plugin: z.literal('oh-my-task'),
  version: z.string(),
  readyAt: z.number(),
  storagePath: z.string(),
})
export type PingResponse = z.infer<typeof pingResponseSchema>

export const taskSettingsSnapshotSchema = z.object({
  storageDir: z.string(),
  mainChatToolsEnabled: z.boolean(),
  dailyReminderEnabled: z.boolean(),
  dailyReminderTime: z.string().regex(/^\d{2}:\d{2}$/),
  dailyAiBriefingEnabled: z.boolean(),
  dailyAiBriefingTime: z.string().regex(/^\d{2}:\d{2}$/),
  reminderPollSeconds: z.number().int().min(10).max(3600),
  defaults: z.object({
    storageDir: z.string(),
    mainChatToolsEnabled: z.boolean(),
    dailyReminderEnabled: z.boolean(),
    dailyReminderTime: z.string(),
    dailyAiBriefingEnabled: z.boolean(),
    dailyAiBriefingTime: z.string(),
    reminderPollSeconds: z.number().int(),
  }),
})
export type TaskSettingsSnapshot = z.infer<typeof taskSettingsSnapshotSchema>

export const settingsUpdateRequestSchema = z.object({
  storageDir: z.string().max(1000).nullable().optional(),
  mainChatToolsEnabled: z.boolean().optional(),
  dailyReminderEnabled: z.boolean().optional(),
  dailyReminderTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  dailyAiBriefingEnabled: z.boolean().optional(),
  dailyAiBriefingTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  reminderPollSeconds: z.number().int().min(10).max(3600).optional(),
})

export const taskQueryViewSchema = z.enum([
  'today_queue',
  'needs_clarification',
  'overdue',
  'due_today',
  'upcoming',
  'all_active',
  'by_person',
  'archive',
])
export type TaskQueryView = z.infer<typeof taskQueryViewSchema>

export const tasksQueryRequestSchema = z.object({
  view: taskQueryViewSchema.default('today_queue'),
  projectId: z.string().optional(),
  actorId: z.string().optional(),
  ownerId: z.string().optional(),
  status: z.enum(TASK_STATUSES).optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  tag: z.string().optional(),
  search: z.string().optional(),
  includeSubtasks: z.boolean().optional(),
  ballInMyCourtOnly: z.boolean().optional(),
  waitingOnOthersOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).optional(),
})
export type TasksQueryRequest = z.infer<typeof tasksQueryRequestSchema>

export const tasksDetailRequestSchema = z.object({
  taskId: z.string().trim().min(1),
})

export const tasksCreateRequestSchema = z.object({
  title: z.string().trim().min(1).max(240),
  description: z.string().max(10_000).optional(),
  projectId: z.string().trim().min(1).nullable().optional(),
  projectName: z.string().trim().min(1).max(120).optional(),
  parentId: z.string().trim().min(1).nullable().optional(),
  status: z.enum(['needs_clarification', 'tracking', 'blocked', 'on_hold']).optional(),
  nextAction: z.string().max(500).nullable().optional(),
  actorId: z.string().trim().min(1).nullable().optional(),
  actorName: z.string().trim().min(1).max(120).optional(),
  ownerId: z.string().trim().min(1).nullable().optional(),
  ownerName: z.string().trim().min(1).max(120).optional(),
  followUp: followUpInputSchema.nullable().optional(),
  deadlineDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  sourceChannel: z.enum(SOURCE_CHANNELS).optional(),
  delegatedAt: z.number().int().optional(),
  links: z.array(contextLinkSchema).max(30).optional(),
  recurrenceKind: z.enum(RECURRENCE_KINDS).optional(),
  recordUndo: z.boolean().optional(),
})
export type TasksCreateRequest = z.infer<typeof tasksCreateRequestSchema>

export const tasksUpdateRequestSchema = z.object({
  taskId: z.string().trim().min(1),
  title: z.string().trim().min(1).max(240).optional(),
  description: z.string().max(10_000).optional(),
  projectId: z.string().trim().min(1).nullable().optional(),
  projectName: z.string().trim().min(1).max(120).optional(),
  status: z.enum(['needs_clarification', 'tracking', 'blocked', 'on_hold']).optional(),
  nextAction: z.string().max(500).nullable().optional(),
  actorId: z.string().trim().min(1).nullable().optional(),
  actorName: z.string().trim().min(1).max(120).optional(),
  ownerId: z.string().trim().min(1).nullable().optional(),
  ownerName: z.string().trim().min(1).max(120).optional(),
  followUp: followUpInputSchema.nullable().optional(),
  deadlineDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  sourceChannel: z.enum(SOURCE_CHANNELS).optional(),
  links: z.array(contextLinkSchema).max(30).optional(),
  recurrenceKind: z.enum(RECURRENCE_KINDS).optional(),
  recordUndo: z.boolean().optional(),
})
export type TasksUpdateRequest = z.infer<typeof tasksUpdateRequestSchema>

export const tasksCheckinRequestSchema = z.object({
  taskId: z.string().trim().min(1),
  summary: z.string().trim().min(1).max(4000),
  source: z.enum(['manual', 'ai', 'im_sent', 'system']).optional(),
  status: z.enum(TASK_STATUSES).optional(),
  nextAction: z.string().max(500).nullable().optional(),
  actorId: z.string().trim().min(1).nullable().optional(),
  actorName: z.string().trim().min(1).max(120).optional(),
  followUp: followUpInputSchema.nullable().optional(),
  parentResolution: parentResolutionSchema.optional(),
  recordUndo: z.boolean().optional(),
})
export type TasksCheckinRequest = z.infer<typeof tasksCheckinRequestSchema>

export const tasksCompleteRequestSchema = z.object({
  taskId: z.string().trim().min(1),
  summary: z.string().max(2000).optional(),
  source: z.enum(['manual', 'ai', 'im_sent', 'system']).optional(),
  parentResolution: parentResolutionSchema.optional(),
  recordUndo: z.boolean().optional(),
})

export const tasksCancelRequestSchema = z.object({
  taskId: z.string().trim().min(1),
  summary: z.string().max(2000).optional(),
  source: z.enum(['manual', 'ai', 'im_sent', 'system']).optional(),
  parentResolution: parentResolutionSchema.optional(),
  recordUndo: z.boolean().optional(),
})

export const tasksReopenRequestSchema = z.object({
  taskId: z.string().trim().min(1),
  status: z.enum(['needs_clarification', 'tracking', 'blocked', 'on_hold']).default('tracking'),
  nextAction: z.string().max(500).nullable().optional(),
  actorId: z.string().trim().min(1).nullable().optional(),
  actorName: z.string().trim().min(1).max(120).optional(),
  followUp: followUpInputSchema.nullable().optional(),
  summary: z.string().max(2000).optional(),
  recordUndo: z.boolean().optional(),
})

export const tasksDeleteRequestSchema = z.object({
  taskId: z.string().trim().min(1),
  subtaskStrategy: z.enum(['cascade', 'promote']).default('cascade'),
  recordUndo: z.boolean().optional(),
})

export const tasksPromoteSubtaskRequestSchema = z.object({
  taskId: z.string().trim().min(1),
})

export const tasksBatchUpdateRequestSchema = z.object({
  taskIds: z.array(z.string().trim().min(1)).min(1).max(100),
  status: z.enum(['tracking', 'blocked', 'on_hold', 'completed', 'cancelled']).optional(),
  followUp: followUpInputSchema.optional(),
  actorId: z.string().trim().min(1).optional(),
  actorName: z.string().trim().min(1).max(120).optional(),
  projectId: z.string().trim().min(1).nullable().optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  summary: z.string().max(1000).optional(),
  recordUndo: z.boolean().optional(),
})

export const peopleListRequestSchema = z.object({
  includeArchived: z.boolean().optional(),
})

export const peopleUpsertRequestSchema = z.object({
  personId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(120),
  aliases: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  team: z.string().max(120).optional(),
  role: z.string().max(120).optional(),
  imChannel: z.enum(IM_CHANNELS).nullable().optional(),
  imHandle: z.string().max(200).optional(),
  notes: z.string().max(2000).optional(),
})

export const peopleMergeRequestSchema = z.object({
  sourcePersonId: z.string().trim().min(1),
  targetPersonId: z.string().trim().min(1),
})

export const peopleArchiveRequestSchema = z.object({
  personId: z.string().trim().min(1),
  archived: z.boolean(),
})

export const projectsListRequestSchema = z.object({
  includeArchived: z.boolean().optional(),
})

export const projectsUpsertRequestSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  color: z.string().max(40).optional(),
})

export const projectsArchiveRequestSchema = z.object({
  projectId: z.string().trim().min(1),
  archived: z.boolean(),
})

export const undoStatusRequestSchema = z.object({
  undoId: z.string().trim().min(1),
})

export const undoRevertRequestSchema = z.object({
  undoId: z.string().trim().min(1),
})

export const exportGenerateRequestSchema = z.object({
  format: z.enum(['markdown', 'json']),
  includeArchive: z.boolean().optional(),
})

export const aiSessionResponseSchema = z.object({
  sessionId: z.string(),
})
export type AiSessionResponse = z.infer<typeof aiSessionResponseSchema>

export interface TasksQueryResponse {
  readonly items: readonly TaskView[]
  readonly total: number
  readonly counts: TaskCounts
}

export interface TaskMutationResponse {
  readonly task: TaskView
  readonly checkin?: CheckinRecord
  readonly spawnedTask?: TaskView
  readonly parentTask?: TaskView
  readonly parentBecameLeafWithoutClosure?: boolean
  readonly undoId?: string
  readonly counts: TaskCounts
}

export interface TaskDeleteResponse {
  readonly deletedTaskIds: readonly TaskId[]
  readonly promotedSubtaskIds: readonly TaskId[]
  readonly undoId?: string
  readonly counts: TaskCounts
}

export interface TaskBatchUpdateResponse {
  readonly updatedTasks: readonly TaskView[]
  readonly undoId?: string
  readonly counts: TaskCounts
}

export interface ExportGenerateResponse {
  readonly format: 'markdown' | 'json'
  readonly filename: string
  readonly mimeType: string
  readonly content: string
  readonly generatedAt: number
}

export interface UndoStatusResponse {
  readonly exists: boolean
  readonly reverted: boolean
  readonly entry?: TaskUndoEntrySummary
}

export interface UndoRevertResponse {
  readonly reverted: boolean
  readonly summary: string
  readonly counts: TaskCounts
}

export type {
  CheckinRecord,
  DailyBriefingData,
  PersonRecord,
  PersonSummary,
  ProjectRecord,
  ProjectSummary,
  TaskCounts,
  TaskDetailView,
  TaskUndoEntrySummary,
  TaskView,
}
