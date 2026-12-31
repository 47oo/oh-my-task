import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { TaskEventBus } from '../../src/host/events-stream.ts'
import { ReminderScheduler } from '../../src/host/reminder-scheduler.ts'
import { TaskSqliteStore } from '../../src/host/sqlite-store.ts'
import { TaskDomainService } from '../../src/host/task-service.ts'
import type { LiveTaskSettings } from '../../src/host/settings-store.ts'
import * as hostPlugin from '../../src/index.ts'
import { TASK_FETCH_ROUTES, TASK_RPC_METHODS } from '../../src/shared/protocol.ts'
import type { TaskStreamEvent } from '../../src/shared/types.ts'

const tempDirs: string[] = []
const openStores: TaskSqliteStore[] = []

afterEach(() => {
  while (openStores.length > 0) openStores.pop()?.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('ReminderScheduler and Host Fetch/RPC transport', () => {
  it('fires exact-time due reminders, daily summary, and optional AI briefing once per dedup key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omt-sched-'))
    tempDirs.push(dir)
    const store = new TaskSqliteStore(dir)
    openStores.push(store)
    store.open()

    const nowMs = new Date(2026, 4, 8, 9, 15, 0, 0).getTime()
    const service = new TaskDomainService(store, { now: () => nowMs })
    const events = new TaskEventBus()
    const received: TaskStreamEvent[] = []
    const origEmit = events.emit.bind(events)
    events.emit = (ev) => {
      received.push(ev)
      origEmit(ev)
    }

    service.createTask({
      title: 'Send client demo link',
      nextAction: 'Message Alex on Feishu',
      actorName: '我自己',
      followUp: { kind: 'datetime', date: '2026-05-08', time: '09:00' },
    })

    let briefingTriggeredCount = 0
    const settings: LiveTaskSettings = {
      storageDir: dir,
      mainChatToolsEnabled: true,
      dailyReminderEnabled: true,
      dailyReminderTime: '09:00',
      dailyAiBriefingEnabled: true,
      dailyAiBriefingTime: '09:00',
      reminderPollSeconds: 30,
    }

    const scheduler = new ReminderScheduler({
      service,
      events,
      getSettings: () => settings,
      onTriggerDailyAiBriefing: async () => {
        briefingTriggeredCount += 1
        return 'session-briefing-1'
      },
      now: () => nowMs,
    })

    await scheduler.tick()
    expect(received.filter(e => e.type === 'reminder/due')).toHaveLength(1)
    expect(received.filter(e => e.type === 'reminder/daily-summary')).toHaveLength(1)
    expect(received.filter(e => e.type === 'briefing/ready')).toHaveLength(1)
    expect(briefingTriggeredCount).toBe(1)

    // Second tick on the same day must NOT duplicate any reminder!
    await scheduler.tick()
    expect(received.filter(e => e.type === 'reminder/due')).toHaveLength(1)
    expect(received.filter(e => e.type === 'reminder/daily-summary')).toHaveLength(1)
    expect(received.filter(e => e.type === 'briefing/ready')).toHaveLength(1)
    expect(briefingTriggeredCount).toBe(1)

    await scheduler.dispose()
    events.close()
  })

  it('mounts Host plugin via Cordis, validates links, rejects post-disposal RPC, and shuts down cleanly', async () => {
    const home = mkdtempSync(join(tmpdir(), 'omt-cordis-'))
    tempDirs.push(home)
    const prevHome = process.env.DSH_HOME

    const routes = new Map<string, (req: Request) => Promise<Response>>()
    const ctx = new Context()
    ctx.provide('connection' as never, {
      fetch: {
        register: (def: { readonly path: string; readonly fetch: (req: Request) => Promise<Response> }) => {
          routes.set(def.path, def.fetch)
          return () => {
            routes.delete(def.path)
          }
        },
      },
    } as never)

    let capturedRpcHandler: ((req: Request) => Promise<Response>) | undefined
    try {
      process.env.DSH_HOME = home
      await ctx.plugin(hostPlugin)
      expect(routes.has(TASK_FETCH_ROUTES.rpc)).toBe(true)
      expect(routes.has(TASK_FETCH_ROUTES.events)).toBe(true)
      expect(routes.has(TASK_FETCH_ROUTES.export)).toBe(true)

      const rpcHandler = routes.get(TASK_FETCH_ROUTES.rpc)!
      capturedRpcHandler = rpcHandler

      const pingRes = await rpcHandler(new Request('http://localhost/api/oh-my-task/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: TASK_RPC_METHODS.ping, payload: {} }),
      }))
      expect(pingRes.status).toBe(200)
      const pingJson = await pingRes.json() as { ok: boolean; value: { plugin: string } }
      expect(pingJson.ok).toBe(true)
      expect(pingJson.value.plugin).toBe('oh-my-task')

      // Missing triad returns HTTP 400 with task/triad-required.
      const badCreate = await rpcHandler(new Request('http://localhost/api/oh-my-task/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          method: TASK_RPC_METHODS.tasksCreate,
          payload: { title: 'Incomplete', status: 'tracking' },
        }),
      }))
      expect(badCreate.status).toBe(400)
      const badBody = await badCreate.json() as { ok: boolean; error: { code: string } }
      expect(badBody.ok).toBe(false)
      expect(badBody.error.code).toBe('task/triad-required')

      // Unsafe javascript: link is rejected by Zod schema with HTTP 400.
      const xssCreate = await rpcHandler(new Request('http://localhost/api/oh-my-task/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          method: TASK_RPC_METHODS.tasksCreate,
          payload: {
            title: 'Bad link',
            status: 'needs_clarification',
            links: [{ kind: 'url', label: 'Click', target: 'javascript:alert(1)' }],
          },
        }),
      }))
      expect(xssCreate.status).toBe(400)

      // Export route downloads Markdown.
      const exportHandler = routes.get(TASK_FETCH_ROUTES.export)!
      const exportRes = await exportHandler(new Request('http://localhost/api/oh-my-task/export?format=markdown'))
      expect(exportRes.status).toBe(200)
      expect(exportRes.headers.get('content-type')).toContain('text/markdown')
    } finally {
      await ctx.fiber.dispose()
      expect(routes.size).toBe(0)
      // Calling captured RPC handler after disposal rejects with 503 task/disposed and does not reopen SQLite.
      if (capturedRpcHandler !== undefined) {
        const lateRes = await capturedRpcHandler(new Request('http://localhost/api/oh-my-task/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method: TASK_RPC_METHODS.countsGet, payload: {} }),
        }))
        expect(lateRes.status).toBe(503)
        const lateBody = await lateRes.json() as { ok: boolean; error: { code: string } }
        expect(lateBody.error.code).toBe('task/disposed')
      }
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })
})
