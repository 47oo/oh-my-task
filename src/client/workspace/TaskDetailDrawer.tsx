import { isSafeContextLink } from '../../shared/protocol.ts'
import { formatFollowUpLabel, formatLocalDate, formatLocalTime } from '../../shared/time.ts'
import { isTerminalStatus } from '../../shared/triad.ts'
import type { TaskDetailView, TaskId, TaskView } from '../../shared/types.ts'
import {
  CHECKIN_SOURCE_LABEL_KEY,
  LINK_KIND_LABEL_KEY,
  RECURRENCE_LABEL_KEY,
  SOURCE_CHANNEL_LABEL_KEY,
  STATUS_LABEL_KEY,
} from './label-helpers.ts'
import type { TranslateFn } from './TaskModals.tsx'
import css from './TaskDetailDrawer.module.css'

function formatTimestamp(ms: number): string {
  return `${formatLocalDate(ms)} ${formatLocalTime(ms)}`
}

/**
 * Right-hand detail drawer inspecting a single Task's Follow-up Triad, parent/subtasks,
 * sanitized context links (`url` / `kb://` / `dsh_session`), and immutable Check-in timeline.
 */
export function TaskDetailDrawer({
  detail,
  loading,
  t,
  onClose,
  onSelectTask,
  onOpenSession,
  onCheckin,
  onEdit,
  onComplete,
  onCancelTask,
  onReopen,
  onDelete,
  onAddSubtask,
  onPromoteSubtask,
  onCompleteSubtask,
}: {
  readonly detail: TaskDetailView | null
  readonly loading: boolean
  readonly t: TranslateFn
  readonly onClose: () => void
  readonly onSelectTask: (taskId: TaskId) => void
  readonly onOpenSession?: (sessionId: string) => void
  readonly onCheckin: (task: TaskView) => void
  readonly onEdit: (task: TaskView) => void
  readonly onComplete: (task: TaskView) => void
  readonly onCancelTask: (task: TaskView) => void
  readonly onReopen: (task: TaskView) => void
  readonly onDelete: (task: TaskView) => void
  readonly onAddSubtask: (parent: TaskView) => void
  readonly onPromoteSubtask: (subtask: TaskView) => void
  readonly onCompleteSubtask: (subtask: TaskView, isLastActiveChild: boolean, parent: TaskView) => void
}) {
  if (loading && detail === null) {
    return (
      <aside className={css.drawer}>
        <div className={css.header}>
          <span className={css.muted}>{t('toolRunning')}</span>
          <button
            type="button"
            className={css.btn}
            aria-label={t('actionClose')}
            title={t('actionClose')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </aside>
    )
  }

  if (detail === null) return null

  const { task, parent, subtasks, checkins } = detail
  const closed = isTerminalStatus(task.status)
  const canAddSubtask = !closed && task.parentId === null && task.recurrenceKind === 'none'
  const activeSubtaskCount = subtasks.filter(s => !isTerminalStatus(s.status)).length

  const nextActionDisplay = task.hasActiveChildren
    ? t('badgeParentProgress', { done: task.childProgress.completed, total: task.childProgress.total })
    : (task.nextAction ?? '—')

  let actorDisplay = '—'
  if (task.hasActiveChildren) {
    const names = task.involvedActors.map(a => a.name).join('、')
    if (names !== '') actorDisplay = names
  } else if (task.actor !== null) {
    actorDisplay = task.actor.name
  }

  const metaParts: string[] = [task.priority.toUpperCase()]
  if (task.projectName !== null) metaParts.push(task.projectName)
  if (task.recurrenceKind !== 'none') metaParts.push(t(RECURRENCE_LABEL_KEY[task.recurrenceKind]))
  metaParts.push(t(SOURCE_CHANNEL_LABEL_KEY[task.sourceChannel]))

  return (
    <aside className={css.drawer}>
      <div className={css.header}>
        <div className={css.titleWrap}>
          {parent !== null && (
            <button type="button" className={css.parentLink} onClick={() => onSelectTask(parent.id)}>
              ← {parent.title}
            </button>
          )}
          <h3 className={css.title}>{task.title}</h3>
        </div>
        <button
          type="button"
          className={css.btn}
          aria-label={t('actionClose')}
          title={t('actionClose')}
          onClick={onClose}
        >
          ×
        </button>
      </div>

      <div className={css.toolbar}>
        {!closed && (
          <>
            <button type="button" className={css.btnPrimary} onClick={() => onCheckin(task)}>
              {task.status === 'needs_clarification' ? t('actionClarify') : t('actionCheckin')}
            </button>
            <button type="button" className={css.btn} onClick={() => onEdit(task)}>
              {t('actionEdit')}
            </button>
            <button type="button" className={css.btn} onClick={() => onComplete(task)}>
              {t('actionComplete')}
            </button>
            <button type="button" className={css.btn} onClick={() => onCancelTask(task)}>
              {t('actionCancelTask')}
            </button>
          </>
        )}
        {closed && (
          <button type="button" className={css.btnPrimary} onClick={() => onReopen(task)}>
            {t('actionReopen')}
          </button>
        )}
        <button type="button" className={`${css.btn} ${css.btnDanger}`} onClick={() => onDelete(task)}>
          {t('actionDelete')}
        </button>
      </div>

      <div className={css.body}>
        <div className={css.triadCard}>
          <div className={css.kvRow}>
            <span className={css.kvLabel}>{t('labelNextAction')}</span>
            <span className={css.kvVal}>{nextActionDisplay}</span>
          </div>
          <div className={css.kvRow}>
            <span className={css.kvLabel}>{t('labelActor')}</span>
            <span className={css.kvVal}>{actorDisplay}</span>
          </div>
          {task.owner !== null && task.owner.id !== task.actor?.id && (
            <div className={css.kvRow}>
              <span className={css.kvLabel}>{t('labelOwner')}</span>
              <span className={css.kvVal}>{task.owner.name}</span>
            </div>
          )}
          <div className={css.kvRow}>
            <span className={css.kvLabel}>{t('labelFollowUp')}</span>
            <span className={css.kvVal}>
              {formatFollowUpLabel(task.effectiveFollowUp) ?? '—'}
              {task.hasActiveChildren ? ` (${t('badgeAggregatedFollowUp')})` : ''}
            </span>
          </div>
          {task.deadlineDate !== null && (
            <div className={css.kvRow}>
              <span className={css.kvLabel}>{t('labelDeadline')}</span>
              <span className={css.kvVal}>
                {task.deadlineDate}{' '}
                {task.isDeadlineOverdue && <span className={css.riskTag}>{t('badgeDeadlineOverdue')}</span>}
                {!task.isDeadlineOverdue && task.isFollowUpAfterDeadline && (
                  <span className={css.riskTag}>{t('badgeFollowUpAfterDeadline')}</span>
                )}
              </span>
            </div>
          )}
          <div className={css.kvRow}>
            <span className={css.kvLabel}>{t('fieldPriority')}</span>
            <span className={css.kvVal}>{metaParts.join(' · ')}</span>
          </div>
        </div>

        {task.description !== '' && (
          <div className={css.section}>
            <span className={css.sectionTitle}>{t('fieldDescription')}</span>
            <div className={css.description}>{task.description}</div>
          </div>
        )}

        {task.links.length > 0 && (
          <div className={css.section}>
            <span className={css.sectionTitle}>{t('sectionLinks')}</span>
            <div className={css.linkList}>
              {task.links.map((link, idx) => {
                const safe = isSafeContextLink(link)
                const kindLabel = t(LINK_KIND_LABEL_KEY[link.kind])
                let targetEl = <span className={css.muted}>{link.label}</span>
                if (safe && link.kind === 'dsh_session' && onOpenSession !== undefined) {
                  targetEl = (
                    <button
                      type="button"
                      className={css.parentLink}
                      onClick={() => onOpenSession(link.target)}
                    >
                      {link.label}
                    </button>
                  )
                } else if (safe && link.kind !== 'dsh_session') {
                  targetEl = (
                    <a
                      className={css.linkAnchor}
                      href={link.target}
                      target={link.kind === 'url' ? '_blank' : undefined}
                      rel={link.kind === 'url' ? 'noopener noreferrer' : undefined}
                    >
                      {link.label}
                    </a>
                  )
                }
                return (
                  <div key={idx} className={css.linkRow}>
                    <span className={css.muted}>[{kindLabel}]</span>
                    {targetEl}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {task.parentId === null && (
          <div className={css.section}>
            <div className={css.sectionHeader}>
              <span className={css.sectionTitle}>
                {t('sectionSubtasks')} ({task.childProgress.completed}/{task.childProgress.total})
              </span>
              {canAddSubtask && (
                <button type="button" className={css.btn} onClick={() => onAddSubtask(task)}>
                  + {t('actionNewSubtask')}
                </button>
              )}
            </div>
            {subtasks.length === 0 ? (
              <span className={css.muted}>{t('emptySubtasks')}</span>
            ) : (
              subtasks.map((sub) => {
                const subClosed = isTerminalStatus(sub.status)
                const isLastActive = !subClosed && activeSubtaskCount === 1
                return (
                  <div key={sub.id} className={css.subtaskRow}>
                    <div className={css.subtaskMain} onClick={() => onSelectTask(sub.id)}>
                      <span className={subClosed ? css.subtaskDone : ''}>{sub.title}</span>
                      <span className={css.subtaskMeta}>
                        {sub.actor?.name ?? '—'} · {formatFollowUpLabel(sub.effectiveFollowUp) ?? '—'}
                        {sub.nextAction !== null ? ` · ${sub.nextAction}` : ''}
                      </span>
                    </div>
                    <div className={css.subtaskActions}>
                      {!subClosed && (
                        <button
                          type="button"
                          className={css.btn}
                          onClick={() => onCompleteSubtask(sub, isLastActive, task)}
                        >
                          {t('actionComplete')}
                        </button>
                      )}
                      <button
                        type="button"
                        className={css.btn}
                        aria-label={t('actionPromoteSubtask')}
                        title={t('actionPromoteSubtask')}
                        onClick={() => onPromoteSubtask(sub)}
                      >
                        ↑
                      </button>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        )}

        <div className={css.section}>
          <span className={css.sectionTitle}>{t('sectionCheckins')} ({checkins.length})</span>
          {checkins.length === 0 ? (
            <span className={css.muted}>{t('emptyCheckins')}</span>
          ) : (
            checkins.map(c => (
              <div key={c.id} className={css.checkinItem}>
                <div className={css.checkinHead}>
                  <span>{formatTimestamp(c.createdAt)}</span>
                  <span>{t(CHECKIN_SOURCE_LABEL_KEY[c.source])}</span>
                </div>
                <div className={css.checkinSummary}>{c.summary}</div>
                <div className={css.checkinDiff}>
                  {c.before.status !== c.after.status && (
                    <span>
                      {t('fieldStatus')}: {t(STATUS_LABEL_KEY[c.before.status])} → {t(STATUS_LABEL_KEY[c.after.status])}
                    </span>
                  )}
                  {c.before.nextAction !== c.after.nextAction && (
                    <span>{t('labelNextAction')} {c.before.nextAction ?? '—'} → {c.after.nextAction ?? '—'}</span>
                  )}
                  {c.before.actorName !== c.after.actorName && (
                    <span>{t('labelActor')} {c.before.actorName ?? '—'} → {c.after.actorName ?? '—'}</span>
                  )}
                  {formatFollowUpLabel(c.before.followUp) !== formatFollowUpLabel(c.after.followUp) && (
                    <span>
                      {t('labelFollowUp')} {formatFollowUpLabel(c.before.followUp) ?? '—'} → {formatFollowUpLabel(c.after.followUp) ?? '—'}
                    </span>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </aside>
  )
}
