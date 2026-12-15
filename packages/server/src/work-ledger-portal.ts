import fs from "node:fs"
import path from "node:path"
import { inferTenantSlugFromRoot } from "./team-context.js"
import {
  clampRecurrenceDateRange,
  DEFAULT_RUN_HISTORY_LIST_LIMIT,
  formatDateInTimeZone,
  isSubagentWorkLedgerItem,
  loadWorkLedgers,
  projectPublicLedgerItem,
  projectRecurrenceDates,
  RESERVED_LEDGER_STEMS,
  resolveTimeZone,
  sortWorkLedgerItems,
  type WorkLedgerGroupSummary,
  type WorkLedgerNormalizedItem,
  type WorkLedgerHostStats,
  type WorkLedgerStatus,
  type WorkLedgerSubscription,
  type WorkLedgerSubscriptionEntry,
  type WorkLedgerSummary,
  type WorkLedgerThresholds,
  type WorkLedgerWorkerUnit,
  type WorkLiveThread,
  type WorkRecurrenceRule,
  type WorkRunHistoryEntry,
  type WorkScheduleScope,
  type WorkScheduleType,
} from "@naia-adk/core"
import {
  atomicJson,
  isReservedLedgerStem,
  isWorkEventTerminal,
  withLock,
} from "@naia-adk/core"
import {
  getSourcesAndBoard,
  isHiddenPath,
  type ResolvedSource,
} from "./routes/portal.js"
import type { FolderCheckContext } from "./view-folders.js"

export interface PublicLedgerResultLink {
  kind: "doc" | "url" | "unlinked"
  label: string
  displayPath: string | null
  href: string | null
  source: string | null
  path: string | null
}

export interface PublicWorkLedgerItem {
  id: string
  role: string
  title: string
  status: WorkLedgerStatus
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
  resultLinks: PublicLedgerResultLink[]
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
  projectedDates?: string[]
  interruptedReason?: string
  checkpointStep?: string
  checkpointUpdatedAt?: string
  leaseExpiresAt?: string | null
}

export interface LedgerDueDateBucket {
  date: string
  overdueCount: number
  todoCount: number
  totalCount: number
  items: PublicWorkLedgerItem[]
}

export interface LedgerApiResponse {
  configured: boolean
  available: boolean
  view: "board" | "due"
  observedAt: string
  todayDate: string
  timezone: string
  roles: string[]
  summary: WorkLedgerSummary
  filteredSummary: WorkLedgerSummary
  maxSubagents: number | null
  activeSubagents: number | null
  systemdProbeOk: boolean | null
  liveThreads: WorkLiveThread[]
  workerUnits: WorkLedgerWorkerUnit[]
  hostStats: WorkLedgerHostStats | null
  subscription: WorkLedgerSubscription | null
  subscriptions?: WorkLedgerSubscriptionEntry[]
  thresholds: WorkLedgerThresholds
  dates?: LedgerDueDateBucket[]
  items: PublicWorkLedgerItem[]
  warnings: string[]
  /** Internal field for the authenticated human decisions inbox only. */
  privateDecisionDetails?: Record<string, { note: string; quote: string; humanAction: string }>
}

export { RESERVED_LEDGER_STEMS }

export interface LedgerQueryParams {
  view?: string
  role?: string
  status?: string
  overdue?: string
  source?: string
  path?: string
  tz?: string
  includeClosed?: string
  closedLimit?: string
  includeHistory?: string
  from?: string
  to?: string
  scheduleScope?: string
  scheduleType?: string
}

function inferPortalTab(source: ResolvedSource, relPath: string): "common" | "brand" | "developer" {
  if (source.id.startsWith("data:")) {
    return source.tab === "brand" || source.tab === "developer" ? source.tab : "common"
  }
  if (source.id === "adk") {
    if (relPath === "index.md" || relPath === "common" || relPath.startsWith("common/")) return "common"
    if (relPath === "brand-marketing" || relPath.startsWith("brand-marketing/")) return "brand"
    return "developer"
  }
  return "developer"
}

function buildPortalDocHref(source: ResolvedSource, relPath: string): string {
  const tab = inferPortalTab(source, relPath)
  return `/docs?tab=${tab}&source=${encodeURIComponent(source.id)}&path=${encodeURIComponent(relPath)}`
}

function normalizeDocRelPath(raw: string): string | null {
  if (!raw || typeof raw !== "string") return null
  const clean = raw.replace(/\\/g, "/").replace(/^\/+/, "")
  const segments = clean.split("/").filter((s) => s.length > 0)
  if (segments.length === 0 || segments.includes(".") || segments.includes("..")) return null
  const joined = segments.join("/")
  if (isHiddenPath(joined)) return null
  return joined
}

function readShortLinkMap(adkRoot: string, env: NodeJS.ProcessEnv | Record<string, string | undefined>): Record<string, { source: string; path: string }> {
  const tenantSlug = inferTenantSlugFromRoot(adkRoot)
  const candidateFile = !tenantSlug && env.NAIA_SHORT_LINKS_FILE
    ? path.resolve(adkRoot, env.NAIA_SHORT_LINKS_FILE)
    : path.join(adkRoot, "packages", "dashboard", "data", "short-links.json")
  try {
    if (!fs.existsSync(candidateFile)) return {}
    const lstat = fs.lstatSync(candidateFile)
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > 4 * 1024 * 1024) return {}
    const parsed = JSON.parse(fs.readFileSync(candidateFile, "utf8")) as { links?: Record<string, { source?: unknown; path?: unknown }> }
    if (!parsed || typeof parsed !== "object" || !parsed.links || typeof parsed.links !== "object") return {}
    const out: Record<string, { source: string; path: string }> = {}
    for (const [key, entry] of Object.entries(parsed.links)) {
      if (entry && typeof entry.source === "string" && typeof entry.path === "string") {
        out[key] = { source: entry.source, path: entry.path }
      }
    }
    return out
  } catch {
    return {}
  }
}

function extractPortalTargetFromUrlOrRoute(
  rawUrl: string,
  shortLinks: Record<string, { source: string; path: string }>,
): { source: string; path: string } | null {
  let u: URL
  try {
    u = new URL(rawUrl, "http://placeholder.invalid")
  } catch {
    return null
  }
  if (u.pathname === "/docs") {
    const src = u.searchParams.get("source")?.trim() ?? ""
    const docPath = normalizeDocRelPath(u.searchParams.get("path")?.trim() ?? "")
    if (src && docPath) return { source: src, path: docPath }
  }
  if (u.pathname.startsWith("/d/")) {
    const rest = u.pathname.slice(3).split("/").filter(Boolean)
    if (rest.length === 1 && /^[0-9a-f]{6,16}$/.test(rest[0]) && shortLinks[rest[0]]) {
      const hit = shortLinks[rest[0]]
      const docPath = normalizeDocRelPath(hit.path)
      if (docPath) return { source: hit.source, path: docPath }
    }
    if (rest.length >= 2) {
      try {
        const src = decodeURIComponent(rest[0]).trim()
        const docPath = normalizeDocRelPath(rest.slice(1).map((s) => decodeURIComponent(s)).join("/"))
        if (src && docPath) return { source: src, path: docPath }
      } catch {
        return null
      }
    }
  }
  return null
}

function matchesSourcePrefix(source: ResolvedSource, relPath: string): boolean {
  if (source.allowedPrefixes === null) return true
  return source.allowedPrefixes.some((prefix) => {
    const clean = prefix.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    return relPath === clean || relPath.startsWith(`${clean}/`)
  })
}

function resolveCandidateAgainstSources(
  candidateAbs: string,
  sourceEntries: Array<{ source: ResolvedSource; realBase: string }>,
): { source: ResolvedSource; relPath: string } | null {
  let targetReal: string
  try {
    if (fs.existsSync(candidateAbs)) {
      const stat = fs.statSync(candidateAbs)
      if (!stat.isFile() || stat.nlink > 1) return null
      targetReal = fs.realpathSync.native(candidateAbs)
    } else {
      const parentDir = path.dirname(candidateAbs)
      const parentReal = fs.existsSync(parentDir) ? fs.realpathSync.native(parentDir) : path.resolve(parentDir)
      targetReal = path.join(parentReal, path.basename(candidateAbs))
    }
  } catch {
    return null
  }

  for (const { source, realBase } of sourceEntries) {
    const rel = path.relative(realBase, targetReal)
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue
    const normRel = normalizeDocRelPath(rel)
    if (!normRel) continue
    if (!matchesSourcePrefix(source, normRel)) continue
    return { source, relPath: normRel }
  }
  return null
}

function resolveResultLinks(
  rawResults: string[],
  adkRoot: string,
  ledgerRoot: string | null,
  sourceEntries: Array<{ source: ResolvedSource; realBase: string }>,
  resolvedSources: Map<string, ResolvedSource>,
  shortLinks: Record<string, { source: string; path: string }>,
): PublicLedgerResultLink[] {
  const out: PublicLedgerResultLink[] = []
  const seenKeys = new Set<string>()

  const pushLink = (link: PublicLedgerResultLink) => {
    const key = `${link.kind}\0${link.source ?? ""}\0${link.path ?? ""}\0${link.href ?? link.label}`
    if (!seenKeys.has(key)) {
      seenKeys.add(key)
      out.push(link)
    }
  }

  for (const raw of rawResults) {
    if (/^https?:\/\//i.test(raw)) {
      let parsed: URL | null = null
      try {
        parsed = new URL(raw)
      } catch {
        parsed = null
      }
      if (!parsed) continue
      const target = extractPortalTargetFromUrlOrRoute(raw, shortLinks)
      const validSource = target && resolvedSources.has(target.source) ? target : null
      pushLink({
        kind: "url",
        label: validSource ? path.posix.basename(validSource.path) : `${parsed.hostname}${parsed.pathname === "/" ? "" : parsed.pathname}`,
        displayPath: validSource ? validSource.path : null,
        href: raw,
        source: validSource ? validSource.source : target?.source ?? null,
        path: validSource ? validSource.path : target?.path ?? null,
      })
      continue
    }

    if (raw.startsWith("/docs") || raw.startsWith("/d/")) {
      const target = extractPortalTargetFromUrlOrRoute(raw, shortLinks)
      if (target) {
        const src = resolvedSources.get(target.source)
        if (src && matchesSourcePrefix(src, target.path)) {
          pushLink({
            kind: "doc",
            label: path.posix.basename(target.path),
            displayPath: target.path,
            href: buildPortalDocHref(src, target.path),
            source: src.id,
            path: target.path,
          })
          continue
        }
      }
    }

    const candidates: string[] = []
    if (path.isAbsolute(raw)) {
      candidates.push(path.resolve(raw))
    } else {
      if (ledgerRoot) candidates.push(path.resolve(ledgerRoot, raw))
      candidates.push(path.resolve(adkRoot, raw))
    }

    let matched: { source: ResolvedSource; relPath: string } | null = null
    for (const candidate of [...new Set(candidates)]) {
      matched = resolveCandidateAgainstSources(candidate, sourceEntries)
      if (matched) break
    }
    if (!matched && !path.isAbsolute(raw)) {
      for (const entry of sourceEntries) {
        const candidateInSource = path.resolve(entry.source.baseDir, raw)
        if (!fs.existsSync(candidateInSource)) continue
        const hit = resolveCandidateAgainstSources(candidateInSource, [entry])
        if (hit) {
          matched = hit
          break
        }
      }
    }

    if (matched) {
      pushLink({
        kind: "doc",
        label: path.posix.basename(matched.relPath),
        displayPath: matched.relPath,
        href: buildPortalDocHref(matched.source, matched.relPath),
        source: matched.source.id,
        path: matched.relPath,
      })
    } else {
      // Never expose raw server filesystem paths (e.g. /home/...) in unlinked text.
      const safeLabel = path.isAbsolute(raw) ? path.posix.basename(raw.replace(/\\/g, "/")) : raw
      pushLink({
        kind: "unlinked",
        label: safeLabel,
        displayPath: path.isAbsolute(raw) ? null : raw,
        href: null,
        source: null,
        path: null,
      })
    }
  }

  return out
}

function toPublicItem(
  item: WorkLedgerNormalizedItem,
  timeZone: string,
  resultLinks: PublicLedgerResultLink[],
  options: {
    includeHistory?: boolean
    range?: { from: string; to: string } | null
  } = {},
): PublicWorkLedgerItem {
  const projectedDates =
    options.range && item.scheduleType === "recurring" && item.recurrence && item.status !== "done" && item.status !== "dropped"
      ? projectRecurrenceDates(item.recurrence, options.range.from, options.range.to, {
          defaultTz: timeZone,
          fallbackAnchorDate: item.createdAt ? formatDateInTimeZone(item.createdAt, timeZone) : null,
        })
      : undefined
  const runHistory = options.includeHistory
    ? item.runHistory
    : item.runHistory.slice(-DEFAULT_RUN_HISTORY_LIST_LIMIT)
  const base: PublicWorkLedgerItem = {
    id: item.id,
    role: item.role,
    title: item.title,
    status: item.status,
    due: item.due,
    dueDate: formatDateInTimeZone(item.nextRunAt ?? item.dueMs, timeZone),
    overdue: item.overdue,
    isTodo: item.isTodo,
    createdAt: item.createdAt,
    checkedAt: item.checkedAt,
    note: item.note,
    channel: item.channel,
    msgId: item.msgId,
    quote: item.quote,
    sourceUrl: item.sourceUrl,
    resultLinks,
    workerName: item.workerName,
    ...(item.activeWorkerName ? { activeWorkerName: item.activeWorkerName } : {}),
    hasDrive: item.hasDrive,
    group_id: item.group_id ?? null,
    ...(item.isSubagent ? { isSubagent: true } : {}),
    ...(item.parentId ? { parentId: item.parentId } : {}),
    ...(item.humanAction ? { humanAction: item.humanAction } : {}),
    scheduleType: item.scheduleType,
    scheduleScope: item.scheduleScope,
    recurrence: item.recurrence,
    nextRunAt: item.nextRunAt,
    lastRunAt: item.lastRunAt,
    runCount: item.runCount,
    runHistory,
    ...(item.regularScheduleId ? { regularScheduleId: item.regularScheduleId } : {}),
    ...(projectedDates && projectedDates.length > 0 ? { projectedDates } : {}),
    ...(item.interruptedReason ? { interruptedReason: item.interruptedReason } : {}),
    ...(item.checkpointStep ? { checkpointStep: item.checkpointStep } : {}),
    ...(item.checkpointUpdatedAt ? { checkpointUpdatedAt: item.checkpointUpdatedAt } : {}),
    ...(item.leaseExpiresAt !== undefined ? { leaseExpiresAt: item.leaseExpiresAt } : {}),
  }
  return {
    ...base,
    status: effectivePortalStatus(base),
  }
}

function hasClickablePortalEvidenceLink(links: PublicLedgerResultLink[]): boolean {
  return links.some((link) => {
    if (link.kind === "doc" && typeof link.href === "string" && link.href.trim().length > 0) return true
    if (link.kind === "url" && typeof link.href === "string" && /^https?:\/\//i.test(link.href.trim())) return true
    return false
  })
}

export function isHumanConfirmEligiblePortalItem(
  item: Pick<PublicWorkLedgerItem, "id" | "title" | "status" | "workerName" | "resultLinks" | "isSubagent" | "parentId">,
): boolean {
  if (item.status !== "waiting_human") return false
  if (isSubagentWorkLedgerItem(item)) return false
  return hasClickablePortalEvidenceLink(item.resultLinks)
}

export function effectivePortalStatus(
  item: Pick<PublicWorkLedgerItem, "id" | "title" | "status" | "workerName" | "resultLinks" | "isSubagent" | "parentId">,
): WorkLedgerStatus {
  if (item.status === "waiting_human" && !isHumanConfirmEligiblePortalItem(item)) {
    return "open"
  }
  return item.status
}

export function isProcessingPortalItem(
  item: Pick<PublicWorkLedgerItem, "id" | "title" | "status" | "workerName" | "resultLinks" | "isSubagent" | "parentId">,
): boolean {
  return (effectivePortalStatus(item) === "open" || effectivePortalStatus(item) === "in_progress") && Boolean(item.workerName)
}

function summarizePublicLedgerItems(
  items: PublicWorkLedgerItem[],
  liveThreads?: readonly WorkLiveThread[],
): WorkLedgerSummary {
  const byGroup: Record<string, WorkLedgerGroupSummary> = {}
  const summary: WorkLedgerSummary = {
    total: items.length,
    todoCount: 0,
    waiting: 0,
    open: 0,
    waiting_human: 0,
    escalated_human: 0,
    interrupted: 0,
    review_pending: 0,
    done: 0,
    dropped: 0,
    overdue: 0,
    processing: 0,
    byGroup,
  }
  for (const item of items) {
    const status = effectivePortalStatus(item)
    if (status === "waiting") summary.waiting++
    else if (status === "open") summary.open++
    else if (status === "in_progress") summary.open++
    else if (status === "waiting_human") summary.waiting_human++
    else if (status === "escalated_human") summary.escalated_human++
    else if (status === "interrupted") summary.interrupted++
    else if (status === "review_pending") summary.review_pending++
    else if (status === "done") summary.done++
    else if (status === "dropped") summary.dropped++
    if (!liveThreads && isProcessingPortalItem(item)) summary.processing++
    if (item.isTodo) summary.todoCount++
    if (item.overdue) summary.overdue++
    // Same per-group roll-up as core summarizeWorkLedgerItems so
    // GET /api/portal/ledger always carries summary.byGroup.
    const groupKey = item.group_id?.trim() || item.role?.trim() || "unknown"
    const group = byGroup[groupKey] ?? (byGroup[groupKey] = {
      total: 0,
      inProgress: 0,
      pending: 0,
      interrupted: 0,
      done: 0,
    })
    group.total++
    if (status === "done" || status === "dropped") group.done++
    else if (status === "interrupted") group.interrupted++
    else if (status === "waiting") group.pending++
    else group.inProgress++
  }
  if (liveThreads) {
    summary.processing = liveThreads.length
  }
  return summary
}

function parseStatusFilter(rawStatus: string | undefined): {
  statuses: Set<WorkLedgerStatus>
  includeProcessing: boolean
} | null {
  if (!rawStatus || rawStatus.trim() === "" || rawStatus.trim() === "all") return null
  const tokens = rawStatus
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  if (tokens.length === 0 || tokens.includes("all")) return null
  const allowed = new Set<WorkLedgerStatus>()
  let includeProcessing = false
  for (const t of tokens) {
    if (t === "todo") {
      allowed.add("open")
      allowed.add("in_progress")
      allowed.add("waiting_human")
      allowed.add("interrupted")
      allowed.add("review_pending")
    } else if (t === "processing") {
      includeProcessing = true
    } else if (t === "in_progress") {
      allowed.add("in_progress")
    } else if (
      t === "waiting"
      || t === "open"
      || t === "waiting_human"
      || t === "escalated_human"
      || t === "interrupted"
      || t === "review_pending"
      || t === "done"
      || t === "dropped"
    ) {
      allowed.add(t)
    }
  }
  if (allowed.size === 0 && !includeProcessing) return null
  return { statuses: allowed, includeProcessing }
}

function buildDueBuckets(items: PublicWorkLedgerItem[]): LedgerDueDateBucket[] {
  const byDate = new Map<string, PublicWorkLedgerItem[]>()
  for (const item of items) {
    const dates = item.projectedDates && item.projectedDates.length > 0
      ? item.projectedDates
      : item.dueDate
        ? [item.dueDate]
        : []
    for (const d of dates) {
      const list = byDate.get(d)
      if (list) list.push(item)
      else byDate.set(d, [item])
    }
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, bucketItems]) => ({
      date,
      overdueCount: bucketItems.filter((i) => i.overdue).length,
      todoCount: bucketItems.filter((i) => i.isTodo).length,
      totalCount: bucketItems.length,
      items: bucketItems,
    }))
}

export async function queryPortalWorkLedger(
  adkRoot: string,
  options: {
    folderCtx?: FolderCheckContext
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>
    now?: number
    query?: LedgerQueryParams
    includePrivateHumanActionDetails?: boolean
  } = {},
): Promise<LedgerApiResponse> {
  const nowMs = options.now ?? Date.now()
  const rawEnv = options.env ?? process.env
  const env = inferTenantSlugFromRoot(adkRoot)
    ? {
        ...rawEnv,
        NAIA_WORK_LEDGER_CONFIG: undefined,
        NAIA_WORK_LEDGER_ROOT: undefined,
        NAIA_WORK_LEDGER_DIR: undefined,
      }
    : rawEnv
  const q = options.query ?? {}
  const view: "board" | "due" = q.view === "due" ? "due" : "board"
  const timezone = resolveTimeZone(q.tz)
  const observedAt = new Date(nowMs).toISOString()
  const todayDate = formatDateInTimeZone(nowMs, timezone) ?? observedAt.slice(0, 10)

  const loaded = await loadWorkLedgers(adkRoot, { env, now: nowMs })
  const decisionPrivateCards = new Map<string, Record<string, unknown>>()
  if (options.includePrivateHumanActionDetails && loaded.dir) {
    for (const role of loaded.roles) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(loaded.dir, `${role}.json`), "utf8"))
        for (const card of Array.isArray(raw.items) ? raw.items : []) {
          if (card && typeof card.id === "string") decisionPrivateCards.set(`${role}:${card.id}`, card)
        }
      } catch { /* unreadable cards are already represented by loader warnings */ }
    }
  }
  if (!loaded.configured) {
    return {
      configured: false,
      available: false,
      view,
      observedAt,
      todayDate,
      timezone,
      roles: [],
      summary: loaded.summary,
      filteredSummary: loaded.summary,
      maxSubagents: loaded.maxSubagents,
      activeSubagents: null,
      systemdProbeOk: null,
      liveThreads: [],
      workerUnits: [],
      hostStats: null,
      subscription: null,
      thresholds: { cpuPct: null, ramPct: null, diskPct: null, subPct: null, staleAfterSec: null },
      ...(view === "due" ? { dates: [] } : {}),
      items: [],
      warnings: [],
    }
  }

  const { resolvedSources } = getSourcesAndBoard(adkRoot, options.folderCtx)
  const sourceEntries = [...resolvedSources.values()].map((source) => {
    let realBase = path.resolve(source.baseDir)
    try {
      if (fs.existsSync(source.baseDir)) realBase = fs.realpathSync.native(source.baseDir)
    } catch {
      // keep resolved path
    }
    return { source, realBase }
  })
  const shortLinks = readShortLinkMap(adkRoot, env)

  const includeHistory = q.includeHistory === "1" || q.includeHistory === "true"
  let projectionRange: { from: string; to: string } | null = null
  if (typeof q.from === "string" && q.from.trim() && typeof q.to === "string" && q.to.trim()) {
    projectionRange = clampRecurrenceDateRange(q.from.trim(), q.to.trim())
  } else if (view === "due") {
    // Default to current month window when view=due omits from/to
    const [yStr, mStr] = todayDate.split("-")
    const y = Number(yStr) || new Date(nowMs).getUTCFullYear()
    const m = Number(mStr) || (new Date(nowMs).getUTCMonth() + 1)
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
    const fromDefault = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-01`
    const toDefault = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`
    projectionRange = clampRecurrenceDateRange(fromDefault, toDefault)
  }

  const allPublicItems = sortWorkLedgerItems(loaded.items).map((item) => {
    const links = resolveResultLinks(
      item.rawResults,
      adkRoot,
      loaded.root,
      sourceEntries,
      resolvedSources,
      shortLinks,
    )
    return toPublicItem(item, timezone, links, { includeHistory, range: projectionRange })
  })
  const privateCards = new Map<string, Record<string, unknown>>()
  if (loaded.dir) {
    for (const role of loaded.roles) {
      try {
        const content = fs.readFileSync(path.join(loaded.dir, `${role}.json`), "utf8")
        if (Buffer.byteLength(content, "utf8") > 8 * 1024 * 1024) continue
        const ledger = JSON.parse(content)
        for (const card of Array.isArray(ledger.items) ? ledger.items : []) {
          if (card && typeof card.id === "string") privateCards.set(`${role}:${card.id}`, card)
        }
      } catch { /* loader has already reported unreadable ledgers */ }
    }
  }
  const persistedStatuses = new Map<string, WorkLedgerStatus>()
  for (const [key, card] of privateCards) {
    if (typeof card.status === "string") persistedStatuses.set(key, card.status as WorkLedgerStatus)
  }
  const privateSourceById = new Map(loaded.items.map((item) => [`${item.role}:${item.id}`, { channel: item.channel, msgId: item.msgId }]))
  const roleGuildIds = new Map<string, string>()
  if (loaded.dir) {
    try {
      const configPath = env.NAIA_WORK_LEDGER_CONFIG
        ? (path.isAbsolute(env.NAIA_WORK_LEDGER_CONFIG) ? env.NAIA_WORK_LEDGER_CONFIG : path.resolve(adkRoot, env.NAIA_WORK_LEDGER_CONFIG))
        : path.join(adkRoot, "config/work-ledger.json")
      const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
      for (const role of cfg.roles ?? []) {
        if (typeof role.role === "string") roleGuildIds.set(role.role, role.guild_id ?? cfg.provider?.guild_id ?? env.NAIA_DISCORD_GUILD_ID ?? "")
      }
    } catch { /* roles without a readable guild configuration omit source URLs */ }
  }
  for (const item of allPublicItems) {
    const card = privateCards.get(`${item.role}:${item.id}`)
    const worker = card?.worker && typeof card.worker === "object" ? card.worker as Record<string, unknown> : {}
    const workerName = typeof worker.name === "string" ? worker.name : null
    if (item.status === "waiting_human" && (item.isSubagent || workerName || item.parentId)) item.status = "open"
    if (item.status === "waiting_human" && !item.resultLinks.some((link) => link.kind === "doc" && link.href || link.kind === "url" && /^https?:\/\//i.test(link.href ?? ""))) item.status = "open"
  }

  const roleFilter = typeof q.role === "string" && q.role.trim() ? q.role.trim() : null
  const statusCriterion = parseStatusFilter(q.status)
  const explicitStatusTokens = typeof q.status === "string" ? q.status.split(",").map((token: string) => token.trim()) : []
  const overdueOnly = q.overdue === "1" || q.overdue === "true"
  const docSourceFilter = typeof q.source === "string" && q.source.trim() ? q.source.trim() : null
  const docPathFilter = typeof q.path === "string" && q.path.trim() ? normalizeDocRelPath(q.path.trim()) : null
  const includeClosed = q.includeClosed === "1" || q.includeClosed === "true"
  const parsedClosedLimit = Number.parseInt(q.closedLimit ?? "50", 10)
  const closedLimit = Number.isFinite(parsedClosedLimit) ? Math.max(1, Math.min(200, parsedClosedLimit)) : 50
  const scopeFilter = typeof q.scheduleScope === "string" && q.scheduleScope.trim() ? q.scheduleScope.trim().toLowerCase() : null
  const typeFilter = typeof q.scheduleType === "string" && q.scheduleType.trim() ? q.scheduleType.trim().toLowerCase() : null

  const filteredPredicate = (item: PublicWorkLedgerItem) => {
    if (roleFilter && item.role !== roleFilter) return false
    if (scopeFilter && scopeFilter !== "all" && item.scheduleScope !== scopeFilter) return false
    if (typeFilter && typeFilter !== "all" && item.scheduleType !== typeFilter) return false
    if (statusCriterion) {
      const effectiveStatus = effectivePortalStatus(item)
      const requestedInProgress = statusCriterion.statuses.has("in_progress")
      const persistedStatus = persistedStatuses.get(`${item.role}:${item.id}`)
      const matchesRawInProgress = requestedInProgress && persistedStatus === "in_progress"
      const matchesStatus = matchesRawInProgress || (statusCriterion.statuses.size > 0 && statusCriterion.statuses.has(effectiveStatus))
      const matchesProcessing =
        statusCriterion.includeProcessing
        && (isProcessingPortalItem(item) || (effectiveStatus === "open" && Boolean(item.activeWorkerName)))
      if (!matchesStatus && !matchesProcessing) return false
    }
    if (overdueOnly && !item.overdue) return false
    if (docSourceFilter && docPathFilter) {
      const hasMatch = item.resultLinks.some(
        (link) => link.source === docSourceFilter && link.path === docPathFilter,
      )
      if (!hasMatch) return false
    } else if (docSourceFilter || docPathFilter) {
      return false
    }
    return true
  }
  const safeRoles = loaded.roles.filter((role) => !isReservedLedgerStem(role))
  const safePublicItems = allPublicItems.filter((item) => !isReservedLedgerStem(item.role))
  const activeItems = safePublicItems.filter((item) => !isPortalClosedStatus(item.status) && filteredPredicate(item))
  const closedItems = includeClosed
    ? safePublicItems.filter((item) => isPortalClosedStatus(item.status) && filteredPredicate(item)).slice(0, closedLimit)
    : []
  const filteredItems = [...activeItems, ...closedItems]

  const filteredLiveThreads = roleFilter
    ? loaded.liveThreads.filter((t) => t.role === roleFilter)
    : loaded.liveThreads

  // Keep summary and filteredSummary accurate on public items + liveThreads.
  const summary = summarizePublicLedgerItems(safePublicItems, loaded.liveThreads)
  const filteredSummary = summarizePublicLedgerItems(filteredItems, filteredLiveThreads)

  return {
    configured: loaded.configured,
    available: loaded.available,
    view,
    observedAt,
    todayDate,
    timezone,
    // Role discovery is file based. Keep this final projection guard here as
    // well so snapshot JSON can never be promoted into a role card.
    roles: safeRoles,
    summary,
    filteredSummary,
    maxSubagents: loaded.maxSubagents,
    activeSubagents: loaded.activeSubagents,
    systemdProbeOk: loaded.systemdProbeOk,
    liveThreads: filteredLiveThreads,
    workerUnits: loaded.workerUnits,
    hostStats: loaded.hostStats,
    subscription: loaded.subscription,
    ...(loaded.subscriptions?.length ? { subscriptions: loaded.subscriptions } : {}),
    thresholds: loaded.thresholds,
    ...(view === "due" ? { dates: buildDueBuckets(filteredItems) } : {}),
    items: filteredItems.map((item) => {
      // Use the canonical privacy projection on every public read. Reattach
      // only server-derived display/scheduling fields after projection.
      const sourceItem = loaded.items.find((candidate) => candidate.id === item.id && candidate.role === item.role)!
      const projected = projectPublicLedgerItem(sourceItem)
      const card = privateCards.get(`${item.role}:${item.id}`)
      const worker = card?.worker && typeof card.worker === "object" ? card.worker as Record<string, unknown> : {}
      const effectiveStatus = item.status === "waiting_human" && (item.isSubagent || worker.name || item.parentId || !hasClickablePortalEvidenceLink(item.resultLinks)) ? "open" : item.status
      return {
        ...projected,
        // Human decisions are an authenticated action surface. Keep the
        // dedicated action prompt there while the general ledger read stays
        // on the privacy allowlist.
        status: effectiveStatus,
        // Portal users do not need raw channel IDs or DM URLs. The normalized
        // projector is still the common field allowlist, with these sensitive
        // routing values explicitly blanked at this public boundary.
        channel: "",
        sourceUrl: null,
        msgId: "",
        quote: "",
        note: "",
        group_id: projected.group_id ?? null,
        dueDate: item.dueDate,
        isTodo: item.isTodo,
        resultLinks: item.resultLinks,
        hasDrive: item.hasDrive,
        scheduleType: item.scheduleType,
        scheduleScope: item.scheduleScope,
        recurrence: item.recurrence,
        nextRunAt: item.nextRunAt,
        lastRunAt: item.lastRunAt,
        runCount: item.runCount,
        runHistory: item.runHistory.map((entry) => ({
          runId: entry.runId, startedAt: entry.startedAt, finishedAt: entry.finishedAt, status: entry.status,
          ...(entry.resultLinks ? { resultLinks: entry.resultLinks } : {}),
        })),
        ...(item.regularScheduleId ? { regularScheduleId: item.regularScheduleId } : {}),
        ...(item.projectedDates ? { projectedDates: item.projectedDates } : {}),
        ...(item.isSubagent ? { isSubagent: true } : {}),
        ...(item.parentId ? { parentId: item.parentId } : {}),
        ...(item.status !== projected.status ? { status: item.status } : {}),
        ...(item.interruptedReason ? { interruptedReason: item.interruptedReason } : {}),
        ...(item.checkpointStep ? { checkpointStep: item.checkpointStep } : {}),
        ...(item.checkpointUpdatedAt ? { checkpointUpdatedAt: item.checkpointUpdatedAt } : {}),
        ...(item.leaseExpiresAt !== undefined ? { leaseExpiresAt: item.leaseExpiresAt } : {}),
      } as unknown as PublicWorkLedgerItem
    }).map((item) => {
      // The core privacy projection keeps the role's worker label; the portal
      // endpoint omits that identity to avoid exposing local worker names.
      const { workerName: _workerName, ...publicItem } = item
      return publicItem as PublicWorkLedgerItem
    }),
    ...(options.includePrivateHumanActionDetails
      ? {
          privateDecisionDetails: Object.fromEntries(
            [...decisionPrivateCards.entries()].map(([key, card]) => {
              const from = card.from && typeof card.from === "object" ? card.from as Record<string, unknown> : {}
              return [key, {
                note: typeof card.note === "string" ? card.note : "",
                quote: typeof from.quote === "string" ? from.quote : "",
                humanAction: typeof (card.humanAction ?? card.human_action ?? card.approval_reason) === "string"
                  ? String(card.humanAction ?? card.human_action ?? card.approval_reason)
                  : "",
              }]
            }),
          ),
        }
      : {}),
    warnings: loaded.warnings,
  }
}

function isPortalClosedStatus(status: WorkLedgerStatus): boolean {
  return status === "done" || status === "dropped"
}

/**
 * At-least-once outbox repair for card wake events. It only reads the configured
 * ledger directory and configured spool directory; it never follows wake files
 * into role home directories.
 */
export class WorkWakeOutboxSweeper {
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private readonly inflight = new Set<string>()

  constructor(
    private readonly ledgerDir: string,
    private readonly spoolDir: string,
    private readonly intervalMs = 15_000,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => { void this.sweep().catch(() => undefined) }, this.intervalMs)
    this.timer.unref?.()
    void this.sweep().catch(() => undefined)
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  async sweep(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const ledgerDir = fs.realpathSync.native(this.ledgerDir)
      const spoolDir = path.resolve(this.spoolDir)
      const configuredLedgerDir = path.resolve(this.ledgerDir)
      if (ledgerDir !== configuredLedgerDir) return
      const parentDir = path.dirname(ledgerDir)
      fs.mkdirSync(spoolDir, { recursive: true })
      const realSpoolDir = fs.realpathSync.native(spoolDir)
      if (realSpoolDir !== parentDir && !realSpoolDir.startsWith(`${parentDir}${path.sep}`)) {
        return
      }
      for (const entry of fs.readdirSync(ledgerDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue
        const stem = entry.name.slice(0, -5)
        if (isReservedLedgerStem(stem)) continue
        const ledgerPath = path.resolve(ledgerDir, entry.name)
        if (path.dirname(ledgerPath) !== ledgerDir) continue
        await withLock(ledgerPath, async () => {
          let ledger: any
          try { ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8")) } catch { return }
          if (!ledger || !Array.isArray(ledger.items)) return
          let changed = false
          for (const card of ledger.items) {
            const pending = card?.wake_pending
            if (!pending || typeof pending !== "object" || pending.role !== stem || typeof pending.event_key !== "string" || typeof pending.spool_file !== "string") continue
            const spoolPath = path.join(realSpoolDir, pending.spool_file)
            if (path.dirname(spoolPath) !== realSpoolDir || !/^\d{17}-work-[0-9a-f]{16}-route-[a-z0-9_-]+\.json$/.test(pending.spool_file)) continue
            let spoolExists = false
            try {
              const stat = fs.lstatSync(spoolPath)
              if (stat.isSymbolicLink() || !stat.isFile()) continue
              const realSpoolPath = fs.realpathSync.native(spoolPath)
              if (path.dirname(realSpoolPath) !== realSpoolDir) continue
              spoolExists = true
            } catch (err: any) {
              if (err?.code !== "ENOENT") throw err
            }
            if (isWorkEventTerminal(card, pending.event_key, this.now())) {
              delete card.wake_pending
              if (spoolExists) {
                try { fs.unlinkSync(spoolPath) } catch (err: any) { if (err?.code !== "ENOENT") throw err }
              }
              changed = true
              continue
            }
            const spoolKey = `${stem}:${pending.event_key}`
            if (!this.inflight.has(spoolKey) && !spoolExists) {
              const title = typeof card.title === "string" ? card.title : ""
              const envelope = {
                v: 1,
                role: stem,
                file: pending.spool_file.replace(/\.json$/, ".md"),
                body: `[WORK] ${stem} card=${card.id} event=${pending.event_key}\n${title}`,
                card_id: card.id,
                event_key: pending.event_key,
                created_at: pending.created_at,
              }
              this.inflight.add(spoolKey)
              try { await atomicJson(spoolPath, envelope) } finally { this.inflight.delete(spoolKey) }
            }
          }
          for (const spoolEntry of fs.readdirSync(realSpoolDir, { withFileTypes: true })) {
            if (!spoolEntry.isFile() || !/^[a-z0-9_-]+$/.test(stem) || !new RegExp(`^\\d{17}-work-[0-9a-f]{16}-route-${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.json$`).test(spoolEntry.name)) continue
            const spoolPath = path.join(realSpoolDir, spoolEntry.name)
            const stillPending = ledger.items.some((card: any) => {
              const pending = card?.wake_pending
              return pending?.spool_file === spoolEntry.name && !isWorkEventTerminal(card, pending.event_key, this.now())
            })
            if (!stillPending) {
              try { fs.unlinkSync(spoolPath) } catch (err: any) { if (err?.code !== "ENOENT") throw err }
            }
          }
          if (changed) await atomicJson(ledgerPath, ledger)
        }, { timeoutSec: 5 })
      }
    } finally {
      this.running = false
    }
  }
}

export function isLedgerRequestAllowed(headers: Record<string, string | string[] | undefined>, trust?: { trusted?: boolean } | null): boolean {
  const secFetchSite = headers["sec-fetch-site"]
  if (typeof secFetchSite === "string" && secFetchSite.toLowerCase() === "cross-site") {
    return false
  }
  return trust?.trusted === true
}
