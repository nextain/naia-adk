import fs from "node:fs"
import path from "node:path"
import {
  resolveWorkLedgerLocation,
  safeLedgerName,
  type WorkLedgerConfig,
  type WorkLedgerRoleConfig,
} from "../work-ledger-meta.mjs"
import {
  normalizeScheduleScope,
  normalizeScheduleType,
  parseRecurrenceRule,
  parseRunHistoryEntries,
  type WorkLiveThread,
  type WorkRecurrenceRule,
  type WorkRunHistoryEntry,
  type WorkScheduleScope,
  type WorkScheduleType,
} from "./work-schedule-recurrence.js"

export {
  readWorkLedgerMeta,
  resolveWorkLedgerLocation,
  safeLedgerName,
  ledgerFilePath,
  validateWorkLedgerConfig,
  type WorkLedgerConfig,
  type WorkLedgerRoleConfig,
  type WorkLedgerMeta,
  type WorkLedgerLocationResult,
} from "../work-ledger-meta.mjs"

export type WorkLedgerStatus =
  | "waiting"
  | "open"
  | "in_progress"
  | "waiting_human"
  | "escalated_human"
  | "interrupted"
  | "review_pending"
  | "done"
  | "dropped"

export const VALID_WORK_LEDGER_STATUSES = new Set<WorkLedgerStatus>([
  "waiting",
  "open",
  "in_progress",
  "waiting_human",
  "escalated_human",
  "interrupted",
  "review_pending",
  "done",
  "dropped",
])

/** Ledger file stems that are never role ledgers (runtime snapshot, pump state). */
export const RESERVED_LEDGER_STEMS = ["runtime-status", "watch-state", "ledger", "receipts", "wake-received"] as const

export function isReservedLedgerStem(stem: string): boolean {
  return (RESERVED_LEDGER_STEMS as readonly string[]).includes(stem)
}

/** Strict work-wake file name: `<17-digit-ts>-work-<16hex>-route-<role>.md`. */
export const WORK_WAKE_RE = /^\d{17}-work-[0-9a-f]{16}-route-[a-z0-9_-]+\.md$/
/** Strict pipeline-failure wake file name: `<17-digit-ts>-pf-<16hex>-route-<role>.md`. */
export const FAIL_WAKE_RE = /^\d{17}-pf-[0-9a-f]{16}-route-[a-z0-9_-]+\.md$/

const WORK_EVENT_EXPIRY_MS = 35 * 86400_000

/**
 * Shared terminal verdict for a work wake event. `card.created_at` may be an
 * ISO string, so it is converted with `Date.parse` (never a raw subtraction
 * that yields `NaN`); an unparseable timestamp simply disables the 35-day
 * expiry leg instead of expiring (or never expiring) by accident.
 */
export function isWorkEventTerminal(
  card: { status?: unknown; created_at?: unknown; created_at_ms?: unknown; wake_receipts?: unknown } | null | undefined,
  event_key: string,
  now: number = Date.now(),
): boolean {
  if (card == null) return true
  const receipts = (card as Record<string, unknown>).wake_receipts
  if (receipts && typeof receipts === "object" && !Array.isArray(receipts)
    && (receipts as Record<string, unknown>)[event_key] != null) return true
  if (card.status === "done" || card.status === "dropped") return true
  const rawCreatedMs = (card as Record<string, unknown>).created_at_ms
  const createdAtMs = typeof rawCreatedMs === "number"
    ? rawCreatedMs
    : Date.parse(String((card as Record<string, unknown>).created_at ?? ""))
  if (Number.isFinite(createdAtMs) && now - (createdAtMs as number) > WORK_EVENT_EXPIRY_MS) return true
  return false
}

export interface WorkLedgerPublicItem {
  id: string
  role: string
  title: string
  status: WorkLedgerStatus
  due: string | null
  overdue: boolean
  createdAt: string | null
  checkedAt: string | null
  channel: string
  sourceUrl: string | null
  rawResults: string[]
  workerName: string | null
  parentId?: string | null
  group_id?: string | null
}

/**
 * DM-safe public projection of a normalized ledger item. Drops direct-message
 * identifiers and free text (`msgId`, `quote`, `note`, `humanAction`) that may
 * carry private content; keeps only safe routing/display/result fields.
 */
export function projectPublicLedgerItem(
  item: WorkLedgerNormalizedItem,
): WorkLedgerPublicItem {
  return {
    id: item.id,
    role: item.role,
    title: item.title,
    status: item.status,
    due: item.due,
    overdue: item.overdue,
    createdAt: item.createdAt,
    checkedAt: item.checkedAt,
    channel: item.channel,
    sourceUrl: item.sourceUrl,
    rawResults: [...item.rawResults],
    workerName: item.workerName,
    ...(item.parentId ? { parentId: item.parentId } : {}),
    ...(item.group_id ? { group_id: item.group_id } : {}),
  }
}

export function isActiveWorkLedgerStatus(status: string): boolean {
  return (
    status === "waiting"
    || status === "open"
    || status === "in_progress"
    || status === "waiting_human"
    || status === "escalated_human"
    || status === "interrupted"
    || status === "review_pending"
  )
}

export function isTodoWorkLedgerStatus(status: string): boolean {
  return (
    status === "open"
    || status === "in_progress"
    || status === "waiting_human"
    || status === "interrupted"
    || status === "review_pending"
  )
}

export interface WorkLedgerNormalizedItem {
  id: string
  role: string
  title: string
  status: WorkLedgerStatus
  due: string | null
  dueMs: number | null
  overdue: boolean
  isTodo: boolean
  createdAt: string | null
  checkedAt: string | null
  note: string
  channel: string
  msgId: string
  quote: string
  sourceUrl: string | null
  rawResults: string[]
  workerName: string | null
  activeWorkerName?: string | null
  hasDrive: boolean
  group_id?: string | null
  isSubagent?: boolean
  parentId?: string | null
  humanAction?: string
  scheduleType: WorkScheduleType
  scheduleScope: WorkScheduleScope
  recurrence: WorkRecurrenceRule | null
  nextRunAt: string | null
  lastRunAt: string | null
  runCount: number
  runHistory: WorkRunHistoryEntry[]
  regularScheduleId?: string | null
  interruptedReason?: string
  checkpointStep?: string
  checkpointUpdatedAt?: string
  leaseExpiresAt?: string | null
}

/** Per-group roll-up: `pending` is `waiting`, `done` covers `done`+`dropped`. */
export interface WorkLedgerGroupSummary {
  total: number
  inProgress: number
  pending: number
  interrupted: number
  done: number
}

export interface WorkLedgerSummary {
  total: number
  todoCount: number
  waiting: number
  open: number
  // Optional so existing summary literals keep compiling; the loader always
  // provides it (0 when no card is in progress).
  in_progress?: number
  waiting_human: number
  escalated_human: number
  interrupted: number
  review_pending: number
  done: number
  dropped: number
  overdue: number
  processing: number
  // Optional so existing summary literals keep compiling; the loader always
  // provides it ({} when no items carry a group).
  byGroup?: Record<string, WorkLedgerGroupSummary>
}

export interface LoadedWorkLedgers {
  configured: boolean
  available: boolean
  root: string | null
  dir: string | null
  guildId: string | null
  roles: string[]
  items: WorkLedgerNormalizedItem[]
  liveThreads: WorkLiveThread[]
  summary: WorkLedgerSummary
  maxSubagents: number | null
  activeSubagents: number | null
  systemdProbeOk: boolean | null
  workerUnits: WorkLedgerWorkerUnit[]
  hostStats: WorkLedgerHostStats | null
  subscription: WorkLedgerSubscription | null
  subscriptions?: WorkLedgerSubscriptionEntry[]
  thresholds: WorkLedgerThresholds
  warnings: string[]
}

const MAX_LEDGER_FILE_BYTES = 8 * 1024 * 1024

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function validIsoOrNull(value: unknown): { iso: string | null; ms: number | null } {
  if (typeof value !== "string" || !value.trim()) return { iso: null, ms: null }
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return { iso: null, ms: null }
  return { iso: value.trim(), ms }
}

export function hasValidDiscordMessageId(msgId: string): boolean {
  const trimmed = msgId.trim()
  if (!trimmed || trimmed === "-") return false
  if (/^(?:none|null|self)(?:[-:]|$)/i.test(trimmed)) return false
  if (/[\s/\\#?]/.test(trimmed)) return false
  return true
}

export function buildDiscordMessageUrl(
  guildId: string | null | undefined,
  channel: string | null | undefined,
  msgId: string | null | undefined,
  directChannels?: string[],
): string | null {
  const ch = typeof channel === "string" ? channel.trim() : ""
  const mid = typeof msgId === "string" ? msgId.trim() : ""
  if (!ch || /[\s/\\#?]/.test(ch)) return null
  if (!hasValidDiscordMessageId(mid)) return null
  if (Array.isArray(directChannels) && directChannels.includes(ch)) {
    return `https://discord.com/channels/@me/${encodeURIComponent(ch)}/${encodeURIComponent(mid)}`
  }
  const guild = typeof guildId === "string" ? guildId.trim() : ""
  if (!guild || /[\s/\\#?]/.test(guild)) return null
  return `https://discord.com/channels/${encodeURIComponent(guild)}/${encodeURIComponent(ch)}/${encodeURIComponent(mid)}`
}

export function resolveTimeZone(requested?: string | null): string {
  const candidate = typeof requested === "string" && requested.trim() ? requested.trim() : "Asia/Seoul"
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: candidate }).format(0)
    return candidate
  } catch {
    return "Asia/Seoul"
  }
}

export function formatDateInTimeZone(value: number | string | Date | null | undefined, timeZone = "Asia/Seoul"): string | null {
  if (value === null || value === undefined || value === "") return null
  const dt = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(dt.getTime())) return null
  const tz = resolveTimeZone(timeZone)
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(dt)
  const map: Record<string, string> = {}
  for (const part of parts) {
    map[part.type] = part.value
  }
  if (!map.year || !map.month || !map.day) return null
  return `${map.year}-${map.month}-${map.day}`
}

export function sortWorkLedgerItems(items: WorkLedgerNormalizedItem[]): WorkLedgerNormalizedItem[] {
  return [...items].sort((a, b) => {
    const aActive = isActiveWorkLedgerStatus(a.status)
    const bActive = isActiveWorkLedgerStatus(b.status)
    if (aActive !== bActive) return aActive ? -1 : 1
    if (aActive && bActive) {
      if (a.overdue !== b.overdue) return a.overdue ? -1 : 1
      const aDue = a.dueMs ?? Number.MAX_SAFE_INTEGER
      const bDue = b.dueMs ?? Number.MAX_SAFE_INTEGER
      if (aDue !== bDue) return aDue - bDue
    } else {
      const aDone = Date.parse(a.checkedAt ?? a.due ?? "") || 0
      const bDone = Date.parse(b.checkedAt ?? b.due ?? "") || 0
      if (aDone !== bDone) return bDone - aDone
    }
    const roleCmp = a.role.localeCompare(b.role, "ko")
    if (roleCmp !== 0) return roleCmp
    return a.id.localeCompare(b.id)
  })
}

const SUBAGENT_TITLE_PREFIX_RE = /^(?:일꾼|서브에이전트|워커|worker|subagent|subtask)\s*[:：\-]|^\[(?:일꾼|서브에이전트|워커|worker|subagent|subtask)\]/i
const SUBAGENT_ROUND_PREFIX_RE = /^(?:\[\s*)?(?:회차\s*\d+|\d+\s*회차)(?:\s*\]|\s*[:：\-]|\s+|$)/
const SUBAGENT_ID_PREFIX_RE = /^(?:worker|subagent|subtask|w\d+)[-_:/]/i

export function isSubagentWorkLedgerItem(item: {
  id?: string | null
  title?: string | null
  workerName?: string | null
  isSubagent?: boolean
  parentId?: string | null
}): boolean {
  if (item.isSubagent === true) return true
  if (typeof item.workerName === "string" && item.workerName.trim().length > 0) return true
  if (typeof item.parentId === "string" && item.parentId.trim().length > 0) return true
  const title = typeof item.title === "string" ? item.title.trim() : ""
  if (title && (SUBAGENT_TITLE_PREFIX_RE.test(title) || SUBAGENT_ROUND_PREFIX_RE.test(title))) return true
  const id = typeof item.id === "string" ? item.id.trim() : ""
  if (id && SUBAGENT_ID_PREFIX_RE.test(id)) return true
  return false
}

export function isProcessingWorkLedgerItem(item: Pick<WorkLedgerNormalizedItem, "status" | "workerName">): boolean {
  return (item.status === "open" || item.status === "in_progress") && Boolean(item.workerName)
}

export function parseMaxSubagents(value: unknown): number | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = (value as Record<string, unknown>).max_subagents
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : null
}

export interface WorkLedgerWorkerUnit {
  unit: string
  role: string
  description: string | null
  /** Present only when the publisher provides extended worker-unit fields. */
  title?: string | null
  stage?: string | null
  docUrl?: string | null
  originUrl?: string | null
  cardId?: string | null
  parentCardId?: string | null
  startedAt: string | null
  cpuPct: number | null
  memMb: number | null
}

export interface WorkLedgerHostStats {
  cpu: { cores: number; load1: number | null; load5: number | null; busyPct: number | null }
  ram: { totalMb: number | null; usedMb: number | null; availMb: number | null; pct: number | null }
  disks: Array<{ mount: string; totalGb: number | null; usedGb: number | null; pct: number | null }>
  observedAt: string | null
}

export interface WorkLedgerSubscription {
  provider?: string | null
  museWindowPct: number | null
  museWeeklyPct: number | null
  remainingWindowPct?: number | null
  remainingWeeklyPct?: number | null
  windowResetAt?: string | null
  weeklyResetAt?: string | null
  stale: boolean
  reason: string | null
  observedAt: string | null
}

export interface WorkLedgerSubscriptionEntry {
  provider: string
  modelGroup: string | null
  windowUsedPct: number | null
  weeklyUsedPct: number | null
  windowRemainingPct: number | null
  weeklyRemainingPct: number | null
  windowResetAt: string | null
  weeklyResetAt: string | null
  stale: boolean
  reason: string | null
  observedAt: string | null
}

export interface WorkLedgerThresholds {
  cpuPct: number | null
  ramPct: number | null
  diskPct: number | null
  subPct: number | null
  staleAfterSec: number | null
}

const WORKER_UNIT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const WORKER_ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function asNonEmptyString(value: unknown, maxLen = 300): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen) return null
  return trimmed
}

function asValidIso(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null
  const ms = Date.parse(value.trim())
  return Number.isFinite(ms) ? value.trim() : null
}

function asWarnPct(value: unknown): number | null {
  const n = asFiniteNumber(value)
  return n !== null && n > 0 && n <= 100 ? n : null
}

function asNonNegative(value: unknown): number | null {
  const n = asFiniteNumber(value)
  return n !== null && n >= 0 ? n : null
}

export function parseWorkerUnits(value: unknown): WorkLedgerWorkerUnit[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return []
  const container = value as Record<string, unknown>
  const raw = Array.isArray(container.workers)
    ? container.workers
    : Array.isArray(container.worker_units)
      ? container.worker_units
      : null
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: WorkLedgerWorkerUnit[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const unit = asNonEmptyString(rec.unit, 200)
    const role = asNonEmptyString(rec.owner_role ?? rec.role, 64)
    if (!unit || !WORKER_UNIT_NAME_RE.test(unit)) continue
    if (!role || !WORKER_ROLE_RE.test(role)) continue
    if (seen.has(unit)) continue
    seen.add(unit)
    const title = asNonEmptyString(rec.title) ?? asNonEmptyString(rec.description) ?? unit
    // Extended worker-unit fields ride along only when the publisher provides
    // them, so legacy snapshots stay byte-identical downstream.
    const extended: {
      title?: string | null
      stage?: string | null
      docUrl?: string | null
      originUrl?: string | null
      cardId?: string | null
      parentCardId?: string | null
    } = {}
    if (rec.title !== undefined || rec.stage !== undefined || rec.doc_url !== undefined || rec.docUrl !== undefined
      || rec.origin_url !== undefined || rec.originUrl !== undefined || rec.card_id !== undefined || rec.cardId !== undefined
      || rec.parent_card_id !== undefined || rec.parentCardId !== undefined) {
      extended.title = title
      extended.stage = asNonEmptyString(rec.stage, 64)
      extended.docUrl = asNonEmptyString(rec.doc_url ?? rec.docUrl, 500)
      extended.originUrl = asNonEmptyString(rec.origin_url ?? rec.originUrl, 500)
      extended.cardId = asNonEmptyString(rec.card_id ?? rec.cardId, 300)
      extended.parentCardId = asNonEmptyString(rec.parent_card_id ?? rec.parentCardId, 300)
    }
    out.push({
      unit,
      role,
      description: asNonEmptyString(rec.description) ?? title,
      ...extended,
      startedAt: asValidIso(rec.started_at),
      cpuPct: asNonNegative(rec.cpu_pct),
      memMb: asNonNegative(rec.mem_mb),
    })
  }
  return out
}

function parseHostCpu(value: unknown): WorkLedgerHostStats["cpu"] {
  const rec = (value && typeof value === "object" && !Array.isArray(value)
    ? value : {}) as Record<string, unknown>
  const cores = asFiniteNumber(rec.cores)
  return {
    cores: cores !== null && Number.isInteger(cores) && cores >= 0 ? cores : 0,
    load1: asFiniteNumber(rec.load1),
    load5: asFiniteNumber(rec.load5),
    busyPct: (() => {
      const n = asFiniteNumber(rec.busy_pct)
      return n !== null && n >= 0 && n <= 100 ? n : null
    })(),
  }
}

function parseHostRam(value: unknown): WorkLedgerHostStats["ram"] {
  const rec = (value && typeof value === "object" && !Array.isArray(value)
    ? value : {}) as Record<string, unknown>
  const pct = asFiniteNumber(rec.pct)
  return {
    totalMb: asNonNegative(rec.total_mb),
    usedMb: asNonNegative(rec.used_mb),
    availMb: asNonNegative(rec.avail_mb),
    pct: pct !== null && pct >= 0 && pct <= 100 ? pct : null,
  }
}

export function parseHostStats(value: unknown): WorkLedgerHostStats | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const container = value as Record<string, unknown>
  const rec = container.host ?? container.host_stats
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return null
  const obj = rec as Record<string, unknown>
  const disksRaw = Array.isArray(obj.disks) ? obj.disks : []
  const disks: WorkLedgerHostStats["disks"] = []
  for (const entry of disksRaw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const d = entry as Record<string, unknown>
    const mount = asNonEmptyString(d.mount, 200)
    if (!mount) continue
    const pct = asFiniteNumber(d.pct)
    disks.push({
      mount,
      totalGb: asNonNegative(d.total_gb),
      usedGb: asNonNegative(d.used_gb),
      pct: pct !== null && pct >= 0 && pct <= 100 ? pct : null,
    })
  }
  return {
    cpu: parseHostCpu(obj.cpu),
    ram: parseHostRam(obj.ram),
    disks,
    observedAt: asValidIso(obj.observed_at),
  }
}

function parsePct0To100(value: unknown): number | null {
  const n = asFiniteNumber(value)
  return n !== null && n >= 0 && n <= 100 ? n : null
}

export function parseSubscriptions(value: unknown): WorkLedgerSubscriptionEntry[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return []
  const raw = (value as Record<string, unknown>).subscriptions
  if (!Array.isArray(raw)) return []
  const out: WorkLedgerSubscriptionEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const provider = asNonEmptyString(obj.provider, 64)
    if (!provider) continue
    out.push({
      provider,
      modelGroup: asNonEmptyString(obj.modelGroup ?? obj.model_group, 120),
      windowUsedPct: parsePct0To100(
        obj.windowUsedPct ?? obj.window_used_pct ?? obj.muse_window_pct ?? obj.window_pct,
      ),
      weeklyUsedPct: parsePct0To100(
        obj.weeklyUsedPct ?? obj.weekly_used_pct ?? obj.muse_weekly_pct ?? obj.weekly_pct,
      ),
      windowRemainingPct: parsePct0To100(
        obj.windowRemainingPct ?? obj.window_remaining_pct ?? obj.remaining_window_pct,
      ),
      weeklyRemainingPct: parsePct0To100(
        obj.weeklyRemainingPct ?? obj.weekly_remaining_pct ?? obj.remaining_weekly_pct,
      ),
      windowResetAt: asValidIso(obj.windowResetAt ?? obj.window_reset_at),
      weeklyResetAt: asValidIso(obj.weeklyResetAt ?? obj.weekly_reset_at),
      stale: obj.stale === true,
      reason: asNonEmptyString(obj.reason) ?? null,
      observedAt: asValidIso(obj.observedAt ?? obj.observed_at),
    })
  }
  return out
}

export function synthesizeSubscriptionFromEntries(
  entries: readonly WorkLedgerSubscriptionEntry[],
): WorkLedgerSubscription | null {
  if (!entries.length) return null
  const primary = entries.find((e) => !e.stale) ?? entries[0]
  return {
    provider: primary.provider,
    museWindowPct: primary.windowUsedPct,
    museWeeklyPct: primary.weeklyUsedPct,
    remainingWindowPct: primary.windowRemainingPct,
    remainingWeeklyPct: primary.weeklyRemainingPct,
    windowResetAt: primary.windowResetAt,
    weeklyResetAt: primary.weeklyResetAt,
    stale: primary.stale,
    reason: primary.reason,
    observedAt: primary.observedAt,
  }
}

export function parseSubscription(value: unknown): WorkLedgerSubscription | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const rec = (value as Record<string, unknown>).subscription
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
    const entries = parseSubscriptions(value)
    return entries.length > 0 ? synthesizeSubscriptionFromEntries(entries) : null
  }
  const obj = rec as Record<string, unknown>
  const win = asFiniteNumber(obj.muse_window_pct) ?? asFiniteNumber(obj.window_pct)
  const week = asFiniteNumber(obj.muse_weekly_pct) ?? asFiniteNumber(obj.weekly_pct)
  const out: WorkLedgerSubscription = {
    museWindowPct: parsePct0To100(win),
    museWeeklyPct: parsePct0To100(week),
    stale: obj.stale === true,
    reason: asNonEmptyString(obj.reason) ?? null,
    observedAt: asValidIso(obj.observed_at ?? obj.observedAt),
  }
  if (obj.provider !== undefined) {
    out.provider = asNonEmptyString(obj.provider, 64)
  }
  if (obj.remaining_window_pct !== undefined || obj.windowRemainingPct !== undefined) {
    out.remainingWindowPct = parsePct0To100(obj.windowRemainingPct ?? obj.remaining_window_pct)
  }
  if (obj.remaining_weekly_pct !== undefined || obj.weeklyRemainingPct !== undefined) {
    out.remainingWeeklyPct = parsePct0To100(obj.weeklyRemainingPct ?? obj.remaining_weekly_pct)
  }
  if (obj.window_reset_at !== undefined || obj.windowResetAt !== undefined) {
    out.windowResetAt = asValidIso(obj.windowResetAt ?? obj.window_reset_at)
  }
  if (obj.weekly_reset_at !== undefined || obj.weeklyResetAt !== undefined) {
    out.weeklyResetAt = asValidIso(obj.weeklyResetAt ?? obj.weekly_reset_at)
  }
  return out
}

function asPositiveSecs(value: unknown): number | null {
  const n = asFiniteNumber(value)
  return n !== null && n > 0 ? n : null
}

export function parseThresholds(value: unknown): WorkLedgerThresholds {
  const empty: WorkLedgerThresholds = {
    cpuPct: null, ramPct: null, diskPct: null, subPct: null, staleAfterSec: null,
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ...empty }
  }
  const rec = (value as Record<string, unknown>).thresholds
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
    return { ...empty }
  }
  const obj = rec as Record<string, unknown>
  return {
    cpuPct: asWarnPct(obj.cpu_pct),
    ramPct: asWarnPct(obj.ram_pct),
    diskPct: asWarnPct(obj.disk_pct),
    subPct: asWarnPct(obj.sub_pct),
    staleAfterSec: asPositiveSecs(obj.stale_after_sec),
  }
}

export function parseActiveSubagents(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = (value as Record<string, unknown>).active_subagents
  // 0 is a real reading (no active subagents), never "missing".
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null
}

export function parseSystemdProbeOk(value: unknown): boolean | null {
  if (typeof value === "boolean") return value
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = (value as Record<string, unknown>).systemd_probe_ok
  return typeof raw === "boolean" ? raw : null
}

export function summarizeWorkLedgerItems(
  items: WorkLedgerNormalizedItem[],
  liveThreads?: readonly WorkLiveThread[],
): WorkLedgerSummary {
  const summary: WorkLedgerSummary = {
    total: items.length,
    todoCount: 0,
    waiting: 0,
    open: 0,
    in_progress: 0,
    waiting_human: 0,
    escalated_human: 0,
    interrupted: 0,
    review_pending: 0,
    done: 0,
    dropped: 0,
    overdue: 0,
    processing: 0,
    byGroup: {},
  }
  for (const item of items) {
    if (item.status === "waiting") summary.waiting++
    else if (item.status === "open") summary.open++
    else if (item.status === "in_progress") summary.in_progress = (summary.in_progress ?? 0) + 1
    else if (item.status === "waiting_human") summary.waiting_human++
    else if (item.status === "escalated_human") summary.escalated_human++
    else if (item.status === "interrupted") summary.interrupted++
    else if (item.status === "review_pending") summary.review_pending++
    else if (item.status === "done") summary.done++
    else if (item.status === "dropped") summary.dropped++
    if (!liveThreads && isProcessingWorkLedgerItem(item)) summary.processing++
    if (item.isTodo) summary.todoCount++
    if (item.overdue) summary.overdue++
    // Server-wide per-group roll-up across ALL items: interrupted stays
    // separate from inProgress; waiting is pending; done covers done+dropped;
    // every other active state (open, in_progress, waiting/escalated_human,
    // review_pending) counts as inProgress so the buckets sum to total.
    const groupKey = item.group_id?.trim() || item.role?.trim() || "unknown"
    const group = summary.byGroup![groupKey] ?? (summary.byGroup![groupKey] = {
      total: 0,
      inProgress: 0,
      pending: 0,
      interrupted: 0,
      done: 0,
    })
    group.total++
    if (item.status === "done" || item.status === "dropped") group.done++
    else if (item.status === "interrupted") group.interrupted++
    else if (item.status === "waiting") group.pending++
    else group.inProgress++
  }
  if (liveThreads) {
    summary.processing = liveThreads.length
  }
  return summary
}

function collectRawResultCandidates(raw: Record<string, unknown>): string[] {
  const out: string[] = []
  const pushUnique = (v: unknown) => {
    const clean = nonEmpty(v)
    if (clean && !/[\r\n\0]/.test(clean) && !out.includes(clean)) {
      out.push(clean)
    }
  }
  const drive = raw.drive && typeof raw.drive === "object" && !Array.isArray(raw.drive)
    ? (raw.drive as Record<string, unknown>)
    : null
  const closed = drive?.closed && typeof drive.closed === "object" && !Array.isArray(drive.closed)
    ? (drive.closed as Record<string, unknown>)
    : null
  const worker = raw.worker && typeof raw.worker === "object" && !Array.isArray(raw.worker)
    ? (raw.worker as Record<string, unknown>)
    : null

  pushUnique(closed?.result)
  if (raw.status === "done") pushUnique(raw.result)
  pushUnique(worker?.result)
  pushUnique(raw.result)
  pushUnique(raw.result_path)
  pushUnique(raw.doc)
  pushUnique(raw.doc_path)
  pushUnique(raw.approval_url)
  pushUnique(raw.approvalUrl)
  pushUnique(raw.url)
  pushUnique(drive?.result_file)
  if (Array.isArray(raw.links)) {
    for (const entry of raw.links) {
      if (typeof entry === "string") {
        pushUnique(entry)
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>
        pushUnique(rec.href)
        pushUnique(rec.url)
        pushUnique(rec.path)
      }
    }
  }
  return out
}

function resolveRoleGuildId(
  roleConfig: WorkLedgerRoleConfig | undefined,
  config: WorkLedgerConfig | null,
  fallbackGuildId: string | null,
): string | null {
  return (
    nonEmpty(roleConfig?.guild_id)
    ?? nonEmpty(roleConfig?.guildId)
    ?? nonEmpty(config?.defaults?.guild_id)
    ?? nonEmpty(config?.defaults?.guildId)
    ?? nonEmpty(config?.guild_id)
    ?? nonEmpty(config?.guildId)
    ?? nonEmpty(config?.provider?.guild_id)
    ?? nonEmpty(config?.provider?.guildId)
    ?? fallbackGuildId
  )
}

function normalizeRoleLedgerItem(
  rawItem: unknown,
  role: string,
  nowMs: number,
  guildId: string | null,
  directChannels?: string[],
): WorkLedgerNormalizedItem | null {
  if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return null
  const item = rawItem as Record<string, unknown>
  if (typeof item.id !== "string" || !item.id.trim()) return null
  try {
    safeLedgerName(item.id)
  } catch {
    return null
  }
  const rawStatus = typeof item.status === "string" ? item.status : ""
  if (!VALID_WORK_LEDGER_STATUSES.has(rawStatus as WorkLedgerStatus)) return null
  const status = rawStatus as WorkLedgerStatus
  const title = typeof item.title === "string" ? item.title : typeof item.task === "string" ? item.task : item.id
  const { iso: due, ms: dueMs } = validIsoOrNull(item.due)
  const { iso: createdAt } = validIsoOrNull(item.created_at)
  const { iso: checkedAt } = validIsoOrNull(item.checked_at)
  const from = item.from && typeof item.from === "object" && !Array.isArray(item.from)
    ? (item.from as Record<string, unknown>)
    : {}
  const channel = typeof from.channel === "string" ? from.channel.trim() : ""
  const msgId = typeof from.msg_id === "string" ? from.msg_id.trim() : ""
  const quote = typeof from.quote === "string" ? from.quote : ""
  const note = typeof item.note === "string" ? item.note : ""
  const workerObj = item.worker && typeof item.worker === "object" && !Array.isArray(item.worker)
    ? (item.worker as Record<string, unknown>)
    : null
  const workerName = nonEmpty(workerObj?.name)
  const hasDrive = item.drive !== undefined && item.drive !== null
  const driveObj = hasDrive && typeof item.drive === "object" && !Array.isArray(item.drive)
    ? (item.drive as Record<string, unknown>)
    : null
  const driveRun = driveObj?.run && typeof driveObj.run === "object" && !Array.isArray(driveObj.run)
    ? (driveObj.run as Record<string, unknown>)
    : null
  const activeWorkerName =
    (status === "open" || status === "in_progress") && driveRun && driveRun.ended_at === null
      ? nonEmpty(driveRun.worker_id)
      : null
  const rawKind = typeof item.kind === "string" ? item.kind.trim().toLowerCase() : typeof item.type === "string" ? item.type.trim().toLowerCase() : ""
  const isSubagent =
    item.isSubagent === true
    || item.subagent === true
    || (typeof item.subagent === "string" && item.subagent.trim().length > 0)
    || (Boolean(item.subagent) && typeof item.subagent === "object")
    || rawKind === "subagent"
    || rawKind === "worker"
    || rawKind === "subtask"
    || rawKind === "internal_worker"
  const parentId = nonEmpty(item.parentId) ?? nonEmpty(item.parent_id) ?? nonEmpty(item.parent)
  const groupId = nonEmpty(item.group_id) ?? nonEmpty(item.group)
  const humanAction = nonEmpty(item.humanAction) ?? nonEmpty(item.human_action) ?? nonEmpty(item.approval_reason) ?? ""
  const recurrence = parseRecurrenceRule(item.recurrence)
  const { iso: nextRunAt, ms: nextRunAtMs } = validIsoOrNull(item.next_run_at ?? item.nextRunAt)
  const { iso: lastRunAt } = validIsoOrNull(item.last_run_at ?? item.lastRunAt)
  const rawRunCount = item.run_count ?? item.runCount
  const runCount = typeof rawRunCount === "number" && Number.isInteger(rawRunCount) && rawRunCount >= 0 ? rawRunCount : 0
  const runHistory = parseRunHistoryEntries(item.run_history ?? item.runHistory)
  const scheduleType = normalizeScheduleType(item.schedule_type ?? item.scheduleType, {
    hasRecurrence: Boolean(recurrence),
    hasDue: due !== null,
  })
  const scheduleScope = normalizeScheduleScope(item.schedule_scope ?? item.scheduleScope, {
    groupId,
    role,
  })
  const regularScheduleId = nonEmpty(item.regular_schedule_id) ?? nonEmpty(item.regularScheduleId)
  const interruptedReason = nonEmpty(item.interrupted_reason)
  const checkpointObj = item.checkpoint && typeof item.checkpoint === "object" && !Array.isArray(item.checkpoint)
    ? (item.checkpoint as Record<string, unknown>)
    : null
  const checkpointStep = nonEmpty(checkpointObj?.step)
  const { iso: checkpointUpdatedAt } = validIsoOrNull(checkpointObj?.updated_at)
  const leaseObj = item.lease && typeof item.lease === "object" && !Array.isArray(item.lease)
    ? (item.lease as Record<string, unknown>)
    : null
  let leaseExpiresAt: string | null | undefined = undefined
  if (leaseObj) {
    const { ms: hbMs } = validIsoOrNull(leaseObj.heartbeat_at)
    const ttlSec = typeof leaseObj.ttl_sec === "number" && Number.isFinite(leaseObj.ttl_sec) ? leaseObj.ttl_sec : null
    if (hbMs !== null && ttlSec !== null && ttlSec > 0) {
      leaseExpiresAt = new Date(hbMs + ttlSec * 1000).toISOString()
    } else {
      leaseExpiresAt = null
    }
  }
  const active = isActiveWorkLedgerStatus(status)
  const effectiveDueMs = status === "waiting" ? (nextRunAtMs ?? dueMs) : dueMs
  const overdue = active && effectiveDueMs !== null && effectiveDueMs < nowMs

  return {
    id: item.id,
    role,
    title,
    status,
    due,
    dueMs,
    overdue,
    isTodo: isTodoWorkLedgerStatus(status),
    createdAt,
    checkedAt,
    note,
    channel,
    msgId,
    quote,
    sourceUrl: buildDiscordMessageUrl(guildId, channel, msgId, directChannels),
    rawResults: collectRawResultCandidates(item),
    workerName,
    ...(activeWorkerName ? { activeWorkerName } : {}),
    hasDrive,
    group_id: groupId,
    ...(isSubagent ? { isSubagent: true } : {}),
    ...(parentId ? { parentId } : {}),
    ...(humanAction ? { humanAction } : {}),
    scheduleType,
    scheduleScope,
    recurrence,
    nextRunAt,
    lastRunAt,
    runCount,
    runHistory,
    ...(regularScheduleId ? { regularScheduleId } : {}),
    ...(interruptedReason ? { interruptedReason } : {}),
    ...(checkpointStep ? { checkpointStep } : {}),
    ...(checkpointUpdatedAt ? { checkpointUpdatedAt } : {}),
    ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
  }
}

export async function loadWorkLedgers(
  adkRoot: string,
  options: {
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>
    now?: number
  } = {},
): Promise<LoadedWorkLedgers> {
  const nowMs = options.now ?? Date.now()
  const location = await resolveWorkLedgerLocation(adkRoot, options.env)
  const emptySummary = summarizeWorkLedgerItems([])

  const emptyThresholds: WorkLedgerThresholds = { cpuPct: null, ramPct: null, diskPct: null, subPct: null, staleAfterSec: null }
  if (!location.configured) {
    return {
      configured: false,
      available: false,
      root: null,
      dir: null,
      guildId: null,
      roles: [],
      items: [],
      liveThreads: [],
      summary: emptySummary,
      maxSubagents: null,
      activeSubagents: null,
      systemdProbeOk: null,
      workerUnits: [],
      hostStats: null,
      subscription: null,
      thresholds: emptyThresholds,
      warnings: [],
    }
  }

  if (!location.available || !location.dir) {
    return {
      configured: true,
      available: false,
      root: location.root,
      dir: location.dir,
      guildId: location.guildId,
      roles: [],
      items: [],
      liveThreads: [],
      summary: emptySummary,
      maxSubagents: null,
      activeSubagents: null,
      systemdProbeOk: null,
      workerUnits: [],
      hostStats: null,
      subscription: null,
      thresholds: emptyThresholds,
      warnings: [location.error || "work ledger configuration unavailable"],
    }
  }

  const warnings: string[] = []
  const roleConfigMap = new Map<string, WorkLedgerRoleConfig>()
  const roleSet = new Set<string>()
  for (const rc of location.config?.roles ?? []) {
    try {
      const rName = safeLedgerName(rc.role)
      if (isReservedLedgerStem(rName)) continue
      roleConfigMap.set(rName, rc)
      roleSet.add(rName)
    } catch {
      warnings.push("skipped invalid role in work-ledger config")
    }
  }

  // Discover `<role>.json` files inside ledger dir (supports multi-role instances where
  // work-ledger.json only configures watcher channels for a subset of roles).
  // Reserved stems (`runtime-status.json`, `watch-state.json`) are never roles.
  let realLedgerDir = location.dir
  if (fs.existsSync(location.dir)) {
    try {
      realLedgerDir = fs.realpathSync.native(location.dir)
      const dirEntries = fs.readdirSync(realLedgerDir, { withFileTypes: true })
      for (const entry of dirEntries) {
        if (!entry.name.endsWith(".json")) continue
        if (isReservedLedgerStem(entry.name.slice(0, -5))) continue
        if (entry.isSymbolicLink() || !entry.isFile()) continue
        const stem = entry.name.slice(0, -5)
        try {
          safeLedgerName(stem)
          roleSet.add(stem)
        } catch {
          // Ignore non-role JSON filenames
        }
      }
    } catch (err: any) {
      warnings.push(`ledger directory unreadable (${err?.code || "error"})`)
    }
  }

  const items: WorkLedgerNormalizedItem[] = []
  const liveThreads: WorkLiveThread[] = []
  let maxSubagents: number | null = null
  let activeSubagents: number | null = null
  let systemdProbeOk: boolean | null = null
  const workerUnitMap = new Map<string, WorkLedgerWorkerUnit>()
  let hostStats: WorkLedgerHostStats | null = null
  let subscription: WorkLedgerSubscription | null = null
  let subscriptions: WorkLedgerSubscriptionEntry[] | undefined = undefined
  const thresholds: WorkLedgerThresholds = { ...emptyThresholds }
  let runtimePublication: Record<string, unknown> | null = null
  const runtimeFile = path.join(realLedgerDir, "runtime-status.json")
  try {
    const runtimeStat = fs.lstatSync(runtimeFile)
    if (!runtimeStat.isSymbolicLink() && runtimeStat.isFile() && runtimeStat.size <= MAX_LEDGER_FILE_BYTES) {
      const parsed: unknown = JSON.parse(fs.readFileSync(runtimeFile, "utf8"))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>
        const publication = record.publication && typeof record.publication === "object" && !Array.isArray(record.publication)
          ? record.publication as Record<string, unknown>
          : {}
        runtimePublication = { ...record, ...publication }
      }
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") warnings.push(`runtime-status: unreadable (${err?.code || "invalid-json"})`)
  }
  const roles = [...roleSet].sort((a, b) => a.localeCompare(b, "ko"))

  for (const role of roles) {
    const filePath = path.join(realLedgerDir, `${role}.json`)
    if (!fs.existsSync(filePath)) continue
    try {
      const lstat = fs.lstatSync(filePath)
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        warnings.push(`${role}: skipped non-regular ledger file`)
        continue
      }
      if (lstat.size > MAX_LEDGER_FILE_BYTES) {
        warnings.push(`${role}: ledger file exceeds size limit`)
        continue
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
        version?: unknown
        role?: unknown
        items?: unknown
        publication?: unknown
      }
      if (!parsed || parsed.version !== 1 || parsed.role !== role || !Array.isArray(parsed.items)) {
        warnings.push(`${role}: invalid ledger schema`)
        continue
      }
      const roleCap = parseMaxSubagents(parsed.publication)
      if (roleCap !== null) {
        maxSubagents = maxSubagents === null ? roleCap : Math.max(maxSubagents, roleCap)
      }
      // Real issue-slot count (publication.active_subagents): identical in
      // every role payload, so the first valid value wins. 0 is preserved.
      if (activeSubagents === null) {
        const roleSlots = parseActiveSubagents(parsed.publication)
        if (roleSlots !== null) activeSubagents = roleSlots
      }
      if (systemdProbeOk === null) {
        const probe = parseSystemdProbeOk(parsed.publication)
        if (probe !== null) systemdProbeOk = probe
      }
      // Live worker/host/subscription snapshot: identical in every role
      // payload (the projector embeds one global snapshot per file), so
      // dedupe units by name and keep the first host/subscription seen.
      for (const unit of parseWorkerUnits(parsed.publication)) {
        if (!workerUnitMap.has(unit.unit)) workerUnitMap.set(unit.unit, unit)
      }
      if (hostStats === null) {
        const parsedHost = parseHostStats(parsed.publication)
        if (parsedHost !== null) hostStats = parsedHost
      }
      if (subscriptions === undefined) {
        const parsedSubs = parseSubscriptions(parsed.publication)
        if (parsedSubs.length > 0) subscriptions = parsedSubs
      }
      if (subscription === null) {
        const parsedSub = parseSubscription(parsed.publication)
        if (parsedSub !== null) subscription = parsedSub
      }
      const roleThresholds = parseThresholds(parsed.publication)
      if (thresholds.cpuPct === null && roleThresholds.cpuPct !== null) thresholds.cpuPct = roleThresholds.cpuPct
      if (thresholds.ramPct === null && roleThresholds.ramPct !== null) thresholds.ramPct = roleThresholds.ramPct
      if (thresholds.diskPct === null && roleThresholds.diskPct !== null) thresholds.diskPct = roleThresholds.diskPct
      if (thresholds.subPct === null && roleThresholds.subPct !== null) thresholds.subPct = roleThresholds.subPct
      if (thresholds.staleAfterSec === null && roleThresholds.staleAfterSec !== null) thresholds.staleAfterSec = roleThresholds.staleAfterSec
      const rc = roleConfigMap.get(role)
      const guildId = resolveRoleGuildId(rc, location.config, location.guildId)
      const directChannels = Array.isArray(rc?.direct_channels) ? rc.direct_channels : undefined
      const seenIds = new Set<string>()
      const seenWorkerIds = new Set<string>()
      const roleTitleById = new Map<string, string>()

      // Pass 1: collect parent titles and ALL `kind: "worker"` rows first so
      // `seenWorkerIds` is complete before Pass 2 checks `drive.run.worker_id`.
      const pendingWorkerRows: Record<string, unknown>[] = []
      for (const rawItem of parsed.items) {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue
        const rec = rawItem as Record<string, unknown>
        const rawKind = typeof rec.kind === "string" ? rec.kind.trim().toLowerCase() : ""
        if (rawKind === "worker") {
          const wId = typeof rec.id === "string" ? rec.id.trim() : ""
          if (wId) seenWorkerIds.add(wId)
          if (rec.status === "running" && wId) pendingWorkerRows.push(rec)
          continue
        }
        if (typeof rec.id === "string" && rec.id.trim()) {
          const t = typeof rec.title === "string" ? rec.title : typeof rec.task === "string" ? rec.task : rec.id
          roleTitleById.set(rec.id, t)
        }
      }
      for (const rec of pendingWorkerRows) {
        const wId = String(rec.id).trim()
        const parentId = nonEmpty(rec.parent) ?? nonEmpty(rec.parent_id) ?? nonEmpty(rec.parentId)
        const workerName = nonEmpty(rec.name) ?? nonEmpty(rec.title) ?? wId
        const { iso: startedAt } = validIsoOrNull(rec.started ?? rec.created_at)
        liveThreads.push({
          id: wId,
          role,
          parentId,
          parentTitle: parentId ? (roleTitleById.get(parentId) ?? null) : null,
          workerName,
          tool: nonEmpty(rec.tool),
          startedAt,
          source: "worker_row",
        })
      }

      for (const rawItem of parsed.items) {
        if (rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)) {
          const rec = rawItem as Record<string, unknown>
          const rawKind = typeof rec.kind === "string" ? rec.kind.trim().toLowerCase() : ""
          if (rawKind === "worker") continue
        }
        const normalized = normalizeRoleLedgerItem(rawItem, role, nowMs, guildId, directChannels)
        if (!normalized) {
          warnings.push(`${role}: skipped invalid item`)
          continue
        }
        if (seenIds.has(normalized.id)) continue
        seenIds.add(normalized.id)
        items.push(normalized)

        const liveCardStatus = normalized.status === "open" || normalized.status === "in_progress"
        // Subagent card thread (`open`/`in_progress` + workerName), without
        // double-rendering cards already tracked as live threads.
        if (liveCardStatus && normalized.workerName && !seenWorkerIds.has(normalized.id)) {
          seenWorkerIds.add(normalized.id)
          liveThreads.push({
            id: normalized.id,
            role,
            parentId: normalized.parentId ?? null,
            parentTitle: normalized.parentId ? (roleTitleById.get(normalized.parentId) ?? normalized.title) : normalized.title,
            workerName: normalized.workerName,
            tool: null,
            startedAt: normalized.createdAt,
            source: "subagent_card",
          })
        } else if (
          liveCardStatus
          && normalized.activeWorkerName
          && !seenWorkerIds.has(normalized.activeWorkerName)
        ) {
          // Fallback for active `drive.run.worker_id` without a corresponding `kind: "worker"` row
          seenWorkerIds.add(normalized.activeWorkerName)
          liveThreads.push({
            id: `${normalized.id}:drive`,
            role,
            parentId: normalized.id,
            parentTitle: normalized.title,
            workerName: normalized.activeWorkerName,
            tool: null,
            startedAt: normalized.checkedAt ?? normalized.createdAt,
            source: "drive_run",
          })
        }
      }
    } catch (err: any) {
      warnings.push(`${role}: unreadable (${err?.code || "error"})`)
    }
  }

  if (runtimePublication) {
    const cap = parseMaxSubagents(runtimePublication)
    if (cap !== null) maxSubagents = cap
    const active = parseActiveSubagents(runtimePublication)
    if (active !== null) activeSubagents = active
    const probe = parseSystemdProbeOk(runtimePublication)
    if (probe !== null) systemdProbeOk = probe
    const units = parseWorkerUnits(runtimePublication)
    if (units.length) {
      workerUnitMap.clear()
      for (const unit of units) workerUnitMap.set(unit.unit, unit)
    }
    const host = parseHostStats(runtimePublication)
    if (host !== null) hostStats = host
    const runtimeSubs = parseSubscriptions(runtimePublication)
    if (runtimeSubs.length > 0) subscriptions = runtimeSubs
    const sub = parseSubscription(runtimePublication)
    if (sub !== null) subscription = sub
    const runtimeThresholds = parseThresholds(runtimePublication)
    for (const key of ["cpuPct", "ramPct", "diskPct", "subPct", "staleAfterSec"] as const) {
      if (runtimeThresholds[key] !== null) thresholds[key] = runtimeThresholds[key]
    }
  }

  const sorted = sortWorkLedgerItems(items)
  return {
    configured: true,
    available: true,
    root: location.root,
    dir: location.dir,
    guildId: location.guildId,
    roles,
    items: sorted,
    liveThreads,
    summary: summarizeWorkLedgerItems(sorted, liveThreads),
    maxSubagents,
    activeSubagents,
    systemdProbeOk,
    workerUnits: [...workerUnitMap.values()].sort((a, b) => a.unit.localeCompare(b.unit)),
    hostStats,
    subscription,
    ...(subscriptions ? { subscriptions } : {}),
    thresholds,
    warnings,
  }
}
