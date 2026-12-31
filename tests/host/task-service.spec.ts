import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveTaskConfig } from '../../src/host/config.ts'
import { TaskError } from '../../src/host/errors.ts'
import { generateTaskExport } from '../../src/host/exporter.ts'
import { TaskSettingsStore } from '../../src/host/settings-store.ts'
import { TaskSqliteStore } from '../../src/host/sqlite-store.ts'
import { TaskDomainService } from '../../src/host/task-service.ts'
import { SELF_PERSON_ID, type PersonId, type UndoEntryId } from '../../src/shared/types.ts'

const tempDirs: string[] = []
const openStores: TaskSqliteStore[] = []

function createFixture(fixedNowMs: number) {
  const dir = mkdtempSync(join(tmpdir(), 'omt-test-'))
  tempDirs.push(dir)
  const store = new TaskSqliteStore(dir)
  openStores.push(store)
  store.open()
  const service = new TaskDomainService(store, { now: () => fixedNowMs })
  return { dir, store, service }
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('TaskDomainService & TaskSqliteStore', () => {
  const NOW = new Date(2026, 4, 8, 10, 0, 0, 0).getTime() // Friday 2026-05-08 10:00

  it('enforces Follow-up Triad on tracked tasks while allowing needs_clarification inbox', () => {
    const { service } = createFixture(NOW)

    // Creating a tracked task without triad must fail with task/triad-required.
    expect(() => service.createTask({
      title: 'Migrate billing database',
      status: 'tracking',
    })).toThrowError(TaskError)

    try {
      service.createTask({ title: 'Blocked without date', status: 'blocked', nextAction: 'Wait', actorName: '张三' })
    } catch (err) {
      expect(err).toBeInstanceOf(TaskError)
      expect((err as TaskError).code).toBe('task/triad-required')
      expect((err as TaskError).details.missing).toEqual(['followUp'])
    }

    // Creating without triad defaults to needs_clarification and counts toward badgeTotal.
    const inbox = service.createTask({ title: 'Rough meeting note to triage' })
    expect(inbox.task.status).toBe('needs_clarification')
    expect(inbox.counts.needsClarification).toBe(1)
    expect(inbox.counts.badgeTotal).toBe(1)

    // Promoting via Check-in with complete triad transitions to tracking and writes immutable history.
    const clarified = service.checkinTask({
      taskId: inbox.task.id,
      summary: 'Aligned with Zhang San in standup',
      status: 'tracking',
      nextAction: 'Send migration checklist',
      actorName: '张三',
      followUp: { kind: 'date', date: '2026-05-08' },
    })
    expect(clarified.task.status).toBe('tracking')
    expect(clarified.task.actor?.name).toBe('张三')
    expect(clarified.task.dueBucket).toBe('due_today')
    expect(clarified.counts.needsClarification).toBe(0)
    expect(clarified.counts.dueToday).toBe(1)
    expect(clarified.counts.waitingOnOthers).toBe(1)

    const detail = service.getTaskDetail(inbox.task.id)
    expect(detail.checkins).toHaveLength(1)
    expect(detail.checkins[0]!.before.status).toBe('needs_clarification')
    expect(detail.checkins[0]!.after.actorName).toBe('张三')
  })

  it('aggregates parent tasks from active subtasks and reconciles parent when last subtask closes', () => {
    const { service } = createFixture(NOW)

    const parent = service.createTask({
      title: 'Launch new checkout page',
      status: 'tracking',
      nextAction: 'Break down launch tasks',
      actorName: '我自己',
      followUp: { kind: 'date', date: '2026-05-15' },
    })

    const sub1 = service.createTask({
      title: 'Load test report',
      parentId: parent.task.id,
      nextAction: 'Run k6 load test',
      actorName: '张三',
      followUp: { kind: 'date', date: '2026-05-07' }, // overdue!
    })
    const sub2 = service.createTask({
      title: 'Firewall whitelist',
      parentId: parent.task.id,
      nextAction: 'Open production egress',
      actorName: '李四',
      followUp: { kind: 'date', date: '2026-05-09' },
    })

    // Cannot nest a 3rd level.
    expect(() => service.createTask({
      title: 'Grandchild',
      parentId: sub1.task.id,
      status: 'needs_clarification',
    })).toThrowError(/two levels/)

    // Parent aggregates earliest follow-up (2026-05-07) and progress (0/2).
    const parentDetail = service.getTaskDetail(parent.task.id)
    expect(parentDetail.task.hasActiveChildren).toBe(true)
    expect(parentDetail.task.isLeaf).toBe(false)
    expect(parentDetail.task.effectiveFollowUp).toEqual({ kind: 'date', date: '2026-05-07' })
    expect(parentDetail.task.childProgress).toEqual({ total: 2, active: 2, completed: 0, cancelled: 0 })
    expect(parentDetail.task.involvedActors.map(a => a.name).sort()).toEqual(['张三', '李四'])

    // Close first subtask: parent stays aggregated.
    service.completeTask({ taskId: sub1.task.id })
    expect(service.getTaskDetail(parent.task.id).task.hasActiveChildren).toBe(true)

    // Close last active subtask with default_accept: parent does NOT auto-close and receives Myself acceptance triad for today.
    const closeLast = service.completeTask({ taskId: sub2.task.id })
    expect(closeLast.parentBecameLeafWithoutClosure).toBe(true)
    expect(closeLast.parentTask?.status).toBe('tracking')
    expect(closeLast.parentTask?.actorId).toBe(SELF_PERSON_ID)
    expect(closeLast.parentTask?.followUp).toEqual({ kind: 'date', date: '2026-05-08' })
  })

  it('spawns schedule-anchored next occurrence for recurring standalone tasks and stops on cancel', () => {
    const { service } = createFixture(NOW)

    const weekly = service.createTask({
      title: 'Collect team weekly report',
      nextAction: 'Nudge Zhang San for weekly metrics',
      actorName: '张三',
      followUp: { kind: 'date', date: '2026-05-08' },
      recurrenceKind: 'weekly',
    })

    // Cannot add subtask to a recurring task.
    expect(() => service.createTask({
      title: 'Sub of recurring',
      parentId: weekly.task.id,
      status: 'needs_clarification',
    })).toThrowError(/recurring/)

    // Completing spawns next Friday (2026-05-15).
    const done = service.completeTask({ taskId: weekly.task.id })
    expect(done.task.status).toBe('completed')
    expect(done.spawnedTask).toBeDefined()
    expect(done.spawnedTask!.followUp).toEqual({ kind: 'date', date: '2026-05-15' })
    expect(done.spawnedTask!.recurrenceKind).toBe('weekly')
    expect(done.spawnedTask!.actor?.name).toBe('张三')

    // Cancelling the spawned task stops the series cleanly.
    const cancelled = service.cancelTask({ taskId: done.spawnedTask!.id })
    expect(cancelled.task.status).toBe('cancelled')
    expect(cancelled.spawnedTask).toBeUndefined()
  })

  it('supports atomic delete (cascade & promote) and full undo restore', () => {
    const { service } = createFixture(NOW)

    const parent = service.createTask({
      title: 'Parent A',
      nextAction: 'Coordinate',
      actorName: '我自己',
      followUp: { kind: 'date', date: '2026-05-10' },
    })
    const sub = service.createTask({
      title: 'Sub A1',
      parentId: parent.task.id,
      nextAction: 'Deliver draft',
      actorName: '王五',
      followUp: { kind: 'date', date: '2026-05-09' },
    })

    const deleted = service.deleteTask({ taskId: parent.task.id, subtaskStrategy: 'cascade' })
    expect(deleted.deletedTaskIds).toContain(parent.task.id)
    expect(deleted.deletedTaskIds).toContain(sub.task.id)
    expect(deleted.undoId).toBeDefined()
    expect(() => service.getTaskDetail(parent.task.id)).toThrowError(TaskError)

    // Undo restores both parent and subtask!
    const reverted = service.revertUndo(deleted.undoId as UndoEntryId)
    expect(reverted.reverted).toBe(true)
    const restoredParent = service.getTaskDetail(parent.task.id)
    expect(restoredParent.subtasks).toHaveLength(1)
    expect(restoredParent.subtasks[0]!.id).toBe(sub.task.id)

    // Re-deleting with promote keeps subtask standalone.
    const promotedDel = service.deleteTask({ taskId: parent.task.id, subtaskStrategy: 'promote' })
    expect(promotedDel.promotedSubtaskIds).toEqual([sub.task.id])
    expect(service.getTaskDetail(sub.task.id).task.parentId).toBeNull()
  })

  it('manages People merge, archive, and built-in Myself protection plus Markdown/JSON export', () => {
    const { service } = createFixture(NOW)

    const p1 = service.upsertPerson({ name: '张三', team: 'Platform', imChannel: 'feishu', imHandle: '@zhangsan' })
    const p2 = service.upsertPerson({ name: 'Sam Zhang' })

    const t = service.createTask({
      title: 'Fix payment retry',
      nextAction: 'Ship hotfix',
      actorId: p2.id,
      followUp: { kind: 'date', date: '2026-05-08' },
      projectName: 'Payments',
    })

    // Built-in Myself cannot be archived or merged away.
    expect(() => service.archivePerson(SELF_PERSON_ID, true)).toThrowError(TaskError)
    expect(() => service.mergePeople(SELF_PERSON_ID, p1.id)).toThrowError(TaskError)

    // Merge p2 into p1: reassigns task & preserves p2 name as alias.
    const merged = service.mergePeople(p2.id as PersonId, p1.id as PersonId)
    expect(merged.aliases).toContain('Sam Zhang')
    expect(service.getTaskDetail(t.task.id).task.actorId).toBe(p1.id)

    // Archive person hides from active list while preserving task reference.
    service.archivePerson(p1.id, true)
    expect(service.listPeople(false).some(p => p.id === p1.id)).toBe(false)
    expect(service.listPeople(true).some(p => p.id === p1.id && p.archived)).toBe(true)

    // Export Markdown & JSON cleanly.
    const md = generateTaskExport(service, { format: 'markdown', includeArchive: true })
    expect(md.content).toContain('Fix payment retry')
    expect(md.content).toContain('张三')
    const json = generateTaskExport(service, { format: 'json', includeArchive: true })
    expect(JSON.parse(json.content).schema).toBe('oh-my-task.export.v1')
  })

  it('persists custom storageDir in TaskSettingsStore and hot-reopens SQLite', async () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'omt-home-'))
    const customDir = mkdtempSync(join(tmpdir(), 'omt-custom-'))
    tempDirs.push(dshHome, customDir)

    const cfg = resolveTaskConfig({}, { DSH_HOME: dshHome })
    const settings = new TaskSettingsStore(cfg)
    const initial = await settings.load()
    expect(initial.storageDir).toBe(join(dshHome, 'storage', 'oh-my-task'))

    const store = new TaskSqliteStore(initial.storageDir)
    openStores.push(store)
    store.open()

    const { storageDirChanged, settings: updated } = await settings.update({ storageDir: customDir })
    expect(storageDirChanged).toBe(true)
    expect(updated.storageDir).toBe(customDir)

    store.reopenAt(updated.storageDir)
    expect(store.getFilePath()).toBe(join(customDir, 'tasks.sqlite'))

    // Reloading settings in a new instance restores the custom path.
    const reloaded = await new TaskSettingsStore(cfg).load()
    expect(reloaded.storageDir).toBe(customDir)
  })

  it('rejects unsafe link protocols, clears ownerId cleanly, and blocks completing parent with active subtasks', () => {
    const { service } = createFixture(NOW)

    // Unsafe javascript: and data: links are rejected at the domain layer.
    expect(() => service.createTask({
      title: 'XSS test',
      status: 'needs_clarification',
      links: [{ kind: 'url', label: 'Bad', target: 'javascript:alert(1)' }],
    })).toThrowError(TaskError)

    const parent = service.createTask({
      title: 'Parent with owner',
      nextAction: 'Coordinate',
      actorName: '张三',
      ownerName: '李四',
      followUp: { kind: 'date', date: '2026-05-10' },
      links: [{ kind: 'url', label: 'Spec', target: 'https://example.com/spec' }],
    })
    expect(parent.task.owner?.name).toBe('李四')

    // Clearing ownerId via explicit null succeeds (regression for edit modal).
    const cleared = service.updateTask({ taskId: parent.task.id, ownerId: null })
    expect(cleared.task.ownerId).toBeNull()

    // Add active subtask and verify parent cannot be completed while subtask is open.
    const sub = service.createTask({
      title: 'Open subtask',
      parentId: parent.task.id,
      nextAction: 'Finish design',
      actorName: '张三',
      followUp: { kind: 'date', date: '2026-05-09' },
    })
    try {
      service.completeTask({ taskId: parent.task.id })
      expect.unreachable('should refuse completing parent with active subtasks')
    } catch (err) {
      expect(err).toBeInstanceOf(TaskError)
      expect((err as TaskError).code).toBe('task/has-active-subtasks')
    }

    // Deleting the only subtask of a tracked parent that already has its own valid triad preserves its triad.
    service.deleteTask({ taskId: sub.task.id })
    const afterSubDeleted = service.getTaskDetail(parent.task.id)
    expect(afterSubDeleted.task.nextAction).toBe('Coordinate')
    expect(afterSubDeleted.checkins).toHaveLength(0)

    // Deleting the only subtask of a needs_clarification parent keeps parent in needs_clarification.
    const inboxParent = service.createTask({ title: 'Draft parent', status: 'needs_clarification' })
    const draftSub = service.createTask({
      title: 'Draft sub',
      parentId: inboxParent.task.id,
      status: 'needs_clarification',
    })
    service.deleteTask({ taskId: draftSub.task.id })
    expect(service.getTaskDetail(inboxParent.task.id).task.status).toBe('needs_clarification')
  })

  it('returns structured task/undo-conflict when referenced person was merged and blocks SQLite reopen after dispose', () => {
    const { store, service } = createFixture(NOW)

    const p1 = service.upsertPerson({ name: 'Alice' })
    const p2 = service.upsertPerson({ name: 'Alice Alias' })
    const created = service.createTask({
      title: 'Task for merged person',
      nextAction: 'Follow up',
      actorId: p2.id,
      followUp: { kind: 'date', date: '2026-05-09' },
    })
    const deleted = service.deleteTask({ taskId: created.task.id })
    service.mergePeople(p2.id, p1.id)

    try {
      service.revertUndo(deleted.undoId as UndoEntryId)
      expect.unreachable('should report undo conflict cleanly')
    } catch (err) {
      expect(err).toBeInstanceOf(TaskError)
      expect((err as TaskError).code).toBe('task/undo-conflict')
    }

    // Permanent disposal prevents lazy reopen of a leaked SQLite handle.
    store.dispose()
    try {
      service.getCounts()
      expect.unreachable('should reject post-disposal SQLite access')
    } catch (err) {
      expect(err).toBeInstanceOf(TaskError)
      expect((err as TaskError).code).toBe('task/disposed')
    }
  })
})
