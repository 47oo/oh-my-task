import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { ZodError } from 'zod'
import {
  exportGenerateRequestSchema,
  peopleArchiveRequestSchema,
  peopleListRequestSchema,
  peopleMergeRequestSchema,
  peopleUpsertRequestSchema,
  projectsArchiveRequestSchema,
  projectsListRequestSchema,
  projectsUpsertRequestSchema,
  settingsUpdateRequestSchema,
  TASK_FETCH_ROUTES,
  TASK_RPC_CHANNEL,
  TASK_RPC_METHODS,
  tasksBatchUpdateRequestSchema,
  tasksCancelRequestSchema,
  tasksCheckinRequestSchema,
  tasksCompleteRequestSchema,
  tasksCreateRequestSchema,
  tasksDeleteRequestSchema,
  tasksDetailRequestSchema,
  tasksPromoteSubtaskRequestSchema,
  tasksQueryRequestSchema,
  tasksReopenRequestSchema,
  tasksUpdateRequestSchema,
  undoRevertRequestSchema,
  undoStatusRequestSchema,
  type PingResponse,
} from '../shared/protocol.ts'
import type { PersonId, ProjectId, TaskId, UndoEntryId } from '../shared/types.ts'
import { httpStatusForTaskError, TaskError } from './errors.ts'
import type { TaskEventBus } from './events-stream.ts'
import { generateTaskExport } from './exporter.ts'
import type { ReminderScheduler } from './reminder-scheduler.ts'
import type { TaskSettingsStore } from './settings-store.ts'
import type { TaskDomainService } from './task-service.ts'

export interface TaskAiSessionControllerLike {
  getOrCreateSession(): Promise<{ readonly sessionId: string }>
  createNewSession(): Promise<{ readonly sessionId: string }>
  triggerBriefing(todayDate?: string): Promise<{ readonly sessionId: string }>
}

export interface HostLifecycleGate {
  readonly isDisposed: () => boolean
  readonly runTracked: <T>(op: () => Promise<T>) => Promise<T>
}

export interface TaskHostTransportDeps {
  readonly pluginVersion: string
  readonly readyAt: number
  readonly service: TaskDomainService
  readonly settings: TaskSettingsStore
  readonly events: TaskEventBus
  readonly scheduler: ReminderScheduler
  readonly aiSessions: TaskAiSessionControllerLike
  readonly gate?: HostLifecycleGate
  readonly onSettingsChanged: (storageDirChanged: boolean) => Promise<void> | void
}

function errorToJsonResponse(error: unknown): Response {
  if (error instanceof TaskError) {
    return Response.json(
      { ok: false, error: { code: error.code, message: error.message, details: error.details } },
      { status: httpStatusForTaskError(error.code) },
    )
  }
  if (error instanceof ZodError) {
    return Response.json(
      {
        ok: false,
        error: {
          code: 'task/bad-request',
          message: error.issues.map(i => `${i.path.join('.') || 'payload'}: ${i.message}`).join('; '),
          details: { issues: error.issues },
        },
      },
      { status: 400 },
    )
  }
  const message = error instanceof Error ? error.message : 'Unexpected server error'
  const rawCode = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'task/internal'
  return Response.json(
    { ok: false, error: { code: rawCode, message, details: {} } },
    { status: 500 },
  )
}

/**
 * Register authenticated `/api/oh-my-task/*` Fetch routes and fallback `connection.rpc` channel.
 * @param ctx - Cordis Host context.
 * @param deps - Host services.
 */
export function registerTaskHostTransport(ctx: Context, deps: TaskHostTransportDeps): void {
  const { service, settings, events } = deps

  const dispatchRpc = async (method: string, rawPayload: unknown): Promise<unknown> => {
    const run = async (): Promise<unknown> => {
      if (deps.gate?.isDisposed()) {
        throw new TaskError('task/disposed', 'oh-my-task plugin is shutting down')
      }
      const payload = rawPayload ?? {}

    switch (method) {
      case TASK_RPC_METHODS.ping: {
        const res: PingResponse = {
          plugin: 'oh-my-task',
          version: deps.pluginVersion,
          readyAt: deps.readyAt,
          storagePath: service.getStoragePath(),
        }
        return res
      }

      case TASK_RPC_METHODS.settingsGet: {
        await settings.load()
        return settings.toRpcSnapshot()
      }

      case TASK_RPC_METHODS.settingsUpdate: {
        const input = settingsUpdateRequestSchema.parse(payload)
        const { storageDirChanged } = await settings.update(input)
        await deps.onSettingsChanged(storageDirChanged)
        events.emit({ type: 'settings/changed' })
        if (storageDirChanged) {
          events.emit({ type: 'tasks/changed', reason: 'storage_reopened', counts: service.getCounts() })
        }
        return settings.toRpcSnapshot()
      }

      case TASK_RPC_METHODS.countsGet:
        return service.getCounts()

      case TASK_RPC_METHODS.tasksQuery: {
        const input = tasksQueryRequestSchema.parse(payload)
        return service.queryTasks(input)
      }

      case TASK_RPC_METHODS.tasksDetail: {
        const input = tasksDetailRequestSchema.parse(payload)
        return service.getTaskDetail(input.taskId as TaskId)
      }

      case TASK_RPC_METHODS.tasksCreate: {
        const input = tasksCreateRequestSchema.parse(payload)
        const res = service.createTask(input)
        events.emit({ type: 'tasks/changed', reason: 'created', taskIds: [res.task.id], counts: res.counts })
        return res
      }

      case TASK_RPC_METHODS.tasksUpdate: {
        const input = tasksUpdateRequestSchema.parse(payload)
        const res = service.updateTask(input)
        events.emit({ type: 'tasks/changed', reason: 'updated', taskIds: [res.task.id], counts: res.counts })
        return res
      }

      case TASK_RPC_METHODS.tasksCheckin: {
        const input = tasksCheckinRequestSchema.parse(payload)
        const res = service.checkinTask(input)
        events.emit({ type: 'tasks/changed', reason: 'checkin', taskIds: [res.task.id], counts: res.counts })
        return res
      }

      case TASK_RPC_METHODS.tasksComplete: {
        const input = tasksCompleteRequestSchema.parse(payload)
        const res = service.completeTask(input)
        events.emit({ type: 'tasks/changed', reason: 'completed', taskIds: [res.task.id], counts: res.counts })
        return res
      }

      case TASK_RPC_METHODS.tasksCancel: {
        const input = tasksCancelRequestSchema.parse(payload)
        const res = service.cancelTask(input)
        events.emit({ type: 'tasks/changed', reason: 'cancelled', taskIds: [res.task.id], counts: res.counts })
        return res
      }

      case TASK_RPC_METHODS.tasksReopen: {
        const input = tasksReopenRequestSchema.parse(payload)
        const res = service.reopenTask(input)
        events.emit({ type: 'tasks/changed', reason: 'reopened', taskIds: [res.task.id], counts: res.counts })
        return res
      }

      case TASK_RPC_METHODS.tasksDelete: {
        const input = tasksDeleteRequestSchema.parse(payload)
        const res = service.deleteTask(input)
        events.emit({ type: 'tasks/changed', reason: 'deleted', taskIds: res.deletedTaskIds, counts: res.counts })
        return res
      }

      case TASK_RPC_METHODS.tasksPromoteSubtask: {
        const input = tasksPromoteSubtaskRequestSchema.parse(payload)
        const res = service.promoteSubtask(input.taskId as TaskId)
        events.emit({ type: 'tasks/changed', reason: 'promoted', taskIds: [res.task.id], counts: res.counts })
        return res
      }

      case TASK_RPC_METHODS.tasksBatchUpdate: {
        const input = tasksBatchUpdateRequestSchema.parse(payload)
        const res = service.batchUpdateTasks(input)
        events.emit({
          type: 'tasks/changed',
          reason: 'batch_updated',
          taskIds: res.updatedTasks.map(t => t.id),
          counts: res.counts,
        })
        return res
      }

      case TASK_RPC_METHODS.briefingGet:
        return service.getDailyBriefing()

      case TASK_RPC_METHODS.peopleList: {
        const input = peopleListRequestSchema.parse(payload)
        return service.listPeople(input.includeArchived ?? false)
      }

      case TASK_RPC_METHODS.peopleUpsert: {
        const input = peopleUpsertRequestSchema.parse(payload)
        const person = service.upsertPerson(input)
        events.emit({ type: 'people/changed', reason: 'upserted', personId: person.id })
        return person
      }

      case TASK_RPC_METHODS.peopleMerge: {
        const input = peopleMergeRequestSchema.parse(payload)
        const person = service.mergePeople(input.sourcePersonId as PersonId, input.targetPersonId as PersonId)
        events.emit({ type: 'people/changed', reason: 'merged', personId: person.id })
        events.emit({ type: 'tasks/changed', reason: 'people_merged', counts: service.getCounts() })
        return person
      }

      case TASK_RPC_METHODS.peopleArchive: {
        const input = peopleArchiveRequestSchema.parse(payload)
        const person = service.archivePerson(input.personId as PersonId, input.archived)
        events.emit({ type: 'people/changed', reason: 'archived', personId: person.id })
        return person
      }

      case TASK_RPC_METHODS.projectsList: {
        const input = projectsListRequestSchema.parse(payload)
        return service.listProjects(input.includeArchived ?? false)
      }

      case TASK_RPC_METHODS.projectsUpsert: {
        const input = projectsUpsertRequestSchema.parse(payload)
        const project = service.upsertProject(input)
        events.emit({ type: 'projects/changed', reason: 'upserted', projectId: project.id })
        return project
      }

      case TASK_RPC_METHODS.projectsArchive: {
        const input = projectsArchiveRequestSchema.parse(payload)
        const project = service.archiveProject(input.projectId as ProjectId, input.archived)
        events.emit({ type: 'projects/changed', reason: 'archived', projectId: project.id })
        return project
      }

      case TASK_RPC_METHODS.undoStatus: {
        const input = undoStatusRequestSchema.parse(payload)
        return service.getUndoStatus(input.undoId as UndoEntryId)
      }

      case TASK_RPC_METHODS.undoRevert: {
        const input = undoRevertRequestSchema.parse(payload)
        const res = service.revertUndo(input.undoId as UndoEntryId)
        events.emit({ type: 'tasks/changed', reason: 'undo_reverted', counts: res.counts })
        return res
      }

      case TASK_RPC_METHODS.undoList:
        return service.listUndoEntries(30)

      case TASK_RPC_METHODS.exportGenerate: {
        const input = exportGenerateRequestSchema.parse(payload)
        return generateTaskExport(service, input)
      }

      case TASK_RPC_METHODS.aiSessionGetOrCreate:
        return await deps.aiSessions.getOrCreateSession()

      case TASK_RPC_METHODS.aiSessionCreateNew:
        return await deps.aiSessions.createNewSession()

      case TASK_RPC_METHODS.aiSessionTriggerBriefing:
        return await deps.aiSessions.triggerBriefing()

      default:
        throw new TaskError('task/unknown-method', `Unknown RPC method "${method}"`, { method })
    }
    }
    return deps.gate !== undefined ? await deps.gate.runTracked(run) : await run()
  }

  // Fallback for minimal rpc-only test harnesses without `connection.fetch`.
  // Real DSH hosts always provide `connection.fetch`, which serves `/api/oh-my-task/rpc`
  // under `/api` without hitting DSH <=0.2.2's `owner.webServer` shadow-inject bug in `rpc.handle`.
  ctx.inject(['connection', 'webServer'], (scope) => {
    if (scope.connection.fetch !== undefined || scope.connection.rpc === undefined) return
    scope.effect(() => scope.connection.rpc.handle(
      TASK_RPC_CHANNEL,
      async (method, payload, _signal, peer) => {
        if (peer.principal.kind !== 'owner') {
          return {
            ok: false,
            error: {
              code: 'task/approval-denied',
              message: 'Only owner sessions may access oh-my-task RPC',
              details: {},
            },
          }
        }
        try {
          const value = await dispatchRpc(method, payload)
          return { ok: true, value }
        } catch (error: unknown) {
          if (error instanceof TaskError) {
            return {
              ok: false,
              error: { code: error.code, message: error.message, details: error.details },
            }
          }
          if (error instanceof ZodError) {
            return {
              ok: false,
              error: {
                code: 'task/bad-request',
                message: error.issues.map(i => `${i.path.join('.') || 'payload'}: ${i.message}`).join('; '),
                details: {},
              },
            }
          }
          return {
            ok: false,
            error: {
              code: 'task/bad-request',
              message: error instanceof Error ? error.message : 'Unexpected server error',
              details: {},
            },
          }
        }
      },
    ), 'oh-my-task: fallback rpc handler')
  })

  ctx.inject(['connection'], (scope) => {
    if (scope.connection.fetch === undefined) return

    scope.effect(() => scope.connection.fetch.register({
      path: TASK_FETCH_ROUTES.rpc,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
        if (mediaType !== 'application/json') {
          return Response.json(
            { ok: false, error: { code: 'task/bad-request', message: 'Content-Type must be application/json', details: {} } },
            { status: 415 },
          )
        }
        let body: { readonly method?: unknown; readonly payload?: unknown }
        try {
          body = await request.json() as { readonly method?: unknown; readonly payload?: unknown }
        } catch (_invalidJson) {
          return Response.json(
            { ok: false, error: { code: 'task/bad-request', message: 'Invalid JSON request body', details: {} } },
            { status: 400 },
          )
        }
        if (typeof body?.method !== 'string' || body.method.trim() === '') {
          return Response.json(
            { ok: false, error: { code: 'task/bad-request', message: 'Missing RPC method', details: {} } },
            { status: 400 },
          )
        }
        try {
          const value = await dispatchRpc(body.method, body.payload)
          return Response.json({ ok: true, value }, { status: 200 })
        } catch (error: unknown) {
          return errorToJsonResponse(error)
        }
      },
    }), 'oh-my-task: fetch rpc route')

    scope.effect(() => scope.connection.fetch.register({
      path: TASK_FETCH_ROUTES.events,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => events.createResponse(request.signal),
    }), 'oh-my-task: fetch sse route')

    scope.effect(() => scope.connection.fetch.register({
      path: TASK_FETCH_ROUTES.export,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const run = async () => {
          if (deps.gate?.isDisposed()) {
            throw new TaskError('task/disposed', 'oh-my-task plugin is shutting down')
          }
          const url = new URL(request.url)
          const rawFormat = url.searchParams.get('format') === 'json' ? 'json' : 'markdown'
          const includeArchive = url.searchParams.get('includeArchive') === '1' || url.searchParams.get('includeArchive') === 'true'
          const exported = generateTaskExport(service, { format: rawFormat, includeArchive })
          const headers = new Headers({
            'content-type': exported.mimeType,
            'content-disposition': `attachment; filename="${exported.filename}"`,
            'cache-control': 'no-store',
          })
          if (request.method === 'HEAD') {
            return new Response(null, { status: 200, headers })
          }
          return new Response(exported.content, { status: 200, headers })
        }
        try {
          return deps.gate !== undefined ? await deps.gate.runTracked(run) : await run()
        } catch (error: unknown) {
          return errorToJsonResponse(error)
        }
      },
    }), 'oh-my-task: fetch export route')
  })
}
