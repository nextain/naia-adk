"use client"

import React from "react"
import { ChevronDown, ChevronRight, Cpu } from "lucide-react"

import { isReservedLedgerStem } from "../work/work-ledger-view.ts"

export interface WorkspaceWorkerUnit {
  unit: string
  role: string
  description: string | null
  startedAt: string | null
  cpuPct: number | null
  memMb: number | null
  title?: string | null
  stage?: string | null
  docUrl?: string | null
  originUrl?: string | null
  cardId?: string | null
  parentCardId?: string | null
}

function hasPathTraversal(segmentStr: string): boolean {
  const hasDotDot = (s: string): boolean => s.split(/[\\/]/).some((part) => part === "..")
  if (hasDotDot(segmentStr)) return true
  try {
    if (hasDotDot(decodeURIComponent(segmentStr))) return true
  } catch {
    return true
  }
  return false
}

export function sanitizeWorkerDocUrl(value: unknown): string | null {
  if (typeof value !== "string") return null
  const raw = value.trim()
  if (!raw || /[\s\0-\x1f]/.test(raw) || raw.startsWith("//")) return null

  if (/^\/docs\?[^\s]+$/i.test(raw)) {
    try {
      const parsed = new URL(raw, "https://portal.invalid")
      const docPath = parsed.searchParams.get("path")
      if (docPath && hasPathTraversal(docPath)) return null
    } catch {
      return null
    }
    return raw
  }

  if (/^\/d\/[a-z0-9_-]+(?:\/[a-z0-9_./%~+-]+)*$/i.test(raw)) {
    return hasPathTraversal(raw) ? null : raw
  }

  if (/^\/messages\?[^\s]+$/i.test(raw)) {
    return raw
  }

  if (/^https:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== "https:" || !parsed.hostname) return null
      if (parsed.username || parsed.password) return null
      const withoutScheme = raw.slice("https://".length)
      const slashIdx = withoutScheme.indexOf("/")
      if (slashIdx >= 0) {
        const rawPath = withoutScheme.slice(slashIdx).split(/[?#]/, 1)[0] ?? ""
        if (hasPathTraversal(rawPath)) return null
      }
      return raw
    } catch {
      return null
    }
  }

  return null
}

function safeWorkerPortalUrl(value: string | null | undefined): string | null {
  return sanitizeWorkerDocUrl(value)
}

export interface WorkspaceHostStats {
  cpu: { cores: number; load1: number | null; load5: number | null; busyPct: number | null }
  ram: { totalMb: number | null; usedMb: number | null; availMb: number | null; pct: number | null }
  disks: Array<{ mount: string; totalGb: number | null; usedGb: number | null; pct: number | null }>
  observedAt: string | null
}

export interface WorkspaceSubscription {
  provider?: string | null
  museWindowPct: number | null
  museWeeklyPct: number | null
  remainingWindowPct?: number | null
  remainingWeeklyPct?: number | null
  stale: boolean
  reason: string | null
  observedAt: string | null
}

const SUBSCRIPTION_PROVIDER_LABELS: Record<string, string> = {
  "agy-gemini": "Gemini 4",
  muse: "Muse",
  codex: "Codex",
}

export function formatSubscriptionProvider(provider: string | null | undefined): string | null {
  if (typeof provider !== "string") return null
  const trimmed = provider.trim()
  if (!trimmed) return null
  return SUBSCRIPTION_PROVIDER_LABELS[trimmed.toLowerCase()] ?? trimmed
}

export function formatSubscriptionDetail(
  sub: WorkspaceSubscription,
  maxSubPct: number | null,
  locale: "ko" | "en" = "ko",
): string | null {
  const providerLabel = formatSubscriptionProvider(sub.provider)
  const formatPart = (label: string, usedPct: number | null, remainingPct: number | null | undefined): string | null => {
    if (usedPct === null) return null
    const base = `${label} ${formatPct(usedPct)}`
    if (remainingPct !== undefined && remainingPct !== null && Number.isFinite(remainingPct)) {
      return locale === "en"
        ? `${base} (${formatPct(remainingPct)} left)`
        : `${base} (잔여 ${formatPct(remainingPct)})`
    }
    return base
  }
  return [
    providerLabel,
    formatPart("Window", sub.museWindowPct, sub.remainingWindowPct),
    formatPart("Weekly", sub.museWeeklyPct, sub.remainingWeeklyPct),
    sub.stale ? (locale === "en" ? "stale" : "오래된 값") : null,
    sub.reason && maxSubPct === null ? sub.reason : null,
  ].filter(Boolean).join(" · ") || null
}

export interface WorkspaceThresholds {
  cpuPct: number | null
  ramPct: number | null
  diskPct: number | null
  subPct: number | null
  staleAfterSec: number | null
}

export type WorkerBarTone = "ok" | "warn" | "idle"

export function workerBarTone(pct: number | null, warn: number | null): WorkerBarTone {
  if (pct === null || !Number.isFinite(pct)) return "idle"
  if (warn !== null && Number.isFinite(warn) && pct >= warn) return "warn"
  return "ok"
}

export function formatWorkerElapsed(startedAt: string | null, nowMs = Date.now()): string | null {
  if (!startedAt) return null
  const startMs = Date.parse(startedAt)
  if (!Number.isFinite(startMs)) return null
  const diffMin = Math.max(0, Math.floor((nowMs - startMs) / 60000))
  if (diffMin < 1) return "방금"
  if (diffMin < 60) return `${diffMin}분`
  const hours = Math.floor(diffMin / 60)
  if (hours < 24) {
    const rest = diffMin % 60
    return rest === 0 ? `${hours}시간` : `${hours}시간 ${rest}분`
  }
  const days = Math.floor(hours / 24)
  return `${days}일`
}

export function formatMemMb(memMb: number | null): string | null {
  if (memMb === null || !Number.isFinite(memMb) || memMb < 0) return null
  if (memMb >= 1024) return `${(memMb / 1024).toFixed(1)} GB`
  return `${memMb.toFixed(1)} MB`
}

export function formatPct(pct: number | null, digits = 0): string {
  if (pct === null || !Number.isFinite(pct)) return "–"
  return `${pct.toFixed(digits)}%`
}

export interface WorkerPanelSummaryInput {
  workerCount: number
  maxSubagents: number | null
  cpuPct: number | null
  ramPct: number | null
  maxDiskPct: number | null
  maxSubPct: number | null
  locale?: "ko" | "en"
}

export function summarizeWorkerPanel(input: WorkerPanelSummaryInput): string {
  const locale = input.locale ?? "ko"
  const workers = `${input.workerCount}${input.maxSubagents ? `/${input.maxSubagents}` : ""}`
  if (locale === "en") {
    return `Workers ${workers} · CPU ${formatPct(input.cpuPct)} · RAM ${formatPct(input.ramPct)} · Disk ${formatPct(input.maxDiskPct)} · Plan ${formatPct(input.maxSubPct)}`
  }
  return `일꾼 ${workers} · CPU ${formatPct(input.cpuPct)} · RAM ${formatPct(input.ramPct)} · 디스크 ${formatPct(input.maxDiskPct)} · 구독 ${formatPct(input.maxSubPct)}`
}

export interface WorkspaceSubscriptionEntry {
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

export function formatResetCountdown(
  iso: string | null,
  nowMs: number = Date.now(),
  locale: "ko" | "en" = "ko",
): string | null {
  if (!iso) return null
  const targetMs = Date.parse(iso)
  if (!Number.isFinite(targetMs)) return null
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) return null
  const totalMin = Math.max(1, Math.floor(diffMs / 60000))
  const days = Math.floor(totalMin / 1440)
  if (days >= 1) {
    const restHours = Math.floor((totalMin % 1440) / 60)
    return locale === "en" ? `${days}d ${restHours}h` : `${days}일 ${restHours}시간 후 초기화`
  }
  if (totalMin >= 60) {
    const hours = Math.floor(totalMin / 60)
    const mins = totalMin % 60
    return locale === "en" ? `${hours}h ${mins}m` : `${hours}시간 ${mins}분 후 초기화`
  }
  return locale === "en" ? `${totalMin}m` : `${totalMin}분 후 초기화`
}

export function maxSubscriptionUsedPct(
  subscriptions: WorkspaceSubscriptionEntry[],
  fallback: WorkspaceSubscription | null,
): number | null {
  const pool =
    subscriptions.length > 0
      ? subscriptions.some((s) => !s.stale)
        ? subscriptions.filter((s) => !s.stale)
        : subscriptions
      : []
  const vals = pool
    .flatMap((s) => [s.windowUsedPct, s.weeklyUsedPct])
    .filter((p): p is number => p !== null && Number.isFinite(p))
  if (vals.length > 0) return Math.max(...vals)
  const legacy = [fallback?.museWindowPct ?? null, fallback?.museWeeklyPct ?? null].filter(
    (p): p is number => p !== null && Number.isFinite(p),
  )
  return legacy.length > 0 ? Math.max(...legacy) : null
}

export function formatSubscriptionsSummary(
  subscriptions: WorkspaceSubscriptionEntry[],
  locale: "ko" | "en" = "ko",
): string | null {
  if (subscriptions.length === 0) return null
  const primary = subscriptions.find((s) => !s.stale) ?? subscriptions[0]
  const label = formatSubscriptionProvider(primary.provider) ?? primary.provider
  if (locale === "en") {
    return subscriptions.length > 1 ? `${label} · ${subscriptions.length} connected` : label
  }
  return subscriptions.length > 1 ? `${label} · ${subscriptions.length}개 연결` : label
}

export interface WorkerRoleGroup {
  role: string
  units: WorkspaceWorkerUnit[]
}

export function groupWorkersByRole(workers: WorkspaceWorkerUnit[], roles: string[]): WorkerRoleGroup[] {
  const byRole = new Map<string, WorkspaceWorkerUnit[]>()
  for (const w of workers) {
    if (isReservedLedgerStem(w.role)) continue
    const list = byRole.get(w.role)
    if (list) list.push(w)
    else byRole.set(w.role, [w])
  }
  for (const list of byRole.values()) {
    list.sort((a, b) => a.unit.localeCompare(b.unit))
  }
  const safeRoles = roles.filter((role) => !isReservedLedgerStem(role))
  const ordered: WorkerRoleGroup[] = safeRoles.map((role) => ({ role, units: byRole.get(role) ?? [] }))
  const extraRoles = [...byRole.keys()].filter((r) => !safeRoles.includes(r)).sort((a, b) => a.localeCompare(b))
  for (const role of extraRoles) {
    ordered.push({ role, units: byRole.get(role) ?? [] })
  }
  return ordered
}

export function readWorkerPanelOpen(storageKey: string): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false
    return window.localStorage.getItem(storageKey) === "1"
  } catch {
    return false
  }
}

export function writeWorkerPanelOpen(storageKey: string, open: boolean): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return
    window.localStorage.setItem(storageKey, open ? "1" : "0")
  } catch {
    // localStorage unavailable (private mode, SSR): panel still toggles in memory.
  }
}

export const WORKER_PANEL_STORAGE_KEY = "ax-worker-panel-open"

function Bar(props: {
  label: string
  pct: number | null
  warn: number | null
  detail?: string | null
  testId: string
}): React.ReactElement {
  const tone = workerBarTone(props.pct, props.warn)
  const fill =
    tone === "warn" ? "bg-amber-400" : tone === "ok" ? "bg-sky-500" : "bg-neutral-700"
  const width = props.pct === null || !Number.isFinite(props.pct)
    ? 0
    : Math.max(0, Math.min(100, props.pct))
  return (
    <div data-testid={props.testId} className="min-w-0 flex-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-[10px] text-neutral-400">{props.label}</span>
        <span className={`shrink-0 text-[11px] font-semibold ${tone === "warn" ? "text-amber-300" : "text-neutral-100"}`}>
          {formatPct(props.pct)}
        </span>
      </div>
      <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded bg-neutral-800" role="progressbar" aria-valuenow={props.pct ?? undefined} aria-valuemin={0} aria-valuemax={100}>
        <div className={`h-full rounded ${fill}`} style={{ width: `${width}%` }} />
      </div>
      {props.detail ? <div className="mt-0.5 truncate text-[10px] text-neutral-500">{props.detail}</div> : null}
    </div>
  )
}

export function formatStaleLabel(
  observedAt: string | null,
  staleAfterSec: number | null,
  nowMs = Date.now(),
  locale: "ko" | "en" = "ko",
): string | null {
  if (!observedAt || staleAfterSec === null || !Number.isFinite(staleAfterSec) || staleAfterSec <= 0) return null
  const observedMs = Date.parse(observedAt)
  if (!Number.isFinite(observedMs)) return null
  if (nowMs - observedMs <= staleAfterSec * 1000) return null
  const hhmm = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : "ko-KR", {
    timeZone: "Asia/Seoul",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(observedMs))
  return locale === "en" ? `stale (last ${hhmm})` : `낡음(마지막 ${hhmm})`
}

export interface WorkerPanelProps {
  workers: WorkspaceWorkerUnit[]
  host: WorkspaceHostStats | null
  subscription: WorkspaceSubscription | null
  subscriptions?: WorkspaceSubscriptionEntry[]
  thresholds: WorkspaceThresholds | null
  maxSubagents: number | null
  roles: string[]
  issueSlotCount: number | null
  systemdProbeOk?: boolean | null
  locale?: "ko" | "en"
  open: boolean
  onToggle: () => void
}

function SubscriptionGauge(props: {
  label: string
  usedPct: number | null
  remainingPct: number | null
  resetAt: string | null
  warn: number | null
  locale: "ko" | "en"
  testId: string
}): React.ReactElement | null {
  if (props.usedPct === null) return null
  const tone = workerBarTone(props.usedPct, props.warn)
  const fill =
    tone === "warn" ? "bg-amber-400" : tone === "ok" ? "bg-sky-500" : "bg-neutral-700"
  const width = !Number.isFinite(props.usedPct)
    ? 0
    : Math.max(0, Math.min(100, props.usedPct))
  const remainingText =
    props.remainingPct !== null && Number.isFinite(props.remainingPct)
      ? props.locale === "en"
        ? `${formatPct(props.remainingPct)} left (${formatPct(props.usedPct)} used)`
        : `잔여 ${formatPct(props.remainingPct)} (사용 ${formatPct(props.usedPct)})`
      : props.locale === "en"
        ? `${formatPct(props.usedPct)} used`
        : `사용 ${formatPct(props.usedPct)}`
  const countdown = formatResetCountdown(props.resetAt, Date.now(), props.locale)
  return (
    <div data-testid={props.testId} className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-[10px] text-neutral-400">{props.label} · {remainingText}</span>
        <span className={`shrink-0 text-[11px] font-semibold ${tone === "warn" ? "text-amber-300" : "text-neutral-100"}`}>
          {formatPct(props.usedPct)}
        </span>
      </div>
      <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded bg-neutral-800" role="progressbar" aria-valuenow={props.usedPct} aria-valuemin={0} aria-valuemax={100}>
        <div className={`h-full rounded ${fill}`} style={{ width: `${width}%` }} />
      </div>
      {countdown ? <div className="mt-0.5 truncate text-[10px] text-neutral-500">{countdown}</div> : null}
    </div>
  )
}

export function WorkerPanel(props: WorkerPanelProps): React.ReactElement {
  const locale = props.locale ?? "ko"
  const thresholds = props.thresholds ?? { cpuPct: null, ramPct: null, diskPct: null, subPct: null, staleAfterSec: null }
  const staleLabel = formatStaleLabel(props.host?.observedAt ?? null, thresholds.staleAfterSec ?? null, Date.now(), locale)
  const cpuPct = props.host?.cpu.busyPct ?? null
  const ramPct = props.host?.ram.pct ?? null
  const diskPcts = (props.host?.disks ?? []).map((d) => d.pct).filter((p): p is number => p !== null && Number.isFinite(p))
  const maxDiskPct = diskPcts.length > 0 ? Math.max(...diskPcts) : null
  const subscriptions = props.subscriptions ?? []
  const maxSubPct = maxSubscriptionUsedPct(subscriptions, props.subscription)
  const safeWorkers = props.workers.filter((worker) => !isReservedLedgerStem(worker.role))
  const groups = groupWorkersByRole(safeWorkers, props.roles.filter((role) => !isReservedLedgerStem(role)))
  const title = locale === "en" ? "AI Live Concurrent Threads" : "실시간 AI 동시작업 쓰레드"

  return (
    <div
      data-testid="workspace-work-live-threads"
      className="rounded-md border border-violet-800/60 bg-violet-950/20 px-2.5 py-2 space-y-1.5"
    >
      <button
        type="button"
        data-testid="workspace-work-live-threads-toggle"
        onClick={props.onToggle}
        aria-expanded={props.open}
        className="flex w-full items-center justify-between gap-2 text-left"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px] font-semibold text-violet-200">
          <Cpu className="w-3.5 h-3.5 shrink-0 text-violet-300" />
          <span className="truncate">{title}</span>
          {props.open
            ? <ChevronDown className="w-3.5 h-3.5 shrink-0 text-violet-300" />
            : <ChevronRight className="w-3.5 h-3.5 shrink-0 text-violet-300" />}
        </span>
        <span
          data-testid="workspace-work-live-threads-count"
          className="shrink-0 rounded-full bg-violet-900/70 px-2 py-0.5 text-[10px] font-semibold text-violet-100"
        >
          {safeWorkers.length}
          {props.maxSubagents ? ` / ${props.maxSubagents}` : ""}
        </span>
      </button>
      <p data-testid="workspace-worker-panel-summary" className="truncate text-[11px] text-neutral-300">
        {summarizeWorkerPanel({
          workerCount: safeWorkers.length,
          maxSubagents: props.maxSubagents,
          cpuPct,
          ramPct,
          maxDiskPct,
          maxSubPct,
          locale,
        })}
      </p>
      {staleLabel ? (
        <p data-testid="workspace-worker-panel-stale" className="truncate text-[10px] text-amber-300">
          {staleLabel}
        </p>
      ) : null}
      {props.systemdProbeOk === false && !props.open ? (
        <p data-testid="workspace-systemd-probe-error" className="text-[10px] text-amber-300">
          {locale === "en" ? "System service probe failed." : "systemd 상태 확인에 실패했습니다."}
        </p>
      ) : null}
      {props.open ? (
        <div className="space-y-2">
          <div className="grid grid-cols-1 gap-1.5 min-[420px]:grid-cols-2">
            <Bar
              label={locale === "en" ? `CPU${props.host ? ` (${props.host.cpu.cores}c)` : ""}` : `CPU${props.host ? ` (${props.host.cpu.cores}코어)` : ""}`}
              pct={cpuPct}
              warn={thresholds.cpuPct}
              detail={props.host && props.host.cpu.load1 !== null ? `load ${props.host.cpu.load1.toFixed(2)} / ${props.host.cpu.load5 !== null ? props.host.cpu.load5.toFixed(2) : "–"}` : null}
              testId="workspace-worker-panel-cpu"
            />
            <Bar
              label="RAM"
              pct={ramPct}
              warn={thresholds.ramPct}
              detail={props.host?.ram.usedMb !== null && props.host?.ram.usedMb !== undefined && props.host?.ram.totalMb
                ? `${(props.host.ram.usedMb / 1024).toFixed(1)} / ${(props.host.ram.totalMb / 1024).toFixed(1)} GB`
                : null}
              testId="workspace-worker-panel-ram"
            />
            <Bar
              label={locale === "en" ? "Disk (max)" : "디스크 (최고)"}
              pct={maxDiskPct}
              warn={thresholds.diskPct}
              detail={(props.host?.disks ?? []).map((d) => `${d.mount} ${formatPct(d.pct)}`).join(" · ") || null}
              testId="workspace-worker-panel-disk"
            />
            <Bar
              label={locale === "en" ? "Plan (max)" : "구독 (최고)"}
              pct={maxSubPct}
              warn={thresholds.subPct}
              detail={
                subscriptions.length > 0
                  ? formatSubscriptionsSummary(subscriptions, locale)
                  : props.subscription
                    ? formatSubscriptionDetail(props.subscription, maxSubPct, locale)
                    : (locale === "en" ? "unavailable" : "읽기 불가")
              }
              testId="workspace-worker-panel-sub"
            />
          </div>
          {subscriptions.length > 0 ? (
            <div data-testid="workspace-worker-panel-subscriptions" className="min-w-0 space-y-1.5">
              {subscriptions.map((entry, index) => {
                const providerLabel = formatSubscriptionProvider(entry.provider) ?? entry.provider
                return (
                  <div
                    key={`${entry.provider}-${index}`}
                    data-testid={`workspace-worker-panel-sub-entry-${index}`}
                    className="min-w-0 rounded border border-violet-800/50 bg-violet-950/40 px-2 py-1.5"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[11px] font-semibold text-violet-100">{providerLabel}</span>
                      {entry.modelGroup ? (
                        <span className="shrink-0 truncate rounded bg-violet-900/70 px-1.5 py-0.5 text-[10px] text-violet-200">
                          {entry.modelGroup}
                        </span>
                      ) : null}
                      {entry.stale ? (
                        <span className="shrink-0 rounded bg-amber-900/60 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                          {locale === "en" ? "stale" : "오래된 값"}
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-1 min-w-0 space-y-1">
                      <SubscriptionGauge
                        label={locale === "en" ? "5h" : "5시간"}
                        usedPct={entry.windowUsedPct}
                        remainingPct={entry.windowRemainingPct}
                        resetAt={entry.windowResetAt}
                        warn={thresholds.subPct}
                        locale={locale}
                        testId={`workspace-worker-panel-sub-entry-${index}-window`}
                      />
                      <SubscriptionGauge
                        label={locale === "en" ? "Weekly" : "주간"}
                        usedPct={entry.weeklyUsedPct}
                        remainingPct={entry.weeklyRemainingPct}
                        resetAt={entry.weeklyResetAt}
                        warn={thresholds.subPct}
                        locale={locale}
                        testId={`workspace-worker-panel-sub-entry-${index}-weekly`}
                      />
                      {entry.windowUsedPct === null && entry.weeklyUsedPct === null && entry.reason ? (
                        <p className="truncate text-[10px] text-neutral-400">{entry.reason}</p>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : null}
          <ul className="space-y-1.5">
            {groups.map((g) => (
              <li key={g.role} data-testid={`workspace-worker-panel-role-${g.role}`} className="rounded bg-violet-950/50 px-2 py-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[11px] font-semibold text-violet-100">{g.role}</span>
                  <span className="shrink-0 rounded bg-violet-900/60 px-1.5 py-0.5 text-[10px] text-violet-200">
                    {locale === "en" ? `${g.units.length} running` : `가동 ${g.units.length}`}
                  </span>
                </div>
                {g.units.length === 0 && props.systemdProbeOk !== false ? (
                  <p className="mt-0.5 text-[11px] text-neutral-400">
                    {locale === "en" ? "No running workers." : "도는 일꾼 없음"}
                  </p>
                ) : (
                  <ul className="mt-1 space-y-1">
                    {g.units.map((u) => {
                      const elapsed = formatWorkerElapsed(u.startedAt)
                      return (
                        <li key={u.unit} className="min-w-0 rounded bg-black/20 px-1.5 py-1">
                          <div className="truncate text-[11px] font-medium text-violet-100" title={u.unit}>{u.unit}</div>
                          {u.title || u.description ? (
                            <div className="truncate text-[10px] text-neutral-400" title={u.title || u.description || u.unit}>
                              {u.stage ? `[${u.stage}] ` : ""}{u.title || u.description}
                            </div>
                          ) : null}
                          {safeWorkerPortalUrl(u.docUrl) ? <a href={safeWorkerPortalUrl(u.docUrl)!} className="text-[10px] text-blue-300 hover:underline" target="_blank" rel="noreferrer">{locale === "en" ? "Document" : "문서"}</a> : null}
                          {safeWorkerPortalUrl(u.originUrl) ? <a href={safeWorkerPortalUrl(u.originUrl)!} className="ml-2 text-[10px] text-blue-300 hover:underline" target="_blank" rel="noreferrer">{locale === "en" ? "Origin" : "원문"}</a> : null}
                          <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-neutral-300">
                            {elapsed ? <span>{locale === "en" ? `up ${elapsed}` : `경과 ${elapsed}`}</span> : null}
                            {u.cpuPct !== null ? <span>CPU {formatPct(u.cpuPct, 1)}</span> : null}
                            {u.memMb !== null ? <span>{formatMemMb(u.memMb)}</span> : null}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </li>
            ))}
          </ul>
          <p data-testid="workspace-worker-panel-issue-slots" className="text-[10px] text-neutral-500">
            {locale === "en"
              ? `Issue slots ${props.issueSlotCount ?? "–"}${props.maxSubagents ? ` / ${props.maxSubagents}` : ""}`
              : `이슈 칸 ${props.issueSlotCount ?? "–"}${props.maxSubagents ? ` / ${props.maxSubagents}` : ""}`}
          </p>
          {props.systemdProbeOk === false ? (
            <p data-testid="workspace-systemd-probe-error" className="text-[10px] text-amber-300">
              {locale === "en" ? "System service probe failed." : "systemd 상태 확인에 실패했습니다."}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
