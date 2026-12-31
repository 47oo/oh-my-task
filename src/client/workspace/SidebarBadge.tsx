import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TaskCounts } from '../../shared/types.ts'
import type { NS } from '../locales.ts'
import css from './SidebarBadge.module.css'

export interface SidebarBadgeInjected {
  readonly hooks: {
    readonly counts: SnapshotStore<TaskCounts>
  }
}

type SidebarBadgeProps =
  PropsRuntime<'sidebar.panellist.trailing'>
  & InjectFace<SidebarBadgeInjected>
  & PropsLocale<typeof NS>

/**
 * Non-interactive live badge registered on `sidebar.panellist.trailing`.
 * Displays `overdue + dueToday + needsClarification` total count; turns accent red when overdue > 0.
 */
export function SidebarBadge({ wide, useCounts, t }: SidebarBadgeProps) {
  const counts = useCounts(s => s)
  if (counts.badgeTotal <= 0) return null
  const label = counts.badgeTotal > 99 ? '99+' : String(counts.badgeTotal)
  const classNames = [css.badge]
  if (counts.overdue > 0) classNames.push(css.badgeOverdue)
  if (!wide) classNames.push(css.badgeCompact)
  return (
    <span className={classNames.join(' ')}>
      <span aria-hidden="true">{label}</span>
      <span className={css.srOnly}>{t('sidebarBadgeAria', { count: counts.badgeTotal })}</span>
    </span>
  )
}
