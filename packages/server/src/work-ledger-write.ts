import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  atomicJson,
  computeNextRunAt,
  ERR_LEDGER_LOCK_TIMEOUT,
  formatDateInTimeZone,
  isSafeResultLink,
  MAX_RUN_HISTORY_STORED,
  normalizeScheduleScope,
  normalizeScheduleType,
  parseRecurrenceRule,
  parseRunHistoryEntries,
  canCloseAsDone,
  isReservedLedgerStem,
  resolveTimeZone,
  resolveWorkLedgerLocation,
  safeLedgerName,
  VALID_WORK_LEDGER_STATUSES,
  withLock,
  type WorkLedgerStatus,
  type WorkRecurrenceRule,
  type WorkRunHistoryEntry,
  type WorkScheduleScope,
  type WorkScheduleType,
} from "@naia-adk/core"
import { inferTenantSlugFromRoot } from "./team-context.js"

export function resolveWorkWakeSpoolDir(
  ledgerDir: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string {
  const configuredDir = (env.NAIA_WORK_WAKE_SPOOL_DIR ?? env.NAIA_MESSENGER_WAKE_SPOOL_DIR)?.trim()
  return configuredDir
    ? path.resolve(configuredDir)
    : path.join(path.dirname(path.resolve(ledgerDir)), "wake-spool")
}

export class LedgerWriteError extends Error {
  statusCode: number
  code: string
  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.name = "LedgerWriteError"
    this.statusCode = statusCode
    this.code = code
  }
}

export interface CreateLedgerItemInput {
  id?: string
  role: string
  title: string
  status?: WorkLedgerStatus
  due?: string | null
  note?: string
  group_id?: string | null
  scheduleType?: WorkScheduleType
  scheduleScope?: WorkScheduleScope
  recurrence?: WorkRecurrenceRule | null
  nextRunAt?: string | null
  resultLinks?: string[]
  regularScheduleId?: string | null
  timezone?: string
  client_request_id?: string
  card_kind?: "manual" | "task_worker" | "review_gated_worker"
  require_review?: boolean
  worker?: { name?: string } | null
}

export interface PatchLedgerItemInput {
  role?: string
  action?: "start_run" | "finish_run" | "archive"
  runId?: string
  outcome?: "done" | "failed"
  workerName?: string | null
  status?: WorkLedgerStatus
  title?: string
  note?: string
  due?: string | null
  group_id?: string | null
  scheduleType?: WorkScheduleType
  scheduleScope?: WorkScheduleScope
  recurrence?: WorkRecurrenceRule | null
  nextRunAt?: string | null
  resultLinks?: string[]
  regularScheduleId?: string | null
  timezone?: string
}

function isStrictUtcIso(value: unknown): value is string {
  return (
    typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value))
  )
}

function toUtcIsoOrThrow(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new LedgerWriteError(400, "INVALID_DATE", `Invalid ${field}`)
  }
  const ms = Date.parse(value.trim())
  if (!Number.isFinite(ms)) {
    throw new LedgerWriteError(400, "INVALID_DATE", `Invalid ${field}`)
  }
  return new Date(ms).toISOString()
}

function sanitizeLinksOrThrow(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new LedgerWriteError(400, "INVALID_LINKS", "resultLinks must be an array")
  }
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== "string" || !isSafeResultLink(entry)) {
      throw new LedgerWriteError(400, "INVALID_LINKS", "Invalid or unsafe resultLink")
    }
    const clean = entry.trim()
    if (!out.includes(clean)) out.push(clean)
  }
  return out
}

function serializeHistoryEntry(entry: WorkRunHistoryEntry): Record<string, unknown> {
  return {
    run_id: entry.runId,
    started_at: entry.startedAt,
    finished_at: entry.finishedAt ?? null,
    status: entry.status,
    ...(entry.workerName ? { worker_name: entry.workerName } : {}),
    ...(entry.note ? { note: entry.note } : {}),
    ...(entry.resultLinks?.length ? { result_links: entry.resultLinks } : {}),
  }
}

async function resolveAllowedLedgerFile(
  adkRoot: string,
  rawRole: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Promise<{ role: string; filePath: string; realLedgerDir: string }> {
  let role: string
  try {
    role = safeLedgerName(rawRole)
  } catch {
    throw new LedgerWriteError(400, "INVALID_ROLE", "Invalid role name")
  }
  if (isReservedLedgerStem(role)) {
    throw new LedgerWriteError(400, "FORBIDDEN_ROLE", `Role ${role} is reserved`)
  }

  const effectiveEnv = inferTenantSlugFromRoot(adkRoot)
    ? {
        ...env,
        NAIA_WORK_LEDGER_CONFIG: undefined,
        NAIA_WORK_LEDGER_ROOT: undefined,
        NAIA_WORK_LEDGER_DIR: undefined,
      }
    : env
  const location = await resolveWorkLedgerLocation(adkRoot, effectiveEnv)
  if (!location.configured || !location.available || !location.dir) {
    throw new LedgerWriteError(503, "LEDGER_UNAVAILABLE", "Work ledger is not configured")
  }

  fs.mkdirSync(location.dir, { recursive: true })
  const realLedgerDir = fs.realpathSync.native(location.dir)

  // Allowlist: configured roles + existing non-symlink `<role>.json` files
  const allowedRoles = new Set<string>()
  for (const rc of location.config?.roles ?? []) {
    try {
      allowedRoles.add(safeLedgerName(rc.role))
    } catch {
      // ignore invalid config role
    }
  }
  const explicitLedgerRoles = (env.NAIA_WORK_LEDGER_ROLES ?? "").trim()
  const registrationRoleSource = explicitLedgerRoles
    ? explicitLedgerRoles.split(",")
    : (env.NAIA_MESSENGER_ROLES ?? "").trim()
      ? (env.NAIA_MESSENGER_ROLES ?? "").split(",").map((part) => part.split(":", 1)[0].trim())
      : (location.config?.roles ?? []).map((entry) => entry.role)
  for (const configuredRole of registrationRoleSource) {
    try {
      const candidate = safeLedgerName(configuredRole.trim())
      if (!isReservedLedgerStem(candidate)) allowedRoles.add(candidate)
    } catch { /* ignore invalid configured roles */ }
  }
  for (const entry of fs.readdirSync(realLedgerDir, { withFileTypes: true })) {
    if (!entry.name.endsWith(".json")) continue
    if (entry.isSymbolicLink() || !entry.isFile()) continue
    const stem = entry.name.slice(0, -5)
    try {
      const safeStem = safeLedgerName(stem)
      if (!isReservedLedgerStem(safeStem)) allowedRoles.add(safeStem)
    } catch {
      // ignore
    }
  }
  if (!allowedRoles.has(role)) {
    throw new LedgerWriteError(403, "ROLE_NOT_ALLOWED", `Role "${role}" is not in allowed ledger roles`)
  }

  const filePath = path.join(realLedgerDir, `${role}.json`)
  const resolvedParent = path.dirname(path.resolve(filePath))
  if (resolvedParent !== realLedgerDir) {
    throw new LedgerWriteError(400, "INVALID_PATH", "Ledger path escapes ledger directory")
  }
  if (fs.existsSync(filePath)) {
    const lst = fs.lstatSync(filePath)
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new LedgerWriteError(400, "INVALID_PATH", "Ledger file must be a regular file")
    }
  }
  return { role, filePath, realLedgerDir }
}

function readOrInitLedgerFile(filePath: string, role: string): {
  version: 1
  role: string
  report: { every_min: number; channel: string; last_msg_id: string | null; last_at: string | null }
  items: Record<string, unknown>[]
  [key: string]: unknown
} {
  if (!fs.existsSync(filePath)) {
    return {
      version: 1,
      role,
      report: { every_min: 30, channel: "", last_msg_id: null, last_at: null },
      items: [],
    }
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>
  if (!parsed || parsed.version !== 1 || parsed.role !== role || !Array.isArray(parsed.items)) {
    throw new LedgerWriteError(500, "CORRUPT_LEDGER", `Invalid ledger schema for ${role}`)
  }
  if (!parsed.report || typeof parsed.report !== "object") {
    parsed.report = { every_min: 30, channel: "", last_msg_id: null, last_at: null }
  }
  return parsed as {
    version: 1
    role: string
    report: { every_min: number; channel: string; last_msg_id: string | null; last_at: string | null }
    items: Record<string, unknown>[]
    [key: string]: unknown
  }
}

async function runWithLedgerLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await withLock(filePath, fn, { timeoutSec: 5 })
  } catch (err: any) {
    if (err?.code === ERR_LEDGER_LOCK_TIMEOUT) {
      throw new LedgerWriteError(409, ERR_LEDGER_LOCK_TIMEOUT, "Ledger file is busy; retry shortly")
    }
    throw err
  }
}

export async function createPortalWorkLedgerItem(
  adkRoot: string,
  input: CreateLedgerItemInput,
  options: { env?: NodeJS.ProcessEnv | Record<string, string | undefined>; now?: number; idempotencyKey?: string | null } = {},
): Promise<{ role: string; id: string; item: Record<string, unknown>; idempotent?: boolean }> {
  const env = options.env ?? process.env
  const nowMs = options.now ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()

  if (!input || typeof input !== "object") {
    throw new LedgerWriteError(400, "INVALID_BODY", "Request body must be an object")
  }
  const title = typeof input.title === "string" ? input.title.trim() : ""
  if (!title || title.length > 300) {
    throw new LedgerWriteError(400, "INVALID_TITLE", "title is required (1..300 chars)")
  }
  const note = typeof input.note === "string" ? input.note.trim() : ""
  if (note.length > 2000) {
    throw new LedgerWriteError(400, "INVALID_NOTE", "note exceeds 2000 chars")
  }

  let groupId: string | undefined
  if (input.group_id !== undefined && input.group_id !== null && String(input.group_id).trim() !== "") {
    try {
      groupId = safeLedgerName(String(input.group_id).trim())
    } catch {
      throw new LedgerWriteError(400, "INVALID_GROUP", "Invalid group_id")
    }
  }

  const parsedRecurrence = input.recurrence !== undefined && input.recurrence !== null
    ? parseRecurrenceRule(input.recurrence)
    : null
  if (input.recurrence !== undefined && input.recurrence !== null && !parsedRecurrence) {
    throw new LedgerWriteError(400, "INVALID_RECURRENCE", "Invalid recurrence rule")
  }

  const rawDue = input.due !== undefined && input.due !== null && String(input.due).trim() !== ""
    ? toUtcIsoOrThrow(input.due, "due")
    : null

  const scheduleType = normalizeScheduleType(input.scheduleType, {
    hasRecurrence: Boolean(parsedRecurrence),
    hasDue: rawDue !== null,
  })
  if (scheduleType === "recurring" && !parsedRecurrence) {
    throw new LedgerWriteError(400, "RECURRENCE_REQUIRED", "recurring work requires a valid recurrence rule")
  }

  const { role, filePath } = await resolveAllowedLedgerFile(adkRoot, input.role, env)
  const ledgerLocation = await resolveWorkLedgerLocation(adkRoot, inferTenantSlugFromRoot(adkRoot)
    ? { ...env, NAIA_WORK_LEDGER_CONFIG: undefined, NAIA_WORK_LEDGER_ROOT: undefined, NAIA_WORK_LEDGER_DIR: undefined }
    : env)
  const rawRequestId = options.idempotencyKey ?? input.client_request_id
  const clientRequestId = typeof rawRequestId === "string" && rawRequestId.trim()
    ? rawRequestId.trim().slice(0, 200)
    : undefined
  if (rawRequestId !== undefined && rawRequestId !== null && !clientRequestId) {
    throw new LedgerWriteError(400, "INVALID_CLIENT_REQUEST_ID", "client_request_id must be a non-empty string")
  }
  if (typeof rawRequestId === "string" && rawRequestId.length > 200) {
    throw new LedgerWriteError(400, "INVALID_CLIENT_REQUEST_ID", "client_request_id exceeds 200 characters")
  }
  const activeWakeRoles = new Set((env.NAIA_MESSENGER_ROLES ?? (env.NAIA_WORK_LEDGER_ROLES ?? (ledgerLocation.config?.roles ?? []).map((entry) => entry.role).join(",")))
    .split(",").map((part) => part.split(":", 1)[0].trim()).filter(Boolean))
  const ledgerDirReal = fs.realpathSync.native(path.dirname(filePath))
  const storageRoot = fs.realpathSync.native(path.dirname(ledgerDirReal))
  let realWakeDir: string | null = null
  if (activeWakeRoles.has(role)) {
    const wakeDir = resolveWorkWakeSpoolDir(ledgerDirReal, env)
    fs.mkdirSync(wakeDir, { recursive: true })
    realWakeDir = fs.realpathSync.native(wakeDir)
    if (realWakeDir !== storageRoot && !realWakeDir.startsWith(`${storageRoot}${path.sep}`)) {
      throw new LedgerWriteError(400, "INVALID_PATH", "Wake spool directory must be inside configured portal storage")
    }
  }
  const scheduleScope = normalizeScheduleScope(input.scheduleScope, { groupId, role })

  const tz = resolveTimeZone(input.timezone)
  let nextRunAt: string | null = null
  let effectiveDue: string | null = rawDue
  if (scheduleType === "recurring" && parsedRecurrence) {
    nextRunAt = input.nextRunAt
      ? toUtcIsoOrThrow(input.nextRunAt, "nextRunAt")
      : computeNextRunAt(parsedRecurrence, nowMs - 1000, { defaultTz: tz })
    if (!nextRunAt) {
      throw new LedgerWriteError(400, "INVALID_RECURRENCE", "Unable to compute nextRunAt from recurrence")
    }
    effectiveDue = nextRunAt
  } else if (scheduleType === "once" && !effectiveDue) {
    effectiveDue = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString()
  }

  const defaultStatus: WorkLedgerStatus =
    scheduleType === "recurring" || scheduleType === "ongoing" ? "waiting" : "open"
  const status: WorkLedgerStatus =
    input.status && VALID_WORK_LEDGER_STATUSES.has(input.status) ? input.status : defaultStatus

  const links = sanitizeLinksOrThrow(input.resultLinks)
  let regularScheduleId: string | undefined
  if (input.regularScheduleId !== undefined && input.regularScheduleId !== null && String(input.regularScheduleId).trim() !== "") {
    const rawReg = String(input.regularScheduleId).trim()
    if (/[\r\n\0]/.test(rawReg)) {
      throw new LedgerWriteError(400, "INVALID_REGULAR_SCHEDULE_ID", "regularScheduleId must be single-line")
    }
    regularScheduleId = rawReg.slice(0, 120)
  }

  const itemId = input.id
    ? (() => {
        try {
          return safeLedgerName(input.id)
        } catch {
          throw new LedgerWriteError(400, "INVALID_ID", "Invalid item id")
        }
      })()
    : `w-${randomUUID().slice(0, 8)}`

  return runWithLedgerLock(filePath, async () => {
    const ledger = readOrInitLedgerFile(filePath, role)
    if (clientRequestId) {
      const existing = ledger.items.find((it) => it && it.client_request_id === clientRequestId)
      if (existing) return { role, id: String(existing.id), item: existing, idempotent: true }
    }
    if (ledger.items.some((it) => it && it.id === itemId)) {
      throw new LedgerWriteError(409, "DUPLICATE_ID", `Item "${itemId}" already exists`)
    }
    const newItem: Record<string, unknown> = {
      id: itemId,
      title,
      status,
      due: effectiveDue,
      created_at: nowIso,
      checked_at: null,
      from: { msg_id: "", channel: "", quote: "" },
      note,
      worker: input.worker && typeof input.worker.name === "string" ? { name: input.worker.name } : null,
      card_kind: input.card_kind === "task_worker" || input.card_kind === "review_gated_worker" ? input.card_kind : "manual",
      require_review: input.card_kind === "task_worker" || input.card_kind === "review_gated_worker" ? input.require_review !== false : false,
      schedule_type: scheduleType,
      schedule_scope: scheduleScope,
      ...(groupId ? { group_id: groupId } : {}),
      ...(parsedRecurrence ? { recurrence: parsedRecurrence } : {}),
      ...(nextRunAt ? { next_run_at: nextRunAt } : {}),
      last_run_at: null,
      run_count: 0,
      run_history: [],
      ...(clientRequestId ? { client_request_id: clientRequestId } : {}),
      ...(links.length > 0 ? { links } : {}),
      ...(regularScheduleId ? { regular_schedule_id: regularScheduleId } : {}),
    }
    if (activeWakeRoles.has(role)) {
      const eventKey = `work-${createHash("sha256").update(`${role}:${itemId}`).digest("hex").slice(0, 16)}`
      const createdAt17 = new Date(nowMs).toISOString().replace(/[-:TZ.]/g, "")
      const spoolFile = `${createdAt17}-${eventKey}-route-${role}.json`
      newItem.wake_pending = { event_key: eventKey, spool_file: spoolFile, role, created_at: nowIso }
      const spoolPath = path.join(realWakeDir!, spoolFile)
      if (path.dirname(spoolPath) !== realWakeDir) throw new LedgerWriteError(400, "INVALID_PATH", "Wake spool path escapes configured directory")
    }
    ledger.items.push(newItem)
    await atomicJson(filePath, ledger)
    if (activeWakeRoles.has(role)) {
      const pending = newItem.wake_pending as { spool_file: string; event_key: string; created_at: string }
      const spoolPath = path.join(realWakeDir!, pending.spool_file)
      try {
        await atomicJson(spoolPath, {
          v: 1,
          role,
          file: pending.spool_file.replace(/\.json$/, ".md"),
          body: `[WORK] ${role} card=${itemId} event=${pending.event_key}\n${title}`,
          card_id: itemId,
          event_key: pending.event_key,
          created_at: pending.created_at,
        })
      } catch {
        // The committed outbox metadata is durable; the sweeper recreates a
        // missing envelope after a crash or transient spool write failure.
      }
    }
    return { role, id: itemId, item: newItem }
  })
}

export async function patchPortalWorkLedgerItem(
  adkRoot: string,
  rawRole: string,
  rawId: string,
  input: PatchLedgerItemInput,
  options: { env?: NodeJS.ProcessEnv | Record<string, string | undefined>; now?: number; reviewReceipt?: { role?: unknown; card_id?: unknown; attempt_id?: unknown; scope_mode?: unknown } | null } = {},
): Promise<{ role: string; id: string; item: Record<string, unknown> }> {
  const env = options.env ?? process.env
  const nowMs = options.now ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()

  let itemId: string
  try {
    itemId = safeLedgerName(rawId)
  } catch {
    throw new LedgerWriteError(400, "INVALID_ID", "Invalid item id")
  }
  const { role, filePath } = await resolveAllowedLedgerFile(adkRoot, rawRole, env)

  return runWithLedgerLock(filePath, async () => {
    const ledger = readOrInitLedgerFile(filePath, role)
    const idx = ledger.items.findIndex((it) => {
      const worker = it?.worker && typeof it.worker === "object" ? it.worker as Record<string, unknown> : null
      return Boolean(it && it.kind !== "worker" && (it.id === itemId || worker?.name === itemId))
    })
    if (idx === -1) {
      throw new LedgerWriteError(404, "NOT_FOUND", `Item "${itemId}" not found in role "${role}"`)
    }
    const item = { ...ledger.items[idx] }
    // Older cards can acquire worker metadata after creation. Treat those as
    // worker cards for the close gate even if their original manual marker
    // predates the worker assignment.
    if (((item.worker && typeof item.worker === "object") || item.kind === "task_worker") && item.card_kind === "manual") {
      item.card_kind = "task_worker"
      item.require_review = true
    }
    const tz = resolveTimeZone(input.timezone)

    // Optional metadata updates
    if (input.title !== undefined) {
      const t = typeof input.title === "string" ? input.title.trim() : ""
      if (!t || t.length > 300) throw new LedgerWriteError(400, "INVALID_TITLE", "title must be 1..300 chars")
      item.title = t
    }
    if (input.note !== undefined) {
      const n = typeof input.note === "string" ? input.note.trim() : ""
      if (n.length > 2000) throw new LedgerWriteError(400, "INVALID_NOTE", "note exceeds 2000 chars")
      item.note = n
    }
    if (input.group_id !== undefined) {
      if (input.group_id === null || String(input.group_id).trim() === "") {
        delete item.group_id
      } else {
        try {
          item.group_id = safeLedgerName(String(input.group_id).trim())
        } catch {
          throw new LedgerWriteError(400, "INVALID_GROUP", "Invalid group_id")
        }
      }
    }
    if (input.recurrence !== undefined) {
      if (input.recurrence === null) {
        delete item.recurrence
      } else {
        const parsedRec = parseRecurrenceRule(input.recurrence)
        if (!parsedRec) throw new LedgerWriteError(400, "INVALID_RECURRENCE", "Invalid recurrence rule")
        item.recurrence = parsedRec
      }
    }
    if (input.scheduleType !== undefined) {
      item.schedule_type = normalizeScheduleType(input.scheduleType)
    }
    if (input.scheduleScope !== undefined) {
      item.schedule_scope = normalizeScheduleScope(input.scheduleScope, {
        groupId: typeof item.group_id === "string" ? item.group_id : null,
        role,
      })
    }
    if (input.nextRunAt !== undefined) {
      if (input.nextRunAt === null || String(input.nextRunAt).trim() === "") {
        delete item.next_run_at
      } else {
        item.next_run_at = toUtcIsoOrThrow(input.nextRunAt, "nextRunAt")
      }
    }
    if (input.due !== undefined) {
      if (input.due === null || String(input.due).trim() === "") {
        item.due = null
      } else {
        item.due = toUtcIsoOrThrow(input.due, "due")
      }
    }
    if (input.regularScheduleId !== undefined) {
      if (input.regularScheduleId === null || String(input.regularScheduleId).trim() === "") {
        delete item.regular_schedule_id
      } else {
        const rawReg = String(input.regularScheduleId).trim()
        if (/[\r\n\0]/.test(rawReg)) {
          throw new LedgerWriteError(400, "INVALID_REGULAR_SCHEDULE_ID", "regularScheduleId must be single-line")
        }
        item.regular_schedule_id = rawReg.slice(0, 120)
      }
    }
    const extraLinks = input.resultLinks !== undefined ? sanitizeLinksOrThrow(input.resultLinks) : []
    if (extraLinks.length > 0) {
      const existing = Array.isArray(item.links) ? item.links.filter((x): x is string => typeof x === "string") : []
      for (const l of extraLinks) {
        if (!existing.includes(l)) existing.push(l)
      }
      item.links = existing
    }

    const currentScheduleType = normalizeScheduleType(item.schedule_type, {
      hasRecurrence: Boolean(parseRecurrenceRule(item.recurrence)),
      hasDue: isStrictUtcIso(item.due),
    })
    const fallbackAnchor =
      typeof item.created_at === "string" ? formatDateInTimeZone(item.created_at, tz) : null

    // Validate final schedule invariants so CLI validateLedger & due-timer.mjs never break
    if (currentScheduleType === "recurring") {
      const rec = parseRecurrenceRule(item.recurrence)
      if (!rec) {
        throw new LedgerWriteError(400, "RECURRENCE_REQUIRED", "recurring scheduleType requires recurrence")
      }
      if (
        input.recurrence !== undefined
        || input.scheduleType !== undefined
        || input.nextRunAt !== undefined
        || !isStrictUtcIso(item.due)
        || !isStrictUtcIso(item.next_run_at)
      ) {
        const nextIso = isStrictUtcIso(item.next_run_at) && input.nextRunAt !== undefined
          ? item.next_run_at
          : computeNextRunAt(rec, nowMs - 1000, { defaultTz: tz, fallbackAnchorDate: fallbackAnchor })
        if (!nextIso) {
          throw new LedgerWriteError(400, "INVALID_RECURRENCE", "Unable to compute nextRunAt from recurrence")
        }
        item.next_run_at = nextIso
        item.due = nextIso
      }
    } else {
      if (input.scheduleType !== undefined) {
        delete item.next_run_at
      }
      if (item.due === null && item.schedule_type === undefined) {
        item.schedule_type = currentScheduleType
      }
      const allowNullDue = item.schedule_type === "ongoing" || item.schedule_type === "undecided"
      if (item.due === null ? !allowNullDue : !isStrictUtcIso(item.due)) {
        throw new LedgerWriteError(400, "DUE_REQUIRED", "due is required unless scheduleType is ongoing or undecided")
      }
    }
    const currentStatus = typeof item.status === "string" ? item.status : "open"
    const targetStatus = input.action === "archive" ? (input.status === "dropped" ? "dropped" : "done")
      : input.action === "finish_run" && (input.outcome ?? "done") === "done"
        ? "done"
        : input.status
    if (targetStatus === "done") {
      const verdict = canCloseAsDone(item as any, options.reviewReceipt)
      if (!verdict.ok) throw new LedgerWriteError(409, verdict.code, verdict.message)
    }
    const history = parseRunHistoryEntries(item.run_history ?? item.runHistory)
    const currentRunCount =
      typeof item.run_count === "number" && Number.isInteger(item.run_count) && item.run_count >= 0
        ? item.run_count
        : 0

    if (input.action === "start_run") {
      const runId = typeof input.runId === "string" && input.runId.trim()
        ? input.runId.trim().slice(0, 80)
        : `run-${randomUUID().slice(0, 8)}`
      if (currentStatus === "in_progress" || currentStatus === "open") {
        const last = history[history.length - 1]
        if (last && last.status === "running" && input.runId && last.runId === runId) {
          // Idempotent retry
          return { role, id: itemId, item }
        }
        throw new LedgerWriteError(409, "ALREADY_RUNNING", "Item is already in progress")
      }
      if (currentStatus !== "open" && currentStatus !== "waiting" && currentStatus !== "interrupted") {
        throw new LedgerWriteError(409, "INVALID_TRANSITION", `Cannot start_run from status "${currentStatus}"`)
      }
      item.status = "open"
      item.checked_at = nowIso
      delete item.interrupted_reason
      delete item.interrupted_exit
      const nextHistory = [
        ...history,
        {
          runId,
          startedAt: nowIso,
          finishedAt: null,
          status: "running" as const,
          ...(input.workerName ? { workerName: String(input.workerName).trim().slice(0, 80) } : {}),
        },
      ].slice(-MAX_RUN_HISTORY_STORED)
      item.run_history = nextHistory.map(serializeHistoryEntry)
    } else if (input.action === "finish_run") {
      const outcome: "done" | "failed" = input.outcome === "failed" ? "failed" : "done"
      const runId = typeof input.runId === "string" && input.runId.trim() ? input.runId.trim().slice(0, 80) : null
      const lastEntry = history[history.length - 1]
      if (lastEntry && lastEntry.status !== "running" && runId && lastEntry.runId === runId) {
        // Idempotent retry (covers waiting, done, and once/undecided failed retries)
        return { role, id: itemId, item }
      }
      if (currentStatus === "waiting" || currentStatus === "done") {
        throw new LedgerWriteError(409, "NOT_RUNNING", `Item is already ${currentStatus}`)
      }
      if (currentStatus !== "open" && currentStatus !== "in_progress") {
        throw new LedgerWriteError(409, "INVALID_TRANSITION", `Cannot finish_run from status "${currentStatus}"`)
      }
      const nextHistory = [...history]
      const lastRunningIdx = [...nextHistory].reverse().findIndex((h) => h.status === "running")
      if (lastRunningIdx !== -1) {
        const realIdx = nextHistory.length - 1 - lastRunningIdx
        nextHistory[realIdx] = {
          ...nextHistory[realIdx],
          finishedAt: nowIso,
          status: outcome,
          ...(extraLinks.length > 0 ? { resultLinks: extraLinks } : {}),
          ...(typeof input.note === "string" && input.note.trim() ? { note: input.note.trim().slice(0, 500) } : {}),
        }
      } else {
        nextHistory.push({
          runId: runId ?? `run-${randomUUID().slice(0, 8)}`,
          startedAt: nowIso,
          finishedAt: nowIso,
          status: outcome,
          ...(extraLinks.length > 0 ? { resultLinks: extraLinks } : {}),
          ...(typeof input.note === "string" && input.note.trim() ? { note: input.note.trim().slice(0, 500) } : {}),
        })
      }
      item.run_history = nextHistory.slice(-MAX_RUN_HISTORY_STORED).map(serializeHistoryEntry)
      item.last_run_at = nowIso
      item.run_count = currentRunCount + 1
      item.checked_at = nowIso

      if (currentScheduleType === "recurring") {
        item.status = "waiting"
        const rec = parseRecurrenceRule(item.recurrence)
        if (rec) {
          const computedNext = computeNextRunAt(rec, nowMs, {
            defaultTz: tz,
            fallbackAnchorDate: fallbackAnchor,
          })
          if (computedNext) {
            item.next_run_at = computedNext
            item.due = computedNext
          }
        }
      } else if (currentScheduleType === "ongoing") {
        item.status = "waiting"
      } else {
        item.status = outcome === "done" ? "done" : "open"
      }
    } else if (input.action === "archive") {
      const target = input.status === "dropped" ? "dropped" : "done"
      item.status = target
      item.checked_at = nowIso
    } else if (input.status !== undefined) {
      if (!VALID_WORK_LEDGER_STATUSES.has(input.status)) {
        throw new LedgerWriteError(400, "INVALID_STATUS", `Invalid status "${input.status}"`)
      }
      // Completing a recurring/ongoing card via status="done" returns it to "waiting" unless action="archive"
      if (input.status === "done" && (currentScheduleType === "recurring" || currentScheduleType === "ongoing")) {
        if (currentStatus === "open") {
          const nextHistory = [...history]
          const lastRunningIdx = [...nextHistory].reverse().findIndex((h) => h.status === "running")
          if (lastRunningIdx !== -1) {
            const realIdx = nextHistory.length - 1 - lastRunningIdx
            nextHistory[realIdx] = {
              ...nextHistory[realIdx],
              finishedAt: nowIso,
              status: "done",
            }
            item.run_history = nextHistory.slice(-MAX_RUN_HISTORY_STORED).map(serializeHistoryEntry)
          }
          item.last_run_at = nowIso
          item.run_count = currentRunCount + 1
          if (currentScheduleType === "recurring") {
            const rec = parseRecurrenceRule(item.recurrence)
            if (rec) {
              const computedNext = computeNextRunAt(rec, nowMs, { defaultTz: tz, fallbackAnchorDate: fallbackAnchor })
              if (computedNext) {
                item.next_run_at = computedNext
                item.due = computedNext
              }
            }
          }
        }
        item.status = "waiting"
      } else {
        item.status = input.status
      }
      item.checked_at = nowIso
    }

    ledger.items[idx] = item
    await atomicJson(filePath, ledger)
    return { role, id: itemId, item }
  })
}
