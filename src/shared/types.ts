/** Nominal brand helper for opaque cross-boundary identifiers. */
export type Branded<T, B extends string> = T & { readonly __brand: B }

export type TaskId = Branded<string, 'TaskId'>
export type ProjectId = Branded<string, 'ProjectId'>
export type PersonId = Branded<string, 'PersonId'>
export type CheckinId = Branded<string, 'CheckinId'>
export type UndoEntryId = Branded<string, 'UndoEntryId'>

/** Built-in immutable Person ID representing the ledger owner ("我自己" / "Myself"). */
export const SELF_PERSON_ID = 'person_self' as PersonId

export const TASK_STATUSES = [
  'needs_clarification',
  'tracking',
  'blocked',
  'on_hold',
  'completed',
  'cancelled',
] as const

export type TaskStatus = (typeof TASK_STATUSES)[number]
export type TrackedTaskStatus = 'tracking' | 'blocked' | 'on_hold'
export type TerminalTaskStatus = 'completed' | 'cancelled'

export const TASK_PRIORITIES = ['p0', 'p1', 'p2', 'p3'] as const
export type TaskPriority = (typeof TASK_PRIORITIES)[number]

export const RECURRENCE_KINDS = ['none', 'daily', 'weekdays', 'weekly', 'monthly'] as const
export type RecurrenceKind = (typeof RECURRENCE_KINDS)[number]

export const SOURCE_CHANNELS = [
  'manual',
  'meeting',
  'feishu',
  'wecom',
  'dingtalk',
  'email',
  'chat',
  'verbal',
  'other',
] as const
export type SourceChannel = (typeof SOURCE_CHANNELS)[number]

export const IM_CHANNELS = ['feishu', 'wecom', 'dingtalk', 'email', 'other'] as const
export type ImChannel = (typeof IM_CHANNELS)[number]

export const CONTEXT_LINK_KINDS = ['url', 'dsh_session', 'kb'] as const
export type ContextLinkKind = (typeof CONTEXT_LINK_KINDS)[number]

export interface ContextLink {
  readonly kind: ContextLinkKind
  readonly label: string
  readonly target: string
}

/** Follow-up time supporting whole-day dates and minute-precision timestamps. */
export type FollowUpTime =
  | {
    readonly kind: 'date'
    /** Local calendar date `YYYY-MM-DD`. */
    readonly date: string
  }
  | {
    readonly kind: 'datetime'
    /** Local calendar date `YYYY-MM-DD`. */
    readonly date: string
    /** Local wall-clock time `HH:mm`. */
    readonly time: string
    /** Epoch milliseconds in the Host's local timezone at creation/update. */
    readonly at: number
  }

export interface FollowUpTriad {
  readonly nextAction: string
  readonly actorId: PersonId
  readonly followUp: FollowUpTime
}

export interface PartialFollowUpTriad {
  readonly nextAction: string | null
  readonly actorId: PersonId | null
  readonly followUp: FollowUpTime | null
}

export type TaskDueBucket = 'overdue' | 'due_today' | 'upcoming' | 'none'

export type CheckinSource = 'manual' | 'ai' | 'im_sent' | 'system'

export interface ProjectRecord {
  readonly id: ProjectId
  readonly name: string
  readonly description: string
  readonly color: string
  readonly archived: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

export interface ProjectSummary extends ProjectRecord {
  readonly activeCount: number
  readonly overdueCount: number
  readonly needsClarificationCount: number
  readonly completedCount: number
}

export interface PersonRecord {
  readonly id: PersonId
  readonly isSelf: boolean
  readonly name: string
  readonly aliases: readonly string[]
  readonly team: string
  readonly role: string
  readonly imChannel: ImChannel | null
  readonly imHandle: string
  readonly notes: string
  readonly archived: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

export interface PersonSummary extends PersonRecord {
  readonly activeCount: number
  readonly overdueCount: number
  readonly dueTodayCount: number
  readonly ownedCount: number
}

export interface TaskRecord {
  readonly id: TaskId
  readonly projectId: ProjectId | null
  readonly parentId: TaskId | null
  readonly title: string
  readonly description: string
  readonly status: TaskStatus
  readonly nextAction: string | null
  readonly actorId: PersonId | null
  readonly followUp: FollowUpTime | null
  readonly ownerId: PersonId | null
  readonly deadlineDate: string | null
  readonly priority: TaskPriority
  readonly tags: readonly string[]
  readonly sourceChannel: SourceChannel
  readonly delegatedAt: number
  readonly links: readonly ContextLink[]
  readonly recurrenceKind: RecurrenceKind
  readonly recurrenceSeriesId: string | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly completedAt: number | null
  readonly cancelledAt: number | null
}

export interface ChildProgress {
  readonly total: number
  readonly active: number
  readonly completed: number
  readonly cancelled: number
}

export interface TaskView extends TaskRecord {
  readonly projectName: string | null
  readonly projectColor: string | null
  readonly parentTitle: string | null
  readonly actor: PersonRecord | null
  readonly owner: PersonRecord | null
  readonly hasActiveChildren: boolean
  readonly isLeaf: boolean
  readonly childProgress: ChildProgress
  /** For leaf tasks: own `followUp`; for parents with active children: earliest active child `followUp`. */
  readonly effectiveFollowUp: FollowUpTime | null
  readonly dueBucket: TaskDueBucket
  readonly isDeadlineOverdue: boolean
  readonly isFollowUpAfterDeadline: boolean
  /** Distinct current actors across active children (or `[actor]` for a leaf). */
  readonly involvedActors: readonly PersonRecord[]
  readonly lastCheckinAt: number | null
  readonly lastCheckinSummary: string | null
  readonly checkinCount: number
}

export interface CheckinSnapshot {
  readonly status: TaskStatus
  readonly nextAction: string | null
  readonly actorId: PersonId | null
  readonly actorName: string | null
  readonly followUp: FollowUpTime | null
}

export interface CheckinRecord {
  readonly id: CheckinId
  readonly taskId: TaskId
  readonly createdAt: number
  readonly summary: string
  readonly source: CheckinSource
  readonly before: CheckinSnapshot
  readonly after: CheckinSnapshot
}

export interface TaskDetailView {
  readonly task: TaskView
  readonly parent: TaskView | null
  readonly subtasks: readonly TaskView[]
  readonly checkins: readonly CheckinRecord[]
}

export interface TaskCounts {
  readonly overdue: number
  readonly dueToday: number
  readonly needsClarification: number
  readonly badgeTotal: number
  readonly tracking: number
  readonly blocked: number
  readonly onHold: number
  readonly completed: number
  readonly cancelled: number
  readonly ballInMyCourt: number
  readonly waitingOnOthers: number
}

export interface ByPersonGroup {
  readonly person: PersonRecord
  readonly overdueCount: number
  readonly dueTodayCount: number
  readonly activeCount: number
  readonly tasks: readonly TaskView[]
}

export interface DailyBriefingData {
  readonly generatedAt: number
  readonly todayDate: string
  readonly counts: TaskCounts
  readonly needsClarification: readonly TaskView[]
  readonly overdue: readonly TaskView[]
  readonly dueToday: readonly TaskView[]
  readonly deadlineRisks: readonly TaskView[]
  readonly byPerson: readonly ByPersonGroup[]
}

/** Strategy when closing the last unfinished subtask of an open parent task. */
export type ParentLastSubtaskResolution =
  | { readonly kind: 'complete'; readonly summary?: string }
  | { readonly kind: 'triad'; readonly triad: FollowUpTriad; readonly summary?: string }
  | { readonly kind: 'default_accept' }

export interface TaskUndoEntrySummary {
  readonly undoId: UndoEntryId
  readonly op: string
  readonly summary: string
  readonly taskIds: readonly TaskId[]
  readonly createdAt: number
  readonly revertedAt: number | null
}

/** Bounded metadata stored in durable Session tool results for rich chat cards + one-click undo. */
export type TaskToolPresentationMeta = {
  readonly op: 'create' | 'checkin' | 'update' | 'complete' | 'delete' | 'batch_update'
  readonly undoId?: UndoEntryId
  readonly summary: string
  readonly tasks: {
    readonly id: TaskId
    readonly title: string
    readonly status: TaskStatus
    readonly nextAction: string | null
    readonly actorName: string | null
    readonly followUpLabel: string | null
  }[]
  readonly spawnedTaskId?: TaskId
  readonly parentPromptedId?: TaskId
}

export type TaskStreamEvent =
  | { readonly type: 'tasks/changed'; readonly reason: string; readonly taskIds?: readonly TaskId[]; readonly counts: TaskCounts }
  | { readonly type: 'people/changed'; readonly reason: string; readonly personId?: PersonId }
  | { readonly type: 'projects/changed'; readonly reason: string; readonly projectId?: ProjectId }
  | { readonly type: 'settings/changed' }
  | {
    readonly type: 'reminder/due'
    readonly taskId: TaskId
    readonly title: string
    readonly nextAction: string
    readonly actorName: string
    readonly followUpLabel: string
    readonly firedAt: number
  }
  | {
    readonly type: 'reminder/daily-summary'
    readonly todayDate: string
    readonly counts: TaskCounts
    readonly firedAt: number
  }
  | {
    readonly type: 'briefing/ready'
    readonly todayDate: string
    readonly sessionId: string
    readonly firedAt: number
  }
  | { readonly type: 'ping'; readonly ts: number }
