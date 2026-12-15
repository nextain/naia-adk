#!/usr/bin/env node
/**
 * OSS-clean runtime status collector for naia-adk / Naia-team work ledgers.
 *
 * Discovers active systemd worker units, enriches them with `.launch/meta.json`
 * metadata from `--work-root`, collects host CPU/RAM/disk metrics and AI
 * subscription quota (auto-detecting `agy usage` or running `--provider-cmd`),
 * and atomically writes `runtime-status.json`.
 */

import crypto from "node:crypto"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const WORKER_UNIT_STEM_RE = /^(?:naia-pipeline-[wq]-|adk-worker-|[wq]-).+/
const VALID_ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const VALID_UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const MAX_SAFE_MEM_BYTES = Number.MAX_SAFE_INTEGER

export const DEFAULT_THRESHOLDS = Object.freeze({
  cpu_pct: 80,
  ram_pct: 85,
  disk_pct: 90,
  sub_pct: 85,
  stale_after_sec: 600,
})

function round1(value) {
  return Math.round(value * 10) / 10
}

function clampPct(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null
  if (value < 0 || value > 100) return null
  return round1(value)
}

function cleanString(value, maxLen = 300) {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen) return null
  return trimmed
}

/**
 * Strip `.service` / `.scope` suffix from a systemd unit name.
 */
export function stripUnitSuffix(unit) {
  return String(unit ?? "").replace(/\.(?:service|scope)$/i, "")
}

/**
 * Compute canonical deduplication slot key so paired units like
 * `naia-pipeline-w-foo.service` and `w-foo.service` (or `.scope`)
 * collapse into a single active subagent slot (`w-foo`).
 */
export function canonicalWorkerSlot(unit) {
  const stem = stripUnitSuffix(unit)
  if (stem.startsWith("naia-pipeline-")) {
    return stem.slice("naia-pipeline-".length)
  }
  if (stem.startsWith("adk-worker-")) {
    return stem.slice("adk-worker-".length)
  }
  return stem
}

/**
 * Extract candidate slug names for `.launch/meta.json` lookup under `workRoot`.
 */
export function workerSlugCandidates(unit) {
  const stem = stripUnitSuffix(unit)
  const slot = canonicalWorkerSlot(unit)
  const candidates = []
  const push = (val) => {
    if (val && !candidates.includes(val)) candidates.push(val)
  }
  if (/^[wq]-/.test(slot)) {
    push(slot.slice(2))
  }
  push(slot)
  push(stem)
  return candidates
}

/**
 * Infer a fallback role name from a worker unit name when `.launch/meta.json`
 * does not specify `owner_role` / `role`.
 */
export function inferRoleFromUnit(unit) {
  const slot = canonicalWorkerSlot(unit)
  const withoutPrefix = /^[wq]-/.test(slot) ? slot.slice(2) : slot
  const firstToken = withoutPrefix.split("-")[0] ?? ""
  if (firstToken && VALID_ROLE_RE.test(firstToken)) {
    return firstToken
  }
  return "worker"
}

/**
 * Parse `systemctl list-units --type=service,scope --state=running --no-legend --no-pager --plain`
 * stdout and return active/running worker unit names.
 */
export function parseSystemctlUnits(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) return []
  const seen = new Set()
  const units = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.replace(/^[●*\s]+/, "").trim()
    if (!line) continue
    const cols = line.split(/\s+/)
    const unit = cols[0]
    if (!unit) continue
    if (cols.length >= 4) {
      const active = cols[2]
      const sub = cols[3]
      if (active !== "active" || (sub !== "running" && sub !== "activating")) continue
    }
    const stem = stripUnitSuffix(unit)
    if (!WORKER_UNIT_STEM_RE.test(stem)) continue
    if (!VALID_UNIT_RE.test(unit)) continue
    if (seen.has(unit)) continue
    seen.add(unit)
    units.push(unit)
  }
  return units.sort((a, b) => a.localeCompare(b))
}

/**
 * Parse a systemd timestamp (e.g. `Tue 2026-12-15 01:30:00 UTC` or ISO string)
 * into an ISO-8601 string, or null if invalid/unset.
 */
function parseSystemdTimestamp(raw) {
  const text = cleanString(raw, 120)
  if (!text || text === "n/a" || text === "0") return null
  // Strip optional leading weekday (e.g. "Tue ")
  const normalized = text.replace(/^[A-Za-z]{3}\s+/, "")
  const direct = Date.parse(normalized)
  if (Number.isFinite(direct)) return new Date(direct).toISOString()
  // Handle "YYYY-MM-DD HH:MM:SS UTC"
  const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\s+UTC)?$/i.exec(normalized)
  if (m) {
    const parsed = Date.parse(`${m[1]}T${m[2]}Z`)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return null
}

/**
 * Parse `systemctl show --property=Id,Description,ExecMainStartTimestamp,MemoryCurrent,MainPID`
 * output into a list of property records, regardless of property order.
 */
export function parseSystemctlShowBlocks(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) return []
  const blocks = []
  let current = {}
  const flush = () => {
    if (Object.keys(current).length > 0) {
      blocks.push(current)
      current = {}
    }
  }

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line.trim()) {
      flush()
      continue
    }
    const eqIdx = line.indexOf("=")
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    const val = line.slice(eqIdx + 1).trim()
    // If a repeated `Id=` appears without a blank separator, start a new block.
    if (key === "Id" && current.Id !== undefined) {
      flush()
    }
    current[key] = val
  }
  flush()

  return blocks
    .filter((b) => typeof b.Id === "string" && b.Id.trim().length > 0)
    .map((b) => {
      const memRaw = b.MemoryCurrent
      let memMb = null
      if (memRaw && /^\d+$/.test(memRaw)) {
        const bytes = Number(memRaw)
        if (Number.isFinite(bytes) && bytes >= 0 && bytes < MAX_SAFE_MEM_BYTES && memRaw !== "18446744073709551615") {
          memMb = round1(bytes / (1024 * 1024))
        }
      }
      const pidRaw = b.MainPID
      let mainPid = null
      if (pidRaw && /^\d+$/.test(pidRaw)) {
        const pid = Number(pidRaw)
        if (Number.isInteger(pid) && pid > 0) mainPid = pid
      }
      return {
        id: b.Id.trim(),
        description: cleanString(b.Description, 300),
        startedAt: parseSystemdTimestamp(b.ExecMainStartTimestamp),
        memMb,
        mainPid,
      }
    })
}

function cleanIso(value) {
  const text = cleanString(value, 120)
  if (!text) return null
  if (Number.isFinite(Date.parse(text))) return text
  const embedded = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/.exec(text)
  if (embedded && Number.isFinite(Date.parse(embedded[0]))) return embedded[0]
  return null
}

/**
 * Map an `agy usage` model group label (e.g. "Gemini Models", "Claude and GPT models")
 * to a canonical provider identifier.
 */
export function agyModelGroupToProvider(modelGroup) {
  const label = cleanString(modelGroup, 120) ?? ""
  if (/\bgemini\b/i.test(label)) return "agy-gemini"
  if (/\bclaude\b/i.test(label)) return "agy-claude"
  if (/\bgpt\b|\bopenai\b|\bcodex\b/i.test(label)) return "agy-gpt"
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug ? `agy-${slug}` : "agy-unknown"
}

/**
 * Read optional `tier-profile.json` (`tiers["3"]`) and infer the preferred
 * primary subscription provider (defaulting to null -> `"agy-gemini"` when `agy` is active).
 */
export function resolvePrimaryProviderFromTierProfile(tierProfilePath) {
  if (!tierProfilePath) return null
  try {
    const raw = JSON.parse(fs.readFileSync(tierProfilePath, "utf8"))
    const tier3 = raw?.tiers?.["3"]
    if (!tier3 || typeof tier3 !== "object") return null
    const candidates = Array.isArray(tier3.candidates) ? tier3.candidates : []
    if (candidates.length === 0) return null

    const byId = new Map()
    for (const c of candidates) {
      if (c && typeof c === "object" && typeof c.id === "string" && c.id.trim()) {
        byId.set(c.id.trim(), c)
      }
    }

    let primaryCandidate = null
    const chain = Array.isArray(tier3.fallback?.chain) ? tier3.fallback.chain : []
    for (const id of chain) {
      if (typeof id === "string" && byId.has(id.trim())) {
        primaryCandidate = byId.get(id.trim())
        break
      }
    }
    if (!primaryCandidate && tier3.role_preferences && typeof tier3.role_preferences === "object") {
      for (const id of Object.values(tier3.role_preferences)) {
        if (typeof id === "string" && byId.has(id.trim())) {
          primaryCandidate = byId.get(id.trim())
          break
        }
      }
    }
    if (!primaryCandidate) primaryCandidate = candidates[0]
    if (!primaryCandidate || typeof primaryCandidate !== "object") return null

    const cli = String(primaryCandidate.cli ?? "").trim().toLowerCase()
    const family = String(primaryCandidate.family ?? "").trim().toLowerCase()
    const model = String(primaryCandidate.model ?? "").trim().toLowerCase()
    const id = String(primaryCandidate.id ?? "").trim().toLowerCase()

    if (cli === "agy" || id.startsWith("agy-")) {
      if (family === "claude" || /claude|opus|sonnet|haiku/.test(model) || /claude|opus|sonnet|haiku/.test(id)) {
        return "agy-claude"
      }
      if (family === "gpt" || /\bgpt\b|^o[134]-/.test(model)) {
        return "agy-claude"
      }
      return "agy-gemini"
    }
    if (cli) return cli
    return null
  } catch {
    return null
  }
}

/**
 * Pick the primary subscription entry from a `subscriptions[]` array using an
 * optional preferred provider (defaulting to `"agy-gemini"` / `Gemini Models`).
 */
export function selectPrimarySubscription(subscriptions, primaryProvider = null) {
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) return null
  const preferred = cleanString(primaryProvider, 64)?.toLowerCase() ?? "agy-gemini"

  const matchesPreferred = (entry) => {
    const prov = String(entry?.provider ?? "").toLowerCase()
    const group = String(entry?.model_group ?? "").toLowerCase()
    if (prov === preferred) return true
    if (preferred === "agy-gemini" && group.includes("gemini")) return true
    if (preferred === "agy-claude" && group.includes("claude")) return true
    if (preferred === "agy-gpt" && (group.includes("gpt") || prov === "agy-claude")) return true
    return false
  }

  const chosen =
    subscriptions.find((e) => !e.stale && matchesPreferred(e))
    ?? subscriptions.find((e) => matchesPreferred(e))
    ?? subscriptions.find((e) => !e.stale && String(e?.provider ?? "").toLowerCase() === "agy-gemini")
    ?? subscriptions.find((e) => !e.stale)
    ?? subscriptions[0]

  return {
    provider: chosen.provider,
    muse_window_pct: chosen.window_used_pct ?? null,
    muse_weekly_pct: chosen.weekly_used_pct ?? null,
    remaining_window_pct: chosen.remaining_window_pct ?? null,
    remaining_weekly_pct: chosen.remaining_weekly_pct ?? null,
    window_reset_at: chosen.window_reset_at ?? null,
    weekly_reset_at: chosen.weekly_reset_at ?? null,
    stale: Boolean(chosen.stale),
    reason: chosen.reason ?? null,
    observed_at: chosen.observed_at ?? null,
  }
}

/**
 * Parse `agy usage` TSV/whitespace output into canonical subscription telemetry
 * across all model groups, including optional 4th-column ISO reset timestamps.
 *
 * Example lines:
 *   Gemini Models\tWeekly Limit Remaining\t63%\t2026-12-22T00:00:00Z
 *   Gemini Models\tFive Hour Limit Remaining\t91%\t2026-12-15T07:00:00Z
 *   Claude and GPT models\tWeekly Limit Remaining\t80%\t2026-12-22T00:00:00Z
 *   Claude and GPT models\tFive Hour Limit Remaining\t95%\t2026-12-15T06:00:00Z
 */
export function parseAgyUsageOutput(stdout, nowIso = new Date().toISOString(), options = {}) {
  const primaryProvider = options?.primaryProvider ?? null
  if (typeof stdout !== "string" || !stdout.trim()) {
    return {
      provider: primaryProvider || "agy-gemini",
      muse_window_pct: null,
      muse_weekly_pct: null,
      remaining_window_pct: null,
      remaining_weekly_pct: null,
      window_reset_at: null,
      weekly_reset_at: null,
      stale: true,
      reason: "empty_output",
      observed_at: nowIso,
      subscriptions: [],
    }
  }

  const groups = new Map()
  const getOrCreateGroup = (groupLabel) => {
    const key = groupLabel.toLowerCase()
    let entry = groups.get(key)
    if (!entry) {
      entry = {
        provider: agyModelGroupToProvider(groupLabel),
        model_group: groupLabel,
        remaining_window_pct: null,
        remaining_weekly_pct: null,
        window_reset_at: null,
        weekly_reset_at: null,
      }
      groups.set(key, entry)
    }
    return entry
  }

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    let groupLabel = null
    let quotaText = line
    let pctSource = line
    let resetAt = null

    if (line.includes("\t")) {
      const cols = line.split("\t").map((c) => c.trim())
      if (cols.length >= 3) {
        groupLabel = cleanString(cols[0], 120)
        quotaText = cols[1]
        pctSource = cols[2]
        resetAt = cols.length >= 4 ? cleanIso(cols[3]) : null
      }
    }

    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(pctSource)
    if (!pctMatch) continue
    const rem = clampPct(Number(pctMatch[1]))
    if (rem === null) continue

    const isWeekly = /weekly\s+limit\s+remaining/i.test(quotaText)
    const isWindow = /(?:five\s*hour|5\s*h(?:our)?|window)\s+limit\s+remaining/i.test(quotaText)
    if (!isWeekly && !isWindow) continue

    if (!groupLabel) {
      groupLabel = /^gemini\b/i.test(line)
        ? "Gemini Models"
        : /^claude\b/i.test(line)
          ? "Claude and GPT models"
          : "Unknown Models"
    }

    const entry = getOrCreateGroup(groupLabel)
    if (isWeekly) {
      entry.remaining_weekly_pct = rem
      if (resetAt !== null) entry.weekly_reset_at = resetAt
    } else if (isWindow) {
      entry.remaining_window_pct = rem
      if (resetAt !== null) entry.window_reset_at = resetAt
    }
  }

  const subscriptions = [...groups.values()]
    .filter((g) => g.remaining_window_pct !== null || g.remaining_weekly_pct !== null)
    .map((g) => ({
      provider: g.provider,
      model_group: g.model_group,
      window_used_pct: g.remaining_window_pct !== null ? round1(100 - g.remaining_window_pct) : null,
      weekly_used_pct: g.remaining_weekly_pct !== null ? round1(100 - g.remaining_weekly_pct) : null,
      remaining_window_pct: g.remaining_window_pct,
      remaining_weekly_pct: g.remaining_weekly_pct,
      window_reset_at: g.window_reset_at,
      weekly_reset_at: g.weekly_reset_at,
      stale: false,
      reason: null,
      observed_at: nowIso,
    }))

  if (subscriptions.length === 0) {
    return {
      provider: primaryProvider || "agy-gemini",
      muse_window_pct: null,
      muse_weekly_pct: null,
      remaining_window_pct: null,
      remaining_weekly_pct: null,
      window_reset_at: null,
      weekly_reset_at: null,
      stale: true,
      reason: "parse_failed",
      observed_at: nowIso,
      subscriptions: [],
    }
  }

  const primary = selectPrimarySubscription(subscriptions, primaryProvider)
  return {
    ...primary,
    subscriptions,
  }
}

const SAFE_SLUG_RE = /^[A-Za-z0-9._-]+$/
const MAX_LAUNCH_META_BYTES = 256 * 1024

/**
 * Load `.launch/meta.json` for a worker unit from `workRoot`, if present.
 * Refuses path traversal, symlinks along the path, and oversized files.
 */
export function readWorkerLaunchMeta(workRoot, unit) {
  if (!workRoot) return null
  let realWorkRoot
  try {
    realWorkRoot = fs.realpathSync(workRoot)
  } catch {
    return null
  }
  const rootPrefix = realWorkRoot.endsWith(path.sep) ? realWorkRoot : `${realWorkRoot}${path.sep}`
  for (const slug of workerSlugCandidates(unit)) {
    if (!slug || slug === "." || slug === ".." || !SAFE_SLUG_RE.test(slug)) continue
    const slugDir = path.join(realWorkRoot, slug)
    const launchDir = path.join(slugDir, ".launch")
    const metaPath = path.join(launchDir, "meta.json")
    try {
      const slugStat = fs.lstatSync(slugDir)
      if (slugStat.isSymbolicLink() || !slugStat.isDirectory()) continue
      const launchStat = fs.lstatSync(launchDir)
      if (launchStat.isSymbolicLink() || !launchStat.isDirectory()) continue
      const metaStat = fs.lstatSync(metaPath)
      if (metaStat.isSymbolicLink() || !metaStat.isFile() || metaStat.size > MAX_LAUNCH_META_BYTES) continue
      const realMeta = fs.realpathSync(metaPath)
      if (!realMeta.startsWith(rootPrefix)) continue
      const parsed = JSON.parse(fs.readFileSync(realMeta, "utf8"))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed
      }
    } catch {
      // Ignore unreadable/invalid/missing meta.json
    }
  }
  return null
}

function unitPriority(unit) {
  const stem = stripUnitSuffix(unit)
  if (stem.startsWith("naia-pipeline-")) return 3
  if (stem.startsWith("adk-worker-")) return 2
  return 1
}

/**
 * Build the canonical `runtime-status.json` payload.
 */
export function buildRuntimeStatusPayload({
  units = [],
  showBlocks = [],
  workRoot = null,
  maxSubagents = 8,
  host = null,
  subscription = null,
  subscriptions = null,
  teamSlug = null,
  thresholds = DEFAULT_THRESHOLDS,
  systemdProbeOk = true,
  nowIso = new Date().toISOString(),
} = {}) {
  const showById = new Map()
  for (const block of showBlocks) {
    if (block && typeof block.id === "string") {
      showById.set(block.id, block)
    }
  }

  // Deduplicate by canonical slot key (e.g. `naia-pipeline-w-foo.service` and `w-foo.service` -> slot `w-foo`).
  const bySlot = new Map()
  for (const unit of units) {
    const slot = canonicalWorkerSlot(unit)
    const existing = bySlot.get(slot)
    if (!existing || unitPriority(unit) > unitPriority(existing)) {
      bySlot.set(slot, unit)
    }
  }

  const workerUnits = []
  const activeDetail = []

  const dedupedUnits = [...bySlot.entries()]
    .sort((a, b) => a[1].localeCompare(b[1]))

  for (const [slot, unit] of dedupedUnits) {
    const info = showById.get(unit) ?? showById.get(stripUnitSuffix(unit)) ?? null
    const meta = readWorkerLaunchMeta(workRoot, unit)
    const rawRole = cleanString(meta?.owner_role ?? meta?.role, 64)
    const role = rawRole && VALID_ROLE_RE.test(rawRole) ? rawRole : inferRoleFromUnit(unit)
    const stage = cleanString(meta?.stage, 64)
    const title = cleanString(meta?.title, 300) ?? info?.description ?? unit
    const docUrl = cleanString(meta?.doc_url ?? meta?.docUrl, 500)
    const originUrl = cleanString(meta?.origin_url ?? meta?.originUrl, 500)
    const cardId = cleanString(meta?.card_id ?? meta?.cardId, 300)
    const parentCardId = cleanString(meta?.parent_card_id ?? meta?.parentCardId, 300)
    const startedAt = info?.startedAt ?? cleanString(meta?.started_at, 64)
    const memMb = info?.memMb ?? null
    const mainPid = info?.mainPid ?? null

    workerUnits.push({
      unit,
      role,
      owner_role: role,
      description: info?.description ?? title,
      title,
      stage,
      doc_url: docUrl,
      origin_url: originUrl,
      card_id: cardId,
      parent_card_id: parentCardId,
      started_at: startedAt,
      cpu_pct: null,
      mem_mb: memMb,
    })

    activeDetail.push({
      unit,
      slot,
      role,
      stage,
      pid: mainPid,
    })
  }

  const normalizedMax = Number.isInteger(maxSubagents) && maxSubagents > 0 ? maxSubagents : 8
  const hostObj = host ?? null
  const normalizedTeamSlug = cleanString(teamSlug, 120)
  const resolvedSubscriptions = Array.isArray(subscriptions)
    ? subscriptions
    : Array.isArray(subscription?.subscriptions)
      ? subscription.subscriptions
      : null
  let normalizedSubscription = subscription ?? null
  if (normalizedSubscription && typeof normalizedSubscription === "object" && "subscriptions" in normalizedSubscription) {
    const { subscriptions: _nested, ...rest } = normalizedSubscription
    normalizedSubscription = rest
  }

  return {
    version: 1,
    ...(normalizedTeamSlug ? { team_slug: normalizedTeamSlug } : {}),
    observed_at: nowIso,
    systemd_probe_ok: Boolean(systemdProbeOk),
    active_subagents: workerUnits.length,
    active_subagents_detail: activeDetail,
    max_subagents: normalizedMax,
    worker_units: workerUnits,
    host: hostObj,
    host_stats: hostObj,
    subscription: normalizedSubscription,
    ...(resolvedSubscriptions && resolvedSubscriptions.length > 0 ? { subscriptions: resolvedSubscriptions } : {}),
    thresholds: {
      cpu_pct: thresholds?.cpu_pct ?? DEFAULT_THRESHOLDS.cpu_pct,
      ram_pct: thresholds?.ram_pct ?? DEFAULT_THRESHOLDS.ram_pct,
      disk_pct: thresholds?.disk_pct ?? DEFAULT_THRESHOLDS.disk_pct,
      sub_pct: thresholds?.sub_pct ?? DEFAULT_THRESHOLDS.sub_pct,
      stale_after_sec: thresholds?.stale_after_sec ?? DEFAULT_THRESHOLDS.stale_after_sec,
    },
  }
}

/**
 * Atomically write JSON to `outputPath` via exclusive temp file + rename, with best-effort 0o660 mode.
 * Refuses symlink targets and symlink parent directories.
 */
export function writeJsonAtomic(outputPath, payload) {
  const dir = path.dirname(outputPath)
  fs.mkdirSync(dir, { recursive: true })
  const dirStat = fs.lstatSync(dir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing to write into symlink or non-directory parent: ${dir}`)
  }
  try {
    const existing = fs.lstatSync(outputPath)
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink target: ${outputPath}`)
    }
  } catch (err) {
    if (err && err.code !== "ENOENT") throw err
  }
  const tmpPath = path.join(dir, `.${path.basename(outputPath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`)
  const body = `${JSON.stringify(payload, null, 2)}\n`
  try {
    fs.writeFileSync(tmpPath, body, { encoding: "utf8", flag: "wx", mode: 0o660 })
    try {
      fs.chmodSync(tmpPath, 0o660)
    } catch {
      // Best-effort chmod (e.g., filesystems that ignore POSIX modes)
    }
    fs.renameSync(tmpPath, outputPath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup error
    }
    throw err
  }
}

/**
 * Collect OS-neutral host CPU, RAM, and disk metrics across Linux, macOS, and Windows.
 * Uses `/proc/meminfo` on Linux with clean fallback to `os.totalmem()` / `os.freemem()`,
 * and Node's built-in `fs.statfsSync()` for disks with zero mandatory `df` dependency.
 */
export function collectHostStats(nowIso = new Date().toISOString(), options = {}) {
  const platform = options.platform ?? process.platform
  const readFileSyncFn = options.readFileSync ?? fs.readFileSync
  const statfsSyncFn = options.statfsSync ?? fs.statfsSync
  const existsSyncFn = options.existsSync ?? fs.existsSync
  const totalmemFn = options.totalmem ?? os.totalmem
  const freememFn = options.freemem ?? os.freemem
  const cpusFn = options.cpus ?? os.cpus
  const loadavgFn = options.loadavg ?? os.loadavg

  const cores = Math.max(1, cpusFn().length)
  const [load1Raw, load5Raw] = loadavgFn()
  const load1 = Number.isFinite(load1Raw) ? round1(load1Raw) : null
  const load5 = Number.isFinite(load5Raw) ? round1(load5Raw) : null
  const busyPct = load1 !== null ? Math.min(100, round1((load1 / cores) * 100)) : null

  let totalMb = round1(totalmemFn() / (1024 * 1024))
  let availMb = round1(freememFn() / (1024 * 1024))
  if (platform === "linux") {
    try {
      const meminfo = readFileSyncFn("/proc/meminfo", "utf8")
      const totalMatch = /^MemTotal:\s+(\d+)\s+kB/m.exec(meminfo)
      const availMatch = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo)
      if (totalMatch) totalMb = round1(Number(totalMatch[1]) / 1024)
      if (availMatch) availMb = round1(Number(availMatch[1]) / 1024)
    } catch {
      // Fallback to os.totalmem/os.freemem when /proc/meminfo is unavailable
    }
  }
  const usedMb = Math.max(0, round1(totalMb - availMb))
  const ramPct = totalMb > 0 ? Math.min(100, round1((usedMb / totalMb) * 100)) : null

  const defaultRoot = path.parse(options.workRoot || process.cwd()).root || "/"
  const mountCandidates = Array.isArray(options.mounts) && options.mounts.length > 0
    ? options.mounts
    : [defaultRoot, ...(platform !== "win32" && existsSyncFn("/data") ? ["/data"] : [])]

  const seenMounts = new Set()
  const disks = []
  for (const rawMount of mountCandidates) {
    const mount = cleanString(rawMount, 200)
    if (!mount || seenMounts.has(mount)) continue
    seenMounts.add(mount)
    try {
      const stat = statfsSyncFn(mount)
      if (!stat || typeof stat !== "object") continue
      const bsize = Number(stat.bsize)
      const blocks = Number(stat.blocks)
      const bfree = Number(stat.bfree)
      if (!Number.isFinite(bsize) || !Number.isFinite(blocks) || bsize <= 0 || blocks <= 0) continue
      const totalBytes = bsize * blocks
      const freeBytes = Number.isFinite(bfree) && bfree >= 0 ? bsize * bfree : null
      const usedBytes = freeBytes !== null ? Math.max(0, totalBytes - freeBytes) : null
      const totalGb = round1(totalBytes / (1024 * 1024 * 1024))
      const usedGb = usedBytes !== null ? round1(usedBytes / (1024 * 1024 * 1024)) : null
      const pct = usedBytes !== null ? clampPct((usedBytes / totalBytes) * 100) : null
      disks.push({
        mount,
        total_gb: totalGb,
        used_gb: usedGb,
        pct,
      })
    } catch {
      // Best-effort disk stats per mount
    }
  }

  return {
    cpu: { cores, load1, load5, busy_pct: busyPct },
    ram: { total_mb: totalMb, used_mb: usedMb, avail_mb: availMb, pct: ramPct },
    disks,
    observed_at: nowIso,
  }
}

function probeSystemdUnits() {
  if (process.platform !== "linux") {
    return { ok: true, units: [], showBlocks: [] }
  }
  const env = { ...process.env }
  if (typeof process.getuid === "function") {
    const xdg = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`
    env.XDG_RUNTIME_DIR = xdg
    if (!env.DBUS_SESSION_BUS_ADDRESS) {
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${xdg}/bus`
    }
  }
  try {
    const listOut = execFileSync(
      "systemctl",
      ["--user", "list-units", "--type=service,scope", "--state=running", "--no-legend", "--no-pager", "--plain"],
      { encoding: "utf8", timeout: 5000, env },
    )
    const units = parseSystemctlUnits(listOut)
    if (units.length === 0) {
      return { ok: true, units: [], showBlocks: [] }
    }
    const showOut = execFileSync(
      "systemctl",
      ["--user", "show", "--no-pager", "--property=Id,Description,ExecMainStartTimestamp,MemoryCurrent,MainPID", ...units],
      { encoding: "utf8", timeout: 5000, env },
    )
    return { ok: true, units, showBlocks: parseSystemctlShowBlocks(showOut) }
  } catch {
    return { ok: false, units: [], showBlocks: [] }
  }
}

function detectAgyOnPath() {
  try {
    const cmd = process.platform === "win32" ? "where" : "which"
    execFileSync(cmd, ["agy"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] })
    return true
  } catch {
    return false
  }
}

function readCachedSubscription(cacheFile, cacheTtlSec, nowMs) {
  if (!cacheFile) return { fresh: null, stale: null }
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, "utf8"))
    if (!raw || typeof raw !== "object") return { fresh: null, stale: null }
    const observedMs = Date.parse(String(raw.observed_at ?? ""))
    if (Number.isFinite(observedMs) && nowMs - observedMs <= cacheTtlSec * 1000) {
      return { fresh: raw, stale: raw }
    }
    return { fresh: null, stale: raw }
  } catch {
    return { fresh: null, stale: null }
  }
}

const SHELL_METACHAR_RE = /[;|&$`<>()\r\n]/

/**
 * Parse a simple `--provider-cmd` string into `[file, args]` without invoking a shell.
 * Fails closed on shell metacharacters or unbalanced quotes.
 */
export function parseProviderCommand(cmdStr) {
  const raw = String(cmdStr || "").trim()
  if (!raw) throw new Error("Empty provider command")
  if (SHELL_METACHAR_RE.test(raw)) {
    throw new Error("Refusing shell metacharacters in --provider-cmd")
  }
  const tokens = []
  let cur = ""
  let inToken = false
  let quote = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
        cur += raw[++i]
      } else {
        cur += ch
      }
      inToken = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }
    if (ch === "\\" && i + 1 < raw.length) {
      cur += raw[++i]
      inToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur)
        cur = ""
        inToken = false
      }
      continue
    }
    cur += ch
    inToken = true
  }
  if (quote) throw new Error("Unbalanced quote in --provider-cmd")
  if (inToken) tokens.push(cur)
  if (!tokens.length || !tokens[0]) throw new Error("Empty provider command")
  return { file: tokens[0], args: tokens.slice(1) }
}

function collectSubscription({ providerCmd, cacheFile, cacheTtlSec, primaryProvider, nowIso, nowMs }) {
  const cached = readCachedSubscription(cacheFile, cacheTtlSec, nowMs)
  if (cached.fresh) return cached.fresh

  const cmd = providerCmd || (detectAgyOnPath() ? "agy usage" : null)
  if (!cmd) {
    return {
      provider: null,
      muse_window_pct: null,
      muse_weekly_pct: null,
      remaining_window_pct: null,
      remaining_weekly_pct: null,
      window_reset_at: null,
      weekly_reset_at: null,
      stale: false,
      reason: "provider_unavailable",
      observed_at: nowIso,
      subscriptions: [],
    }
  }

  let parsedCmd
  try {
    parsedCmd = parseProviderCommand(cmd)
  } catch {
    return {
      provider: providerCmd ? "custom" : (primaryProvider || "agy-gemini"),
      muse_window_pct: null,
      muse_weekly_pct: null,
      remaining_window_pct: null,
      remaining_weekly_pct: null,
      window_reset_at: null,
      weekly_reset_at: null,
      stale: true,
      reason: "invalid_provider_cmd",
      observed_at: nowIso,
      subscriptions: [],
    }
  }

  try {
    const out = execFileSync(parsedCmd.file, parsedCmd.args, {
      encoding: "utf8",
      timeout: 15000,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let sub
    try {
      const parsedJson = JSON.parse(out)
      if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
        if (Array.isArray(parsedJson.subscriptions)) {
          const primary = parsedJson.subscription && typeof parsedJson.subscription === "object"
            ? { ...parsedJson.subscription, observed_at: parsedJson.subscription.observed_at ?? nowIso }
            : selectPrimarySubscription(parsedJson.subscriptions, primaryProvider)
          sub = {
            ...(primary ?? {}),
            observed_at: primary?.observed_at ?? parsedJson.observed_at ?? nowIso,
            subscriptions: parsedJson.subscriptions,
          }
        } else {
          sub = {
            ...parsedJson,
            observed_at: parsedJson.observed_at ?? nowIso,
          }
        }
      } else {
        sub = parseAgyUsageOutput(out, nowIso, { primaryProvider })
      }
    } catch {
      sub = parseAgyUsageOutput(out, nowIso, { primaryProvider })
    }
    if (cacheFile && !sub.stale) {
      try {
        writeJsonAtomic(cacheFile, sub)
      } catch {
        // Best-effort cache write
      }
    }
    return sub
  } catch {
    if (cached.stale) {
      return { ...cached.stale, stale: true, reason: "probe_failed" }
    }
    return {
      provider: providerCmd ? "custom" : (primaryProvider || "agy-gemini"),
      muse_window_pct: null,
      muse_weekly_pct: null,
      remaining_window_pct: null,
      remaining_weekly_pct: null,
      window_reset_at: null,
      weekly_reset_at: null,
      stale: true,
      reason: "probe_failed",
      observed_at: nowIso,
      subscriptions: [],
    }
  }
}

export function parseCliArgs(argv) {
  const args = {
    output: ".agents/work/ledger/runtime-status.json",
    workRoot: null,
    maxSubagents: 8,
    providerCmd: null,
    cacheFile: null,
    cacheTtlSec: 180,
    teamSlug: null,
    tierProfile: null,
    once: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    const next = () => {
      i += 1
      return argv[i]
    }
    if (token === "--output") args.output = next()
    else if (token === "--work-root") args.workRoot = next()
    else if (token === "--max-subagents") {
      const n = Number(next())
      if (Number.isInteger(n) && n > 0) args.maxSubagents = n
    } else if (token === "--provider-cmd") args.providerCmd = next()
    else if (token === "--cache-file") args.cacheFile = next()
    else if (token === "--cache-ttl-sec") {
      const n = Number(next())
      if (Number.isFinite(n) && n >= 0) args.cacheTtlSec = n
    } else if (token === "--team-slug") args.teamSlug = next()
    else if (token === "--tier-profile") args.tierProfile = next()
    else if (token === "--once") args.once = true
  }
  return args
}

export function runOnce(options) {
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const probe = probeSystemdUnits()
  const host = collectHostStats(nowIso, { workRoot: options.workRoot })
  const primaryProvider = resolvePrimaryProviderFromTierProfile(options.tierProfile)
  const subscription = collectSubscription({
    providerCmd: options.providerCmd,
    cacheFile: options.cacheFile,
    cacheTtlSec: options.cacheTtlSec,
    primaryProvider,
    nowIso,
    nowMs,
  })
  const payload = buildRuntimeStatusPayload({
    units: probe.units,
    showBlocks: probe.showBlocks,
    workRoot: options.workRoot,
    maxSubagents: options.maxSubagents,
    host,
    subscription,
    teamSlug: options.teamSlug,
    systemdProbeOk: probe.ok,
    nowIso,
  })
  writeJsonAtomic(options.output, payload)
  return payload
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2))
  runOnce(cli)
}
