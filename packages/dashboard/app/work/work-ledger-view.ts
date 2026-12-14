import type { Locale } from "../i18n/types.ts"
import { formatMessage, getDict } from "../i18n/index.ts"

export type LedgerStatus =
  | "waiting"
  | "open"
  | "in_progress"
  | "waiting_human"
  | "escalated_human"
  | "interrupted"
  | "review_pending"
  | "done"
  | "dropped"
export type LedgerScheduleType = "once" | "ongoing" | "recurring" | "undecided"
export type LedgerScheduleScope = "personal" | "agent" | "group"

export interface LedgerLiveThread {
  id: string
  role: string
  parentId: string | null
  parentTitle: string | null
  workerName: string
  tool?: string | null
  startedAt: string | null
  source: "worker_row" | "drive_run" | "subagent_card"
}

export interface LedgerResultLink {
  kind: "doc" | "url" | "unlinked"
  label: string
  displayPath: string | null
  href: string | null
  source: string | null
  path: string | null
}

export interface LedgerCardItem {
  id: string
  role: string
  title: string
  status: LedgerStatus
  due: string | null
  dueDate: string | null
  overdue: boolean
  isTodo: boolean
  createdAt: string | null
  checkedAt: string | null
  note: string
  channel: string
  msgId: string
  quote: string
  sourceUrl: string | null
  resultLinks: LedgerResultLink[]
  workerName: string | null
  activeWorkerName?: string | null
  hasDrive: boolean
  isSubagent?: boolean
  parentId?: string | null
  humanAction?: string
  scheduleType?: LedgerScheduleType
  scheduleScope?: LedgerScheduleScope
  recurrence?: { every: string; interval?: number; daysOfWeek?: number[]; dayOfMonth?: number; time?: string; label?: string } | null
  nextRunAt?: string | null
  lastRunAt?: string | null
  runCount?: number
  regularScheduleId?: string | null
  projectedDates?: string[]
  links?: Array<string | { href?: string | null; url?: string | null }>
  doc?: string | null
  result?: string | null
  url?: string | null
  approvalUrl?: string | null
  interruptedReason?: string
  checkpointStep?: string
  checkpointUpdatedAt?: string
  leaseExpiresAt?: string | null
}

export interface LedgerSummary {
  total: number
  todoCount: number
  waiting?: number
  open: number
  in_progress?: number
  waiting_human: number
  escalated_human: number
  interrupted?: number
  review_pending?: number
  done: number
  dropped: number
  overdue: number
  processing?: number
}

export interface LedgerPayload {
  configured: boolean
  available: boolean
  view: "board" | "due"
  observedAt: string
  todayDate: string
  timezone: string
  roles: string[]
  summary: LedgerSummary
  filteredSummary: LedgerSummary
  maxSubagents?: number | null
  liveThreads?: LedgerLiveThread[]
  items: LedgerCardItem[]
  warnings: string[]
}

export type WorkBoardTab = "summary" | "detail" | "archive"
export type DetailStatusFilter = "todo" | "all" | LedgerStatus | "processing"

export const WORK_BOARD_TABS: readonly { id: WorkBoardTab; label: string }[] = [
  { id: "summary", label: "요약" },
  { id: "detail", label: "상세" },
  { id: "archive", label: "보관(옛 대기열)" },
]

export const LEDGER_STATUS_LABEL: Record<LedgerStatus, string> = {
  waiting: "대기",
  open: "진행 중",
  in_progress: "실행 중",
  waiting_human: "사람 확인 대기",
  escalated_human: "사람 올림",
  interrupted: "중단됨",
  review_pending: "리뷰 대기",
  done: "완료",
  dropped: "취소",
}

export const DETAIL_STATUS_FILTERS: readonly { id: DetailStatusFilter; label: string }[] = [
  { id: "todo", label: "할 일(열림·대기)" },
  { id: "all", label: "전체" },
  { id: "waiting", label: "대기(예정·반복)" },
  { id: "open", label: "진행 중" },
  { id: "in_progress", label: "실행 중" },
  { id: "processing", label: "AI 동시작업 쓰레드" },
  { id: "interrupted", label: "중단됨" },
  { id: "review_pending", label: "리뷰 대기" },
  { id: "waiting_human", label: "사람 확인 대기" },
  { id: "escalated_human", label: "사람 올림" },
  { id: "done", label: "완료" },
  { id: "dropped", label: "취소" },
]

export function ledgerScheduleTypeLabel(type: LedgerScheduleType | undefined, locale: Locale = "ko"): string {
  if (type === "recurring") return locale === "en" ? "Recurring" : "반복 업무"
  if (type === "ongoing") return locale === "en" ? "Ongoing" : "상시 업무"
  if (type === "once") return locale === "en" ? "One-off" : "단발 업무"
  return locale === "en" ? "Undecided" : "미정"
}

export function ledgerScheduleScopeLabel(scope: LedgerScheduleScope | undefined, locale: Locale = "ko"): string {
  if (scope === "personal") return locale === "en" ? "Personal" : "개인"
  if (scope === "group") return locale === "en" ? "Group" : "그룹"
  return locale === "en" ? "Agent" : "에이전트"
}

export function workBoardTabs(locale: Locale = "ko"): readonly { id: WorkBoardTab; label: string }[] {
  const dict = getDict(locale)
  return [
    { id: "summary", label: dict["work.tabSummary"] },
    { id: "detail", label: dict["work.tabDetail"] },
    { id: "archive", label: dict["work.tabArchive"] },
  ]
}

export function ledgerStatusLabel(status: LedgerStatus, locale: Locale = "ko"): string {
  const dict = getDict(locale)
  if (status === "waiting") return locale === "en" ? "Waiting" : "대기"
  if (status === "open") return dict["work.statusOpen"]
  if (status === "in_progress") return locale === "en" ? "In Progress" : "실행 중"
  if (status === "waiting_human") return dict["work.statusWaiting"]
  if (status === "escalated_human") return dict["work.statusEscalated"]
  if (status === "interrupted") return locale === "en" ? "Interrupted" : "중단됨"
  if (status === "review_pending") return locale === "en" ? "Review Pending" : "리뷰 대기"
  if (status === "done") return dict["work.statusDone"]
  return dict["work.statusDropped"]
}

const SUBAGENT_TITLE_PREFIX_RE = /^(?:일꾼|서브에이전트|워커|worker|subagent|subtask)\s*[:：\-]|^\[(?:일꾼|서브에이전트|워커|worker|subagent|subtask)\]/i
const SUBAGENT_ROUND_PREFIX_RE = /^(?:\[\s*)?(?:회차\s*\d+|\d+\s*회차)(?:\s*\]|\s*[:：\-]|\s+|$)/
const SUBAGENT_ID_PREFIX_RE = /^(?:worker|subagent|subtask|w\d+)[-_:/]/i

function isClickableEvidenceHref(href: string | null | undefined): boolean {
  if (typeof href !== "string") return false
  const trimmed = href.trim()
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false
  if (/^https?:\/\//i.test(trimmed)) return true
  if ((trimmed.startsWith("/docs?") || trimmed.startsWith("/docs/") || trimmed.startsWith("/d/")) && !trimmed.includes("..")) {
    return true
  }
  return false
}

export function isSubagentWorkItem(
  item: Pick<LedgerCardItem, "id" | "title" | "workerName" | "isSubagent" | "parentId"> & {
    subagent?: unknown
    parent?: string | null
    parent_id?: string | null
    worker?: unknown
    kind?: string | null
    type?: string | null
  },
): boolean {
  if (item.isSubagent === true || item.subagent === true) return true
  if (typeof item.subagent === "string" && item.subagent.trim().length > 0) return true
  if (item.subagent && typeof item.subagent === "object") return true
  if (typeof item.workerName === "string" && item.workerName.trim().length > 0) return true
  if (typeof item.worker === "string" && item.worker.trim().length > 0) return true
  if (item.worker && typeof item.worker === "object") {
    const w = item.worker as Record<string, unknown>
    if (w.name || w.slug || w.id) return true
  }
  if (typeof item.parentId === "string" && item.parentId.trim().length > 0) return true
  if (typeof item.parent === "string" && item.parent.trim().length > 0) return true
  if (typeof item.parent_id === "string" && item.parent_id.trim().length > 0) return true
  const rawKind = (item.kind ?? item.type ?? "").trim().toLowerCase()
  if (rawKind === "subagent" || rawKind === "worker" || rawKind === "subtask" || rawKind === "internal_worker") return true
  const title = typeof item.title === "string" ? item.title.trim() : ""
  if (title && (SUBAGENT_TITLE_PREFIX_RE.test(title) || SUBAGENT_ROUND_PREFIX_RE.test(title))) return true
  const id = typeof item.id === "string" ? item.id.trim() : ""
  if (id && SUBAGENT_ID_PREFIX_RE.test(id)) return true
  return false
}

export function hasClickableEvidenceLink(
  item: Pick<LedgerCardItem, "resultLinks" | "links" | "doc" | "result" | "url" | "approvalUrl"> & {
    approval_url?: string | null
  },
): boolean {
  if (Array.isArray(item.resultLinks)) {
    const hasResolved = item.resultLinks.some((link) => {
      if (link.kind === "doc" && isClickableEvidenceHref(link.href)) return true
      if (link.kind === "url" && isSafeHttpUrl(link.href)) return true
      return false
    })
    if (hasResolved) return true
  }
  if (isClickableEvidenceHref(item.doc)) return true
  if (isClickableEvidenceHref(item.result)) return true
  if (isClickableEvidenceHref(item.url)) return true
  if (isClickableEvidenceHref(item.approvalUrl)) return true
  if (isClickableEvidenceHref(item.approval_url)) return true
  if (Array.isArray(item.links)) {
    return item.links.some((entry) => {
      if (typeof entry === "string") return isClickableEvidenceHref(entry)
      if (entry && typeof entry === "object") {
        return isClickableEvidenceHref(entry.href) || isClickableEvidenceHref(entry.url)
      }
      return false
    })
  }
  return false
}

export function isHumanConfirmEligible(
  item: Pick<
    LedgerCardItem,
    "id" | "title" | "status" | "workerName" | "resultLinks" | "isSubagent" | "parentId" | "links" | "doc" | "result" | "url" | "approvalUrl"
  > & {
    subagent?: unknown
    parent?: string | null
    parent_id?: string | null
    worker?: unknown
    kind?: string | null
    type?: string | null
    approval_url?: string | null
  },
): boolean {
  if (item.status !== "waiting_human") return false
  if (isSubagentWorkItem(item)) return false
  return hasClickableEvidenceLink(item)
}

export function effectiveLedgerStatus(item: LedgerCardItem): LedgerStatus {
  if (item.status === "waiting_human" && !isHumanConfirmEligible(item)) {
    return "open"
  }
  return item.status
}

export function isProcessingWorkerItem(item: LedgerCardItem): boolean {
  const status = effectiveLedgerStatus(item)
  return (status === "open" || status === "in_progress") && Boolean(item.workerName)
}

export function summarizeLedgerCards(items: LedgerCardItem[]): LedgerSummary {
  const summary: LedgerSummary = {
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
  }
  for (const item of items) {
    const status = effectiveLedgerStatus(item)
    if (status === "waiting") summary.waiting = (summary.waiting ?? 0) + 1
    else if (status === "open") summary.open++
    else if (status === "in_progress") summary.in_progress = (summary.in_progress ?? 0) + 1
    else if (status === "waiting_human") summary.waiting_human++
    else if (status === "escalated_human") summary.escalated_human++
    else if (status === "interrupted") summary.interrupted = (summary.interrupted ?? 0) + 1
    else if (status === "review_pending") summary.review_pending = (summary.review_pending ?? 0) + 1
    else if (status === "done") summary.done++
    else if (status === "dropped") summary.dropped++
    if (isProcessingWorkerItem(item)) summary.processing = (summary.processing ?? 0) + 1
    if (item.isTodo) summary.todoCount++
    if (item.overdue) summary.overdue++
  }
  return summary
}

export function detailStatusFilters(locale: Locale = "ko"): readonly { id: DetailStatusFilter; label: string }[] {
  const dict = getDict(locale)
  return [
    { id: "todo", label: dict["work.filterTodo"] },
    { id: "all", label: dict["work.filterAll"] },
    { id: "waiting", label: locale === "en" ? "Waiting (Scheduled/Recurring)" : "대기(예정·반복)" },
    { id: "open", label: dict["work.statusOpen"] },
    { id: "in_progress", label: locale === "en" ? "In Progress" : "실행 중" },
    { id: "processing", label: locale === "en" ? "AI Live Threads" : "AI 동시작업 쓰레드" },
    { id: "interrupted", label: locale === "en" ? "Interrupted" : "중단됨" },
    { id: "review_pending", label: locale === "en" ? "Review Pending" : "리뷰 대기" },
    { id: "waiting_human", label: dict["work.statusWaiting"] },
    { id: "escalated_human", label: dict["work.statusEscalated"] },
    { id: "done", label: dict["work.statusDone"] },
    { id: "dropped", label: dict["work.statusDropped"] },
  ]
}

export function isActiveStatus(status: LedgerStatus): boolean {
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

export function normalizeWorkTab(tabParam?: string | null, viewParam?: string | null): WorkBoardTab {
  if (tabParam === "detail" || viewParam === "detail") return "detail"
  if (tabParam === "archive" || viewParam === "archive") return "archive"
  return "summary"
}

const SAFE_WORK_TASK_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

export function normalizeWorkTask(taskParam?: string | null): string | null {
  if (typeof taskParam !== "string") return null
  const trimmed = taskParam.trim()
  return SAFE_WORK_TASK_ID_RE.test(trimmed) ? trimmed : null
}

export function isSafeHttpUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url.trim())
}

export function sortLedgerCards(items: LedgerCardItem[], locale: Locale = "ko"): LedgerCardItem[] {
  return [...items].sort((a, b) => {
    const aActive = isActiveStatus(a.status)
    const bActive = isActiveStatus(b.status)
    if (aActive !== bActive) return aActive ? -1 : 1
    if (aActive && bActive) {
      if (a.overdue !== b.overdue) return a.overdue ? -1 : 1
      const aDue = a.due ? Date.parse(a.due) : Number.MAX_SAFE_INTEGER
      const bDue = b.due ? Date.parse(b.due) : Number.MAX_SAFE_INTEGER
      const aSafeDue = Number.isFinite(aDue) ? aDue : Number.MAX_SAFE_INTEGER
      const bSafeDue = Number.isFinite(bDue) ? bDue : Number.MAX_SAFE_INTEGER
      if (aSafeDue !== bSafeDue) return aSafeDue - bSafeDue
    } else {
      const aClosed = Date.parse(a.checkedAt ?? a.due ?? "") || 0
      const bClosed = Date.parse(b.checkedAt ?? b.due ?? "") || 0
      if (aClosed !== bClosed) return bClosed - aClosed
    }
    const roleCmp = a.role.localeCompare(b.role, locale)
    if (roleCmp !== 0) return roleCmp
    return a.id.localeCompare(b.id)
  })
}

export function filterLedgerCards(
  items: LedgerCardItem[],
  opts: {
    role?: string
    statusFilter?: DetailStatusFilter
    overdueOnly?: boolean
    query?: string
    locale?: Locale
  },
): LedgerCardItem[] {
  const role = opts.role?.trim() || ""
  const statusFilter = opts.statusFilter ?? "all"
  const overdueOnly = Boolean(opts.overdueOnly)
  const q = opts.query?.trim().toLowerCase() || ""

  const filtered = items.filter((item) => {
    if (role && item.role !== role) return false
    const effectiveStatus = effectiveLedgerStatus(item)
    if (statusFilter === "todo") {
      if (
        effectiveStatus !== "open"
        && effectiveStatus !== "in_progress"
        && effectiveStatus !== "waiting_human"
        && effectiveStatus !== "interrupted"
        && effectiveStatus !== "review_pending"
      ) return false
    } else if (statusFilter === "processing") {
      if (!isProcessingWorkerItem(item) && !((effectiveStatus === "open" || effectiveStatus === "in_progress") && Boolean(item.activeWorkerName))) return false
    } else if (statusFilter !== "all" && effectiveStatus !== statusFilter) {
      return false
    }
    if (overdueOnly && !item.overdue) return false
    if (q) {
      const haystack = `${item.role} ${item.title} ${item.note} ${item.quote} ${item.id}`.toLowerCase()
      if (!haystack.includes(q)) return false
    }
    return true
  })

  return sortLedgerCards(filtered, opts.locale)
}

export function splitSummaryColumns(
  items: LedgerCardItem[],
  opts: { role?: string; overdueOnly?: boolean; query?: string; recentDoneLimit?: number; locale?: Locale } = {},
): {
  openItems: LedgerCardItem[]
  queuedWaitingItems: LedgerCardItem[]
  waitingItems: LedgerCardItem[]
  recentDoneItems: LedgerCardItem[]
  processingItems: LedgerCardItem[]
} {
  const filtered = filterLedgerCards(items, {
    role: opts.role,
    statusFilter: "all",
    overdueOnly: opts.overdueOnly,
    query: opts.query,
    locale: opts.locale,
  })
  const limit = opts.recentDoneLimit ?? 20
  const processingItems = filtered.filter((i) =>
    isProcessingWorkerItem(i) || i.status === "in_progress" || i.status === "review_pending",
  )
  const processingIds = new Set(processingItems.map((i) => `${i.role}:${i.id}`))
  const openItems = filtered.filter((i) => {
    const st = effectiveLedgerStatus(i)
    return (st === "open" || st === "in_progress" || st === "interrupted" || st === "review_pending") && !processingIds.has(`${i.role}:${i.id}`)
  })
  const queuedWaitingItems = filtered.filter((i) => effectiveLedgerStatus(i) === "waiting")
  const waitingItems = filtered.filter((i) => isHumanConfirmEligible(i) || i.status === "escalated_human")
  const recentDoneItems = filtered.filter((i) => i.status === "done" || i.status === "dropped").slice(0, limit)
  return { openItems, queuedWaitingItems, waitingItems, recentDoneItems, processingItems }
}

export interface RoleBucketSummary {
  role: string
  total: number
  todoCount: number
  overdueCount: number
}

export function summarizeRoles(items: LedgerCardItem[], configuredRoles: string[] = [], locale: Locale = "ko"): RoleBucketSummary[] {
  const map = new Map<string, RoleBucketSummary>()
  for (const r of configuredRoles) {
    if (r) map.set(r, { role: r, total: 0, todoCount: 0, overdueCount: 0 })
  }
  for (const item of items) {
    let bucket = map.get(item.role)
    if (!bucket) {
      bucket = { role: item.role, total: 0, todoCount: 0, overdueCount: 0 }
      map.set(item.role, bucket)
    }
    bucket.total++
    if (item.isTodo) bucket.todoCount++
    if (item.overdue) bucket.overdueCount++
  }
  return [...map.values()].sort((a, b) => a.role.localeCompare(b.role, locale))
}

export function formatDueLabel(
  dueIso: string | null,
  overdue: boolean,
  nowMs: number = Date.now(),
  timeZone = "Asia/Seoul",
  locale: Locale = "ko",
): string {
  const dict = getDict(locale)
  if (!dueIso) return dict["work.noDue"]
  const ms = Date.parse(dueIso)
  if (!Number.isFinite(ms)) return dueIso

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms))
  const m: Record<string, string> = {}
  for (const p of parts) m[p.type] = p.value
  const formatted = `${m.month}/${m.day} ${m.hour}:${m.minute}`

  if (!overdue) return formatted
  const diffMin = Math.max(1, Math.round((nowMs - ms) / 60_000))
  if (locale === "en") {
    if (diffMin < 60) return `${formatted} (${diffMin} min overdue)`
    const diffHours = Math.round(diffMin / 60)
    if (diffHours < 48) return `${formatted} (${diffHours}h overdue)`
    const diffDays = Math.round(diffHours / 24)
    return `${formatted} (${diffDays}d overdue)`
  }
  if (diffMin < 60) return `${formatted} (${diffMin}분 지남)`
  const diffHours = Math.round(diffMin / 60)
  if (diffHours < 48) return `${formatted} (${diffHours}시간 지남)`
  const diffDays = Math.round(diffHours / 24)
  return `${formatted} (${diffDays}일 지남)`
}

export const RESERVED_LEDGER_STEMS: ReadonlySet<string> = new Set(["runtime-status", "watch-state"])

export function isReservedLedgerStem(stem: string): boolean {
  return RESERVED_LEDGER_STEMS.has(stem.trim())
}

export function makeClientRequestId(prefix = "req"): string {
  const c = (
    globalThis as {
      crypto?: {
        randomUUID?: () => string
        getRandomValues?: (arr: Uint8Array) => Uint8Array
      }
    }
  ).crypto
  if (c && typeof c.randomUUID === "function") {
    return c.randomUUID()
  }
  if (c && typeof c.getRandomValues === "function") {
    const bytes = new Uint8Array(16)
    c.getRandomValues(bytes)
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
    return `${prefix}-${hex}`
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export interface CreatePortalWorkInput {
  role: string
  title: string
  resultLinks?: string[] | string
  scheduleScope?: LedgerScheduleScope
  scheduleType?: LedgerScheduleType
  due?: string | null
  recurrence?: { every: "day" | "week" | "month"; time: string; timezone: string } | null
}

export async function createPortalWorkItem(
  input: CreatePortalWorkInput,
  opts: { fetchFn?: typeof fetch; idempotencyKey?: string } = {},
): Promise<{ ok: true; status: number; idempotencyKey: string } | { ok: false; status: number; error: string; idempotencyKey: string }> {
  const fetchFn = opts.fetchFn ?? fetch
  const idempotencyKey = opts.idempotencyKey?.trim() || makeClientRequestId("work")
  const resultLinks = Array.isArray(input.resultLinks)
    ? input.resultLinks.map((v) => v.trim()).filter(Boolean)
    : typeof input.resultLinks === "string"
      ? input.resultLinks.split(/\r?\n/).map((v) => v.trim()).filter(Boolean)
      : []
  const payload: Record<string, unknown> = {
    role: input.role.trim(),
    title: input.title.trim(),
    resultLinks,
    ...(input.scheduleScope ? { scheduleScope: input.scheduleScope } : {}),
    ...(input.scheduleType ? { scheduleType: input.scheduleType } : {}),
  }
  if (input.scheduleType === "recurring" && input.recurrence) {
    payload.recurrence = input.recurrence
  } else if (input.scheduleType === "once" && input.due) {
    payload.due = input.due
  }
  try {
    const res = await fetchFn("/api/portal/ledger", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      const errJson = (await res.json().catch(() => null)) as { error?: string } | null
      return {
        ok: false,
        status: res.status,
        error: errJson?.error || `HTTP ${res.status}`,
        idempotencyKey,
      }
    }
    return { ok: true, status: res.status, idempotencyKey }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Network error"
    return { ok: false, status: 0, error: msg, idempotencyKey }
  }
}
