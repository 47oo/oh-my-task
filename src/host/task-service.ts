import { randomUUID } from 'node:crypto'
import {
  isSafeContextLink,
  type TaskBatchUpdateResponse,
  type TaskDeleteResponse,
  type TaskMutationResponse,
  type TasksCheckinRequest,
  type TasksCreateRequest,
  type TasksQueryRequest,
  type TasksQueryResponse,
  type TasksUpdateRequest,
  type UndoRevertResponse,
  type UndoStatusResponse,
} from '../shared/protocol.ts'
import { computeNextRecurrenceFollowUp } from '../shared/recurrence.ts'
import {
  buildFollowUpTime,
  classifyFollowUpBucket,
  compareFollowUp,
  evaluateDeadlineRisk,
  formatFollowUpLabel,
  formatLocalDate,
  parseIsoDate,
} from '../shared/time.ts'
import {
  createDefaultAcceptanceTriad,
  isTerminalStatus,
  isTrackedStatus,
  isUnfinishedStatus,
  validateLeafTriad,
} from '../shared/triad.ts'
import {
  SELF_PERSON_ID,
  type ByPersonGroup,
  type CheckinId,
  type CheckinRecord,
  type CheckinSnapshot,
  type CheckinSource,
  type ChildProgress,
  type DailyBriefingData,
  type FollowUpTime,
  type ImChannel,
  type PersonId,
  type PersonRecord,
  type PersonSummary,
  type ProjectId,
  type ProjectRecord,
  type ProjectSummary,
  type TaskCounts,
  type TaskDetailView,
  type TaskId,
  type TaskPriority,
  type TaskRecord,
  type TaskStatus,
  type TaskUndoEntrySummary,
  type TaskView,
  type UndoEntryId,
} from '../shared/types.ts'
import { TaskError } from './errors.ts'
import type { StoredUndoPayload, TaskSqliteStore, UndoTaskSnapshot } from './sqlite-store.ts'

export interface TaskDomainOptions {
  readonly now?: () => number
}

const PRIORITY_RANK: Record<TaskPriority, number> = {
  p0: 0,
  p1: 1,
  p2: 2,
  p3: 3,
}

const PROJECT_COLORS = ['#2563EB', '#059669', '#D97706', '#7C3AED', '#DC2626', '#0891B2'] as const

function newTaskId(): TaskId {
  return `task_${randomUUID().replaceAll('-', '').slice(0, 12)}` as TaskId
}

function newProjectId(): ProjectId {
  return `proj_${randomUUID().replaceAll('-', '').slice(0, 10)}` as ProjectId
}

function newPersonId(): PersonId {
  return `person_${randomUUID().replaceAll('-', '').slice(0, 10)}` as PersonId
}

function newCheckinId(): CheckinId {
  return `chk_${randomUUID().replaceAll('-', '').slice(0, 12)}` as CheckinId
}

function newUndoId(): UndoEntryId {
  return `undo_${randomUUID().replaceAll('-', '').slice(0, 12)}` as UndoEntryId
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (tags === undefined) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tags) {
    const clean = raw.trim()
    if (clean === '') continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

function normalizeAliases(aliases?: readonly string[], excludeName?: string): string[] {
  if (aliases === undefined) return []
  const seen = new Set<string>()
  if (excludeName !== undefined) seen.add(excludeName.trim().toLowerCase())
  const out: string[] = []
  for (const raw of aliases) {
    const clean = raw.trim()
    if (clean === '') continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

function resolveFollowUpInput(
  input:
    | { readonly kind: 'date'; readonly date: string }
    | { readonly kind: 'datetime'; readonly date: string; readonly time: string; readonly at?: number }
    | null
    | undefined,
): FollowUpTime | null | undefined {
  if (input === undefined) return undefined
  if (input === null) return null
  const built = buildFollowUpTime(input)
  if (built === null) {
    throw new TaskError('task/bad-request', 'Invalid follow-up date or time value')
  }
  return built
}

function validateContextLinks(links?: readonly { readonly kind: string; readonly label: string; readonly target: string }[]): void {
  if (links === undefined) return
  for (const link of links) {
    if (!isSafeContextLink(link)) {
      throw new TaskError(
        'task/bad-request',
        `Unsafe or invalid context link target for kind "${link.kind}"`,
        { kind: link.kind },
      )
    }
  }
}

function normalizeOptionalNextAction(
  input: string | null | undefined,
  fallback: string | null,
): string | null {
  if (input === undefined) return fallback
  if (input === null) return null
  const trimmed = input.trim()
  return trimmed === '' ? null : trimmed
}

function resolveUndoOpForCheckin(status: TaskStatus): string {
  if (status === 'completed') return 'complete'
  if (status === 'cancelled') return 'cancel'
  return 'checkin'
}

function terminalSortRank(status: TaskStatus): number {
  return isTerminalStatus(status) ? 1 : 0
}

function parentFirstRank(parentId: TaskId | null): number {
  return parentId === null ? 0 : 1
}

function validateDeadlineDate(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null || raw.trim() === '') return null
  const trimmed = raw.trim()
  if (parseIsoDate(trimmed) === null) {
    throw new TaskError('task/bad-request', `Invalid deadline date "${raw}"`)
  }
  return trimmed
}

/**
 * Core domain service implementing `oh-my-task` invariants:
 * - Hard leaf-task Follow-up Triad gate (ADR-0001)
 * - 2-level parent/subtask aggregation and last-subtask acceptance transition
 * - Immutable Check-in timeline with triad snapshots
 * - Schedule-anchored recurrence on standalone tasks
 * - First-class Person registry with auto-creation, merge, and archive
 * - Atomic undo snapshots for single and batch mutations
 */
export class TaskDomainService {
  private readonly store: TaskSqliteStore
  private readonly now: () => number

  constructor(store: TaskSqliteStore, options: TaskDomainOptions = {}) {
    this.store = store
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Return the active SQLite database file path.
   * @returns Absolute database path.
   */
  getStoragePath(): string {
    return this.store.getFilePath()
  }

  /**
   * Compute hydrated views for all tasks in memory for consistent queries, counts, and briefings.
   */
  private loadHydratedIndex(): {
    readonly nowMs: number
    readonly projectsById: Map<ProjectId, ProjectRecord>
    readonly peopleById: Map<PersonId, PersonRecord>
    readonly tasksById: Map<TaskId, TaskRecord>
    readonly childrenByParent: Map<TaskId, TaskRecord[]>
    readonly viewsById: Map<TaskId, TaskView>
    readonly allViews: TaskView[]
  } {
    const nowMs = this.now()
    const projects = this.store.listProjects(true)
    const people = this.store.listPeople(true)
    const tasks = this.store.listAllTasks()
    const allCheckins = this.store.listAllCheckins()

    const projectsById = new Map<ProjectId, ProjectRecord>()
    for (const p of projects) projectsById.set(p.id, p)

    const peopleById = new Map<PersonId, PersonRecord>()
    for (const person of people) peopleById.set(person.id, person)

    const tasksById = new Map<TaskId, TaskRecord>()
    const childrenByParent = new Map<TaskId, TaskRecord[]>()
    for (const t of tasks) {
      tasksById.set(t.id, t)
      if (t.parentId !== null) {
        const list = childrenByParent.get(t.parentId) ?? []
        list.push(t)
        childrenByParent.set(t.parentId, list)
      }
    }

    const latestCheckinByTask = new Map<TaskId, { readonly count: number; readonly latest: CheckinRecord }>()
    for (const c of allCheckins) {
      const existing = latestCheckinByTask.get(c.taskId)
      if (existing === undefined) {
        latestCheckinByTask.set(c.taskId, { count: 1, latest: c })
      } else {
        latestCheckinByTask.set(c.taskId, { count: existing.count + 1, latest: existing.latest })
      }
    }

    const viewsById = new Map<TaskId, TaskView>()
    const allViews: TaskView[] = []

    for (const t of tasks) {
      const children = childrenByParent.get(t.id) ?? []
      let activeChildrenCount = 0
      let completedChildrenCount = 0
      let cancelledChildrenCount = 0
      let earliestChildFollowUp: FollowUpTime | null = null
      const involvedMap = new Map<PersonId, PersonRecord>()

      for (const child of children) {
        if (child.status === 'completed') {
          completedChildrenCount += 1
        } else if (child.status === 'cancelled') {
          cancelledChildrenCount += 1
        } else {
          activeChildrenCount += 1
          if (child.followUp !== null) {
            if (earliestChildFollowUp === null || compareFollowUp(child.followUp, earliestChildFollowUp) < 0) {
              earliestChildFollowUp = child.followUp
            }
          }
          if (child.actorId !== null) {
            const p = peopleById.get(child.actorId)
            if (p !== undefined) involvedMap.set(p.id, p)
          }
        }
      }

      const hasActiveChildren = activeChildrenCount > 0
      const isLeaf = !hasActiveChildren
      const childProgress: ChildProgress = {
        total: children.length,
        active: activeChildrenCount,
        completed: completedChildrenCount,
        cancelled: cancelledChildrenCount,
      }

      const actor = t.actorId !== null ? (peopleById.get(t.actorId) ?? null) : null
      const ownerResolvedId = t.ownerId ?? t.actorId
      const owner = ownerResolvedId !== null ? (peopleById.get(ownerResolvedId) ?? null) : null
      if (!hasActiveChildren && actor !== null) {
        involvedMap.set(actor.id, actor)
      }

      const effectiveFollowUp = hasActiveChildren ? earliestChildFollowUp : t.followUp
      const dueBucket = isUnfinishedStatus(t.status)
        ? classifyFollowUpBucket(effectiveFollowUp, nowMs)
        : 'none'
      const { isDeadlineOverdue, isFollowUpAfterDeadline } = isUnfinishedStatus(t.status)
        ? evaluateDeadlineRisk(t.deadlineDate, effectiveFollowUp, nowMs)
        : { isDeadlineOverdue: false, isFollowUpAfterDeadline: false }

      const project = t.projectId !== null ? (projectsById.get(t.projectId) ?? null) : null
      const parent = t.parentId !== null ? (tasksById.get(t.parentId) ?? null) : null
      const checkinMeta = latestCheckinByTask.get(t.id)

      const view: TaskView = {
        ...t,
        projectName: project?.name ?? null,
        projectColor: project?.color ?? null,
        parentTitle: parent?.title ?? null,
        actor,
        owner,
        hasActiveChildren,
        isLeaf,
        childProgress,
        effectiveFollowUp,
        dueBucket,
        isDeadlineOverdue,
        isFollowUpAfterDeadline,
        involvedActors: [...involvedMap.values()],
        lastCheckinAt: checkinMeta?.latest.createdAt ?? null,
        lastCheckinSummary: checkinMeta?.latest.summary ?? null,
        checkinCount: checkinMeta?.count ?? 0,
      }
      viewsById.set(t.id, view)
      allViews.push(view)
    }

    return { nowMs, projectsById, peopleById, tasksById, childrenByParent, viewsById, allViews }
  }

  private computeCountsFromViews(views: readonly TaskView[]): TaskCounts {
    let overdue = 0
    let dueToday = 0
    let needsClarification = 0
    let tracking = 0
    let blocked = 0
    let onHold = 0
    let completed = 0
    let cancelled = 0
    let ballInMyCourt = 0
    let waitingOnOthers = 0

    for (const v of views) {
      if (v.status === 'completed') {
        completed += 1
        continue
      }
      if (v.status === 'cancelled') {
        cancelled += 1
        continue
      }
      // Unfinished counts track actionable leaf tasks (and clarifying items without active children).
      if (v.status === 'needs_clarification') {
        if (v.isLeaf) needsClarification += 1
        continue
      }
      if (v.status === 'tracking') tracking += 1
      else if (v.status === 'blocked') blocked += 1
      else if (v.status === 'on_hold') onHold += 1

      if (!v.isLeaf) continue
      if (v.dueBucket === 'overdue') overdue += 1
      else if (v.dueBucket === 'due_today') dueToday += 1

      if (v.actorId === SELF_PERSON_ID) ballInMyCourt += 1
      else if (v.actorId !== null) waitingOnOthers += 1
    }

    return {
      overdue,
      dueToday,
      needsClarification,
      badgeTotal: overdue + dueToday + needsClarification,
      tracking,
      blocked,
      onHold,
      completed,
      cancelled,
      ballInMyCourt,
      waitingOnOthers,
    }
  }

  /**
   * Compute live dashboard and sidebar badge counts.
   * @returns Current {@link TaskCounts}.
   */
  getCounts(): TaskCounts {
    const { allViews } = this.loadHydratedIndex()
    return this.computeCountsFromViews(allViews)
  }

  /**
   * Query tasks across workspace views (`today_queue`, `by_person`, `all_active`, `archive`, etc.).
   * @param rawReq - Query filter and pagination parameters.
   * @returns Paginated matching tasks plus global counts.
   */
  queryTasks(rawReq: Partial<TasksQueryRequest> = {}): TasksQueryResponse {
    const view = rawReq.view ?? 'today_queue'
    const { allViews } = this.loadHydratedIndex()
    const counts = this.computeCountsFromViews(allViews)

    const searchLower = rawReq.search?.trim().toLowerCase() ?? ''
    const tagLower = rawReq.tag?.trim().toLowerCase() ?? ''

    const filtered = allViews.filter((task) => {
      if (view === 'today_queue') {
        if (!isUnfinishedStatus(task.status) || !task.isLeaf) return false
        if (
          task.status !== 'needs_clarification'
          && task.dueBucket !== 'overdue'
          && task.dueBucket !== 'due_today'
        ) {
          return false
        }
      } else if (view === 'needs_clarification') {
        if (task.status !== 'needs_clarification') return false
      } else if (view === 'overdue') {
        if (!isTrackedStatus(task.status) || !task.isLeaf || task.dueBucket !== 'overdue') return false
      } else if (view === 'due_today') {
        if (!isTrackedStatus(task.status) || !task.isLeaf || task.dueBucket !== 'due_today') return false
      } else if (view === 'upcoming') {
        if (!isTrackedStatus(task.status) || !task.isLeaf || task.dueBucket !== 'upcoming') return false
      } else if (view === 'by_person') {
        if (!isUnfinishedStatus(task.status) || !task.isLeaf) return false
      } else if (view === 'all_active') {
        if (!isUnfinishedStatus(task.status)) return false
        if (rawReq.includeSubtasks === false && task.parentId !== null) return false
      } else if (view === 'archive') {
        if (!isTerminalStatus(task.status)) return false
      }

      if (rawReq.projectId !== undefined && rawReq.projectId !== '') {
        if (rawReq.projectId === '__unassigned__') {
          if (task.projectId !== null) return false
        } else if (task.projectId !== rawReq.projectId) {
          return false
        }
      }
      if (rawReq.actorId !== undefined && rawReq.actorId !== '') {
        const matchesActor = task.actorId === rawReq.actorId
          || task.involvedActors.some(p => p.id === rawReq.actorId)
        if (!matchesActor) return false
      }
      if (rawReq.ownerId !== undefined && rawReq.ownerId !== '') {
        if ((task.ownerId ?? task.actorId) !== rawReq.ownerId) return false
      }
      if (rawReq.status !== undefined && task.status !== rawReq.status) return false
      if (rawReq.priority !== undefined && task.priority !== rawReq.priority) return false
      if (tagLower !== '' && !task.tags.some(t => t.toLowerCase() === tagLower)) return false
      if (rawReq.ballInMyCourtOnly === true && task.actorId !== SELF_PERSON_ID) return false
      if (rawReq.waitingOnOthersOnly === true && (task.actorId === null || task.actorId === SELF_PERSON_ID)) {
        return false
      }
      if (searchLower !== '') {
        const hay = [
          task.title,
          task.description,
          task.nextAction ?? '',
          task.actor?.name ?? '',
          task.owner?.name ?? '',
          task.projectName ?? '',
          task.tags.join(' '),
          task.lastCheckinSummary ?? '',
        ].join(' ').toLowerCase()
        if (!hay.includes(searchLower)) return false
      }
      return true
    })

    const sorted = [...filtered].sort((a, b) => {
      if (view === 'archive') {
        const ta = a.completedAt ?? a.cancelledAt ?? a.updatedAt
        const tb = b.completedAt ?? b.cancelledAt ?? b.updatedAt
        return tb - ta
      }
      // Order: needs_clarification -> overdue -> due_today -> upcoming -> none, then followUp asc, then priority asc.
      const rank = (t: TaskView): number => {
        if (t.status === 'needs_clarification') return 0
        if (t.dueBucket === 'overdue') return 1
        if (t.dueBucket === 'due_today') return 2
        if (t.dueBucket === 'upcoming') return 3
        return 4
      }
      const rDiff = rank(a) - rank(b)
      if (rDiff !== 0) return rDiff
      const fDiff = compareFollowUp(a.effectiveFollowUp, b.effectiveFollowUp)
      if (fDiff !== 0) return fDiff
      const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
      if (pDiff !== 0) return pDiff
      return b.updatedAt - a.updatedAt
    })

    const offset = rawReq.offset ?? 0
    const limit = rawReq.limit ?? 200
    const items = sorted.slice(offset, offset + limit)

    return {
      items,
      total: sorted.length,
      counts,
    }
  }

  /**
   * Retrieve complete details for one task including parent summary, subtasks, and immutable Check-in timeline.
   * @param taskId - Target task ID.
   * @returns Hydrated {@link TaskDetailView}.
   */
  getTaskDetail(taskId: TaskId): TaskDetailView {
    const { viewsById, childrenByParent } = this.loadHydratedIndex()
    const task = viewsById.get(taskId)
    if (task === undefined) {
      throw new TaskError('task/not-found', `Task "${taskId}" not found`, { taskId })
    }
    const parent = task.parentId !== null ? (viewsById.get(task.parentId) ?? null) : null
    const rawSubs = childrenByParent.get(taskId) ?? []
    const subtasks = rawSubs
      .map(sub => viewsById.get(sub.id))
      .filter((v): v is TaskView => v !== undefined)
      .sort((a, b) => {
        const termDiff = terminalSortRank(a.status) - terminalSortRank(b.status)
        if (termDiff !== 0) return termDiff
        const fDiff = compareFollowUp(a.effectiveFollowUp, b.effectiveFollowUp)
        if (fDiff !== 0) return fDiff
        return a.createdAt - b.createdAt
      })
    const checkins = this.store.listCheckinsForTask(taskId)
    return { task, parent, subtasks, checkins }
  }

  /**
   * Build the structured Daily Follow-up Briefing snapshot used by both UI summaries and AI briefing tools.
   * @returns Complete {@link DailyBriefingData}.
   */
  getDailyBriefing(): DailyBriefingData {
    const { nowMs, allViews, peopleById } = this.loadHydratedIndex()
    const counts = this.computeCountsFromViews(allViews)
    const todayDate = formatLocalDate(nowMs)

    const needsClarification = allViews
      .filter(v => v.status === 'needs_clarification' && v.isLeaf)
      .sort((a, b) => b.updatedAt - a.updatedAt)

    const overdue = allViews
      .filter(v => isTrackedStatus(v.status) && v.isLeaf && v.dueBucket === 'overdue')
      .sort((a, b) => compareFollowUp(a.effectiveFollowUp, b.effectiveFollowUp))

    const dueToday = allViews
      .filter(v => isTrackedStatus(v.status) && v.isLeaf && v.dueBucket === 'due_today')
      .sort((a, b) => compareFollowUp(a.effectiveFollowUp, b.effectiveFollowUp))

    const deadlineRisks = allViews
      .filter(v => isUnfinishedStatus(v.status) && (v.isDeadlineOverdue || v.isFollowUpAfterDeadline))
      .sort((a, b) => (a.deadlineDate ?? '').localeCompare(b.deadlineDate ?? ''))

    const grouped = new Map<PersonId, TaskView[]>()
    for (const v of allViews) {
      if (!isUnfinishedStatus(v.status) || !v.isLeaf || v.actorId === null) continue
      const list = grouped.get(v.actorId) ?? []
      list.push(v)
      grouped.set(v.actorId, list)
    }

    const byPerson: ByPersonGroup[] = []
    for (const [personId, tasks] of grouped.entries()) {
      const person = peopleById.get(personId)
      if (person === undefined) continue
      const sortedTasks = [...tasks].sort((a, b) => compareFollowUp(a.effectiveFollowUp, b.effectiveFollowUp))
      const overdueCount = sortedTasks.filter(t => t.dueBucket === 'overdue').length
      const dueTodayCount = sortedTasks.filter(t => t.dueBucket === 'due_today').length
      byPerson.push({
        person,
        overdueCount,
        dueTodayCount,
        activeCount: sortedTasks.length,
        tasks: sortedTasks,
      })
    }
    byPerson.sort((a, b) => {
      if (a.overdueCount !== b.overdueCount) return b.overdueCount - a.overdueCount
      if (a.dueTodayCount !== b.dueTodayCount) return b.dueTodayCount - a.dueTodayCount
      if (a.person.isSelf !== b.person.isSelf) return a.person.isSelf ? -1 : 1
      return b.activeCount - a.activeCount
    })

    return {
      generatedAt: nowMs,
      todayDate,
      counts,
      needsClarification,
      overdue,
      dueToday,
      deadlineRisks,
      byPerson,
    }
  }

  // --- Person & Project Resolution ---

  private resolvePersonRef(
    id?: string | null,
    name?: string | null,
    autoCreate = true,
  ): PersonRecord | null {
    if (id !== undefined && id !== null && id.trim() !== '') {
      const found = this.store.getPerson(id.trim() as PersonId)
      if (found === null) {
        throw new TaskError('task/person-not-found', `Person "${id}" not found`, { personId: id })
      }
      return found
    }
    const cleanName = name?.trim() ?? ''
    if (cleanName === '') return null

    const lower = cleanName.toLowerCase()
    const allPeople = this.store.listPeople(true)
    const exactMatch = allPeople.find(
      p => p.name.toLowerCase() === lower || p.aliases.some(a => a.toLowerCase() === lower),
    )
    if (exactMatch !== undefined) {
      return exactMatch
    }
    if (!autoCreate) {
      throw new TaskError('task/person-not-found', `Person "${cleanName}" not found`, { name: cleanName })
    }
    const now = this.now()
    const created: PersonRecord = {
      id: newPersonId(),
      isSelf: false,
      name: cleanName,
      aliases: [],
      team: '',
      role: '',
      imChannel: null,
      imHandle: '',
      notes: '',
      archived: false,
      createdAt: now,
      updatedAt: now,
    }
    this.store.savePerson(created)
    return created
  }

  private resolveProjectRef(
    id?: string | null,
    name?: string | null,
  ): ProjectRecord | null {
    if (id !== undefined && id !== null && id.trim() !== '') {
      const found = this.store.getProject(id.trim() as ProjectId)
      if (found === null) {
        throw new TaskError('task/project-not-found', `Project "${id}" not found`, { projectId: id })
      }
      return found
    }
    const cleanName = name?.trim() ?? ''
    if (cleanName === '') return null
    const existing = this.store.findProjectByName(cleanName)
    if (existing !== null) return existing
    const now = this.now()
    const existingCount = this.store.listProjects(true).length
    const color = PROJECT_COLORS[existingCount % PROJECT_COLORS.length] ?? '#2563EB'
    const created: ProjectRecord = {
      id: newProjectId(),
      name: cleanName,
      description: '',
      color,
      archived: false,
      createdAt: now,
      updatedAt: now,
    }
    this.store.saveProject(created)
    return created
  }

  private makeSnapshot(task: TaskRecord): CheckinSnapshot {
    const actor = task.actorId !== null ? this.store.getPerson(task.actorId) : null
    return {
      status: task.status,
      nextAction: task.nextAction,
      actorId: task.actorId,
      actorName: actor?.name ?? null,
      followUp: task.followUp,
    }
  }

  private captureUndoSnapshot(taskIds: readonly TaskId[]): UndoTaskSnapshot[] {
    const unique = [...new Set(taskIds)]
    return unique.map((id) => {
      const task = this.store.getTask(id)
      if (task === null) {
        return { existed: false, task: null, checkins: [] }
      }
      return {
        existed: true,
        task,
        checkins: this.store.listCheckinsForTask(id),
      }
    })
  }

  private recordUndo(op: string, summary: string, payload: StoredUndoPayload): UndoEntryId {
    const undoId = newUndoId()
    const taskIds = [
      ...new Set([
        ...payload.tasks.filter(t => t.task !== null).map(t => t.task!.id),
        ...payload.createdTaskIds,
      ]),
    ]
    this.store.insertUndoEntry({
      undoId,
      op,
      summary,
      taskIds,
      createdAt: this.now(),
      revertedAt: null,
      payload,
    })
    return undoId
  }

  private resolveOptionalPersonIdUpdate(
    existingId: PersonId | null,
    id: string | null | undefined,
    name: string | undefined,
  ): PersonId | null {
    if (id === undefined && name === undefined) return existingId
    if (id === null) return null
    return this.resolvePersonRef(id, name, true)?.id ?? null
  }

  private resolveOptionalProjectIdUpdate(
    existingId: ProjectId | null,
    id: string | null | undefined,
    name: string | undefined,
  ): ProjectId | null {
    if (id === undefined && name === undefined) return existingId
    if (id === null) return null
    return this.resolveProjectRef(id, name)?.id ?? null
  }

  private hasActiveSubtasks(taskId: TaskId): boolean {
    const subs = this.store.listSubtasks(taskId)
    return subs.some(s => isUnfinishedStatus(s.status))
  }

  // --- Task Mutations ---

  /**
   * Create a new task or subtask while strictly enforcing the leaf Follow-up Triad invariant.
   * @param req - Creation request.
   * @returns Created task view, optional undo ID, and updated counts.
   */
  createTask(req: TasksCreateRequest): TaskMutationResponse {
    return this.store.transaction(() => {
      const now = this.now()
      let parent: TaskRecord | null = null
      if (req.parentId !== undefined && req.parentId !== null) {
        parent = this.store.getTask(req.parentId as TaskId)
        if (parent === null) {
          throw new TaskError('task/not-found', `Parent task "${req.parentId}" not found`, { parentId: req.parentId })
        }
        if (parent.parentId !== null) {
          throw new TaskError(
            'task/parent-depth-exceeded',
            'Subtasks cannot be nested beyond two levels',
            { parentId: parent.id },
          )
        }
        if (parent.recurrenceKind !== 'none') {
          throw new TaskError(
            'task/recurrence-disallowed',
            'Cannot add subtasks to a recurring task; clear its recurrence rule first',
            { parentId: parent.id },
          )
        }
      }

      const recurrenceKind = req.recurrenceKind ?? 'none'
      if (recurrenceKind !== 'none' && parent !== null) {
        throw new TaskError(
          'task/recurrence-disallowed',
          'Recurrence rules are only supported on standalone tasks, not subtasks',
        )
      }

      validateContextLinks(req.links)
      const project = req.projectId === null
        ? null
        : (this.resolveProjectRef(req.projectId, req.projectName) ?? (parent?.projectId ? this.store.getProject(parent.projectId) : null))

      const actor = this.resolvePersonRef(req.actorId, req.actorName, true)
      const owner = this.resolvePersonRef(req.ownerId, req.ownerName, true)
      const followUp = resolveFollowUpInput(req.followUp) ?? null
      const nextAction = req.nextAction !== undefined && req.nextAction !== null && req.nextAction.trim() !== ''
        ? req.nextAction.trim()
        : null
      const deadlineDate = validateDeadlineDate(req.deadlineDate) ?? null

      const triadCheck = validateLeafTriad('tracking', false, {
        nextAction,
        actorId: actor?.id ?? null,
        followUp,
      })

      const targetStatus: TaskStatus = req.status ?? (triadCheck.ok ? 'tracking' : 'needs_clarification')
      const finalValidation = validateLeafTriad(targetStatus, false, {
        nextAction,
        actorId: actor?.id ?? null,
        followUp,
      })
      if (!finalValidation.ok) {
        throw new TaskError(
          'task/triad-required',
          `Active task requires complete Follow-up Triad; missing: ${finalValidation.missing.join(', ')}`,
          { missing: finalValidation.missing },
        )
      }

      const taskId = newTaskId()
      const task: TaskRecord = {
        id: taskId,
        projectId: project?.id ?? null,
        parentId: parent?.id ?? null,
        title: req.title.trim(),
        description: req.description?.trim() ?? '',
        status: targetStatus,
        nextAction,
        actorId: actor?.id ?? null,
        followUp,
        ownerId: owner?.id ?? null,
        deadlineDate,
        priority: req.priority ?? 'p2',
        tags: normalizeTags(req.tags),
        sourceChannel: req.sourceChannel ?? 'manual',
        delegatedAt: req.delegatedAt ?? now,
        links: req.links ?? [],
        recurrenceKind,
        recurrenceSeriesId: recurrenceKind !== 'none' ? `series_${randomUUID().slice(0, 8)}` : null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        cancelledAt: null,
      }

      this.store.saveTask(task)

      // If parent was in needs_clarification and now has an active tracked subtask, promote parent to tracking.
      const affectedParentSnapshots: UndoTaskSnapshot[] = []
      if (parent !== null && parent.status === 'needs_clarification' && isTrackedStatus(targetStatus)) {
        affectedParentSnapshots.push(...this.captureUndoSnapshot([parent.id]))
        this.store.saveTask({
          ...parent,
          status: 'tracking',
          updatedAt: now,
        })
      }

      let undoId: UndoEntryId | undefined
      if (req.recordUndo !== false) {
        undoId = this.recordUndo('create', `创建任务「${task.title}」`, {
          tasks: affectedParentSnapshots,
          createdTaskIds: [task.id],
        })
      }

      const { viewsById, allViews } = this.loadHydratedIndex()
      return {
        task: viewsById.get(task.id)!,
        ...(parent !== null ? { parentTask: viewsById.get(parent.id) } : {}),
        ...(undoId !== undefined ? { undoId } : {}),
        counts: this.computeCountsFromViews(allViews),
      }
    })
  }

  /**
   * Update mutable task metadata or triad fields while maintaining leaf triad and recurrence invariants.
   * @param req - Update patch.
   * @returns Updated task view, optional undo ID, and counts.
   */
  updateTask(req: TasksUpdateRequest): TaskMutationResponse {
    return this.store.transaction(() => {
      const existing = this.store.getTask(req.taskId as TaskId)
      if (existing === null) {
        throw new TaskError('task/not-found', `Task "${req.taskId}" not found`, { taskId: req.taskId })
      }
      if (isTerminalStatus(existing.status)) {
        throw new TaskError('task/bad-request', 'Reopen a completed or cancelled task before editing it')
      }

      const now = this.now()
      const hasActiveChildren = this.hasActiveSubtasks(existing.id)
      const allChildren = this.store.listSubtasks(existing.id)

      const nextRecurrence = req.recurrenceKind ?? existing.recurrenceKind
      if (nextRecurrence !== 'none' && (existing.parentId !== null || allChildren.length > 0)) {
        throw new TaskError(
          'task/recurrence-disallowed',
          'Recurrence rules are only supported on standalone tasks without parent or subtasks',
        )
      }

      validateContextLinks(req.links)

      const nextProjectId = this.resolveOptionalProjectIdUpdate(existing.projectId, req.projectId, req.projectName)
      const nextActorId = this.resolveOptionalPersonIdUpdate(existing.actorId, req.actorId, req.actorName)
      const nextOwnerId = this.resolveOptionalPersonIdUpdate(existing.ownerId, req.ownerId, req.ownerName)
      const nextAction = normalizeOptionalNextAction(req.nextAction, existing.nextAction)

      const resolvedFollowUp = resolveFollowUpInput(req.followUp)
      const nextFollowUp = resolvedFollowUp === undefined ? existing.followUp : resolvedFollowUp
      const nextDeadline = req.deadlineDate === undefined
        ? existing.deadlineDate
        : (validateDeadlineDate(req.deadlineDate) ?? null)

      const nextStatus: TaskStatus = req.status ?? existing.status
      if (nextStatus === 'needs_clarification' && hasActiveChildren) {
        throw new TaskError(
          'task/has-active-subtasks',
          'Cannot move a parent task with active subtasks back to needs_clarification',
          { taskId: existing.id },
        )
      }
      const triadCheck = validateLeafTriad(nextStatus, hasActiveChildren, {
        nextAction,
        actorId: nextActorId,
        followUp: nextFollowUp,
      })
      if (!triadCheck.ok) {
        throw new TaskError(
          'task/triad-required',
          `Active leaf task requires complete Follow-up Triad; missing: ${triadCheck.missing.join(', ')}`,
          { missing: triadCheck.missing },
        )
      }

      const undoSnapshots = this.captureUndoSnapshot([existing.id])
      const updated: TaskRecord = {
        ...existing,
        title: req.title !== undefined ? req.title.trim() : existing.title,
        description: req.description !== undefined ? req.description.trim() : existing.description,
        projectId: nextProjectId,
        status: nextStatus,
        nextAction,
        actorId: nextActorId,
        followUp: nextFollowUp,
        ownerId: nextOwnerId,
        deadlineDate: nextDeadline,
        priority: req.priority ?? existing.priority,
        tags: req.tags !== undefined ? normalizeTags(req.tags) : existing.tags,
        sourceChannel: req.sourceChannel ?? existing.sourceChannel,
        links: req.links !== undefined ? req.links : existing.links,
        recurrenceKind: nextRecurrence,
        recurrenceSeriesId: nextRecurrence === 'none'
          ? null
          : (existing.recurrenceSeriesId ?? `series_${randomUUID().slice(0, 8)}`),
        updatedAt: now,
      }

      this.store.saveTask(updated)

      let undoId: UndoEntryId | undefined
      if (req.recordUndo !== false) {
        undoId = this.recordUndo('update', `更新任务「${updated.title}」`, {
          tasks: undoSnapshots,
          createdTaskIds: [],
        })
      }

      const { viewsById, allViews } = this.loadHydratedIndex()
      return {
        task: viewsById.get(updated.id)!,
        ...(undoId !== undefined ? { undoId } : {}),
        counts: this.computeCountsFromViews(allViews),
      }
    })
  }

  /**
   * Record a Check-in progress entry and atomically advance the Follow-up Triad or terminate the task.
   * @param req - Check-in details, updated triad or terminal status, and optional parent resolution.
   * @returns Updated task, Check-in record, any spawned recurring occurrence, and parent state.
   */
  checkinTask(req: TasksCheckinRequest): TaskMutationResponse {
    return this.store.transaction(() => {
      const existing = this.store.getTask(req.taskId as TaskId)
      if (existing === null) {
        throw new TaskError('task/not-found', `Task "${req.taskId}" not found`, { taskId: req.taskId })
      }
      if (isTerminalStatus(existing.status)) {
        throw new TaskError('task/bad-request', 'Cannot check in on a completed or cancelled task')
      }

      const now = this.now()
      const targetStatus: TaskStatus = req.status ?? (existing.status === 'needs_clarification' ? 'tracking' : existing.status)
      const hasActiveChildren = this.hasActiveSubtasks(existing.id)
      const source: CheckinSource = req.source ?? 'manual'

      const beforeSnap = this.makeSnapshot(existing)
      const snapshotIds: TaskId[] = [existing.id]
      if (existing.parentId !== null) snapshotIds.push(existing.parentId)
      const undoSnapshots = this.captureUndoSnapshot(snapshotIds)

      const nextAction = normalizeOptionalNextAction(req.nextAction, existing.nextAction)
      const nextActorId = this.resolveOptionalPersonIdUpdate(existing.actorId, req.actorId, req.actorName)
      const resolvedFollowUp = resolveFollowUpInput(req.followUp)
      const nextFollowUp = resolvedFollowUp === undefined ? existing.followUp : resolvedFollowUp

      if (targetStatus === 'completed' && hasActiveChildren) {
        throw new TaskError(
          'task/has-active-subtasks',
          'Cannot complete a parent task while unfinished subtasks remain active; complete, cancel, or promote subtasks first',
          { taskId: existing.id },
        )
      }
      if (targetStatus === 'needs_clarification' && hasActiveChildren) {
        throw new TaskError(
          'task/has-active-subtasks',
          'Cannot move a parent task with active subtasks back to needs_clarification',
          { taskId: existing.id },
        )
      }

      if (isTrackedStatus(targetStatus)) {
        const check = validateLeafTriad(targetStatus, hasActiveChildren, {
          nextAction,
          actorId: nextActorId,
          followUp: nextFollowUp,
        })
        if (!check.ok) {
          throw new TaskError(
            'task/triad-required',
            `Check-in on unfinished leaf task requires complete Follow-up Triad; missing: ${check.missing.join(', ')}`,
            { missing: check.missing },
          )
        }
      }

      const updated: TaskRecord = {
        ...existing,
        status: targetStatus,
        nextAction,
        actorId: nextActorId,
        followUp: nextFollowUp,
        updatedAt: now,
        completedAt: targetStatus === 'completed' ? now : existing.completedAt,
        cancelledAt: targetStatus === 'cancelled' ? now : existing.cancelledAt,
      }
      this.store.saveTask(updated)

      const afterSnap = this.makeSnapshot(updated)
      const checkin: CheckinRecord = {
        id: newCheckinId(),
        taskId: updated.id,
        createdAt: now,
        summary: req.summary.trim(),
        source,
        before: beforeSnap,
        after: afterSnap,
      }
      this.store.insertCheckin(checkin)

      const createdTaskIds: TaskId[] = []
      let spawnedId: TaskId | undefined
      if (
        targetStatus === 'completed'
        && updated.parentId === null
        && updated.recurrenceKind !== 'none'
        && updated.followUp !== null
        && this.store.listSubtasks(updated.id).length === 0
      ) {
        const spawned = this.spawnNextRecurrence(updated, now)
        spawnedId = spawned.id
        createdTaskIds.push(spawned.id)
      }

      let parentBecameLeafWithoutClosure = false
      if (isTerminalStatus(targetStatus) && updated.parentId !== null) {
        parentBecameLeafWithoutClosure = this.reconcileParentAfterChildClosed(
          updated.parentId,
          req.parentResolution,
          source,
          now,
          'child_closed',
        )
      }

      let undoId: UndoEntryId | undefined
      if (req.recordUndo !== false) {
        undoId = this.recordUndo(
          resolveUndoOpForCheckin(targetStatus),
          `跟进「${updated.title}」`,
          { tasks: undoSnapshots, createdTaskIds },
        )
      }

      const { viewsById, allViews } = this.loadHydratedIndex()
      return {
        task: viewsById.get(updated.id)!,
        checkin,
        ...(spawnedId !== undefined ? { spawnedTask: viewsById.get(spawnedId) } : {}),
        ...(updated.parentId !== null ? { parentTask: viewsById.get(updated.parentId) } : {}),
        parentBecameLeafWithoutClosure,
        ...(undoId !== undefined ? { undoId } : {}),
        counts: this.computeCountsFromViews(allViews),
      }
    })
  }

  /**
   * Mark a task completed (spawning next occurrence if recurring and reconciling parent if last active subtask).
   */
  completeTask(req: {
    readonly taskId: string
    readonly summary?: string
    readonly source?: CheckinSource
    readonly parentResolution?: TasksCheckinRequest['parentResolution']
    readonly recordUndo?: boolean
  }): TaskMutationResponse {
    return this.checkinTask({
      taskId: req.taskId,
      summary: req.summary?.trim() || '标记任务已完成',
      source: req.source ?? 'manual',
      status: 'completed',
      parentResolution: req.parentResolution,
      recordUndo: req.recordUndo,
    })
  }

  /**
   * Mark a task cancelled (stopping recurrence series and reconciling parent if last active subtask).
   */
  cancelTask(req: {
    readonly taskId: string
    readonly summary?: string
    readonly source?: CheckinSource
    readonly parentResolution?: TasksCheckinRequest['parentResolution']
    readonly recordUndo?: boolean
  }): TaskMutationResponse {
    return this.checkinTask({
      taskId: req.taskId,
      summary: req.summary?.trim() || '取消任务，停止跟进',
      source: req.source ?? 'manual',
      status: 'cancelled',
      parentResolution: req.parentResolution,
      recordUndo: req.recordUndo,
    })
  }

  /**
   * Reopen a completed or cancelled task back into an unfinished state (enforcing leaf triad if tracked).
   */
  reopenTask(req: {
    readonly taskId: string
    readonly status?: 'needs_clarification' | 'tracking' | 'blocked' | 'on_hold'
    readonly nextAction?: string | null
    readonly actorId?: string | null
    readonly actorName?: string
    readonly followUp?: TasksCreateRequest['followUp']
    readonly summary?: string
    readonly recordUndo?: boolean
  }): TaskMutationResponse {
    return this.store.transaction(() => {
      const existing = this.store.getTask(req.taskId as TaskId)
      if (existing === null) {
        throw new TaskError('task/not-found', `Task "${req.taskId}" not found`, { taskId: req.taskId })
      }
      const now = this.now()
      const hasActiveChildren = this.hasActiveSubtasks(existing.id)
      const targetStatus = req.status ?? 'tracking'
      const nextAction = normalizeOptionalNextAction(req.nextAction, existing.nextAction)
      const nextActorId = this.resolveOptionalPersonIdUpdate(existing.actorId, req.actorId, req.actorName)
      const resolvedFollowUp = resolveFollowUpInput(req.followUp)
      const nextFollowUp = resolvedFollowUp === undefined ? existing.followUp : resolvedFollowUp

      const triadCheck = validateLeafTriad(targetStatus, hasActiveChildren, {
        nextAction,
        actorId: nextActorId,
        followUp: nextFollowUp,
      })
      if (!triadCheck.ok) {
        throw new TaskError(
          'task/triad-required',
          `Reopening into tracked state requires complete Follow-up Triad; missing: ${triadCheck.missing.join(', ')}`,
          { missing: triadCheck.missing },
        )
      }

      const beforeSnap = this.makeSnapshot(existing)
      const undoSnapshots = this.captureUndoSnapshot([existing.id])
      const updated: TaskRecord = {
        ...existing,
        status: targetStatus,
        nextAction,
        actorId: nextActorId,
        followUp: nextFollowUp,
        updatedAt: now,
        completedAt: null,
        cancelledAt: null,
      }
      this.store.saveTask(updated)

      const checkin: CheckinRecord = {
        id: newCheckinId(),
        taskId: updated.id,
        createdAt: now,
        summary: req.summary?.trim() || '重新开启任务',
        source: 'manual',
        before: beforeSnap,
        after: this.makeSnapshot(updated),
      }
      this.store.insertCheckin(checkin)

      let undoId: UndoEntryId | undefined
      if (req.recordUndo !== false) {
        undoId = this.recordUndo('reopen', `重新开启「${updated.title}」`, {
          tasks: undoSnapshots,
          createdTaskIds: [],
        })
      }

      const { viewsById, allViews } = this.loadHydratedIndex()
      return {
        task: viewsById.get(updated.id)!,
        checkin,
        ...(undoId !== undefined ? { undoId } : {}),
        counts: this.computeCountsFromViews(allViews),
      }
    })
  }

  /**
   * Delete a task with explicit subtask handling (`cascade` or `promote`) and full undo snapshot.
   */
  deleteTask(req: {
    readonly taskId: string
    readonly subtaskStrategy?: 'cascade' | 'promote'
    readonly recordUndo?: boolean
  }): TaskDeleteResponse {
    return this.store.transaction(() => {
      const existing = this.store.getTask(req.taskId as TaskId)
      if (existing === null) {
        throw new TaskError('task/not-found', `Task "${req.taskId}" not found`, { taskId: req.taskId })
      }
      const now = this.now()
      const strategy = req.subtaskStrategy ?? 'cascade'
      const subtasks = this.store.listSubtasks(existing.id)

      const snapshotIds: TaskId[] = [existing.id, ...subtasks.map(s => s.id)]
      if (existing.parentId !== null) snapshotIds.push(existing.parentId)
      const undoSnapshots = this.captureUndoSnapshot(snapshotIds)

      const deletedTaskIds: TaskId[] = []
      const promotedSubtaskIds: TaskId[] = []

      if (strategy === 'promote') {
        for (const sub of subtasks) {
          this.store.saveTask({
            ...sub,
            parentId: null,
            updatedAt: now,
          })
          promotedSubtaskIds.push(sub.id)
        }
      } else {
        for (const sub of subtasks) {
          this.store.deleteTask(sub.id)
          deletedTaskIds.push(sub.id)
        }
      }

      this.store.deleteTask(existing.id)
      deletedTaskIds.push(existing.id)

      // If deleting a subtask left a tracked parent without active subtasks or a valid triad, repair cleanly.
      if (existing.parentId !== null) {
        this.reconcileParentAfterChildClosed(existing.parentId, { kind: 'default_accept' }, 'system', now, 'child_removed')
      }

      let undoId: UndoEntryId | undefined
      if (req.recordUndo !== false) {
        undoId = this.recordUndo('delete', `删除任务「${existing.title}」`, {
          tasks: undoSnapshots,
          createdTaskIds: [],
        })
      }

      return {
        deletedTaskIds,
        promotedSubtaskIds,
        ...(undoId !== undefined ? { undoId } : {}),
        counts: this.getCounts(),
      }
    })
  }

  /**
   * Promote a subtask to a standalone top-level task.
   */
  promoteSubtask(taskId: TaskId): TaskMutationResponse {
    return this.store.transaction(() => {
      const existing = this.store.getTask(taskId)
      if (existing === null) {
        throw new TaskError('task/not-found', `Task "${taskId}" not found`, { taskId })
      }
      if (existing.parentId === null) {
        const { viewsById, allViews } = this.loadHydratedIndex()
        return {
          task: viewsById.get(existing.id)!,
          counts: this.computeCountsFromViews(allViews),
        }
      }
      const now = this.now()
      const parentId = existing.parentId
      const undoSnapshots = this.captureUndoSnapshot([existing.id, parentId])
      this.store.saveTask({
        ...existing,
        parentId: null,
        updatedAt: now,
      })
      this.reconcileParentAfterChildClosed(parentId, { kind: 'default_accept' }, 'system', now, 'child_removed')

      const undoId = this.recordUndo('promote', `将子任务「${existing.title}」提升为独立任务`, {
        tasks: undoSnapshots,
        createdTaskIds: [],
      })
      const { viewsById, allViews } = this.loadHydratedIndex()
      return {
        task: viewsById.get(existing.id)!,
        parentTask: viewsById.get(parentId),
        undoId,
        counts: this.computeCountsFromViews(allViews),
      }
    })
  }

  /**
   * Atomically update multiple tasks in a single transaction with one unified undo entry.
   */
  batchUpdateTasks(req: {
    readonly taskIds: readonly string[]
    readonly status?: 'tracking' | 'blocked' | 'on_hold' | 'completed' | 'cancelled'
    readonly followUp?: TasksCreateRequest['followUp']
    readonly actorId?: string
    readonly actorName?: string
    readonly projectId?: string | null
    readonly priority?: TaskPriority
    readonly summary?: string
    readonly recordUndo?: boolean
  }): TaskBatchUpdateResponse {
    return this.store.transaction(() => {
      const uniqueIds = [...new Set(req.taskIds)] as TaskId[]
      const resolvedFollowUp = resolveFollowUpInput(req.followUp)
      const resolvedActor = req.actorId !== undefined || req.actorName !== undefined
        ? this.resolvePersonRef(req.actorId, req.actorName, true)
        : undefined
      let resolvedProject: ProjectRecord | null | undefined = undefined
      if (req.projectId === null) {
        resolvedProject = null
      } else if (req.projectId !== undefined) {
        resolvedProject = this.resolveProjectRef(req.projectId, undefined)
      }

      const existingTasks: TaskRecord[] = []
      const snapshotIds: TaskId[] = []
      for (const id of uniqueIds) {
        const t = this.store.getTask(id)
        if (t === null) {
          throw new TaskError('task/not-found', `Task "${id}" not found`, { taskId: id })
        }
        existingTasks.push(t)
        snapshotIds.push(t.id)
        if (t.parentId !== null) snapshotIds.push(t.parentId)
      }

      const undoSnapshots = this.captureUndoSnapshot(snapshotIds)
      const createdTaskIds: TaskId[] = []
      const now = this.now()

      for (const t of existingTasks) {
        const hasActiveChildren = this.hasActiveSubtasks(t.id)
        const nextStatus: TaskStatus = req.status ?? t.status
        const nextActorId = resolvedActor !== undefined ? (resolvedActor?.id ?? null) : t.actorId
        const nextFollowUp = resolvedFollowUp !== undefined ? resolvedFollowUp : t.followUp
        const nextProjectId = resolvedProject !== undefined ? (resolvedProject?.id ?? null) : t.projectId
        const nextPriority = req.priority ?? t.priority

        if (nextStatus === 'completed' && hasActiveChildren) {
          throw new TaskError(
            'task/has-active-subtasks',
            `Cannot complete parent task "${t.title}" while unfinished subtasks remain active`,
            { taskId: t.id },
          )
        }

        if (isTrackedStatus(nextStatus)) {
          const check = validateLeafTriad(nextStatus, hasActiveChildren, {
            nextAction: t.nextAction,
            actorId: nextActorId,
            followUp: nextFollowUp,
          })
          if (!check.ok) {
            throw new TaskError(
              'task/triad-required',
              `Task "${t.title}" requires complete Follow-up Triad; missing: ${check.missing.join(', ')}`,
              { taskId: t.id, missing: check.missing },
            )
          }
        }

        const beforeSnap = this.makeSnapshot(t)
        const updated: TaskRecord = {
          ...t,
          status: nextStatus,
          actorId: nextActorId,
          followUp: nextFollowUp,
          projectId: nextProjectId,
          priority: nextPriority,
          updatedAt: now,
          completedAt: nextStatus === 'completed' ? now : t.completedAt,
          cancelledAt: nextStatus === 'cancelled' ? now : t.cancelledAt,
        }
        this.store.saveTask(updated)

        if (req.summary !== undefined && req.summary.trim() !== '') {
          this.store.insertCheckin({
            id: newCheckinId(),
            taskId: updated.id,
            createdAt: now,
            summary: req.summary.trim(),
            source: 'ai',
            before: beforeSnap,
            after: this.makeSnapshot(updated),
          })
        }

        if (
          nextStatus === 'completed'
          && updated.parentId === null
          && updated.recurrenceKind !== 'none'
          && updated.followUp !== null
          && this.store.listSubtasks(updated.id).length === 0
        ) {
          const spawned = this.spawnNextRecurrence(updated, now)
          createdTaskIds.push(spawned.id)
        }
        if (isTerminalStatus(nextStatus) && updated.parentId !== null) {
          this.reconcileParentAfterChildClosed(updated.parentId, { kind: 'default_accept' }, 'ai', now, 'child_closed')
        }
      }

      let undoId: UndoEntryId | undefined
      if (req.recordUndo !== false) {
        undoId = this.recordUndo('batch_update', `批量更新 ${existingTasks.length} 条任务`, {
          tasks: undoSnapshots,
          createdTaskIds,
        })
      }

      const { viewsById, allViews } = this.loadHydratedIndex()
      return {
        updatedTasks: uniqueIds.map(id => viewsById.get(id)!).filter(Boolean),
        ...(undoId !== undefined ? { undoId } : {}),
        counts: this.computeCountsFromViews(allViews),
      }
    })
  }

  private spawnNextRecurrence(completed: TaskRecord, now: number): TaskRecord {
    const rule = completed.recurrenceKind
    if (rule === 'none' || completed.followUp === null) {
      return completed
    }
    const nextFollowUp = computeNextRecurrenceFollowUp(completed.followUp, rule, now)
    const nextTask: TaskRecord = {
      ...completed,
      id: newTaskId(),
      status: 'tracking',
      followUp: nextFollowUp,
      deadlineDate: null,
      delegatedAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      cancelledAt: null,
    }
    this.store.saveTask(nextTask)
    return nextTask
  }

  /**
   * Maintain ADR-0001 when a subtask closes or is detached/deleted:
   * - Never promote an unclarified (`needs_clarification`) parent automatically.
   * - On `'child_removed'` (delete/promote), leave a tracked parent untouched if its own triad is already complete.
   * - On `'child_closed'`, apply explicit closure, explicit acceptance triad, or synthesize the Myself acceptance triad.
   */
  private reconcileParentAfterChildClosed(
    parentId: TaskId,
    resolution: TasksCheckinRequest['parentResolution'],
    source: CheckinSource,
    now: number,
    trigger: 'child_closed' | 'child_removed',
  ): boolean {
    const parent = this.store.getTask(parentId)
    if (parent === null || isTerminalStatus(parent.status)) return false
    if (this.hasActiveSubtasks(parent.id)) return false
    if (parent.status === 'needs_clarification') return false

    if (trigger === 'child_removed') {
      const ownTriadCheck = validateLeafTriad(parent.status, false, {
        nextAction: parent.nextAction,
        actorId: parent.actorId,
        followUp: parent.followUp,
      })
      if (ownTriadCheck.ok) return false
    }

    const beforeSnap = this.makeSnapshot(parent)

    if (resolution?.kind === 'complete') {
      const updatedParent: TaskRecord = {
        ...parent,
        status: 'completed',
        updatedAt: now,
        completedAt: now,
      }
      this.store.saveTask(updatedParent)
      this.store.insertCheckin({
        id: newCheckinId(),
        taskId: parent.id,
        createdAt: now,
        summary: resolution.summary?.trim() || '全部子任务已完成，确认关闭父任务',
        source,
        before: beforeSnap,
        after: this.makeSnapshot(updatedParent),
      })
      return false
    }

    if (resolution?.kind === 'triad') {
      const actor = this.resolvePersonRef(resolution.triad.actorId, resolution.triad.actorName, true)
      const followUp = resolveFollowUpInput(resolution.triad.followUp)
      if (actor === null || followUp === undefined || followUp === null) {
        throw new TaskError('task/triad-required', 'Parent acceptance triad must include valid actor and followUp')
      }
      const updatedParent: TaskRecord = {
        ...parent,
        nextAction: resolution.triad.nextAction.trim(),
        actorId: actor.id,
        followUp,
        updatedAt: now,
      }
      this.store.saveTask(updatedParent)
      this.store.insertCheckin({
        id: newCheckinId(),
        taskId: parent.id,
        createdAt: now,
        summary: resolution.summary?.trim() || '全部子任务已终结，更新父任务验收三要素',
        source,
        before: beforeSnap,
        after: this.makeSnapshot(updatedParent),
      })
      return false
    }

    // Default acceptance fallback: ensure open tracked parent never breaks leaf triad invariant.
    const defaultTriad = createDefaultAcceptanceTriad(now, 'zh')
    const updatedParent: TaskRecord = {
      ...parent,
      nextAction: defaultTriad.nextAction,
      actorId: defaultTriad.actorId,
      followUp: defaultTriad.followUp,
      updatedAt: now,
    }
    this.store.saveTask(updatedParent)
    this.store.insertCheckin({
      id: newCheckinId(),
      taskId: parent.id,
      createdAt: now,
      summary: trigger === 'child_closed'
        ? '全部子任务已终结，等待确认父任务整体验收并关闭'
        : '子任务已移除，已为父任务补齐默认验收三要素',
      source: 'system',
      before: beforeSnap,
      after: this.makeSnapshot(updatedParent),
    })
    return trigger === 'child_closed'
  }

  // --- Undo ---

  getUndoStatus(undoId: UndoEntryId): UndoStatusResponse {
    const entry = this.store.getUndoEntry(undoId)
    if (entry === null) {
      return { exists: false, reverted: false }
    }
    return {
      exists: true,
      reverted: entry.revertedAt !== null,
      entry: {
        undoId: entry.undoId,
        op: entry.op,
        summary: entry.summary,
        taskIds: entry.taskIds,
        createdAt: entry.createdAt,
        revertedAt: entry.revertedAt,
      },
    }
  }

  listUndoEntries(limit = 30): TaskUndoEntrySummary[] {
    return this.store.listUndoEntries(limit)
  }

  revertUndo(undoId: UndoEntryId): UndoRevertResponse {
    return this.store.transaction(() => {
      const entry = this.store.getUndoEntry(undoId)
      if (entry === null) {
        throw new TaskError('task/undo-not-found', `Undo record "${undoId}" not found`, { undoId })
      }
      if (entry.revertedAt !== null) {
        throw new TaskError('task/undo-already-reverted', 'This action has already been undone', { undoId })
      }

      // 1. Delete tasks created by the operation (children first, then parents).
      for (const createdId of [...entry.payload.createdTaskIds].reverse()) {
        this.store.deleteTask(createdId)
      }

      // 2. Restore parent rows before child rows to satisfy foreign-key constraints.
      const restoreRows = [...entry.payload.tasks]
        .filter((snap): snap is UndoTaskSnapshot & { readonly task: TaskRecord } => snap.existed && snap.task !== null)
        .sort((a, b) => parentFirstRank(a.task.parentId) - parentFirstRank(b.task.parentId))

      const restoredIds = new Set(restoreRows.map(r => r.task.id))
      for (const snap of restoreRows) {
        if (snap.task.actorId !== null && this.store.getPerson(snap.task.actorId) === null) {
          throw new TaskError(
            'task/undo-conflict',
            'Cannot undo because a referenced person was merged or removed after this action',
            { undoId, missingPersonId: snap.task.actorId },
          )
        }
        if (snap.task.ownerId !== null && this.store.getPerson(snap.task.ownerId) === null) {
          throw new TaskError(
            'task/undo-conflict',
            'Cannot undo because a referenced owner was merged or removed after this action',
            { undoId, missingPersonId: snap.task.ownerId },
          )
        }
        if (snap.task.parentId !== null && !restoredIds.has(snap.task.parentId) && this.store.getTask(snap.task.parentId) === null) {
          throw new TaskError(
            'task/undo-conflict',
            'Cannot undo because the parent task no longer exists',
            { undoId, missingParentId: snap.task.parentId },
          )
        }
      }

      try {
        for (const snap of restoreRows) {
          const safeProjectId = snap.task.projectId !== null && this.store.getProject(snap.task.projectId) === null
            ? null
            : snap.task.projectId
          this.store.saveTask({ ...snap.task, projectId: safeProjectId })
        }
        for (const snap of restoreRows) {
          this.store.replaceCheckinsForTask(snap.task.id, snap.checkins)
        }
      } catch (error: unknown) {
        throw new TaskError(
          'task/undo-conflict',
          `Could not restore undo snapshot: ${error instanceof Error ? error.message : String(error)}`,
          { undoId },
          { cause: error },
        )
      }

      this.store.markUndoReverted(undoId, this.now())
      return {
        reverted: true,
        summary: entry.summary,
        counts: this.getCounts(),
      }
    })
  }

  // --- People Registry ---

  listPeople(includeArchived = false): PersonSummary[] {
    const { allViews } = this.loadHydratedIndex()
    const people = this.store.listPeople(includeArchived)
    return people.map((person) => {
      let activeCount = 0
      let overdueCount = 0
      let dueTodayCount = 0
      let ownedCount = 0
      for (const t of allViews) {
        if (!isUnfinishedStatus(t.status)) continue
        if ((t.ownerId ?? t.actorId) === person.id) ownedCount += 1
        if (!t.isLeaf || t.actorId !== person.id) continue
        activeCount += 1
        if (t.dueBucket === 'overdue') overdueCount += 1
        else if (t.dueBucket === 'due_today') dueTodayCount += 1
      }
      return {
        ...person,
        activeCount,
        overdueCount,
        dueTodayCount,
        ownedCount,
      }
    })
  }

  upsertPerson(req: {
    readonly personId?: string
    readonly name: string
    readonly aliases?: readonly string[]
    readonly team?: string
    readonly role?: string
    readonly imChannel?: ImChannel | null
    readonly imHandle?: string
    readonly notes?: string
  }): PersonRecord {
    return this.store.transaction(() => {
      const now = this.now()
      const cleanName = req.name.trim()
      if (cleanName === '') {
        throw new TaskError('task/bad-request', 'Person name cannot be empty')
      }
      if (req.personId !== undefined) {
        const existing = this.store.getPerson(req.personId as PersonId)
        if (existing === null) {
          throw new TaskError('task/person-not-found', `Person "${req.personId}" not found`)
        }
        const updated: PersonRecord = {
          ...existing,
          name: cleanName,
          aliases: req.aliases !== undefined ? normalizeAliases(req.aliases, cleanName) : existing.aliases,
          team: req.team !== undefined ? req.team.trim() : existing.team,
          role: req.role !== undefined ? req.role.trim() : existing.role,
          imChannel: req.imChannel !== undefined ? req.imChannel : existing.imChannel,
          imHandle: req.imHandle !== undefined ? req.imHandle.trim() : existing.imHandle,
          notes: req.notes !== undefined ? req.notes.trim() : existing.notes,
          updatedAt: now,
        }
        this.store.savePerson(updated)
        return updated
      }

      const created: PersonRecord = {
        id: newPersonId(),
        isSelf: false,
        name: cleanName,
        aliases: normalizeAliases(req.aliases, cleanName),
        team: req.team?.trim() ?? '',
        role: req.role?.trim() ?? '',
        imChannel: req.imChannel ?? null,
        imHandle: req.imHandle?.trim() ?? '',
        notes: req.notes?.trim() ?? '',
        archived: false,
        createdAt: now,
        updatedAt: now,
      }
      this.store.savePerson(created)
      return created
    })
  }

  mergePeople(sourcePersonId: PersonId, targetPersonId: PersonId): PersonRecord {
    return this.store.transaction(() => {
      if (sourcePersonId === targetPersonId) {
        throw new TaskError('task/person-invalid-op', 'Cannot merge a person into themselves')
      }
      const source = this.store.getPerson(sourcePersonId)
      const target = this.store.getPerson(targetPersonId)
      if (source === null) {
        throw new TaskError('task/person-not-found', `Source person "${sourcePersonId}" not found`)
      }
      if (target === null) {
        throw new TaskError('task/person-not-found', `Target person "${targetPersonId}" not found`)
      }
      if (source.isSelf) {
        throw new TaskError('task/person-invalid-op', 'Built-in Myself identity cannot be merged away')
      }

      const now = this.now()
      const mergedAliases = normalizeAliases(
        [...target.aliases, source.name, ...source.aliases],
        target.name,
      )
      const updatedTarget: PersonRecord = {
        ...target,
        aliases: mergedAliases,
        team: target.team || source.team,
        role: target.role || source.role,
        imChannel: target.imChannel ?? source.imChannel,
        imHandle: target.imHandle || source.imHandle,
        notes: target.notes && source.notes ? `${target.notes}\n${source.notes}` : (target.notes || source.notes),
        updatedAt: now,
      }
      this.store.savePerson(updatedTarget)
      this.store.reassignAndDeletePerson(source.id, target.id, now)
      return updatedTarget
    })
  }

  archivePerson(personId: PersonId, archived: boolean): PersonRecord {
    return this.store.transaction(() => {
      const existing = this.store.getPerson(personId)
      if (existing === null) {
        throw new TaskError('task/person-not-found', `Person "${personId}" not found`)
      }
      if (existing.isSelf && archived) {
        throw new TaskError('task/person-invalid-op', 'Built-in Myself identity cannot be archived')
      }
      const updated: PersonRecord = {
        ...existing,
        archived,
        updatedAt: this.now(),
      }
      this.store.savePerson(updated)
      return updated
    })
  }

  // --- Projects ---

  listProjects(includeArchived = false): ProjectSummary[] {
    const { allViews } = this.loadHydratedIndex()
    const projects = this.store.listProjects(includeArchived)
    return projects.map((project) => {
      let activeCount = 0
      let overdueCount = 0
      let needsClarificationCount = 0
      let completedCount = 0
      for (const t of allViews) {
        if (t.projectId !== project.id) continue
        if (t.status === 'completed') completedCount += 1
        else if (t.status === 'cancelled') continue
        else if (t.status === 'needs_clarification') {
          if (t.isLeaf) needsClarificationCount += 1
        } else if (t.isLeaf) {
          activeCount += 1
          if (t.dueBucket === 'overdue') overdueCount += 1
        }
      }
      return {
        ...project,
        activeCount,
        overdueCount,
        needsClarificationCount,
        completedCount,
      }
    })
  }

  upsertProject(req: {
    readonly projectId?: string
    readonly name: string
    readonly description?: string
    readonly color?: string
  }): ProjectRecord {
    return this.store.transaction(() => {
      const now = this.now()
      const cleanName = req.name.trim()
      if (cleanName === '') {
        throw new TaskError('task/bad-request', 'Project name cannot be empty')
      }
      const conflict = this.store.findProjectByName(cleanName)
      if (conflict !== null && conflict.id !== req.projectId) {
        throw new TaskError('task/project-duplicate', `Project "${cleanName}" already exists`)
      }

      if (req.projectId !== undefined) {
        const existing = this.store.getProject(req.projectId as ProjectId)
        if (existing === null) {
          throw new TaskError('task/project-not-found', `Project "${req.projectId}" not found`)
        }
        const updated: ProjectRecord = {
          ...existing,
          name: cleanName,
          description: req.description !== undefined ? req.description.trim() : existing.description,
          color: req.color !== undefined && req.color.trim() !== '' ? req.color.trim() : existing.color,
          updatedAt: now,
        }
        this.store.saveProject(updated)
        return updated
      }

      const existingCount = this.store.listProjects(true).length
      const created: ProjectRecord = {
        id: newProjectId(),
        name: cleanName,
        description: req.description?.trim() ?? '',
        color: req.color?.trim() || PROJECT_COLORS[existingCount % PROJECT_COLORS.length] || '#2563EB',
        archived: false,
        createdAt: now,
        updatedAt: now,
      }
      this.store.saveProject(created)
      return created
    })
  }

  archiveProject(projectId: ProjectId, archived: boolean): ProjectRecord {
    return this.store.transaction(() => {
      const existing = this.store.getProject(projectId)
      if (existing === null) {
        throw new TaskError('task/project-not-found', `Project "${projectId}" not found`)
      }
      const updated: ProjectRecord = {
        ...existing,
        archived,
        updatedAt: this.now(),
      }
      this.store.saveProject(updated)
      return updated
    })
  }

  // --- Reminder Queries ---

  /**
   * Return unfinished leaf tasks with exact datetime follow-ups whose timestamp has arrived.
   */
  findDueExactTasks(): readonly TaskView[] {
    const { nowMs, allViews } = this.loadHydratedIndex()
    return allViews.filter(
      t => isTrackedStatus(t.status)
        && t.isLeaf
        && t.followUp?.kind === 'datetime'
        && t.followUp.at <= nowMs,
    )
  }

  hasReminderMark(key: string): boolean {
    return this.store.hasReminderMark(key)
  }

  setReminderMark(key: string, firedAt: number): void {
    this.store.setReminderMark(key, firedAt)
  }

  /** Export raw rows for structured JSON backup. */
  exportRawSnapshot(includeArchive: boolean): {
    readonly projects: readonly ProjectRecord[]
    readonly people: readonly PersonRecord[]
    readonly tasks: readonly TaskRecord[]
    readonly checkins: readonly CheckinRecord[]
  } {
    const projects = this.store.listProjects(true)
    const people = this.store.listPeople(true)
    const allTasks = this.store.listAllTasks()
    const tasks = includeArchive ? allTasks : allTasks.filter(t => isUnfinishedStatus(t.status))
    const includedIds = new Set(tasks.map(t => t.id))
    const checkins = this.store.listAllCheckins().filter(c => includedIds.has(c.taskId))
    return { projects, people, tasks, checkins }
  }

  /** Helper formatting a single task summary for tool responses and briefings. */
  formatTaskOneLiner(task: TaskView): string {
    const actor = task.actor?.name ?? '待定'
    const next = task.nextAction ?? '待明确下一步'
    const when = formatFollowUpLabel(task.effectiveFollowUp) ?? '待定时间'
    return `[${task.priority.toUpperCase()}] ${task.title} — 下一步：${next} ｜ 行动人：${actor} ｜ 跟进：${when}`
  }
}
