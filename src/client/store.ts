import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TaskCounts, TaskId } from '../shared/types.ts'

export type TaskWorkspaceTab = 'today_queue' | 'by_person' | 'projects' | 'people' | 'archive'

export interface ReminderBannerItem {
  readonly id: string
  readonly kind: 'due' | 'daily' | 'briefing'
  readonly title: string
  readonly body: string
  readonly taskId?: TaskId
  readonly firedAt: number
}

export interface TaskNavState {
  readonly activeTab: TaskWorkspaceTab
  readonly selectedTaskId: TaskId | null
  readonly showAiPanel: boolean
  readonly pendingAiPrompt: string | null
  readonly connectionGeneration: number
  readonly refreshNonce: number
  readonly banner: ReminderBannerItem | null
}

const EMPTY_COUNTS: TaskCounts = {
  overdue: 0,
  dueToday: 0,
  needsClarification: 0,
  badgeTotal: 0,
  tracking: 0,
  blocked: 0,
  onHold: 0,
  completed: 0,
  cancelled: 0,
  ballInMyCourt: 0,
  waitingOnOthers: 0,
}

/**
 * Reactive Client state store shared between the sidebar badge, workspace views, AI sidebar,
 * and `task://` chat link navigation.
 */
export class TaskNavigationStore {
  readonly nav: SnapshotStore<TaskNavState>
  readonly counts: SnapshotStore<TaskCounts>

  constructor() {
    this.nav = createSnapshotStore<TaskNavState>({
      activeTab: 'today_queue',
      selectedTaskId: null,
      showAiPanel: false,
      pendingAiPrompt: null,
      connectionGeneration: 0,
      refreshNonce: 0,
      banner: null,
    })
    this.counts = createSnapshotStore<TaskCounts>(EMPTY_COUNTS)
  }

  setCounts(next: TaskCounts): void {
    this.counts.set(next)
  }

  setTab(tab: TaskWorkspaceTab): void {
    const prev = this.nav.getSnapshot()
    this.nav.set({ ...prev, activeTab: tab })
  }

  selectTask(taskId: TaskId | null): void {
    const prev = this.nav.getSnapshot()
    this.nav.set({ ...prev, selectedTaskId: taskId })
  }

  openTask(taskId: TaskId): void {
    const prev = this.nav.getSnapshot()
    this.nav.set({ ...prev, selectedTaskId: taskId })
  }

  toggleAiPanel(force?: boolean): void {
    const prev = this.nav.getSnapshot()
    const next = force !== undefined ? force : !prev.showAiPanel
    this.nav.set({ ...prev, showAiPanel: next })
  }

  requestAiPrompt(prompt: string): void {
    const prev = this.nav.getSnapshot()
    this.nav.set({ ...prev, showAiPanel: true, pendingAiPrompt: prompt })
  }

  consumePendingAiPrompt(): string | null {
    const prev = this.nav.getSnapshot()
    if (prev.pendingAiPrompt === null) return null
    const prompt = prev.pendingAiPrompt
    this.nav.set({ ...prev, pendingAiPrompt: null })
    return prompt
  }

  bumpRefresh(): void {
    const prev = this.nav.getSnapshot()
    this.nav.set({ ...prev, refreshNonce: prev.refreshNonce + 1 })
  }

  bumpConnectionGeneration(): void {
    const prev = this.nav.getSnapshot()
    this.nav.set({
      ...prev,
      connectionGeneration: prev.connectionGeneration + 1,
      refreshNonce: prev.refreshNonce + 1,
    })
  }

  showBanner(banner: ReminderBannerItem): void {
    const prev = this.nav.getSnapshot()
    this.nav.set({ ...prev, banner })
  }

  dismissBanner(): void {
    const prev = this.nav.getSnapshot()
    if (prev.banner === null) return
    this.nav.set({ ...prev, banner: null })
  }
}
