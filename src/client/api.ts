import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import {
  aiSessionResponseSchema,
  pingResponseSchema,
  TASK_FETCH_ROUTES,
  TASK_RPC_METHODS,
  taskSettingsSnapshotSchema,
  type AiSessionResponse,
  type DailyBriefingData,
  type ExportGenerateResponse,
  type PersonRecord,
  type PersonSummary,
  type PingResponse,
  type ProjectRecord,
  type ProjectSummary,
  type TaskBatchUpdateResponse,
  type TaskCounts,
  type TaskDeleteResponse,
  type TaskDetailView,
  type TaskMutationResponse,
  type TasksCheckinRequest,
  type TasksCreateRequest,
  type TaskSettingsSnapshot,
  type TasksQueryRequest,
  type TasksQueryResponse,
  type TasksUpdateRequest,
  type UndoRevertResponse,
  type UndoStatusResponse,
} from '../shared/protocol.ts'
import type { ImChannel, PersonId, ProjectId, TaskId, TaskStreamEvent, UndoEntryId } from '../shared/types.ts'

/** Structured client-side RPC failure preserving Host error code and details. */
export class TaskClientError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'TaskClientError'
    this.code = code
    this.details = details
  }
}

interface RpcEnvelopeResponse {
  readonly ok?: unknown
  readonly value?: unknown
  readonly error?: {
    readonly code?: unknown
    readonly message?: unknown
    readonly details?: unknown
  }
}

function resolveFetchRoute(path: string): string {
  const relative = path.startsWith('/') ? path.slice(1) : path
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI.length > 0) {
    try {
      return new URL(relative, document.baseURI).toString()
    } catch (_invalidBaseUri) {
      // Fall back to the leading-slash path when DOM shims provide a blank baseURI.
    }
  }
  return path
}

/**
 * Type-safe client wrapper over authenticated `/api/oh-my-task/*` Fetch and SSE routes.
 */
export class TaskClientApi {
  constructor(_connection?: Pick<ConnectionHandle, 'rpc'>) {}

  async call<T>(method: string, payload: unknown = {}, signal?: AbortSignal): Promise<T> {
    const response = await fetch(resolveFetchRoute(TASK_FETCH_ROUTES.rpc), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ method, payload }),
      ...(signal !== undefined ? { signal } : {}),
    })

    let body: RpcEnvelopeResponse | undefined
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (mediaType === 'application/json') {
      try {
        body = await response.json() as RpcEnvelopeResponse
      } catch (_invalidJson) {
        // Handled below via HTTP status or invalid-response check.
      }
    }

    signal?.throwIfAborted()

    if (body !== undefined && body.ok === false && typeof body.error?.code === 'string' && typeof body.error.message === 'string') {
      throw new TaskClientError(
        body.error.code,
        body.error.message,
        (typeof body.error.details === 'object' && body.error.details !== null ? body.error.details : {}) as Record<string, unknown>,
      )
    }

    if (!response.ok) {
      throw new TaskClientError(
        'task/transport-error',
        `transport failure for ${TASK_FETCH_ROUTES.rpc}/${method}: HTTP ${response.status}`,
        { status: response.status, method },
      )
    }
    if (body === undefined || body.ok !== true) {
      throw new TaskClientError(
        'task/invalid-response',
        `invalid RPC response for ${method}`,
        { method },
      )
    }
    return body.value as T
  }

  async ping(signal?: AbortSignal): Promise<PingResponse> {
    return pingResponseSchema.parse(await this.call(TASK_RPC_METHODS.ping, {}, signal))
  }

  async getSettings(signal?: AbortSignal): Promise<TaskSettingsSnapshot> {
    return taskSettingsSnapshotSchema.parse(await this.call(TASK_RPC_METHODS.settingsGet, {}, signal))
  }

  async updateSettings(
    patch: {
      storageDir?: string | null
      mainChatToolsEnabled?: boolean
      dailyReminderEnabled?: boolean
      dailyReminderTime?: string
      dailyAiBriefingEnabled?: boolean
      dailyAiBriefingTime?: string
      reminderPollSeconds?: number
    },
    signal?: AbortSignal,
  ): Promise<TaskSettingsSnapshot> {
    return taskSettingsSnapshotSchema.parse(await this.call(TASK_RPC_METHODS.settingsUpdate, patch, signal))
  }

  getCounts(signal?: AbortSignal): Promise<TaskCounts> {
    return this.call(TASK_RPC_METHODS.countsGet, {}, signal)
  }

  queryTasks(req: Partial<TasksQueryRequest> = {}, signal?: AbortSignal): Promise<TasksQueryResponse> {
    return this.call(TASK_RPC_METHODS.tasksQuery, req, signal)
  }

  getTaskDetail(taskId: TaskId, signal?: AbortSignal): Promise<TaskDetailView> {
    return this.call(TASK_RPC_METHODS.tasksDetail, { taskId }, signal)
  }

  createTask(req: TasksCreateRequest, signal?: AbortSignal): Promise<TaskMutationResponse> {
    return this.call(TASK_RPC_METHODS.tasksCreate, req, signal)
  }

  updateTask(req: TasksUpdateRequest, signal?: AbortSignal): Promise<TaskMutationResponse> {
    return this.call(TASK_RPC_METHODS.tasksUpdate, req, signal)
  }

  checkinTask(req: TasksCheckinRequest, signal?: AbortSignal): Promise<TaskMutationResponse> {
    return this.call(TASK_RPC_METHODS.tasksCheckin, req, signal)
  }

  completeTask(
    req: {
      taskId: TaskId
      summary?: string
      parentResolution?: TasksCheckinRequest['parentResolution']
    },
    signal?: AbortSignal,
  ): Promise<TaskMutationResponse> {
    return this.call(TASK_RPC_METHODS.tasksComplete, req, signal)
  }

  cancelTask(
    req: {
      taskId: TaskId
      summary?: string
      parentResolution?: TasksCheckinRequest['parentResolution']
    },
    signal?: AbortSignal,
  ): Promise<TaskMutationResponse> {
    return this.call(TASK_RPC_METHODS.tasksCancel, req, signal)
  }

  reopenTask(
    req: {
      taskId: TaskId
      status?: 'needs_clarification' | 'tracking' | 'blocked' | 'on_hold'
      nextAction?: string | null
      actorId?: PersonId | null
      actorName?: string
      followUp?: TasksCreateRequest['followUp']
      summary?: string
    },
    signal?: AbortSignal,
  ): Promise<TaskMutationResponse> {
    return this.call(TASK_RPC_METHODS.tasksReopen, req, signal)
  }

  deleteTask(
    req: { taskId: TaskId; subtaskStrategy?: 'cascade' | 'promote' },
    signal?: AbortSignal,
  ): Promise<TaskDeleteResponse> {
    return this.call(TASK_RPC_METHODS.tasksDelete, req, signal)
  }

  promoteSubtask(taskId: TaskId, signal?: AbortSignal): Promise<TaskMutationResponse> {
    return this.call(TASK_RPC_METHODS.tasksPromoteSubtask, { taskId }, signal)
  }

  batchUpdateTasks(
    req: {
      taskIds: readonly TaskId[]
      status?: 'tracking' | 'blocked' | 'on_hold' | 'completed' | 'cancelled'
      followUp?: TasksCreateRequest['followUp']
      actorId?: PersonId
      actorName?: string
      summary?: string
    },
    signal?: AbortSignal,
  ): Promise<TaskBatchUpdateResponse> {
    return this.call(TASK_RPC_METHODS.tasksBatchUpdate, req, signal)
  }

  getDailyBriefing(signal?: AbortSignal): Promise<DailyBriefingData> {
    return this.call(TASK_RPC_METHODS.briefingGet, {}, signal)
  }

  listPeople(includeArchived = false, signal?: AbortSignal): Promise<PersonSummary[]> {
    return this.call(TASK_RPC_METHODS.peopleList, { includeArchived }, signal)
  }

  upsertPerson(
    req: {
      personId?: PersonId
      name: string
      aliases?: string[]
      team?: string
      role?: string
      imChannel?: ImChannel | null
      imHandle?: string
      notes?: string
    },
    signal?: AbortSignal,
  ): Promise<PersonRecord> {
    return this.call(TASK_RPC_METHODS.peopleUpsert, req, signal)
  }

  mergePeople(sourcePersonId: PersonId, targetPersonId: PersonId, signal?: AbortSignal): Promise<PersonRecord> {
    return this.call(TASK_RPC_METHODS.peopleMerge, { sourcePersonId, targetPersonId }, signal)
  }

  archivePerson(personId: PersonId, archived: boolean, signal?: AbortSignal): Promise<PersonRecord> {
    return this.call(TASK_RPC_METHODS.peopleArchive, { personId, archived }, signal)
  }

  listProjects(includeArchived = false, signal?: AbortSignal): Promise<ProjectSummary[]> {
    return this.call(TASK_RPC_METHODS.projectsList, { includeArchived }, signal)
  }

  upsertProject(
    req: { projectId?: ProjectId; name: string; description?: string; color?: string },
    signal?: AbortSignal,
  ): Promise<ProjectRecord> {
    return this.call(TASK_RPC_METHODS.projectsUpsert, req, signal)
  }

  archiveProject(projectId: ProjectId, archived: boolean, signal?: AbortSignal): Promise<ProjectRecord> {
    return this.call(TASK_RPC_METHODS.projectsArchive, { projectId, archived }, signal)
  }

  getUndoStatus(undoId: UndoEntryId, signal?: AbortSignal): Promise<UndoStatusResponse> {
    return this.call(TASK_RPC_METHODS.undoStatus, { undoId }, signal)
  }

  revertUndo(undoId: UndoEntryId, signal?: AbortSignal): Promise<UndoRevertResponse> {
    return this.call(TASK_RPC_METHODS.undoRevert, { undoId }, signal)
  }

  generateExport(format: 'markdown' | 'json', includeArchive = false, signal?: AbortSignal): Promise<ExportGenerateResponse> {
    return this.call(TASK_RPC_METHODS.exportGenerate, { format, includeArchive }, signal)
  }

  async getOrCreateAiSession(signal?: AbortSignal): Promise<AiSessionResponse> {
    return aiSessionResponseSchema.parse(await this.call(TASK_RPC_METHODS.aiSessionGetOrCreate, {}, signal))
  }

  async createNewAiSession(signal?: AbortSignal): Promise<AiSessionResponse> {
    return aiSessionResponseSchema.parse(await this.call(TASK_RPC_METHODS.aiSessionCreateNew, {}, signal))
  }

  async triggerAiBriefing(signal?: AbortSignal): Promise<AiSessionResponse> {
    return aiSessionResponseSchema.parse(await this.call(TASK_RPC_METHODS.aiSessionTriggerBriefing, {}, signal))
  }

  /**
   * Subscribe to the authenticated SSE event stream with automatic exponential backoff reconnect.
   * @param onEvent - Event callback.
   * @returns Disposer closing the active stream.
   */
  subscribeEvents(onEvent: (event: TaskStreamEvent) => void): () => void {
    let disposed = false
    let controller: AbortController | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let attempt = 0

    const connect = () => {
      if (disposed) return
      controller = new AbortController()
      void (async () => {
        try {
          const res = await fetch(resolveFetchRoute(TASK_FETCH_ROUTES.events), {
            method: 'GET',
            credentials: 'same-origin',
            headers: { accept: 'text/event-stream' },
            signal: controller.signal,
          })
          if (!res.ok || res.body === null) {
            throw new TaskClientError('task/sse-error', `SSE HTTP ${res.status}`, { status: res.status })
          }
          attempt = 0
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          while (!disposed) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let idx = buffer.indexOf('\n\n')
            while (idx >= 0) {
              const block = buffer.slice(0, idx)
              buffer = buffer.slice(idx + 2)
              for (const line of block.split('\n')) {
                if (!line.startsWith('data:')) continue
                const raw = line.slice(5).trim()
                if (raw === '') continue
                try {
                  onEvent(JSON.parse(raw) as TaskStreamEvent)
                } catch (_malformedEvent) {
                  // Ignore malformed SSE lines so the stream remains live.
                }
              }
              idx = buffer.indexOf('\n\n')
            }
          }
        } catch (_streamEnded) {
          // Reconnect with bounded backoff while not disposed.
        }
        if (!disposed) {
          const delay = Math.min(15_000, 1000 * Math.pow(2, Math.min(attempt, 4)))
          attempt += 1
          retryTimer = setTimeout(connect, delay)
        }
      })()
    }

    connect()

    return () => {
      disposed = true
      if (retryTimer !== undefined) clearTimeout(retryTimer)
      controller?.abort()
    }
  }
}
