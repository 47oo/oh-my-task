import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { TaskEventBus } from '../host/events-stream.ts'
import type { HostLifecycleGate } from '../host/rpc.ts'
import type { TaskSettingsStore } from '../host/settings-store.ts'
import type { TaskDomainService } from '../host/task-service.ts'
import type { TaskAiSessionService } from './task-session.ts'
import { ALL_TASK_TOOL_NAMES, createTaskTools } from './tools.ts'

export interface TaskAgentBindingDeps {
  readonly service: TaskDomainService
  readonly settings: TaskSettingsStore
  readonly events: TaskEventBus
  readonly aiSessions: TaskAiSessionService
  readonly gate?: HostLifecycleGate
}

export interface TaskAgentBindingController {
  /** Re-evaluate tool visibility across live Agents after toggling `mainChatToolsEnabled`. */
  syncAllAgents(): void
}

/**
 * Register Task AI tools on `ctx.tools`, manage Main Chat global tool visibility live,
 * strip read-only `sidechat:policy` from the Task workspace side assistant, and inject
 * compact Follow-up Triad + IM-confirmation workflow guidance.
 * @param ctx - Host Cordis context.
 * @param deps - Host services.
 * @returns Controller for live visibility sync.
 */
export function installTaskAgentBinding(
  ctx: Context,
  deps: TaskAgentBindingDeps,
): TaskAgentBindingController {
  const hiddenMasks = new Map<Agent, () => void>()
  const trackedAgents = new Set<Agent>()

  const tools = createTaskTools({
    service: deps.service,
    events: deps.events,
    gate: deps.gate,
    requestApproval: async ({ toolName, reason, agent, callId, signal }) => {
      const approvalSvc = ctx.get('approval')
      if (approvalSvc === undefined || agent === undefined) {
        return 'unavailable'
      }
      const outcome = await approvalSvc.request({
        agent,
        toolName,
        ...(callId !== undefined ? { callId: callId as never } : {}),
        reason,
        signal,
      })
      if (outcome === 'allowed-once') return 'approved'
      if (outcome === 'unavailable') return 'unavailable'
      return 'denied'
    },
  })

  const shouldExposeToAgent = (agent: Agent): boolean => {
    if (deps.aiSessions.isTaskSideSession(agent.session.id)) return true
    return deps.settings.getSnapshot().mainChatToolsEnabled
  }

  const syncAgentVisibility = (agent: Agent): void => {
    const visible = shouldExposeToAgent(agent)
    const existingMask = hiddenMasks.get(agent)
    if (visible) {
      if (existingMask !== undefined) {
        hiddenMasks.delete(agent)
        existingMask()
      }
      return
    }
    if (existingMask === undefined && agent.ctx.get('tools') !== undefined) {
      try {
        hiddenMasks.set(agent, agent.ctx.tools.restrict({ deny: [...ALL_TASK_TOOL_NAMES] }))
      } catch (_unscopedAgentCtx) {
        // Minimal unit-test contexts without per-agent scope skip restriction safely.
      }
    }
  }

  ctx.inject(['tools'], (scope) => {
    for (const tool of tools) {
      scope.effect(() => scope.tools.register(tool), `oh-my-task: tool ${tool.name}`)
    }

    scope.on('agent/created', ({ agent }) => {
      trackedAgents.add(agent)
      syncAgentVisibility(agent)
      return undefined
    })

    scope.on('agent/disposed', ({ agent }) => {
      trackedAgents.delete(agent)
      const mask = hiddenMasks.get(agent)
      if (mask !== undefined) {
        hiddenMasks.delete(agent)
        mask()
      }
    })

    scope.effect(() => () => {
      for (const mask of hiddenMasks.values()) {
        try {
          mask()
        } catch (_alreadyDisposed) {
          // Agent context may already have disposed ahead of plugin unload.
        }
      }
      hiddenMasks.clear()
      trackedAgents.clear()
    }, 'oh-my-task: clear agent tool masks')
  })

  ctx.inject(['systemPrompt'], (scope) => {
    if (typeof scope.on === 'function') {
      type AssembleSection = { name?: string; text?: string; replacement?: string }
      const clearSidechatPolicy = (
        assembly: { readonly sections?: readonly AssembleSection[] } | undefined,
        context: { readonly session?: Session } | undefined,
      ): void => {
        const session = context?.session
        if (session === undefined || !Array.isArray(assembly?.sections)) return
        if (!deps.aiSessions.isTaskSideSession(session.id)) return
        for (const section of assembly.sections) {
          if (section.name === 'sidechat:policy') {
            section.text = ''
            section.replacement = ''
          }
        }
      }
      scope.on('system-prompt/assemble' as never, (async (
        assembly: { readonly sections?: readonly AssembleSection[] },
        context: { readonly session?: Session } | undefined,
        next?: () => Promise<unknown>,
      ) => {
        clearSidechatPolicy(assembly, context)
        const result = typeof next === 'function' ? await next() : assembly
        clearSidechatPolicy(assembly, context)
        return result
      }) as never)
    }

    scope.effect(() => scope.systemPrompt.context({
      name: 'oh-my-task:context',
      order: 118,
      interpolate: false,
      text: ({ agent }) => {
        if (agent === undefined || !shouldExposeToAgent(agent)) return ''
        const isSide = deps.aiSessions.isTaskSideSession(agent.session.id)
        const lines: string[] = [
          isSide ? '## Task Follow-up Assistant (oh-my-task)' : '## Task Delegation Ledger (oh-my-task)',
          'Every unfinished tracked leaf task must specify a complete Follow-up Triad: concrete next action, current actor ("我自己" for Myself or a person name), and next follow-up date/time. When extracting tasks from meeting notes or chat, ask the user to fill missing triad fields or stage incomplete items with status="needs_clarification".',
          'Cite tasks using clickable `task://<taskId>` links. When drafting follow-up messages for Feishu/WeCom/DingTalk, present the draft and get explicit user confirmation before invoking any IM connector, then record the outreach via `task_checkin` with source="im_sent".',
        ]
        if (isSide) {
          try {
            const c = deps.service.getCounts()
            lines.push(
              `Current ledger snapshot: needs_clarification=${c.needsClarification}, overdue=${c.overdue}, due_today=${c.dueToday}, ball_in_my_court=${c.ballInMyCourt}, waiting_on_others=${c.waitingOnOthers}.`,
            )
          } catch (_unavailableCounts) {
            // Omit snapshot line if database is temporarily closed.
          }
        }
        return lines.join('\n')
      },
    }), 'oh-my-task: system prompt context')
  })

  return {
    syncAllAgents() {
      for (const agent of trackedAgents) {
        syncAgentVisibility(agent)
      }
    },
  }
}
