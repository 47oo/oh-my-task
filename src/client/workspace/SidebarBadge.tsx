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
 * Expanded rows display the `overdue + dueToday + needsClarification` count pill;
 * collapsed rail buttons display a compact 7px status dot so the `TaskIcon` glyph stays clear.
 */
export function SidebarBadge({ wide, useCounts, t }: SidebarBadgeProps) {
  const counts = useCounts(s => s)
  if (counts.badgeTotal <= 0) return null

  const hasOverdue = counts.overdue > 0
  if (!wide) {
    return (
      <span className={hasOverdue ? `${css.dot} ${css.dotOverdue}` : css.dot}>
        <span className={css.srOnly}>{t('sidebarBadgeAria', { count: counts.badgeTotal })}</span>
      </span>
    )
  }

  const label = counts.badgeTotal > 99 ? '99+' : String(counts.badgeTotal)
  return (
    <span className={hasOverdue ? `${css.badge} ${css.badgeOverdue}` : css.badge}>
      <span aria-hidden="true">{label}</span>
      <span className={css.srOnly}>{t('sidebarBadgeAria', { count: counts.badgeTotal })}</span>
    </span>
  )
}
