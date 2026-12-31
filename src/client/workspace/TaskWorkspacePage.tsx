import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  Button,
  Checkbox,
  IconAlarmClockOutlineRegular,
  IconArchiveOutlineRegular,
  IconCloseOutlineRegular,
  IconDownloadOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  IconUserOutlineRegular,
  IconUsersOutlineRegular,
  Input,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  InjectFace,
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TaskQueryView } from '../../shared/protocol.ts'
import { formatFollowUpLabel } from '../../shared/time.ts'
import { isTerminalStatus } from '../../shared/triad.ts'
import {
  SELF_PERSON_ID,
  type DailyBriefingData,
  type ParentLastSubtaskResolution,
  type PersonId,
  type PersonSummary,
  type ProjectSummary,
  type TaskCounts,
  type TaskDetailView,
  type TaskId,
  type TaskPriority,
  type TaskStatus,
  type TaskView,
} from '../../shared/types.ts'
import type { TaskClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import type { TaskNavState, TaskWorkspaceTab } from '../store.ts'
import {
  IM_CHANNEL_LABEL_KEY,
  STATUS_LABEL_KEY,
  WORKSPACE_TAB_LABEL_KEY,
} from './label-helpers.ts'
import { TaskDetailDrawer } from './TaskDetailDrawer.tsx'
import {
  CheckinModal,
  DeleteTaskModal,
  LastSubtaskAcceptanceModal,
  MergePersonModal,
  PersonFormModal,
  ProjectFormModal,
  TaskFormModal,
  type TaskFormSubmitData,
} from './TaskModals.tsx'
import css from './TaskWorkspacePage.module.css'

export interface TaskWorkspaceNavActions {
  readonly setTab: (tab: TaskWorkspaceTab) => void
  readonly selectTask: (taskId: TaskId | null) => void
  readonly toggleAiPanel: (force?: boolean) => void
  readonly requestAiPrompt: (prompt: string) => void
  readonly dismissBanner: () => void
  readonly setCounts: (counts: TaskCounts) => void
  readonly openSession?: (sessionId: string) => void
}

export interface TaskWorkspacePageInjected {
  readonly api: TaskClientApi
  readonly navActions: TaskWorkspaceNavActions
  readonly hooks: {
    readonly nav: SnapshotStore<TaskNavState>
    readonly counts: SnapshotStore<TaskCounts>
  }
}

type TaskWorkspacePageProps =
  PropsRuntime<'main'>
  & PropsRenderSlots<'oh-my-task.ai.sidebar'>
  & InjectFace<TaskWorkspacePageInjected>
  & PropsLocale<typeof NS>

function resolveQueryViewForTab(tab: TaskWorkspaceTab): TaskQueryView {
  if (tab === 'today_queue') return 'today_queue'
  if (tab === 'archive') return 'archive'
  return 'all_active'
}

function priorityBadgeClass(priority: TaskPriority): string {
  const classes = [css.priorityTag]
  if (priority === 'p0') classes.push(css.priorityP0)
  else if (priority === 'p1') classes.push(css.priorityP1)
  return classes.join(' ')
}

function downloadTextFile(filename: string, mimeType: string, content: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function TaskListSkeleton({ label }: { readonly label: string }) {
  return (
    <div className={css.skeletonList} role="status" aria-label={label}>
      {[0, 1, 2].map(idx => (
        <div key={idx} className={css.skeletonCard} aria-hidden="true">
          <div className={css.skeletonLineWide} />
          <div className={css.skeletonLineShort} />
        </div>
      ))}
    </div>
  )
}

/**
 * Full-page Task Delegation & Follow-up Workspace registered on DSH's `main` slot (`oh-my-task`).
 */
export function TaskWorkspacePage({
  api,
  navActions,
  useNav,
  useCounts,
  renderSlot,
  t,
}: TaskWorkspacePageProps) {
  const nav = useNav(s => s)
  const counts = useCounts(s => s)

  const [tasks, setTasks] = useState<readonly TaskView[]>([])
  const [briefing, setBriefing] = useState<DailyBriefingData | null>(null)
  const [people, setPeople] = useState<readonly PersonSummary[]>([])
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([])
  const [selectedDetail, setSelectedDetail] = useState<TaskDetailView | null>(null)
  const [loadingList, setLoadingList] = useState(true)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)

  // Filters
  const [search, setSearch] = useState('')
  const [ballFilter, setBallFilter] = useState<'all' | 'mine' | 'others'>('all')
  const [projectFilter, setProjectFilter] = useState<string>('')
  const [showArchivedPeople, setShowArchivedPeople] = useState(false)
  const [copiedPersonId, setCopiedPersonId] = useState<PersonId | null>(null)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => {
    if (copiedTimerRef.current !== undefined) {
      clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = undefined
    }
  }, [])

  // Modal states
  const [taskModal, setTaskModal] = useState<
    | { readonly mode: 'create'; readonly parent?: TaskView }
    | { readonly mode: 'edit'; readonly task: TaskView }
    | null
  >(null)
  const [checkinTask, setCheckinTask] = useState<TaskView | null>(null)
  const [deleteTaskTarget, setDeleteTaskTarget] = useState<TaskView | null>(null)
  const [lastSubtaskPrompt, setLastSubtaskPrompt] = useState<{
    readonly subtask: TaskView
    readonly parent: TaskView
  } | null>(null)
  const [personModal, setPersonModal] = useState<{ readonly initial?: PersonSummary } | null>(null)
  const [mergePersonSource, setMergePersonSource] = useState<PersonSummary | null>(null)
  const [projectModal, setProjectModal] = useState<{ readonly initial?: ProjectSummary } | null>(null)

  const loadWorkspaceData = useCallback(async (signal?: AbortSignal) => {
    setLoadingList(true)
    setErrorBanner(null)
    try {
      const [peopleRes, projectsRes] = await Promise.all([
        api.listPeople(showArchivedPeople, signal),
        api.listProjects(true, signal),
      ])
      if (signal?.aborted) return
      setPeople(peopleRes)
      setProjects(projectsRes)

      if (nav.activeTab === 'by_person') {
        const b = await api.getDailyBriefing(signal)
        if (signal?.aborted) return
        setBriefing(b)
        navActions.setCounts(b.counts)
      } else if (nav.activeTab !== 'people') {
        const view = resolveQueryViewForTab(nav.activeTab)
        const res = await api.queryTasks({
          view,
          search: search.trim() || undefined,
          projectId: projectFilter || undefined,
          ballInMyCourtOnly: ballFilter === 'mine' ? true : undefined,
          waitingOnOthersOnly: ballFilter === 'others' ? true : undefined,
          limit: 300,
        }, signal)
        if (signal?.aborted) return
        setTasks(res.items)
        navActions.setCounts(res.counts)
      } else {
        const nextCounts = await api.getCounts(signal)
        if (signal?.aborted) return
        navActions.setCounts(nextCounts)
      }
    } catch (error: unknown) {
      if (!signal?.aborted) {
        setErrorBanner(t('errorGeneric', { message: error instanceof Error ? error.message : String(error) }))
      }
    } finally {
      if (!signal?.aborted) setLoadingList(false)
    }
  }, [api, nav.activeTab, search, projectFilter, ballFilter, showArchivedPeople, navActions, t])

  useEffect(() => {
    const controller = new AbortController()
    void loadWorkspaceData(controller.signal)
    return () => controller.abort()
  }, [loadWorkspaceData, nav.refreshNonce, nav.connectionGeneration])

  useEffect(() => {
    if (nav.selectedTaskId === null) {
      setSelectedDetail(null)
      return
    }
    const targetId = nav.selectedTaskId
    setSelectedDetail(prev => (prev !== null && prev.task.id === targetId ? prev : null))
    const controller = new AbortController()
    setLoadingDetail(true)
    void api.getTaskDetail(targetId, controller.signal).then(
      (detail) => {
        if (!controller.signal.aborted) {
          setSelectedDetail(detail)
          setLoadingDetail(false)
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setLoadingDetail(false)
          setErrorBanner(t('errorGeneric', { message: error instanceof Error ? error.message : String(error) }))
        }
      },
    )
    return () => controller.abort()
  }, [api, nav.selectedTaskId, nav.refreshNonce, t])

  const refreshAll = useCallback(async () => {
    await loadWorkspaceData()
    if (nav.selectedTaskId !== null) {
      try {
        setSelectedDetail(await api.getTaskDetail(nav.selectedTaskId))
      } catch (_deletedTask) {
        navActions.selectTask(null)
      }
    }
  }, [api, loadWorkspaceData, nav.selectedTaskId, navActions])

  const statusLabel = useCallback((status: TaskStatus): string => t(STATUS_LABEL_KEY[status]), [t])

  const handleTaskFormSubmit = async (data: TaskFormSubmitData) => {
    if (taskModal === null) return
    if (taskModal.mode === 'create') {
      const res = await api.createTask({
        title: data.title,
        description: data.description,
        status: data.status,
        nextAction: data.nextAction,
        actorName: data.actorName,
        ownerName: data.ownerName,
        followUp: data.followUp,
        deadlineDate: data.deadlineDate,
        projectId: data.projectId,
        parentId: taskModal.parent?.id ?? null,
        priority: data.priority,
        tags: data.tags,
        sourceChannel: data.sourceChannel,
        links: data.links,
        recurrenceKind: data.recurrenceKind,
      })
      navActions.setCounts(res.counts)
      navActions.selectTask(res.task.id)
    } else {
      const res = await api.updateTask({
        taskId: taskModal.task.id,
        title: data.title,
        description: data.description,
        status: data.status,
        nextAction: data.nextAction,
        ...(data.actorName !== undefined ? { actorName: data.actorName } : { actorId: null }),
        ...(data.ownerName !== undefined ? { ownerName: data.ownerName } : { ownerId: null }),
        followUp: data.followUp,
        deadlineDate: data.deadlineDate,
        projectId: data.projectId,
        priority: data.priority,
        tags: data.tags,
        sourceChannel: data.sourceChannel,
        links: data.links,
        recurrenceKind: data.recurrenceKind,
      })
      navActions.setCounts(res.counts)
    }
    await refreshAll()
  }

  const handleCompleteSimple = async (task: TaskView) => {
    try {
      if (task.parentId !== null) {
        const parentDetail = await api.getTaskDetail(task.parentId)
        const activeSubs = parentDetail.subtasks.filter(s => !isTerminalStatus(s.status))
        if (
          !isTerminalStatus(parentDetail.task.status)
          && activeSubs.length === 1
          && activeSubs[0]?.id === task.id
        ) {
          setLastSubtaskPrompt({ subtask: task, parent: parentDetail.task })
          return
        }
      }
      const res = await api.completeTask({ taskId: task.id })
      navActions.setCounts(res.counts)
      await refreshAll()
    } catch (error: unknown) {
      setErrorBanner(t('errorGeneric', { message: error instanceof Error ? error.message : String(error) }))
    }
  }

  const handleCancelSimple = async (task: TaskView) => {
    try {
      const res = await api.cancelTask({ taskId: task.id })
      navActions.setCounts(res.counts)
      await refreshAll()
    } catch (error: unknown) {
      setErrorBanner(t('errorGeneric', { message: error instanceof Error ? error.message : String(error) }))
    }
  }

  const handleReopenTask = async (task: TaskView) => {
    try {
      const res = await api.reopenTask({ taskId: task.id, status: 'needs_clarification' })
      navActions.setCounts(res.counts)
      navActions.selectTask(res.task.id)
      await refreshAll()
    } catch (error: unknown) {
      setErrorBanner(t('errorGeneric', { message: error instanceof Error ? error.message : String(error) }))
    }
  }

  const handleExport = async (format: 'markdown' | 'json') => {
    try {
      const res = await api.generateExport(format, true)
      downloadTextFile(res.filename, res.mimeType, res.content)
    } catch (error: unknown) {
      setErrorBanner(t('errorGeneric', { message: error instanceof Error ? error.message : String(error) }))
    }
  }

  const handleCopyPersonAlignment = async (
    person: PersonSummary | DailyBriefingData['byPerson'][number]['person'],
    personTasks: readonly TaskView[],
  ) => {
    const lines = [
      t('alignmentCopyHeader', { name: person.name, count: personTasks.length }),
      ...personTasks.map((tk, idx) => t('alignmentCopyItem', {
        index: idx + 1,
        title: tk.title,
        next: tk.nextAction ?? t('alignmentNextTbd'),
        when: formatFollowUpLabel(tk.effectiveFollowUp) ?? t('alignmentWhenTbd'),
      })),
      t('alignmentCopyFooter'),
    ]
    try {
      await navigator.clipboard?.writeText(lines.join('\n'))
      setCopiedPersonId(person.id)
      if (copiedTimerRef.current !== undefined) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = undefined
        setCopiedPersonId(prev => (prev === person.id ? null : prev))
      }, 2000)
    } catch (_clipboardUnavailable) {
      // Clipboard API may be unavailable in non-secure test contexts.
    }
  }

  const handleDraftNudgeWithAi = (personName: string, personId: PersonId) => {
    navActions.requestAiPrompt(t('aiDraftNudgePrompt', { name: personName, id: personId }))
  }

  const handleTriggerBriefingNow = async () => {
    navActions.toggleAiPanel(true)
    try {
      await api.triggerAiBriefing()
    } catch (error: unknown) {
      setErrorBanner(t('errorGeneric', { message: error instanceof Error ? error.message : String(error) }))
    }
  }

  const todayBuckets = useMemo(() => {
    const clarify: TaskView[] = []
    const overdue: TaskView[] = []
    const dueToday: TaskView[] = []
    for (const item of tasks) {
      if (item.status === 'needs_clarification') clarify.push(item)
      else if (item.dueBucket === 'overdue') overdue.push(item)
      else if (item.dueBucket === 'due_today') dueToday.push(item)
    }
    return { clarify, overdue, dueToday }
  }, [tasks])

  const hasSideOverlay = nav.selectedTaskId !== null || nav.showAiPanel

  const renderTaskCard = (task: TaskView) => {
    const isSelected = nav.selectedTaskId === task.id
    const closed = isTerminalStatus(task.status)
    const nextActionText = task.hasActiveChildren ? t('badgeAggregatedFollowUp') : (task.nextAction ?? '—')
    let actorText = '—'
    if (task.hasActiveChildren) {
      const joined = task.involvedActors.map(a => a.name).join('、')
      if (joined !== '') actorText = joined
    } else if (task.actor !== null) {
      actorText = task.actor.name
    }

    return (
      <div
        key={task.id}
        role="button"
        tabIndex={0}
        className={`${css.taskCard} ${isSelected ? css.taskCardSelected : ''}`}
        onClick={() => navActions.selectTask(task.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            navActions.selectTask(task.id)
          }
        }}
      >
        <div className={css.taskMain}>
          <div className={css.taskTitleRow}>
            <span className={priorityBadgeClass(task.priority)}>
              {task.priority.toUpperCase()}
            </span>
            <span className={css.taskTitle}>{task.title}</span>
          </div>

          <div className={css.tagRow}>
            <span className={css.statusTag}>{statusLabel(task.status)}</span>
            {task.projectName !== null && (
              <span className={css.projectTag}>
                <span
                  className={css.projectDot}
                  style={{ backgroundColor: task.projectColor ?? '#4176E6' }}
                  aria-hidden="true"
                />
                <span>{task.projectName}</span>
              </span>
            )}
            {task.parentTitle !== null && (
              <span className={css.parentCue}>↳ {task.parentTitle}</span>
            )}
            {task.childProgress.total > 0 && (
              <span className={css.statusTag}>
                {t('badgeParentProgress', { done: task.childProgress.completed, total: task.childProgress.total })}
              </span>
            )}
            {task.isDeadlineOverdue && (
              <span className={`${css.riskPill} ${css.riskDanger}`}>{t('badgeDeadlineOverdue')}</span>
            )}
            {!task.isDeadlineOverdue && task.isFollowUpAfterDeadline && (
              <span className={`${css.riskPill} ${css.riskWarn}`}>{t('badgeFollowUpAfterDeadline')}</span>
            )}
          </div>

          <div className={css.triadNextLine}>
            <span className={css.triadLabel}>{t('labelNextAction')}</span>{' '}
            <span className={css.triadNextValue}>{nextActionText}</span>
          </div>

          <div className={css.triadMeta}>
            <span>
              <span className={css.triadLabel}>{t('labelActor')}</span> {actorText}
            </span>
            <span className={css.tabularMeta}>
              <span className={css.triadLabel}>{t('labelFollowUp')}</span> {formatFollowUpLabel(task.effectiveFollowUp) ?? '—'}
            </span>
            {task.deadlineDate !== null && (
              <span className={css.tabularMeta}>
                <span className={css.triadLabel}>{t('labelDeadline')}</span> {task.deadlineDate}
              </span>
            )}
          </div>
        </div>

        <div
          className={css.cardActions}
          onClick={e => e.stopPropagation()}
          onKeyDown={e => e.stopPropagation()}
        >
          {!closed && (
            <>
              <Button
                variant="outline"
                size="sm"
                className={css.checkinBtn}
                onClick={() => {
                  if (task.status === 'needs_clarification') {
                    setTaskModal({ mode: 'edit', task })
                  } else {
                    setCheckinTask(task)
                  }
                }}
              >
                {task.status === 'needs_clarification' ? t('actionClarify') : t('actionCheckin')}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => void handleCompleteSimple(task)}>
                {t('actionComplete')}
              </Button>
            </>
          )}
          {closed && (
            <Button variant="outline" size="sm" onClick={() => void handleReopenTask(task)}>
              {t('actionReopen')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className={css.page}>
      <div className={css.workspace}>
        <nav className={css.leftNav} aria-label={t('panelTitle')}>
          <div className={css.navHeader}>
            <span className={css.navTitle}>{t('panelTitle')}</span>
          </div>

          <div className={css.navList}>
            <button
              type="button"
              className={`${css.navItem} ${nav.activeTab === 'today_queue' ? css.navItemActive : ''}`}
              aria-current={nav.activeTab === 'today_queue' ? 'page' : undefined}
              onClick={() => navActions.setTab('today_queue')}
            >
              <span className={css.navItemLeading}>
                <IconAlarmClockOutlineRegular size={15} className={css.navIcon} />
                <span className={css.navLabel}>{t('navTodayQueue')}</span>
              </span>
              {counts.badgeTotal > 0 && (
                <span className={counts.overdue > 0 ? `${css.navCount} ${css.navCountDanger}` : css.navCount}>
                  {counts.badgeTotal}
                </span>
              )}
            </button>
            <button
              type="button"
              className={`${css.navItem} ${nav.activeTab === 'by_person' ? css.navItemActive : ''}`}
              aria-current={nav.activeTab === 'by_person' ? 'page' : undefined}
              onClick={() => navActions.setTab('by_person')}
            >
              <span className={css.navItemLeading}>
                <IconUsersOutlineRegular size={15} className={css.navIcon} />
                <span className={css.navLabel}>{t('navByPerson')}</span>
              </span>
              <span className={css.navCount}>{counts.waitingOnOthers + counts.ballInMyCourt}</span>
            </button>
            <button
              type="button"
              className={`${css.navItem} ${nav.activeTab === 'projects' ? css.navItemActive : ''}`}
              aria-current={nav.activeTab === 'projects' ? 'page' : undefined}
              onClick={() => navActions.setTab('projects')}
            >
              <span className={css.navItemLeading}>
                <IconFolderOpenOutlineRegular size={15} className={css.navIcon} />
                <span className={css.navLabel}>{t('navProjects')}</span>
              </span>
            </button>
            <button
              type="button"
              className={`${css.navItem} ${nav.activeTab === 'people' ? css.navItemActive : ''}`}
              aria-current={nav.activeTab === 'people' ? 'page' : undefined}
              onClick={() => navActions.setTab('people')}
            >
              <span className={css.navItemLeading}>
                <IconUserOutlineRegular size={15} className={css.navIcon} />
                <span className={css.navLabel}>{t('navPeople')}</span>
              </span>
              <span className={css.navCount}>{people.length}</span>
            </button>
            <button
              type="button"
              className={`${css.navItem} ${nav.activeTab === 'archive' ? css.navItemActive : ''}`}
              aria-current={nav.activeTab === 'archive' ? 'page' : undefined}
              onClick={() => navActions.setTab('archive')}
            >
              <span className={css.navItemLeading}>
                <IconArchiveOutlineRegular size={15} className={css.navIcon} />
                <span className={css.navLabel}>{t('navArchive')}</span>
              </span>
              <span className={css.navCount}>{counts.completed + counts.cancelled}</span>
            </button>
          </div>

          <div className={css.navSpacer} />

          <div className={css.navFooter}>
            <Button
              variant="ghost"
              size="sm"
              className={css.exportBtn}
              icon={<IconDownloadOutlineRegular size={14} />}
              onClick={() => void handleExport('markdown')}
            >
              {t('actionExportMd')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className={css.exportBtn}
              icon={<IconDownloadOutlineRegular size={14} />}
              onClick={() => void handleExport('json')}
            >
              {t('actionExportJson')}
            </Button>
          </div>
        </nav>

        <main className={css.centerPane}>
          <header className={css.topBar}>
            <h2 className={css.viewHeading}>{t(WORKSPACE_TAB_LABEL_KEY[nav.activeTab])}</h2>

            <div className={css.topActions}>
              <Button variant="outline" size="sm" onClick={() => void handleTriggerBriefingNow()}>
                {t('actionDailyBriefing')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                icon={<IconSparkleRegular size={14} />}
                className={nav.showAiPanel ? css.activeOutlineBtn : undefined}
                onClick={() => navActions.toggleAiPanel()}
              >
                {t('actionAiAssistant')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={<IconPlusOutlineRegular size={14} />}
                onClick={() => setTaskModal({ mode: 'create' })}
              >
                {t('actionNewTask')}
              </Button>
            </div>
          </header>

          <div className={css.statBar}>
            {counts.needsClarification > 0 && (
              <span className={`${css.statPill} ${css.statWarn}`}>
                {t('summaryClarify')} {counts.needsClarification}
              </span>
            )}
            {counts.overdue > 0 && (
              <span className={`${css.statPill} ${css.statDanger}`}>
                {t('summaryOverdue')} {counts.overdue}
              </span>
            )}
            <span className={css.statPill}>{t('summaryDueToday')} {counts.dueToday}</span>
            <span className={css.statPill}>{t('summaryMyBall')} {counts.ballInMyCourt}</span>
            <span className={css.statPill}>{t('summaryWaiting')} {counts.waitingOnOthers}</span>
          </div>

          {nav.banner !== null && (
            <div className={css.banner} role="status">
              <div className={css.bannerText}>
                <span className={css.bannerTitle}>{nav.banner.title}</span>
                <span className={css.muted}>{nav.banner.body}</span>
              </div>
              <div className={css.bannerActions}>
                {nav.banner.taskId !== undefined && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      navActions.selectTask(nav.banner!.taskId!)
                      navActions.dismissBanner()
                    }}
                  >
                    {t('actionOpenInTasks')}
                  </Button>
                )}
                {nav.banner.kind === 'briefing' && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      navActions.toggleAiPanel(true)
                      navActions.dismissBanner()
                    }}
                  >
                    {t('actionAiAssistant')}
                  </Button>
                )}
                <Tooltip label={t('actionClose')} side="bottom" portal>
                  <button
                    type="button"
                    className={css.iconBtn}
                    aria-label={t('actionClose')}
                    onClick={() => navActions.dismissBanner()}
                  >
                    <IconCloseOutlineRegular size={14} />
                  </button>
                </Tooltip>
              </div>
            </div>
          )}

          {errorBanner !== null && (
            <div className={css.errorNotice} role="alert">
              <span className={css.errorMessage}>{errorBanner}</span>
              <Tooltip label={t('actionClose')} side="bottom" portal>
                <button
                  type="button"
                  className={css.iconBtn}
                  aria-label={t('actionClose')}
                  onClick={() => setErrorBanner(null)}
                >
                  <IconCloseOutlineRegular size={14} />
                </button>
              </Tooltip>
            </div>
          )}

          {(nav.activeTab === 'today_queue' || nav.activeTab === 'projects' || nav.activeTab === 'archive') && (
            <div className={css.filterBar}>
              <Input
                type="search"
                className={css.searchBox}
                icon={<IconSearchOutlineRegular size={14} />}
                placeholder={t('filterSearchPlaceholder')}
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
              {nav.activeTab !== 'archive' && (
                <div className={css.filterGroup}>
                  <button
                    type="button"
                    className={`${css.filterPill} ${ballFilter === 'all' ? css.filterPillActive : ''}`}
                    aria-pressed={ballFilter === 'all'}
                    onClick={() => setBallFilter('all')}
                  >
                    {t('filterAll')}
                  </button>
                  <button
                    type="button"
                    className={`${css.filterPill} ${ballFilter === 'mine' ? css.filterPillActive : ''}`}
                    aria-pressed={ballFilter === 'mine'}
                    onClick={() => setBallFilter('mine')}
                  >
                    {t('filterMyBall')}
                  </button>
                  <button
                    type="button"
                    className={`${css.filterPill} ${ballFilter === 'others' ? css.filterPillActive : ''}`}
                    aria-pressed={ballFilter === 'others'}
                    onClick={() => setBallFilter('others')}
                  >
                    {t('filterWaiting')}
                  </button>
                </div>
              )}
              {nav.activeTab === 'projects' && (
                <div className={css.filterGroup}>
                  <select
                    className={css.filterSelect}
                    aria-label={t('fieldProject')}
                    value={projectFilter}
                    onChange={e => setProjectFilter(e.target.value)}
                  >
                    <option value="">{t('filterAll')}</option>
                    <option value="__unassigned__">{t('filterUnassignedProject')}</option>
                    {projects.map(p => (
                      <option key={p.id} value={p.id}>{p.name} ({p.activeCount})</option>
                    ))}
                  </select>
                  <Button
                    variant="outline"
                    size="sm"
                    icon={<IconPlusOutlineRegular size={13} />}
                    onClick={() => setProjectModal({})}
                  >
                    {t('actionNewProject')}
                  </Button>
                </div>
              )}
            </div>
          )}

          <div className={css.contentScroll}>
            {loadingList && tasks.length === 0 && briefing === null && nav.activeTab !== 'people' && (
              <TaskListSkeleton label={t('loadingTasks')} />
            )}

            {nav.activeTab === 'today_queue' && (
              <>
                {todayBuckets.clarify.length === 0 && todayBuckets.overdue.length === 0 && todayBuckets.dueToday.length === 0 && !loadingList && (
                  <div className={css.emptyState}>{t('emptyTodayQueue')}</div>
                )}

                {todayBuckets.clarify.length > 0 && (
                  <section className={css.groupSection}>
                    <div className={css.groupHeader}>
                      <span className={css.groupTitle}>
                        <span className={css.dotWarn} aria-hidden="true" />
                        <span>{t('sectionClarify')}</span>
                        <span className={css.groupCount}>{todayBuckets.clarify.length}</span>
                      </span>
                    </div>
                    {todayBuckets.clarify.map(renderTaskCard)}
                  </section>
                )}

                {todayBuckets.overdue.length > 0 && (
                  <section className={css.groupSection}>
                    <div className={css.groupHeader}>
                      <span className={css.groupTitle}>
                        <span className={css.dotDanger} aria-hidden="true" />
                        <span>{t('sectionOverdue')}</span>
                        <span className={css.groupCount}>{todayBuckets.overdue.length}</span>
                      </span>
                    </div>
                    {todayBuckets.overdue.map(renderTaskCard)}
                  </section>
                )}

                {todayBuckets.dueToday.length > 0 && (
                  <section className={css.groupSection}>
                    <div className={css.groupHeader}>
                      <span className={css.groupTitle}>
                        <span className={css.dotAccent} aria-hidden="true" />
                        <span>{t('sectionDueToday')}</span>
                        <span className={css.groupCount}>{todayBuckets.dueToday.length}</span>
                      </span>
                    </div>
                    {todayBuckets.dueToday.map(renderTaskCard)}
                  </section>
                )}
              </>
            )}

            {nav.activeTab === 'by_person' && (
              <>
                {(briefing?.byPerson.length ?? 0) === 0 && !loadingList && (
                  <div className={css.emptyState}>{t('emptyList')}</div>
                )}
                {briefing?.byPerson.map(group => (
                  <section key={group.person.id} className={css.personCard}>
                    <div className={css.personHeader}>
                      <div className={css.personMeta}>
                        <span className={css.personName}>{group.person.name}</span>
                        {group.person.isSelf && <span className={css.statusTag}>{t('badgeSelf')}</span>}
                        {group.person.team !== '' && <span className={css.muted}>{group.person.team}</span>}
                        {group.person.imHandle !== '' && (
                          <span className={css.statusTag}>
                            {group.person.imChannel !== null ? t(IM_CHANNEL_LABEL_KEY[group.person.imChannel]) : t('imChannelOther')}: {group.person.imHandle}
                          </span>
                        )}
                        {group.overdueCount > 0 && (
                          <span className={`${css.statPill} ${css.statDanger}`}>
                            {t('summaryOverdue')} {group.overdueCount}
                          </span>
                        )}
                        <span className={css.statPill}>
                          {t('summaryDueToday')} {group.dueTodayCount} / {group.activeCount}
                        </span>
                      </div>
                      {!group.person.isSelf && (
                        <div className={css.personActions}>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => void handleCopyPersonAlignment(group.person, group.tasks)}
                          >
                            {copiedPersonId === group.person.id ? t('actionCopied') : t('actionCopyAlignment')}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            icon={<IconSparkleRegular size={13} />}
                            className={css.checkinBtn}
                            onClick={() => handleDraftNudgeWithAi(group.person.name, group.person.id)}
                          >
                            {t('actionDraftNudge')}
                          </Button>
                        </div>
                      )}
                    </div>
                    <div className={css.personTaskList}>
                      {group.tasks.map(renderTaskCard)}
                    </div>
                  </section>
                ))}
              </>
            )}

            {(nav.activeTab === 'projects' || nav.activeTab === 'archive') && (
              <>
                {tasks.length === 0 && !loadingList ? (
                  <div className={css.emptyState}>{t('emptyList')}</div>
                ) : (
                  <div className={css.groupSection}>
                    {tasks.map(renderTaskCard)}
                  </div>
                )}
              </>
            )}

            {nav.activeTab === 'people' && (
              <>
                <div className={css.peopleToolbar}>
                  <Checkbox
                    checked={showArchivedPeople}
                    onChange={setShowArchivedPeople}
                    label={t('filterShowArchived')}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    icon={<IconPlusOutlineRegular size={13} />}
                    onClick={() => setPersonModal({})}
                  >
                    {t('actionNewPerson')}
                  </Button>
                </div>
                {people.length === 0 ? (
                  <div className={css.emptyState}>{t('emptyPeople')}</div>
                ) : (
                  <div className={css.groupSection}>
                    {people.map(person => (
                      <div key={person.id} className={css.personCard}>
                        <div className={css.personHeader}>
                          <div className={css.personMeta}>
                            <span className={css.personName}>{person.name}</span>
                            {person.isSelf && <span className={css.statusTag}>{t('badgeSelf')}</span>}
                            {person.archived && <span className={css.statusTag}>{t('badgeArchived')}</span>}
                            {person.aliases.length > 0 && (
                              <span className={css.muted}>({person.aliases.join(', ')})</span>
                            )}
                            {person.team !== '' && <span className={css.muted}>{person.team}</span>}
                            {person.role !== '' && <span className={css.muted}>· {person.role}</span>}
                            {person.imHandle !== '' && (
                              <span className={css.statusTag}>
                                {person.imChannel !== null ? t(IM_CHANNEL_LABEL_KEY[person.imChannel]) : t('imChannelOther')}: {person.imHandle}
                              </span>
                            )}
                          </div>
                          <div className={css.personActions}>
                            <span className={css.statPill}>
                              {person.activeCount} ({t('summaryOverdue')} {person.overdueCount})
                            </span>
                            <Button variant="outline" size="sm" onClick={() => setPersonModal({ initial: person })}>
                              {t('actionEdit')}
                            </Button>
                            {!person.isSelf && (
                              <>
                                <Button variant="outline" size="sm" onClick={() => setMergePersonSource(person)}>
                                  {t('actionMerge')}
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={async () => {
                                    try {
                                      await api.archivePerson(person.id, !person.archived)
                                      await refreshAll()
                                    } catch (error: unknown) {
                                      setErrorBanner(t('errorGeneric', { message: error instanceof Error ? error.message : String(error) }))
                                    }
                                  }}
                                >
                                  {person.archived ? t('actionUnarchive') : t('actionArchive')}
                                </Button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            <div className={css.mobileExportBar}>
              <Button
                variant="outline"
                size="sm"
                icon={<IconDownloadOutlineRegular size={13} />}
                onClick={() => void handleExport('markdown')}
              >
                {t('actionExportMd')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                icon={<IconDownloadOutlineRegular size={13} />}
                onClick={() => void handleExport('json')}
              >
                {t('actionExportJson')}
              </Button>
            </div>
          </div>
        </main>

        {hasSideOverlay && (
          <div
            className={css.overlayScrim}
            aria-hidden="true"
            onClick={() => {
              if (nav.showAiPanel) navActions.toggleAiPanel(false)
              else navActions.selectTask(null)
            }}
          />
        )}

        {nav.selectedTaskId !== null && (
          <TaskDetailDrawer
            detail={selectedDetail}
            loading={loadingDetail}
            t={t}
            onClose={() => navActions.selectTask(null)}
            onSelectTask={id => navActions.selectTask(id)}
            onOpenSession={navActions.openSession}
            onCheckin={tk => setCheckinTask(tk)}
            onEdit={tk => setTaskModal({ mode: 'edit', task: tk })}
            onComplete={tk => void handleCompleteSimple(tk)}
            onCancelTask={tk => void handleCancelSimple(tk)}
            onReopen={tk => void handleReopenTask(tk)}
            onDelete={tk => setDeleteTaskTarget(tk)}
            onAddSubtask={parent => setTaskModal({ mode: 'create', parent })}
            onPromoteSubtask={async (sub) => {
              try {
                await api.promoteSubtask(sub.id)
                await refreshAll()
              } catch (error: unknown) {
                setErrorBanner(t('errorGeneric', { message: error instanceof Error ? error.message : String(error) }))
              }
            }}
            onCompleteSubtask={(sub, isLastActive, parent) => {
              if (isLastActive && !isTerminalStatus(parent.status)) {
                setLastSubtaskPrompt({ subtask: sub, parent })
              } else {
                void handleCompleteSimple(sub)
              }
            }}
          />
        )}

        {nav.showAiPanel && renderSlot('oh-my-task.ai.sidebar', {
          pendingAiPrompt: nav.pendingAiPrompt,
          onClose: () => navActions.toggleAiPanel(false),
        })}
      </div>

      {taskModal !== null && (
        <TaskFormModal
          mode={taskModal.mode}
          initialTask={taskModal.mode === 'edit' ? taskModal.task : undefined}
          parentTask={taskModal.mode === 'create' ? taskModal.parent : undefined}
          people={people}
          projects={projects}
          t={t}
          onClose={() => setTaskModal(null)}
          onSubmit={handleTaskFormSubmit}
        />
      )}

      {checkinTask !== null && (
        <CheckinModal
          task={checkinTask}
          people={people}
          t={t}
          onClose={() => setCheckinTask(null)}
          onSubmit={async (payload) => {
            const res = await api.checkinTask({
              taskId: checkinTask.id,
              summary: payload.summary,
              source: payload.source,
              status: payload.status,
              nextAction: payload.nextAction,
              actorName: payload.actorName,
              followUp: payload.followUp,
            })
            navActions.setCounts(res.counts)
            await refreshAll()
          }}
        />
      )}

      {lastSubtaskPrompt !== null && (
        <LastSubtaskAcceptanceModal
          parentTitle={lastSubtaskPrompt.parent.title}
          people={people}
          t={t}
          onClose={() => setLastSubtaskPrompt(null)}
          onConfirm={async (resolution: ParentLastSubtaskResolution) => {
            const res = await api.completeTask({
              taskId: lastSubtaskPrompt.subtask.id,
              parentResolution: resolution,
            })
            navActions.setCounts(res.counts)
            await refreshAll()
          }}
        />
      )}

      {deleteTaskTarget !== null && (
        <DeleteTaskModal
          task={deleteTaskTarget}
          t={t}
          onClose={() => setDeleteTaskTarget(null)}
          onConfirm={async (strategy) => {
            const res = await api.deleteTask({
              taskId: deleteTaskTarget.id,
              subtaskStrategy: strategy,
            })
            navActions.setCounts(res.counts)
            if (nav.selectedTaskId === deleteTaskTarget.id) {
              navActions.selectTask(null)
            }
            await refreshAll()
          }}
        />
      )}

      {personModal !== null && (
        <PersonFormModal
          initial={personModal.initial}
          t={t}
          onClose={() => setPersonModal(null)}
          onSubmit={async (data) => {
            await api.upsertPerson(data)
            await refreshAll()
          }}
        />
      )}

      {mergePersonSource !== null && (
        <MergePersonModal
          source={mergePersonSource}
          candidates={people.filter(p => p.id !== mergePersonSource.id && !p.archived)}
          t={t}
          onClose={() => setMergePersonSource(null)}
          onConfirm={async (targetId) => {
            await api.mergePeople(mergePersonSource.id, targetId)
            await refreshAll()
          }}
        />
      )}

      {projectModal !== null && (
        <ProjectFormModal
          initial={projectModal.initial}
          t={t}
          onClose={() => setProjectModal(null)}
          onSubmit={async (data) => {
            await api.upsertProject(data)
            await refreshAll()
          }}
        />
      )}
    </div>
  )
}

export { SELF_PERSON_ID }
