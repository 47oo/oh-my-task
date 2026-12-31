import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { installTaskAgentBinding } from '../../src/agent/main-chat-binding.ts'
import { ALL_TASK_TOOL_NAMES, createTaskTools, type ApprovalOutcome } from '../../src/agent/tools.ts'
import { resolveTaskConfig } from '../../src/host/config.ts'
import { TaskToolError } from '../../src/host/errors.ts'
import { TaskEventBus } from '../../src/host/events-stream.ts'
import { TaskSettingsStore } from '../../src/host/settings-store.ts'
import { TaskSqliteStore } from '../../src/host/sqlite-store.ts'
import { TaskDomainService } from '../../src/host/task-service.ts'
import type { UndoEntryId } from '../../src/shared/types.ts'

const tempDirs: string[] = []
const openStores: TaskSqliteStore[] = []

afterEach(() => {
  while (openStores.length > 0) openStores.pop()?.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Task AI tools & approval boundaries', () => {
  const NOW = new Date(2026, 4, 8, 10, 0, 0, 0).getTime()

  function setupTools(approvalDecision: () => ApprovalOutcome) {
    const dir = mkdtempSync(join(tmpdir(), 'omt-tools-'))
    tempDirs.push(dir)
    const store = new TaskSqliteStore(dir)
    openStores.push(store)
    store.open()
    const service = new TaskDomainService(store, { now: () => NOW })
    const events = new TaskEventBus()
    const tools = createTaskTools({
      service,
      events,
      requestApproval: async () => approvalDecision(),
    })
    const byName = new Map(tools.map(t => [t.name, t]))
    return { service, events, byName }
  }

  it('throws typed TaskToolError(TASK_TRIAD_REQUIRED) when creating tracked task without triad', async () => {
    const { byName, events } = setupTools(() => 'approved')
    const createTool = byName.get('task_create')!
    await expect(
      createTool.execute({ title: 'No triad', status: 'tracking' } as never, {} as never),
    ).rejects.toMatchObject({
      name: 'TaskToolError',
      code: 'TASK_TRIAD_REQUIRED',
    })
    events.close()
  })

  it('creates, checks in, queries, briefs, and supports undo on single mutations', async () => {
    const { service, byName, events } = setupTools(() => 'approved')

    const created = await byName.get('task_create')!.execute({
      title: 'Confirm Q2 budget',
      nextAction: 'Send budget sheet to Finance',
      actorName: '李四',
      followUp: '2026-05-08',
      priority: 'p1',
    } as never, {} as never) as { content: string; meta: { undoId?: string; tasks: { id: string }[] } }

    const taskId = created.meta.tasks[0]!.id
    expect(created.meta.undoId).toBeDefined()

    const checkin = await byName.get('task_checkin')!.execute({
      taskId,
      summary: 'Sent nudge on Feishu; Finance promised reply Monday',
      source: 'im_sent',
      followUp: '2026-05-11 10:00',
    } as never, {} as never) as { content: string; meta: { undoId?: string } }
    expect(JSON.parse(checkin.content).task.followUp).toBe('2026-05-11 10:00')

    const briefingJson = await byName.get('task_briefing')!.execute({} as never, {} as never) as string
    const briefing = JSON.parse(briefingJson)
    expect(briefing.byPerson.some((g: { person: { name: string } }) => g.person.name === '李四')).toBe(true)

    // Undo the check-in and confirm follow-up reverted back to 2026-05-08.
    service.revertUndo(checkin.meta.undoId as UndoEntryId)
    expect(service.getTaskDetail(taskId as never).task.followUp).toEqual({ kind: 'date', date: '2026-05-08' })
    events.close()
  })

  it('enforces DSH approval gate on task_delete and task_batch_update', async () => {
    let decision: ApprovalOutcome = 'unavailable'
    const { service, byName, events } = setupTools(() => decision)

    const t1 = service.createTask({
      title: 'Task 1',
      nextAction: 'Do 1',
      actorName: '我自己',
      followUp: { kind: 'date', date: '2026-05-08' },
    })
    const t2 = service.createTask({
      title: 'Task 2',
      nextAction: 'Do 2',
      actorName: '我自己',
      followUp: { kind: 'date', date: '2026-05-08' },
    })

    // Unavailable approval refuses both delete and batch update.
    await expect(
      byName.get('task_delete')!.execute({ taskId: t1.task.id } as never, {} as never),
    ).rejects.toBeInstanceOf(TaskToolError)

    await expect(
      byName.get('task_batch_update')!.execute({ taskIds: [t1.task.id, t2.task.id], followUp: '2026-05-11' } as never, {} as never),
    ).rejects.toMatchObject({ code: 'TASK_APPROVAL_REQUIRED' })

    // Denied approval returns TASK_APPROVAL_DENIED.
    decision = 'denied'
    await expect(
      byName.get('task_delete')!.execute({ taskId: t1.task.id } as never, {} as never),
    ).rejects.toMatchObject({ code: 'TASK_APPROVAL_DENIED' })

    // Approved allows batch update and delete cleanly.
    decision = 'approved'
    const batch = await byName.get('task_batch_update')!.execute({
      taskIds: [t1.task.id, t2.task.id],
      followUp: '2026-05-12',
    } as never, {} as never) as { content: string }
    expect(JSON.parse(batch.content).updatedCount).toBe(2)

    const del = await byName.get('task_delete')!.execute({
      taskId: t1.task.id,
      subtaskStrategy: 'cascade',
    } as never, {} as never) as { content: string }
    expect(JSON.parse(del.content).deletedTaskIds).toContain(t1.task.id)
    events.close()
  })

  it('rejects unsafe javascript: links in task_create and toggles Main Chat tool visibility live', async () => {
    const { byName, events, service } = setupTools(() => 'approved')

    await expect(
      byName.get('task_create')!.execute({
        title: 'Bad link via AI',
        status: 'needs_clarification',
        links: [{ kind: 'url', label: 'Malicious', target: 'javascript:alert(1)' }],
      } as never, {} as never),
    ).rejects.toBeInstanceOf(ToolArgsError)

    const home = mkdtempSync(join(tmpdir(), 'omt-binding-'))
    tempDirs.push(home)
    const settings = new TaskSettingsStore(resolveTaskConfig({ mainChatToolsEnabled: true }, { DSH_HOME: home }))
    await settings.load()

    const ctx = new Context()
    const registeredTools: string[] = []
    ctx.provide('tools' as never, {
      register: (tool: { readonly name: string }) => {
        registeredTools.push(tool.name)
        return () => {}
      },
    } as never)

    let binding!: ReturnType<typeof installTaskAgentBinding>
    await ctx.plugin((pluginCtx) => {
      binding = installTaskAgentBinding(pluginCtx, {
        service,
        settings,
        events,
        aiSessions: {
          isTaskSideSession: (id: string) => id === 'session_side',
        } as never,
      })
    })

    expect(registeredTools).toHaveLength(ALL_TASK_TOOL_NAMES.length)

    let mainDenied: readonly string[] = []
    let sideDenied: readonly string[] = []
    const mainAgent = {
      session: { id: 'session_main' },
      ctx: {
        get: (key: string) => (key === 'tools' ? true : undefined),
        tools: {
          restrict: ({ deny }: { readonly deny: readonly string[] }) => {
            mainDenied = deny
            return () => {
              mainDenied = []
            }
          },
        },
      },
    }
    const sideAgent = {
      session: { id: 'session_side' },
      ctx: {
        get: (key: string) => (key === 'tools' ? true : undefined),
        tools: {
          restrict: ({ deny }: { readonly deny: readonly string[] }) => {
            sideDenied = deny
            return () => {
              sideDenied = []
            }
          },
        },
      },
    }

    ctx.emit('agent/created' as never, { agent: mainAgent } as never)
    ctx.emit('agent/created' as never, { agent: sideAgent } as never)
    expect(mainDenied).toEqual([])
    expect(sideDenied).toEqual([])

    // Disabling mainChatToolsEnabled hides task_* tools from Main Chat while preserving Task side assistant access.
    await settings.update({ mainChatToolsEnabled: false })
    binding.syncAllAgents()
    expect(mainDenied).toEqual([...ALL_TASK_TOOL_NAMES])
    expect(sideDenied).toEqual([])

    // Re-enabling lifts the restriction cleanly.
    await settings.update({ mainChatToolsEnabled: true })
    binding.syncAllAgents()
    expect(mainDenied).toEqual([])

    await ctx.fiber.dispose()
    events.close()
  })
})
