import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConversationViewsProps, WorkspaceSelectedHandler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  Button,
  IconCloseOutlineRegular,
  IconNewChatOutlineRegular,
  IconSparkleRegular,
  StateDot,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  InjectFace,
  PropsLocale,
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { TaskClientError, type TaskClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import css from './TaskAiSidebar.module.css'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Embedded Task workspace AI follow-up assistant panel. */
    ohMyTask: unknown
  }
}

export interface TaskAiSidebarOwnerProps {
  readonly pendingAiPrompt: string | null
  readonly onClose: () => void
}

export interface TaskAiSidebarInjected {
  readonly api: TaskClientApi
  readonly retainSession: (sessionId: SessionId) => Promise<SessionReference | undefined>
  readonly consumePendingAiPrompt: () => string | null
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'oh-my-task.ai.sidebar': { kind: 'single'; scope: 'root'; owner: TaskAiSidebarOwnerProps }
    'oh-my-task.ai.conversation': { kind: 'single'; scope: 'session' }
  }
}

function TaskAiChatView({ renderSlot }: ConversationViewsProps) {
  return <>{renderSlot('conversation.session', { view: 'chat' })}</>
}

const ignoreWorkspacePick: WorkspaceSelectedHandler = () => Promise.resolve()

/**
 * Embedded DSH Conversation registered on `oh-my-task.ai.conversation`.
 */
export function TaskAiConversation({
  useSession,
  renderFactorySlot,
}: PropsRuntime<'oh-my-task.ai.conversation'> & PropsRenderFactories) {
  const phase = useSession(session => (session.openState === 'loading' ? 'settling' : 'active'))
  return renderFactorySlot(
    'conversation.content',
    { variant: 'embedded', phase, hero: false, onWorkspaceSelected: ignoreWorkspacePick },
    { slots: { views: TaskAiChatView } },
  )
}

type TaskAiSidebarProps =
  PropsRuntime<'oh-my-task.ai.sidebar'>
  & PropsRenderSlots<'oh-my-task.ai.conversation'>
  & InjectFace<TaskAiSidebarInjected>
  & PropsLocale<typeof NS>

/**
 * Collapsible right-side AI follow-up assistant panel mounted inside `TaskWorkspacePage`.
 * Tracks the active `SessionReference` via ref and monotonic request sequence so unmounts and
 * overlapping session switches never leak retained DSH sessions.
 */
export function TaskAiSidebar({
  pendingAiPrompt,
  onClose,
  api,
  retainSession,
  consumePendingAiPrompt,
  SessionProvider,
  renderSlot,
  t,
}: TaskAiSidebarProps) {
  const [sessionRef, setSessionRef] = useState<SessionReference | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const activeRefHolder = useRef<SessionReference | null>(null)
  const requestSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  const swapActiveRef = useCallback((next: SessionReference | null) => {
    const prev = activeRefHolder.current
    activeRefHolder.current = next
    setSessionRef(next)
    if (prev !== null && prev !== next) {
      prev.release()
    }
  }, [])

  const acquireAndMount = useCallback(async (sessionId: SessionId, seq: number, signal: AbortSignal) => {
    const ref = await retainSession(sessionId)
    if (!mountedRef.current || signal.aborted || requestSeqRef.current !== seq) {
      ref?.release()
      return
    }
    if (ref === undefined) {
      throw new TaskClientError('task/session-unavailable', t('errorSessionControllerUnavailable'))
    }
    swapActiveRef(ref)
  }, [retainSession, swapActiveRef, t])

  const mountSession = useCallback(async (createFresh: boolean) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++requestSeqRef.current

    setLoading(true)
    setErrorText(null)
    try {
      const { sessionId } = createFresh
        ? await api.createNewAiSession(controller.signal)
        : await api.getOrCreateAiSession(controller.signal)
      if (!mountedRef.current || controller.signal.aborted || requestSeqRef.current !== seq) return
      await acquireAndMount(sessionId as SessionId, seq, controller.signal)
    } catch (error: unknown) {
      if (mountedRef.current && !controller.signal.aborted && requestSeqRef.current === seq) {
        setErrorText(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (mountedRef.current && !controller.signal.aborted && requestSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [api, acquireAndMount])

  useEffect(() => {
    mountedRef.current = true
    void mountSession(false)
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      const active = activeRefHolder.current
      activeRefHolder.current = null
      active?.release()
    }
  }, [mountSession])

  useEffect(() => {
    if (sessionRef === null || pendingAiPrompt === null) return
    const prompt = consumePendingAiPrompt()
    if (prompt === null) return
    void sessionRef.ready.then(
      binding => binding.session.prompt([{ type: 'text', text: prompt }], 'queue'),
      () => undefined,
    )
  }, [sessionRef, pendingAiPrompt, consumePendingAiPrompt])

  const handleNewChat = async () => {
    if (busy) return
    setBusy(true)
    try {
      await mountSession(true)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleTriggerBriefing = async () => {
    if (busy) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++requestSeqRef.current

    setBusy(true)
    setErrorText(null)
    try {
      const { sessionId } = await api.triggerAiBriefing(controller.signal)
      if (!mountedRef.current || controller.signal.aborted || requestSeqRef.current !== seq) return
      if (activeRefHolder.current === null || activeRefHolder.current.sessionId !== sessionId) {
        await acquireAndMount(sessionId as SessionId, seq, controller.signal)
      }
    } catch (error: unknown) {
      if (mountedRef.current && !controller.signal.aborted && requestSeqRef.current === seq) {
        setErrorText(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setBusy(false)
      }
    }
  }

  return (
    <aside className={css.sidebar} aria-label={t('aiSidebarTitle')}>
      <div className={css.header}>
        <span className={css.title}>
          <IconSparkleRegular size={14} className={css.titleIcon} />
          <span className={css.titleText}>{t('aiSidebarTitle')}</span>
        </span>
        <div className={css.actions}>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || loading}
            onClick={() => void handleTriggerBriefing()}
          >
            {t('actionDailyBriefing')}
          </Button>
          <Tooltip label={t('actionNewChat')} side="bottom" portal>
            <button
              type="button"
              className={css.iconBtn}
              aria-label={t('actionNewChat')}
              disabled={busy || loading}
              onClick={() => void handleNewChat()}
            >
              <IconNewChatOutlineRegular size={14} />
            </button>
          </Tooltip>
          <Tooltip label={t('actionClose')} side="bottom" portal>
            <button
              type="button"
              className={css.iconBtn}
              aria-label={t('actionClose')}
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </Tooltip>
        </div>
      </div>

      <div className={css.body}>
        {loading && sessionRef === null && (
          <div className={css.loadingState} role="status">
            <StateDot state="ongoing" />
            <span>{t('aiSidebarLoading')}</span>
          </div>
        )}
        {errorText !== null && (
          <div className={css.errorState}>
            <div className={css.errorBox} role="alert">
              {t('aiSidebarError', { message: errorText })}
            </div>
            <Button variant="outline" size="sm" onClick={() => void mountSession(false)}>
              {t('actionRetry')}
            </Button>
          </div>
        )}
        {sessionRef !== null && (
          <SessionProvider session={sessionRef}>
            {renderSlot('oh-my-task.ai.conversation', {})}
          </SessionProvider>
        )}
      </div>
    </aside>
  )
}
