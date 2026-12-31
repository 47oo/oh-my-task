import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite'
import { buildFollowUpTime } from '../shared/time.ts'
import {
  SELF_PERSON_ID,
  type CheckinId,
  type CheckinRecord,
  type CheckinSnapshot,
  type CheckinSource,
  type ContextLink,
  type FollowUpTime,
  type ImChannel,
  type PersonId,
  type PersonRecord,
  type ProjectId,
  type ProjectRecord,
  type RecurrenceKind,
  type SourceChannel,
  type TaskId,
  type TaskPriority,
  type TaskRecord,
  type TaskStatus,
  type TaskUndoEntrySummary,
  type UndoEntryId,
} from '../shared/types.ts'
import { TaskError } from './errors.ts'

export const SQLITE_FILENAME = 'tasks.sqlite'
export const SCHEMA_VERSION = 1
const MAX_UNDO_ENTRIES = 200

export interface UndoTaskSnapshot {
  readonly existed: boolean
  readonly task: TaskRecord | null
  readonly checkins: readonly CheckinRecord[]
}

export interface StoredUndoPayload {
  readonly tasks: readonly UndoTaskSnapshot[]
  readonly createdTaskIds: readonly TaskId[]
}

export interface StoredUndoRow extends TaskUndoEntrySummary {
  readonly payload: StoredUndoPayload
}

type SqlRow = Record<string, SQLOutputValue>

function strCol(row: SqlRow, key: string, fallback = ''): string {
  const val = row[key]
  return typeof val === 'string' ? val : fallback
}

function nullableStrCol(row: SqlRow, key: string): string | null {
  const val = row[key]
  return typeof val === 'string' ? val : null
}

function numCol(row: SqlRow, key: string, fallback = 0): number {
  const val = row[key]
  return typeof val === 'number' ? val : fallback
}

function nullableNumCol(row: SqlRow, key: string): number | null {
  const val = row[key]
  return typeof val === 'number' ? val : null
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T
  } catch (_malformedColumn) {
    // Recover defensively from manually edited JSON text columns.
    return fallback
  }
}

function decodeFollowUp(row: SqlRow): FollowUpTime | null {
  const kind = nullableStrCol(row, 'follow_up_kind')
  const date = nullableStrCol(row, 'follow_up_date')
  const time = nullableStrCol(row, 'follow_up_time')
  const at = nullableNumCol(row, 'follow_up_at')
  if (kind === 'date' && date !== null) {
    return buildFollowUpTime({ kind: 'date', date })
  }
  if (kind === 'datetime' && date !== null && time !== null) {
    return buildFollowUpTime({
      kind: 'datetime',
      date,
      time,
      at: at ?? undefined,
    })
  }
  return null
}

function decodeProject(row: SqlRow): ProjectRecord {
  return {
    id: strCol(row, 'id') as ProjectId,
    name: strCol(row, 'name'),
    description: strCol(row, 'description'),
    color: strCol(row, 'color', '#2563EB'),
    archived: numCol(row, 'archived') !== 0,
    createdAt: numCol(row, 'created_at'),
    updatedAt: numCol(row, 'updated_at'),
  }
}

function decodePerson(row: SqlRow): PersonRecord {
  const imChannelRaw = nullableStrCol(row, 'im_channel')
  return {
    id: strCol(row, 'id') as PersonId,
    isSelf: numCol(row, 'is_self') !== 0,
    name: strCol(row, 'name'),
    aliases: safeJsonParse<string[]>(strCol(row, 'aliases_json', '[]'), []),
    team: strCol(row, 'team'),
    role: strCol(row, 'role'),
    imChannel: imChannelRaw !== null ? (imChannelRaw as ImChannel) : null,
    imHandle: strCol(row, 'im_handle'),
    notes: strCol(row, 'notes'),
    archived: numCol(row, 'archived') !== 0,
    createdAt: numCol(row, 'created_at'),
    updatedAt: numCol(row, 'updated_at'),
  }
}

function decodeTask(row: SqlRow): TaskRecord {
  const projectId = nullableStrCol(row, 'project_id')
  const parentId = nullableStrCol(row, 'parent_id')
  const actorId = nullableStrCol(row, 'actor_id')
  const ownerId = nullableStrCol(row, 'owner_id')
  return {
    id: strCol(row, 'id') as TaskId,
    projectId: projectId !== null ? (projectId as ProjectId) : null,
    parentId: parentId !== null ? (parentId as TaskId) : null,
    title: strCol(row, 'title'),
    description: strCol(row, 'description'),
    status: strCol(row, 'status', 'needs_clarification') as TaskStatus,
    nextAction: nullableStrCol(row, 'next_action'),
    actorId: actorId !== null ? (actorId as PersonId) : null,
    followUp: decodeFollowUp(row),
    ownerId: ownerId !== null ? (ownerId as PersonId) : null,
    deadlineDate: nullableStrCol(row, 'deadline_date'),
    priority: strCol(row, 'priority', 'p2') as TaskPriority,
    tags: safeJsonParse<string[]>(strCol(row, 'tags_json', '[]'), []),
    sourceChannel: strCol(row, 'source_channel', 'manual') as SourceChannel,
    delegatedAt: numCol(row, 'delegated_at'),
    links: safeJsonParse<ContextLink[]>(strCol(row, 'links_json', '[]'), []),
    recurrenceKind: strCol(row, 'recurrence_kind', 'none') as RecurrenceKind,
    recurrenceSeriesId: nullableStrCol(row, 'recurrence_series_id'),
    createdAt: numCol(row, 'created_at'),
    updatedAt: numCol(row, 'updated_at'),
    completedAt: nullableNumCol(row, 'completed_at'),
    cancelledAt: nullableNumCol(row, 'cancelled_at'),
  }
}

function decodeCheckin(row: SqlRow): CheckinRecord {
  const emptySnap: CheckinSnapshot = {
    status: 'needs_clarification',
    nextAction: null,
    actorId: null,
    actorName: null,
    followUp: null,
  }
  return {
    id: strCol(row, 'id') as CheckinId,
    taskId: strCol(row, 'task_id') as TaskId,
    createdAt: numCol(row, 'created_at'),
    summary: strCol(row, 'summary'),
    source: strCol(row, 'source', 'manual') as CheckinSource,
    before: safeJsonParse<CheckinSnapshot>(strCol(row, 'before_snapshot_json', '{}'), emptySnap),
    after: safeJsonParse<CheckinSnapshot>(strCol(row, 'after_snapshot_json', '{}'), emptySnap),
  }
}

function decodeUndo(row: SqlRow): StoredUndoRow {
  return {
    undoId: strCol(row, 'id') as UndoEntryId,
    op: strCol(row, 'op'),
    summary: strCol(row, 'summary'),
    taskIds: safeJsonParse<TaskId[]>(strCol(row, 'task_ids_json', '[]'), []),
    createdAt: numCol(row, 'created_at'),
    revertedAt: nullableNumCol(row, 'reverted_at'),
    payload: safeJsonParse<StoredUndoPayload>(strCol(row, 'before_state_json', '{}'), { tasks: [], createdTaskIds: [] }),
  }
}

/**
 * Node built-in `node:sqlite` storage engine for `oh-my-task` (ADR-0002).
 * Supports configurable storage directories, monotonic schema migrations, and atomic transactions.
 */
export class TaskSqliteStore {
  private db: DatabaseSync | null = null
  private currentDir: string
  private currentPath: string
  private inTransaction = false
  private disposed = false

  constructor(storageDir: string) {
    this.currentDir = storageDir
    this.currentPath = join(storageDir, SQLITE_FILENAME)
  }

  /**
   * Return the active database file path.
   * @returns Absolute path to `tasks.sqlite`.
   */
  getFilePath(): string {
    return this.currentPath
  }

  /**
   * Return the active storage directory.
   * @returns Absolute directory path.
   */
  getStorageDir(): string {
    return this.currentDir
  }

  /**
   * Open (and migrate if needed) the SQLite database lazily.
   * Rejects once {@link dispose} has permanently closed the store so post-teardown callers
   * cannot reopen and leak a fresh database handle.
   * @returns Active `DatabaseSync` handle.
   */
  open(): DatabaseSync {
    if (this.disposed) {
      throw new TaskError('task/disposed', 'Task SQLite storage has been disposed')
    }
    if (this.db !== null) return this.db
    try {
      mkdirSync(this.currentDir, { recursive: true })
      const db = new DatabaseSync(this.currentPath)
      db.exec('PRAGMA foreign_keys = ON;')
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec('PRAGMA busy_timeout = 5000;')
      this.migrate(db)
      this.db = db
      return db
    } catch (error: unknown) {
      if (error instanceof TaskError) throw error
      throw new TaskError(
        'task/storage-error',
        `Failed to open SQLite database at ${this.currentPath}: ${error instanceof Error ? error.message : String(error)}`,
        { path: this.currentPath },
        { cause: error },
      )
    }
  }

  /**
   * Switch storage directory live without leaving the old SQLite handle open.
   * @param nextStorageDir - New absolute storage directory.
   */
  reopenAt(nextStorageDir: string): void {
    if (this.disposed) {
      throw new TaskError('task/disposed', 'Task SQLite storage has been disposed')
    }
    if (nextStorageDir === this.currentDir && this.db !== null) return
    this.closeHandle()
    this.currentDir = nextStorageDir
    this.currentPath = join(nextStorageDir, SQLITE_FILENAME)
    this.open()
  }

  /**
   * Permanently close the SQLite handle during Host teardown and reject future opens.
   */
  dispose(): void {
    this.disposed = true
    this.closeHandle()
  }

  /**
   * Close the active SQLite handle (alias for {@link dispose} in tests and teardown).
   */
  close(): void {
    this.dispose()
  }

  private closeHandle(): void {
    if (this.db === null) return
    try {
      this.db.close()
    } finally {
      this.db = null
      this.inTransaction = false
    }
  }

  /**
   * Execute `fn` inside an atomic SQLite `BEGIN IMMEDIATE` transaction (re-entrant safe).
   * @param fn - Synchronous database work.
   * @returns Return value of `fn`.
   */
  transaction<T>(fn: () => T): T {
    const db = this.open()
    if (this.inTransaction) {
      return fn()
    }
    this.inTransaction = true
    db.exec('BEGIN IMMEDIATE;')
    try {
      const result = fn()
      db.exec('COMMIT;')
      return result
    } catch (error: unknown) {
      try {
        db.exec('ROLLBACK;')
      } catch (_rollbackFailed) {
        // SQLite may have already auto-rolled back on a constraint or I/O abort.
      }
      throw error
    } finally {
      this.inTransaction = false
    }
  }

  // --- Projects ---

  listProjects(includeArchived = false): ProjectRecord[] {
    const db = this.open()
    const sql = includeArchived
      ? 'SELECT * FROM projects ORDER BY archived ASC, name COLLATE NOCASE ASC'
      : 'SELECT * FROM projects WHERE archived = 0 ORDER BY name COLLATE NOCASE ASC'
    const rows = db.prepare(sql).all()
    return rows.map(decodeProject)
  }

  getProject(id: ProjectId): ProjectRecord | null {
    const db = this.open()
    const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id)
    return row !== undefined ? decodeProject(row) : null
  }

  findProjectByName(name: string): ProjectRecord | null {
    const db = this.open()
    const row = db.prepare('SELECT * FROM projects WHERE lower(name) = lower(?) LIMIT 1').get(name.trim())
    return row !== undefined ? decodeProject(row) : null
  }

  saveProject(project: ProjectRecord): void {
    const db = this.open()
    db.prepare(`
      INSERT INTO projects (id, name, description, color, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        color = excluded.color,
        archived = excluded.archived,
        updated_at = excluded.updated_at
    `).run(
      project.id,
      project.name,
      project.description,
      project.color,
      project.archived ? 1 : 0,
      project.createdAt,
      project.updatedAt,
    )
  }

  // --- People ---

  listPeople(includeArchived = false): PersonRecord[] {
    const db = this.open()
    const sql = includeArchived
      ? 'SELECT * FROM people ORDER BY is_self DESC, archived ASC, name COLLATE NOCASE ASC'
      : 'SELECT * FROM people WHERE archived = 0 ORDER BY is_self DESC, name COLLATE NOCASE ASC'
    const rows = db.prepare(sql).all()
    return rows.map(decodePerson)
  }

  getPerson(id: PersonId): PersonRecord | null {
    const db = this.open()
    const row = db.prepare('SELECT * FROM people WHERE id = ?').get(id)
    return row !== undefined ? decodePerson(row) : null
  }

  savePerson(person: PersonRecord): void {
    const db = this.open()
    db.prepare(`
      INSERT INTO people (id, is_self, name, aliases_json, team, role, im_channel, im_handle, notes, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        aliases_json = excluded.aliases_json,
        team = excluded.team,
        role = excluded.role,
        im_channel = excluded.im_channel,
        im_handle = excluded.im_handle,
        notes = excluded.notes,
        archived = excluded.archived,
        updated_at = excluded.updated_at
    `).run(
      person.id,
      person.isSelf ? 1 : 0,
      person.name,
      JSON.stringify(person.aliases),
      person.team,
      person.role,
      person.imChannel,
      person.imHandle,
      person.notes,
      person.archived ? 1 : 0,
      person.createdAt,
      person.updatedAt,
    )
  }

  reassignAndDeletePerson(sourceId: PersonId, targetId: PersonId, updatedAt: number): void {
    const db = this.open()
    db.prepare('UPDATE tasks SET actor_id = ?, updated_at = ? WHERE actor_id = ?').run(targetId, updatedAt, sourceId)
    db.prepare('UPDATE tasks SET owner_id = ?, updated_at = ? WHERE owner_id = ?').run(targetId, updatedAt, sourceId)
    db.prepare('DELETE FROM people WHERE id = ? AND is_self = 0').run(sourceId)
  }

  // --- Tasks ---

  listAllTasks(): TaskRecord[] {
    const db = this.open()
    const rows = db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all()
    return rows.map(decodeTask)
  }

  getTask(id: TaskId): TaskRecord | null {
    const db = this.open()
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)
    return row !== undefined ? decodeTask(row) : null
  }

  listSubtasks(parentId: TaskId): TaskRecord[] {
    const db = this.open()
    const rows = db.prepare('SELECT * FROM tasks WHERE parent_id = ? ORDER BY created_at ASC').all(parentId)
    return rows.map(decodeTask)
  }

  saveTask(task: TaskRecord): void {
    const db = this.open()
    const followUpKind = task.followUp?.kind ?? null
    const followUpDate = task.followUp?.date ?? null
    const followUpTime = task.followUp?.kind === 'datetime' ? task.followUp.time : null
    const followUpAt = task.followUp?.kind === 'datetime' ? task.followUp.at : null

    const params: SQLInputValue[] = [
      task.id,
      task.projectId,
      task.parentId,
      task.title,
      task.description,
      task.status,
      task.nextAction,
      task.actorId,
      followUpKind,
      followUpDate,
      followUpTime,
      followUpAt,
      task.ownerId,
      task.deadlineDate,
      task.priority,
      JSON.stringify(task.tags),
      task.sourceChannel,
      task.delegatedAt,
      JSON.stringify(task.links),
      task.recurrenceKind,
      task.recurrenceSeriesId,
      task.createdAt,
      task.updatedAt,
      task.completedAt,
      task.cancelledAt,
    ]

    db.prepare(`
      INSERT INTO tasks (
        id, project_id, parent_id, title, description, status,
        next_action, actor_id, follow_up_kind, follow_up_date, follow_up_time, follow_up_at,
        owner_id, deadline_date, priority, tags_json, source_channel, delegated_at,
        links_json, recurrence_kind, recurrence_series_id,
        created_at, updated_at, completed_at, cancelled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        parent_id = excluded.parent_id,
        title = excluded.title,
        description = excluded.description,
        status = excluded.status,
        next_action = excluded.next_action,
        actor_id = excluded.actor_id,
        follow_up_kind = excluded.follow_up_kind,
        follow_up_date = excluded.follow_up_date,
        follow_up_time = excluded.follow_up_time,
        follow_up_at = excluded.follow_up_at,
        owner_id = excluded.owner_id,
        deadline_date = excluded.deadline_date,
        priority = excluded.priority,
        tags_json = excluded.tags_json,
        source_channel = excluded.source_channel,
        delegated_at = excluded.delegated_at,
        links_json = excluded.links_json,
        recurrence_kind = excluded.recurrence_kind,
        recurrence_series_id = excluded.recurrence_series_id,
        updated_at = excluded.updated_at,
        completed_at = excluded.completed_at,
        cancelled_at = excluded.cancelled_at
    `).run(...params)
  }

  deleteTask(id: TaskId): void {
    const db = this.open()
    db.prepare('DELETE FROM checkins WHERE task_id = ?').run(id)
    db.prepare('DELETE FROM tasks WHERE id = ?').run(id)
  }

  // --- Checkins ---

  listCheckinsForTask(taskId: TaskId): CheckinRecord[] {
    const db = this.open()
    const rows = db.prepare(
      'SELECT * FROM checkins WHERE task_id = ? ORDER BY created_at DESC, rowid DESC',
    ).all(taskId)
    return rows.map(decodeCheckin)
  }

  listAllCheckins(): CheckinRecord[] {
    const db = this.open()
    const rows = db.prepare(
      'SELECT * FROM checkins ORDER BY created_at DESC, rowid DESC',
    ).all()
    return rows.map(decodeCheckin)
  }

  insertCheckin(checkin: CheckinRecord): void {
    const db = this.open()
    db.prepare(`
      INSERT INTO checkins (id, task_id, created_at, summary, source, before_snapshot_json, after_snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      checkin.id,
      checkin.taskId,
      checkin.createdAt,
      checkin.summary,
      checkin.source,
      JSON.stringify(checkin.before),
      JSON.stringify(checkin.after),
    )
  }

  replaceCheckinsForTask(taskId: TaskId, checkins: readonly CheckinRecord[]): void {
    const db = this.open()
    db.prepare('DELETE FROM checkins WHERE task_id = ?').run(taskId)
    for (const c of checkins) {
      this.insertCheckin(c)
    }
  }

  // --- Undo entries ---

  insertUndoEntry(entry: StoredUndoRow): void {
    const db = this.open()
    db.prepare(`
      INSERT INTO undo_entries (id, op, summary, task_ids_json, before_state_json, created_at, reverted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.undoId,
      entry.op,
      entry.summary,
      JSON.stringify(entry.taskIds),
      JSON.stringify(entry.payload),
      entry.createdAt,
      entry.revertedAt,
    )
    db.prepare(`
      DELETE FROM undo_entries
      WHERE id NOT IN (
        SELECT id FROM undo_entries ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
    `).run(MAX_UNDO_ENTRIES)
  }

  getUndoEntry(id: UndoEntryId): StoredUndoRow | null {
    const db = this.open()
    const row = db.prepare('SELECT * FROM undo_entries WHERE id = ?').get(id)
    return row !== undefined ? decodeUndo(row) : null
  }

  listUndoEntries(limit = 30): TaskUndoEntrySummary[] {
    const db = this.open()
    const rows = db.prepare(
      'SELECT * FROM undo_entries ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(limit)
    return rows.map((row) => {
      const decoded = decodeUndo(row)
      return {
        undoId: decoded.undoId,
        op: decoded.op,
        summary: decoded.summary,
        taskIds: decoded.taskIds,
        createdAt: decoded.createdAt,
        revertedAt: decoded.revertedAt,
      }
    })
  }

  markUndoReverted(id: UndoEntryId, revertedAt: number): void {
    const db = this.open()
    db.prepare('UPDATE undo_entries SET reverted_at = ? WHERE id = ?').run(revertedAt, id)
  }

  // --- Reminder dedup marks ---

  hasReminderMark(markKey: string): boolean {
    const db = this.open()
    const row = db.prepare('SELECT mark_key FROM reminder_marks WHERE mark_key = ?').get(markKey)
    return row !== undefined
  }

  setReminderMark(markKey: string, firedAt: number): void {
    const db = this.open()
    db.prepare(`
      INSERT INTO reminder_marks (mark_key, fired_at) VALUES (?, ?)
      ON CONFLICT(mark_key) DO UPDATE SET fired_at = excluded.fired_at
    `).run(markKey, firedAt)
    db.prepare('DELETE FROM reminder_marks WHERE fired_at < ?').run(firedAt - 90 * 24 * 60 * 60 * 1000)
  }

  // --- Schema migration ---

  private migrate(db: DatabaseSync): void {
    const versionRow = db.prepare('PRAGMA user_version').get()
    const currentVersion = versionRow !== undefined ? numCol(versionRow, 'user_version', 0) : 0
    if (currentVersion > SCHEMA_VERSION) {
      throw new TaskError(
        'task/storage-error',
        `Database schema version ${currentVersion} is newer than supported version ${SCHEMA_VERSION}`,
      )
    }
    if (currentVersion < 1) {
      db.exec('BEGIN IMMEDIATE;')
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            color TEXT NOT NULL DEFAULT '#2563EB',
            archived INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_name_nocase ON projects(lower(name));

          CREATE TABLE IF NOT EXISTS people (
            id TEXT PRIMARY KEY,
            is_self INTEGER NOT NULL DEFAULT 0,
            name TEXT NOT NULL,
            aliases_json TEXT NOT NULL DEFAULT '[]',
            team TEXT NOT NULL DEFAULT '',
            role TEXT NOT NULL DEFAULT '',
            im_channel TEXT,
            im_handle TEXT NOT NULL DEFAULT '',
            notes TEXT NOT NULL DEFAULT '',
            archived INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );

          CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY,
            project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
            parent_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            next_action TEXT,
            actor_id TEXT REFERENCES people(id) ON DELETE RESTRICT,
            follow_up_kind TEXT,
            follow_up_date TEXT,
            follow_up_time TEXT,
            follow_up_at INTEGER,
            owner_id TEXT REFERENCES people(id) ON DELETE RESTRICT,
            deadline_date TEXT,
            priority TEXT NOT NULL DEFAULT 'p2',
            tags_json TEXT NOT NULL DEFAULT '[]',
            source_channel TEXT NOT NULL DEFAULT 'manual',
            delegated_at INTEGER NOT NULL,
            links_json TEXT NOT NULL DEFAULT '[]',
            recurrence_kind TEXT NOT NULL DEFAULT 'none',
            recurrence_series_id TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            completed_at INTEGER,
            cancelled_at INTEGER
          );
          CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
          CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
          CREATE INDEX IF NOT EXISTS idx_tasks_actor ON tasks(actor_id);
          CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
          CREATE INDEX IF NOT EXISTS idx_tasks_followup_date ON tasks(follow_up_date);

          CREATE TABLE IF NOT EXISTS checkins (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            summary TEXT NOT NULL,
            source TEXT NOT NULL DEFAULT 'manual',
            before_snapshot_json TEXT NOT NULL,
            after_snapshot_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_checkins_task_time ON checkins(task_id, created_at DESC);

          CREATE TABLE IF NOT EXISTS undo_entries (
            id TEXT PRIMARY KEY,
            op TEXT NOT NULL,
            summary TEXT NOT NULL,
            task_ids_json TEXT NOT NULL,
            before_state_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            reverted_at INTEGER
          );

          CREATE TABLE IF NOT EXISTS reminder_marks (
            mark_key TEXT PRIMARY KEY,
            fired_at INTEGER NOT NULL
          );
        `)

        const now = Date.now()
        db.prepare(`
          INSERT OR IGNORE INTO people (
            id, is_self, name, aliases_json, team, role, im_channel, im_handle, notes, archived, created_at, updated_at
          ) VALUES (?, 1, ?, ?, '', '', NULL, '', '', 0, ?, ?)
        `).run(
          SELF_PERSON_ID,
          '我自己',
          JSON.stringify(['我', '自己', 'Myself', 'Me', 'Self']),
          now,
          now,
        )

        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
        db.exec('COMMIT;')
      } catch (error: unknown) {
        try {
          db.exec('ROLLBACK;')
        } catch (_rollbackFailed) {
          // Ignore rollback failure when migration transaction already aborted.
        }
        throw error
      }
    }
  }
}
