import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { parseTaskCitationUrl } from '../shared/citation.ts'
import { TASK_PANEL_ID } from '../shared/protocol.ts'
import type { TaskId } from '../shared/types.ts'
import { TaskClientApi } from './api.ts'
import { TaskToolCard, type TaskToolCardInjected } from './chat/TaskToolCard.tsx'
import { en, NS, zh, type TaskLocaleKey } from './locales.ts'
import { PluginConfigPanel, type PluginConfigPanelInjected } from './settings/PluginConfigPanel.tsx'
import { TaskNavigationStore } from './store.ts'
import { SidebarBadge, type SidebarBadgeInjected } from './workspace/SidebarBadge.tsx'
import { TaskAiConversation, TaskAiSidebar, type TaskAiSidebarInjected } from './workspace/TaskAiSidebar.tsx'
import { TaskIcon } from './workspace/TaskIcon.tsx'
import { TaskWorkspacePage, type TaskWorkspacePageInjected } from './workspace/TaskWorkspacePage.tsx'

export type {} from './workspace/TaskAiSidebar.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Task Delegation & Follow-up plugin UI copy. */
    ohMyTask: TaskLocaleKey
  }
}

const PANEL_ID = TASK_PANEL_ID as MainPanelId
const TASK_WRITE_TOOL_NAMES = [
  'task_create',
  'task_checkin',
  'task_update',
  'task_complete',
  'task_delete',
  'task_batch_update',
] as const

/** Compiled stylesheet map injected into the enclosing bundle IIFE by tsdown.config.ts. */
declare const __omtStyles: Record<string, { readonly text: () => string }> | undefined

function tryDesktopNotification(title: string, body: string, onClick: () => void): void {
  if (typeof window === 'undefined' || !('Notification' in window)) return
  try {
    if (window.Notification.permission === 'granted') {
      const note = new window.Notification(title, { body })
      note.onclick = () => {
        window.focus?.()
        onClick()
      }
    }
  } catch (_notificationBlocked) {
    // Desktop/browser notification restrictions fall back cleanly to the in-app banner.
  }
}

/** Browser services required by the `oh-my-task` client plugin. */
export const inject = ['slots', 'locale', 'connection']

/**
 * Mount the `oh-my-task` Browser/Electron Client plugin.
 * Registers bilingual locales, left sidebar entry + live badge count, main Task workspace page,
 * embedded AI side assistant, undoable chat tool cards, plugin config panel, live SSE reminders,
 * and clickable `task://` citation link navigation.
 * @param ctx - Browser Cordis plugin context.
 */
export function apply(ctx: ClientContext): void {
  const legacyStyles = typeof __omtStyles !== 'undefined' ? __omtStyles : undefined
  if (legacyStyles !== undefined && typeof document !== 'undefined' && typeof document.head?.appendChild === 'function') {
    ctx.effect(() => {
      const hasManagedStyles = typeof document.querySelector === 'function'
        && document.querySelector(`style[data-plugin=${JSON.stringify(TASK_PANEL_ID)}][data-path]`) !== null
      if (hasManagedStyles) return () => {}
      const created: HTMLStyleElement[] = []
      for (const [stylePath, entry] of Object.entries(legacyStyles)) {
        const tagId = `${TASK_PANEL_ID}/${stylePath}`
        if (typeof document.querySelector === 'function'
          && document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) {
          continue
        }
        const tag = document.createElement('style')
        tag.setAttribute('data-plugin', TASK_PANEL_ID)
        tag.setAttribute('data-plugin-css', tagId)
        tag.textContent = entry.text()
        document.head.appendChild(tag)
        created.push(tag)
      }
      return () => {
        for (const tag of created) tag.remove?.()
      }
    }, 'oh-my-task: legacy style fallback')
  }

  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'oh-my-task: locales')
  const t = ctx.locale.bind(NS)
  const connection = ctx.get('connection') as ConnectionHandle
  const api = new TaskClientApi(connection)
  const store = new TaskNavigationStore()

  const getLayout = (): ILayout | undefined => ctx.get('layout') as ILayout | undefined
  const getSessions = (): ISessions | undefined => ctx.get('sessions') as ISessions | undefined

  const openTaskPanel = (taskId?: TaskId) => {
    if (taskId !== undefined) store.openTask(taskId)
    const layout = getLayout()
    if (layout === undefined) return
    try {
      layout.selectPanel(PANEL_ID)
    } catch (_panelUnmounted) {
      // Layout throws only if main panel slot is absent in minimal test harnesses.
    }
  }

  const openSession = (sessionId: string) => {
    const sessions = getSessions() as (ISessions & { select?: (id: SessionId) => void }) | undefined
    sessions?.select?.(sessionId as SessionId)
  }

  const retainSession = async (sessionId: SessionId) => {
    const sessions = getSessions()
    if (sessions === undefined) return undefined
    const retain = () => sessions.retain(sessionId, {
      source: 'ohMyTask',
      facets: { conversation: true },
    })
    if (sessions.list.getSnapshot().byId[sessionId] !== undefined) {
      return retain()
    }
    await sessions.refresh()
    return retain()
  }

  let disposed = false
  const pluginAbort = typeof AbortController === 'function' ? new AbortController() : undefined

  const refreshCountsGuarded = () => {
    if (disposed) return
    void api.getCounts(pluginAbort?.signal).then(
      counts => {
        if (!disposed && !pluginAbort?.signal.aborted) store.setCounts(counts)
      },
      () => undefined,
    )
  }

  // Subscribe to live Host SSE events for sidebar badge counts, cross-view refresh, and reminders.
  ctx.effect(() => {
    refreshCountsGuarded()

    const unsubscribe = api.subscribeEvents((event) => {
      if (disposed) return
      if (event.type === 'tasks/changed') {
        store.setCounts(event.counts)
        store.bumpRefresh()
      } else if (event.type === 'people/changed' || event.type === 'projects/changed' || event.type === 'settings/changed') {
        store.bumpRefresh()
      } else if (event.type === 'reminder/due') {
        const title = t('reminderDueTitle', { title: event.title })
        const body = t('reminderDueBody', { actor: event.actorName, next: event.nextAction })
        store.showBanner({
          id: `due_${event.taskId}_${event.firedAt}`,
          kind: 'due',
          title,
          body,
          taskId: event.taskId,
          firedAt: event.firedAt,
        })
        tryDesktopNotification(title, body, () => openTaskPanel(event.taskId))
      } else if (event.type === 'reminder/daily-summary') {
        const title = t('reminderDailyTitle')
        const body = t('reminderDailyBody', {
          overdue: event.counts.overdue,
          dueToday: event.counts.dueToday,
          clarify: event.counts.needsClarification,
        })
        store.setCounts(event.counts)
        store.showBanner({
          id: `daily_${event.todayDate}`,
          kind: 'daily',
          title,
          body,
          firedAt: event.firedAt,
        })
        tryDesktopNotification(title, body, () => openTaskPanel())
      } else if (event.type === 'briefing/ready') {
        const title = t('actionDailyBriefing')
        const body = t('reminderBriefingReady')
        store.showBanner({
          id: `briefing_${event.todayDate}`,
          kind: 'briefing',
          title,
          body,
          firedAt: event.firedAt,
        })
        tryDesktopNotification(title, body, () => {
          store.toggleAiPanel(true)
          openTaskPanel()
        })
      }
    })

    return () => {
      disposed = true
      pluginAbort?.abort()
      unsubscribe()
    }
  }, 'oh-my-task: live events and badge sync')

  if (typeof ctx.on === 'function') {
    ctx.on('connection/reset', () => {
      if (disposed) return
      store.bumpConnectionGeneration()
      refreshCountsGuarded()
    })
  }

  const pageInjected: TaskWorkspacePageInjected = {
    api,
    navActions: {
      setTab: tab => store.setTab(tab),
      selectTask: taskId => store.selectTask(taskId),
      toggleAiPanel: force => store.toggleAiPanel(force),
      requestAiPrompt: prompt => store.requestAiPrompt(prompt),
      dismissBanner: () => store.dismissBanner(),
      setCounts: counts => store.setCounts(counts),
      openSession,
    },
    hooks: {
      nav: store.nav,
      counts: store.counts,
    },
  }

  const badgeInjected: SidebarBadgeInjected = {
    hooks: { counts: store.counts },
  }

  const aiSidebarInjected: TaskAiSidebarInjected = {
    api,
    retainSession,
    consumePendingAiPrompt: () => store.consumePendingAiPrompt(),
  }

  const toolCardInjected: TaskToolCardInjected = {
    api,
    openTask: taskId => openTaskPanel(taskId),
  }

  const pluginConfigInjected: PluginConfigPanelInjected = { api }

  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    children: { 'oh-my-task.ai.sidebar': { kind: 'single', scope: 'root' } },
    inject: (): TaskWorkspacePageInjected => pageInjected,
  }, TaskWorkspacePage)), 'oh-my-task: main panel')

  ctx.effect(() => ctx.slots.inject('oh-my-task.ai.sidebar', () => ctx.slots.register({
    name: 'oh-my-task.ai.sidebar',
    locale: NS,
    children: { 'oh-my-task.ai.conversation': { kind: 'single', scope: 'session' } },
    inject: (): TaskAiSidebarInjected => aiSidebarInjected,
  }, TaskAiSidebar)), 'oh-my-task: ai sidebar')

  ctx.effect(() => ctx.slots.inject('oh-my-task.ai.conversation', () => ctx.slots.register({
    name: 'oh-my-task.ai.conversation',
  }, TaskAiConversation)), 'oh-my-task: embedded ai conversation')

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 22,
    locale: NS,
    label: () => t('panelTitle'),
  }, TaskIcon)), 'oh-my-task: sidebar entry')

  ctx.effect(() => ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
    name: 'sidebar.panellist.trailing',
    id: PANEL_ID,
    locale: NS,
    inject: (): SidebarBadgeInjected => badgeInjected,
  }, SidebarBadge)), 'oh-my-task: sidebar badge')

  for (const toolName of TASK_WRITE_TOOL_NAMES) {
    ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview',
      key: toolName,
      locale: NS,
      inject: (): TaskToolCardInjected => toolCardInjected,
    }, TaskToolCard)), `oh-my-task: tool card ${toolName}`)
  }

  ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: TASK_PANEL_ID,
    locale: NS,
    inject: (): PluginConfigPanelInjected => pluginConfigInjected,
  }, PluginConfigPanel)), 'oh-my-task: plugin config panel')

  // Intercept `task://<taskId>` citation links rendered by Chat Markdown to open directly in Tasks.
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    ctx.effect(() => {
      const onClick = (event: MouseEvent) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return
        }
        const target = event.target as HTMLElement | null
        const anchor = target?.closest?.('a[href^="task://"]') as HTMLAnchorElement | null
        if (anchor === null) return
        const href = anchor.getAttribute('href')
        if (href === null) return
        const taskId = parseTaskCitationUrl(href)
        if (taskId === undefined) return
        event.preventDefault()
        event.stopPropagation()
        openTaskPanel(taskId)
      }
      document.addEventListener('click', onClick, true)
      return () => {
        document.removeEventListener('click', onClick, true)
      }
    }, 'oh-my-task: task citation navigation')
  }
}
