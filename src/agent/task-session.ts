import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type AgentHandle, type AgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { TaskError } from '../host/errors.ts'
import type { TaskAiSessionControllerLike } from '../host/rpc.ts'
import type { TaskDomainService } from '../host/task-service.ts'

interface PersistedTaskAiSession {
  readonly version: 1
  readonly activeSessionId?: string
}

interface AgentPresetsLike {
  resolve(name?: string): Promise<{ readonly name?: string }>
  mount(agentCtx: Context, resolved: unknown): Promise<void>
}

interface AgentDefaultModelLike {
  currentSelection(): {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: unknown
  } | undefined
}

function isUnsupportedSideOriginError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return msg.includes('origin') && (msg.includes('side') || msg.includes('subagent'))
}

/**
 * Manages the isolated `origin: 'side'` AI follow-up assistant session mounted on the right pane
 * of the Task workspace page. Mounts the Host's default Agent preset so installed plugins such as
 * `oh-my-knowledge` and Feishu/WeCom/DingTalk connectors work seamlessly alongside `task_*` tools.
 */
export class TaskAiSessionService implements TaskAiSessionControllerLike {
  private readonly ctx: Context
  private readonly metaDir: string
  private readonly mapPath: string
  private readonly service: TaskDomainService
  private readonly ownedSessionIds = new Set<SessionId>()
  private activeHandle: AgentHandle | undefined
  private activeSessionId: SessionId | undefined
  private loaded = false
  private disposed = false
  private supportsSideOrigin = true

  constructor(ctx: Context, metaDir: string, service: TaskDomainService) {
    this.ctx = ctx
    this.metaDir = metaDir
    this.mapPath = join(metaDir, 'ai-session.json')
    this.service = service
  }

  /**
   * Return `true` if `sessionId` is managed by the Task workspace side assistant.
   */
  isTaskSideSession(sessionId: SessionId): boolean {
    return this.ownedSessionIds.has(sessionId) || this.activeSessionId === sessionId
  }

  /**
   * Resume the persisted Task AI side session or create a fresh one if absent or pruned.
   */
  async getOrCreateSession(): Promise<{ readonly sessionId: string }> {
    if (this.disposed) {
      throw new TaskError('task/session-unavailable', 'Task AI assistant service is disposed')
    }
    await this.loadMap()
    if (this.activeHandle !== undefined) {
      return { sessionId: this.activeHandle.agent.session.id }
    }
    if (this.activeSessionId !== undefined) {
      const resumed = await this.tryResume(this.activeSessionId)
      if (resumed !== undefined) {
        return { sessionId: resumed.agent.session.id }
      }
    }
    return await this.createNewSession()
  }

  /**
   * Start a clean Task AI side session and persist it as the active assistant session.
   */
  async createNewSession(): Promise<{ readonly sessionId: string }> {
    if (this.disposed) {
      throw new TaskError('task/session-unavailable', 'Task AI assistant service is disposed')
    }
    const agents = this.ctx.get('agents')
    if (agents === undefined) {
      throw new TaskError('task/session-unavailable', 'DSH agents service is unavailable in this Host composition')
    }

    const sessionId = `session-${randomUUID()}` as SessionId
    const agentOptions = this.resolveDefaultAgentOptions()
    const preset = await this.composeDefaultPreset()

    const createWithOrigin = (useSideOrigin: boolean) => agents.create({
      sessionId,
      ...(agentOptions !== undefined ? { agentOptions } : {}),
      meta: {
        ...(useSideOrigin ? { origin: 'side' as never } : {}),
        ...(preset.agentPreset !== undefined ? { agentPreset: preset.agentPreset } : {}),
      },
      setup: async (agentCtx) => {
        this.installDefaultModelSelection(agentCtx)
        await preset.mount(agentCtx)
      },
    })

    let handle: AgentHandle
    if (this.supportsSideOrigin) {
      try {
        handle = await createWithOrigin(true)
      } catch (error: unknown) {
        if (!isUnsupportedSideOriginError(error)) throw error
        this.supportsSideOrigin = false
        handle = await createWithOrigin(false)
      }
    } else {
      handle = await createWithOrigin(false)
    }

    if (this.disposed) {
      await handle.dispose()
      throw new TaskError('task/session-unavailable', 'Task AI assistant service is disposed')
    }

    const previous = this.activeHandle
    this.activeHandle = handle
    this.activeSessionId = handle.agent.session.id
    this.ownedSessionIds.add(handle.agent.session.id)
    await this.persistMap()
    if (previous !== undefined && previous !== handle) {
      await previous.dispose().catch(() => undefined)
    }
    return { sessionId: handle.agent.session.id }
  }

  /**
   * Deliver a daily follow-up briefing generation prompt into the isolated Task AI assistant session.
   * Never sends external IM messages automatically (ADR-0003).
   */
  async triggerBriefing(todayDate?: string): Promise<{ readonly sessionId: string }> {
    const { sessionId } = await this.getOrCreateSession()
    const agent = this.activeHandle?.agent ?? this.ctx.get('agents')?.get(sessionId as SessionId)
    if (agent === undefined) {
      throw new TaskError('task/session-unavailable', 'Could not resolve active Task AI assistant agent')
    }
    const briefing = this.service.getDailyBriefing()
    const dateStr = todayDate ?? briefing.todayDate
    const prompt = [
      `请为我生成 ${dateStr} 的「每日任务跟进简报」。`,
      '请先调用 `task_briefing` 获取实时数据，然后按以下结构输出简洁可执行的简报：',
      '1. 待澄清事项（指出缺失的三要素并建议补齐方式）',
      '2. 已逾期与今日到期跟进清单（按紧急程度列出，附 `task://<id>` 链接）',
      '3. 目标截止临期/超期风险预警',
      '4. 按人汇总催办建议（为每位需要催办的同事起草简短礼貌的跟进消息草稿，待我确认后再决定是否发送，切勿自动发送任何外部 IM 消息）。',
    ].join('\n')

    agent.followup({
      id: randomUUID() as never,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: prompt }],
    })
    return { sessionId }
  }

  /**
   * Dispose any owned side-session handles cleanly during Host shutdown.
   */
  async disposeAll(): Promise<void> {
    this.disposed = true
    const handle = this.activeHandle
    this.activeHandle = undefined
    if (handle !== undefined) {
      await handle.dispose().catch(() => undefined)
    }
    this.ownedSessionIds.clear()
  }

  private async tryResume(sessionId: SessionId): Promise<AgentHandle | undefined> {
    const agents = this.ctx.get('agents')
    if (agents === undefined || typeof agents.resume !== 'function') return undefined
    try {
      const agentOptions = this.resolveDefaultAgentOptions()
      const preset = await this.composeDefaultPreset()
      const handle = await agents.resume({
        resumeSessionId: sessionId,
        ...(agentOptions !== undefined ? { agentOptions } : {}),
        setup: async (agentCtx) => {
          this.installDefaultModelSelection(agentCtx)
          await preset.mount(agentCtx)
        },
      })
      if (this.disposed) {
        await handle.dispose()
        return undefined
      }
      this.activeHandle = handle
      this.activeSessionId = handle.agent.session.id
      this.ownedSessionIds.add(handle.agent.session.id)
      return handle
    } catch (_resumeFailed) {
      // Fall back to creating a clean side session if the prior session was pruned.
      this.activeSessionId = undefined
      return undefined
    }
  }

  private resolveDefaultAgentOptions(): Partial<AgentOptions> | undefined {
    const defaultModel = this.ctx.get('agentDefaultModel' as never) as AgentDefaultModelLike | undefined
    const selection = defaultModel?.currentSelection?.()
    if (selection === undefined) return undefined
    return {
      provider: selection.provider,
      model: selection.model,
    }
  }

  private installDefaultModelSelection(agentCtx: Context): void {
    if (typeof agentCtx.on !== 'function') return
    try {
      installModelSelection(agentCtx)
    } catch (_unsupportedSelection) {
      // Minimal test hosts without full model-selection registries skip installation safely.
    }
  }

  private async composeDefaultPreset(): Promise<{ readonly agentPreset?: string; readonly mount: (agentCtx: Context) => Promise<void> }> {
    const presets = this.ctx.get('agentPresets' as never) as AgentPresetsLike | undefined
    if (presets === undefined || typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') {
      return { mount: async () => {} }
    }
    try {
      const resolved = await presets.resolve(undefined)
      return {
        ...(typeof resolved?.name === 'string' ? { agentPreset: resolved.name } : {}),
        mount: async (agentCtx: Context) => {
          await presets.mount(agentCtx, resolved)
        },
      }
    } catch (_presetUnavailable) {
      return { mount: async () => {} }
    }
  }

  private async loadMap(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await readFile(this.mapPath, 'utf8')
      const parsed = JSON.parse(raw) as PersistedTaskAiSession
      if (typeof parsed.activeSessionId === 'string' && parsed.activeSessionId.trim() !== '') {
        this.activeSessionId = parsed.activeSessionId.trim() as SessionId
      }
    } catch (_missingOrCorrupt) {
      // First boot or corrupt map simply starts fresh on demand.
    }
  }

  private async persistMap(): Promise<void> {
    await mkdir(this.metaDir, { recursive: true })
    const temp = `${this.mapPath}.${randomUUID()}.tmp`
    const data: PersistedTaskAiSession = {
      version: 1,
      ...(this.activeSessionId !== undefined ? { activeSessionId: this.activeSessionId } : {}),
    }
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    await rename(temp, this.mapPath)
  }
}
