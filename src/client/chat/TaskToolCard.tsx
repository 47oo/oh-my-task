import { useEffect, useState } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { TaskId, TaskToolPresentationMeta, UndoEntryId } from '../../shared/types.ts'
import type { TaskClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import css from './TaskToolCard.module.css'

export interface TaskToolCardInjected {
  readonly api: TaskClientApi
  readonly openTask: (taskId: TaskId) => void
}

type TaskToolCardProps =
  ToolCallViewProps
  & PropsLocale<typeof NS>
  & InjectFace<TaskToolCardInjected>

function extractTaskMeta(meta: unknown): TaskToolPresentationMeta | null {
  if (typeof meta !== 'object' || meta === null || !('taskAction' in meta)) return null
  const candidate = (meta as { readonly taskAction?: unknown }).taskAction
  if (typeof candidate !== 'object' || candidate === null) return null
  const rec = candidate as Record<string, unknown>
  if (typeof rec.op !== 'string' || typeof rec.summary !== 'string' || !Array.isArray(rec.tasks)) {
    return null
  }
  return candidate as TaskToolPresentationMeta
}

function flattenResultText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map(part => (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * Custom DSH Tool View (`tool.call.toolview`) for `task_*` write tools.
 * Renders affected tasks with Follow-up Triad summary, direct open link, and persistent one-click undo.
 */
export function TaskToolCard(props: TaskToolCardProps) {
  const { phase, toolName, t, api, openTask } = props
  const [reverting, setReverting] = useState(false)
  const [reverted, setReverted] = useState(false)
  const [revertError, setRevertError] = useState<string | null>(null)

  const actionMeta = phase === 'result' && !props.block.isError ? extractTaskMeta(props.block.meta) : null
  const undoId = actionMeta?.undoId as UndoEntryId | undefined

  useEffect(() => {
    if (undoId === undefined) return
    const controller = new AbortController()
    void api.getUndoStatus(undoId, controller.signal).then(
      (status) => {
        if (!controller.signal.aborted && status.reverted) {
          setReverted(true)
        }
      },
      () => undefined,
    )
    return () => controller.abort()
  }, [api, undoId])

  if (phase === 'preparing' || phase === 'start') {
    return (
      <div className={css.card}>
        <div className={css.header}>
          <div className={css.titleRow}>
            <StateDot state="ongoing" />
            <span className={css.opBadge}>{toolName}</span>
            <span className={css.statusText}>{t('toolRunning')}</span>
          </div>
        </div>
      </div>
    )
  }

  const { block } = props
  if (block.isError) {
    const errMsg = flattenResultText(block.content) || t('toolError')
    return (
      <div className={css.card}>
        <div className={css.header}>
          <div className={css.titleRow}>
            <span className={`${css.opBadge} ${css.opDelete}`}>{toolName}</span>
            <span className={css.statusText}>{t('toolError')}</span>
          </div>
        </div>
        <div className={css.errorBox} role="alert">{errMsg}</div>
      </div>
    )
  }

  if (actionMeta === null) {
    return (
      <div className={css.card}>
        <div className={css.header}>
          <span className={css.opBadge}>{toolName}</span>
        </div>
        <div className={css.statusText}>{flattenResultText(block.content)}</div>
      </div>
    )
  }

  const opLabel = (() => {
    switch (actionMeta.op) {
      case 'create': return t('toolOpCreate')
      case 'checkin': return t('toolOpCheckin')
      case 'update': return t('toolOpUpdate')
      case 'complete': return t('toolOpComplete')
      case 'delete': return t('toolOpDelete')
      case 'batch_update': return t('toolOpBatch')
    }
  })()

  const handleUndo = async () => {
    if (undoId === undefined || reverting || reverted) return
    setReverting(true)
    setRevertError(null)
    try {
      await api.revertUndo(undoId)
      setReverted(true)
    } catch (error: unknown) {
      setRevertError(error instanceof Error ? error.message : String(error))
    } finally {
      setReverting(false)
    }
  }

  return (
    <div className={css.card}>
      <div className={css.header}>
        <div className={css.titleRow}>
          <span className={`${css.opBadge} ${actionMeta.op === 'delete' ? css.opDelete : ''}`}>{opLabel}</span>
          <span className={css.summary}>{actionMeta.summary}</span>
        </div>
        {undoId !== undefined && (
          <div className={css.actions}>
            {reverted ? (
              <span className={css.revertedTag}>{t('actionUndone')}</span>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={reverting}
                onClick={() => void handleUndo()}
              >
                {t('actionUndo')}
              </Button>
            )}
          </div>
        )}
      </div>

      {actionMeta.tasks.length > 0 && (
        <div className={css.taskList}>
          {actionMeta.tasks.map(task => (
            <div key={task.id} className={css.taskRow}>
              <div className={css.taskMain}>
                <span className={css.taskTitle}>{task.title}</span>
                <div className={css.triadLine}>
                  {task.nextAction !== null && <span>{t('labelNextAction')} {task.nextAction}</span>}
                  {task.actorName !== null && <span>{t('labelActor')} {task.actorName}</span>}
                  {task.followUpLabel !== null && <span>{t('labelFollowUp')} {task.followUpLabel}</span>}
                </div>
              </div>
              {actionMeta.op !== 'delete' && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => openTask(task.id)}
                >
                  {t('actionOpenInTasks')}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {revertError !== null && (
        <div className={css.errorBox} role="alert">{revertError}</div>
      )}
    </div>
  )
}
