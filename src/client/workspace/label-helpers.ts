import type {
  CheckinSource,
  ContextLinkKind,
  ImChannel,
  RecurrenceKind,
  SourceChannel,
  TaskPriority,
  TaskStatus,
} from '../../shared/types.ts'
import type { TaskLocaleKey } from '../locales.ts'
import type { TaskWorkspaceTab } from '../store.ts'

export const STATUS_LABEL_KEY: Record<TaskStatus, TaskLocaleKey> = {
  needs_clarification: 'statusNeedsClarification',
  tracking: 'statusTracking',
  blocked: 'statusBlocked',
  on_hold: 'statusOnHold',
  completed: 'statusCompleted',
  cancelled: 'statusCancelled',
}

export const PRIORITY_LABEL_KEY: Record<TaskPriority, TaskLocaleKey> = {
  p0: 'priorityP0',
  p1: 'priorityP1',
  p2: 'priorityP2',
  p3: 'priorityP3',
}

export const RECURRENCE_LABEL_KEY: Record<RecurrenceKind, TaskLocaleKey> = {
  none: 'recurrenceNone',
  daily: 'recurrenceDaily',
  weekdays: 'recurrenceWeekdays',
  weekly: 'recurrenceWeekly',
  monthly: 'recurrenceMonthly',
}

export const SOURCE_CHANNEL_LABEL_KEY: Record<SourceChannel, TaskLocaleKey> = {
  manual: 'sourceManual',
  meeting: 'sourceMeeting',
  feishu: 'sourceFeishu',
  wecom: 'sourceWecom',
  dingtalk: 'sourceDingtalk',
  email: 'sourceEmail',
  chat: 'sourceChat',
  verbal: 'sourceVerbal',
  other: 'sourceOther',
}

export const IM_CHANNEL_LABEL_KEY: Record<ImChannel, TaskLocaleKey> = {
  feishu: 'imChannelFeishu',
  wecom: 'imChannelWecom',
  dingtalk: 'imChannelDingtalk',
  email: 'imChannelEmail',
  other: 'imChannelOther',
}

export const CHECKIN_SOURCE_LABEL_KEY: Record<CheckinSource, TaskLocaleKey> = {
  manual: 'checkinSourceManual',
  im_sent: 'checkinSourceIm',
  ai: 'checkinSourceAi',
  system: 'checkinSourceSystem',
}

export const LINK_KIND_LABEL_KEY: Record<ContextLinkKind, TaskLocaleKey> = {
  url: 'linkKindUrl',
  kb: 'linkKindKb',
  dsh_session: 'linkKindDshSession',
}

export const WORKSPACE_TAB_LABEL_KEY: Record<TaskWorkspaceTab, TaskLocaleKey> = {
  today_queue: 'navTodayQueue',
  by_person: 'navByPerson',
  projects: 'navProjects',
  people: 'navPeople',
  archive: 'navArchive',
}
