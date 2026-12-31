import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { TaskAiSessionService } from '../../src/agent/task-session.ts'
import { TaskSqliteStore } from '../../src/host/sqlite-store.ts'
import { TaskDomainService } from '../../src/host/task-service.ts'

interface MockAgentRecord {
  readonly sessionId: SessionId
  readonly meta: Record<string, unknown>
  readonly agentOptions: Partial<AgentOptions> | undefined
  readonly followups: unknown[]
  disposed: boolean
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * Build a minimal Host Context mirroring DSH's `AgentPresetRegistry` (`resolve` returns `{ id }`,
 * `mount(agentCtx, id)` strictly validates string preset ID and throws `Unknown agent preset: ${id}`)
 * alongside an empty (0-task) TaskSqliteStore + TaskDomainService.
 */
function createTestHarness(options?: {
  readonly defaultPresetId?: string
  readonly createEntered?: ReturnType<typeof createDeferred<void>>
  readonly holdCreate?: ReturnType<typeof createDeferred<void>>
  readonly onBeforeCreateReturn?: (sessionId: SessionId) => void
  readonly failMountWith?: Error
}) {
  const dir = mkdtempSync(join(tmpdir(), 'omt-ai-session-spec-'))
  const store = new TaskSqliteStore(join(dir, 'storage'))
  store.open()
  const service = new TaskDomainService(store)
  const metaDir = join(dir, 'meta')
  const ctx = new Context()

  const defaultPresetId = options?.defaultPresetId ?? 'ptc'
  const mountedPresetArgs: unknown[] = []
  const createdRecords: MockAgentRecord[] = []
  const resumedRecords: MockAgentRecord[] = []
  let activeModel = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' }

  const makeHandle = (
    sessionId: SessionId,
    meta: Record<string, unknown>,
    agentOptions: Partial<AgentOptions> | undefined,
    bucket: MockAgentRecord[],
  ): AgentHandle => {
    const rec: MockAgentRecord = {
      sessionId,
      meta,
      agentOptions,
      followups: [],
      disposed: false,
    }
    bucket.push(rec)
    const agent = {
      id: sessionId,
      ctx,
      session: { id: sessionId, header: { id: sessionId, ...meta } },
      followup(msg: unknown) {
        rec.followups.push(msg)
      },
    } as never as Agent
    return {
      agent,
      async dispose() {
        rec.disposed = true
      },
    } as AgentHandle
  }

  ctx.provide('agentDefaultModel' as never, {
    currentSelection: () => activeModel,
  } as never)

  ctx.provide('agentPresets' as never, {
    async resolve(id?: string) {
      const wanted = id ?? defaultPresetId
      if (wanted !== defaultPresetId) {
        throw new Error(`Unknown agent preset: ${String(wanted)}`)
      }
      return { id: wanted }
    },
    async mount(_agentCtx: Context, id?: unknown) {
      mountedPresetArgs.push(id)
      if (options?.failMountWith !== undefined) {
        throw options.failMountWith
      }
      if (typeof id !== 'string' || id !== defaultPresetId) {
        throw new Error(`Unknown agent preset: ${String(id)}`)
      }
      return { id }
    },
  } as never)

  ctx.provide('agents' as never, {
    async create(params: {
      sessionId: SessionId
      agentOptions?: Partial<AgentOptions>
      meta?: Record<string, unknown>
      setup?: (agentCtx: Context) => Promise<void>
    }) {
      if (options?.holdCreate !== undefined) {
        options.createEntered?.resolve()
        await options.holdCreate.promise
      }
      if (params.setup !== undefined) {
        await params.setup(ctx)
      }
      options?.onBeforeCreateReturn?.(params.sessionId)
      return makeHandle(params.sessionId, params.meta ?? {}, params.agentOptions, createdRecords)
    },
    async resume(params: {
      resumeSessionId: SessionId
      agentOptions?: Partial<AgentOptions>
      setup?: (agentCtx: Context) => Promise<void>
    }) {
      if (params.setup !== undefined) {
        await params.setup(ctx)
      }
      return makeHandle(params.resumeSessionId, {}, params.agentOptions, resumedRecords)
    },
    get(sessionId: SessionId) {
      const match = [...createdRecords, ...resumedRecords].find(r => r.sessionId === sessionId && !r.disposed)
      if (match === undefined) return undefined
      return {
        id: match.sessionId,
        session: { id: match.sessionId },
        followup(msg: unknown) {
          match.followups.push(msg)
        },
      }
    },
  } as never)

  const aiSessions = new TaskAiSessionService(ctx, metaDir, service)

  return {
    dir,
    metaDir,
    ctx,
    store,
    service,
    aiSessions,
    mountedPresetArgs,
    createdRecords,
    resumedRecords,
    setModel(next: { provider: string; model: string; reasoningEffort: string }) {
      activeModel = next
    },
    async cleanup() {
      await aiSessions.disposeAll()
      await ctx.fiber.dispose()
      store.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('TaskAiSessionService', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('opens the AI assistant cleanly with 0 tasks by mounting the resolved string preset ID', async () => {
    const h = createTestHarness()
    cleanups.push(h.cleanup)

    expect(h.service.getCounts().badgeTotal).toBe(0)
    const { sessionId } = await h.aiSessions.getOrCreateSession()
    expect(sessionId).toMatch(/^session-/)
    expect(h.mountedPresetArgs).toEqual(['ptc'])
    expect(h.createdRecords).toHaveLength(1)
    expect(h.createdRecords[0]!.meta).toMatchObject({
      cwd: h.metaDir,
      origin: 'side',
      agentPreset: 'ptc',
    })
  })

  it('triggers a daily briefing cleanly with 0 tasks', async () => {
    const h = createTestHarness()
    cleanups.push(h.cleanup)

    const { sessionId } = await h.aiSessions.triggerBriefing('2026-12-31')
    expect(sessionId).toMatch(/^session-/)
    expect(h.createdRecords).toHaveLength(1)
    expect(h.createdRecords[0]!.followups).toHaveLength(1)
  })

  it('resumes a persisted side session across restart using the string preset ID', async () => {
    const h = createTestHarness()
    cleanups.push(h.cleanup)

    const first = await h.aiSessions.getOrCreateSession()
    await h.aiSessions.disposeAll()

    const secondService = new TaskAiSessionService(h.ctx, h.metaDir, h.service)
    cleanups.push(() => secondService.disposeAll())
    const resumed = await secondService.getOrCreateSession()
    expect(resumed.sessionId).toBe(first.sessionId)
    expect(h.resumedRecords).toHaveLength(1)
    expect(h.mountedPresetArgs).toEqual(['ptc', 'ptc'])
  })

  it('coalesces concurrent getOrCreateSession calls to a single AgentHandle', async () => {
    const gate = createDeferred<void>()
    const h = createTestHarness({ holdCreate: gate })
    cleanups.push(h.cleanup)

    const p1 = h.aiSessions.getOrCreateSession()
    const p2 = h.aiSessions.getOrCreateSession()
    gate.resolve()
    const [r1, r2] = await Promise.all([p1, p2])

    expect(r1.sessionId).toBe(r2.sessionId)
    expect(h.createdRecords).toHaveLength(1)
    expect(h.createdRecords[0]!.disposed).toBe(false)
  })

  it('awaits in-flight session creation and disposes the handle during disposeAll (quiescent teardown)', async () => {
    const createEntered = createDeferred<void>()
    const gate = createDeferred<void>()
    const h = createTestHarness({ createEntered, holdCreate: gate })
    cleanups.push(h.cleanup)

    const creating = h.aiSessions.getOrCreateSession()
    await createEntered.promise

    let disposeSettled = false
    const disposing = h.aiSessions.disposeAll().then(() => {
      disposeSettled = true
    })
    await Promise.resolve()
    expect(disposeSettled).toBe(false)

    gate.resolve()
    await expect(creating).rejects.toThrow(/disposed/i)
    await disposing

    expect(disposeSettled).toBe(true)
    expect(h.createdRecords).toHaveLength(1)
    expect(h.createdRecords[0]!.disposed).toBe(true)
  })

  it('marks sessionId as a Task side session before agents.create emits agent/created', async () => {
    let seenAsSideDuringCreate = false
    const h = createTestHarness({
      onBeforeCreateReturn: (sessionId) => {
        seenAsSideDuringCreate = h.aiSessions.isTaskSideSession(sessionId)
      },
    })
    cleanups.push(h.cleanup)

    await h.aiSessions.getOrCreateSession()
    expect(seenAsSideDuringCreate).toBe(true)
  })

  it('tracks live default model and reasoningEffort changes via getters', async () => {
    const h = createTestHarness()
    cleanups.push(h.cleanup)

    await h.aiSessions.getOrCreateSession()
    const opts = h.createdRecords[0]!.agentOptions
    expect(opts?.provider).toBe('deepseek')
    expect(opts?.model).toBe('deepseek-chat')
    expect(opts?.reasoningEffort).toBe('medium')

    h.setModel({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    expect(opts?.model).toBe('deepseek-reasoner')
    expect(opts?.reasoningEffort).toBe('high')
  })

  it('surfaces preset mount failures cleanly and rolls back ownedSessionIds', async () => {
    const h = createTestHarness({ failMountWith: new Error('Unknown agent preset: bad-id') })
    cleanups.push(h.cleanup)

    let failedId: SessionId | undefined
    const origCreate = (h.ctx.get('agents' as never) as { create: (p: { sessionId: SessionId }) => Promise<unknown> }).create
    ;(h.ctx.get('agents' as never) as { create: (p: { sessionId: SessionId }) => Promise<unknown> }).create = async (p) => {
      failedId = p.sessionId
      return origCreate(p)
    }

    await expect(h.aiSessions.getOrCreateSession()).rejects.toThrow('Unknown agent preset: bad-id')
    expect(failedId).toBeDefined()
    expect(h.aiSessions.isTaskSideSession(failedId!)).toBe(false)
  })
})
