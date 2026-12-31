import { mkdirSync, readFileSync } from "node:fs";
import { ToolArgsError, ToolContextUnavailableError, defineTool } from "@deepseek-ai/dsh-tools";
import { ZodError, z } from "zod";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { homedir } from "node:os";
import Schema from "@deepseek-ai/schemastery";
import { DatabaseSync } from "node:sqlite";
// src/shared/citation.ts
/**
* Format an internal `task://<taskId>` citation link for AI replies and cross-view navigation.
* @param taskId - Target task identifier.
* @returns Citation URI string.
*/
function formatTaskCitationUrl(taskId) {
	return `task://${encodeURIComponent(taskId)}`;
}
// src/shared/types.ts
/** Built-in immutable Person ID representing the ledger owner ("我自己" / "Myself"). */
const SELF_PERSON_ID = "person_self";
const TASK_STATUSES = [
	"needs_clarification",
	"tracking",
	"blocked",
	"on_hold",
	"completed",
	"cancelled"
];
const TASK_PRIORITIES = [
	"p0",
	"p1",
	"p2",
	"p3"
];
const RECURRENCE_KINDS = [
	"none",
	"daily",
	"weekdays",
	"weekly",
	"monthly"
];
const SOURCE_CHANNELS = [
	"manual",
	"meeting",
	"feishu",
	"wecom",
	"dingtalk",
	"email",
	"chat",
	"verbal",
	"other"
];
const IM_CHANNELS = [
	"feishu",
	"wecom",
	"dingtalk",
	"email",
	"other"
];
const CONTEXT_LINK_KINDS = [
	"url",
	"dsh_session",
	"kb"
];
// src/shared/protocol.ts
const TASK_RPC_CHANNEL = "/oh-my-task";
const TASK_FETCH_ROUTES = {
	rpc: "/api/oh-my-task/rpc",
	events: "/api/oh-my-task/events",
	export: "/api/oh-my-task/export"
};
const TASK_RPC_METHODS = {
	ping: "ping",
	settingsGet: "settings.get",
	settingsUpdate: "settings.update",
	countsGet: "counts.get",
	tasksQuery: "tasks.query",
	tasksDetail: "tasks.detail",
	tasksCreate: "tasks.create",
	tasksUpdate: "tasks.update",
	tasksCheckin: "tasks.checkin",
	tasksComplete: "tasks.complete",
	tasksCancel: "tasks.cancel",
	tasksReopen: "tasks.reopen",
	tasksDelete: "tasks.delete",
	tasksPromoteSubtask: "tasks.promoteSubtask",
	tasksBatchUpdate: "tasks.batchUpdate",
	briefingGet: "briefing.get",
	peopleList: "people.list",
	peopleUpsert: "people.upsert",
	peopleMerge: "people.merge",
	peopleArchive: "people.archive",
	projectsList: "projects.list",
	projectsUpsert: "projects.upsert",
	projectsArchive: "projects.archive",
	undoStatus: "undo.status",
	undoRevert: "undo.revert",
	undoList: "undo.list",
	exportGenerate: "export.generate",
	aiSessionGetOrCreate: "aiSession.getOrCreate",
	aiSessionCreateNew: "aiSession.createNew",
	aiSessionTriggerBriefing: "aiSession.triggerBriefing"
};
const followUpInputSchema = z.discriminatedUnion("kind", [z.object({
	kind: z.literal("date"),
	date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
}), z.object({
	kind: z.literal("datetime"),
	date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
	time: z.string().regex(/^\d{2}:\d{2}$/),
	at: z.number().int().optional()
})]);
/**
* Verify that a context link's target uses an allowed safe scheme for its declared kind:
* - `url`: `http:` or `https:` only (blocks `javascript:`, `data:`, `file:`, etc.)
* - `kb`: `kb://` citation URI
* - `dsh_session`: non-empty session identifier without control characters
* @param link - Candidate context link.
* @returns Whether the link target is safe to store and render.
*/
function isSafeContextLink(link) {
	const target = link.target.trim();
	if (target === "") return false;
	if (link.kind === "url") try {
		const parsed = new URL(target);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch (_invalidUrl) {
		return false;
	}
	if (link.kind === "kb") return target.toLowerCase().startsWith("kb://") && target.length > 5;
	if (link.kind === "dsh_session") return !/[\s<>"]/u.test(target);
	return false;
}
const contextLinkSchema = z.object({
	kind: z.enum(CONTEXT_LINK_KINDS),
	label: z.string().trim().min(1).max(200),
	target: z.string().trim().min(1).max(2e3)
}).refine((link) => isSafeContextLink(link), { message: "Unsafe or malformed link target for the selected link kind (url requires http/https, kb requires kb://)" });
const parentResolutionSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("complete"),
		summary: z.string().max(2e3).optional()
	}),
	z.object({
		kind: z.literal("triad"),
		triad: z.object({
			nextAction: z.string().trim().min(1).max(500),
			actorId: z.string().trim().min(1).optional(),
			actorName: z.string().trim().min(1).max(120).optional(),
			followUp: followUpInputSchema
		}),
		summary: z.string().max(2e3).optional()
	}),
	z.object({ kind: z.literal("default_accept") })
]);
z.object({
	plugin: z.literal("oh-my-task"),
	version: z.string(),
	readyAt: z.number(),
	storagePath: z.string()
});
z.object({
	storageDir: z.string(),
	mainChatToolsEnabled: z.boolean(),
	dailyReminderEnabled: z.boolean(),
	dailyReminderTime: z.string().regex(/^\d{2}:\d{2}$/),
	dailyAiBriefingEnabled: z.boolean(),
	dailyAiBriefingTime: z.string().regex(/^\d{2}:\d{2}$/),
	reminderPollSeconds: z.number().int().min(10).max(3600),
	defaults: z.object({
		storageDir: z.string(),
		mainChatToolsEnabled: z.boolean(),
		dailyReminderEnabled: z.boolean(),
		dailyReminderTime: z.string(),
		dailyAiBriefingEnabled: z.boolean(),
		dailyAiBriefingTime: z.string(),
		reminderPollSeconds: z.number().int()
	})
});
const settingsUpdateRequestSchema = z.object({
	storageDir: z.string().max(1e3).nullable().optional(),
	mainChatToolsEnabled: z.boolean().optional(),
	dailyReminderEnabled: z.boolean().optional(),
	dailyReminderTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
	dailyAiBriefingEnabled: z.boolean().optional(),
	dailyAiBriefingTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
	reminderPollSeconds: z.number().int().min(10).max(3600).optional()
});
const taskQueryViewSchema = z.enum([
	"today_queue",
	"needs_clarification",
	"overdue",
	"due_today",
	"upcoming",
	"all_active",
	"by_person",
	"archive"
]);
const tasksQueryRequestSchema = z.object({
	view: taskQueryViewSchema.default("today_queue"),
	projectId: z.string().optional(),
	actorId: z.string().optional(),
	ownerId: z.string().optional(),
	status: z.enum(TASK_STATUSES).optional(),
	priority: z.enum(TASK_PRIORITIES).optional(),
	tag: z.string().optional(),
	search: z.string().optional(),
	includeSubtasks: z.boolean().optional(),
	ballInMyCourtOnly: z.boolean().optional(),
	waitingOnOthersOnly: z.boolean().optional(),
	limit: z.number().int().min(1).max(500).optional(),
	offset: z.number().int().min(0).optional()
});
const tasksDetailRequestSchema = z.object({ taskId: z.string().trim().min(1) });
const tasksCreateRequestSchema = z.object({
	title: z.string().trim().min(1).max(240),
	description: z.string().max(1e4).optional(),
	projectId: z.string().trim().min(1).nullable().optional(),
	projectName: z.string().trim().min(1).max(120).optional(),
	parentId: z.string().trim().min(1).nullable().optional(),
	status: z.enum([
		"needs_clarification",
		"tracking",
		"blocked",
		"on_hold"
	]).optional(),
	nextAction: z.string().max(500).nullable().optional(),
	actorId: z.string().trim().min(1).nullable().optional(),
	actorName: z.string().trim().min(1).max(120).optional(),
	ownerId: z.string().trim().min(1).nullable().optional(),
	ownerName: z.string().trim().min(1).max(120).optional(),
	followUp: followUpInputSchema.nullable().optional(),
	deadlineDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
	priority: z.enum(TASK_PRIORITIES).optional(),
	tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
	sourceChannel: z.enum(SOURCE_CHANNELS).optional(),
	delegatedAt: z.number().int().optional(),
	links: z.array(contextLinkSchema).max(30).optional(),
	recurrenceKind: z.enum(RECURRENCE_KINDS).optional(),
	recordUndo: z.boolean().optional()
});
const tasksUpdateRequestSchema = z.object({
	taskId: z.string().trim().min(1),
	title: z.string().trim().min(1).max(240).optional(),
	description: z.string().max(1e4).optional(),
	projectId: z.string().trim().min(1).nullable().optional(),
	projectName: z.string().trim().min(1).max(120).optional(),
	status: z.enum([
		"needs_clarification",
		"tracking",
		"blocked",
		"on_hold"
	]).optional(),
	nextAction: z.string().max(500).nullable().optional(),
	actorId: z.string().trim().min(1).nullable().optional(),
	actorName: z.string().trim().min(1).max(120).optional(),
	ownerId: z.string().trim().min(1).nullable().optional(),
	ownerName: z.string().trim().min(1).max(120).optional(),
	followUp: followUpInputSchema.nullable().optional(),
	deadlineDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
	priority: z.enum(TASK_PRIORITIES).optional(),
	tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
	sourceChannel: z.enum(SOURCE_CHANNELS).optional(),
	links: z.array(contextLinkSchema).max(30).optional(),
	recurrenceKind: z.enum(RECURRENCE_KINDS).optional(),
	recordUndo: z.boolean().optional()
});
const tasksCheckinRequestSchema = z.object({
	taskId: z.string().trim().min(1),
	summary: z.string().trim().min(1).max(4e3),
	source: z.enum([
		"manual",
		"ai",
		"im_sent",
		"system"
	]).optional(),
	status: z.enum(TASK_STATUSES).optional(),
	nextAction: z.string().max(500).nullable().optional(),
	actorId: z.string().trim().min(1).nullable().optional(),
	actorName: z.string().trim().min(1).max(120).optional(),
	followUp: followUpInputSchema.nullable().optional(),
	parentResolution: parentResolutionSchema.optional(),
	recordUndo: z.boolean().optional()
});
const tasksCompleteRequestSchema = z.object({
	taskId: z.string().trim().min(1),
	summary: z.string().max(2e3).optional(),
	source: z.enum([
		"manual",
		"ai",
		"im_sent",
		"system"
	]).optional(),
	parentResolution: parentResolutionSchema.optional(),
	recordUndo: z.boolean().optional()
});
const tasksCancelRequestSchema = z.object({
	taskId: z.string().trim().min(1),
	summary: z.string().max(2e3).optional(),
	source: z.enum([
		"manual",
		"ai",
		"im_sent",
		"system"
	]).optional(),
	parentResolution: parentResolutionSchema.optional(),
	recordUndo: z.boolean().optional()
});
const tasksReopenRequestSchema = z.object({
	taskId: z.string().trim().min(1),
	status: z.enum([
		"needs_clarification",
		"tracking",
		"blocked",
		"on_hold"
	]).default("tracking"),
	nextAction: z.string().max(500).nullable().optional(),
	actorId: z.string().trim().min(1).nullable().optional(),
	actorName: z.string().trim().min(1).max(120).optional(),
	followUp: followUpInputSchema.nullable().optional(),
	summary: z.string().max(2e3).optional(),
	recordUndo: z.boolean().optional()
});
const tasksDeleteRequestSchema = z.object({
	taskId: z.string().trim().min(1),
	subtaskStrategy: z.enum(["cascade", "promote"]).default("cascade"),
	recordUndo: z.boolean().optional()
});
const tasksPromoteSubtaskRequestSchema = z.object({ taskId: z.string().trim().min(1) });
const tasksBatchUpdateRequestSchema = z.object({
	taskIds: z.array(z.string().trim().min(1)).min(1).max(100),
	status: z.enum([
		"tracking",
		"blocked",
		"on_hold",
		"completed",
		"cancelled"
	]).optional(),
	followUp: followUpInputSchema.optional(),
	actorId: z.string().trim().min(1).optional(),
	actorName: z.string().trim().min(1).max(120).optional(),
	projectId: z.string().trim().min(1).nullable().optional(),
	priority: z.enum(TASK_PRIORITIES).optional(),
	summary: z.string().max(1e3).optional(),
	recordUndo: z.boolean().optional()
});
const peopleListRequestSchema = z.object({ includeArchived: z.boolean().optional() });
const peopleUpsertRequestSchema = z.object({
	personId: z.string().trim().min(1).optional(),
	name: z.string().trim().min(1).max(120),
	aliases: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
	team: z.string().max(120).optional(),
	role: z.string().max(120).optional(),
	imChannel: z.enum(IM_CHANNELS).nullable().optional(),
	imHandle: z.string().max(200).optional(),
	notes: z.string().max(2e3).optional()
});
const peopleMergeRequestSchema = z.object({
	sourcePersonId: z.string().trim().min(1),
	targetPersonId: z.string().trim().min(1)
});
const peopleArchiveRequestSchema = z.object({
	personId: z.string().trim().min(1),
	archived: z.boolean()
});
const projectsListRequestSchema = z.object({ includeArchived: z.boolean().optional() });
const projectsUpsertRequestSchema = z.object({
	projectId: z.string().trim().min(1).optional(),
	name: z.string().trim().min(1).max(120),
	description: z.string().max(2e3).optional(),
	color: z.string().max(40).optional()
});
const projectsArchiveRequestSchema = z.object({
	projectId: z.string().trim().min(1),
	archived: z.boolean()
});
const undoStatusRequestSchema = z.object({ undoId: z.string().trim().min(1) });
const undoRevertRequestSchema = z.object({ undoId: z.string().trim().min(1) });
const exportGenerateRequestSchema = z.object({
	format: z.enum(["markdown", "json"]),
	includeArchive: z.boolean().optional()
});
z.object({ sessionId: z.string() });
// src/shared/time.ts
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_HM_RE = /^(\d{2}):(\d{2})$/;
function pad2(n) {
	return n < 10 ? `0${n}` : String(n);
}
/**
* Format an epoch timestamp as a local-timezone calendar date (`YYYY-MM-DD`).
* @param ms - Epoch milliseconds.
* @returns Local `YYYY-MM-DD` string.
*/
function formatLocalDate(ms) {
	const d = new Date(ms);
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
/**
* Format an epoch timestamp as a local-timezone 24-hour clock string (`HH:mm`).
* @param ms - Epoch milliseconds.
* @returns Local `HH:mm` string.
*/
function formatLocalTime(ms) {
	const d = new Date(ms);
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
/**
* Validate and decompose an ISO calendar date string (`YYYY-MM-DD`), rejecting invalid calendar days.
* @param raw - Date string to validate.
* @returns Parsed `{ year, month, day }` components, or `null` if invalid.
*/
function parseIsoDate(raw) {
	const match = ISO_DATE_RE.exec(raw.trim());
	if (match === null) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (month < 1 || month > 12 || day < 1 || day > 31) return null;
	const check = new Date(year, month - 1, day);
	if (check.getFullYear() !== year || check.getMonth() !== month - 1 || check.getDate() !== day) return null;
	return {
		year,
		month,
		day
	};
}
/**
* Validate and decompose a 24-hour wall-clock time string (`HH:mm`).
* @param raw - Time string to validate.
* @returns Parsed `{ hour, minute }` components, or `null` if invalid.
*/
function parseTimeHm(raw) {
	const match = TIME_HM_RE.exec(raw.trim());
	if (match === null) return null;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
	return {
		hour,
		minute
	};
}
/**
* Convert a local calendar date and wall-clock time into local epoch milliseconds.
* @param date - Validated `YYYY-MM-DD`.
* @param time - Validated `HH:mm`.
* @returns Local epoch milliseconds, or `null` if either part is invalid.
*/
function localDateTimeToMs(date, time) {
	const d = parseIsoDate(date);
	const t = parseTimeHm(time);
	if (d === null || t === null) return null;
	return new Date(d.year, d.month - 1, d.day, t.hour, t.minute, 0, 0).getTime();
}
/**
* Construct a normalized {@link FollowUpTime} from raw date or date+time inputs.
* @param input - Either `{ kind: 'date', date }` or `{ kind: 'datetime', date, time }`.
* @returns Validated {@link FollowUpTime}, or `null` when invalid.
*/
function buildFollowUpTime(input) {
	const trimmedDate = input.date.trim();
	if (parseIsoDate(trimmedDate) === null) return null;
	if (input.kind === "date") return {
		kind: "date",
		date: trimmedDate
	};
	const trimmedTime = input.time.trim();
	const at = typeof input.at === "number" && Number.isFinite(input.at) ? Math.floor(input.at) : localDateTimeToMs(trimmedDate, trimmedTime);
	if (at === null || parseTimeHm(trimmedTime) === null) return null;
	return {
		kind: "datetime",
		date: trimmedDate,
		time: trimmedTime,
		at
	};
}
/**
* Parse a shorthand follow-up input string (`YYYY-MM-DD` or `YYYY-MM-DD HH:mm` / `YYYY-MM-DDTHH:mm`).
* @param raw - User or AI supplied follow-up string.
* @returns Validated {@link FollowUpTime}, or `null` when malformed.
*/
function parseFollowUpString(raw) {
	const trimmed = raw.trim();
	if (ISO_DATE_RE.test(trimmed)) return buildFollowUpTime({
		kind: "date",
		date: trimmed
	});
	const dtMatch = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?$/.exec(trimmed);
	if (dtMatch !== null && dtMatch[1] !== void 0 && dtMatch[2] !== void 0) return buildFollowUpTime({
		kind: "datetime",
		date: dtMatch[1],
		time: dtMatch[2]
	});
	return null;
}
/**
* Format a {@link FollowUpTime} into a compact human-readable label (`YYYY-MM-DD` or `YYYY-MM-DD HH:mm`).
* @param followUp - Follow-up timestamp or `null`.
* @returns Formatted label or `null`.
*/
function formatFollowUpLabel(followUp) {
	if (followUp === null) return null;
	return followUp.kind === "datetime" ? `${followUp.date} ${followUp.time}` : followUp.date;
}
/**
* Classify a task's follow-up urgency bucket using local-timezone rules:
* - Date-only tasks stay `due_today` for the full calendar day and become `overdue` at 00:00 the next day.
* - Datetime tasks become `overdue` once `at <= nowMs`, and are `due_today` when still ahead later today.
* @param followUp - Effective follow-up time.
* @param nowMs - Current epoch milliseconds.
* @returns Urgency bucket.
*/
function classifyFollowUpBucket(followUp, nowMs) {
	if (followUp === null) return "none";
	const today = formatLocalDate(nowMs);
	if (followUp.kind === "date") {
		if (followUp.date < today) return "overdue";
		if (followUp.date === today) return "due_today";
		return "upcoming";
	}
	if (followUp.at <= nowMs) return "overdue";
	if (followUp.date === today) return "due_today";
	return "upcoming";
}
/**
* Order two optional {@link FollowUpTime} values chronologically (earliest first; `null` last).
* On the same calendar day, exact-time tasks sort before date-only tasks so time-sensitive follow-ups surface first.
* @param a - First follow-up time.
* @param b - Second follow-up time.
* @returns Negative if `a < b`, positive if `a > b`, zero if equal.
*/
function compareFollowUp(a, b) {
	if (a === null && b === null) return 0;
	if (a === null) return 1;
	if (b === null) return -1;
	if (a.date !== b.date) return a.date < b.date ? -1 : 1;
	if (a.kind === "datetime" && b.kind === "datetime") return a.at - b.at;
	if (a.kind === "datetime") return -1;
	if (b.kind === "datetime") return 1;
	return 0;
}
/**
* Add calendar days to a validated `YYYY-MM-DD` date string.
* @param date - Base `YYYY-MM-DD`.
* @param days - Signed integer day delta.
* @returns Resulting `YYYY-MM-DD`.
*/
function addCalendarDays(date, days) {
	const parsed = parseIsoDate(date);
	if (parsed === null) return date;
	return formatLocalDate(new Date(parsed.year, parsed.month - 1, parsed.day + days).getTime());
}
/**
* Evaluate deadline risk flags for an unfinished task.
* @param deadlineDate - Optional target deadline `YYYY-MM-DD`.
* @param effectiveFollowUp - Current or aggregated follow-up time.
* @param nowMs - Current epoch milliseconds.
* @returns `{ isDeadlineOverdue, isFollowUpAfterDeadline }`.
*/
function evaluateDeadlineRisk(deadlineDate, effectiveFollowUp, nowMs) {
	if (deadlineDate === null) return {
		isDeadlineOverdue: false,
		isFollowUpAfterDeadline: false
	};
	return {
		isDeadlineOverdue: deadlineDate < formatLocalDate(nowMs),
		isFollowUpAfterDeadline: effectiveFollowUp !== null && effectiveFollowUp.date > deadlineDate
	};
}
// src/host/errors.ts
/** Structured Host domain error mapped cleanly to RPC error envelopes and HTTP status codes. */
var TaskError = class extends Error {
	code;
	details;
	constructor(code, message, details = {}, options) {
		super(message, options);
		this.name = "TaskError";
		this.code = code;
		this.details = details;
	}
};
/**
* Domain `HarnessError` subclass thrown by Task Agent tools so `dsh-tools` preserves
* `error.info = { name: 'TaskToolError', code }` in durable `tool/result` records.
*/
var TaskToolError = class extends HarnessError {
	constructor(code, message, options) {
		super(message, code, options);
		this.name = "TaskToolError";
	}
};
function mapTaskCodeToToolCode(code) {
	switch (code) {
		case "task/triad-required": return "TASK_TRIAD_REQUIRED";
		case "task/not-found": return "TASK_NOT_FOUND";
		case "task/parent-depth-exceeded": return "TASK_PARENT_DEPTH_EXCEEDED";
		case "task/has-active-subtasks": return "TASK_HAS_ACTIVE_SUBTASKS";
		case "task/recurrence-disallowed": return "TASK_RECURRENCE_DISALLOWED";
		case "task/person-not-found": return "TASK_PERSON_NOT_FOUND";
		case "task/person-invalid-op": return "TASK_PERSON_INVALID_OP";
		case "task/project-not-found":
		case "task/project-duplicate": return "TASK_PROJECT_NOT_FOUND";
		case "task/undo-not-found":
		case "task/undo-already-reverted":
		case "task/undo-conflict": return "TASK_UNDO_FAILED";
		case "task/approval-required": return "TASK_APPROVAL_REQUIRED";
		case "task/approval-denied": return "TASK_APPROVAL_DENIED";
		case "task/storage-error": return "TASK_STORAGE_FAILED";
		case "task/internal": return "TASK_OPERATION_FAILED";
		case "task/disposed": return "TASK_DISPOSED";
		case "task/bad-request":
		case "task/unknown-method":
		case "task/session-unavailable": return "TASK_INVALID_REQUEST";
	}
}
/**
* Normalize an exception caught inside a Task tool body into a `HarnessError`
* while preserving caller cancellation (`AbortError`) and `dsh-tools` native error classes.
* @param error - Caught failure.
* @param signal - Optional tool abort signal.
* @returns Structured error ready to rethrow.
*/
function toTaskToolError(error, signal) {
	if (signal?.aborted) return error;
	if (error instanceof TaskToolError || error instanceof ToolArgsError || error instanceof ToolContextUnavailableError || error instanceof Error && error.name === "AbortError") return error;
	if (error instanceof TaskError) return new TaskToolError(mapTaskCodeToToolCode(error.code), error.message, { cause: error });
	return new TaskToolError("TASK_OPERATION_FAILED", error instanceof Error ? error.message : String(error), { cause: error });
}
/**
* Map a {@link TaskErrorCode} to an appropriate HTTP status code for Fetch routes.
* @param code - Domain error code.
* @returns HTTP status code.
*/
function httpStatusForTaskError(code) {
	switch (code) {
		case "task/not-found":
		case "task/person-not-found":
		case "task/project-not-found":
		case "task/undo-not-found": return 404;
		case "task/approval-required":
		case "task/approval-denied": return 403;
		case "task/project-duplicate":
		case "task/undo-already-reverted":
		case "task/undo-conflict":
		case "task/has-active-subtasks": return 409;
		case "task/triad-required":
		case "task/parent-depth-exceeded":
		case "task/recurrence-disallowed":
		case "task/person-invalid-op":
		case "task/bad-request":
		case "task/unknown-method": return 400;
		case "task/session-unavailable":
		case "task/disposed": return 503;
		case "task/storage-error":
		case "task/internal": return 500;
	}
}
// src/agent/tools.ts
/**
* Copy a string slice out of V8 sliced-string storage so durable `presentationMeta` excerpts
* never retain large transient input strings in heap memory.
*/
function detachString(value) {
	return value.length === 0 ? "" : Buffer.from(value, "utf16le").toString("utf16le");
}
const TASK_WRITE_TOOL_NAMES = [
	"task_create",
	"task_checkin",
	"task_update",
	"task_complete",
	"task_delete",
	"task_batch_update"
];
const ALL_TASK_TOOL_NAMES = [...[
	"task_query",
	"task_detail",
	"task_people",
	"task_briefing"
], ...TASK_WRITE_TOOL_NAMES];
const textOutput = {
	schema: { type: "string" },
	render: (_args, text) => [{
		type: "text",
		text
	}]
};
const mutationOutput = {
	schema: {
		type: "object",
		additionalProperties: false,
		properties: {
			content: {
				type: "string",
				required: true
			},
			meta: {
				type: "json",
				required: true
			}
		}
	},
	render: (_args, value) => [{
		type: "text",
		text: value.content
	}],
	presentationMeta: (_args, value) => ({ taskAction: value.meta })
};
function toMetaTask(task) {
	return {
		id: task.id,
		title: task.title,
		status: task.status,
		nextAction: task.nextAction,
		actorName: task.actor?.name ?? null,
		followUpLabel: formatFollowUpLabel(task.effectiveFollowUp)
	};
}
function parseOptionalFollowUp(raw) {
	if (raw === void 0) return void 0;
	const trimmed = raw.trim();
	if (trimmed === "") return void 0;
	const parsed = parseFollowUpString(trimmed);
	if (parsed === null) throw new ToolArgsError([`Invalid followUp "${raw}". Use YYYY-MM-DD or YYYY-MM-DD HH:mm.`]);
	return parsed;
}
function parseLinksJson(raw) {
	if (raw === void 0) return void 0;
	if (!Array.isArray(raw)) throw new ToolArgsError(["links must be an array of { kind, label, target } objects"]);
	const links = [];
	for (const item of raw) {
		if (typeof item !== "object" || item === null) throw new ToolArgsError(["Each link entry must be an object with kind, label, and target"]);
		const rec = item;
		const kind = rec.kind;
		if (typeof kind !== "string" || !CONTEXT_LINK_KINDS.includes(kind)) throw new ToolArgsError([`Invalid link kind "${String(kind)}". Expected one of: ${CONTEXT_LINK_KINDS.join(", ")}`]);
		if (typeof rec.label !== "string" || rec.label.trim() === "" || typeof rec.target !== "string" || rec.target.trim() === "") throw new ToolArgsError(["Each link requires non-empty label and target strings"]);
		const cleanLink = {
			kind,
			label: rec.label.trim(),
			target: rec.target.trim()
		};
		if (!isSafeContextLink(cleanLink)) throw new ToolArgsError([`Unsafe or invalid link target for kind "${cleanLink.kind}" (url requires http/https, kb requires kb://)`]);
		links.push(cleanLink);
	}
	return links;
}
function serializeTaskCompact(task) {
	return {
		id: task.id,
		citation: formatTaskCitationUrl(task.id),
		title: task.title,
		status: task.status,
		priority: task.priority,
		project: task.projectName,
		parentId: task.parentId,
		parentTitle: task.parentTitle,
		isLeaf: task.isLeaf,
		childProgress: task.childProgress.total > 0 ? task.childProgress : void 0,
		nextAction: task.nextAction,
		actor: task.actor !== null ? {
			id: task.actor.id,
			name: task.actor.name,
			isSelf: task.actor.isSelf
		} : null,
		owner: task.owner !== null ? {
			id: task.owner.id,
			name: task.owner.name
		} : null,
		followUp: formatFollowUpLabel(task.effectiveFollowUp),
		dueBucket: task.dueBucket,
		deadlineDate: task.deadlineDate,
		isDeadlineOverdue: task.isDeadlineOverdue || void 0,
		isFollowUpAfterDeadline: task.isFollowUpAfterDeadline || void 0,
		recurrenceKind: task.recurrenceKind !== "none" ? task.recurrenceKind : void 0,
		tags: task.tags.length > 0 ? task.tags : void 0,
		lastCheckinSummary: task.lastCheckinSummary
	};
}
/**
* Create the complete model-facing Task tool suite (4 read tools + 6 write tools).
* Single mutations execute immediately with persisted undo snapshots; deletions and batch updates
* require explicit one-shot approval via DSH `ctx.approval`.
* @param deps - Host service, event bus, and approval bridge.
* @returns Tool definitions ready for `ctx.tools.register`.
*/
function createTaskTools(deps) {
	const runGuarded = async (signal, fn) => {
		try {
			const executeBody = async () => {
				if (deps.gate?.isDisposed()) throw new TaskToolError("TASK_DISPOSED", "oh-my-task plugin is shutting down");
				return await fn();
			};
			return deps.gate !== void 0 ? await deps.gate.runTracked(executeBody) : await executeBody();
		} catch (error) {
			throw toTaskToolError(error, signal);
		}
	};
	return [
		defineTool({
			name: "task_query",
			description: "Query tasks in the delegation ledger by view or filter. Returns bounded compact items with task:// links and global counts.",
			parameters: {
				view: {
					type: "string",
					enum: [
						"today_queue",
						"needs_clarification",
						"overdue",
						"due_today",
						"upcoming",
						"all_active",
						"by_person",
						"archive"
					],
					description: "View preset (default: today_queue)."
				},
				actorId: {
					type: "string",
					description: "Filter by current actor person ID."
				},
				projectId: {
					type: "string",
					description: "Filter by project ID (or \"__unassigned__\")."
				},
				status: {
					type: "string",
					enum: [...TASK_STATUSES],
					description: "Filter by exact lifecycle status."
				},
				priority: {
					type: "string",
					enum: [...TASK_PRIORITIES],
					description: "Filter by priority."
				},
				tag: {
					type: "string",
					description: "Filter by exact tag name."
				},
				search: {
					type: "string",
					description: "Substring search across title, next action, person, project, and latest check-in."
				},
				ballInMyCourtOnly: {
					type: "boolean",
					description: "When true, return only tasks whose current actor is Myself."
				},
				waitingOnOthersOnly: {
					type: "boolean",
					description: "When true, return only tasks waiting on another person."
				},
				limit: {
					type: "integer",
					description: "Maximum rows returned (1-100, default 40)."
				}
			},
			output: textOutput,
			execute: async (args, { signal }) => runGuarded(signal, async () => {
				const res = deps.service.queryTasks({
					view: args.view ?? "today_queue",
					actorId: args.actorId,
					projectId: args.projectId,
					status: args.status,
					priority: args.priority,
					tag: args.tag,
					search: args.search,
					ballInMyCourtOnly: args.ballInMyCourtOnly,
					waitingOnOthersOnly: args.waitingOnOthersOnly,
					limit: args.limit !== void 0 ? Math.min(100, Math.max(1, args.limit)) : 40
				});
				return JSON.stringify({
					total: res.total,
					returned: res.items.length,
					truncated: res.total > res.items.length,
					counts: res.counts,
					items: res.items.map(serializeTaskCompact)
				}, null, 2);
			})
		}),
		defineTool({
			name: "task_detail",
			description: "Read full details of one task, including parent summary, subtasks, context links, and recent Check-in history.",
			parameters: {
				taskId: {
					type: "string",
					required: true,
					description: "Task ID to inspect."
				},
				checkinLimit: {
					type: "integer",
					description: "Max Check-in records to return (default 20)."
				}
			},
			output: textOutput,
			execute: async (args, { signal }) => runGuarded(signal, async () => {
				const detail = deps.service.getTaskDetail(args.taskId);
				const limit = args.checkinLimit !== void 0 ? Math.min(100, Math.max(1, args.checkinLimit)) : 20;
				const checkins = detail.checkins.slice(0, limit);
				return JSON.stringify({
					task: {
						...serializeTaskCompact(detail.task),
						description: detail.task.description,
						sourceChannel: detail.task.sourceChannel,
						delegatedAt: detail.task.delegatedAt,
						links: detail.task.links
					},
					parent: detail.parent !== null ? serializeTaskCompact(detail.parent) : null,
					subtasks: detail.subtasks.map(serializeTaskCompact),
					checkinsTotal: detail.checkins.length,
					checkinsTruncated: detail.checkins.length > checkins.length,
					checkins: checkins.map((c) => ({
						id: c.id,
						createdAt: c.createdAt,
						source: c.source,
						summary: c.summary,
						before: {
							status: c.before.status,
							nextAction: c.before.nextAction,
							actorName: c.before.actorName,
							followUp: formatFollowUpLabel(c.before.followUp)
						},
						after: {
							status: c.after.status,
							nextAction: c.after.nextAction,
							actorName: c.after.actorName,
							followUp: formatFollowUpLabel(c.after.followUp)
						}
					}))
				}, null, 2);
			})
		}),
		defineTool({
			name: "task_people",
			description: "List People in the delegation registry with aliases, team, role, IM handle hints, and current unfinished/overdue task counts.",
			parameters: { includeArchived: {
				type: "boolean",
				description: "Include archived people (default false)."
			} },
			output: textOutput,
			execute: async (args, { signal }) => runGuarded(signal, async () => {
				const people = deps.service.listPeople(args.includeArchived ?? false);
				return JSON.stringify({
					total: people.length,
					people: people.map((p) => ({
						id: p.id,
						isSelf: p.isSelf,
						name: p.name,
						aliases: p.aliases,
						team: p.team,
						role: p.role,
						imChannel: p.imChannel,
						imHandle: p.imHandle,
						notes: p.notes,
						archived: p.archived,
						activeCount: p.activeCount,
						overdueCount: p.overdueCount,
						dueTodayCount: p.dueTodayCount,
						ownedCount: p.ownedCount
					}))
				}, null, 2);
			})
		}),
		defineTool({
			name: "task_briefing",
			description: "Generate the structured Daily Follow-up Briefing covering needs-clarification items, overdue tasks, due-today tasks, deadline risks, and per-person alignment groups.",
			parameters: {},
			output: textOutput,
			execute: async (_args, { signal }) => runGuarded(signal, async () => {
				const b = deps.service.getDailyBriefing();
				return JSON.stringify({
					todayDate: b.todayDate,
					counts: b.counts,
					needsClarification: b.needsClarification.map(serializeTaskCompact),
					overdue: b.overdue.map(serializeTaskCompact),
					dueToday: b.dueToday.map(serializeTaskCompact),
					deadlineRisks: b.deadlineRisks.map(serializeTaskCompact),
					byPerson: b.byPerson.map((g) => ({
						person: {
							id: g.person.id,
							name: g.person.name,
							isSelf: g.person.isSelf,
							imChannel: g.person.imChannel,
							imHandle: g.person.imHandle
						},
						overdueCount: g.overdueCount,
						dueTodayCount: g.dueTodayCount,
						activeCount: g.activeCount,
						tasks: g.tasks.map(serializeTaskCompact)
					}))
				}, null, 2);
			})
		}),
		defineTool({
			name: "task_create",
			description: "Create a standalone task or subtask. Tracked statuses (tracking, blocked, on_hold) require nextAction, actor (actorName or actorId), and followUp. Pass status=\"needs_clarification\" only when triad details are not yet decided.",
			parameters: {
				title: {
					type: "string",
					required: true,
					description: "Concise task title."
				},
				description: {
					type: "string",
					description: "Optional background context."
				},
				status: {
					type: "string",
					enum: [
						"needs_clarification",
						"tracking",
						"blocked",
						"on_hold"
					],
					description: "Defaults to tracking when full triad is supplied, otherwise needs_clarification."
				},
				nextAction: {
					type: "string",
					description: "Concrete verifiable next step required for tracked tasks."
				},
				actorName: {
					type: "string",
					description: "Name or alias of who owns the next step (use \"我自己\" for Myself; new names auto-create a Person)."
				},
				actorId: {
					type: "string",
					description: "Exact person ID if already known."
				},
				ownerName: {
					type: "string",
					description: "Optional overall task Owner name if different from current actor."
				},
				ownerId: {
					type: "string",
					description: "Optional overall task Owner person ID."
				},
				followUp: {
					type: "string",
					description: "Next follow-up time as \"YYYY-MM-DD\" or \"YYYY-MM-DD HH:mm\"."
				},
				deadlineDate: {
					type: "string",
					description: "Optional target delivery deadline \"YYYY-MM-DD\"."
				},
				projectName: {
					type: "string",
					description: "Optional project name (auto-created if absent)."
				},
				projectId: {
					type: "string",
					description: "Optional existing project ID."
				},
				parentId: {
					type: "string",
					description: "Optional parent task ID (max 2 levels)."
				},
				priority: {
					type: "string",
					enum: [...TASK_PRIORITIES],
					description: "Priority p0|p1|p2|p3 (default p2)."
				},
				tags: {
					type: "array",
					items: { type: "string" },
					description: "Optional tags."
				},
				sourceChannel: {
					type: "string",
					enum: [...SOURCE_CHANNELS],
					description: "Delegation origin channel (default manual)."
				},
				links: {
					type: "json",
					description: "Optional array of { kind: \"url\"|\"dsh_session\"|\"kb\", label, target }."
				},
				recurrenceKind: {
					type: "string",
					enum: [...RECURRENCE_KINDS],
					description: "Standalone task recurrence: none|daily|weekdays|weekly|monthly."
				}
			},
			output: mutationOutput,
			execute: async (args, { signal }) => runGuarded(signal, async () => {
				const followUp = parseOptionalFollowUp(args.followUp);
				const links = parseLinksJson(args.links);
				const res = deps.service.createTask({
					title: args.title,
					description: args.description,
					status: args.status,
					nextAction: args.nextAction,
					actorName: args.actorName,
					actorId: args.actorId,
					ownerName: args.ownerName,
					ownerId: args.ownerId,
					followUp,
					deadlineDate: args.deadlineDate,
					projectName: args.projectName,
					projectId: args.projectId,
					parentId: args.parentId,
					priority: args.priority,
					tags: args.tags,
					sourceChannel: args.sourceChannel,
					links,
					recurrenceKind: args.recurrenceKind,
					recordUndo: true
				});
				deps.events.emit({
					type: "tasks/changed",
					reason: "created",
					taskIds: [res.task.id],
					counts: res.counts
				});
				const meta = {
					op: "create",
					...res.undoId !== void 0 ? { undoId: res.undoId } : {},
					summary: detachString(`Created task "${res.task.title}"`),
					tasks: [toMetaTask(res.task)]
				};
				return {
					content: JSON.stringify({
						created: serializeTaskCompact(res.task),
						undoId: res.undoId,
						counts: res.counts
					}, null, 2),
					meta
				};
			})
		}),
		defineTool({
			name: "task_checkin",
			description: "Record an immutable Check-in progress note on a task and refresh its Follow-up Triad (nextAction, actor, followUp) or transition status.",
			parameters: {
				taskId: {
					type: "string",
					required: true,
					description: "Target task ID."
				},
				summary: {
					type: "string",
					required: true,
					description: "Progress update, counterparty reply, or IM outreach summary."
				},
				source: {
					type: "string",
					enum: [
						"ai",
						"im_sent",
						"manual"
					],
					description: "Use \"im_sent\" after sending a confirmed IM nudge; default \"ai\"."
				},
				status: {
					type: "string",
					enum: [...TASK_STATUSES],
					description: "Optional target status (defaults to keeping current status, or promoting needs_clarification to tracking)."
				},
				nextAction: {
					type: "string",
					description: "Updated next action when keeping the task open."
				},
				actorName: {
					type: "string",
					description: "Updated current actor name or alias."
				},
				actorId: {
					type: "string",
					description: "Updated current actor person ID."
				},
				followUp: {
					type: "string",
					description: "Updated next follow-up time as \"YYYY-MM-DD\" or \"YYYY-MM-DD HH:mm\"."
				}
			},
			output: mutationOutput,
			execute: async (args, { signal }) => runGuarded(signal, async () => {
				const followUp = parseOptionalFollowUp(args.followUp);
				const res = deps.service.checkinTask({
					taskId: args.taskId,
					summary: args.summary,
					source: args.source ?? "ai",
					status: args.status,
					nextAction: args.nextAction,
					actorName: args.actorName,
					actorId: args.actorId,
					followUp,
					recordUndo: true
				});
				deps.events.emit({
					type: "tasks/changed",
					reason: "checkin",
					taskIds: [res.task.id],
					counts: res.counts
				});
				const meta = {
					op: "checkin",
					...res.undoId !== void 0 ? { undoId: res.undoId } : {},
					summary: detachString(`Check-in on "${res.task.title}": ${args.summary.slice(0, 100)}`),
					tasks: [toMetaTask(res.task)],
					...res.spawnedTask !== void 0 ? { spawnedTaskId: res.spawnedTask.id } : {},
					...res.parentBecameLeafWithoutClosure && res.parentTask !== void 0 ? { parentPromptedId: res.parentTask.id } : {}
				};
				return {
					content: JSON.stringify({
						task: serializeTaskCompact(res.task),
						checkinId: res.checkin?.id,
						spawnedTask: res.spawnedTask !== void 0 ? serializeTaskCompact(res.spawnedTask) : void 0,
						parentTask: res.parentTask !== void 0 ? serializeTaskCompact(res.parentTask) : void 0,
						parentBecameLeafWithoutClosure: res.parentBecameLeafWithoutClosure || void 0,
						undoId: res.undoId,
						counts: res.counts
					}, null, 2),
					meta
				};
			})
		}),
		defineTool({
			name: "task_update",
			description: "Update metadata or Follow-up Triad fields on an unfinished task without adding a progress Check-in.",
			parameters: {
				taskId: {
					type: "string",
					required: true,
					description: "Target task ID."
				},
				title: {
					type: "string",
					description: "Updated title."
				},
				description: {
					type: "string",
					description: "Updated background notes."
				},
				status: {
					type: "string",
					enum: [
						"needs_clarification",
						"tracking",
						"blocked",
						"on_hold"
					],
					description: "Updated unfinished status."
				},
				nextAction: {
					type: "string",
					description: "Updated next action."
				},
				actorName: {
					type: "string",
					description: "Updated current actor name."
				},
				actorId: {
					type: "string",
					description: "Updated current actor ID."
				},
				ownerName: {
					type: "string",
					description: "Updated overall Owner name."
				},
				ownerId: {
					type: "string",
					description: "Updated overall Owner ID."
				},
				followUp: {
					type: "string",
					description: "Updated next follow-up time as \"YYYY-MM-DD\" or \"YYYY-MM-DD HH:mm\"."
				},
				deadlineDate: {
					type: "string",
					description: "Updated deadline \"YYYY-MM-DD\", or empty string to clear."
				},
				projectName: {
					type: "string",
					description: "Updated project name."
				},
				priority: {
					type: "string",
					enum: [...TASK_PRIORITIES],
					description: "Updated priority."
				},
				tags: {
					type: "array",
					items: { type: "string" },
					description: "Replacement tag list."
				},
				links: {
					type: "json",
					description: "Replacement context links array ({ kind, label, target })."
				},
				recurrenceKind: {
					type: "string",
					enum: [...RECURRENCE_KINDS],
					description: "Updated recurrence rule (standalone tasks only)."
				}
			},
			output: mutationOutput,
			execute: async (args, { signal }) => runGuarded(signal, async () => {
				const followUp = parseOptionalFollowUp(args.followUp);
				const links = parseLinksJson(args.links);
				const res = deps.service.updateTask({
					taskId: args.taskId,
					title: args.title,
					description: args.description,
					status: args.status,
					nextAction: args.nextAction,
					actorName: args.actorName,
					actorId: args.actorId,
					ownerName: args.ownerName,
					ownerId: args.ownerId,
					followUp,
					deadlineDate: args.deadlineDate === "" ? null : args.deadlineDate,
					projectName: args.projectName,
					priority: args.priority,
					tags: args.tags,
					links,
					recurrenceKind: args.recurrenceKind,
					recordUndo: true
				});
				deps.events.emit({
					type: "tasks/changed",
					reason: "updated",
					taskIds: [res.task.id],
					counts: res.counts
				});
				const meta = {
					op: "update",
					...res.undoId !== void 0 ? { undoId: res.undoId } : {},
					summary: detachString(`Updated task "${res.task.title}"`),
					tasks: [toMetaTask(res.task)]
				};
				return {
					content: JSON.stringify({
						task: serializeTaskCompact(res.task),
						undoId: res.undoId,
						counts: res.counts
					}, null, 2),
					meta
				};
			})
		}),
		defineTool({
			name: "task_complete",
			description: "Close a task as completed or cancelled. Completing a recurring standalone task automatically spawns its next occurrence; closing a parent task’s last subtask reconciles the parent.",
			parameters: {
				taskId: {
					type: "string",
					required: true,
					description: "Target task ID."
				},
				outcome: {
					type: "string",
					enum: ["completed", "cancelled"],
					description: "Terminal outcome (default completed)."
				},
				summary: {
					type: "string",
					description: "Optional closing note stored in the Check-in timeline."
				},
				closeParentIfLastSubtask: {
					type: "boolean",
					description: "When true and this is the last unfinished subtask, also mark the parent task completed; otherwise parent gets a default Myself acceptance triad for today."
				}
			},
			output: mutationOutput,
			execute: async (args, { signal }) => runGuarded(signal, async () => {
				const outcome = args.outcome ?? "completed";
				const parentResolution = args.closeParentIfLastSubtask === true ? {
					kind: "complete",
					summary: args.summary
				} : { kind: "default_accept" };
				const res = outcome === "cancelled" ? deps.service.cancelTask({
					taskId: args.taskId,
					summary: args.summary,
					source: "ai",
					parentResolution,
					recordUndo: true
				}) : deps.service.completeTask({
					taskId: args.taskId,
					summary: args.summary,
					source: "ai",
					parentResolution,
					recordUndo: true
				});
				deps.events.emit({
					type: "tasks/changed",
					reason: outcome,
					taskIds: [res.task.id],
					counts: res.counts
				});
				const meta = {
					op: "complete",
					...res.undoId !== void 0 ? { undoId: res.undoId } : {},
					summary: detachString(`${outcome === "cancelled" ? "Cancelled" : "Completed"} "${res.task.title}"`),
					tasks: [toMetaTask(res.task)],
					...res.spawnedTask !== void 0 ? { spawnedTaskId: res.spawnedTask.id } : {},
					...res.parentBecameLeafWithoutClosure && res.parentTask !== void 0 ? { parentPromptedId: res.parentTask.id } : {}
				};
				return {
					content: JSON.stringify({
						task: serializeTaskCompact(res.task),
						spawnedTask: res.spawnedTask !== void 0 ? serializeTaskCompact(res.spawnedTask) : void 0,
						parentTask: res.parentTask !== void 0 ? serializeTaskCompact(res.parentTask) : void 0,
						parentBecameLeafWithoutClosure: res.parentBecameLeafWithoutClosure || void 0,
						undoId: res.undoId,
						counts: res.counts
					}, null, 2),
					meta
				};
			})
		}),
		defineTool({
			name: "task_delete",
			description: "Delete a task and its Check-in history. Requires explicit one-shot user approval. Specify subtaskStrategy when deleting a parent task with subtasks.",
			parameters: {
				taskId: {
					type: "string",
					required: true,
					description: "Task ID to delete."
				},
				subtaskStrategy: {
					type: "string",
					enum: ["cascade", "promote"],
					description: "For parent tasks: \"cascade\" deletes subtasks too (default); \"promote\" turns subtasks into standalone tasks first."
				}
			},
			output: mutationOutput,
			execute: async (args, { agent, callId, signal }) => runGuarded(signal, async () => {
				const detail = deps.service.getTaskDetail(args.taskId);
				const strategy = args.subtaskStrategy ?? "cascade";
				let subNote = "";
				if (detail.subtasks.length > 0) subNote = strategy === "cascade" ? ` (will also cascade-delete ${detail.subtasks.length} subtask(s))` : ` (will promote ${detail.subtasks.length} subtask(s) to standalone tasks)`;
				const approval = await deps.requestApproval({
					toolName: "task_delete",
					reason: `Delete task "${detail.task.title}"${subNote}`,
					agent,
					callId,
					signal
				});
				if (deps.gate?.isDisposed()) throw new TaskToolError("TASK_DISPOSED", "oh-my-task plugin is shutting down");
				if (approval === "unavailable") throw new TaskToolError("TASK_APPROVAL_REQUIRED", "User approval is unavailable; refusing to delete task.");
				if (approval === "denied") throw new TaskToolError("TASK_APPROVAL_DENIED", "User declined task deletion.");
				const res = deps.service.deleteTask({
					taskId: args.taskId,
					subtaskStrategy: strategy,
					recordUndo: true
				});
				deps.events.emit({
					type: "tasks/changed",
					reason: "deleted",
					taskIds: res.deletedTaskIds,
					counts: res.counts
				});
				const meta = {
					op: "delete",
					...res.undoId !== void 0 ? { undoId: res.undoId } : {},
					summary: detachString(`Deleted "${detail.task.title}"${subNote}`),
					tasks: [toMetaTask(detail.task)]
				};
				return {
					content: JSON.stringify({
						deletedTaskIds: res.deletedTaskIds,
						promotedSubtaskIds: res.promotedSubtaskIds,
						undoId: res.undoId,
						counts: res.counts
					}, null, 2),
					meta
				};
			})
		}),
		defineTool({
			name: "task_batch_update",
			description: "Atomically update, reschedule, reassign, or close multiple tasks in one transaction. Requires explicit one-shot user approval.",
			parameters: {
				taskIds: {
					type: "array",
					items: { type: "string" },
					required: true,
					description: "Task IDs to modify."
				},
				status: {
					type: "string",
					enum: [
						"tracking",
						"blocked",
						"on_hold",
						"completed",
						"cancelled"
					],
					description: "Target status."
				},
				followUp: {
					type: "string",
					description: "New follow-up time as \"YYYY-MM-DD\" or \"YYYY-MM-DD HH:mm\"."
				},
				actorName: {
					type: "string",
					description: "New current actor name."
				},
				actorId: {
					type: "string",
					description: "New current actor ID."
				},
				priority: {
					type: "string",
					enum: [...TASK_PRIORITIES],
					description: "New priority."
				},
				summary: {
					type: "string",
					description: "Optional progress note recorded on each updated task."
				}
			},
			output: mutationOutput,
			execute: async (args, { agent, callId, signal }) => runGuarded(signal, async () => {
				if (!Array.isArray(args.taskIds) || args.taskIds.length === 0) throw new ToolArgsError(["taskIds must contain at least one task ID"]);
				const followUp = parseOptionalFollowUp(args.followUp);
				const previewTitles = args.taskIds.slice(0, 5).map((id) => {
					try {
						return deps.service.getTaskDetail(id).task.title;
					} catch (_missing) {
						return id;
					}
				});
				const approval = await deps.requestApproval({
					toolName: "task_batch_update",
					reason: `Batch update ${args.taskIds.length} task(s): ${previewTitles.join(", ")}${args.taskIds.length > 5 ? "…" : ""}`,
					agent,
					callId,
					signal
				});
				if (deps.gate?.isDisposed()) throw new TaskToolError("TASK_DISPOSED", "oh-my-task plugin is shutting down");
				if (approval === "unavailable") throw new TaskToolError("TASK_APPROVAL_REQUIRED", "User approval is unavailable; refusing batch task mutation.");
				if (approval === "denied") throw new TaskToolError("TASK_APPROVAL_DENIED", "User declined batch task mutation.");
				const res = deps.service.batchUpdateTasks({
					taskIds: args.taskIds,
					status: args.status,
					followUp,
					actorName: args.actorName,
					actorId: args.actorId,
					priority: args.priority,
					summary: args.summary,
					recordUndo: true
				});
				deps.events.emit({
					type: "tasks/changed",
					reason: "batch_updated",
					taskIds: res.updatedTasks.map((t) => t.id),
					counts: res.counts
				});
				const meta = {
					op: "batch_update",
					...res.undoId !== void 0 ? { undoId: res.undoId } : {},
					summary: detachString(`Batch updated ${res.updatedTasks.length} task(s)`),
					tasks: res.updatedTasks.slice(0, 10).map(toMetaTask)
				};
				return {
					content: JSON.stringify({
						updatedCount: res.updatedTasks.length,
						updatedTasks: res.updatedTasks.map(serializeTaskCompact),
						undoId: res.undoId,
						counts: res.counts
					}, null, 2),
					meta
				};
			})
		})
	];
}
// src/agent/main-chat-binding.ts
/**
* Register Task AI tools on `ctx.tools`, manage Main Chat global tool visibility live,
* strip read-only `sidechat:policy` from the Task workspace side assistant, and inject
* compact Follow-up Triad + IM-confirmation workflow guidance.
* @param ctx - Host Cordis context.
* @param deps - Host services.
* @returns Controller for live visibility sync.
*/
function installTaskAgentBinding(ctx, deps) {
	const hiddenMasks = /* @__PURE__ */ new Map();
	const trackedAgents = /* @__PURE__ */ new Set();
	const tools = createTaskTools({
		service: deps.service,
		events: deps.events,
		gate: deps.gate,
		requestApproval: async ({ toolName, reason, agent, callId, signal }) => {
			const approvalSvc = ctx.get("approval");
			if (approvalSvc === void 0 || agent === void 0) return "unavailable";
			const outcome = await approvalSvc.request({
				agent,
				toolName,
				...callId !== void 0 ? { callId } : {},
				reason,
				signal
			});
			if (outcome === "allowed-once") return "approved";
			if (outcome === "unavailable") return "unavailable";
			return "denied";
		}
	});
	const shouldExposeToAgent = (agent) => {
		if (deps.aiSessions.isTaskSideSession(agent.session.id)) return true;
		return deps.settings.getSnapshot().mainChatToolsEnabled;
	};
	const syncAgentVisibility = (agent) => {
		const visible = shouldExposeToAgent(agent);
		const existingMask = hiddenMasks.get(agent);
		if (visible) {
			if (existingMask !== void 0) {
				hiddenMasks.delete(agent);
				existingMask();
			}
			return;
		}
		if (existingMask === void 0 && agent.ctx.get("tools") !== void 0) try {
			hiddenMasks.set(agent, agent.ctx.tools.restrict({ deny: [...ALL_TASK_TOOL_NAMES] }));
		} catch (_unscopedAgentCtx) {}
	};
	ctx.inject(["tools"], (scope) => {
		for (const tool of tools) scope.effect(() => scope.tools.register(tool), `oh-my-task: tool ${tool.name}`);
		scope.on("agent/created", ({ agent }) => {
			trackedAgents.add(agent);
			syncAgentVisibility(agent);
		});
		scope.on("agent/disposed", ({ agent }) => {
			trackedAgents.delete(agent);
			const mask = hiddenMasks.get(agent);
			if (mask !== void 0) {
				hiddenMasks.delete(agent);
				mask();
			}
		});
		scope.effect(() => () => {
			for (const mask of hiddenMasks.values()) try {
				mask();
			} catch (_alreadyDisposed) {}
			hiddenMasks.clear();
			trackedAgents.clear();
		}, "oh-my-task: clear agent tool masks");
	});
	ctx.inject(["systemPrompt"], (scope) => {
		if (typeof scope.on === "function") {
			const clearSidechatPolicy = (assembly, context) => {
				const session = context?.session;
				if (session === void 0 || !Array.isArray(assembly?.sections)) return;
				if (!deps.aiSessions.isTaskSideSession(session.id)) return;
				for (const section of assembly.sections) if (section.name === "sidechat:policy") {
					section.text = "";
					section.replacement = "";
				}
			};
			scope.on("system-prompt/assemble", (async (assembly, context, next) => {
				clearSidechatPolicy(assembly, context);
				const result = typeof next === "function" ? await next() : assembly;
				clearSidechatPolicy(assembly, context);
				return result;
			}));
		}
		scope.effect(() => scope.systemPrompt.context({
			name: "oh-my-task:context",
			order: 118,
			interpolate: false,
			text: ({ agent }) => {
				if (agent === void 0 || !shouldExposeToAgent(agent)) return "";
				const isSide = deps.aiSessions.isTaskSideSession(agent.session.id);
				const lines = [
					isSide ? "## Task Follow-up Assistant (oh-my-task)" : "## Task Delegation Ledger (oh-my-task)",
					"Every unfinished tracked leaf task must specify a complete Follow-up Triad: concrete next action, current actor (\"我自己\" for Myself or a person name), and next follow-up date/time. When extracting tasks from meeting notes or chat, ask the user to fill missing triad fields or stage incomplete items with status=\"needs_clarification\".",
					"Cite tasks using clickable `task://<taskId>` links. When drafting follow-up messages for Feishu/WeCom/DingTalk, present the draft and get explicit user confirmation before invoking any IM connector, then record the outreach via `task_checkin` with source=\"im_sent\"."
				];
				if (isSide) try {
					const c = deps.service.getCounts();
					lines.push(`Current ledger snapshot: needs_clarification=${c.needsClarification}, overdue=${c.overdue}, due_today=${c.dueToday}, ball_in_my_court=${c.ballInMyCourt}, waiting_on_others=${c.waitingOnOthers}.`);
				} catch (_unavailableCounts) {}
				return lines.join("\n");
			}
		}), "oh-my-task: system prompt context");
	});
	return { syncAllAgents() {
		for (const agent of trackedAgents) syncAgentVisibility(agent);
	} };
}
// src/agent/task-session.ts
function isUnsupportedSideOriginError(error) {
	const msg = error instanceof Error ? error.message : String(error);
	return msg.includes("origin") && (msg.includes("side") || msg.includes("subagent"));
}
/**
* Manages the isolated `origin: 'side'` AI follow-up assistant session mounted on the right pane
* of the Task workspace page. Mounts the Host's default Agent preset by resolved string ID so
* installed plugins such as `oh-my-knowledge` and Feishu/WeCom/DingTalk connectors work seamlessly
* alongside `task_*` tools.
*
* All lifecycle transitions (`getOrCreateSession`, `createNewSession`, `disposeAll`) are serialized
* through a single promise chain so concurrent callers coalesce onto one live handle and shutdown
* reaches quiescence before releasing resources.
*/
var TaskAiSessionService = class {
	ctx;
	metaDir;
	mapPath;
	service;
	ownedSessionIds = /* @__PURE__ */ new Set();
	activeHandle;
	activeSessionId;
	lifecycleChain = Promise.resolve();
	loaded = false;
	disposed = false;
	supportsSideOrigin = true;
	constructor(ctx, metaDir, service) {
		this.ctx = ctx;
		this.metaDir = metaDir;
		this.mapPath = join(metaDir, "ai-session.json");
		this.service = service;
	}
	/**
	* Return `true` if `sessionId` is managed by the Task workspace side assistant.
	*/
	isTaskSideSession(sessionId) {
		return this.ownedSessionIds.has(sessionId) || this.activeSessionId === sessionId;
	}
	/**
	* Resume the persisted Task AI side session or create a fresh one if absent or pruned.
	*/
	getOrCreateSession() {
		return this.enqueueLifecycle(async () => {
			if (this.disposed) throw new TaskError("task/session-unavailable", "Task AI assistant service is disposed");
			await this.loadMap();
			if (this.disposed) throw new TaskError("task/session-unavailable", "Task AI assistant service is disposed");
			if (this.activeHandle !== void 0) return { sessionId: this.activeHandle.agent.session.id };
			if (this.activeSessionId !== void 0) {
				const resumed = await this.tryResume(this.activeSessionId);
				if (this.disposed) throw new TaskError("task/session-unavailable", "Task AI assistant service is disposed");
				if (resumed !== void 0) return { sessionId: resumed.agent.session.id };
			}
			return await this.createNewSessionInternal();
		});
	}
	/**
	* Start a clean Task AI side session and persist it as the active assistant session.
	*/
	createNewSession() {
		return this.enqueueLifecycle(() => this.createNewSessionInternal());
	}
	/**
	* Deliver a daily follow-up briefing generation prompt into the isolated Task AI assistant session.
	* Never sends external IM messages automatically (ADR-0003).
	*/
	async triggerBriefing(todayDate) {
		const { sessionId } = await this.getOrCreateSession();
		if (this.disposed) throw new TaskError("task/session-unavailable", "Task AI assistant service is disposed");
		const agent = this.activeHandle?.agent ?? this.ctx.get("agents")?.get(sessionId);
		if (agent === void 0) throw new TaskError("task/session-unavailable", "Could not resolve active Task AI assistant agent");
		const briefing = this.service.getDailyBriefing();
		const prompt = [
			`请为我生成 ${todayDate ?? briefing.todayDate} 的「每日任务跟进简报」。`,
			"请先调用 `task_briefing` 获取实时数据，然后按以下结构输出简洁可执行的简报：",
			"1. 待澄清事项（指出缺失的三要素并建议补齐方式）",
			"2. 已逾期与今日到期跟进清单（按紧急程度列出，附 `task://<id>` 链接）",
			"3. 目标截止临期/超期风险预警",
			"4. 按人汇总催办建议（为每位需要催办的同事起草简短礼貌的跟进消息草稿，待我确认后再决定是否发送，切勿自动发送任何外部 IM 消息）。"
		].join("\n");
		agent.followup({
			id: randomUUID(),
			role: "user",
			source: { kind: "user" },
			content: [{
				type: "text",
				text: prompt
			}]
		});
		return { sessionId };
	}
	/**
	* Stop new session admission, await any in-flight creation or resume, and dispose the active handle.
	*/
	disposeAll() {
		this.disposed = true;
		return this.enqueueLifecycle(async () => {
			const handle = this.activeHandle;
			this.activeHandle = void 0;
			this.activeSessionId = void 0;
			if (handle !== void 0) await handle.dispose().catch(() => void 0);
			this.ownedSessionIds.clear();
		});
	}
	enqueueLifecycle(op) {
		const run = this.lifecycleChain.then(op, op);
		this.lifecycleChain = run.then(() => void 0, () => void 0);
		return run;
	}
	async createNewSessionInternal() {
		if (this.disposed) throw new TaskError("task/session-unavailable", "Task AI assistant service is disposed");
		const agents = this.ctx.get("agents");
		if (agents === void 0) throw new TaskError("task/session-unavailable", "DSH agents service is unavailable in this Host composition");
		const sessionId = `session-${randomUUID()}`;
		await mkdir(this.metaDir, { recursive: true });
		if (this.disposed) throw new TaskError("task/session-unavailable", "Task AI assistant service is disposed");
		const agentOptions = this.resolveDefaultAgentOptions();
		const preset = await this.composeDefaultPreset();
		if (this.disposed) throw new TaskError("task/session-unavailable", "Task AI assistant service is disposed");
		this.ownedSessionIds.add(sessionId);
		const createWithOrigin = (useSideOrigin) => agents.create({
			sessionId,
			...agentOptions !== void 0 ? { agentOptions } : {},
			meta: {
				cwd: this.metaDir,
				...useSideOrigin ? { origin: "side" } : {},
				...preset.agentPreset !== void 0 ? { agentPreset: preset.agentPreset } : {}
			},
			setup: async (agentCtx) => {
				this.installDefaultModelSelection(agentCtx);
				await preset.mount(agentCtx);
			}
		});
		let handle;
		try {
			if (this.supportsSideOrigin) try {
				handle = await createWithOrigin(true);
			} catch (error) {
				if (!isUnsupportedSideOriginError(error)) throw error;
				this.supportsSideOrigin = false;
				handle = await createWithOrigin(false);
			}
			else handle = await createWithOrigin(false);
		} catch (error) {
			this.ownedSessionIds.delete(sessionId);
			throw error;
		}
		if (this.disposed) {
			this.ownedSessionIds.delete(sessionId);
			this.ownedSessionIds.delete(handle.agent.session.id);
			await handle.dispose().catch(() => void 0);
			throw new TaskError("task/session-unavailable", "Task AI assistant service is disposed");
		}
		const previous = this.activeHandle;
		this.activeHandle = handle;
		this.activeSessionId = handle.agent.session.id;
		this.ownedSessionIds.add(handle.agent.session.id);
		await this.persistMap();
		if (previous !== void 0 && previous !== handle) await previous.dispose().catch(() => void 0);
		return { sessionId: handle.agent.session.id };
	}
	async tryResume(sessionId) {
		const agents = this.ctx.get("agents");
		if (agents === void 0 || typeof agents.resume !== "function") return void 0;
		this.ownedSessionIds.add(sessionId);
		try {
			const agentOptions = this.resolveDefaultAgentOptions();
			const preset = await this.composeDefaultPreset();
			if (this.disposed) {
				this.ownedSessionIds.delete(sessionId);
				return;
			}
			const handle = await agents.resume({
				resumeSessionId: sessionId,
				...agentOptions !== void 0 ? { agentOptions } : {},
				setup: async (agentCtx) => {
					this.installDefaultModelSelection(agentCtx);
					await preset.mount(agentCtx);
				}
			});
			if (this.disposed) {
				this.ownedSessionIds.delete(sessionId);
				this.ownedSessionIds.delete(handle.agent.session.id);
				await handle.dispose().catch(() => void 0);
				return;
			}
			this.activeHandle = handle;
			this.activeSessionId = handle.agent.session.id;
			this.ownedSessionIds.add(handle.agent.session.id);
			return handle;
		} catch (_resumeFailed) {
			this.ownedSessionIds.delete(sessionId);
			this.activeSessionId = void 0;
			return;
		}
	}
	resolveDefaultAgentOptions() {
		const readSelection = () => {
			const defaultModel = this.ctx.get("agentDefaultModel");
			if (defaultModel === void 0 || typeof defaultModel.currentSelection !== "function") return void 0;
			return defaultModel.currentSelection();
		};
		if (readSelection() === void 0) return void 0;
		return {
			get provider() {
				return readSelection()?.provider;
			},
			get model() {
				return readSelection()?.model;
			},
			get reasoningEffort() {
				return readSelection()?.reasoningEffort;
			}
		};
	}
	installDefaultModelSelection(agentCtx) {
		if (typeof agentCtx.on !== "function") return;
		try {
			installModelSelection(agentCtx);
		} catch (_unsupportedSelection) {}
	}
	async composeDefaultPreset() {
		const presets = this.ctx.get("agentPresets");
		if (presets === void 0 || typeof presets.resolve !== "function" || typeof presets.mount !== "function") return { mount: async () => {} };
		try {
			const resolved = await presets.resolve(void 0);
			const presetId = typeof resolved?.id === "string" ? resolved.id.trim() : "";
			if (presetId === "") return { mount: async () => {} };
			return {
				agentPreset: presetId,
				mount: async (agentCtx) => {
					await presets.mount(agentCtx, presetId);
				}
			};
		} catch (error) {
			this.ctx.logger?.warn?.("[oh-my-task] Could not resolve default agent preset; continuing without preset", { error });
			return { mount: async () => {} };
		}
	}
	async loadMap() {
		if (this.loaded) return;
		this.loaded = true;
		try {
			const raw = await readFile(this.mapPath, "utf8");
			const parsed = JSON.parse(raw);
			if (typeof parsed.activeSessionId === "string" && parsed.activeSessionId.trim() !== "") this.activeSessionId = parsed.activeSessionId.trim();
		} catch (_missingOrCorrupt) {}
	}
	async persistMap() {
		await mkdir(this.metaDir, { recursive: true });
		const temp = `${this.mapPath}.${randomUUID()}.tmp`;
		const data = {
			version: 1,
			...this.activeSessionId !== void 0 ? { activeSessionId: this.activeSessionId } : {}
		};
		await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		await rename(temp, this.mapPath);
	}
};
// src/host/config.ts
const DEFAULT_DAILY_TIME = "09:00";
const DEFAULT_POLL_SECONDS = 30;
/** Cordis schema validating `oh-my-task` configuration at load time. */
const Config = Schema.object({
	storageDir: Schema.string().description("Directory storing tasks.sqlite. Defaults to <dshHome>/storage/oh-my-task."),
	mainChatToolsEnabled: Schema.boolean().default(true).description("Expose task_* AI tools globally in Main Chat sessions by default."),
	dailyReminderEnabled: Schema.boolean().default(true).description("Send one daily summary notification when overdue, due-today, or clarification tasks exist."),
	dailyReminderTime: Schema.string().default(DEFAULT_DAILY_TIME).description("Local wall-clock HH:mm time for the daily summary notification."),
	dailyAiBriefingEnabled: Schema.boolean().default(false).description("Automatically generate a daily AI follow-up briefing in the Task sidebar assistant."),
	dailyAiBriefingTime: Schema.string().default(DEFAULT_DAILY_TIME).description("Local wall-clock HH:mm time for the automatic daily AI briefing."),
	reminderPollSeconds: Schema.natural().min(10).max(3600).default(DEFAULT_POLL_SECONDS).description("Polling interval in seconds for due follow-up and daily schedule checks.")
});
/**
* Resolve DSH home directory from environment or user home.
* @param env - Process environment mapping.
* @returns Absolute DSH home path.
*/
function resolveDshHome(env = process.env) {
	return env.DSH_HOME !== void 0 && env.DSH_HOME.trim() !== "" ? resolve(env.DSH_HOME.trim()) : join(homedir(), ".dsh");
}
/**
* Resolve an optional user storage directory path against `dshHome`.
* @param raw - User-supplied path string or undefined.
* @param dshHome - Base DSH home directory.
* @returns Normalized absolute storage directory path.
*/
function resolveStorageDir(raw, dshHome) {
	const trimmed = raw?.trim() ?? "";
	if (trimmed === "") return join(dshHome, "storage", "oh-my-task");
	return isAbsolute(trimmed) ? normalize(trimmed) : resolve(dshHome, trimmed);
}
/**
* Validate and resolve raw plugin config into concrete runtime defaults.
* @param input - Partial plugin config supplied by Cordis.
* @param env - Process environment mapping.
* @returns Resolved configuration object.
*/
function resolveTaskConfig(input = {}, env = process.env) {
	const dshHome = resolveDshHome(env);
	const metaDir = join(dshHome, "storage", "oh-my-task");
	const storageDir = resolveStorageDir(input.storageDir, dshHome);
	const mainChatToolsEnabled = input.mainChatToolsEnabled ?? true;
	const dailyReminderEnabled = input.dailyReminderEnabled ?? true;
	const dailyReminderTime = (input.dailyReminderTime ?? DEFAULT_DAILY_TIME).trim();
	const dailyAiBriefingEnabled = input.dailyAiBriefingEnabled ?? false;
	const dailyAiBriefingTime = (input.dailyAiBriefingTime ?? DEFAULT_DAILY_TIME).trim();
	const reminderPollSeconds = input.reminderPollSeconds ?? DEFAULT_POLL_SECONDS;
	if (parseTimeHm(dailyReminderTime) === null) throw new TaskError("task/bad-request", `oh-my-task: invalid dailyReminderTime "${dailyReminderTime}" (expected HH:mm)`);
	if (parseTimeHm(dailyAiBriefingTime) === null) throw new TaskError("task/bad-request", `oh-my-task: invalid dailyAiBriefingTime "${dailyAiBriefingTime}" (expected HH:mm)`);
	if (!Number.isInteger(reminderPollSeconds) || reminderPollSeconds < 10 || reminderPollSeconds > 3600) throw new TaskError("task/bad-request", `oh-my-task: invalid reminderPollSeconds "${String(reminderPollSeconds)}" (expected 10-3600)`);
	return {
		dshHome,
		metaDir,
		storageDir,
		mainChatToolsEnabled,
		dailyReminderEnabled,
		dailyReminderTime,
		dailyAiBriefingEnabled,
		dailyAiBriefingTime,
		reminderPollSeconds
	};
}
// src/host/events-stream.ts
const encoder = new TextEncoder();
/**
* In-process Server-Sent Events hub broadcasting live task, badge, and reminder updates
* to connected Web and Desktop clients.
*/
var TaskEventBus = class {
	clients = /* @__PURE__ */ new Set();
	closed = false;
	pingTimer;
	/**
	* Create a new SSE `Response` subscribed to this event bus.
	* @param signal - Optional HTTP request abort signal.
	* @returns Streaming `text/event-stream` response.
	*/
	createResponse(signal) {
		if (this.closed) return new Response("", { status: 503 });
		let controllerRef;
		const cleanup = () => {
			if (controllerRef !== void 0) {
				this.clients.delete(controllerRef);
				controllerRef = void 0;
			}
			this.stopPingIfIdle();
		};
		const stream = new ReadableStream({
			start: (controller) => {
				controllerRef = controller;
				this.clients.add(controller);
				this.ensurePingTimer();
				try {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify({
						type: "ping",
						ts: Date.now()
					})}\n\n`));
				} catch (_streamClosed) {
					cleanup();
				}
				if (signal !== void 0) {
					if (signal.aborted) {
						cleanup();
						try {
							controller.close();
						} catch (_alreadyClosed) {}
					} else signal.addEventListener("abort", () => {
						cleanup();
						try {
							controller.close();
						} catch (_alreadyClosed) {}
					}, { once: true });
				}
			},
			cancel: () => {
				cleanup();
			}
		});
		return new Response(stream, {
			status: 200,
			headers: {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache, no-transform",
				connection: "keep-alive"
			}
		});
	}
	/**
	* Broadcast a domain event to every active SSE subscriber.
	* @param event - Typed stream payload.
	*/
	emit(event) {
		if (this.closed || this.clients.size === 0) return;
		const chunk = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
		for (const client of [...this.clients]) try {
			client.enqueue(chunk);
		} catch (_brokenSubscriber) {
			this.clients.delete(client);
		}
		this.stopPingIfIdle();
	}
	/**
	* Close all active SSE streams and release the keepalive timer during Host shutdown.
	*/
	close() {
		this.closed = true;
		if (this.pingTimer !== void 0) {
			clearInterval(this.pingTimer);
			this.pingTimer = void 0;
		}
		for (const client of [...this.clients]) try {
			client.close();
		} catch (_alreadyClosed) {}
		this.clients.clear();
	}
	ensurePingTimer() {
		if (this.pingTimer !== void 0 || this.closed) return;
		this.pingTimer = setInterval(() => {
			this.emit({
				type: "ping",
				ts: Date.now()
			});
		}, 25e3);
		this.pingTimer.unref?.();
	}
	stopPingIfIdle() {
		if (this.clients.size === 0 && this.pingTimer !== void 0) {
			clearInterval(this.pingTimer);
			this.pingTimer = void 0;
		}
	}
};
// src/host/reminder-scheduler.ts
/**
* Managed Host polling scheduler driving tiered follow-up notifications:
* 1. Exact-time (`kind === 'datetime'`) task reminders (deduped per task + scheduled timestamp)
* 2. One daily summary notification at `dailyReminderTime` when actionable tasks exist
* 3. Optional automatic daily AI briefing delivered to the isolated Task AI assistant at `dailyAiBriefingTime`
*/
var ReminderScheduler = class {
	deps;
	now;
	timer;
	pollIntervalMs = 3e4;
	running = false;
	disposed = false;
	inflight;
	constructor(deps) {
		this.deps = deps;
		this.now = deps.now ?? (() => Date.now());
	}
	/**
	* Start (or reschedule) the polling loop based on current settings.
	*/
	start() {
		if (this.disposed) return;
		const nextMs = Math.max(10, this.deps.getSettings().reminderPollSeconds) * 1e3;
		if (this.timer !== void 0 && this.pollIntervalMs === nextMs) return;
		this.stopTimer();
		this.pollIntervalMs = nextMs;
		this.timer = setInterval(() => {
			this.tick();
		}, nextMs);
		this.timer.unref?.();
		this.tick();
	}
	/**
	* Re-apply polling interval after live settings updates.
	*/
	reschedule() {
		if (this.disposed) return;
		this.stopTimer();
		this.start();
	}
	/**
	* Execute one evaluation pass (safe to call directly in unit tests).
	*/
	async tick() {
		if (this.disposed || this.running) return;
		this.running = true;
		const run = this.evaluate();
		this.inflight = run;
		try {
			await run;
		} finally {
			this.running = false;
			if (this.inflight === run) this.inflight = void 0;
		}
	}
	/**
	* Stop scheduling new passes and await any in-flight evaluation pass.
	*/
	async dispose() {
		this.disposed = true;
		this.stopTimer();
		if (this.inflight !== void 0) await this.inflight.catch(() => void 0);
	}
	stopTimer() {
		if (this.timer !== void 0) {
			clearInterval(this.timer);
			this.timer = void 0;
		}
	}
	async evaluate() {
		const nowMs = this.now();
		const todayDate = formatLocalDate(nowMs);
		const currentHm = formatLocalTime(nowMs);
		const settings = this.deps.getSettings();
		try {
			const dueTasks = this.deps.service.findDueExactTasks();
			for (const task of dueTasks) {
				if (this.disposed) return;
				if (task.followUp?.kind !== "datetime") continue;
				const markKey = `exact:${task.id}:${task.followUp.at}`;
				if (this.deps.service.hasReminderMark(markKey)) continue;
				this.deps.service.setReminderMark(markKey, nowMs);
				this.deps.events.emit({
					type: "reminder/due",
					taskId: task.id,
					title: task.title,
					nextAction: task.nextAction ?? "",
					actorName: task.actor?.name ?? "",
					followUpLabel: formatFollowUpLabel(task.followUp) ?? "",
					firedAt: nowMs
				});
			}
		} catch (error) {
			this.deps.onWarn?.("Failed while evaluating exact-time task reminders", error);
		}
		if (settings.dailyReminderEnabled && currentHm >= settings.dailyReminderTime) try {
			const markKey = `daily_notice:${todayDate}`;
			if (!this.deps.service.hasReminderMark(markKey)) {
				const counts = this.deps.service.getCounts();
				if (counts.badgeTotal > 0) {
					this.deps.service.setReminderMark(markKey, nowMs);
					this.deps.events.emit({
						type: "reminder/daily-summary",
						todayDate,
						counts,
						firedAt: nowMs
					});
				}
			}
		} catch (error) {
			this.deps.onWarn?.("Failed while evaluating daily summary reminder", error);
		}
		if (settings.dailyAiBriefingEnabled && currentHm >= settings.dailyAiBriefingTime && this.deps.onTriggerDailyAiBriefing !== void 0) {
			const markKey = `daily_briefing:${todayDate}`;
			if (!this.deps.service.hasReminderMark(markKey)) try {
				const sessionId = await this.deps.onTriggerDailyAiBriefing(todayDate);
				if (sessionId !== void 0 && !this.disposed) {
					this.deps.service.setReminderMark(markKey, nowMs);
					this.deps.events.emit({
						type: "briefing/ready",
						todayDate,
						sessionId,
						firedAt: nowMs
					});
				}
			} catch (error) {
				this.deps.onWarn?.("Failed while triggering daily AI follow-up briefing", error);
			}
		}
	}
};
// src/host/exporter.ts
const STATUS_ZH = {
	needs_clarification: "待澄清",
	tracking: "跟进中",
	blocked: "已阻塞",
	on_hold: "暂缓搁置",
	completed: "已完成",
	cancelled: "已取消"
};
function renderTaskMarkdownLine(task) {
	const statusLabel = STATUS_ZH[task.status] ?? task.status;
	const actor = task.actor?.name ?? "未指定";
	const owner = task.owner !== null && task.owner.id !== task.actor?.id ? `（总负责：${task.owner.name}）` : "";
	const next = task.nextAction ?? "（待澄清下一步）";
	const when = formatFollowUpLabel(task.effectiveFollowUp) ?? "（待定）";
	const deadline = task.deadlineDate !== null ? ` ｜ 截止：${task.deadlineDate}` : "";
	const proj = task.projectName !== null ? `[${task.projectName}] ` : "";
	const parent = task.parentTitle !== null ? `↳ ${task.parentTitle} / ` : "";
	const last = task.lastCheckinSummary !== null ? `\n  - 最近跟进：${task.lastCheckinSummary}` : "";
	return `- **[${task.priority.toUpperCase()} · ${statusLabel}] ${proj}${parent}${task.title}**\n  - 下一步：${next} ｜ 行动人：${actor}${owner} ｜ 下次跟进：${when}${deadline}${last}`;
}
/**
* Generate a portable Markdown ledger or structured JSON backup snapshot from {@link TaskDomainService}.
* @param service - Domain service instance.
* @param options - Output format and archive inclusion toggle.
* @returns Export payload ready for RPC return or browser download.
*/
function generateTaskExport(service, options) {
	const generatedAt = Date.now();
	const stamp = formatLocalDate(generatedAt);
	const includeArchive = options.includeArchive ?? false;
	if (options.format === "json") {
		const raw = service.exportRawSnapshot(includeArchive);
		const payload = {
			schema: "oh-my-task.export.v1",
			generatedAt,
			generatedAtLocal: `${stamp} ${formatLocalTime(generatedAt)}`,
			includeArchive,
			...raw
		};
		return {
			format: "json",
			filename: `oh-my-task-${stamp}.json`,
			mimeType: "application/json; charset=utf-8",
			content: `${JSON.stringify(payload, null, 2)}\n`,
			generatedAt
		};
	}
	const briefing = service.getDailyBriefing();
	const active = service.queryTasks({
		view: "all_active",
		limit: 500
	});
	const lines = [
		`# 任务交办与跟进台账（${stamp} ${formatLocalTime(generatedAt)}）`,
		"",
		`> 待澄清：${briefing.counts.needsClarification} ｜ 已逾期：${briefing.counts.overdue} ｜ 今日到期：${briefing.counts.dueToday} ｜ 球在我手里：${briefing.counts.ballInMyCourt} ｜ 等他人推进：${briefing.counts.waitingOnOthers}`,
		""
	];
	if (briefing.needsClarification.length > 0) {
		lines.push("## 待澄清（需尽快补齐三要素）", "");
		for (const t of briefing.needsClarification) lines.push(renderTaskMarkdownLine(t));
		lines.push("");
	}
	if (briefing.overdue.length > 0) {
		lines.push("## 已逾期", "");
		for (const t of briefing.overdue) lines.push(renderTaskMarkdownLine(t));
		lines.push("");
	}
	if (briefing.dueToday.length > 0) {
		lines.push("## 今日到期", "");
		for (const t of briefing.dueToday) lines.push(renderTaskMarkdownLine(t));
		lines.push("");
	}
	if (briefing.byPerson.length > 0) {
		lines.push("## 按人汇总（未完成叶子任务）", "");
		for (const group of briefing.byPerson) {
			const imHint = group.person.imHandle !== "" ? `（${group.person.imChannel ?? "IM"}: ${group.person.imHandle}）` : "";
			lines.push(`### ${group.person.name}${imHint} — 共 ${group.activeCount} 项（逾期 ${group.overdueCount} / 今日 ${group.dueTodayCount}）`, "");
			for (const t of group.tasks) lines.push(renderTaskMarkdownLine(t));
			lines.push("");
		}
	}
	const upcoming = active.items.filter((t) => t.isLeaf && t.dueBucket === "upcoming");
	if (upcoming.length > 0) {
		lines.push("## 后续排期", "");
		for (const t of upcoming) lines.push(renderTaskMarkdownLine(t));
		lines.push("");
	}
	if (includeArchive) {
		const archived = service.queryTasks({
			view: "archive",
			limit: 500
		});
		if (archived.items.length > 0) {
			lines.push("## 已完结归档", "");
			for (const t of archived.items) lines.push(renderTaskMarkdownLine(t));
			lines.push("");
		}
	}
	return {
		format: "markdown",
		filename: `oh-my-task-${stamp}.md`,
		mimeType: "text/markdown; charset=utf-8",
		content: `${lines.join("\n")}\n`,
		generatedAt
	};
}
// src/host/rpc.ts
function errorToJsonResponse(error) {
	if (error instanceof TaskError) return Response.json({
		ok: false,
		error: {
			code: error.code,
			message: error.message,
			details: error.details
		}
	}, { status: httpStatusForTaskError(error.code) });
	if (error instanceof ZodError) return Response.json({
		ok: false,
		error: {
			code: "task/bad-request",
			message: error.issues.map((i) => `${i.path.join(".") || "payload"}: ${i.message}`).join("; "),
			details: { issues: error.issues }
		}
	}, { status: 400 });
	const message = error instanceof Error ? error.message : "Unexpected server error";
	const rawCode = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "task/internal";
	return Response.json({
		ok: false,
		error: {
			code: rawCode,
			message,
			details: {}
		}
	}, { status: 500 });
}
/**
* Register authenticated `/api/oh-my-task/*` Fetch routes and fallback `connection.rpc` channel.
* @param ctx - Cordis Host context.
* @param deps - Host services.
*/
function registerTaskHostTransport(ctx, deps) {
	const { service, settings, events } = deps;
	const dispatchRpc = async (method, rawPayload) => {
		const run = async () => {
			if (deps.gate?.isDisposed()) throw new TaskError("task/disposed", "oh-my-task plugin is shutting down");
			const payload = rawPayload ?? {};
			switch (method) {
				case TASK_RPC_METHODS.ping: return {
					plugin: "oh-my-task",
					version: deps.pluginVersion,
					readyAt: deps.readyAt,
					storagePath: service.getStoragePath()
				};
				case TASK_RPC_METHODS.settingsGet:
					await settings.load();
					return settings.toRpcSnapshot();
				case TASK_RPC_METHODS.settingsUpdate: {
					const input = settingsUpdateRequestSchema.parse(payload);
					const { storageDirChanged } = await settings.update(input);
					await deps.onSettingsChanged(storageDirChanged);
					events.emit({ type: "settings/changed" });
					if (storageDirChanged) events.emit({
						type: "tasks/changed",
						reason: "storage_reopened",
						counts: service.getCounts()
					});
					return settings.toRpcSnapshot();
				}
				case TASK_RPC_METHODS.countsGet: return service.getCounts();
				case TASK_RPC_METHODS.tasksQuery: {
					const input = tasksQueryRequestSchema.parse(payload);
					return service.queryTasks(input);
				}
				case TASK_RPC_METHODS.tasksDetail: {
					const input = tasksDetailRequestSchema.parse(payload);
					return service.getTaskDetail(input.taskId);
				}
				case TASK_RPC_METHODS.tasksCreate: {
					const input = tasksCreateRequestSchema.parse(payload);
					const res = service.createTask(input);
					events.emit({
						type: "tasks/changed",
						reason: "created",
						taskIds: [res.task.id],
						counts: res.counts
					});
					return res;
				}
				case TASK_RPC_METHODS.tasksUpdate: {
					const input = tasksUpdateRequestSchema.parse(payload);
					const res = service.updateTask(input);
					events.emit({
						type: "tasks/changed",
						reason: "updated",
						taskIds: [res.task.id],
						counts: res.counts
					});
					return res;
				}
				case TASK_RPC_METHODS.tasksCheckin: {
					const input = tasksCheckinRequestSchema.parse(payload);
					const res = service.checkinTask(input);
					events.emit({
						type: "tasks/changed",
						reason: "checkin",
						taskIds: [res.task.id],
						counts: res.counts
					});
					return res;
				}
				case TASK_RPC_METHODS.tasksComplete: {
					const input = tasksCompleteRequestSchema.parse(payload);
					const res = service.completeTask(input);
					events.emit({
						type: "tasks/changed",
						reason: "completed",
						taskIds: [res.task.id],
						counts: res.counts
					});
					return res;
				}
				case TASK_RPC_METHODS.tasksCancel: {
					const input = tasksCancelRequestSchema.parse(payload);
					const res = service.cancelTask(input);
					events.emit({
						type: "tasks/changed",
						reason: "cancelled",
						taskIds: [res.task.id],
						counts: res.counts
					});
					return res;
				}
				case TASK_RPC_METHODS.tasksReopen: {
					const input = tasksReopenRequestSchema.parse(payload);
					const res = service.reopenTask(input);
					events.emit({
						type: "tasks/changed",
						reason: "reopened",
						taskIds: [res.task.id],
						counts: res.counts
					});
					return res;
				}
				case TASK_RPC_METHODS.tasksDelete: {
					const input = tasksDeleteRequestSchema.parse(payload);
					const res = service.deleteTask(input);
					events.emit({
						type: "tasks/changed",
						reason: "deleted",
						taskIds: res.deletedTaskIds,
						counts: res.counts
					});
					return res;
				}
				case TASK_RPC_METHODS.tasksPromoteSubtask: {
					const input = tasksPromoteSubtaskRequestSchema.parse(payload);
					const res = service.promoteSubtask(input.taskId);
					events.emit({
						type: "tasks/changed",
						reason: "promoted",
						taskIds: [res.task.id],
						counts: res.counts
					});
					return res;
				}
				case TASK_RPC_METHODS.tasksBatchUpdate: {
					const input = tasksBatchUpdateRequestSchema.parse(payload);
					const res = service.batchUpdateTasks(input);
					events.emit({
						type: "tasks/changed",
						reason: "batch_updated",
						taskIds: res.updatedTasks.map((t) => t.id),
						counts: res.counts
					});
					return res;
				}
				case TASK_RPC_METHODS.briefingGet: return service.getDailyBriefing();
				case TASK_RPC_METHODS.peopleList: {
					const input = peopleListRequestSchema.parse(payload);
					return service.listPeople(input.includeArchived ?? false);
				}
				case TASK_RPC_METHODS.peopleUpsert: {
					const input = peopleUpsertRequestSchema.parse(payload);
					const person = service.upsertPerson(input);
					events.emit({
						type: "people/changed",
						reason: "upserted",
						personId: person.id
					});
					return person;
				}
				case TASK_RPC_METHODS.peopleMerge: {
					const input = peopleMergeRequestSchema.parse(payload);
					const person = service.mergePeople(input.sourcePersonId, input.targetPersonId);
					events.emit({
						type: "people/changed",
						reason: "merged",
						personId: person.id
					});
					events.emit({
						type: "tasks/changed",
						reason: "people_merged",
						counts: service.getCounts()
					});
					return person;
				}
				case TASK_RPC_METHODS.peopleArchive: {
					const input = peopleArchiveRequestSchema.parse(payload);
					const person = service.archivePerson(input.personId, input.archived);
					events.emit({
						type: "people/changed",
						reason: "archived",
						personId: person.id
					});
					return person;
				}
				case TASK_RPC_METHODS.projectsList: {
					const input = projectsListRequestSchema.parse(payload);
					return service.listProjects(input.includeArchived ?? false);
				}
				case TASK_RPC_METHODS.projectsUpsert: {
					const input = projectsUpsertRequestSchema.parse(payload);
					const project = service.upsertProject(input);
					events.emit({
						type: "projects/changed",
						reason: "upserted",
						projectId: project.id
					});
					return project;
				}
				case TASK_RPC_METHODS.projectsArchive: {
					const input = projectsArchiveRequestSchema.parse(payload);
					const project = service.archiveProject(input.projectId, input.archived);
					events.emit({
						type: "projects/changed",
						reason: "archived",
						projectId: project.id
					});
					return project;
				}
				case TASK_RPC_METHODS.undoStatus: {
					const input = undoStatusRequestSchema.parse(payload);
					return service.getUndoStatus(input.undoId);
				}
				case TASK_RPC_METHODS.undoRevert: {
					const input = undoRevertRequestSchema.parse(payload);
					const res = service.revertUndo(input.undoId);
					events.emit({
						type: "tasks/changed",
						reason: "undo_reverted",
						counts: res.counts
					});
					return res;
				}
				case TASK_RPC_METHODS.undoList: return service.listUndoEntries(30);
				case TASK_RPC_METHODS.exportGenerate: {
					const input = exportGenerateRequestSchema.parse(payload);
					return generateTaskExport(service, input);
				}
				case TASK_RPC_METHODS.aiSessionGetOrCreate: return await deps.aiSessions.getOrCreateSession();
				case TASK_RPC_METHODS.aiSessionCreateNew: return await deps.aiSessions.createNewSession();
				case TASK_RPC_METHODS.aiSessionTriggerBriefing: return await deps.aiSessions.triggerBriefing();
				default: throw new TaskError("task/unknown-method", `Unknown RPC method "${method}"`, { method });
			}
		};
		return deps.gate !== void 0 ? await deps.gate.runTracked(run) : await run();
	};
	ctx.inject(["connection", "webServer"], (scope) => {
		if (scope.connection.fetch !== void 0 || scope.connection.rpc === void 0) return;
		scope.effect(() => scope.connection.rpc.handle(TASK_RPC_CHANNEL, async (method, payload, _signal, peer) => {
			if (peer.principal.kind !== "owner") return {
				ok: false,
				error: {
					code: "task/approval-denied",
					message: "Only owner sessions may access oh-my-task RPC",
					details: {}
				}
			};
			try {
				return {
					ok: true,
					value: await dispatchRpc(method, payload)
				};
			} catch (error) {
				if (error instanceof TaskError) return {
					ok: false,
					error: {
						code: error.code,
						message: error.message,
						details: error.details
					}
				};
				if (error instanceof ZodError) return {
					ok: false,
					error: {
						code: "task/bad-request",
						message: error.issues.map((i) => `${i.path.join(".") || "payload"}: ${i.message}`).join("; "),
						details: {}
					}
				};
				return {
					ok: false,
					error: {
						code: "task/bad-request",
						message: error instanceof Error ? error.message : "Unexpected server error",
						details: {}
					}
				};
			}
		}), "oh-my-task: fallback rpc handler");
	});
	ctx.inject(["connection"], (scope) => {
		if (scope.connection.fetch === void 0) return;
		scope.effect(() => scope.connection.fetch.register({
			path: TASK_FETCH_ROUTES.rpc,
			methods: ["POST"],
			requestBody: "buffered",
			fetch: async (request) => {
				if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return Response.json({
					ok: false,
					error: {
						code: "task/bad-request",
						message: "Content-Type must be application/json",
						details: {}
					}
				}, { status: 415 });
				let body;
				try {
					body = await request.json();
				} catch (_invalidJson) {
					return Response.json({
						ok: false,
						error: {
							code: "task/bad-request",
							message: "Invalid JSON request body",
							details: {}
						}
					}, { status: 400 });
				}
				if (typeof body?.method !== "string" || body.method.trim() === "") return Response.json({
					ok: false,
					error: {
						code: "task/bad-request",
						message: "Missing RPC method",
						details: {}
					}
				}, { status: 400 });
				try {
					const value = await dispatchRpc(body.method, body.payload);
					return Response.json({
						ok: true,
						value
					}, { status: 200 });
				} catch (error) {
					return errorToJsonResponse(error);
				}
			}
		}), "oh-my-task: fetch rpc route");
		scope.effect(() => scope.connection.fetch.register({
			path: TASK_FETCH_ROUTES.events,
			methods: ["GET"],
			requestBody: "buffered",
			fetch: async (request) => events.createResponse(request.signal)
		}), "oh-my-task: fetch sse route");
		scope.effect(() => scope.connection.fetch.register({
			path: TASK_FETCH_ROUTES.export,
			methods: ["GET", "HEAD"],
			requestBody: "buffered",
			fetch: async (request) => {
				const run = async () => {
					if (deps.gate?.isDisposed()) throw new TaskError("task/disposed", "oh-my-task plugin is shutting down");
					const url = new URL(request.url);
					const rawFormat = url.searchParams.get("format") === "json" ? "json" : "markdown";
					const includeArchive = url.searchParams.get("includeArchive") === "1" || url.searchParams.get("includeArchive") === "true";
					const exported = generateTaskExport(service, {
						format: rawFormat,
						includeArchive
					});
					const headers = new Headers({
						"content-type": exported.mimeType,
						"content-disposition": `attachment; filename="${exported.filename}"`,
						"cache-control": "no-store"
					});
					if (request.method === "HEAD") return new Response(null, {
						status: 200,
						headers
					});
					return new Response(exported.content, {
						status: 200,
						headers
					});
				};
				try {
					return deps.gate !== void 0 ? await deps.gate.runTracked(run) : await run();
				} catch (error) {
					return errorToJsonResponse(error);
				}
			}
		}), "oh-my-task: fetch export route");
	});
}
// src/host/settings-store.ts
/**
* Live-configurable settings store persisted at `<dshHome>/storage/oh-my-task/settings.json`.
* Keeps plugin configuration changes independent of the active SQLite path so switching `storageDir`
* survives restarts cleanly.
*/
var TaskSettingsStore = class {
	filePath;
	defaults;
	dshHome;
	current;
	loaded = false;
	writeChain = Promise.resolve();
	constructor(config) {
		this.dshHome = config.dshHome;
		this.filePath = join(config.metaDir, "settings.json");
		this.defaults = {
			storageDir: config.storageDir,
			mainChatToolsEnabled: config.mainChatToolsEnabled,
			dailyReminderEnabled: config.dailyReminderEnabled,
			dailyReminderTime: config.dailyReminderTime,
			dailyAiBriefingEnabled: config.dailyAiBriefingEnabled,
			dailyAiBriefingTime: config.dailyAiBriefingTime,
			reminderPollSeconds: config.reminderPollSeconds
		};
		this.current = { ...this.defaults };
	}
	/**
	* Synchronously read the latest in-memory settings snapshot.
	* @returns Current effective settings.
	*/
	getSnapshot() {
		return { ...this.current };
	}
	/**
	* Build the full RPC snapshot including both active values and baseline defaults.
	* @returns Snapshot ready for the Plugin Config Panel.
	*/
	toRpcSnapshot() {
		return {
			...this.current,
			defaults: { ...this.defaults }
		};
	}
	/**
	* Load persisted overrides from disk once (tolerating absent files).
	* @returns Effective live settings.
	*/
	async load() {
		if (this.loaded) return this.getSnapshot();
		this.loaded = true;
		let raw;
		try {
			raw = await readFile(this.filePath, "utf8");
		} catch (error) {
			if (error.code === "ENOENT") return this.getSnapshot();
			throw new TaskError("task/storage-error", "Failed to read plugin settings", {}, { cause: error });
		}
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (_corruptJson) {
			return this.getSnapshot();
		}
		this.current = this.mergePersisted(parsed);
		return this.getSnapshot();
	}
	/**
	* Validate, apply, and atomically persist a settings patch.
	* @param patch - Partial settings update.
	* @returns Updated settings and whether `storageDir` changed.
	*/
	async update(patch) {
		let result;
		const run = this.writeChain.then(async () => {
			result = await this.updateInternal(patch);
		});
		this.writeChain = run.catch(() => void 0);
		await run;
		return result;
	}
	async updateInternal(patch) {
		await this.load();
		const prev = this.current;
		let nextStorageDir = prev.storageDir;
		if (patch.storageDir !== void 0) {
			if (patch.storageDir === null || patch.storageDir.trim() === "") nextStorageDir = this.defaults.storageDir;
			else nextStorageDir = resolveStorageDir(patch.storageDir, this.dshHome);
		}
		const nextDailyReminderTime = patch.dailyReminderTime ?? prev.dailyReminderTime;
		if (parseTimeHm(nextDailyReminderTime) === null) throw new TaskError("task/bad-request", `Invalid dailyReminderTime "${nextDailyReminderTime}"`);
		const nextBriefingTime = patch.dailyAiBriefingTime ?? prev.dailyAiBriefingTime;
		if (parseTimeHm(nextBriefingTime) === null) throw new TaskError("task/bad-request", `Invalid dailyAiBriefingTime "${nextBriefingTime}"`);
		const nextPoll = patch.reminderPollSeconds ?? prev.reminderPollSeconds;
		if (!Number.isInteger(nextPoll) || nextPoll < 10 || nextPoll > 3600) throw new TaskError("task/bad-request", `Invalid reminderPollSeconds "${String(nextPoll)}"`);
		const next = {
			storageDir: nextStorageDir,
			mainChatToolsEnabled: patch.mainChatToolsEnabled ?? prev.mainChatToolsEnabled,
			dailyReminderEnabled: patch.dailyReminderEnabled ?? prev.dailyReminderEnabled,
			dailyReminderTime: nextDailyReminderTime,
			dailyAiBriefingEnabled: patch.dailyAiBriefingEnabled ?? prev.dailyAiBriefingEnabled,
			dailyAiBriefingTime: nextBriefingTime,
			reminderPollSeconds: nextPoll
		};
		const fileData = {
			version: 1,
			...next.storageDir !== this.defaults.storageDir ? { storageDir: next.storageDir } : {},
			...next.mainChatToolsEnabled !== this.defaults.mainChatToolsEnabled ? { mainChatToolsEnabled: next.mainChatToolsEnabled } : {},
			...next.dailyReminderEnabled !== this.defaults.dailyReminderEnabled ? { dailyReminderEnabled: next.dailyReminderEnabled } : {},
			...next.dailyReminderTime !== this.defaults.dailyReminderTime ? { dailyReminderTime: next.dailyReminderTime } : {},
			...next.dailyAiBriefingEnabled !== this.defaults.dailyAiBriefingEnabled ? { dailyAiBriefingEnabled: next.dailyAiBriefingEnabled } : {},
			...next.dailyAiBriefingTime !== this.defaults.dailyAiBriefingTime ? { dailyAiBriefingTime: next.dailyAiBriefingTime } : {},
			...next.reminderPollSeconds !== this.defaults.reminderPollSeconds ? { reminderPollSeconds: next.reminderPollSeconds } : {}
		};
		await mkdir(dirname(this.filePath), { recursive: true });
		const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
		await writeFile(tempPath, `${JSON.stringify(fileData, null, 2)}\n`, "utf8");
		await rename(tempPath, this.filePath);
		this.current = next;
		return {
			settings: this.getSnapshot(),
			storageDirChanged: prev.storageDir !== next.storageDir
		};
	}
	mergePersisted(parsed) {
		const storageDir = typeof parsed.storageDir === "string" && parsed.storageDir.trim() !== "" ? resolveStorageDir(parsed.storageDir, this.dshHome) : this.defaults.storageDir;
		const dailyReminderTime = typeof parsed.dailyReminderTime === "string" && parseTimeHm(parsed.dailyReminderTime) !== null ? parsed.dailyReminderTime.trim() : this.defaults.dailyReminderTime;
		const dailyAiBriefingTime = typeof parsed.dailyAiBriefingTime === "string" && parseTimeHm(parsed.dailyAiBriefingTime) !== null ? parsed.dailyAiBriefingTime.trim() : this.defaults.dailyAiBriefingTime;
		const reminderPollSeconds = typeof parsed.reminderPollSeconds === "number" && Number.isInteger(parsed.reminderPollSeconds) && parsed.reminderPollSeconds >= 10 && parsed.reminderPollSeconds <= 3600 ? parsed.reminderPollSeconds : this.defaults.reminderPollSeconds;
		return {
			storageDir,
			mainChatToolsEnabled: typeof parsed.mainChatToolsEnabled === "boolean" ? parsed.mainChatToolsEnabled : this.defaults.mainChatToolsEnabled,
			dailyReminderEnabled: typeof parsed.dailyReminderEnabled === "boolean" ? parsed.dailyReminderEnabled : this.defaults.dailyReminderEnabled,
			dailyReminderTime,
			dailyAiBriefingEnabled: typeof parsed.dailyAiBriefingEnabled === "boolean" ? parsed.dailyAiBriefingEnabled : this.defaults.dailyAiBriefingEnabled,
			dailyAiBriefingTime,
			reminderPollSeconds
		};
	}
};
// src/host/sqlite-store.ts
const SQLITE_FILENAME = "tasks.sqlite";
const MAX_UNDO_ENTRIES = 200;
function strCol(row, key, fallback = "") {
	const val = row[key];
	return typeof val === "string" ? val : fallback;
}
function nullableStrCol(row, key) {
	const val = row[key];
	return typeof val === "string" ? val : null;
}
function numCol(row, key, fallback = 0) {
	const val = row[key];
	return typeof val === "number" ? val : fallback;
}
function nullableNumCol(row, key) {
	const val = row[key];
	return typeof val === "number" ? val : null;
}
function safeJsonParse(raw, fallback) {
	try {
		return JSON.parse(raw);
	} catch (_malformedColumn) {
		return fallback;
	}
}
function decodeFollowUp(row) {
	const kind = nullableStrCol(row, "follow_up_kind");
	const date = nullableStrCol(row, "follow_up_date");
	const time = nullableStrCol(row, "follow_up_time");
	const at = nullableNumCol(row, "follow_up_at");
	if (kind === "date" && date !== null) return buildFollowUpTime({
		kind: "date",
		date
	});
	if (kind === "datetime" && date !== null && time !== null) return buildFollowUpTime({
		kind: "datetime",
		date,
		time,
		at: at ?? void 0
	});
	return null;
}
function decodeProject(row) {
	return {
		id: strCol(row, "id"),
		name: strCol(row, "name"),
		description: strCol(row, "description"),
		color: strCol(row, "color", "#2563EB"),
		archived: numCol(row, "archived") !== 0,
		createdAt: numCol(row, "created_at"),
		updatedAt: numCol(row, "updated_at")
	};
}
function decodePerson(row) {
	const imChannelRaw = nullableStrCol(row, "im_channel");
	return {
		id: strCol(row, "id"),
		isSelf: numCol(row, "is_self") !== 0,
		name: strCol(row, "name"),
		aliases: safeJsonParse(strCol(row, "aliases_json", "[]"), []),
		team: strCol(row, "team"),
		role: strCol(row, "role"),
		imChannel: imChannelRaw !== null ? imChannelRaw : null,
		imHandle: strCol(row, "im_handle"),
		notes: strCol(row, "notes"),
		archived: numCol(row, "archived") !== 0,
		createdAt: numCol(row, "created_at"),
		updatedAt: numCol(row, "updated_at")
	};
}
function decodeTask(row) {
	const projectId = nullableStrCol(row, "project_id");
	const parentId = nullableStrCol(row, "parent_id");
	const actorId = nullableStrCol(row, "actor_id");
	const ownerId = nullableStrCol(row, "owner_id");
	return {
		id: strCol(row, "id"),
		projectId: projectId !== null ? projectId : null,
		parentId: parentId !== null ? parentId : null,
		title: strCol(row, "title"),
		description: strCol(row, "description"),
		status: strCol(row, "status", "needs_clarification"),
		nextAction: nullableStrCol(row, "next_action"),
		actorId: actorId !== null ? actorId : null,
		followUp: decodeFollowUp(row),
		ownerId: ownerId !== null ? ownerId : null,
		deadlineDate: nullableStrCol(row, "deadline_date"),
		priority: strCol(row, "priority", "p2"),
		tags: safeJsonParse(strCol(row, "tags_json", "[]"), []),
		sourceChannel: strCol(row, "source_channel", "manual"),
		delegatedAt: numCol(row, "delegated_at"),
		links: safeJsonParse(strCol(row, "links_json", "[]"), []),
		recurrenceKind: strCol(row, "recurrence_kind", "none"),
		recurrenceSeriesId: nullableStrCol(row, "recurrence_series_id"),
		createdAt: numCol(row, "created_at"),
		updatedAt: numCol(row, "updated_at"),
		completedAt: nullableNumCol(row, "completed_at"),
		cancelledAt: nullableNumCol(row, "cancelled_at")
	};
}
function decodeCheckin(row) {
	const emptySnap = {
		status: "needs_clarification",
		nextAction: null,
		actorId: null,
		actorName: null,
		followUp: null
	};
	return {
		id: strCol(row, "id"),
		taskId: strCol(row, "task_id"),
		createdAt: numCol(row, "created_at"),
		summary: strCol(row, "summary"),
		source: strCol(row, "source", "manual"),
		before: safeJsonParse(strCol(row, "before_snapshot_json", "{}"), emptySnap),
		after: safeJsonParse(strCol(row, "after_snapshot_json", "{}"), emptySnap)
	};
}
function decodeUndo(row) {
	return {
		undoId: strCol(row, "id"),
		op: strCol(row, "op"),
		summary: strCol(row, "summary"),
		taskIds: safeJsonParse(strCol(row, "task_ids_json", "[]"), []),
		createdAt: numCol(row, "created_at"),
		revertedAt: nullableNumCol(row, "reverted_at"),
		payload: safeJsonParse(strCol(row, "before_state_json", "{}"), {
			tasks: [],
			createdTaskIds: []
		})
	};
}
/**
* Node built-in `node:sqlite` storage engine for `oh-my-task` (ADR-0002).
* Supports configurable storage directories, monotonic schema migrations, and atomic transactions.
*/
var TaskSqliteStore = class {
	db = null;
	currentDir;
	currentPath;
	inTransaction = false;
	disposed = false;
	constructor(storageDir) {
		this.currentDir = storageDir;
		this.currentPath = join(storageDir, SQLITE_FILENAME);
	}
	/**
	* Return the active database file path.
	* @returns Absolute path to `tasks.sqlite`.
	*/
	getFilePath() {
		return this.currentPath;
	}
	/**
	* Return the active storage directory.
	* @returns Absolute directory path.
	*/
	getStorageDir() {
		return this.currentDir;
	}
	/**
	* Open (and migrate if needed) the SQLite database lazily.
	* Rejects once {@link dispose} has permanently closed the store so post-teardown callers
	* cannot reopen and leak a fresh database handle.
	* @returns Active `DatabaseSync` handle.
	*/
	open() {
		if (this.disposed) throw new TaskError("task/disposed", "Task SQLite storage has been disposed");
		if (this.db !== null) return this.db;
		try {
			mkdirSync(this.currentDir, { recursive: true });
			const db = new DatabaseSync(this.currentPath);
			db.exec("PRAGMA foreign_keys = ON;");
			db.exec("PRAGMA journal_mode = WAL;");
			db.exec("PRAGMA busy_timeout = 5000;");
			this.migrate(db);
			this.db = db;
			return db;
		} catch (error) {
			if (error instanceof TaskError) throw error;
			throw new TaskError("task/storage-error", `Failed to open SQLite database at ${this.currentPath}: ${error instanceof Error ? error.message : String(error)}`, { path: this.currentPath }, { cause: error });
		}
	}
	/**
	* Switch storage directory live without leaving the old SQLite handle open.
	* @param nextStorageDir - New absolute storage directory.
	*/
	reopenAt(nextStorageDir) {
		if (this.disposed) throw new TaskError("task/disposed", "Task SQLite storage has been disposed");
		if (nextStorageDir === this.currentDir && this.db !== null) return;
		this.closeHandle();
		this.currentDir = nextStorageDir;
		this.currentPath = join(nextStorageDir, SQLITE_FILENAME);
		this.open();
	}
	/**
	* Permanently close the SQLite handle during Host teardown and reject future opens.
	*/
	dispose() {
		this.disposed = true;
		this.closeHandle();
	}
	/**
	* Close the active SQLite handle (alias for {@link dispose} in tests and teardown).
	*/
	close() {
		this.dispose();
	}
	closeHandle() {
		if (this.db === null) return;
		try {
			this.db.close();
		} finally {
			this.db = null;
			this.inTransaction = false;
		}
	}
	/**
	* Execute `fn` inside an atomic SQLite `BEGIN IMMEDIATE` transaction (re-entrant safe).
	* @param fn - Synchronous database work.
	* @returns Return value of `fn`.
	*/
	transaction(fn) {
		const db = this.open();
		if (this.inTransaction) return fn();
		this.inTransaction = true;
		db.exec("BEGIN IMMEDIATE;");
		try {
			const result = fn();
			db.exec("COMMIT;");
			return result;
		} catch (error) {
			try {
				db.exec("ROLLBACK;");
			} catch (_rollbackFailed) {}
			throw error;
		} finally {
			this.inTransaction = false;
		}
	}
	listProjects(includeArchived = false) {
		const db = this.open();
		const sql = includeArchived ? "SELECT * FROM projects ORDER BY archived ASC, name COLLATE NOCASE ASC" : "SELECT * FROM projects WHERE archived = 0 ORDER BY name COLLATE NOCASE ASC";
		return db.prepare(sql).all().map(decodeProject);
	}
	getProject(id) {
		const row = this.open().prepare("SELECT * FROM projects WHERE id = ?").get(id);
		return row !== void 0 ? decodeProject(row) : null;
	}
	findProjectByName(name) {
		const row = this.open().prepare("SELECT * FROM projects WHERE lower(name) = lower(?) LIMIT 1").get(name.trim());
		return row !== void 0 ? decodeProject(row) : null;
	}
	saveProject(project) {
		this.open().prepare(`
      INSERT INTO projects (id, name, description, color, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        color = excluded.color,
        archived = excluded.archived,
        updated_at = excluded.updated_at
    `).run(project.id, project.name, project.description, project.color, project.archived ? 1 : 0, project.createdAt, project.updatedAt);
	}
	listPeople(includeArchived = false) {
		const db = this.open();
		const sql = includeArchived ? "SELECT * FROM people ORDER BY is_self DESC, archived ASC, name COLLATE NOCASE ASC" : "SELECT * FROM people WHERE archived = 0 ORDER BY is_self DESC, name COLLATE NOCASE ASC";
		return db.prepare(sql).all().map(decodePerson);
	}
	getPerson(id) {
		const row = this.open().prepare("SELECT * FROM people WHERE id = ?").get(id);
		return row !== void 0 ? decodePerson(row) : null;
	}
	savePerson(person) {
		this.open().prepare(`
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
    `).run(person.id, person.isSelf ? 1 : 0, person.name, JSON.stringify(person.aliases), person.team, person.role, person.imChannel, person.imHandle, person.notes, person.archived ? 1 : 0, person.createdAt, person.updatedAt);
	}
	reassignAndDeletePerson(sourceId, targetId, updatedAt) {
		const db = this.open();
		db.prepare("UPDATE tasks SET actor_id = ?, updated_at = ? WHERE actor_id = ?").run(targetId, updatedAt, sourceId);
		db.prepare("UPDATE tasks SET owner_id = ?, updated_at = ? WHERE owner_id = ?").run(targetId, updatedAt, sourceId);
		db.prepare("DELETE FROM people WHERE id = ? AND is_self = 0").run(sourceId);
	}
	listAllTasks() {
		return this.open().prepare("SELECT * FROM tasks ORDER BY created_at DESC").all().map(decodeTask);
	}
	getTask(id) {
		const row = this.open().prepare("SELECT * FROM tasks WHERE id = ?").get(id);
		return row !== void 0 ? decodeTask(row) : null;
	}
	listSubtasks(parentId) {
		return this.open().prepare("SELECT * FROM tasks WHERE parent_id = ? ORDER BY created_at ASC").all(parentId).map(decodeTask);
	}
	saveTask(task) {
		const db = this.open();
		const followUpKind = task.followUp?.kind ?? null;
		const followUpDate = task.followUp?.date ?? null;
		const followUpTime = task.followUp?.kind === "datetime" ? task.followUp.time : null;
		const followUpAt = task.followUp?.kind === "datetime" ? task.followUp.at : null;
		const params = [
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
			task.cancelledAt
		];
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
    `).run(...params);
	}
	deleteTask(id) {
		const db = this.open();
		db.prepare("DELETE FROM checkins WHERE task_id = ?").run(id);
		db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
	}
	listCheckinsForTask(taskId) {
		return this.open().prepare("SELECT * FROM checkins WHERE task_id = ? ORDER BY created_at DESC, rowid DESC").all(taskId).map(decodeCheckin);
	}
	listAllCheckins() {
		return this.open().prepare("SELECT * FROM checkins ORDER BY created_at DESC, rowid DESC").all().map(decodeCheckin);
	}
	insertCheckin(checkin) {
		this.open().prepare(`
      INSERT INTO checkins (id, task_id, created_at, summary, source, before_snapshot_json, after_snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(checkin.id, checkin.taskId, checkin.createdAt, checkin.summary, checkin.source, JSON.stringify(checkin.before), JSON.stringify(checkin.after));
	}
	replaceCheckinsForTask(taskId, checkins) {
		this.open().prepare("DELETE FROM checkins WHERE task_id = ?").run(taskId);
		for (const c of checkins) this.insertCheckin(c);
	}
	insertUndoEntry(entry) {
		const db = this.open();
		db.prepare(`
      INSERT INTO undo_entries (id, op, summary, task_ids_json, before_state_json, created_at, reverted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(entry.undoId, entry.op, entry.summary, JSON.stringify(entry.taskIds), JSON.stringify(entry.payload), entry.createdAt, entry.revertedAt);
		db.prepare(`
      DELETE FROM undo_entries
      WHERE id NOT IN (
        SELECT id FROM undo_entries ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
    `).run(MAX_UNDO_ENTRIES);
	}
	getUndoEntry(id) {
		const row = this.open().prepare("SELECT * FROM undo_entries WHERE id = ?").get(id);
		return row !== void 0 ? decodeUndo(row) : null;
	}
	listUndoEntries(limit = 30) {
		return this.open().prepare("SELECT * FROM undo_entries ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit).map((row) => {
			const decoded = decodeUndo(row);
			return {
				undoId: decoded.undoId,
				op: decoded.op,
				summary: decoded.summary,
				taskIds: decoded.taskIds,
				createdAt: decoded.createdAt,
				revertedAt: decoded.revertedAt
			};
		});
	}
	markUndoReverted(id, revertedAt) {
		this.open().prepare("UPDATE undo_entries SET reverted_at = ? WHERE id = ?").run(revertedAt, id);
	}
	hasReminderMark(markKey) {
		return this.open().prepare("SELECT mark_key FROM reminder_marks WHERE mark_key = ?").get(markKey) !== void 0;
	}
	setReminderMark(markKey, firedAt) {
		const db = this.open();
		db.prepare(`
      INSERT INTO reminder_marks (mark_key, fired_at) VALUES (?, ?)
      ON CONFLICT(mark_key) DO UPDATE SET fired_at = excluded.fired_at
    `).run(markKey, firedAt);
		db.prepare("DELETE FROM reminder_marks WHERE fired_at < ?").run(firedAt - 7776e6);
	}
	migrate(db) {
		const versionRow = db.prepare("PRAGMA user_version").get();
		const currentVersion = versionRow !== void 0 ? numCol(versionRow, "user_version", 0) : 0;
		if (currentVersion > 1) throw new TaskError("task/storage-error", `Database schema version ${currentVersion} is newer than supported version 1`);
		if (currentVersion < 1) {
			db.exec("BEGIN IMMEDIATE;");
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
        `);
				const now = Date.now();
				db.prepare(`
          INSERT OR IGNORE INTO people (
            id, is_self, name, aliases_json, team, role, im_channel, im_handle, notes, archived, created_at, updated_at
          ) VALUES (?, 1, ?, ?, '', '', NULL, '', '', 0, ?, ?)
        `).run(SELF_PERSON_ID, "我自己", JSON.stringify([
					"我",
					"自己",
					"Myself",
					"Me",
					"Self"
				]), now, now);
				db.exec(`PRAGMA user_version = 1;`);
				db.exec("COMMIT;");
			} catch (error) {
				try {
					db.exec("ROLLBACK;");
				} catch (_rollbackFailed) {}
				throw error;
			}
		}
	}
};
// src/shared/recurrence.ts
function daysInMonth(year, month) {
	return new Date(year, month, 0).getDate();
}
function stepDateOnce(date, rule, anchorDay) {
	if (rule === "daily") return addCalendarDays(date, 1);
	if (rule === "weekly") return addCalendarDays(date, 7);
	if (rule === "weekdays") {
		let next = addCalendarDays(date, 1);
		for (let guard = 0; guard < 7; guard += 1) {
			const parsed = parseIsoDate(next);
			if (parsed === null) return next;
			const dow = new Date(parsed.year, parsed.month - 1, parsed.day).getDay();
			if (dow !== 0 && dow !== 6) return next;
			next = addCalendarDays(next, 1);
		}
		return next;
	}
	const parsed = parseIsoDate(date);
	if (parsed === null) return addCalendarDays(date, 30);
	const rawMonth = parsed.month + 1;
	const year = rawMonth > 12 ? parsed.year + 1 : parsed.year;
	const month = rawMonth > 12 ? 1 : rawMonth;
	const day = Math.min(anchorDay, daysInMonth(year, month));
	const pad2 = (n) => n < 10 ? `0${n}` : String(n);
	return `${year}-${pad2(month)}-${pad2(day)}`;
}
/**
* Compute the next recurrence follow-up anchored to the task's original schedule.
* Advances in whole rule steps until the resulting occurrence is strictly in the future relative to `nowMs`.
* Example: a weekly Friday task completed late on Monday still schedules for the upcoming Friday.
* @param current - Current occurrence's follow-up time.
* @param rule - Non-`'none'` recurrence rule.
* @param nowMs - Completion timestamp in epoch milliseconds.
* @returns Next future {@link FollowUpTime}.
*/
function computeNextRecurrenceFollowUp(current, rule, nowMs) {
	const today = formatLocalDate(nowMs);
	const anchorDay = parseIsoDate(current.date)?.day ?? 1;
	let candidateDate = current.date;
	for (let steps = 0; steps < 2e4; steps += 1) {
		candidateDate = stepDateOnce(candidateDate, rule, anchorDay);
		if (current.kind === "date") {
			if (candidateDate > today) return {
				kind: "date",
				date: candidateDate
			};
		} else {
			const built = buildFollowUpTime({
				kind: "datetime",
				date: candidateDate,
				time: current.time
			});
			if (built !== null && built.kind === "datetime" && built.at > nowMs) return built;
		}
	}
	const fallbackDate = addCalendarDays(today, 1);
	if (current.kind === "datetime") return buildFollowUpTime({
		kind: "datetime",
		date: fallbackDate,
		time: current.time
	}) ?? {
		kind: "date",
		date: fallbackDate
	};
	return {
		kind: "date",
		date: fallbackDate
	};
}
// src/shared/triad.ts
/**
* Return `true` when `status` is one of the three active tracked states (`tracking`, `blocked`, `on_hold`).
* @param status - Task lifecycle status.
* @returns Whether the status is a tracked state.
*/
function isTrackedStatus(status) {
	return status === "tracking" || status === "blocked" || status === "on_hold";
}
/**
* Return `true` when `status` is a terminal state (`completed` or `cancelled`).
* @param status - Task lifecycle status.
* @returns Whether the status is terminal.
*/
function isTerminalStatus(status) {
	return status === "completed" || status === "cancelled";
}
/**
* Return `true` when `status` is unfinished (either `needs_clarification` or a tracked state).
* @param status - Task lifecycle status.
* @returns Whether the task is unfinished.
*/
function isUnfinishedStatus(status) {
	return !isTerminalStatus(status);
}
/**
* Check the core leaf-task follow-up triad invariant (ADR-0001).
* Every unfinished leaf task in a tracked state (`tracking`, `blocked`, `on_hold`) must supply
* a non-empty `nextAction`, a resolved `actorId`, and a valid `followUp`.
* @param status - Target task status.
* @param hasActiveChildren - Whether the task currently owns at least one unfinished subtask.
* @param triad - Candidate triad fields.
* @returns Validation outcome listing any missing fields.
*/
function validateLeafTriad(status, hasActiveChildren, triad) {
	if (!isTrackedStatus(status) || hasActiveChildren) return { ok: true };
	const missing = [];
	if (triad.nextAction === null || triad.nextAction.trim() === "") missing.push("nextAction");
	if (triad.actorId === null || String(triad.actorId).trim() === "") missing.push("actorId");
	if (triad.followUp === null) missing.push("followUp");
	if (missing.length > 0) return {
		ok: false,
		missing
	};
	return { ok: true };
}
/** Default acceptance next-action copy synthesized when a parent's last active subtask closes without explicit input. */
const DEFAULT_PARENT_ACCEPTANCE_ACTION_ZH = "确认整体验收并关闭";
const DEFAULT_PARENT_ACCEPTANCE_ACTION_EN = "Confirm final acceptance and close";
/**
* Synthesize the default parent acceptance triad assigned to Myself for today.
* @param nowMs - Current epoch milliseconds.
* @param locale - Optional UI locale (`'zh'` or `'en'`).
* @returns Complete {@link FollowUpTriad}.
*/
function createDefaultAcceptanceTriad(nowMs, locale = "zh") {
	return {
		nextAction: locale === "en" ? DEFAULT_PARENT_ACCEPTANCE_ACTION_EN : DEFAULT_PARENT_ACCEPTANCE_ACTION_ZH,
		actorId: SELF_PERSON_ID,
		followUp: {
			kind: "date",
			date: formatLocalDate(nowMs)
		}
	};
}
// src/host/task-service.ts
const PRIORITY_RANK = {
	p0: 0,
	p1: 1,
	p2: 2,
	p3: 3
};
const PROJECT_COLORS = [
	"#2563EB",
	"#059669",
	"#D97706",
	"#7C3AED",
	"#DC2626",
	"#0891B2"
];
function newTaskId() {
	return `task_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}
function newProjectId() {
	return `proj_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
}
function newPersonId() {
	return `person_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
}
function newCheckinId() {
	return `chk_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}
function newUndoId() {
	return `undo_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}
function normalizeTags(tags) {
	if (tags === void 0) return [];
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const raw of tags) {
		const clean = raw.trim();
		if (clean === "") continue;
		const key = clean.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(clean);
	}
	return out;
}
function normalizeAliases(aliases, excludeName) {
	if (aliases === void 0) return [];
	const seen = /* @__PURE__ */ new Set();
	if (excludeName !== void 0) seen.add(excludeName.trim().toLowerCase());
	const out = [];
	for (const raw of aliases) {
		const clean = raw.trim();
		if (clean === "") continue;
		const key = clean.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(clean);
	}
	return out;
}
function resolveFollowUpInput(input) {
	if (input === void 0) return void 0;
	if (input === null) return null;
	const built = buildFollowUpTime(input);
	if (built === null) throw new TaskError("task/bad-request", "Invalid follow-up date or time value");
	return built;
}
function validateContextLinks(links) {
	if (links === void 0) return;
	for (const link of links) if (!isSafeContextLink(link)) throw new TaskError("task/bad-request", `Unsafe or invalid context link target for kind "${link.kind}"`, { kind: link.kind });
}
function normalizeOptionalNextAction(input, fallback) {
	if (input === void 0) return fallback;
	if (input === null) return null;
	const trimmed = input.trim();
	return trimmed === "" ? null : trimmed;
}
function resolveUndoOpForCheckin(status) {
	if (status === "completed") return "complete";
	if (status === "cancelled") return "cancel";
	return "checkin";
}
function terminalSortRank(status) {
	return isTerminalStatus(status) ? 1 : 0;
}
function parentFirstRank(parentId) {
	return parentId === null ? 0 : 1;
}
function validateDeadlineDate(raw) {
	if (raw === void 0) return void 0;
	if (raw === null || raw.trim() === "") return null;
	const trimmed = raw.trim();
	if (parseIsoDate(trimmed) === null) throw new TaskError("task/bad-request", `Invalid deadline date "${raw}"`);
	return trimmed;
}
/**
* Core domain service implementing `oh-my-task` invariants:
* - Hard leaf-task Follow-up Triad gate (ADR-0001)
* - 2-level parent/subtask aggregation and last-subtask acceptance transition
* - Immutable Check-in timeline with triad snapshots
* - Schedule-anchored recurrence on standalone tasks
* - First-class Person registry with auto-creation, merge, and archive
* - Atomic undo snapshots for single and batch mutations
*/
var TaskDomainService = class {
	store;
	now;
	constructor(store, options = {}) {
		this.store = store;
		this.now = options.now ?? (() => Date.now());
	}
	/**
	* Return the active SQLite database file path.
	* @returns Absolute database path.
	*/
	getStoragePath() {
		return this.store.getFilePath();
	}
	/**
	* Compute hydrated views for all tasks in memory for consistent queries, counts, and briefings.
	*/
	loadHydratedIndex() {
		const nowMs = this.now();
		const projects = this.store.listProjects(true);
		const people = this.store.listPeople(true);
		const tasks = this.store.listAllTasks();
		const allCheckins = this.store.listAllCheckins();
		const projectsById = /* @__PURE__ */ new Map();
		for (const p of projects) projectsById.set(p.id, p);
		const peopleById = /* @__PURE__ */ new Map();
		for (const person of people) peopleById.set(person.id, person);
		const tasksById = /* @__PURE__ */ new Map();
		const childrenByParent = /* @__PURE__ */ new Map();
		for (const t of tasks) {
			tasksById.set(t.id, t);
			if (t.parentId !== null) {
				const list = childrenByParent.get(t.parentId) ?? [];
				list.push(t);
				childrenByParent.set(t.parentId, list);
			}
		}
		const latestCheckinByTask = /* @__PURE__ */ new Map();
		for (const c of allCheckins) {
			const existing = latestCheckinByTask.get(c.taskId);
			if (existing === void 0) latestCheckinByTask.set(c.taskId, {
				count: 1,
				latest: c
			});
			else latestCheckinByTask.set(c.taskId, {
				count: existing.count + 1,
				latest: existing.latest
			});
		}
		const viewsById = /* @__PURE__ */ new Map();
		const allViews = [];
		for (const t of tasks) {
			const children = childrenByParent.get(t.id) ?? [];
			let activeChildrenCount = 0;
			let completedChildrenCount = 0;
			let cancelledChildrenCount = 0;
			let earliestChildFollowUp = null;
			const involvedMap = /* @__PURE__ */ new Map();
			for (const child of children) if (child.status === "completed") completedChildrenCount += 1;
			else if (child.status === "cancelled") cancelledChildrenCount += 1;
			else {
				activeChildrenCount += 1;
				if (child.followUp !== null) {
					if (earliestChildFollowUp === null || compareFollowUp(child.followUp, earliestChildFollowUp) < 0) earliestChildFollowUp = child.followUp;
				}
				if (child.actorId !== null) {
					const p = peopleById.get(child.actorId);
					if (p !== void 0) involvedMap.set(p.id, p);
				}
			}
			const hasActiveChildren = activeChildrenCount > 0;
			const isLeaf = !hasActiveChildren;
			const childProgress = {
				total: children.length,
				active: activeChildrenCount,
				completed: completedChildrenCount,
				cancelled: cancelledChildrenCount
			};
			const actor = t.actorId !== null ? peopleById.get(t.actorId) ?? null : null;
			const ownerResolvedId = t.ownerId ?? t.actorId;
			const owner = ownerResolvedId !== null ? peopleById.get(ownerResolvedId) ?? null : null;
			if (!hasActiveChildren && actor !== null) involvedMap.set(actor.id, actor);
			const effectiveFollowUp = hasActiveChildren ? earliestChildFollowUp : t.followUp;
			const dueBucket = isUnfinishedStatus(t.status) ? classifyFollowUpBucket(effectiveFollowUp, nowMs) : "none";
			const { isDeadlineOverdue, isFollowUpAfterDeadline } = isUnfinishedStatus(t.status) ? evaluateDeadlineRisk(t.deadlineDate, effectiveFollowUp, nowMs) : {
				isDeadlineOverdue: false,
				isFollowUpAfterDeadline: false
			};
			const project = t.projectId !== null ? projectsById.get(t.projectId) ?? null : null;
			const parent = t.parentId !== null ? tasksById.get(t.parentId) ?? null : null;
			const checkinMeta = latestCheckinByTask.get(t.id);
			const view = {
				...t,
				projectName: project?.name ?? null,
				projectColor: project?.color ?? null,
				parentTitle: parent?.title ?? null,
				actor,
				owner,
				hasActiveChildren,
				isLeaf,
				childProgress,
				effectiveFollowUp,
				dueBucket,
				isDeadlineOverdue,
				isFollowUpAfterDeadline,
				involvedActors: [...involvedMap.values()],
				lastCheckinAt: checkinMeta?.latest.createdAt ?? null,
				lastCheckinSummary: checkinMeta?.latest.summary ?? null,
				checkinCount: checkinMeta?.count ?? 0
			};
			viewsById.set(t.id, view);
			allViews.push(view);
		}
		return {
			nowMs,
			projectsById,
			peopleById,
			tasksById,
			childrenByParent,
			viewsById,
			allViews
		};
	}
	computeCountsFromViews(views) {
		let overdue = 0;
		let dueToday = 0;
		let needsClarification = 0;
		let tracking = 0;
		let blocked = 0;
		let onHold = 0;
		let completed = 0;
		let cancelled = 0;
		let ballInMyCourt = 0;
		let waitingOnOthers = 0;
		for (const v of views) {
			if (v.status === "completed") {
				completed += 1;
				continue;
			}
			if (v.status === "cancelled") {
				cancelled += 1;
				continue;
			}
			if (v.status === "needs_clarification") {
				if (v.isLeaf) needsClarification += 1;
				continue;
			}
			if (v.status === "tracking") tracking += 1;
			else if (v.status === "blocked") blocked += 1;
			else if (v.status === "on_hold") onHold += 1;
			if (!v.isLeaf) continue;
			if (v.dueBucket === "overdue") overdue += 1;
			else if (v.dueBucket === "due_today") dueToday += 1;
			if (v.actorId === "person_self") ballInMyCourt += 1;
			else if (v.actorId !== null) waitingOnOthers += 1;
		}
		return {
			overdue,
			dueToday,
			needsClarification,
			badgeTotal: overdue + dueToday + needsClarification,
			tracking,
			blocked,
			onHold,
			completed,
			cancelled,
			ballInMyCourt,
			waitingOnOthers
		};
	}
	/**
	* Compute live dashboard and sidebar badge counts.
	* @returns Current {@link TaskCounts}.
	*/
	getCounts() {
		const { allViews } = this.loadHydratedIndex();
		return this.computeCountsFromViews(allViews);
	}
	/**
	* Query tasks across workspace views (`today_queue`, `by_person`, `all_active`, `archive`, etc.).
	* @param rawReq - Query filter and pagination parameters.
	* @returns Paginated matching tasks plus global counts.
	*/
	queryTasks(rawReq = {}) {
		const view = rawReq.view ?? "today_queue";
		const { allViews } = this.loadHydratedIndex();
		const counts = this.computeCountsFromViews(allViews);
		const searchLower = rawReq.search?.trim().toLowerCase() ?? "";
		const tagLower = rawReq.tag?.trim().toLowerCase() ?? "";
		const sorted = [...allViews.filter((task) => {
			if (view === "today_queue") {
				if (!isUnfinishedStatus(task.status) || !task.isLeaf) return false;
				if (task.status !== "needs_clarification" && task.dueBucket !== "overdue" && task.dueBucket !== "due_today") return false;
			} else if (view === "needs_clarification") {
				if (task.status !== "needs_clarification") return false;
			} else if (view === "overdue") {
				if (!isTrackedStatus(task.status) || !task.isLeaf || task.dueBucket !== "overdue") return false;
			} else if (view === "due_today") {
				if (!isTrackedStatus(task.status) || !task.isLeaf || task.dueBucket !== "due_today") return false;
			} else if (view === "upcoming") {
				if (!isTrackedStatus(task.status) || !task.isLeaf || task.dueBucket !== "upcoming") return false;
			} else if (view === "by_person") {
				if (!isUnfinishedStatus(task.status) || !task.isLeaf) return false;
			} else if (view === "all_active") {
				if (!isUnfinishedStatus(task.status)) return false;
				if (rawReq.includeSubtasks === false && task.parentId !== null) return false;
			} else if (view === "archive") {
				if (!isTerminalStatus(task.status)) return false;
			}
			if (rawReq.projectId !== void 0 && rawReq.projectId !== "") {
				if (rawReq.projectId === "__unassigned__") {
					if (task.projectId !== null) return false;
				} else if (task.projectId !== rawReq.projectId) return false;
			}
			if (rawReq.actorId !== void 0 && rawReq.actorId !== "") {
				if (!(task.actorId === rawReq.actorId || task.involvedActors.some((p) => p.id === rawReq.actorId))) return false;
			}
			if (rawReq.ownerId !== void 0 && rawReq.ownerId !== "") {
				if ((task.ownerId ?? task.actorId) !== rawReq.ownerId) return false;
			}
			if (rawReq.status !== void 0 && task.status !== rawReq.status) return false;
			if (rawReq.priority !== void 0 && task.priority !== rawReq.priority) return false;
			if (tagLower !== "" && !task.tags.some((t) => t.toLowerCase() === tagLower)) return false;
			if (rawReq.ballInMyCourtOnly === true && task.actorId !== "person_self") return false;
			if (rawReq.waitingOnOthersOnly === true && (task.actorId === null || task.actorId === "person_self")) return false;
			if (searchLower !== "") {
				if (![
					task.title,
					task.description,
					task.nextAction ?? "",
					task.actor?.name ?? "",
					task.owner?.name ?? "",
					task.projectName ?? "",
					task.tags.join(" "),
					task.lastCheckinSummary ?? ""
				].join(" ").toLowerCase().includes(searchLower)) return false;
			}
			return true;
		})].sort((a, b) => {
			if (view === "archive") {
				const ta = a.completedAt ?? a.cancelledAt ?? a.updatedAt;
				return (b.completedAt ?? b.cancelledAt ?? b.updatedAt) - ta;
			}
			const rank = (t) => {
				if (t.status === "needs_clarification") return 0;
				if (t.dueBucket === "overdue") return 1;
				if (t.dueBucket === "due_today") return 2;
				if (t.dueBucket === "upcoming") return 3;
				return 4;
			};
			const rDiff = rank(a) - rank(b);
			if (rDiff !== 0) return rDiff;
			const fDiff = compareFollowUp(a.effectiveFollowUp, b.effectiveFollowUp);
			if (fDiff !== 0) return fDiff;
			const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
			if (pDiff !== 0) return pDiff;
			return b.updatedAt - a.updatedAt;
		});
		const offset = rawReq.offset ?? 0;
		const limit = rawReq.limit ?? 200;
		return {
			items: sorted.slice(offset, offset + limit),
			total: sorted.length,
			counts
		};
	}
	/**
	* Retrieve complete details for one task including parent summary, subtasks, and immutable Check-in timeline.
	* @param taskId - Target task ID.
	* @returns Hydrated {@link TaskDetailView}.
	*/
	getTaskDetail(taskId) {
		const { viewsById, childrenByParent } = this.loadHydratedIndex();
		const task = viewsById.get(taskId);
		if (task === void 0) throw new TaskError("task/not-found", `Task "${taskId}" not found`, { taskId });
		return {
			task,
			parent: task.parentId !== null ? viewsById.get(task.parentId) ?? null : null,
			subtasks: (childrenByParent.get(taskId) ?? []).map((sub) => viewsById.get(sub.id)).filter((v) => v !== void 0).sort((a, b) => {
				const termDiff = terminalSortRank(a.status) - terminalSortRank(b.status);
				if (termDiff !== 0) return termDiff;
				const fDiff = compareFollowUp(a.effectiveFollowUp, b.effectiveFollowUp);
				if (fDiff !== 0) return fDiff;
				return a.createdAt - b.createdAt;
			}),
			checkins: this.store.listCheckinsForTask(taskId)
		};
	}
	/**
	* Build the structured Daily Follow-up Briefing snapshot used by both UI summaries and AI briefing tools.
	* @returns Complete {@link DailyBriefingData}.
	*/
	getDailyBriefing() {
		const { nowMs, allViews, peopleById } = this.loadHydratedIndex();
		const counts = this.computeCountsFromViews(allViews);
		const todayDate = formatLocalDate(nowMs);
		const needsClarification = allViews.filter((v) => v.status === "needs_clarification" && v.isLeaf).sort((a, b) => b.updatedAt - a.updatedAt);
		const overdue = allViews.filter((v) => isTrackedStatus(v.status) && v.isLeaf && v.dueBucket === "overdue").sort((a, b) => compareFollowUp(a.effectiveFollowUp, b.effectiveFollowUp));
		const dueToday = allViews.filter((v) => isTrackedStatus(v.status) && v.isLeaf && v.dueBucket === "due_today").sort((a, b) => compareFollowUp(a.effectiveFollowUp, b.effectiveFollowUp));
		const deadlineRisks = allViews.filter((v) => isUnfinishedStatus(v.status) && (v.isDeadlineOverdue || v.isFollowUpAfterDeadline)).sort((a, b) => (a.deadlineDate ?? "").localeCompare(b.deadlineDate ?? ""));
		const grouped = /* @__PURE__ */ new Map();
		for (const v of allViews) {
			if (!isUnfinishedStatus(v.status) || !v.isLeaf || v.actorId === null) continue;
			const list = grouped.get(v.actorId) ?? [];
			list.push(v);
			grouped.set(v.actorId, list);
		}
		const byPerson = [];
		for (const [personId, tasks] of grouped.entries()) {
			const person = peopleById.get(personId);
			if (person === void 0) continue;
			const sortedTasks = [...tasks].sort((a, b) => compareFollowUp(a.effectiveFollowUp, b.effectiveFollowUp));
			const overdueCount = sortedTasks.filter((t) => t.dueBucket === "overdue").length;
			const dueTodayCount = sortedTasks.filter((t) => t.dueBucket === "due_today").length;
			byPerson.push({
				person,
				overdueCount,
				dueTodayCount,
				activeCount: sortedTasks.length,
				tasks: sortedTasks
			});
		}
		byPerson.sort((a, b) => {
			if (a.overdueCount !== b.overdueCount) return b.overdueCount - a.overdueCount;
			if (a.dueTodayCount !== b.dueTodayCount) return b.dueTodayCount - a.dueTodayCount;
			if (a.person.isSelf !== b.person.isSelf) return a.person.isSelf ? -1 : 1;
			return b.activeCount - a.activeCount;
		});
		return {
			generatedAt: nowMs,
			todayDate,
			counts,
			needsClarification,
			overdue,
			dueToday,
			deadlineRisks,
			byPerson
		};
	}
	resolvePersonRef(id, name, autoCreate = true) {
		if (id !== void 0 && id !== null && id.trim() !== "") {
			const found = this.store.getPerson(id.trim());
			if (found === null) throw new TaskError("task/person-not-found", `Person "${id}" not found`, { personId: id });
			return found;
		}
		const cleanName = name?.trim() ?? "";
		if (cleanName === "") return null;
		const lower = cleanName.toLowerCase();
		const exactMatch = this.store.listPeople(true).find((p) => p.name.toLowerCase() === lower || p.aliases.some((a) => a.toLowerCase() === lower));
		if (exactMatch !== void 0) return exactMatch;
		if (!autoCreate) throw new TaskError("task/person-not-found", `Person "${cleanName}" not found`, { name: cleanName });
		const now = this.now();
		const created = {
			id: newPersonId(),
			isSelf: false,
			name: cleanName,
			aliases: [],
			team: "",
			role: "",
			imChannel: null,
			imHandle: "",
			notes: "",
			archived: false,
			createdAt: now,
			updatedAt: now
		};
		this.store.savePerson(created);
		return created;
	}
	resolveProjectRef(id, name) {
		if (id !== void 0 && id !== null && id.trim() !== "") {
			const found = this.store.getProject(id.trim());
			if (found === null) throw new TaskError("task/project-not-found", `Project "${id}" not found`, { projectId: id });
			return found;
		}
		const cleanName = name?.trim() ?? "";
		if (cleanName === "") return null;
		const existing = this.store.findProjectByName(cleanName);
		if (existing !== null) return existing;
		const now = this.now();
		const existingCount = this.store.listProjects(true).length;
		const color = PROJECT_COLORS[existingCount % PROJECT_COLORS.length] ?? "#2563EB";
		const created = {
			id: newProjectId(),
			name: cleanName,
			description: "",
			color,
			archived: false,
			createdAt: now,
			updatedAt: now
		};
		this.store.saveProject(created);
		return created;
	}
	makeSnapshot(task) {
		const actor = task.actorId !== null ? this.store.getPerson(task.actorId) : null;
		return {
			status: task.status,
			nextAction: task.nextAction,
			actorId: task.actorId,
			actorName: actor?.name ?? null,
			followUp: task.followUp
		};
	}
	captureUndoSnapshot(taskIds) {
		return [...new Set(taskIds)].map((id) => {
			const task = this.store.getTask(id);
			if (task === null) return {
				existed: false,
				task: null,
				checkins: []
			};
			return {
				existed: true,
				task,
				checkins: this.store.listCheckinsForTask(id)
			};
		});
	}
	recordUndo(op, summary, payload) {
		const undoId = newUndoId();
		const taskIds = [.../* @__PURE__ */ new Set([...payload.tasks.filter((t) => t.task !== null).map((t) => t.task.id), ...payload.createdTaskIds])];
		this.store.insertUndoEntry({
			undoId,
			op,
			summary,
			taskIds,
			createdAt: this.now(),
			revertedAt: null,
			payload
		});
		return undoId;
	}
	resolveOptionalPersonIdUpdate(existingId, id, name) {
		if (id === void 0 && name === void 0) return existingId;
		if (id === null) return null;
		return this.resolvePersonRef(id, name, true)?.id ?? null;
	}
	resolveOptionalProjectIdUpdate(existingId, id, name) {
		if (id === void 0 && name === void 0) return existingId;
		if (id === null) return null;
		return this.resolveProjectRef(id, name)?.id ?? null;
	}
	hasActiveSubtasks(taskId) {
		return this.store.listSubtasks(taskId).some((s) => isUnfinishedStatus(s.status));
	}
	/**
	* Create a new task or subtask while strictly enforcing the leaf Follow-up Triad invariant.
	* @param req - Creation request.
	* @returns Created task view, optional undo ID, and updated counts.
	*/
	createTask(req) {
		return this.store.transaction(() => {
			const now = this.now();
			let parent = null;
			if (req.parentId !== void 0 && req.parentId !== null) {
				parent = this.store.getTask(req.parentId);
				if (parent === null) throw new TaskError("task/not-found", `Parent task "${req.parentId}" not found`, { parentId: req.parentId });
				if (parent.parentId !== null) throw new TaskError("task/parent-depth-exceeded", "Subtasks cannot be nested beyond two levels", { parentId: parent.id });
				if (parent.recurrenceKind !== "none") throw new TaskError("task/recurrence-disallowed", "Cannot add subtasks to a recurring task; clear its recurrence rule first", { parentId: parent.id });
			}
			const recurrenceKind = req.recurrenceKind ?? "none";
			if (recurrenceKind !== "none" && parent !== null) throw new TaskError("task/recurrence-disallowed", "Recurrence rules are only supported on standalone tasks, not subtasks");
			validateContextLinks(req.links);
			const project = req.projectId === null ? null : this.resolveProjectRef(req.projectId, req.projectName) ?? (parent?.projectId ? this.store.getProject(parent.projectId) : null);
			const actor = this.resolvePersonRef(req.actorId, req.actorName, true);
			const owner = this.resolvePersonRef(req.ownerId, req.ownerName, true);
			const followUp = resolveFollowUpInput(req.followUp) ?? null;
			const nextAction = req.nextAction !== void 0 && req.nextAction !== null && req.nextAction.trim() !== "" ? req.nextAction.trim() : null;
			const deadlineDate = validateDeadlineDate(req.deadlineDate) ?? null;
			const triadCheck = validateLeafTriad("tracking", false, {
				nextAction,
				actorId: actor?.id ?? null,
				followUp
			});
			const targetStatus = req.status ?? (triadCheck.ok ? "tracking" : "needs_clarification");
			const finalValidation = validateLeafTriad(targetStatus, false, {
				nextAction,
				actorId: actor?.id ?? null,
				followUp
			});
			if (!finalValidation.ok) throw new TaskError("task/triad-required", `Active task requires complete Follow-up Triad; missing: ${finalValidation.missing.join(", ")}`, { missing: finalValidation.missing });
			const task = {
				id: newTaskId(),
				projectId: project?.id ?? null,
				parentId: parent?.id ?? null,
				title: req.title.trim(),
				description: req.description?.trim() ?? "",
				status: targetStatus,
				nextAction,
				actorId: actor?.id ?? null,
				followUp,
				ownerId: owner?.id ?? null,
				deadlineDate,
				priority: req.priority ?? "p2",
				tags: normalizeTags(req.tags),
				sourceChannel: req.sourceChannel ?? "manual",
				delegatedAt: req.delegatedAt ?? now,
				links: req.links ?? [],
				recurrenceKind,
				recurrenceSeriesId: recurrenceKind !== "none" ? `series_${randomUUID().slice(0, 8)}` : null,
				createdAt: now,
				updatedAt: now,
				completedAt: null,
				cancelledAt: null
			};
			this.store.saveTask(task);
			const affectedParentSnapshots = [];
			if (parent !== null && parent.status === "needs_clarification" && isTrackedStatus(targetStatus)) {
				affectedParentSnapshots.push(...this.captureUndoSnapshot([parent.id]));
				this.store.saveTask({
					...parent,
					status: "tracking",
					updatedAt: now
				});
			}
			let undoId;
			if (req.recordUndo !== false) undoId = this.recordUndo("create", `创建任务「${task.title}」`, {
				tasks: affectedParentSnapshots,
				createdTaskIds: [task.id]
			});
			const { viewsById, allViews } = this.loadHydratedIndex();
			return {
				task: viewsById.get(task.id),
				...parent !== null ? { parentTask: viewsById.get(parent.id) } : {},
				...undoId !== void 0 ? { undoId } : {},
				counts: this.computeCountsFromViews(allViews)
			};
		});
	}
	/**
	* Update mutable task metadata or triad fields while maintaining leaf triad and recurrence invariants.
	* @param req - Update patch.
	* @returns Updated task view, optional undo ID, and counts.
	*/
	updateTask(req) {
		return this.store.transaction(() => {
			const existing = this.store.getTask(req.taskId);
			if (existing === null) throw new TaskError("task/not-found", `Task "${req.taskId}" not found`, { taskId: req.taskId });
			if (isTerminalStatus(existing.status)) throw new TaskError("task/bad-request", "Reopen a completed or cancelled task before editing it");
			const now = this.now();
			const hasActiveChildren = this.hasActiveSubtasks(existing.id);
			const allChildren = this.store.listSubtasks(existing.id);
			const nextRecurrence = req.recurrenceKind ?? existing.recurrenceKind;
			if (nextRecurrence !== "none" && (existing.parentId !== null || allChildren.length > 0)) throw new TaskError("task/recurrence-disallowed", "Recurrence rules are only supported on standalone tasks without parent or subtasks");
			validateContextLinks(req.links);
			const nextProjectId = this.resolveOptionalProjectIdUpdate(existing.projectId, req.projectId, req.projectName);
			const nextActorId = this.resolveOptionalPersonIdUpdate(existing.actorId, req.actorId, req.actorName);
			const nextOwnerId = this.resolveOptionalPersonIdUpdate(existing.ownerId, req.ownerId, req.ownerName);
			const nextAction = normalizeOptionalNextAction(req.nextAction, existing.nextAction);
			const resolvedFollowUp = resolveFollowUpInput(req.followUp);
			const nextFollowUp = resolvedFollowUp === void 0 ? existing.followUp : resolvedFollowUp;
			const nextDeadline = req.deadlineDate === void 0 ? existing.deadlineDate : validateDeadlineDate(req.deadlineDate) ?? null;
			const nextStatus = req.status ?? existing.status;
			if (nextStatus === "needs_clarification" && hasActiveChildren) throw new TaskError("task/has-active-subtasks", "Cannot move a parent task with active subtasks back to needs_clarification", { taskId: existing.id });
			const triadCheck = validateLeafTriad(nextStatus, hasActiveChildren, {
				nextAction,
				actorId: nextActorId,
				followUp: nextFollowUp
			});
			if (!triadCheck.ok) throw new TaskError("task/triad-required", `Active leaf task requires complete Follow-up Triad; missing: ${triadCheck.missing.join(", ")}`, { missing: triadCheck.missing });
			const undoSnapshots = this.captureUndoSnapshot([existing.id]);
			const updated = {
				...existing,
				title: req.title !== void 0 ? req.title.trim() : existing.title,
				description: req.description !== void 0 ? req.description.trim() : existing.description,
				projectId: nextProjectId,
				status: nextStatus,
				nextAction,
				actorId: nextActorId,
				followUp: nextFollowUp,
				ownerId: nextOwnerId,
				deadlineDate: nextDeadline,
				priority: req.priority ?? existing.priority,
				tags: req.tags !== void 0 ? normalizeTags(req.tags) : existing.tags,
				sourceChannel: req.sourceChannel ?? existing.sourceChannel,
				links: req.links !== void 0 ? req.links : existing.links,
				recurrenceKind: nextRecurrence,
				recurrenceSeriesId: nextRecurrence === "none" ? null : existing.recurrenceSeriesId ?? `series_${randomUUID().slice(0, 8)}`,
				updatedAt: now
			};
			this.store.saveTask(updated);
			let undoId;
			if (req.recordUndo !== false) undoId = this.recordUndo("update", `更新任务「${updated.title}」`, {
				tasks: undoSnapshots,
				createdTaskIds: []
			});
			const { viewsById, allViews } = this.loadHydratedIndex();
			return {
				task: viewsById.get(updated.id),
				...undoId !== void 0 ? { undoId } : {},
				counts: this.computeCountsFromViews(allViews)
			};
		});
	}
	/**
	* Record a Check-in progress entry and atomically advance the Follow-up Triad or terminate the task.
	* @param req - Check-in details, updated triad or terminal status, and optional parent resolution.
	* @returns Updated task, Check-in record, any spawned recurring occurrence, and parent state.
	*/
	checkinTask(req) {
		return this.store.transaction(() => {
			const existing = this.store.getTask(req.taskId);
			if (existing === null) throw new TaskError("task/not-found", `Task "${req.taskId}" not found`, { taskId: req.taskId });
			if (isTerminalStatus(existing.status)) throw new TaskError("task/bad-request", "Cannot check in on a completed or cancelled task");
			const now = this.now();
			const targetStatus = req.status ?? (existing.status === "needs_clarification" ? "tracking" : existing.status);
			const hasActiveChildren = this.hasActiveSubtasks(existing.id);
			const source = req.source ?? "manual";
			const beforeSnap = this.makeSnapshot(existing);
			const snapshotIds = [existing.id];
			if (existing.parentId !== null) snapshotIds.push(existing.parentId);
			const undoSnapshots = this.captureUndoSnapshot(snapshotIds);
			const nextAction = normalizeOptionalNextAction(req.nextAction, existing.nextAction);
			const nextActorId = this.resolveOptionalPersonIdUpdate(existing.actorId, req.actorId, req.actorName);
			const resolvedFollowUp = resolveFollowUpInput(req.followUp);
			const nextFollowUp = resolvedFollowUp === void 0 ? existing.followUp : resolvedFollowUp;
			if (targetStatus === "completed" && hasActiveChildren) throw new TaskError("task/has-active-subtasks", "Cannot complete a parent task while unfinished subtasks remain active; complete, cancel, or promote subtasks first", { taskId: existing.id });
			if (targetStatus === "needs_clarification" && hasActiveChildren) throw new TaskError("task/has-active-subtasks", "Cannot move a parent task with active subtasks back to needs_clarification", { taskId: existing.id });
			if (isTrackedStatus(targetStatus)) {
				const check = validateLeafTriad(targetStatus, hasActiveChildren, {
					nextAction,
					actorId: nextActorId,
					followUp: nextFollowUp
				});
				if (!check.ok) throw new TaskError("task/triad-required", `Check-in on unfinished leaf task requires complete Follow-up Triad; missing: ${check.missing.join(", ")}`, { missing: check.missing });
			}
			const updated = {
				...existing,
				status: targetStatus,
				nextAction,
				actorId: nextActorId,
				followUp: nextFollowUp,
				updatedAt: now,
				completedAt: targetStatus === "completed" ? now : existing.completedAt,
				cancelledAt: targetStatus === "cancelled" ? now : existing.cancelledAt
			};
			this.store.saveTask(updated);
			const afterSnap = this.makeSnapshot(updated);
			const checkin = {
				id: newCheckinId(),
				taskId: updated.id,
				createdAt: now,
				summary: req.summary.trim(),
				source,
				before: beforeSnap,
				after: afterSnap
			};
			this.store.insertCheckin(checkin);
			const createdTaskIds = [];
			let spawnedId;
			if (targetStatus === "completed" && updated.parentId === null && updated.recurrenceKind !== "none" && updated.followUp !== null && this.store.listSubtasks(updated.id).length === 0) {
				const spawned = this.spawnNextRecurrence(updated, now);
				spawnedId = spawned.id;
				createdTaskIds.push(spawned.id);
			}
			let parentBecameLeafWithoutClosure = false;
			if (isTerminalStatus(targetStatus) && updated.parentId !== null) parentBecameLeafWithoutClosure = this.reconcileParentAfterChildClosed(updated.parentId, req.parentResolution, source, now, "child_closed");
			let undoId;
			if (req.recordUndo !== false) undoId = this.recordUndo(resolveUndoOpForCheckin(targetStatus), `跟进「${updated.title}」`, {
				tasks: undoSnapshots,
				createdTaskIds
			});
			const { viewsById, allViews } = this.loadHydratedIndex();
			return {
				task: viewsById.get(updated.id),
				checkin,
				...spawnedId !== void 0 ? { spawnedTask: viewsById.get(spawnedId) } : {},
				...updated.parentId !== null ? { parentTask: viewsById.get(updated.parentId) } : {},
				parentBecameLeafWithoutClosure,
				...undoId !== void 0 ? { undoId } : {},
				counts: this.computeCountsFromViews(allViews)
			};
		});
	}
	/**
	* Mark a task completed (spawning next occurrence if recurring and reconciling parent if last active subtask).
	*/
	completeTask(req) {
		return this.checkinTask({
			taskId: req.taskId,
			summary: req.summary?.trim() || "标记任务已完成",
			source: req.source ?? "manual",
			status: "completed",
			parentResolution: req.parentResolution,
			recordUndo: req.recordUndo
		});
	}
	/**
	* Mark a task cancelled (stopping recurrence series and reconciling parent if last active subtask).
	*/
	cancelTask(req) {
		return this.checkinTask({
			taskId: req.taskId,
			summary: req.summary?.trim() || "取消任务，停止跟进",
			source: req.source ?? "manual",
			status: "cancelled",
			parentResolution: req.parentResolution,
			recordUndo: req.recordUndo
		});
	}
	/**
	* Reopen a completed or cancelled task back into an unfinished state (enforcing leaf triad if tracked).
	*/
	reopenTask(req) {
		return this.store.transaction(() => {
			const existing = this.store.getTask(req.taskId);
			if (existing === null) throw new TaskError("task/not-found", `Task "${req.taskId}" not found`, { taskId: req.taskId });
			const now = this.now();
			const hasActiveChildren = this.hasActiveSubtasks(existing.id);
			const targetStatus = req.status ?? "tracking";
			const nextAction = normalizeOptionalNextAction(req.nextAction, existing.nextAction);
			const nextActorId = this.resolveOptionalPersonIdUpdate(existing.actorId, req.actorId, req.actorName);
			const resolvedFollowUp = resolveFollowUpInput(req.followUp);
			const nextFollowUp = resolvedFollowUp === void 0 ? existing.followUp : resolvedFollowUp;
			const triadCheck = validateLeafTriad(targetStatus, hasActiveChildren, {
				nextAction,
				actorId: nextActorId,
				followUp: nextFollowUp
			});
			if (!triadCheck.ok) throw new TaskError("task/triad-required", `Reopening into tracked state requires complete Follow-up Triad; missing: ${triadCheck.missing.join(", ")}`, { missing: triadCheck.missing });
			const beforeSnap = this.makeSnapshot(existing);
			const undoSnapshots = this.captureUndoSnapshot([existing.id]);
			const updated = {
				...existing,
				status: targetStatus,
				nextAction,
				actorId: nextActorId,
				followUp: nextFollowUp,
				updatedAt: now,
				completedAt: null,
				cancelledAt: null
			};
			this.store.saveTask(updated);
			const checkin = {
				id: newCheckinId(),
				taskId: updated.id,
				createdAt: now,
				summary: req.summary?.trim() || "重新开启任务",
				source: "manual",
				before: beforeSnap,
				after: this.makeSnapshot(updated)
			};
			this.store.insertCheckin(checkin);
			let undoId;
			if (req.recordUndo !== false) undoId = this.recordUndo("reopen", `重新开启「${updated.title}」`, {
				tasks: undoSnapshots,
				createdTaskIds: []
			});
			const { viewsById, allViews } = this.loadHydratedIndex();
			return {
				task: viewsById.get(updated.id),
				checkin,
				...undoId !== void 0 ? { undoId } : {},
				counts: this.computeCountsFromViews(allViews)
			};
		});
	}
	/**
	* Delete a task with explicit subtask handling (`cascade` or `promote`) and full undo snapshot.
	*/
	deleteTask(req) {
		return this.store.transaction(() => {
			const existing = this.store.getTask(req.taskId);
			if (existing === null) throw new TaskError("task/not-found", `Task "${req.taskId}" not found`, { taskId: req.taskId });
			const now = this.now();
			const strategy = req.subtaskStrategy ?? "cascade";
			const subtasks = this.store.listSubtasks(existing.id);
			const snapshotIds = [existing.id, ...subtasks.map((s) => s.id)];
			if (existing.parentId !== null) snapshotIds.push(existing.parentId);
			const undoSnapshots = this.captureUndoSnapshot(snapshotIds);
			const deletedTaskIds = [];
			const promotedSubtaskIds = [];
			if (strategy === "promote") for (const sub of subtasks) {
				this.store.saveTask({
					...sub,
					parentId: null,
					updatedAt: now
				});
				promotedSubtaskIds.push(sub.id);
			}
			else for (const sub of subtasks) {
				this.store.deleteTask(sub.id);
				deletedTaskIds.push(sub.id);
			}
			this.store.deleteTask(existing.id);
			deletedTaskIds.push(existing.id);
			if (existing.parentId !== null) this.reconcileParentAfterChildClosed(existing.parentId, { kind: "default_accept" }, "system", now, "child_removed");
			let undoId;
			if (req.recordUndo !== false) undoId = this.recordUndo("delete", `删除任务「${existing.title}」`, {
				tasks: undoSnapshots,
				createdTaskIds: []
			});
			return {
				deletedTaskIds,
				promotedSubtaskIds,
				...undoId !== void 0 ? { undoId } : {},
				counts: this.getCounts()
			};
		});
	}
	/**
	* Promote a subtask to a standalone top-level task.
	*/
	promoteSubtask(taskId) {
		return this.store.transaction(() => {
			const existing = this.store.getTask(taskId);
			if (existing === null) throw new TaskError("task/not-found", `Task "${taskId}" not found`, { taskId });
			if (existing.parentId === null) {
				const { viewsById, allViews } = this.loadHydratedIndex();
				return {
					task: viewsById.get(existing.id),
					counts: this.computeCountsFromViews(allViews)
				};
			}
			const now = this.now();
			const parentId = existing.parentId;
			const undoSnapshots = this.captureUndoSnapshot([existing.id, parentId]);
			this.store.saveTask({
				...existing,
				parentId: null,
				updatedAt: now
			});
			this.reconcileParentAfterChildClosed(parentId, { kind: "default_accept" }, "system", now, "child_removed");
			const undoId = this.recordUndo("promote", `将子任务「${existing.title}」提升为独立任务`, {
				tasks: undoSnapshots,
				createdTaskIds: []
			});
			const { viewsById, allViews } = this.loadHydratedIndex();
			return {
				task: viewsById.get(existing.id),
				parentTask: viewsById.get(parentId),
				undoId,
				counts: this.computeCountsFromViews(allViews)
			};
		});
	}
	/**
	* Atomically update multiple tasks in a single transaction with one unified undo entry.
	*/
	batchUpdateTasks(req) {
		return this.store.transaction(() => {
			const uniqueIds = [...new Set(req.taskIds)];
			const resolvedFollowUp = resolveFollowUpInput(req.followUp);
			const resolvedActor = req.actorId !== void 0 || req.actorName !== void 0 ? this.resolvePersonRef(req.actorId, req.actorName, true) : void 0;
			let resolvedProject = void 0;
			if (req.projectId === null) resolvedProject = null;
			else if (req.projectId !== void 0) resolvedProject = this.resolveProjectRef(req.projectId, void 0);
			const existingTasks = [];
			const snapshotIds = [];
			for (const id of uniqueIds) {
				const t = this.store.getTask(id);
				if (t === null) throw new TaskError("task/not-found", `Task "${id}" not found`, { taskId: id });
				existingTasks.push(t);
				snapshotIds.push(t.id);
				if (t.parentId !== null) snapshotIds.push(t.parentId);
			}
			const undoSnapshots = this.captureUndoSnapshot(snapshotIds);
			const createdTaskIds = [];
			const now = this.now();
			for (const t of existingTasks) {
				const hasActiveChildren = this.hasActiveSubtasks(t.id);
				const nextStatus = req.status ?? t.status;
				const nextActorId = resolvedActor !== void 0 ? resolvedActor?.id ?? null : t.actorId;
				const nextFollowUp = resolvedFollowUp !== void 0 ? resolvedFollowUp : t.followUp;
				const nextProjectId = resolvedProject !== void 0 ? resolvedProject?.id ?? null : t.projectId;
				const nextPriority = req.priority ?? t.priority;
				if (nextStatus === "completed" && hasActiveChildren) throw new TaskError("task/has-active-subtasks", `Cannot complete parent task "${t.title}" while unfinished subtasks remain active`, { taskId: t.id });
				if (isTrackedStatus(nextStatus)) {
					const check = validateLeafTriad(nextStatus, hasActiveChildren, {
						nextAction: t.nextAction,
						actorId: nextActorId,
						followUp: nextFollowUp
					});
					if (!check.ok) throw new TaskError("task/triad-required", `Task "${t.title}" requires complete Follow-up Triad; missing: ${check.missing.join(", ")}`, {
						taskId: t.id,
						missing: check.missing
					});
				}
				const beforeSnap = this.makeSnapshot(t);
				const updated = {
					...t,
					status: nextStatus,
					actorId: nextActorId,
					followUp: nextFollowUp,
					projectId: nextProjectId,
					priority: nextPriority,
					updatedAt: now,
					completedAt: nextStatus === "completed" ? now : t.completedAt,
					cancelledAt: nextStatus === "cancelled" ? now : t.cancelledAt
				};
				this.store.saveTask(updated);
				if (req.summary !== void 0 && req.summary.trim() !== "") this.store.insertCheckin({
					id: newCheckinId(),
					taskId: updated.id,
					createdAt: now,
					summary: req.summary.trim(),
					source: "ai",
					before: beforeSnap,
					after: this.makeSnapshot(updated)
				});
				if (nextStatus === "completed" && updated.parentId === null && updated.recurrenceKind !== "none" && updated.followUp !== null && this.store.listSubtasks(updated.id).length === 0) {
					const spawned = this.spawnNextRecurrence(updated, now);
					createdTaskIds.push(spawned.id);
				}
				if (isTerminalStatus(nextStatus) && updated.parentId !== null) this.reconcileParentAfterChildClosed(updated.parentId, { kind: "default_accept" }, "ai", now, "child_closed");
			}
			let undoId;
			if (req.recordUndo !== false) undoId = this.recordUndo("batch_update", `批量更新 ${existingTasks.length} 条任务`, {
				tasks: undoSnapshots,
				createdTaskIds
			});
			const { viewsById, allViews } = this.loadHydratedIndex();
			return {
				updatedTasks: uniqueIds.map((id) => viewsById.get(id)).filter(Boolean),
				...undoId !== void 0 ? { undoId } : {},
				counts: this.computeCountsFromViews(allViews)
			};
		});
	}
	spawnNextRecurrence(completed, now) {
		const rule = completed.recurrenceKind;
		if (rule === "none" || completed.followUp === null) return completed;
		const nextFollowUp = computeNextRecurrenceFollowUp(completed.followUp, rule, now);
		const nextTask = {
			...completed,
			id: newTaskId(),
			status: "tracking",
			followUp: nextFollowUp,
			deadlineDate: null,
			delegatedAt: now,
			createdAt: now,
			updatedAt: now,
			completedAt: null,
			cancelledAt: null
		};
		this.store.saveTask(nextTask);
		return nextTask;
	}
	/**
	* Maintain ADR-0001 when a subtask closes or is detached/deleted:
	* - Never promote an unclarified (`needs_clarification`) parent automatically.
	* - On `'child_removed'` (delete/promote), leave a tracked parent untouched if its own triad is already complete.
	* - On `'child_closed'`, apply explicit closure, explicit acceptance triad, or synthesize the Myself acceptance triad.
	*/
	reconcileParentAfterChildClosed(parentId, resolution, source, now, trigger) {
		const parent = this.store.getTask(parentId);
		if (parent === null || isTerminalStatus(parent.status)) return false;
		if (this.hasActiveSubtasks(parent.id)) return false;
		if (parent.status === "needs_clarification") return false;
		if (trigger === "child_removed") {
			if (validateLeafTriad(parent.status, false, {
				nextAction: parent.nextAction,
				actorId: parent.actorId,
				followUp: parent.followUp
			}).ok) return false;
		}
		const beforeSnap = this.makeSnapshot(parent);
		if (resolution?.kind === "complete") {
			const updatedParent = {
				...parent,
				status: "completed",
				updatedAt: now,
				completedAt: now
			};
			this.store.saveTask(updatedParent);
			this.store.insertCheckin({
				id: newCheckinId(),
				taskId: parent.id,
				createdAt: now,
				summary: resolution.summary?.trim() || "全部子任务已完成，确认关闭父任务",
				source,
				before: beforeSnap,
				after: this.makeSnapshot(updatedParent)
			});
			return false;
		}
		if (resolution?.kind === "triad") {
			const actor = this.resolvePersonRef(resolution.triad.actorId, resolution.triad.actorName, true);
			const followUp = resolveFollowUpInput(resolution.triad.followUp);
			if (actor === null || followUp === void 0 || followUp === null) throw new TaskError("task/triad-required", "Parent acceptance triad must include valid actor and followUp");
			const updatedParent = {
				...parent,
				nextAction: resolution.triad.nextAction.trim(),
				actorId: actor.id,
				followUp,
				updatedAt: now
			};
			this.store.saveTask(updatedParent);
			this.store.insertCheckin({
				id: newCheckinId(),
				taskId: parent.id,
				createdAt: now,
				summary: resolution.summary?.trim() || "全部子任务已终结，更新父任务验收三要素",
				source,
				before: beforeSnap,
				after: this.makeSnapshot(updatedParent)
			});
			return false;
		}
		const defaultTriad = createDefaultAcceptanceTriad(now, "zh");
		const updatedParent = {
			...parent,
			nextAction: defaultTriad.nextAction,
			actorId: defaultTriad.actorId,
			followUp: defaultTriad.followUp,
			updatedAt: now
		};
		this.store.saveTask(updatedParent);
		this.store.insertCheckin({
			id: newCheckinId(),
			taskId: parent.id,
			createdAt: now,
			summary: trigger === "child_closed" ? "全部子任务已终结，等待确认父任务整体验收并关闭" : "子任务已移除，已为父任务补齐默认验收三要素",
			source: "system",
			before: beforeSnap,
			after: this.makeSnapshot(updatedParent)
		});
		return trigger === "child_closed";
	}
	getUndoStatus(undoId) {
		const entry = this.store.getUndoEntry(undoId);
		if (entry === null) return {
			exists: false,
			reverted: false
		};
		return {
			exists: true,
			reverted: entry.revertedAt !== null,
			entry: {
				undoId: entry.undoId,
				op: entry.op,
				summary: entry.summary,
				taskIds: entry.taskIds,
				createdAt: entry.createdAt,
				revertedAt: entry.revertedAt
			}
		};
	}
	listUndoEntries(limit = 30) {
		return this.store.listUndoEntries(limit);
	}
	revertUndo(undoId) {
		return this.store.transaction(() => {
			const entry = this.store.getUndoEntry(undoId);
			if (entry === null) throw new TaskError("task/undo-not-found", `Undo record "${undoId}" not found`, { undoId });
			if (entry.revertedAt !== null) throw new TaskError("task/undo-already-reverted", "This action has already been undone", { undoId });
			for (const createdId of [...entry.payload.createdTaskIds].reverse()) this.store.deleteTask(createdId);
			const restoreRows = [...entry.payload.tasks].filter((snap) => snap.existed && snap.task !== null).sort((a, b) => parentFirstRank(a.task.parentId) - parentFirstRank(b.task.parentId));
			const restoredIds = new Set(restoreRows.map((r) => r.task.id));
			for (const snap of restoreRows) {
				if (snap.task.actorId !== null && this.store.getPerson(snap.task.actorId) === null) throw new TaskError("task/undo-conflict", "Cannot undo because a referenced person was merged or removed after this action", {
					undoId,
					missingPersonId: snap.task.actorId
				});
				if (snap.task.ownerId !== null && this.store.getPerson(snap.task.ownerId) === null) throw new TaskError("task/undo-conflict", "Cannot undo because a referenced owner was merged or removed after this action", {
					undoId,
					missingPersonId: snap.task.ownerId
				});
				if (snap.task.parentId !== null && !restoredIds.has(snap.task.parentId) && this.store.getTask(snap.task.parentId) === null) throw new TaskError("task/undo-conflict", "Cannot undo because the parent task no longer exists", {
					undoId,
					missingParentId: snap.task.parentId
				});
			}
			try {
				for (const snap of restoreRows) {
					const safeProjectId = snap.task.projectId !== null && this.store.getProject(snap.task.projectId) === null ? null : snap.task.projectId;
					this.store.saveTask({
						...snap.task,
						projectId: safeProjectId
					});
				}
				for (const snap of restoreRows) this.store.replaceCheckinsForTask(snap.task.id, snap.checkins);
			} catch (error) {
				throw new TaskError("task/undo-conflict", `Could not restore undo snapshot: ${error instanceof Error ? error.message : String(error)}`, { undoId }, { cause: error });
			}
			this.store.markUndoReverted(undoId, this.now());
			return {
				reverted: true,
				summary: entry.summary,
				counts: this.getCounts()
			};
		});
	}
	listPeople(includeArchived = false) {
		const { allViews } = this.loadHydratedIndex();
		return this.store.listPeople(includeArchived).map((person) => {
			let activeCount = 0;
			let overdueCount = 0;
			let dueTodayCount = 0;
			let ownedCount = 0;
			for (const t of allViews) {
				if (!isUnfinishedStatus(t.status)) continue;
				if ((t.ownerId ?? t.actorId) === person.id) ownedCount += 1;
				if (!t.isLeaf || t.actorId !== person.id) continue;
				activeCount += 1;
				if (t.dueBucket === "overdue") overdueCount += 1;
				else if (t.dueBucket === "due_today") dueTodayCount += 1;
			}
			return {
				...person,
				activeCount,
				overdueCount,
				dueTodayCount,
				ownedCount
			};
		});
	}
	upsertPerson(req) {
		return this.store.transaction(() => {
			const now = this.now();
			const cleanName = req.name.trim();
			if (cleanName === "") throw new TaskError("task/bad-request", "Person name cannot be empty");
			if (req.personId !== void 0) {
				const existing = this.store.getPerson(req.personId);
				if (existing === null) throw new TaskError("task/person-not-found", `Person "${req.personId}" not found`);
				const updated = {
					...existing,
					name: cleanName,
					aliases: req.aliases !== void 0 ? normalizeAliases(req.aliases, cleanName) : existing.aliases,
					team: req.team !== void 0 ? req.team.trim() : existing.team,
					role: req.role !== void 0 ? req.role.trim() : existing.role,
					imChannel: req.imChannel !== void 0 ? req.imChannel : existing.imChannel,
					imHandle: req.imHandle !== void 0 ? req.imHandle.trim() : existing.imHandle,
					notes: req.notes !== void 0 ? req.notes.trim() : existing.notes,
					updatedAt: now
				};
				this.store.savePerson(updated);
				return updated;
			}
			const created = {
				id: newPersonId(),
				isSelf: false,
				name: cleanName,
				aliases: normalizeAliases(req.aliases, cleanName),
				team: req.team?.trim() ?? "",
				role: req.role?.trim() ?? "",
				imChannel: req.imChannel ?? null,
				imHandle: req.imHandle?.trim() ?? "",
				notes: req.notes?.trim() ?? "",
				archived: false,
				createdAt: now,
				updatedAt: now
			};
			this.store.savePerson(created);
			return created;
		});
	}
	mergePeople(sourcePersonId, targetPersonId) {
		return this.store.transaction(() => {
			if (sourcePersonId === targetPersonId) throw new TaskError("task/person-invalid-op", "Cannot merge a person into themselves");
			const source = this.store.getPerson(sourcePersonId);
			const target = this.store.getPerson(targetPersonId);
			if (source === null) throw new TaskError("task/person-not-found", `Source person "${sourcePersonId}" not found`);
			if (target === null) throw new TaskError("task/person-not-found", `Target person "${targetPersonId}" not found`);
			if (source.isSelf) throw new TaskError("task/person-invalid-op", "Built-in Myself identity cannot be merged away");
			const now = this.now();
			const mergedAliases = normalizeAliases([
				...target.aliases,
				source.name,
				...source.aliases
			], target.name);
			const updatedTarget = {
				...target,
				aliases: mergedAliases,
				team: target.team || source.team,
				role: target.role || source.role,
				imChannel: target.imChannel ?? source.imChannel,
				imHandle: target.imHandle || source.imHandle,
				notes: target.notes && source.notes ? `${target.notes}\n${source.notes}` : target.notes || source.notes,
				updatedAt: now
			};
			this.store.savePerson(updatedTarget);
			this.store.reassignAndDeletePerson(source.id, target.id, now);
			return updatedTarget;
		});
	}
	archivePerson(personId, archived) {
		return this.store.transaction(() => {
			const existing = this.store.getPerson(personId);
			if (existing === null) throw new TaskError("task/person-not-found", `Person "${personId}" not found`);
			if (existing.isSelf && archived) throw new TaskError("task/person-invalid-op", "Built-in Myself identity cannot be archived");
			const updated = {
				...existing,
				archived,
				updatedAt: this.now()
			};
			this.store.savePerson(updated);
			return updated;
		});
	}
	listProjects(includeArchived = false) {
		const { allViews } = this.loadHydratedIndex();
		return this.store.listProjects(includeArchived).map((project) => {
			let activeCount = 0;
			let overdueCount = 0;
			let needsClarificationCount = 0;
			let completedCount = 0;
			for (const t of allViews) {
				if (t.projectId !== project.id) continue;
				if (t.status === "completed") completedCount += 1;
				else if (t.status === "cancelled") continue;
				else if (t.status === "needs_clarification") {
					if (t.isLeaf) needsClarificationCount += 1;
				} else if (t.isLeaf) {
					activeCount += 1;
					if (t.dueBucket === "overdue") overdueCount += 1;
				}
			}
			return {
				...project,
				activeCount,
				overdueCount,
				needsClarificationCount,
				completedCount
			};
		});
	}
	upsertProject(req) {
		return this.store.transaction(() => {
			const now = this.now();
			const cleanName = req.name.trim();
			if (cleanName === "") throw new TaskError("task/bad-request", "Project name cannot be empty");
			const conflict = this.store.findProjectByName(cleanName);
			if (conflict !== null && conflict.id !== req.projectId) throw new TaskError("task/project-duplicate", `Project "${cleanName}" already exists`);
			if (req.projectId !== void 0) {
				const existing = this.store.getProject(req.projectId);
				if (existing === null) throw new TaskError("task/project-not-found", `Project "${req.projectId}" not found`);
				const updated = {
					...existing,
					name: cleanName,
					description: req.description !== void 0 ? req.description.trim() : existing.description,
					color: req.color !== void 0 && req.color.trim() !== "" ? req.color.trim() : existing.color,
					updatedAt: now
				};
				this.store.saveProject(updated);
				return updated;
			}
			const existingCount = this.store.listProjects(true).length;
			const created = {
				id: newProjectId(),
				name: cleanName,
				description: req.description?.trim() ?? "",
				color: req.color?.trim() || PROJECT_COLORS[existingCount % PROJECT_COLORS.length] || "#2563EB",
				archived: false,
				createdAt: now,
				updatedAt: now
			};
			this.store.saveProject(created);
			return created;
		});
	}
	archiveProject(projectId, archived) {
		return this.store.transaction(() => {
			const existing = this.store.getProject(projectId);
			if (existing === null) throw new TaskError("task/project-not-found", `Project "${projectId}" not found`);
			const updated = {
				...existing,
				archived,
				updatedAt: this.now()
			};
			this.store.saveProject(updated);
			return updated;
		});
	}
	/**
	* Return unfinished leaf tasks with exact datetime follow-ups whose timestamp has arrived.
	*/
	findDueExactTasks() {
		const { nowMs, allViews } = this.loadHydratedIndex();
		return allViews.filter((t) => isTrackedStatus(t.status) && t.isLeaf && t.followUp?.kind === "datetime" && t.followUp.at <= nowMs);
	}
	hasReminderMark(key) {
		return this.store.hasReminderMark(key);
	}
	setReminderMark(key, firedAt) {
		this.store.setReminderMark(key, firedAt);
	}
	/** Export raw rows for structured JSON backup. */
	exportRawSnapshot(includeArchive) {
		const projects = this.store.listProjects(true);
		const people = this.store.listPeople(true);
		const allTasks = this.store.listAllTasks();
		const tasks = includeArchive ? allTasks : allTasks.filter((t) => isUnfinishedStatus(t.status));
		const includedIds = new Set(tasks.map((t) => t.id));
		return {
			projects,
			people,
			tasks,
			checkins: this.store.listAllCheckins().filter((c) => includedIds.has(c.taskId))
		};
	}
	/** Helper formatting a single task summary for tool responses and briefings. */
	formatTaskOneLiner(task) {
		const actor = task.actor?.name ?? "待定";
		const next = task.nextAction ?? "待明确下一步";
		const when = formatFollowUpLabel(task.effectiveFollowUp) ?? "待定时间";
		return `[${task.priority.toUpperCase()}] ${task.title} — 下一步：${next} ｜ 行动人：${actor} ｜ 跟进：${when}`;
	}
};
// src/index.ts
/** Stable Cordis plugin name. */
const name = "oh-my-task";
/**
* Read the package version from `package.json` across both source and bundled runs.
* @returns Package semver string, or `'0.0.0'` if unreadable.
*/
function readPluginPackageVersion() {
	let raw;
	try {
		raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
	} catch (_readFailed) {
		return "0.0.0";
	}
	try {
		const parsed = JSON.parse(raw);
		if (typeof parsed.version === "string" && parsed.version.trim() !== "") return parsed.version.trim();
	} catch (_invalidManifest) {
		return "0.0.0";
	}
	return "0.0.0";
}
const PLUGIN_VERSION = readPluginPackageVersion();
/**
* Mount the `oh-my-task` Host Cordis plugin.
* Initializes live settings, `node:sqlite` storage, core domain service, isolated AI side session,
* model-facing `task_*` tools, tiered reminder scheduler, SSE event bus, and Fetch/RPC transport.
* @param ctx - Cordis plugin context.
* @param input - Validated plugin configuration.
*/
async function apply(ctx, input = {}) {
	const config = resolveTaskConfig(input);
	const readyAt = Date.now();
	const settings = new TaskSettingsStore(config);
	const store = new TaskSqliteStore((await settings.load()).storageDir);
	store.open();
	const service = new TaskDomainService(store);
	const events = new TaskEventBus();
	const aiSessions = new TaskAiSessionService(ctx, config.metaDir, service);
	let disposed = false;
	const inflightOps = /* @__PURE__ */ new Set();
	const gate = {
		isDisposed: () => disposed,
		runTracked: async (op) => {
			if (disposed) throw new TaskError("task/disposed", "oh-my-task plugin is shutting down");
			const task = Promise.resolve().then(op);
			inflightOps.add(task);
			try {
				return await task;
			} finally {
				inflightOps.delete(task);
			}
		}
	};
	const scheduler = new ReminderScheduler({
		service,
		events,
		getSettings: () => settings.getSnapshot(),
		onTriggerDailyAiBriefing: async (todayDate) => {
			if (disposed) return void 0;
			const { sessionId } = await aiSessions.triggerBriefing(todayDate);
			return sessionId;
		},
		onWarn: (message, error) => {
			ctx.logger?.warn?.(`[oh-my-task] ${message}`, { error });
		}
	});
	const agentBinding = installTaskAgentBinding(ctx, {
		service,
		settings,
		events,
		aiSessions,
		gate
	});
	registerTaskHostTransport(ctx, {
		pluginVersion: PLUGIN_VERSION,
		readyAt,
		service,
		settings,
		events,
		scheduler,
		aiSessions,
		gate,
		onSettingsChanged: (storageDirChanged) => {
			if (disposed) return;
			const current = settings.getSnapshot();
			if (storageDirChanged) store.reopenAt(current.storageDir);
			agentBinding.syncAllAgents();
			scheduler.reschedule();
		}
	});
	scheduler.start();
	ctx.effect(() => async () => {
		disposed = true;
		await scheduler.dispose();
		await aiSessions.disposeAll();
		await Promise.allSettled([...inflightOps]);
		events.close();
		store.dispose();
	}, "oh-my-task: ordered host shutdown");
}
export { Config, TaskError, TaskToolError, apply, name, readPluginPackageVersion };

//# sourceMappingURL=index.js.map