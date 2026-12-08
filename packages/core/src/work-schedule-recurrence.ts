export type WorkScheduleType = "once" | "ongoing" | "recurring" | "undecided"
export type WorkScheduleScope = "personal" | "agent" | "group"
export type WorkRecurrenceEvery = "day" | "week" | "month" | "quarter"

export interface WorkRecurrenceRule {
  every: WorkRecurrenceEvery
  interval?: number
  daysOfWeek?: number[]
  dayOfMonth?: number
  monthOfQuarter?: 1 | 2 | 3
  time?: string
  timezone?: string
  anchorDate?: string
  label?: string
}

export interface WorkRunHistoryEntry {
  runId: string
  startedAt: string
  finishedAt?: string | null
  status: "running" | "done" | "failed"
  workerName?: string | null
  note?: string
  resultLinks?: string[]
}

export interface WorkLiveThread {
  id: string
  role: string
  parentId: string | null
  parentTitle: string | null
  workerName: string
  tool?: string | null
  startedAt: string | null
  source: "worker_row" | "drive_run" | "subagent_card"
}

export const VALID_WORK_SCHEDULE_TYPES = new Set<WorkScheduleType>([
  "once",
  "ongoing",
  "recurring",
  "undecided",
])

export const VALID_WORK_SCHEDULE_SCOPES = new Set<WorkScheduleScope>([
  "personal",
  "agent",
  "group",
])

export const VALID_RECURRENCE_EVERY = new Set<WorkRecurrenceEvery>([
  "day",
  "week",
  "month",
  "quarter",
])

export const MAX_RECURRENCE_RANGE_DAYS = 62
export const MAX_RUN_HISTORY_STORED = 50
export const DEFAULT_RUN_HISTORY_LIST_LIMIT = 3

const TIME_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const DATE_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz })
    return true
  } catch {
    return false
  }
}

export function parseRecurrenceRule(raw: unknown): WorkRecurrenceRule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const every = typeof r.every === "string" ? r.every.trim().toLowerCase() : ""
  if (!VALID_RECURRENCE_EVERY.has(every as WorkRecurrenceEvery)) return null

  const out: WorkRecurrenceRule = { every: every as WorkRecurrenceEvery }

  if (r.interval !== undefined && r.interval !== null) {
    const maxInterval =
      every === "quarter" ? 12 : every === "month" ? 24 : every === "week" ? 52 : 365
    if (typeof r.interval !== "number" || !Number.isInteger(r.interval) || r.interval < 1 || r.interval > maxInterval) {
      return null
    }
    if (r.interval !== 1) out.interval = r.interval
  }

  const rawDays = r.daysOfWeek ?? r.days_of_week
  if (rawDays !== undefined && rawDays !== null) {
    if (!Array.isArray(rawDays)) return null
    const cleanDays: number[] = []
    for (const d of rawDays) {
      if (typeof d !== "number" || !Number.isInteger(d) || d < 0 || d > 6) return null
      if (!cleanDays.includes(d)) cleanDays.push(d)
    }
    cleanDays.sort((a, b) => a - b)
    if (cleanDays.length > 0) out.daysOfWeek = cleanDays
  }

  const rawDom = r.dayOfMonth ?? r.day_of_month
  if (rawDom !== undefined && rawDom !== null) {
    if (typeof rawDom !== "number" || !Number.isInteger(rawDom) || rawDom < 1 || rawDom > 31) return null
    out.dayOfMonth = rawDom
  }

  const rawMoq = r.monthOfQuarter ?? r.month_of_quarter
  if (rawMoq !== undefined && rawMoq !== null) {
    if (rawMoq !== 1 && rawMoq !== 2 && rawMoq !== 3) return null
    out.monthOfQuarter = rawMoq
  }

  if (r.time !== undefined && r.time !== null && String(r.time).trim() !== "") {
    const t = String(r.time).trim()
    if (!TIME_HHMM_RE.test(t)) return null
    out.time = t
  }

  if (r.timezone !== undefined && r.timezone !== null && String(r.timezone).trim() !== "") {
    const tz = String(r.timezone).trim()
    if (!isValidTimeZone(tz)) return null
    out.timezone = tz
  }

  const rawAnchor = r.anchorDate ?? r.anchor_date
  if (rawAnchor !== undefined && rawAnchor !== null && String(rawAnchor).trim() !== "") {
    const a = String(rawAnchor).trim()
    if (!isValidYmd(a)) return null
    out.anchorDate = a
  }

  if (typeof r.label === "string" && r.label.trim()) {
    out.label = r.label.trim().slice(0, 120)
  }

  return out
}

export function normalizeScheduleType(
  raw: unknown,
  opts: { hasRecurrence?: boolean; hasDue?: boolean } = {},
): WorkScheduleType {
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase()
    if (VALID_WORK_SCHEDULE_TYPES.has(norm as WorkScheduleType)) {
      return norm as WorkScheduleType
    }
  }
  if (opts.hasRecurrence) return "recurring"
  if (opts.hasDue) return "once"
  return "undecided"
}

export function normalizeScheduleScope(
  raw: unknown,
  opts: { groupId?: string | null; role?: string | null } = {},
): WorkScheduleScope {
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase()
    if (VALID_WORK_SCHEDULE_SCOPES.has(norm as WorkScheduleScope)) {
      return norm as WorkScheduleScope
    }
  }
  if (opts.groupId && opts.groupId.trim()) return "group"
  if (opts.role && opts.role.trim()) return "agent"
  return "personal"
}

export function isSafeResultLink(link: string): boolean {
  if (typeof link !== "string") return false
  const trimmed = link.trim()
  if (!trimmed || trimmed.length > 2048) return false
  if (/[\r\n\0]/.test(trimmed)) return false
  if (trimmed.startsWith("/d/")) {
    return !trimmed.includes("..") && !trimmed.startsWith("//")
  }
  try {
    const u = new URL(trimmed)
    return u.protocol === "https:" || u.protocol === "http:"
  } catch {
    return false
  }
}

export function parseRunHistoryEntries(raw: unknown): WorkRunHistoryEntry[] {
  if (!Array.isArray(raw)) return []
  const out: WorkRunHistoryEntry[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const runId = typeof rec.runId === "string" ? rec.runId.trim() : typeof rec.run_id === "string" ? rec.run_id.trim() : ""
    const startedAt = typeof rec.startedAt === "string" ? rec.startedAt.trim() : typeof rec.started_at === "string" ? rec.started_at.trim() : ""
    if (!runId || !startedAt || !Number.isFinite(Date.parse(startedAt))) continue
    const rawFinished = typeof rec.finishedAt === "string" ? rec.finishedAt.trim() : typeof rec.finished_at === "string" ? rec.finished_at.trim() : null
    const finishedAt = rawFinished && Number.isFinite(Date.parse(rawFinished)) ? rawFinished : null
    const statusRaw = typeof rec.status === "string" ? rec.status.trim() : ""
    const status: WorkRunHistoryEntry["status"] =
      statusRaw === "running" || statusRaw === "done" || statusRaw === "failed" ? statusRaw : "done"
    const workerName = typeof rec.workerName === "string"
      ? rec.workerName.trim() || null
      : typeof rec.worker_name === "string"
        ? rec.worker_name.trim() || null
        : null
    const note = typeof rec.note === "string" && rec.note.trim() ? rec.note.trim().slice(0, 500) : undefined
    const rawLinks = Array.isArray(rec.resultLinks) ? rec.resultLinks : Array.isArray(rec.result_links) ? rec.result_links : []
    const resultLinks = rawLinks
      .filter((x): x is string => typeof x === "string" && isSafeResultLink(x))
      .map((x) => x.trim())
    out.push({
      runId,
      startedAt,
      finishedAt,
      status,
      ...(workerName ? { workerName } : {}),
      ...(note ? { note } : {}),
      ...(resultLinks.length > 0 ? { resultLinks } : {}),
    })
  }
  return out.slice(-MAX_RUN_HISTORY_STORED)
}

function daysInMonthUtc(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate()
}

export function isValidYmd(ymd: string): boolean {
  const m = DATE_YMD_RE.exec(ymd)
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12) return false
  return day >= 1 && day <= daysInMonthUtc(year, month)
}

function parseYmd(ymd: string): { year: number; month: number; day: number } {
  const m = DATE_YMD_RE.exec(ymd)!
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

function addDaysYmd(ymd: string, delta: number): string {
  const { year, month, day } = parseYmd(ymd)
  const d = new Date(Date.UTC(year, month - 1, day + delta))
  return formatYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
}

function diffDaysYmd(a: string, b: string): number {
  const pa = parseYmd(a)
  const pb = parseYmd(b)
  const ta = Date.UTC(pa.year, pa.month - 1, pa.day)
  const tb = Date.UTC(pb.year, pb.month - 1, pb.day)
  return Math.round((tb - ta) / 86_400_000)
}

function dayOfWeekYmd(ymd: string): number {
  const { year, month, day } = parseYmd(ymd)
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay()
}

function getWallPartsInTz(ms: number, tz: string): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
  const parts = fmt.formatToParts(new Date(ms))
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0")
  const hour = get("hour")
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: hour === 24 ? 0 : hour,
    minute: get("minute"),
  }
}

export function dateKeyInTz(ms: number, tz: string): string {
  const p = getWallPartsInTz(ms, tz)
  return formatYmd(p.year, p.month, p.day)
}

/**
 * Resolves a local wall-clock (YYYY-MM-DD, HH:MM) in `tz` to a UTC epoch ms.
 * DST policy:
 *  - Spring-forward nonexistent local time: shifts forward to the next valid instant.
 *  - Fall-back ambiguous local time: selects the first occurrence (earlier UTC instant).
 */
export function wallClockToUtcMs(ymd: string, hhmm: string, tz: string): number {
  const { year, month, day } = parseYmd(ymd)
  const tm = TIME_HHMM_RE.exec(hhmm)
  const hour = tm ? Number(tm[1]) : 9
  const minute = tm ? Number(tm[2]) : 0
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)

  // Iterative offset convergence
  let guess = targetAsUtc
  for (let i = 0; i < 3; i++) {
    const p = getWallPartsInTz(guess, tz)
    const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0)
    const diff = targetAsUtc - wallAsUtc
    if (diff === 0) break
    guess += diff
  }

  // Check for fall-back ambiguity: test 1h earlier (first occurrence wins)
  const earlier = guess - 3_600_000
  const pe = getWallPartsInTz(earlier, tz)
  if (pe.year === year && pe.month === month && pe.day === day && pe.hour === hour && pe.minute === minute) {
    return earlier
  }

  // Check for spring-forward gap: if resolved wall time is earlier than target, shift forward
  const pg = getWallPartsInTz(guess, tz)
  const resolvedAsUtc = Date.UTC(pg.year, pg.month - 1, pg.day, pg.hour, pg.minute, 0, 0)
  if (resolvedAsUtc < targetAsUtc) {
    return guess + (targetAsUtc - resolvedAsUtc)
  }
  return guess
}

function matchesRecurrenceDate(rule: WorkRecurrenceRule, ymd: string, anchorYmd: string): boolean {
  if (ymd < anchorYmd) return false
  const interval = rule.interval ?? 1
  const { year, month, day } = parseYmd(ymd)
  const anchor = parseYmd(anchorYmd)

  if (rule.every === "day") {
    const diff = diffDaysYmd(anchorYmd, ymd)
    return diff >= 0 && diff % interval === 0
  }

  if (rule.every === "week") {
    const days = rule.daysOfWeek?.length ? rule.daysOfWeek : [dayOfWeekYmd(anchorYmd)]
    if (!days.includes(dayOfWeekYmd(ymd))) return false
    const anchorSunday = addDaysYmd(anchorYmd, -dayOfWeekYmd(anchorYmd))
    const curSunday = addDaysYmd(ymd, -dayOfWeekYmd(ymd))
    const weeks = Math.round(diffDaysYmd(anchorSunday, curSunday) / 7)
    return weeks >= 0 && weeks % interval === 0
  }

  if (rule.every === "month") {
    const monthDiff = (year - anchor.year) * 12 + (month - anchor.month)
    if (monthDiff < 0 || monthDiff % interval !== 0) return false
    const targetDom = rule.dayOfMonth ?? anchor.day
    const clamped = Math.min(targetDom, daysInMonthUtc(year, month))
    return day === clamped
  }

  // quarter
  const anchorQuarter = Math.floor((anchor.month - 1) / 3)
  const curQuarter = Math.floor((month - 1) / 3)
  const qDiff = (year - anchor.year) * 4 + (curQuarter - anchorQuarter)
  if (qDiff < 0 || qDiff % interval !== 0) return false
  const moq = rule.monthOfQuarter ?? (((anchor.month - 1) % 3) + 1)
  const expectedMonth = curQuarter * 3 + moq
  if (month !== expectedMonth) return false
  const targetDom = rule.dayOfMonth ?? anchor.day
  const clamped = Math.min(targetDom, daysInMonthUtc(year, month))
  return day === clamped
}

export function clampRecurrenceDateRange(
  fromYmd: string,
  toYmd: string,
  maxDays: number = MAX_RECURRENCE_RANGE_DAYS,
): { from: string; to: string } {
  const safeFrom = isValidYmd(fromYmd) ? fromYmd : dateKeyInTz(Date.now(), "UTC")
  const safeTo = isValidYmd(toYmd) && toYmd >= safeFrom ? toYmd : safeFrom
  const span = diffDaysYmd(safeFrom, safeTo)
  if (span > maxDays) {
    return { from: safeFrom, to: addDaysYmd(safeFrom, maxDays) }
  }
  return { from: safeFrom, to: safeTo }
}

export function projectRecurrenceDates(
  rule: WorkRecurrenceRule,
  fromYmd: string,
  toYmd: string,
  options: { defaultTz?: string; fallbackAnchorDate?: string | null } = {},
): string[] {
  const { from, to } = clampRecurrenceDateRange(fromYmd, toYmd, MAX_RECURRENCE_RANGE_DAYS)
  const anchor = rule.anchorDate && isValidYmd(rule.anchorDate)
    ? rule.anchorDate
    : options.fallbackAnchorDate && isValidYmd(options.fallbackAnchorDate)
      ? options.fallbackAnchorDate
      : from
  const out: string[] = []
  const totalDays = diffDaysYmd(from, to)
  for (let i = 0; i <= totalDays; i++) {
    const cur = addDaysYmd(from, i)
    if (matchesRecurrenceDate(rule, cur, anchor)) {
      out.push(cur)
    }
  }
  return out
}

export function computeNextRunAt(
  rule: WorkRecurrenceRule,
  afterIsoOrMs: string | number,
  options: { defaultTz?: string; fallbackAnchorDate?: string | null } = {},
): string | null {
  const afterMs = typeof afterIsoOrMs === "number" ? afterIsoOrMs : Date.parse(afterIsoOrMs)
  if (!Number.isFinite(afterMs)) return null
  const tz = rule.timezone && isValidTimeZone(rule.timezone)
    ? rule.timezone
    : options.defaultTz && isValidTimeZone(options.defaultTz)
      ? options.defaultTz
      : "Asia/Seoul"
  const hhmm = rule.time && TIME_HHMM_RE.test(rule.time) ? rule.time : "09:00"
  const startYmd = dateKeyInTz(afterMs, tz)
  const anchor = rule.anchorDate && isValidYmd(rule.anchorDate)
    ? rule.anchorDate
    : options.fallbackAnchorDate && isValidYmd(options.fallbackAnchorDate)
      ? options.fallbackAnchorDate
      : startYmd

  // Search up to 400 days ahead (covers annual/multi-quarter intervals cleanly)
  const scanStart = startYmd < anchor ? anchor : startYmd
  const maxDays = 400 * Math.min(rule.interval ?? 1, 4)
  for (let i = 0; i <= maxDays; i++) {
    const candidateYmd = addDaysYmd(scanStart, i)
    if (!matchesRecurrenceDate(rule, candidateYmd, anchor)) continue
    const candidateMs = wallClockToUtcMs(candidateYmd, hhmm, tz)
    if (candidateMs > afterMs) {
      return new Date(candidateMs).toISOString()
    }
  }
  return null
}
