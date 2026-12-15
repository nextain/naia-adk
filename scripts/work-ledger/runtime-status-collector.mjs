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
import { execFileSync, execSync } from "node:child_process"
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

/**
 * Parse `agy usage` TSV/whitespace output into canonical subscription telemetry.
 *
 * Example lines:
 *   Gemini Models\tWeekly Limit Remaining\t63%
 *   Gemini Models\tFive Hour Limit Remaining\t91%
 */
export function parseAgyUsageOutput(stdout, nowIso = new Date().toISOString()) {
  if (typeof stdout !== "string" || !stdout.trim()) {
    return {
      provider: "agy-gemini",
      muse_window_pct: null,
      muse_weekly_pct: null,
      remaining_window_pct: null,
      remaining_weekly_pct: null,
      stale: true,
      reason: "empty_output",
      observed_at: nowIso,
    }
  }

  let geminiWindowRem = null
  let geminiWeeklyRem = null
  let fallbackWindowRem = null
  let fallbackWeeklyRem = null

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const isGemini = /^gemini\b/i.test(line)
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(line)
    if (!pctMatch) continue
    const rem = clampPct(Number(pctMatch[1]))
    if (rem === null) continue

    if (/weekly\s+limit\s+remaining/i.test(line)) {
      if (isGemini) geminiWeeklyRem = rem
      else if (fallbackWeeklyRem === null) fallbackWeeklyRem = rem
    } else if (/(?:five\s*hour|5\s*h(?:our)?|window)\s+limit\s+remaining/i.test(line)) {
      if (isGemini) geminiWindowRem = rem
      else if (fallbackWindowRem === null) fallbackWindowRem = rem
    }
  }

  const remainingWindowPct = geminiWindowRem ?? fallbackWindowRem
  const remainingWeeklyPct = geminiWeeklyRem ?? fallbackWeeklyRem

  if (remainingWindowPct === null && remainingWeeklyPct === null) {
    return {
      provider: "agy-gemini",
      muse_window_pct: null,
      muse_weekly_pct: null,
      remaining_window_pct: null,
      remaining_weekly_pct: null,
      stale: true,
      reason: "parse_failed",
      observed_at: nowIso,
    }
  }

  return {
    provider: "agy-gemini",
    muse_window_pct: remainingWindowPct !== null ? round1(100 - remainingWindowPct) : null,
    muse_weekly_pct: remainingWeeklyPct !== null ? round1(100 - remainingWeeklyPct) : null,
    remaining_window_pct: remainingWindowPct,
    remaining_weekly_pct: remainingWeeklyPct,
    stale: false,
    reason: null,
    observed_at: nowIso,
  }
}

/**
 * Load `.launch/meta.json` for a worker unit from `workRoot`, if present.
 */
export function readWorkerLaunchMeta(workRoot, unit) {
  if (!workRoot) return null
  for (const slug of workerSlugCandidates(unit)) {
    const metaPath = path.join(workRoot, slug, ".launch", "meta.json")
    try {
      if (!fs.existsSync(metaPath)) continue
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed
      }
    } catch {
      // Ignore unreadable/invalid meta.json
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

  return {
    version: 1,
    observed_at: nowIso,
    systemd_probe_ok: Boolean(systemdProbeOk),
    active_subagents: workerUnits.length,
    active_subagents_detail: activeDetail,
    max_subagents: normalizedMax,
    worker_units: workerUnits,
    host: hostObj,
    host_stats: hostObj,
    subscription: subscription ?? null,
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
 * Atomically write JSON to `outputPath` via temp file + rename, with best-effort 0o660 mode.
 */
export function writeJsonAtomic(outputPath, payload) {
  const dir = path.dirname(outputPath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${outputPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
  const body = `${JSON.stringify(payload, null, 2)}\n`
  fs.writeFileSync(tmpPath, body, "utf8")
  try {
    fs.chmodSync(tmpPath, 0o660)
  } catch {
    // Best-effort chmod (e.g., filesystems that ignore POSIX modes)
  }
  fs.renameSync(tmpPath, outputPath)
}

function collectHostStats(nowIso) {
  const cores = Math.max(1, os.cpus().length)
  const [load1Raw, load5Raw] = os.loadavg()
  const load1 = Number.isFinite(load1Raw) ? round1(load1Raw) : null
  const load5 = Number.isFinite(load5Raw) ? round1(load5Raw) : null
  const busyPct = load1 !== null ? Math.min(100, round1((load1 / cores) * 100)) : null

  let totalMb = round1(os.totalmem() / (1024 * 1024))
  let availMb = round1(os.freemem() / (1024 * 1024))
  try {
    const meminfo = fs.readFileSync("/proc/meminfo", "utf8")
    const totalMatch = /^MemTotal:\s+(\d+)\s+kB/m.exec(meminfo)
    const availMatch = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo)
    if (totalMatch) totalMb = round1(Number(totalMatch[1]) / 1024)
    if (availMatch) availMb = round1(Number(availMatch[1]) / 1024)
  } catch {
    // Fallback to os.totalmem/os.freemem on non-Linux hosts
  }
  const usedMb = Math.max(0, round1(totalMb - availMb))
  const ramPct = totalMb > 0 ? Math.min(100, round1((usedMb / totalMb) * 100)) : null

  const disks = []
  try {
    const dfOut = execFileSync("df", ["-kP", "/"], { encoding: "utf8", timeout: 5000 })
    const lines = dfOut.trim().split(/\r?\n/)
    if (lines.length >= 2) {
      const cols = lines[lines.length - 1].trim().split(/\s+/)
      if (cols.length >= 6) {
        const totalKb = Number(cols[1])
        const usedKb = Number(cols[2])
        const pctNum = Number(String(cols[4]).replace("%", ""))
        const mount = cols[5]
        if (Number.isFinite(totalKb) && totalKb > 0) {
          disks.push({
            mount,
            total_gb: round1(totalKb / (1024 * 1024)),
            used_gb: Number.isFinite(usedKb) ? round1(usedKb / (1024 * 1024)) : null,
            pct: Number.isFinite(pctNum) ? clampPct(pctNum) : null,
          })
        }
      }
    }
  } catch {
    // Best-effort disk stats
  }

  return {
    cpu: { cores, load1, load5, busy_pct: busyPct },
    ram: { total_mb: totalMb, used_mb: usedMb, avail_mb: availMb, pct: ramPct },
    disks,
    observed_at: nowIso,
  }
}

function probeSystemdUnits() {
  try {
    const listOut = execFileSync(
      "systemctl",
      ["list-units", "--type=service,scope", "--state=running", "--no-legend", "--no-pager", "--plain"],
      { encoding: "utf8", timeout: 5000 },
    )
    const units = parseSystemctlUnits(listOut)
    if (units.length === 0) {
      return { ok: true, units: [], showBlocks: [] }
    }
    const showOut = execFileSync(
      "systemctl",
      ["show", "--no-pager", "--property=Id,Description,ExecMainStartTimestamp,MemoryCurrent,MainPID", ...units],
      { encoding: "utf8", timeout: 5000 },
    )
    return { ok: true, units, showBlocks: parseSystemctlShowBlocks(showOut) }
  } catch {
    return { ok: false, units: [], showBlocks: [] }
  }
}

function detectAgyOnPath() {
  try {
    execFileSync("which", ["agy"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] })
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

function collectSubscription({ providerCmd, cacheFile, cacheTtlSec, nowIso, nowMs }) {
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
      stale: false,
      reason: "provider_unavailable",
      observed_at: nowIso,
    }
  }

  try {
    const out = execSync(cmd, { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] })
    let sub
    try {
      const parsedJson = JSON.parse(out)
      if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
        sub = {
          ...parsedJson,
          observed_at: parsedJson.observed_at ?? nowIso,
        }
      } else {
        sub = parseAgyUsageOutput(out, nowIso)
      }
    } catch {
      sub = parseAgyUsageOutput(out, nowIso)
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
      provider: providerCmd ? "custom" : "agy-gemini",
      muse_window_pct: null,
      muse_weekly_pct: null,
      remaining_window_pct: null,
      remaining_weekly_pct: null,
      stale: true,
      reason: "probe_failed",
      observed_at: nowIso,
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
    } else if (token === "--once") args.once = true
  }
  return args
}

export function runOnce(options) {
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const probe = probeSystemdUnits()
  const host = collectHostStats(nowIso)
  const subscription = collectSubscription({
    providerCmd: options.providerCmd,
    cacheFile: options.cacheFile,
    cacheTtlSec: options.cacheTtlSec,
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
