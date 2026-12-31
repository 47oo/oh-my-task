import { useEffect, useId, useState, type ReactNode } from 'react'
import { isSafeContextLink } from '../../shared/protocol.ts'
import { computeQuickRescheduleDate, formatLocalDate } from '../../shared/time.ts'
import {
  CONTEXT_LINK_KINDS,
  IM_CHANNELS,
  RECURRENCE_KINDS,
  SELF_PERSON_ID,
  SOURCE_CHANNELS,
  TASK_PRIORITIES,
  type CheckinSource,
  type ContextLink,
  type ImChannel,
  type ParentLastSubtaskResolution,
  type PersonId,
  type PersonSummary,
  type ProjectId,
  type ProjectSummary,
  type RecurrenceKind,
  type SourceChannel,
  type TaskPriority,
  type TaskStatus,
  type TaskView,
} from '../../shared/types.ts'
import type { TaskLocaleKey } from '../locales.ts'
import {
  IM_CHANNEL_LABEL_KEY,
  LINK_KIND_LABEL_KEY,
  PRIORITY_LABEL_KEY,
  RECURRENCE_LABEL_KEY,
  SOURCE_CHANNEL_LABEL_KEY,
} from './label-helpers.ts'
import css from './TaskModals.module.css'

export type TranslateFn = (key: TaskLocaleKey, params?: Record<string, string | number>) => string

function ModalShell({
  title,
  closeLabel,
  onClose,
  children,
}: {
  readonly title: string
  readonly closeLabel: string
  readonly onClose: () => void
  readonly children: ReactNode
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div
      className={css.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className={css.dialog} role="dialog" aria-modal="true" aria-label={title}>
        <div className={css.header}>
          <h3 className={css.title}>{title}</h3>
          <button
            type="button"
            className={css.btnGhost}
            aria-label={closeLabel}
            title={closeLabel}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

function buildFollowUpPayload(
  date: string,
  time: string,
): { kind: 'date'; date: string } | { kind: 'datetime'; date: string; time: string } | null {
  const cleanDate = date.trim()
  if (cleanDate === '') return null
  const cleanTime = time.trim()
  if (cleanTime !== '') {
    return { kind: 'datetime', date: cleanDate, time: cleanTime }
  }
  return { kind: 'date', date: cleanDate }
}

// --- 1. Create / Edit Task Modal ---

export interface TaskFormSubmitData {
  readonly title: string
  readonly description: string
  readonly status: 'needs_clarification' | 'tracking' | 'blocked' | 'on_hold'
  readonly nextAction: string | null
  readonly actorName: string | undefined
  readonly ownerName: string | undefined
  readonly followUp: { kind: 'date'; date: string } | { kind: 'datetime'; date: string; time: string } | null
  readonly deadlineDate: string | null
  readonly projectId: ProjectId | null
  readonly priority: TaskPriority
  readonly tags: string[]
  readonly sourceChannel: SourceChannel
  readonly links: ContextLink[]
  readonly recurrenceKind: RecurrenceKind
}

export function TaskFormModal({
  mode,
  initialTask,
  parentTask,
  people,
  projects,
  t,
  onClose,
  onSubmit,
}: {
  readonly mode: 'create' | 'edit'
  readonly initialTask?: TaskView
  readonly parentTask?: TaskView
  readonly people: readonly PersonSummary[]
  readonly projects: readonly ProjectSummary[]
  readonly t: TranslateFn
  readonly onClose: () => void
  readonly onSubmit: (data: TaskFormSubmitData) => Promise<void>
}) {
  const personListId = useId()
  const now = Date.now()
  const initialStatus: 'needs_clarification' | 'tracking' | 'blocked' | 'on_hold' =
    initialTask !== undefined && initialTask.status !== 'completed' && initialTask.status !== 'cancelled'
      ? initialTask.status
      : 'tracking'

  const [title, setTitle] = useState(initialTask?.title ?? '')
  const [description, setDescription] = useState(initialTask?.description ?? '')
  const [status, setStatus] = useState<'needs_clarification' | 'tracking' | 'blocked' | 'on_hold'>(initialStatus)
  const [nextAction, setNextAction] = useState(initialTask?.nextAction ?? '')
  const [actorName, setActorName] = useState(initialTask?.actor?.name ?? '')
  const [ownerName, setOwnerName] = useState(
    initialTask?.ownerId !== null && initialTask?.owner !== null && initialTask?.owner !== undefined
      ? initialTask.owner.name
      : '',
  )
  const [followUpDate, setFollowUpDate] = useState(
    initialTask?.followUp?.date ?? computeQuickRescheduleDate('next_workday', now),
  )
  const [followUpTime, setFollowUpTime] = useState(
    initialTask?.followUp?.kind === 'datetime' ? initialTask.followUp.time : '',
  )
  const [deadlineDate, setDeadlineDate] = useState(initialTask?.deadlineDate ?? '')
  const [projectId, setProjectId] = useState<string>(initialTask?.projectId ?? parentTask?.projectId ?? '')
  const [priority, setPriority] = useState<TaskPriority>(initialTask?.priority ?? 'p2')
  const [tagsText, setTagsText] = useState(initialTask?.tags.join(', ') ?? '')
  const [sourceChannel, setSourceChannel] = useState<SourceChannel>(initialTask?.sourceChannel ?? 'manual')
  const [recurrenceKind, setRecurrenceKind] = useState<RecurrenceKind>(initialTask?.recurrenceKind ?? 'none')
  const [links, setLinks] = useState<ContextLink[]>([...(initialTask?.links ?? [])])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const canRecur = parentTask === undefined && initialTask?.parentId === null && (initialTask?.childProgress.total ?? 0) === 0
  const requiresTriad = status !== 'needs_clarification' && !(initialTask?.hasActiveChildren ?? false)

  let modalTitle = t('modalCreateTaskTitle')
  if (mode === 'edit') {
    modalTitle = t('modalEditTaskTitle')
  } else if (parentTask !== undefined) {
    modalTitle = t('modalCreateSubtaskTitle', { parent: parentTask.title })
  }

  const handleSave = async () => {
    if (title.trim() === '') {
      setError(t('errTitleRequired'))
      return
    }
    const followUp = buildFollowUpPayload(followUpDate, followUpTime)
    if (requiresTriad) {
      if (nextAction.trim() === '' || actorName.trim() === '' || followUp === null) {
        setError(t('labelTriadRequiredHint'))
        return
      }
    }
    const cleanLinks = links
      .map(l => ({ kind: l.kind, label: l.label.trim(), target: l.target.trim() }))
      .filter(l => l.label !== '' && l.target !== '')
    for (const link of cleanLinks) {
      if (!isSafeContextLink(link)) {
        setError(t('errUnsafeLinkTarget'))
        return
      }
    }
    setSaving(true)
    setError(null)
    try {
      await onSubmit({
        title: title.trim(),
        description: description.trim(),
        status,
        nextAction: nextAction.trim() !== '' ? nextAction.trim() : null,
        actorName: actorName.trim() !== '' ? actorName.trim() : undefined,
        ownerName: ownerName.trim() !== '' ? ownerName.trim() : undefined,
        followUp,
        deadlineDate: deadlineDate.trim() !== '' ? deadlineDate.trim() : null,
        projectId: projectId !== '' ? (projectId as ProjectId) : null,
        priority,
        tags: tagsText.split(/[,，]/u).map(s => s.trim()).filter(Boolean),
        sourceChannel,
        links: cleanLinks,
        recurrenceKind: canRecur ? recurrenceKind : 'none',
      })
      onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalShell title={modalTitle} closeLabel={t('actionClose')} onClose={onClose}>
      <datalist id={personListId}>
        {people.filter(p => !p.archived).map(p => (
          <option key={p.id} value={p.name} />
        ))}
      </datalist>

      <div className={css.body}>
        <div className={css.field}>
          <label className={css.label}>{t('fieldTitle')} *</label>
          <input className={css.input} value={title} onChange={e => setTitle(e.target.value)} autoFocus />
        </div>

        <div className={css.fieldRow}>
          <div className={css.field}>
            <label className={css.label}>{t('fieldStatus')}</label>
            <select
              className={css.select}
              value={status}
              onChange={e => setStatus(e.target.value as typeof status)}
            >
              <option value="tracking">{t('statusTracking')}</option>
              <option value="needs_clarification">{t('statusNeedsClarification')}</option>
              <option value="blocked">{t('statusBlocked')}</option>
              <option value="on_hold">{t('statusOnHold')}</option>
            </select>
          </div>
          <div className={css.field}>
            <label className={css.label}>{t('fieldPriority')}</label>
            <select
              className={css.select}
              value={priority}
              onChange={e => setPriority(e.target.value as TaskPriority)}
            >
              {TASK_PRIORITIES.map(p => (
                <option key={p} value={p}>{t(PRIORITY_LABEL_KEY[p])}</option>
              ))}
            </select>
          </div>
        </div>

        <div className={css.triadBox}>
          <span className={css.triadHint}>{t('labelTriadRequiredHint')}</span>
          <div className={css.field}>
            <label className={css.label}>{t('fieldNextAction')}{requiresTriad ? ' *' : ''}</label>
            <input className={css.input} value={nextAction} onChange={e => setNextAction(e.target.value)} />
          </div>
          <div className={css.fieldRow}>
            <div className={css.field}>
              <label className={css.label}>{t('fieldActor')}{requiresTriad ? ' *' : ''}</label>
              <input
                className={css.input}
                list={personListId}
                value={actorName}
                placeholder={t('badgeSelf')}
                onChange={e => setActorName(e.target.value)}
              />
            </div>
            <div className={css.field}>
              <label className={css.label}>{t('fieldOwner')}</label>
              <input
                className={css.input}
                list={personListId}
                value={ownerName}
                onChange={e => setOwnerName(e.target.value)}
              />
            </div>
          </div>
          <div className={css.fieldRow}>
            <div className={css.field}>
              <label className={css.label}>{t('fieldFollowUpDate')}{requiresTriad ? ' *' : ''}</label>
              <input
                type="date"
                className={css.input}
                value={followUpDate}
                onChange={e => setFollowUpDate(e.target.value)}
              />
            </div>
            <div className={css.field}>
              <label className={css.label}>{t('fieldFollowUpTime')}</label>
              <input
                type="time"
                className={css.input}
                value={followUpTime}
                onChange={e => setFollowUpTime(e.target.value)}
              />
            </div>
          </div>
          <div className={css.quickRow}>
            <button type="button" className={css.chipBtn} onClick={() => setFollowUpDate(computeQuickRescheduleDate('today', Date.now()))}>
              {t('quickToday')}
            </button>
            <button type="button" className={css.chipBtn} onClick={() => setFollowUpDate(computeQuickRescheduleDate('tomorrow', Date.now()))}>
              {t('quickTomorrow')}
            </button>
            <button type="button" className={css.chipBtn} onClick={() => setFollowUpDate(computeQuickRescheduleDate('next_workday', Date.now()))}>
              {t('quickNextWorkday')}
            </button>
            <button type="button" className={css.chipBtn} onClick={() => setFollowUpDate(computeQuickRescheduleDate('next_monday', Date.now()))}>
              {t('quickNextMonday')}
            </button>
          </div>
        </div>

        <div className={css.fieldRow}>
          <div className={css.field}>
            <label className={css.label}>{t('fieldProject')}</label>
            <select className={css.select} value={projectId} onChange={e => setProjectId(e.target.value)}>
              <option value="">{t('filterUnassignedProject')}</option>
              {projects.filter(p => !p.archived || p.id === projectId).map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>
          <div className={css.field}>
            <label className={css.label}>{t('fieldDeadline')}</label>
            <input type="date" className={css.input} value={deadlineDate} onChange={e => setDeadlineDate(e.target.value)} />
          </div>
        </div>

        <div className={css.fieldRow}>
          <div className={css.field}>
            <label className={css.label}>{t('fieldSourceChannel')}</label>
            <select
              className={css.select}
              value={sourceChannel}
              onChange={e => setSourceChannel(e.target.value as SourceChannel)}
            >
              {SOURCE_CHANNELS.map(ch => (
                <option key={ch} value={ch}>{t(SOURCE_CHANNEL_LABEL_KEY[ch])}</option>
              ))}
            </select>
          </div>
          {canRecur && (
            <div className={css.field}>
              <label className={css.label}>{t('fieldRecurrence')}</label>
              <select
                className={css.select}
                value={recurrenceKind}
                onChange={e => setRecurrenceKind(e.target.value as RecurrenceKind)}
              >
                {RECURRENCE_KINDS.map(r => (
                  <option key={r} value={r}>{t(RECURRENCE_LABEL_KEY[r])}</option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div className={css.field}>
          <label className={css.label}>{t('fieldTags')}</label>
          <input className={css.input} value={tagsText} onChange={e => setTagsText(e.target.value)} />
        </div>

        <div className={css.field}>
          <label className={css.label}>{t('fieldDescription')}</label>
          <textarea className={css.textarea} value={description} onChange={e => setDescription(e.target.value)} />
        </div>

        <div className={css.field}>
          <div className={css.quickRow}>
            <span className={css.label}>{t('fieldLinks')}</span>
            <button
              type="button"
              className={css.chipBtn}
              onClick={() => setLinks([...links, { kind: 'url', label: '', target: '' }])}
            >
              + {t('actionAddLink')}
            </button>
          </div>
          {links.map((link, idx) => (
            <div key={idx} className={css.linkItem}>
              <select
                className={css.select}
                value={link.kind}
                onChange={(e) => {
                  const next = [...links]
                  next[idx] = { ...link, kind: e.target.value as ContextLink['kind'] }
                  setLinks(next)
                }}
              >
                {CONTEXT_LINK_KINDS.map(k => (
                  <option key={k} value={k}>{t(LINK_KIND_LABEL_KEY[k])}</option>
                ))}
              </select>
              <input
                className={css.input}
                placeholder={t('fieldLinkLabel')}
                value={link.label}
                onChange={(e) => {
                  const next = [...links]
                  next[idx] = { ...link, label: e.target.value }
                  setLinks(next)
                }}
              />
              <input
                className={css.input}
                placeholder={t('fieldLinkTarget')}
                value={link.target}
                onChange={(e) => {
                  const next = [...links]
                  next[idx] = { ...link, target: e.target.value }
                  setLinks(next)
                }}
              />
              <button
                type="button"
                className={css.btnGhost}
                aria-label={t('actionDelete')}
                title={t('actionDelete')}
                onClick={() => setLinks(links.filter((_, i) => i !== idx))}
              >
                ×
              </button>
            </div>
          ))}
        </div>

        {error !== null && <div className={css.errorText} role="alert">{error}</div>}
      </div>

      <div className={css.footer}>
        <button type="button" className={css.btnGhost} onClick={onClose}>{t('actionCancel')}</button>
        <button type="button" className={css.btnPrimary} disabled={saving} onClick={() => void handleSave()}>
          {t('actionSave')}
        </button>
      </div>
    </ModalShell>
  )
}

// --- 2. Check-in Modal ---

export function CheckinModal({
  task,
  people,
  t,
  onClose,
  onSubmit,
}: {
  readonly task: TaskView
  readonly people: readonly PersonSummary[]
  readonly t: TranslateFn
  readonly onClose: () => void
  readonly onSubmit: (payload: {
    summary: string
    source: CheckinSource
    status: TaskStatus
    nextAction: string | null
    actorName: string | undefined
    followUp: { kind: 'date'; date: string } | { kind: 'datetime'; date: string; time: string } | null
  }) => Promise<void>
}) {
  const personListId = useId()
  const now = Date.now()
  const [summary, setSummary] = useState('')
  const [source, setSource] = useState<CheckinSource>('manual')
  const [status, setStatus] = useState<TaskStatus>(
    task.status === 'needs_clarification' ? 'tracking' : task.status,
  )
  const [nextAction, setNextAction] = useState(task.nextAction ?? '')
  const [actorName, setActorName] = useState(task.actor?.name ?? '')
  const [followUpDate, setFollowUpDate] = useState(
    task.followUp !== null && task.followUp.date > formatLocalDate(now)
      ? task.followUp.date
      : computeQuickRescheduleDate('next_workday', now),
  )
  const [followUpTime, setFollowUpTime] = useState(
    task.followUp?.kind === 'datetime' ? task.followUp.time : '',
  )
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const isClosing = status === 'completed' || status === 'cancelled'
  const requiresTriad = !isClosing && status !== 'needs_clarification' && !task.hasActiveChildren

  const handleSubmit = async () => {
    if (summary.trim() === '') {
      setError(t('errSummaryRequired'))
      return
    }
    const followUp = buildFollowUpPayload(followUpDate, followUpTime)
    if (requiresTriad && (nextAction.trim() === '' || actorName.trim() === '' || followUp === null)) {
      setError(t('labelTriadRequiredHint'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onSubmit({
        summary: summary.trim(),
        source,
        status,
        nextAction: nextAction.trim() !== '' ? nextAction.trim() : null,
        actorName: actorName.trim() !== '' ? actorName.trim() : undefined,
        followUp,
      })
      onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalShell title={`${t('modalCheckinTitle')} — ${task.title}`} closeLabel={t('actionClose')} onClose={onClose}>
      <datalist id={personListId}>
        {people.filter(p => !p.archived).map(p => (
          <option key={p.id} value={p.name} />
        ))}
      </datalist>

      <div className={css.body}>
        <div className={css.field}>
          <label className={css.label}>{t('fieldCheckinSummary')} *</label>
          <textarea
            className={css.textarea}
            value={summary}
            onChange={e => setSummary(e.target.value)}
            autoFocus
          />
        </div>

        <div className={css.fieldRow}>
          <div className={css.field}>
            <label className={css.label}>{t('fieldStatus')}</label>
            <select className={css.select} value={status} onChange={e => setStatus(e.target.value as TaskStatus)}>
              <option value="tracking">{t('statusTracking')}</option>
              <option value="blocked">{t('statusBlocked')}</option>
              <option value="on_hold">{t('statusOnHold')}</option>
              <option value="completed">{t('statusCompleted')}</option>
              <option value="cancelled">{t('statusCancelled')}</option>
            </select>
          </div>
          <div className={css.field}>
            <label className={css.label}>{t('fieldCheckinSource')}</label>
            <select className={css.select} value={source} onChange={e => setSource(e.target.value as CheckinSource)}>
              <option value="manual">{t('checkinSourceManual')}</option>
              <option value="im_sent">{t('checkinSourceIm')}</option>
              <option value="ai">{t('checkinSourceAi')}</option>
            </select>
          </div>
        </div>

        {!isClosing && (
          <div className={css.triadBox}>
            <span className={css.triadHint}>{t('labelTriadRequiredHint')}</span>
            <div className={css.field}>
              <label className={css.label}>{t('fieldNextAction')} *</label>
              <input className={css.input} value={nextAction} onChange={e => setNextAction(e.target.value)} />
            </div>
            <div className={css.field}>
              <label className={css.label}>{t('fieldActor')} *</label>
              <input className={css.input} list={personListId} value={actorName} onChange={e => setActorName(e.target.value)} />
            </div>
            <div className={css.fieldRow}>
              <div className={css.field}>
                <label className={css.label}>{t('fieldFollowUpDate')} *</label>
                <input type="date" className={css.input} value={followUpDate} onChange={e => setFollowUpDate(e.target.value)} />
              </div>
              <div className={css.field}>
                <label className={css.label}>{t('fieldFollowUpTime')}</label>
                <input type="time" className={css.input} value={followUpTime} onChange={e => setFollowUpTime(e.target.value)} />
              </div>
            </div>
            <div className={css.quickRow}>
              <button type="button" className={css.chipBtn} onClick={() => setFollowUpDate(computeQuickRescheduleDate('tomorrow', Date.now()))}>
                {t('quickTomorrow')}
              </button>
              <button type="button" className={css.chipBtn} onClick={() => setFollowUpDate(computeQuickRescheduleDate('next_workday', Date.now()))}>
                {t('quickNextWorkday')}
              </button>
              <button type="button" className={css.chipBtn} onClick={() => setFollowUpDate(computeQuickRescheduleDate('next_monday', Date.now()))}>
                {t('quickNextMonday')}
              </button>
            </div>
          </div>
        )}

        {error !== null && <div className={css.errorText} role="alert">{error}</div>}
      </div>

      <div className={css.footer}>
        <button type="button" className={css.btnGhost} onClick={onClose}>{t('actionCancel')}</button>
        <button type="button" className={css.btnPrimary} disabled={saving} onClick={() => void handleSubmit()}>
          {t('actionSave')}
        </button>
      </div>
    </ModalShell>
  )
}

// --- 3. Last-Subtask Parent Acceptance Modal ---

export function LastSubtaskAcceptanceModal({
  parentTitle,
  people,
  t,
  onClose,
  onConfirm,
}: {
  readonly parentTitle: string
  readonly people: readonly PersonSummary[]
  readonly t: TranslateFn
  readonly onClose: () => void
  readonly onConfirm: (resolution: ParentLastSubtaskResolution) => Promise<void>
}) {
  const [choice, setChoice] = useState<'complete' | 'triad'>('complete')
  const [nextAction, setNextAction] = useState(() => t('defaultParentAcceptanceAction'))
  const [actorId, setActorId] = useState<string>(SELF_PERSON_ID)
  const [date, setDate] = useState(formatLocalDate(Date.now()))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleConfirm = async () => {
    setSaving(true)
    setError(null)
    try {
      if (choice === 'complete') {
        await onConfirm({ kind: 'complete' })
      } else {
        if (nextAction.trim() === '' || date.trim() === '') {
          setError(t('labelTriadRequiredHint'))
          setSaving(false)
          return
        }
        await onConfirm({
          kind: 'triad',
          triad: {
            nextAction: nextAction.trim(),
            actorId: actorId as PersonId,
            followUp: { kind: 'date', date: date.trim() },
          },
        })
      }
      onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalShell title={t('modalLastSubtaskTitle')} closeLabel={t('actionClose')} onClose={onClose}>
      <div className={css.body}>
        <div>{t('modalLastSubtaskDesc', { title: parentTitle })}</div>
        <label className={css.radioOption}>
          <input type="radio" checked={choice === 'complete'} onChange={() => setChoice('complete')} />
          <span>{t('modalLastSubtaskCloseParent')}</span>
        </label>
        <label className={css.radioOption}>
          <input type="radio" checked={choice === 'triad'} onChange={() => setChoice('triad')} />
          <span>{t('modalLastSubtaskKeepAcceptance')}</span>
        </label>

        {choice === 'triad' && (
          <div className={css.triadBox}>
            <div className={css.field}>
              <label className={css.label}>{t('fieldNextAction')} *</label>
              <input className={css.input} value={nextAction} onChange={e => setNextAction(e.target.value)} />
            </div>
            <div className={css.fieldRow}>
              <div className={css.field}>
                <label className={css.label}>{t('fieldActor')} *</label>
                <select className={css.select} value={actorId} onChange={e => setActorId(e.target.value)}>
                  {people.filter(p => !p.archived).map(p => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </div>
              <div className={css.field}>
                <label className={css.label}>{t('fieldFollowUpDate')} *</label>
                <input type="date" className={css.input} value={date} onChange={e => setDate(e.target.value)} />
              </div>
            </div>
          </div>
        )}
        {error !== null && <div className={css.errorText} role="alert">{error}</div>}
      </div>

      <div className={css.footer}>
        <button type="button" className={css.btnGhost} onClick={onClose}>{t('actionCancel')}</button>
        <button type="button" className={css.btnPrimary} disabled={saving} onClick={() => void handleConfirm()}>
          {t('actionConfirm')}
        </button>
      </div>
    </ModalShell>
  )
}

// --- 4. Delete Task Confirmation Modal ---

export function DeleteTaskModal({
  task,
  t,
  onClose,
  onConfirm,
}: {
  readonly task: TaskView
  readonly t: TranslateFn
  readonly onClose: () => void
  readonly onConfirm: (strategy: 'cascade' | 'promote') => Promise<void>
}) {
  const [strategy, setStrategy] = useState<'cascade' | 'promote'>('cascade')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hasSubs = task.childProgress.total > 0

  const handleConfirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await onConfirm(strategy)
      onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalShell title={t('modalDeleteTitle')} closeLabel={t('actionClose')} onClose={onClose}>
      <div className={css.body}>
        <div>{t('modalDeleteDesc', { title: task.title })}</div>
        {hasSubs && (
          <>
            <div className={css.errorText}>
              {t('modalDeleteSubtaskWarn', { count: task.childProgress.total })}
            </div>
            <label className={css.radioOption}>
              <input type="radio" checked={strategy === 'cascade'} onChange={() => setStrategy('cascade')} />
              <span>{t('modalDeleteCascade')}</span>
            </label>
            <label className={css.radioOption}>
              <input type="radio" checked={strategy === 'promote'} onChange={() => setStrategy('promote')} />
              <span>{t('modalDeletePromote')}</span>
            </label>
          </>
        )}
        {error !== null && <div className={css.errorText} role="alert">{error}</div>}
      </div>
      <div className={css.footer}>
        <button type="button" className={css.btnGhost} onClick={onClose}>{t('actionCancel')}</button>
        <button type="button" className={css.btnDanger} disabled={busy} onClick={() => void handleConfirm()}>
          {t('actionDelete')}
        </button>
      </div>
    </ModalShell>
  )
}

// --- 5. Person Upsert & Merge Modals ---

export function PersonFormModal({
  initial,
  t,
  onClose,
  onSubmit,
}: {
  readonly initial?: PersonSummary
  readonly t: TranslateFn
  readonly onClose: () => void
  readonly onSubmit: (data: {
    personId?: PersonId
    name: string
    aliases: string[]
    team: string
    role: string
    imChannel: ImChannel | null
    imHandle: string
    notes: string
  }) => Promise<void>
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [aliasesText, setAliasesText] = useState(initial?.aliases.join(', ') ?? '')
  const [team, setTeam] = useState(initial?.team ?? '')
  const [role, setRole] = useState(initial?.role ?? '')
  const [imChannel, setImChannel] = useState<string>(initial?.imChannel ?? '')
  const [imHandle, setImHandle] = useState(initial?.imHandle ?? '')
  const [notes, setNotes] = useState(initial?.notes ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSave = async () => {
    if (name.trim() === '') {
      setError(t('errPersonNameRequired'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onSubmit({
        ...(initial !== undefined ? { personId: initial.id } : {}),
        name: name.trim(),
        aliases: aliasesText.split(/[,，]/u).map(s => s.trim()).filter(Boolean),
        team: team.trim(),
        role: role.trim(),
        imChannel: imChannel !== '' ? (imChannel as ImChannel) : null,
        imHandle: imHandle.trim(),
        notes: notes.trim(),
      })
      onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const title = initial !== undefined ? `${t('actionEdit')} — ${initial.name}` : t('actionNewPerson')

  return (
    <ModalShell title={title} closeLabel={t('actionClose')} onClose={onClose}>
      <div className={css.body}>
        <div className={css.fieldRow}>
          <div className={css.field}>
            <label className={css.label}>{t('fieldPersonName')} *</label>
            <input className={css.input} value={name} onChange={e => setName(e.target.value)} autoFocus />
          </div>
          <div className={css.field}>
            <label className={css.label}>{t('fieldPersonAliases')}</label>
            <input className={css.input} value={aliasesText} onChange={e => setAliasesText(e.target.value)} />
          </div>
        </div>
        <div className={css.fieldRow}>
          <div className={css.field}>
            <label className={css.label}>{t('fieldPersonTeam')}</label>
            <input className={css.input} value={team} onChange={e => setTeam(e.target.value)} />
          </div>
          <div className={css.field}>
            <label className={css.label}>{t('fieldPersonRole')}</label>
            <input className={css.input} value={role} onChange={e => setRole(e.target.value)} />
          </div>
        </div>
        <div className={css.fieldRow}>
          <div className={css.field}>
            <label className={css.label}>{t('fieldPersonImChannel')}</label>
            <select className={css.select} value={imChannel} onChange={e => setImChannel(e.target.value)}>
              <option value="">{t('imChannelNone')}</option>
              {IM_CHANNELS.map(ch => (
                <option key={ch} value={ch}>{t(IM_CHANNEL_LABEL_KEY[ch])}</option>
              ))}
            </select>
          </div>
          <div className={css.field}>
            <label className={css.label}>{t('fieldPersonImHandle')}</label>
            <input className={css.input} value={imHandle} onChange={e => setImHandle(e.target.value)} />
          </div>
        </div>
        <div className={css.field}>
          <label className={css.label}>{t('fieldPersonNotes')}</label>
          <textarea className={css.textarea} value={notes} onChange={e => setNotes(e.target.value)} />
        </div>
        {error !== null && <div className={css.errorText} role="alert">{error}</div>}
      </div>
      <div className={css.footer}>
        <button type="button" className={css.btnGhost} onClick={onClose}>{t('actionCancel')}</button>
        <button type="button" className={css.btnPrimary} disabled={saving} onClick={() => void handleSave()}>
          {t('actionSave')}
        </button>
      </div>
    </ModalShell>
  )
}

export function MergePersonModal({
  source,
  candidates,
  t,
  onClose,
  onConfirm,
}: {
  readonly source: PersonSummary
  readonly candidates: readonly PersonSummary[]
  readonly t: TranslateFn
  readonly onClose: () => void
  readonly onConfirm: (targetId: PersonId) => Promise<void>
}) {
  const [targetId, setTargetId] = useState<string>(candidates[0]?.id ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleConfirm = async () => {
    if (targetId === '') return
    setBusy(true)
    setError(null)
    try {
      await onConfirm(targetId as PersonId)
      onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalShell title={t('modalMergePersonTitle')} closeLabel={t('actionClose')} onClose={onClose}>
      <div className={css.body}>
        <div>{t('modalMergePersonDesc', { source: source.name })}</div>
        <div className={css.field}>
          <label className={css.label}>{t('modalMergeTargetLabel')}</label>
          <select className={css.select} value={targetId} onChange={e => setTargetId(e.target.value)}>
            {candidates.map(p => (
              <option key={p.id} value={p.id}>{p.name}{p.team ? ` (${p.team})` : ''}</option>
            ))}
          </select>
        </div>
        {error !== null && <div className={css.errorText} role="alert">{error}</div>}
      </div>
      <div className={css.footer}>
        <button type="button" className={css.btnGhost} onClick={onClose}>{t('actionCancel')}</button>
        <button type="button" className={css.btnPrimary} disabled={busy || targetId === ''} onClick={() => void handleConfirm()}>
          {t('actionConfirm')}
        </button>
      </div>
    </ModalShell>
  )
}

// --- 6. Project Upsert Modal ---

export function ProjectFormModal({
  initial,
  t,
  onClose,
  onSubmit,
}: {
  readonly initial?: ProjectSummary
  readonly t: TranslateFn
  readonly onClose: () => void
  readonly onSubmit: (data: { projectId?: ProjectId; name: string; description: string; color: string }) => Promise<void>
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [color, setColor] = useState(initial?.color ?? '#2563EB')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSave = async () => {
    if (name.trim() === '') {
      setError(t('errProjectNameRequired'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onSubmit({
        ...(initial !== undefined ? { projectId: initial.id } : {}),
        name: name.trim(),
        description: description.trim(),
        color,
      })
      onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const title = initial !== undefined ? `${t('actionEdit')} — ${initial.name}` : t('actionNewProject')

  return (
    <ModalShell title={title} closeLabel={t('actionClose')} onClose={onClose}>
      <div className={css.body}>
        <div className={css.field}>
          <label className={css.label}>{t('fieldProjectName')} *</label>
          <input className={css.input} value={name} onChange={e => setName(e.target.value)} autoFocus />
        </div>
        <div className={css.field}>
          <label className={css.label}>{t('fieldProjectDescription')}</label>
          <textarea className={css.textarea} value={description} onChange={e => setDescription(e.target.value)} />
        </div>
        <div className={css.field}>
          <label className={css.label}>{t('fieldProjectColor')}</label>
          <input type="color" value={color} onChange={e => setColor(e.target.value)} />
        </div>
        {error !== null && <div className={css.errorText} role="alert">{error}</div>}
      </div>
      <div className={css.footer}>
        <button type="button" className={css.btnGhost} onClick={onClose}>{t('actionCancel')}</button>
        <button type="button" className={css.btnPrimary} disabled={saving} onClick={() => void handleSave()}>
          {t('actionSave')}
        </button>
      </div>
    </ModalShell>
  )
}
