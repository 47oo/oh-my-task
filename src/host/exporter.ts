import type { ExportGenerateResponse } from '../shared/protocol.ts'
import { formatFollowUpLabel, formatLocalDate, formatLocalTime } from '../shared/time.ts'
import type { TaskView } from '../shared/types.ts'
import type { TaskDomainService } from './task-service.ts'

const STATUS_ZH: Record<string, string> = {
  needs_clarification: '待澄清',
  tracking: '跟进中',
  blocked: '已阻塞',
  on_hold: '暂缓搁置',
  completed: '已完成',
  cancelled: '已取消',
}

function renderTaskMarkdownLine(task: TaskView): string {
  const statusLabel = STATUS_ZH[task.status] ?? task.status
  const actor = task.actor?.name ?? '未指定'
  const owner = task.owner !== null && task.owner.id !== task.actor?.id ? `（总负责：${task.owner.name}）` : ''
  const next = task.nextAction ?? '（待澄清下一步）'
  const when = formatFollowUpLabel(task.effectiveFollowUp) ?? '（待定）'
  const deadline = task.deadlineDate !== null ? ` ｜ 截止：${task.deadlineDate}` : ''
  const proj = task.projectName !== null ? `[${task.projectName}] ` : ''
  const parent = task.parentTitle !== null ? `↳ ${task.parentTitle} / ` : ''
  const last = task.lastCheckinSummary !== null ? `\n  - 最近跟进：${task.lastCheckinSummary}` : ''
  return `- **[${task.priority.toUpperCase()} · ${statusLabel}] ${proj}${parent}${task.title}**\n  - 下一步：${next} ｜ 行动人：${actor}${owner} ｜ 下次跟进：${when}${deadline}${last}`
}

/**
 * Generate a portable Markdown ledger or structured JSON backup snapshot from {@link TaskDomainService}.
 * @param service - Domain service instance.
 * @param options - Output format and archive inclusion toggle.
 * @returns Export payload ready for RPC return or browser download.
 */
export function generateTaskExport(
  service: TaskDomainService,
  options: { readonly format: 'markdown' | 'json'; readonly includeArchive?: boolean },
): ExportGenerateResponse {
  const generatedAt = Date.now()
  const stamp = formatLocalDate(generatedAt)
  const includeArchive = options.includeArchive ?? false

  if (options.format === 'json') {
    const raw = service.exportRawSnapshot(includeArchive)
    const payload = {
      schema: 'oh-my-task.export.v1',
      generatedAt,
      generatedAtLocal: `${stamp} ${formatLocalTime(generatedAt)}`,
      includeArchive,
      ...raw,
    }
    return {
      format: 'json',
      filename: `oh-my-task-${stamp}.json`,
      mimeType: 'application/json; charset=utf-8',
      content: `${JSON.stringify(payload, null, 2)}\n`,
      generatedAt,
    }
  }

  const briefing = service.getDailyBriefing()
  const active = service.queryTasks({ view: 'all_active', limit: 500 })
  const lines: string[] = [
    `# 任务交办与跟进台账（${stamp} ${formatLocalTime(generatedAt)}）`,
    '',
    `> 待澄清：${briefing.counts.needsClarification} ｜ 已逾期：${briefing.counts.overdue} ｜ 今日到期：${briefing.counts.dueToday} ｜ 球在我手里：${briefing.counts.ballInMyCourt} ｜ 等他人推进：${briefing.counts.waitingOnOthers}`,
    '',
  ]

  if (briefing.needsClarification.length > 0) {
    lines.push('## 待澄清（需尽快补齐三要素）', '')
    for (const t of briefing.needsClarification) lines.push(renderTaskMarkdownLine(t))
    lines.push('')
  }

  if (briefing.overdue.length > 0) {
    lines.push('## 已逾期', '')
    for (const t of briefing.overdue) lines.push(renderTaskMarkdownLine(t))
    lines.push('')
  }

  if (briefing.dueToday.length > 0) {
    lines.push('## 今日到期', '')
    for (const t of briefing.dueToday) lines.push(renderTaskMarkdownLine(t))
    lines.push('')
  }

  if (briefing.byPerson.length > 0) {
    lines.push('## 按人汇总（未完成叶子任务）', '')
    for (const group of briefing.byPerson) {
      const imHint = group.person.imHandle !== ''
        ? `（${group.person.imChannel ?? 'IM'}: ${group.person.imHandle}）`
        : ''
      lines.push(`### ${group.person.name}${imHint} — 共 ${group.activeCount} 项（逾期 ${group.overdueCount} / 今日 ${group.dueTodayCount}）`, '')
      for (const t of group.tasks) lines.push(renderTaskMarkdownLine(t))
      lines.push('')
    }
  }

  const upcoming = active.items.filter(t => t.isLeaf && t.dueBucket === 'upcoming')
  if (upcoming.length > 0) {
    lines.push('## 后续排期', '')
    for (const t of upcoming) lines.push(renderTaskMarkdownLine(t))
    lines.push('')
  }

  if (includeArchive) {
    const archived = service.queryTasks({ view: 'archive', limit: 500 })
    if (archived.items.length > 0) {
      lines.push('## 已完结归档', '')
      for (const t of archived.items) lines.push(renderTaskMarkdownLine(t))
      lines.push('')
    }
  }

  return {
    format: 'markdown',
    filename: `oh-my-task-${stamp}.md`,
    mimeType: 'text/markdown; charset=utf-8',
    content: `${lines.join('\n')}\n`,
    generatedAt,
  }
}
