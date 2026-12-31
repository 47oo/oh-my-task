import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError, type InferValue } from '@deepseek-ai/dsh-tools'
import { formatTaskCitationUrl } from '../shared/citation.ts'
import { isSafeContextLink } from '../shared/protocol.ts'
import { formatFollowUpLabel, parseFollowUpString } from '../shared/time.ts'
import {
  CONTEXT_LINK_KINDS,
  RECURRENCE_KINDS,
  SOURCE_CHANNELS,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type ContextLink,
  type FollowUpTime,
  type TaskId,
  type TaskToolPresentationMeta,
  type TaskView,
  type UndoEntryId,
} from '../shared/types.ts'
import { TaskToolError, toTaskToolError } from '../host/errors.ts'
import type { TaskEventBus } from '../host/events-stream.ts'
import type { HostLifecycleGate } from '../host/rpc.ts'
import type { TaskDomainService } from '../host/task-service.ts'

export type ApprovalOutcome = 'approved' | 'denied' | 'unavailable'

export interface TaskToolDeps {
  readonly service: TaskDomainService
  readonly events: TaskEventBus
  readonly gate?: HostLifecycleGate
  readonly requestApproval: (input: {
    readonly toolName: string
    readonly reason: string
    readonly agent?: Agent
    readonly callId?: string
    readonly signal?: AbortSignal
  }) => Promise<ApprovalOutcome>
}

/**
 * Copy a string slice out of V8 sliced-string storage so durable `presentationMeta` excerpts
 * never retain large transient input strings in heap memory.
 */
function detachString(value: string): string {
  return value.length === 0 ? '' : Buffer.from(value, 'utf16le').toString('utf16le')
}

export const TASK_WRITE_TOOL_NAMES = [
  'task_create',
  'task_checkin',
  'task_update',
  'task_complete',
  'task_delete',
  'task_batch_update',
] as const

export const TASK_READ_TOOL_NAMES = [
  'task_query',
  'task_detail',
  'task_people',
  'task_briefing',
] as const

export const ALL_TASK_TOOL_NAMES = [
  ...TASK_READ_TOOL_NAMES,
  ...TASK_WRITE_TOOL_NAMES,
] as const

const textOutputSchema = { type: 'string' } as const

const textOutput = {
  schema: textOutputSchema,
  render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
}

const mutationOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    content: { type: 'string', required: true },
    meta: { type: 'json', required: true },
  },
} as const

const mutationOutput = {
  schema: mutationOutputSchema,
  render: (_args: unknown, value: InferValue<typeof mutationOutputSchema>) => [
    { type: 'text' as const, text: value.content },
  ],
  presentationMeta: (_args: unknown, value: InferValue<typeof mutationOutputSchema>) => ({
    taskAction: value.meta,
  }),
}

function toMetaTask(task: TaskView): TaskToolPresentationMeta['tasks'][number] {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    nextAction: task.nextAction,
    actorName: task.actor?.name ?? null,
    followUpLabel: formatFollowUpLabel(task.effectiveFollowUp),
  }
}

function parseOptionalFollowUp(raw: string | undefined): FollowUpTime | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const parsed = parseFollowUpString(trimmed)
  if (parsed === null) {
    throw new ToolArgsError([
      `Invalid followUp "${raw}". Use YYYY-MM-DD or YYYY-MM-DD HH:mm.`,
    ])
  }
  return parsed
}

function parseLinksJson(raw: unknown): ContextLink[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new ToolArgsError(['links must be an array of { kind, label, target } objects'])
  }
  const links: ContextLink[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      throw new ToolArgsError(['Each link entry must be an object with kind, label, and target'])
    }
    const rec = item as { readonly kind?: unknown; readonly label?: unknown; readonly target?: unknown }
    const kind = rec.kind
    if (typeof kind !== 'string' || !(CONTEXT_LINK_KINDS as readonly string[]).includes(kind)) {
      throw new ToolArgsError([`Invalid link kind "${String(kind)}". Expected one of: ${CONTEXT_LINK_KINDS.join(', ')}`])
    }
    if (typeof rec.label !== 'string' || rec.label.trim() === '' || typeof rec.target !== 'string' || rec.target.trim() === '') {
      throw new ToolArgsError(['Each link requires non-empty label and target strings'])
    }
    const cleanLink: ContextLink = {
      kind: kind as ContextLink['kind'],
      label: rec.label.trim(),
      target: rec.target.trim(),
    }
    if (!isSafeContextLink(cleanLink)) {
      throw new ToolArgsError([
        `Unsafe or invalid link target for kind "${cleanLink.kind}" (url requires http/https, kb requires kb://)`,
      ])
    }
    links.push(cleanLink)
  }
  return links
}

function serializeTaskCompact(task: TaskView): Record<string, unknown> {
  return {
    id: task.id,
    citation: formatTaskCitationUrl(task.id),
    title: task.title,
    status: task.status,
    priority: task.priority,
    project: task.projectName,
    parentId: task.parentId,
    parentTitle: task.parentTitle,
    isLeaf: task.isLeaf,
    childProgress: task.childProgress.total > 0 ? task.childProgress : undefined,
    nextAction: task.nextAction,
    actor: task.actor !== null ? { id: task.actor.id, name: task.actor.name, isSelf: task.actor.isSelf } : null,
    owner: task.owner !== null ? { id: task.owner.id, name: task.owner.name } : null,
    followUp: formatFollowUpLabel(task.effectiveFollowUp),
    dueBucket: task.dueBucket,
    deadlineDate: task.deadlineDate,
    isDeadlineOverdue: task.isDeadlineOverdue || undefined,
    isFollowUpAfterDeadline: task.isFollowUpAfterDeadline || undefined,
    recurrenceKind: task.recurrenceKind !== 'none' ? task.recurrenceKind : undefined,
    tags: task.tags.length > 0 ? task.tags : undefined,
    lastCheckinSummary: task.lastCheckinSummary,
  }
}

/**
 * Create the complete model-facing Task tool suite (4 read tools + 6 write tools).
 * Single mutations execute immediately with persisted undo snapshots; deletions and batch updates
 * require explicit one-shot approval via DSH `ctx.approval`.
 * @param deps - Host service, event bus, and approval bridge.
 * @returns Tool definitions ready for `ctx.tools.register`.
 */
export function createTaskTools(deps: TaskToolDeps) {
  const runGuarded = async <T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> => {
    try {
      const executeBody = async () => {
        if (deps.gate?.isDisposed()) {
          throw new TaskToolError('TASK_DISPOSED', 'oh-my-task plugin is shutting down')
        }
        return await fn()
      }
      return deps.gate !== undefined ? await deps.gate.runTracked(executeBody) : await executeBody()
    } catch (error: unknown) {
      throw toTaskToolError(error, signal)
    }
  }

  const taskQueryTool = defineTool({
    name: 'task_query',
    description:
      'Query tasks in the delegation ledger by view or filter. Returns bounded compact items with task:// links and global counts.',
    parameters: {
      view: {
        type: 'string',
        enum: ['today_queue', 'needs_clarification', 'overdue', 'due_today', 'upcoming', 'all_active', 'by_person', 'archive'],
        description: 'View preset (default: today_queue).',
      },
      actorId: { type: 'string', description: 'Filter by current actor person ID.' },
      projectId: { type: 'string', description: 'Filter by project ID (or "__unassigned__").' },
      status: { type: 'string', enum: [...TASK_STATUSES], description: 'Filter by exact lifecycle status.' },
      priority: { type: 'string', enum: [...TASK_PRIORITIES], description: 'Filter by priority.' },
      tag: { type: 'string', description: 'Filter by exact tag name.' },
      search: { type: 'string', description: 'Substring search across title, next action, person, project, and latest check-in.' },
      ballInMyCourtOnly: { type: 'boolean', description: 'When true, return only tasks whose current actor is Myself.' },
      waitingOnOthersOnly: { type: 'boolean', description: 'When true, return only tasks waiting on another person.' },
      limit: { type: 'integer', description: 'Maximum rows returned (1-100, default 40).' },
    },
    output: textOutput,
    execute: async (args, { signal }) => runGuarded(signal, async () => {
      const res = deps.service.queryTasks({
        view: (args.view as never) ?? 'today_queue',
        actorId: args.actorId,
        projectId: args.projectId,
        status: args.status as never,
        priority: args.priority as never,
        tag: args.tag,
        search: args.search,
        ballInMyCourtOnly: args.ballInMyCourtOnly,
        waitingOnOthersOnly: args.waitingOnOthersOnly,
        limit: args.limit !== undefined ? Math.min(100, Math.max(1, args.limit)) : 40,
      })
      return JSON.stringify({
        total: res.total,
        returned: res.items.length,
        truncated: res.total > res.items.length,
        counts: res.counts,
        items: res.items.map(serializeTaskCompact),
      }, null, 2)
    }),
  })

  const taskDetailTool = defineTool({
    name: 'task_detail',
    description: 'Read full details of one task, including parent summary, subtasks, context links, and recent Check-in history.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Task ID to inspect.' },
      checkinLimit: { type: 'integer', description: 'Max Check-in records to return (default 20).' },
    },
    output: textOutput,
    execute: async (args, { signal }) => runGuarded(signal, async () => {
      const detail = deps.service.getTaskDetail(args.taskId as TaskId)
      const limit = args.checkinLimit !== undefined ? Math.min(100, Math.max(1, args.checkinLimit)) : 20
      const checkins = detail.checkins.slice(0, limit)
      return JSON.stringify({
        task: {
          ...serializeTaskCompact(detail.task),
          description: detail.task.description,
          sourceChannel: detail.task.sourceChannel,
          delegatedAt: detail.task.delegatedAt,
          links: detail.task.links,
        },
        parent: detail.parent !== null ? serializeTaskCompact(detail.parent) : null,
        subtasks: detail.subtasks.map(serializeTaskCompact),
        checkinsTotal: detail.checkins.length,
        checkinsTruncated: detail.checkins.length > checkins.length,
        checkins: checkins.map(c => ({
          id: c.id,
          createdAt: c.createdAt,
          source: c.source,
          summary: c.summary,
          before: {
            status: c.before.status,
            nextAction: c.before.nextAction,
            actorName: c.before.actorName,
            followUp: formatFollowUpLabel(c.before.followUp),
          },
          after: {
            status: c.after.status,
            nextAction: c.after.nextAction,
            actorName: c.after.actorName,
            followUp: formatFollowUpLabel(c.after.followUp),
          },
        })),
      }, null, 2)
    }),
  })

  const taskPeopleTool = defineTool({
    name: 'task_people',
    description:
      'List People in the delegation registry with aliases, team, role, IM handle hints, and current unfinished/overdue task counts.',
    parameters: {
      includeArchived: { type: 'boolean', description: 'Include archived people (default false).' },
    },
    output: textOutput,
    execute: async (args, { signal }) => runGuarded(signal, async () => {
      const people = deps.service.listPeople(args.includeArchived ?? false)
      return JSON.stringify({
        total: people.length,
        people: people.map(p => ({
          id: p.id,
          isSelf: p.isSelf,
          name: p.name,
          aliases: p.aliases,
          team: p.team,
          role: p.role,
          imChannel: p.imChannel,
          imHandle: p.imHandle,
          notes: p.notes,
          archived: p.archived,
          activeCount: p.activeCount,
          overdueCount: p.overdueCount,
          dueTodayCount: p.dueTodayCount,
          ownedCount: p.ownedCount,
        })),
      }, null, 2)
    }),
  })

  const taskBriefingTool = defineTool({
    name: 'task_briefing',
    description:
      'Generate the structured Daily Follow-up Briefing covering needs-clarification items, overdue tasks, due-today tasks, deadline risks, and per-person alignment groups.',
    parameters: {},
    output: textOutput,
    execute: async (_args, { signal }) => runGuarded(signal, async () => {
      const b = deps.service.getDailyBriefing()
      return JSON.stringify({
        todayDate: b.todayDate,
        counts: b.counts,
        needsClarification: b.needsClarification.map(serializeTaskCompact),
        overdue: b.overdue.map(serializeTaskCompact),
        dueToday: b.dueToday.map(serializeTaskCompact),
        deadlineRisks: b.deadlineRisks.map(serializeTaskCompact),
        byPerson: b.byPerson.map(g => ({
          person: {
            id: g.person.id,
            name: g.person.name,
            isSelf: g.person.isSelf,
            imChannel: g.person.imChannel,
            imHandle: g.person.imHandle,
          },
          overdueCount: g.overdueCount,
          dueTodayCount: g.dueTodayCount,
          activeCount: g.activeCount,
          tasks: g.tasks.map(serializeTaskCompact),
        })),
      }, null, 2)
    }),
  })

  const taskCreateTool = defineTool({
    name: 'task_create',
    description:
      'Create a standalone task or subtask. Tracked statuses (tracking, blocked, on_hold) require nextAction, actor (actorName or actorId), and followUp. Pass status="needs_clarification" only when triad details are not yet decided.',
    parameters: {
      title: { type: 'string', required: true, description: 'Concise task title.' },
      description: { type: 'string', description: 'Optional background context.' },
      status: {
        type: 'string',
        enum: ['needs_clarification', 'tracking', 'blocked', 'on_hold'],
        description: 'Defaults to tracking when full triad is supplied, otherwise needs_clarification.',
      },
      nextAction: { type: 'string', description: 'Concrete verifiable next step required for tracked tasks.' },
      actorName: { type: 'string', description: 'Name or alias of who owns the next step (use "我自己" for Myself; new names auto-create a Person).' },
      actorId: { type: 'string', description: 'Exact person ID if already known.' },
      ownerName: { type: 'string', description: 'Optional overall task Owner name if different from current actor.' },
      ownerId: { type: 'string', description: 'Optional overall task Owner person ID.' },
      followUp: { type: 'string', description: 'Next follow-up time as "YYYY-MM-DD" or "YYYY-MM-DD HH:mm".' },
      deadlineDate: { type: 'string', description: 'Optional target delivery deadline "YYYY-MM-DD".' },
      projectName: { type: 'string', description: 'Optional project name (auto-created if absent).' },
      projectId: { type: 'string', description: 'Optional existing project ID.' },
      parentId: { type: 'string', description: 'Optional parent task ID (max 2 levels).' },
      priority: { type: 'string', enum: [...TASK_PRIORITIES], description: 'Priority p0|p1|p2|p3 (default p2).' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
      sourceChannel: { type: 'string', enum: [...SOURCE_CHANNELS], description: 'Delegation origin channel (default manual).' },
      links: { type: 'json', description: 'Optional array of { kind: "url"|"dsh_session"|"kb", label, target }.' },
      recurrenceKind: { type: 'string', enum: [...RECURRENCE_KINDS], description: 'Standalone task recurrence: none|daily|weekdays|weekly|monthly.' },
    },
    output: mutationOutput,
    execute: async (args, { signal }) => runGuarded(signal, async () => {
      const followUp = parseOptionalFollowUp(args.followUp)
      const links = parseLinksJson(args.links)
      const res = deps.service.createTask({
        title: args.title,
        description: args.description,
        status: args.status as never,
        nextAction: args.nextAction,
        actorName: args.actorName,
        actorId: args.actorId,
        ownerName: args.ownerName,
        ownerId: args.ownerId,
        followUp,
        deadlineDate: args.deadlineDate,
        projectName: args.projectName,
        projectId: args.projectId,
        parentId: args.parentId,
        priority: args.priority as never,
        tags: args.tags,
        sourceChannel: args.sourceChannel as never,
        links,
        recurrenceKind: args.recurrenceKind as never,
        recordUndo: true,
      })
      deps.events.emit({ type: 'tasks/changed', reason: 'created', taskIds: [res.task.id], counts: res.counts })
      const meta: TaskToolPresentationMeta = {
        op: 'create',
        ...(res.undoId !== undefined ? { undoId: res.undoId as UndoEntryId } : {}),
        summary: detachString(`Created task "${res.task.title}"`),
        tasks: [toMetaTask(res.task)],
      }
      return {
        content: JSON.stringify({
          created: serializeTaskCompact(res.task),
          undoId: res.undoId,
          counts: res.counts,
        }, null, 2),
        meta,
      }
    }),
  })

  const taskCheckinTool = defineTool({
    name: 'task_checkin',
    description:
      'Record an immutable Check-in progress note on a task and refresh its Follow-up Triad (nextAction, actor, followUp) or transition status.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Target task ID.' },
      summary: { type: 'string', required: true, description: 'Progress update, counterparty reply, or IM outreach summary.' },
      source: { type: 'string', enum: ['ai', 'im_sent', 'manual'], description: 'Use "im_sent" after sending a confirmed IM nudge; default "ai".' },
      status: { type: 'string', enum: [...TASK_STATUSES], description: 'Optional target status (defaults to keeping current status, or promoting needs_clarification to tracking).' },
      nextAction: { type: 'string', description: 'Updated next action when keeping the task open.' },
      actorName: { type: 'string', description: 'Updated current actor name or alias.' },
      actorId: { type: 'string', description: 'Updated current actor person ID.' },
      followUp: { type: 'string', description: 'Updated next follow-up time as "YYYY-MM-DD" or "YYYY-MM-DD HH:mm".' },
    },
    output: mutationOutput,
    execute: async (args, { signal }) => runGuarded(signal, async () => {
      const followUp = parseOptionalFollowUp(args.followUp)
      const res = deps.service.checkinTask({
        taskId: args.taskId,
        summary: args.summary,
        source: (args.source as never) ?? 'ai',
        status: args.status as never,
        nextAction: args.nextAction,
        actorName: args.actorName,
        actorId: args.actorId,
        followUp,
        recordUndo: true,
      })
      deps.events.emit({ type: 'tasks/changed', reason: 'checkin', taskIds: [res.task.id], counts: res.counts })
      const meta: TaskToolPresentationMeta = {
        op: 'checkin',
        ...(res.undoId !== undefined ? { undoId: res.undoId as UndoEntryId } : {}),
        summary: detachString(`Check-in on "${res.task.title}": ${args.summary.slice(0, 100)}`),
        tasks: [toMetaTask(res.task)],
        ...(res.spawnedTask !== undefined ? { spawnedTaskId: res.spawnedTask.id } : {}),
        ...(res.parentBecameLeafWithoutClosure && res.parentTask !== undefined ? { parentPromptedId: res.parentTask.id } : {}),
      }
      return {
        content: JSON.stringify({
          task: serializeTaskCompact(res.task),
          checkinId: res.checkin?.id,
          spawnedTask: res.spawnedTask !== undefined ? serializeTaskCompact(res.spawnedTask) : undefined,
          parentTask: res.parentTask !== undefined ? serializeTaskCompact(res.parentTask) : undefined,
          parentBecameLeafWithoutClosure: res.parentBecameLeafWithoutClosure || undefined,
          undoId: res.undoId,
          counts: res.counts,
        }, null, 2),
        meta,
      }
    }),
  })

  const taskUpdateTool = defineTool({
    name: 'task_update',
    description: 'Update metadata or Follow-up Triad fields on an unfinished task without adding a progress Check-in.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Target task ID.' },
      title: { type: 'string', description: 'Updated title.' },
      description: { type: 'string', description: 'Updated background notes.' },
      status: { type: 'string', enum: ['needs_clarification', 'tracking', 'blocked', 'on_hold'], description: 'Updated unfinished status.' },
      nextAction: { type: 'string', description: 'Updated next action.' },
      actorName: { type: 'string', description: 'Updated current actor name.' },
      actorId: { type: 'string', description: 'Updated current actor ID.' },
      ownerName: { type: 'string', description: 'Updated overall Owner name.' },
      ownerId: { type: 'string', description: 'Updated overall Owner ID.' },
      followUp: { type: 'string', description: 'Updated next follow-up time as "YYYY-MM-DD" or "YYYY-MM-DD HH:mm".' },
      deadlineDate: { type: 'string', description: 'Updated deadline "YYYY-MM-DD", or empty string to clear.' },
      projectName: { type: 'string', description: 'Updated project name.' },
      priority: { type: 'string', enum: [...TASK_PRIORITIES], description: 'Updated priority.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Replacement tag list.' },
      links: { type: 'json', description: 'Replacement context links array ({ kind, label, target }).' },
      recurrenceKind: { type: 'string', enum: [...RECURRENCE_KINDS], description: 'Updated recurrence rule (standalone tasks only).' },
    },
    output: mutationOutput,
    execute: async (args, { signal }) => runGuarded(signal, async () => {
      const followUp = parseOptionalFollowUp(args.followUp)
      const links = parseLinksJson(args.links)
      const res = deps.service.updateTask({
        taskId: args.taskId,
        title: args.title,
        description: args.description,
        status: args.status as never,
        nextAction: args.nextAction,
        actorName: args.actorName,
        actorId: args.actorId,
        ownerName: args.ownerName,
        ownerId: args.ownerId,
        followUp,
        deadlineDate: args.deadlineDate === '' ? null : args.deadlineDate,
        projectName: args.projectName,
        priority: args.priority as never,
        tags: args.tags,
        links,
        recurrenceKind: args.recurrenceKind as never,
        recordUndo: true,
      })
      deps.events.emit({ type: 'tasks/changed', reason: 'updated', taskIds: [res.task.id], counts: res.counts })
      const meta: TaskToolPresentationMeta = {
        op: 'update',
        ...(res.undoId !== undefined ? { undoId: res.undoId as UndoEntryId } : {}),
        summary: detachString(`Updated task "${res.task.title}"`),
        tasks: [toMetaTask(res.task)],
      }
      return {
        content: JSON.stringify({
          task: serializeTaskCompact(res.task),
          undoId: res.undoId,
          counts: res.counts,
        }, null, 2),
        meta,
      }
    }),
  })

  const taskCompleteTool = defineTool({
    name: 'task_complete',
    description:
      'Close a task as completed or cancelled. Completing a recurring standalone task automatically spawns its next occurrence; closing a parent task’s last subtask reconciles the parent.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Target task ID.' },
      outcome: { type: 'string', enum: ['completed', 'cancelled'], description: 'Terminal outcome (default completed).' },
      summary: { type: 'string', description: 'Optional closing note stored in the Check-in timeline.' },
      closeParentIfLastSubtask: {
        type: 'boolean',
        description: 'When true and this is the last unfinished subtask, also mark the parent task completed; otherwise parent gets a default Myself acceptance triad for today.',
      },
    },
    output: mutationOutput,
    execute: async (args, { signal }) => runGuarded(signal, async () => {
      const outcome = args.outcome ?? 'completed'
      const parentResolution = args.closeParentIfLastSubtask === true
        ? { kind: 'complete' as const, summary: args.summary }
        : { kind: 'default_accept' as const }
      const res = outcome === 'cancelled'
        ? deps.service.cancelTask({ taskId: args.taskId, summary: args.summary, source: 'ai', parentResolution, recordUndo: true })
        : deps.service.completeTask({ taskId: args.taskId, summary: args.summary, source: 'ai', parentResolution, recordUndo: true })
      deps.events.emit({ type: 'tasks/changed', reason: outcome, taskIds: [res.task.id], counts: res.counts })
      const meta: TaskToolPresentationMeta = {
        op: 'complete',
        ...(res.undoId !== undefined ? { undoId: res.undoId as UndoEntryId } : {}),
        summary: detachString(`${outcome === 'cancelled' ? 'Cancelled' : 'Completed'} "${res.task.title}"`),
        tasks: [toMetaTask(res.task)],
        ...(res.spawnedTask !== undefined ? { spawnedTaskId: res.spawnedTask.id } : {}),
        ...(res.parentBecameLeafWithoutClosure && res.parentTask !== undefined ? { parentPromptedId: res.parentTask.id } : {}),
      }
      return {
        content: JSON.stringify({
          task: serializeTaskCompact(res.task),
          spawnedTask: res.spawnedTask !== undefined ? serializeTaskCompact(res.spawnedTask) : undefined,
          parentTask: res.parentTask !== undefined ? serializeTaskCompact(res.parentTask) : undefined,
          parentBecameLeafWithoutClosure: res.parentBecameLeafWithoutClosure || undefined,
          undoId: res.undoId,
          counts: res.counts,
        }, null, 2),
        meta,
      }
    }),
  })

  const taskDeleteTool = defineTool({
    name: 'task_delete',
    description:
      'Delete a task and its Check-in history. Requires explicit one-shot user approval. Specify subtaskStrategy when deleting a parent task with subtasks.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Task ID to delete.' },
      subtaskStrategy: {
        type: 'string',
        enum: ['cascade', 'promote'],
        description: 'For parent tasks: "cascade" deletes subtasks too (default); "promote" turns subtasks into standalone tasks first.',
      },
    },
    output: mutationOutput,
    execute: async (args, { agent, callId, signal }) => runGuarded(signal, async () => {
      const detail = deps.service.getTaskDetail(args.taskId as TaskId)
      const strategy = (args.subtaskStrategy as 'cascade' | 'promote' | undefined) ?? 'cascade'
      let subNote = ''
      if (detail.subtasks.length > 0) {
        subNote = strategy === 'cascade'
          ? ` (will also cascade-delete ${detail.subtasks.length} subtask(s))`
          : ` (will promote ${detail.subtasks.length} subtask(s) to standalone tasks)`
      }

      const approval = await deps.requestApproval({
        toolName: 'task_delete',
        reason: `Delete task "${detail.task.title}"${subNote}`,
        agent,
        callId,
        signal,
      })
      if (deps.gate?.isDisposed()) {
        throw new TaskToolError('TASK_DISPOSED', 'oh-my-task plugin is shutting down')
      }
      if (approval === 'unavailable') {
        throw new TaskToolError('TASK_APPROVAL_REQUIRED', 'User approval is unavailable; refusing to delete task.')
      }
      if (approval === 'denied') {
        throw new TaskToolError('TASK_APPROVAL_DENIED', 'User declined task deletion.')
      }

      const res = deps.service.deleteTask({
        taskId: args.taskId,
        subtaskStrategy: strategy,
        recordUndo: true,
      })
      deps.events.emit({ type: 'tasks/changed', reason: 'deleted', taskIds: res.deletedTaskIds, counts: res.counts })
      const meta: TaskToolPresentationMeta = {
        op: 'delete',
        ...(res.undoId !== undefined ? { undoId: res.undoId as UndoEntryId } : {}),
        summary: detachString(`Deleted "${detail.task.title}"${subNote}`),
        tasks: [toMetaTask(detail.task)],
      }
      return {
        content: JSON.stringify({
          deletedTaskIds: res.deletedTaskIds,
          promotedSubtaskIds: res.promotedSubtaskIds,
          undoId: res.undoId,
          counts: res.counts,
        }, null, 2),
        meta,
      }
    }),
  })

  const taskBatchUpdateTool = defineTool({
    name: 'task_batch_update',
    description:
      'Atomically update, reschedule, reassign, or close multiple tasks in one transaction. Requires explicit one-shot user approval.',
    parameters: {
      taskIds: { type: 'array', items: { type: 'string' }, required: true, description: 'Task IDs to modify.' },
      status: { type: 'string', enum: ['tracking', 'blocked', 'on_hold', 'completed', 'cancelled'], description: 'Target status.' },
      followUp: { type: 'string', description: 'New follow-up time as "YYYY-MM-DD" or "YYYY-MM-DD HH:mm".' },
      actorName: { type: 'string', description: 'New current actor name.' },
      actorId: { type: 'string', description: 'New current actor ID.' },
      priority: { type: 'string', enum: [...TASK_PRIORITIES], description: 'New priority.' },
      summary: { type: 'string', description: 'Optional progress note recorded on each updated task.' },
    },
    output: mutationOutput,
    execute: async (args, { agent, callId, signal }) => runGuarded(signal, async () => {
      if (!Array.isArray(args.taskIds) || args.taskIds.length === 0) {
        throw new ToolArgsError(['taskIds must contain at least one task ID'])
      }
      const followUp = parseOptionalFollowUp(args.followUp)
      const previewTitles = args.taskIds.slice(0, 5).map((id) => {
        try {
          return deps.service.getTaskDetail(id as TaskId).task.title
        } catch (_missing) {
          return id
        }
      })
      const approval = await deps.requestApproval({
        toolName: 'task_batch_update',
        reason: `Batch update ${args.taskIds.length} task(s): ${previewTitles.join(', ')}${args.taskIds.length > 5 ? '…' : ''}`,
        agent,
        callId,
        signal,
      })
      if (deps.gate?.isDisposed()) {
        throw new TaskToolError('TASK_DISPOSED', 'oh-my-task plugin is shutting down')
      }
      if (approval === 'unavailable') {
        throw new TaskToolError('TASK_APPROVAL_REQUIRED', 'User approval is unavailable; refusing batch task mutation.')
      }
      if (approval === 'denied') {
        throw new TaskToolError('TASK_APPROVAL_DENIED', 'User declined batch task mutation.')
      }

      const res = deps.service.batchUpdateTasks({
        taskIds: args.taskIds,
        status: args.status as never,
        followUp,
        actorName: args.actorName,
        actorId: args.actorId,
        priority: args.priority as never,
        summary: args.summary,
        recordUndo: true,
      })
      deps.events.emit({
        type: 'tasks/changed',
        reason: 'batch_updated',
        taskIds: res.updatedTasks.map(t => t.id),
        counts: res.counts,
      })
      const meta: TaskToolPresentationMeta = {
        op: 'batch_update',
        ...(res.undoId !== undefined ? { undoId: res.undoId as UndoEntryId } : {}),
        summary: detachString(`Batch updated ${res.updatedTasks.length} task(s)`),
        tasks: res.updatedTasks.slice(0, 10).map(toMetaTask),
      }
      return {
        content: JSON.stringify({
          updatedCount: res.updatedTasks.length,
          updatedTasks: res.updatedTasks.map(serializeTaskCompact),
          undoId: res.undoId,
          counts: res.counts,
        }, null, 2),
        meta,
      }
    }),
  })

  return [
    taskQueryTool,
    taskDetailTool,
    taskPeopleTool,
    taskBriefingTool,
    taskCreateTool,
    taskCheckinTool,
    taskUpdateTool,
    taskCompleteTool,
    taskDeleteTool,
    taskBatchUpdateTool,
  ] as const
}
