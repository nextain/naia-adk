"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Bot, Building2, Calendar, CheckCircle2, ClipboardList, ExternalLink, FilePlus2, FileText, Flag, Folder, Maximize2, MessageSquareQuote, Minimize2, Play, Plus, RotateCcw, Search, ShieldCheck, User, X } from "lucide-react"
import {
  WORKER_PANEL_STORAGE_KEY,
  WorkerPanel,
  readWorkerPanelOpen,
  sanitizeWorkerDocUrl,
  writeWorkerPanelOpen,
  type WorkspaceHostStats,
  type WorkspaceSubscription,
  type WorkspaceThresholds,
  type WorkspaceWorkerUnit,
} from "./WorkerPanel"
import { DocPreview, type DocQuotePayload } from "./DocPreview"
import {
  DEFAULT_DOC_TAB,
  DOC_TAB_RULES,
  buildDynamicUnitTabs,
  inferTab,
  resolveActiveUnitId,
  sectionsForUnitTab,
  type DocTab,
  type PortalUnit,
  type TabSection,
  type TabSourceItem,
} from "../docs/tabs.ts"
import { createBreadcrumbs } from "../docs/kinds.ts"

import {
  RESERVED_LEDGER_STEMS,
  isReservedLedgerStem,
  makeClientRequestId,
} from "../work/work-ledger-view.ts"
import type { DocTreeNode } from "../docs/markdown.ts"
import { formatDecisionTimestamp, WORKSPACE_DECISIONS_CHANGED_EVENT } from "../decisions/decisions-client.ts"
import { useLocale, useT } from "../i18n/provider.tsx"
import type { Locale } from "../i18n/types.ts"

export { RESERVED_LEDGER_STEMS, isReservedLedgerStem, makeClientRequestId, sanitizeWorkerDocUrl }

export type WorkspaceTab = "docs" | "schedule" | "decisions" | "work"

export interface PortalTreeNode {
  name: string
  path?: string
  type?: "file" | "directory" | "dir"
  title?: string
  children?: PortalTreeNode[]
}

export interface WorkspaceDocSource {
  name: string
  label?: string
  tree?: PortalTreeNode[]
  tab?: DocTab
}

export interface WorkspaceDocFile {
  name: string
  path: string
  title?: string
}

export interface WorkspaceDocsState {
  sources: WorkspaceDocSource[]
  units?: PortalUnit[]
  source: string
  path: string
  folders: string[]
  files: WorkspaceDocFile[]
}

export type WorkspaceScheduleLayer = "personal" | "agent" | "group" | "company"
export type WorkspaceScheduleFilter = "all" | "personal" | "agent" | "group" | "company"
export type WorkspaceScheduleKind = "personal" | "agent" | "milestone" | "company"

export interface WorkspaceScheduleLayers {
  personal: boolean
  milestone: boolean
  agent: boolean
  group: boolean
}

export const DEFAULT_WORKSPACE_SCHEDULE_LAYERS: WorkspaceScheduleLayers = {
  personal: true,
  milestone: false,
  agent: false,
  group: false,
}

export const WORKSPACE_SCHEDULE_LAYERS_STORAGE_KEY = "portal.workspace.scheduleLayers.v2"

export function normalizeWorkspaceScheduleLayers(value: unknown): WorkspaceScheduleLayers {
  if (!value || typeof value !== "object") return { ...DEFAULT_WORKSPACE_SCHEDULE_LAYERS }
  const v = value as Record<string, unknown>
  return {
    personal: typeof v.personal === "boolean" ? v.personal : true,
    milestone: typeof v.milestone === "boolean" ? v.milestone : false,
    agent: typeof v.agent === "boolean" ? v.agent : false,
    group: typeof v.group === "boolean" ? v.group : false,
  }
}

export function readStoredWorkspaceScheduleLayers(
  storage?: Pick<Storage, "getItem"> | null,
): WorkspaceScheduleLayers {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null)
    const raw = store?.getItem(WORKSPACE_SCHEDULE_LAYERS_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_WORKSPACE_SCHEDULE_LAYERS }
    return normalizeWorkspaceScheduleLayers(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_WORKSPACE_SCHEDULE_LAYERS }
  }
}

export function writeStoredWorkspaceScheduleLayers(
  layers: WorkspaceScheduleLayers,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null)
    store?.setItem(WORKSPACE_SCHEDULE_LAYERS_STORAGE_KEY, JSON.stringify(normalizeWorkspaceScheduleLayers(layers)))
  } catch {}
}

export interface WorkspaceScheduleItem {
  id: string
  title: string
  start?: string
  end?: string
  startDate?: string
  start_at?: string
  date?: string
  endDate?: string
  end_at?: string
  category?: string
  kind?: string
  source?: string
  layer?: WorkspaceScheduleLayer
  role?: string
  regularScheduleId?: string | null
  scheduleType?: string
}

export interface WorkspaceDecisionItem {
  id: string
  title: string
  status: string
  kind?: string
  detail?: string | null
  fullDetail?: string | null
  url?: string | null
  displayId?: string | null
  actor?: string | null
  method?: string | null
  source?: string
  createdAt?: string | null
  updatedAt?: string | null
}

export interface WorkspaceWorkLiveThread {
  id: string
  role: string
  parentId: string | null
  parentTitle: string | null
  workerName: string
  tool?: string | null
  startedAt: string | null
  source?: string
}

export interface WorkspaceWorkResultLink {
  kind?: string | null
  label?: string | null
  displayPath?: string | null
  href?: string | null
  source?: string | null
  path?: string | null
}

export interface WorkspaceWorkItem {
  id: string
  title: string
  role: string
  status: string
  due?: string | null
  dueDate?: string | null
  group_id?: string | null
  group?: string | null
  owner?: string | null
  note?: string | null
  quote?: string | null
  sourceUrl?: string | null
  resultLinks?: WorkspaceWorkResultLink[] | null
  humanAction?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  workerName?: string | null
  activeWorkerName?: string | null
  scheduleType?: "once" | "ongoing" | "recurring" | "undecided"
  scheduleScope?: "personal" | "agent" | "group"
  nextRunAt?: string | null
  runCount?: number
  regularScheduleId?: string | null
  projectedDates?: string[]
}

export function workItemIsInProgress(item: Pick<WorkspaceWorkItem, "status">): boolean {
  return item.status === "open" || item.status === "in_progress" || item.status === "review_pending" || item.status === "interrupted"
}

export interface WorkspaceWorkGroupSummary {
  total: number
  inProgress: number
  pending: number
  interrupted: number
  done: number
}

export interface WorkspaceWorkSnapshot {
  items: WorkspaceWorkItem[]
  liveThreads: WorkspaceWorkLiveThread[]
  maxSubagents: number | null
  activeSubagents: number | null
  systemdProbeOk: boolean | null
  workers: WorkspaceWorkerUnit[]
  host: WorkspaceHostStats | null
  subscription: WorkspaceSubscription | null
  subscriptions: WorkspaceSubscriptionEntry[]
  thresholds: WorkspaceThresholds
  roles: string[]
  summary: {
    total: number
    waiting: number
    open: number
    in_progress: number
    waiting_human: number
    escalated_human: number
    interrupted: number
    review_pending: number
    done: number
    dropped: number
    processing: number
    byGroup: Record<string, WorkspaceWorkGroupSummary> | null
  } | null
}

export interface WorkspaceInitialData {
  docs?: WorkspaceDocsState
  schedule?: WorkspaceScheduleItem[]
  decisions?: WorkspaceDecisionItem[]
  work?: WorkspaceWorkItem[]
}

const FULL_PAGE_HREF: Record<WorkspaceTab, string> = {
  docs: "/docs",
  schedule: "/schedule",
  decisions: "/decisions",
  work: "/work",
}

export function formatWorkspaceCite(
  tab: WorkspaceTab,
  item: { title: string; meta?: string; href?: string },
  locale: Locale = "ko",
): string {
  const prefixMap: Record<WorkspaceTab, string> =
    locale === "en"
      ? { docs: "Doc", schedule: "Schedule", decisions: "Decision", work: "Work" }
      : { docs: "문서", schedule: "일정", decisions: "결정", work: "작업" }
  const prefix = prefixMap[tab]
  const label = item.href ? `[${item.title}](${item.href})` : item.title
  const suffix = item.meta ? ` (${item.meta})` : ""
  return `- [${prefix}] ${label}${suffix}`
}

export interface PortalFolderEntry {
  name: string
  path?: string
  type?: "file" | "directory" | "dir"
  title?: string
}

export function parsePortalSourcesResponse(
  json: { sources?: Array<{ id?: string; name?: string; title?: string; label?: string; tab?: DocTab; tree?: PortalTreeNode[] }> } | null | undefined,
): WorkspaceDocSource[] {
  if (!Array.isArray(json?.sources)) return []
  const parsed = json.sources
    .map((s) => {
      const name = typeof s?.id === "string" && s.id ? s.id : typeof s?.name === "string" ? s.name : ""
      if (!name) return null
      const label = typeof s?.title === "string" && s.title ? s.title : s?.label
      const tree = Array.isArray(s?.tree) ? s.tree : undefined
      const tab = s?.tab
      return { name, ...(label ? { label } : {}), ...(tree ? { tree } : {}), ...(tab ? { tab } : {}) }
    })
    .filter((s): s is WorkspaceDocSource => s !== null)
  if (parsed.length > 1) {
    const nonEmpty = parsed.filter((s) => !Array.isArray(s.tree) || s.tree.length > 0)
    if (nonEmpty.length > 0) return nonEmpty
  }
  return parsed
}

function normalizePortalTreeToDocTree(nodes: PortalTreeNode[], prefix = ""): DocTreeNode[] {
  const out: DocTreeNode[] = []
  for (const node of nodes) {
    if (!node || typeof node.name !== "string") continue
    const fullPath = node.path ?? (prefix ? `${prefix}/${node.name}` : node.name)
    const isDir = node.type === "directory" || node.type === "dir" || Array.isArray(node.children)
    if (isDir) {
      out.push({
        name: node.name,
        path: fullPath,
        type: "directory",
        children: normalizePortalTreeToDocTree(node.children ?? [], fullPath),
      })
    } else {
      out.push({
        name: node.name,
        path: fullPath,
        type: "file",
        ...(typeof node.title === "string" && node.title ? { title: node.title } : {}),
      })
    }
  }
  return out
}

function toTabSourceItems(sources: WorkspaceDocSource[]): TabSourceItem[] {
  return sources
    .filter((s) => Array.isArray(s.tree))
    .map((s) => ({
      id: s.name,
      title: s.label ?? s.name,
      tree: normalizePortalTreeToDocTree(s.tree ?? []),
      ...(s.tab ? { tab: s.tab } : {}),
    }))
}

export function pickDefaultDocFromSections(sections: TabSection[]): FlattenedPortalDoc | null {
  for (const sec of sections) {
    const picked = pickDefaultDoc({
      name: sec.sourceId,
      label: sec.title,
      tree: sec.tree as unknown as PortalTreeNode[],
    })
    if (picked) return picked
  }
  return null
}

export function findDeveloperDocsTarget(
  sources: WorkspaceDocSource[],
): { source: string; path: string } | null {
  for (const src of sources) {
    if (!Array.isArray(src.tree)) continue
    const hasDeveloperDir = src.tree.some(
      (node) => (node.type === "dir" || node.type === "directory") && node.name === "developer",
    )
    if (hasDeveloperDir) {
      return { source: src.name, path: "developer" }
    }
  }
  return null
}

function treeContainsFolder(tree: readonly PortalTreeNode[] | undefined, folderPath: string): boolean {
  if (!folderPath) return true
  let nodes = tree ?? []
  for (const seg of folderPath.split("/").filter(Boolean)) {
    const next = nodes.find((n) => (n.type === "directory" || n.type === "dir") && n.name === seg)
    if (!next) return false
    nodes = Array.isArray(next.children) ? next.children : []
  }
  return true
}

export function resolveWorkspaceFolderTarget(params: {
  sourceId: string
  folderPath: string
  tabSources: TabSourceItem[]
  units?: readonly PortalUnit[]
  currentTab: string
  locale: Locale
}): {
  tabId: string
  drilldown: { sourceId: string; unclassified: boolean; path: string } | null
} {
  const { sourceId, folderPath, tabSources, units, currentTab, locale } = params
  const cleanPath = folderPath.replace(/^\/+|\/+$/g, "")
  const srcItem = tabSources.find((s) => s.id === sourceId)
  const resolvedTab =
    units && units.length > 0
      ? (resolveActiveUnitId(null, sourceId, cleanPath, units) ?? currentTab)
      : inferTab(sourceId, cleanPath, undefined, DOC_TAB_RULES, srcItem?.tab)
  if (!cleanPath) {
    return { tabId: resolvedTab, drilldown: null }
  }
  const allTabIds =
    units && units.length > 0 ? units.map((u) => u.id) : (["common", "brand", "developer"] as const)
  const candidateTabs: string[] = []
  for (const id of [resolvedTab, currentTab, ...allTabIds]) {
    if (id && !candidateTabs.includes(id)) candidateTabs.push(id)
  }
  for (const tabId of candidateTabs) {
    const sections = sectionsForUnitTab(tabSources, units, tabId, locale)
    const exactSec = sections.find(
      (s) => s.sourceId === sourceId && treeContainsFolder(s.tree as unknown as PortalTreeNode[], cleanPath),
    )
    if (exactSec) {
      return {
        tabId,
        drilldown: { sourceId, unclassified: exactSec.unclassified, path: cleanPath },
      }
    }
  }
  return { tabId: resolvedTab, drilldown: null }
}

function listFromTree(tree: PortalTreeNode[], folderPath: string): { folders: string[]; files: WorkspaceDocFile[] } {
  let nodes = tree
  if (folderPath) {
    for (const seg of folderPath.split("/").filter(Boolean)) {
      const next = nodes.find((n) => (n.type === "directory" || n.type === "dir") && n.name === seg)
      nodes = Array.isArray(next?.children) ? next.children : []
    }
  }
  return parsePortalFolderResponse({ entries: nodes }, folderPath)
}

export function parsePortalFolderResponse(
  json: {
    entries?: PortalFolderEntry[]
    folders?: Array<string | { name: string; path?: string }>
    files?: Array<string | { name: string; path?: string; title?: string }>
  } | null | undefined,
  folderPath: string,
): { folders: string[]; files: WorkspaceDocFile[] } {
  if (Array.isArray(json?.entries)) {
    const folders: string[] = []
    const files: WorkspaceDocFile[] = []
    for (const entry of json.entries) {
      if (!entry || typeof entry.name !== "string") continue
      if (entry.type === "directory" || entry.type === "dir") {
        folders.push(entry.name)
      } else {
        files.push({
          name: entry.name,
          path: entry.path ?? (folderPath ? `${folderPath}/${entry.name}` : entry.name),
          ...(typeof entry.title === "string" && entry.title ? { title: entry.title } : {}),
        })
      }
    }
    return { folders, files }
  }
  const folders = (Array.isArray(json?.folders) ? json.folders : []).map((f) => (typeof f === "string" ? f : f.name))
  const files = (Array.isArray(json?.files) ? json.files : []).map((f) => {
    if (typeof f === "string") {
      return { name: f, path: folderPath ? `${folderPath}/${f}` : f }
    }
    return {
      name: f.name,
      path: f.path ?? (folderPath ? `${folderPath}/${f.name}` : f.name),
      ...(typeof f.title === "string" && f.title ? { title: f.title } : {}),
    }
  })
  return { folders, files }
}

export const DOCS_VIEW_MODE_STORAGE_KEY = "naia.docs.viewMode"
export type DocsViewMode = "auto" | "doc" | "explorer"

function readStoredDocsViewMode(): DocsViewMode {
  if (typeof window === "undefined") return "auto"
  try {
    const raw = window.localStorage?.getItem(DOCS_VIEW_MODE_STORAGE_KEY)
    if (raw === "doc" || raw === "explorer" || raw === "auto") return raw
  } catch {}
  return "auto"
}

function writeStoredDocsViewMode(mode: DocsViewMode): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage?.setItem(DOCS_VIEW_MODE_STORAGE_KEY, mode)
  } catch {}
}

export function normalizeNewDocPath(folderPath: string, rawName: string): string {
  const cleaned = rawName.trim().replace(/^\/+/, "").replace(/\/+$/, "")
  if (!cleaned) return ""
  const withExt = cleaned.toLowerCase().endsWith(".md") ? cleaned : `${cleaned}.md`
  const prefix = folderPath.trim().replace(/^\/+/, "").replace(/\/+$/, "")
  return prefix ? `${prefix}/${withExt}` : withExt
}

export interface FlattenedPortalDoc {
  source: string
  name: string
  path: string
  title?: string
}

export function flattenPortalTree(
  sources: WorkspaceDocSource[],
  activeSource?: string,
): FlattenedPortalDoc[] {
  const out: FlattenedPortalDoc[] = []
  const targetSources = activeSource
    ? sources.filter((s) => s.name === activeSource)
    : sources

  const walk = (sourceName: string, nodes: PortalTreeNode[] | undefined, prefix: string) => {
    if (!Array.isArray(nodes)) return
    for (const node of nodes) {
      if (!node || typeof node.name !== "string") continue
      const fullPath = node.path ?? (prefix ? `${prefix}/${node.name}` : node.name)
      if (node.type === "directory" || node.type === "dir" || Array.isArray(node.children)) {
        walk(sourceName, node.children, fullPath)
      } else {
        out.push({
          source: sourceName,
          name: node.name,
          path: fullPath,
          ...(typeof node.title === "string" && node.title ? { title: node.title } : {}),
        })
      }
    }
  }

  for (const src of targetSources) {
    if (!src || typeof src.name !== "string") continue
    walk(src.name, src.tree, "")
  }
  return out
}

export function filterFlattenedDocs(
  docs: FlattenedPortalDoc[],
  query: string,
  limit = 40,
): FlattenedPortalDoc[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const matches: FlattenedPortalDoc[] = []
  for (const doc of docs) {
    const haystack = `${doc.title ?? ""} ${doc.name} ${doc.path}`.toLowerCase()
    if (haystack.includes(q)) {
      matches.push(doc)
      if (matches.length >= limit) break
    }
  }
  return matches
}

export function pickDefaultDoc(
  source: WorkspaceDocSource | null | undefined,
): FlattenedPortalDoc | null {
  if (!source) return null
  const docs = flattenPortalTree([source])
  if (docs.length === 0) return null

  const depth = (p: string) => p.split("/").length
  const readmes = docs
    .filter((d) => d.name.toLowerCase() === "readme.md")
    .sort((a, b) => depth(a.path) - depth(b.path))
  if (readmes.length > 0) return readmes[0]

  const indexes = docs
    .filter((d) => d.name.toLowerCase() === "index.md")
    .sort((a, b) => depth(a.path) - depth(b.path))
  if (indexes.length > 0) return indexes[0]

  const firstMd = docs.find((d) => d.name.toLowerCase().endsWith(".md"))
  return firstMd ?? null
}

export function resolveAutoSelectedDocKey({
  hasInitialDocs,
  userBrowsingList,
  selectedDocKey,
  source,
}: {
  hasInitialDocs: boolean
  userBrowsingList: boolean
  selectedDocKey: string | null
  source: WorkspaceDocSource | null | undefined
}): string | null {
  if (selectedDocKey) return selectedDocKey
  if (hasInitialDocs || userBrowsingList) return null
  const picked = pickDefaultDoc(source)
  return picked ? `/d/${picked.source}/${picked.path}` : null
}

export function parsePortalLedgerResponse(
  json: { items?: WorkspaceWorkItem[] } | null | undefined,
): WorkspaceWorkItem[] {
  const items = Array.isArray(json?.items) ? json.items.filter((item) => !isReservedLedgerStem(item.role)) : []
  const open = items.filter((c) => c.status !== "done" && c.status !== "dropped" && !isReservedLedgerStem(c.role))
  return open.length > 0 ? open.slice(0, 25) : items.slice(0, 15)
}

function asFiniteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function asPctOrNull(value: unknown): number | null {
  const n = asFiniteOrNull(value)
  return n !== null && n >= 0 && n <= 100 ? n : null
}

function asIsoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null
  return Number.isFinite(Date.parse(value.trim())) ? value.trim() : null
}

export function parseSnapshotWorkers(json: { workerUnits?: unknown }): WorkspaceWorkerUnit[] {
  const raw = (json as { workerUnits?: unknown }).workerUnits
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: WorkspaceWorkerUnit[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue
    const rec = entry as Record<string, unknown>
    const unit = typeof rec.unit === "string" && rec.unit.trim() ? rec.unit.trim() : null
    const role = typeof rec.role === "string" && rec.role.trim() ? rec.role.trim() : null
    if (!unit || !role || isReservedLedgerStem(role) || seen.has(unit)) continue
    seen.add(unit)
    out.push({
      unit,
      role,
      description: typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : unit,
      startedAt: asIsoOrNull(rec.startedAt),
      cpuPct: typeof rec.cpuPct === "number" && rec.cpuPct >= 0 ? rec.cpuPct : null,
      memMb: typeof rec.memMb === "number" && rec.memMb >= 0 ? rec.memMb : null,
      title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : null,
      stage: typeof rec.stage === "string" && rec.stage.trim() ? rec.stage.trim() : null,
      docUrl: sanitizeWorkerDocUrl(rec.docUrl ?? rec.doc_url),
      originUrl: sanitizeWorkerDocUrl(rec.originUrl ?? rec.origin_url),
      cardId:
        typeof rec.cardId === "string" && rec.cardId.trim()
          ? rec.cardId.trim()
          : typeof rec.card_id === "string" && rec.card_id.trim()
            ? rec.card_id.trim()
            : null,
      parentCardId:
        typeof rec.parentCardId === "string" && rec.parentCardId.trim()
          ? rec.parentCardId.trim()
          : typeof rec.parent_card_id === "string" && rec.parent_card_id.trim()
            ? rec.parent_card_id.trim()
            : null,
    })
  }
  return out
}

export function parseSnapshotHost(json: { hostStats?: unknown }): WorkspaceHostStats | null {
  const raw = (json as { hostStats?: unknown }).hostStats
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const cpu = (rec.cpu && typeof rec.cpu === "object" ? rec.cpu : {}) as Record<string, unknown>
  const ram = (rec.ram && typeof rec.ram === "object" ? rec.ram : {}) as Record<string, unknown>
  const disksRaw = Array.isArray(rec.disks) ? rec.disks : []
  const disks: WorkspaceHostStats["disks"] = []
  for (const entry of disksRaw) {
    if (!entry || typeof entry !== "object") continue
    const d = entry as Record<string, unknown>
    if (typeof d.mount !== "string" || !d.mount.trim()) continue
    disks.push({
      mount: d.mount.trim(),
      totalGb: asFiniteOrNull(d.totalGb) !== null && (d.totalGb as number) >= 0 ? (d.totalGb as number) : null,
      usedGb: asFiniteOrNull(d.usedGb) !== null && (d.usedGb as number) >= 0 ? (d.usedGb as number) : null,
      pct: asPctOrNull(d.pct),
    })
  }
  return {
    cpu: {
      cores: typeof cpu.cores === "number" && Number.isInteger(cpu.cores) && cpu.cores >= 0 ? cpu.cores : 0,
      load1: asFiniteOrNull(cpu.load1),
      load5: asFiniteOrNull(cpu.load5),
      busyPct: asPctOrNull(cpu.busyPct),
    },
    ram: {
      totalMb: asFiniteOrNull(ram.totalMb) !== null && (ram.totalMb as number) >= 0 ? (ram.totalMb as number) : null,
      usedMb: asFiniteOrNull(ram.usedMb) !== null && (ram.usedMb as number) >= 0 ? (ram.usedMb as number) : null,
      availMb: asFiniteOrNull(ram.availMb) !== null && (ram.availMb as number) >= 0 ? (ram.availMb as number) : null,
      pct: asPctOrNull(ram.pct),
    },
    disks,
    observedAt: asIsoOrNull(rec.observedAt),
  }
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

export function parseSnapshotSubscriptions(json: { subscriptions?: unknown }): WorkspaceSubscriptionEntry[] {
  const raw = (json as { subscriptions?: unknown }).subscriptions
  if (!Array.isArray(raw)) return []
  const out: WorkspaceSubscriptionEntry[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const provider = typeof rec.provider === "string" && rec.provider.trim() ? rec.provider.trim() : null
    if (!provider) continue
    const pick = (...keys: string[]): unknown => {
      for (const key of keys) {
        if (rec[key] !== undefined) return rec[key]
      }
      return undefined
    }
    const modelGroupRaw = pick("modelGroup", "model_group")
    out.push({
      provider,
      modelGroup: typeof modelGroupRaw === "string" && modelGroupRaw.trim() ? modelGroupRaw.trim() : null,
      windowUsedPct: asPctOrNull(pick("windowUsedPct", "window_used_pct", "muse_window_pct", "window_pct")),
      weeklyUsedPct: asPctOrNull(pick("weeklyUsedPct", "weekly_used_pct", "muse_weekly_pct", "weekly_pct")),
      windowRemainingPct: asPctOrNull(pick("windowRemainingPct", "window_remaining_pct", "remaining_window_pct")),
      weeklyRemainingPct: asPctOrNull(pick("weeklyRemainingPct", "weekly_remaining_pct", "remaining_weekly_pct")),
      windowResetAt: asIsoOrNull(pick("windowResetAt", "window_reset_at")),
      weeklyResetAt: asIsoOrNull(pick("weeklyResetAt", "weekly_reset_at")),
      stale: rec.stale === true,
      reason: typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : null,
      observedAt: asIsoOrNull(pick("observedAt", "observed_at")),
    })
  }
  return out
}

export function parseSnapshotSubscription(json: { subscription?: unknown }): WorkspaceSubscription | null {
  const raw = (json as { subscription?: unknown }).subscription
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const out: WorkspaceSubscription = {
    museWindowPct: asPctOrNull(rec.museWindowPct),
    museWeeklyPct: asPctOrNull(rec.museWeeklyPct),
    stale: rec.stale === true,
    reason: typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : null,
    observedAt: asIsoOrNull(rec.observedAt),
  }
  if (rec.provider !== undefined) {
    out.provider = typeof rec.provider === "string" && rec.provider.trim() ? rec.provider.trim() : null
  }
  if (rec.remainingWindowPct !== undefined) {
    out.remainingWindowPct = asPctOrNull(rec.remainingWindowPct)
  }
  if (rec.remainingWeeklyPct !== undefined) {
    out.remainingWeeklyPct = asPctOrNull(rec.remainingWeeklyPct)
  }
  return out
}

export function parseSnapshotThresholds(json: { thresholds?: unknown }): WorkspaceThresholds {
  const empty: WorkspaceThresholds = { cpuPct: null, ramPct: null, diskPct: null, subPct: null, staleAfterSec: null }
  const raw = (json as { thresholds?: unknown }).thresholds
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty
  const rec = raw as Record<string, unknown>
  const warn = (v: unknown) => {
    const n = asFiniteOrNull(v)
    return n !== null && n > 0 && n <= 100 ? n : null
  }
  const secs = asFiniteOrNull(rec.staleAfterSec)
  return {
    cpuPct: warn(rec.cpuPct),
    ramPct: warn(rec.ramPct),
    diskPct: warn(rec.diskPct),
    subPct: warn(rec.subPct),
    staleAfterSec: secs !== null && secs > 0 ? secs : null,
  }
}

export function parsePortalLedgerSnapshot(
  json: {
    items?: WorkspaceWorkItem[]
    liveThreads?: WorkspaceWorkLiveThread[]
    maxSubagents?: number | null
    activeSubagents?: unknown
    systemdProbeOk?: unknown
    workerUnits?: unknown
    hostStats?: unknown
    subscription?: unknown
    subscriptions?: unknown
    thresholds?: unknown
    roles?: string[]
    summary?: {
      total?: number
      waiting?: number
      open?: number
      in_progress?: number
      waiting_human?: number
      escalated_human?: number
      interrupted?: number
      review_pending?: number
      done?: number
      dropped?: number
      processing?: number
      byGroup?: Record<string, { total?: number; inProgress?: number; pending?: number; interrupted?: number; done?: number } | null> | null
    }
  } | null | undefined,
): WorkspaceWorkSnapshot {
  const rawItems = Array.isArray(json?.items) ? json.items.filter((item) => !isReservedLedgerStem(item.role)) : []
  const activeItems = rawItems.filter((c) => c.status !== "done" && c.status !== "dropped").slice(0, 25)
  const closedItems = rawItems.filter((c) => c.status === "done" || c.status === "dropped").slice(0, 15)
  const items = [...activeItems, ...closedItems]
  const liveThreads: WorkspaceWorkLiveThread[] = Array.isArray(json?.liveThreads)
    ? json.liveThreads
    : rawItems
        .filter((it) => (it.status === "open" || it.status === "in_progress" || it.status === "review_pending") && Boolean(it.workerName || it.activeWorkerName))
        .map((it) => ({
          id: it.id,
          role: it.role,
          parentId: it.id,
          parentTitle: it.title,
          workerName: (it.workerName || it.activeWorkerName || it.id) as string,
          startedAt: null,
        }))
  const rawSummary = json?.summary
  const numOr = (value: unknown, fallback: number): number => (typeof value === "number" ? value : fallback)
  const parseByGroup = (raw: unknown): Record<string, WorkspaceWorkGroupSummary> | null => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
    const out: Record<string, WorkspaceWorkGroupSummary> = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!key || value === null || typeof value !== "object" || Array.isArray(value)) continue
      const rec = value as Record<string, unknown>
      out[key] = {
        total: numOr(rec.total, 0),
        inProgress: numOr(rec.inProgress, 0),
        pending: numOr(rec.pending, 0),
        interrupted: numOr(rec.interrupted, 0),
        done: numOr(rec.done, 0),
      }
    }
    return Object.keys(out).length > 0 ? out : null
  }
  const summary =
    rawSummary && typeof rawSummary === "object"
      ? {
          total: typeof rawSummary.total === "number" ? rawSummary.total : rawItems.length,
          waiting: typeof rawSummary.waiting === "number" ? rawSummary.waiting : 0,
          open: typeof rawSummary.open === "number" ? rawSummary.open : 0,
          in_progress: typeof rawSummary.in_progress === "number" ? rawSummary.in_progress : 0,
          waiting_human: typeof rawSummary.waiting_human === "number" ? rawSummary.waiting_human : 0,
          escalated_human: typeof rawSummary.escalated_human === "number" ? rawSummary.escalated_human : 0,
          interrupted: typeof rawSummary.interrupted === "number" ? rawSummary.interrupted : 0,
          review_pending: typeof rawSummary.review_pending === "number" ? rawSummary.review_pending : 0,
          done: typeof rawSummary.done === "number" ? rawSummary.done : 0,
          dropped: typeof rawSummary.dropped === "number" ? rawSummary.dropped : 0,
          processing: typeof rawSummary.processing === "number" ? rawSummary.processing : liveThreads.length,
          byGroup: parseByGroup((rawSummary as { byGroup?: unknown }).byGroup),
        }
      : null
  const activeSubagents =
    typeof json?.activeSubagents === "number" && Number.isInteger(json.activeSubagents) && json.activeSubagents >= 0
      ? json.activeSubagents
      : null
  const systemdProbeOk = typeof json?.systemdProbeOk === "boolean" ? json.systemdProbeOk : null
  return {
    items,
    liveThreads,
    maxSubagents: typeof json?.maxSubagents === "number" && json.maxSubagents > 0 ? json.maxSubagents : null,
    activeSubagents,
    systemdProbeOk,
    workers: parseSnapshotWorkers(json ?? {}),
    host: parseSnapshotHost(json ?? {}),
    subscription: parseSnapshotSubscription(json ?? {}),
    subscriptions: parseSnapshotSubscriptions(json ?? {}),
    thresholds: parseSnapshotThresholds(json ?? {}),
    roles: Array.isArray(json?.roles)
      ? json.roles
          .map((r) => (typeof r === "string" ? r.trim() : ""))
          .filter((r) => r.length > 0 && !isReservedLedgerStem(r))
      : [],
    summary,
  }
}

export interface CalendarGridCell {
  dateStr: string
  day: number
  inCurrentMonth: boolean
}

export function buildCalendarMonthGrid(year: number, monthIndex0: number): CalendarGridCell[] {
  const firstOfMonth = new Date(Date.UTC(year, monthIndex0, 1))
  const startDow = firstOfMonth.getUTCDay()
  const daysInMonth = new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate()
  const totalCells = Math.max(35, Math.ceil((startDow + daysInMonth) / 7) * 7)
  const cells: CalendarGridCell[] = []
  for (let i = 0; i < totalCells; i++) {
    const d = new Date(Date.UTC(year, monthIndex0, 1 - startDow + i))
    const y = d.getUTCFullYear()
    const m = d.getUTCMonth()
    const day = d.getUTCDate()
    const dateStr = `${y}-${String(m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`
    cells.push({
      dateStr,
      day,
      inCurrentMonth: y === year && m === monthIndex0,
    })
  }
  return cells
}

function extractYmd(raw?: string | null): string {
  if (!raw) return ""
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim())
  return m ? m[1] : ""
}

function extractScheduleDateKey(item: WorkspaceScheduleItem): string {
  return extractYmd(item.startDate ?? item.start_at ?? item.start ?? item.date ?? "")
}

function extractScheduleEndKey(item: WorkspaceScheduleItem): string {
  return extractYmd(item.endDate ?? item.end_at ?? item.end ?? "")
}

function parseYmdUtcMs(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number)
  return Date.UTC(y, m - 1, d)
}

function formatUtcMsYmd(ms: number): string {
  const dt = new Date(ms)
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0")
  const d = String(dt.getUTCDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

const MILESTONE_TITLE_RE = /\bmilestone\b|마일스톤|\[MS\]|^MS[-\s]?\d|^M\d+\s*[:\-–—]|^\[M\d+\]/i

export function classifyWorkspaceScheduleKind(item: WorkspaceScheduleItem): WorkspaceScheduleKind {
  const layer = (item.layer ?? "").trim().toLowerCase()
  const kind = (item.kind ?? "").trim().toLowerCase()
  const category = (item.category ?? "").trim().toLowerCase()
  const source = (item.source ?? "").trim().toLowerCase()

  if (layer === "personal" || kind === "personal" || category === "personal" || source === "personal") {
    return "personal"
  }
  if (layer === "agent" || kind === "agent" || category === "agent") {
    return "agent"
  }
  if (
    kind.includes("milestone") ||
    kind.includes("마일스톤") ||
    category.includes("milestone") ||
    category.includes("마일스톤") ||
    source.includes("milestone") ||
    source.includes("마일스톤") ||
    MILESTONE_TITLE_RE.test(item.title ?? "")
  ) {
    return "milestone"
  }
  return "company"
}

export function expandScheduleSpanDates(
  item: WorkspaceScheduleItem,
  fromYmd?: string,
  toYmd?: string,
): string[] {
  const startYmd = extractScheduleDateKey(item)
  if (!startYmd) return []
  const rawEnd = extractScheduleEndKey(item)
  const endYmd = rawEnd && rawEnd >= startYmd ? rawEnd : startYmd

  const clampFrom = extractYmd(fromYmd)
  const clampTo = extractYmd(toYmd)
  const effectiveStart = clampFrom && clampFrom > startYmd ? clampFrom : startYmd
  const effectiveEnd = clampTo && clampTo < endYmd ? clampTo : endYmd
  if (effectiveStart > effectiveEnd) return []

  const dates: string[] = []
  const DAY_MS = 86_400_000
  const startMs = parseYmdUtcMs(effectiveStart)
  const endMs = parseYmdUtcMs(effectiveEnd)
  const maxDays = 366
  for (let ms = startMs, count = 0; ms <= endMs && count < maxDays; ms += DAY_MS, count += 1) {
    dates.push(formatUtcMsYmd(ms))
  }
  return dates
}

const SCHEDULE_KIND_ORDER: Record<WorkspaceScheduleKind, number> = {
  personal: 0,
  agent: 1,
  milestone: 2,
  company: 3,
}

export function sortWorkspaceScheduleItems(items: readonly WorkspaceScheduleItem[]): WorkspaceScheduleItem[] {
  return [...items].sort((a, b) => {
    const rankDiff =
      SCHEDULE_KIND_ORDER[classifyWorkspaceScheduleKind(a)] - SCHEDULE_KIND_ORDER[classifyWorkspaceScheduleKind(b)]
    if (rankDiff !== 0) return rankDiff
    const aStart = (a.startDate ?? a.start_at ?? a.start ?? a.date ?? "").trim()
    const bStart = (b.startDate ?? b.start_at ?? b.start ?? b.date ?? "").trim()
    if (aStart !== bStart) return aStart.localeCompare(bStart)
    return (a.title ?? "").localeCompare(b.title ?? "")
  })
}

export function groupScheduleByDate(
  items: WorkspaceScheduleItem[],
  fromYmd?: string,
  toYmd?: string,
): Record<string, WorkspaceScheduleItem[]> {
  const grouped: Record<string, WorkspaceScheduleItem[]> = {}
  for (const item of items) {
    const dates = expandScheduleSpanDates(item, fromYmd, toYmd)
    for (const key of dates) {
      if (!grouped[key]) grouped[key] = []
      grouped[key].push(item)
    }
  }
  for (const key of Object.keys(grouped)) {
    grouped[key] = sortWorkspaceScheduleItems(grouped[key])
  }
  return grouped
}

export interface CalendarWeekSpanBar {
  event: WorkspaceScheduleItem
  startCol: number
  span: number
  lane: number
  continuesLeft: boolean
  continuesRight: boolean
  clampedStart: string
  clampedEnd: string
}

export function layoutWeekSpanBars(
  weekCells: CalendarGridCell[],
  events: WorkspaceScheduleItem[],
  maxLanes = 3,
): { bars: CalendarWeekSpanBar[]; hiddenByCol: number[] } {
  const hiddenByCol = [0, 0, 0, 0, 0, 0, 0]
  if (weekCells.length === 0 || events.length === 0) {
    return { bars: [], hiddenByCol }
  }
  const weekStart = weekCells[0].dateStr
  const weekEnd = weekCells[weekCells.length - 1].dateStr
  const colIndexByDate = new Map<string, number>()
  for (let i = 0; i < weekCells.length; i += 1) {
    colIndexByDate.set(weekCells[i].dateStr, i + 1)
  }

  const candidates: Array<{
    event: WorkspaceScheduleItem
    startYmd: string
    endYmd: string
    durationMs: number
  }> = []

  for (const event of events) {
    const startYmd = extractScheduleDateKey(event)
    if (!startYmd) continue
    const rawEnd = extractScheduleEndKey(event)
    const endYmd = rawEnd && rawEnd >= startYmd ? rawEnd : startYmd
    if (endYmd <= startYmd) continue
    if (startYmd > weekEnd || endYmd < weekStart) continue
    candidates.push({
      event,
      startYmd,
      endYmd,
      durationMs: parseYmdUtcMs(endYmd) - parseYmdUtcMs(startYmd),
    })
  }

  candidates.sort((a, b) => {
    const rankDiff =
      SCHEDULE_KIND_ORDER[classifyWorkspaceScheduleKind(a.event)] -
      SCHEDULE_KIND_ORDER[classifyWorkspaceScheduleKind(b.event)]
    if (rankDiff !== 0) return rankDiff
    if (a.startYmd !== b.startYmd) return a.startYmd.localeCompare(b.startYmd)
    if (a.durationMs !== b.durationMs) return b.durationMs - a.durationMs
    return (a.event.title ?? "").localeCompare(b.event.title ?? "")
  })

  const laneEnds: number[] = []
  const bars: CalendarWeekSpanBar[] = []

  for (const cand of candidates) {
    const clampedStart = cand.startYmd < weekStart ? weekStart : cand.startYmd
    const clampedEnd = cand.endYmd > weekEnd ? weekEnd : cand.endYmd
    const startCol = colIndexByDate.get(clampedStart) ?? 1
    const endCol = colIndexByDate.get(clampedEnd) ?? weekCells.length
    const span = Math.max(1, endCol - startCol + 1)
    const continuesLeft = cand.startYmd < weekStart
    const continuesRight = cand.endYmd > weekEnd

    let lane = laneEnds.findIndex((lastEnd) => lastEnd < startCol)
    if (lane === -1) lane = laneEnds.length

    if (lane < maxLanes) {
      laneEnds[lane] = endCol
      bars.push({
        event: cand.event,
        startCol,
        span,
        lane,
        continuesLeft,
        continuesRight,
        clampedStart,
        clampedEnd,
      })
    } else {
      for (let c = startCol - 1; c < endCol && c < hiddenByCol.length; c += 1) {
        hiddenByCol[c] += 1
      }
    }
  }

  return { bars, hiddenByCol }
}

function formatScheduleDateLabel(item: WorkspaceScheduleItem): string {
  const startRaw = (item.startDate ?? item.start_at ?? item.start ?? item.date ?? "").trim()
  const startYmd = extractScheduleDateKey(item)
  const endYmd = extractScheduleEndKey(item)
  if (startYmd && endYmd && endYmd > startYmd) {
    return `${startYmd.slice(5)} ~ ${endYmd.slice(5)}`
  }
  return startRaw
}

function renderScheduleKindIcon(kind: WorkspaceScheduleKind, className = "w-3 h-3 shrink-0") {
  if (kind === "personal") return <User className={className} />
  if (kind === "agent") return <Bot className={className} />
  if (kind === "milestone") return <Flag className={className} />
  return <Building2 className={className} />
}

const SCHEDULE_KIND_STYLES: Record<
  WorkspaceScheduleKind,
  { badge: string; cellPill: string; legendText: string }
> = {
  personal: {
    badge: "border-emerald-500/40 bg-emerald-950/60 text-emerald-300",
    cellPill: "bg-emerald-900/70 text-emerald-100",
    legendText: "text-emerald-300",
  },
  agent: {
    badge: "border-violet-500/40 bg-violet-950/60 text-violet-300",
    cellPill: "bg-violet-900/70 text-violet-100",
    legendText: "text-violet-300",
  },
  milestone: {
    badge: "border-amber-500/40 bg-amber-950/60 text-amber-300",
    cellPill: "bg-amber-900/75 text-amber-100",
    legendText: "text-amber-300",
  },
  company: {
    badge: "border-blue-500/40 bg-blue-950/60 text-blue-300",
    cellPill: "bg-blue-900/70 text-blue-100",
    legendText: "text-blue-300",
  },
}

function extractYmdPrefix(raw: unknown): string {
  if (typeof raw !== "string") return ""
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim())
  return m ? m[1] : ""
}

export function normalizePersonalScheduleItems(
  rawItems: unknown,
  fromYmd: string,
  toYmd: string,
): WorkspaceScheduleItem[] {
  if (!Array.isArray(rawItems)) return []
  const out: WorkspaceScheduleItem[] = []
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue
    const rec = raw as Record<string, unknown>
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    const title = typeof rec.title === "string" ? rec.title.trim() : ""
    const startRaw =
      typeof rec.start === "string"
        ? rec.start.trim()
        : typeof rec.startDate === "string"
          ? rec.startDate.trim()
          : typeof rec.date === "string"
            ? rec.date.trim()
            : ""
    const startYmd = extractYmdPrefix(startRaw)
    if (!id || !title || !startYmd) continue
    const endRaw = typeof rec.end === "string" ? rec.end.trim() : typeof rec.endDate === "string" ? rec.endDate.trim() : ""
    const endYmd = extractYmdPrefix(endRaw) || startYmd
    if (endYmd < fromYmd || startYmd > toYmd) continue
    out.push({
      id,
      title,
      startDate: startRaw,
      endDate: endRaw || undefined,
      layer: "personal",
    })
  }
  return out
}

export function projectLedgerWorkToScheduleItems(
  ledgerItems: readonly WorkspaceWorkItem[],
  fromYmd: string,
  toYmd: string,
): WorkspaceScheduleItem[] {
  const out: WorkspaceScheduleItem[] = []
  for (const item of ledgerItems) {
    if (item.status === "done" || item.status === "dropped") continue
    const dates = Array.isArray(item.projectedDates) && item.projectedDates.length > 0
      ? item.projectedDates
      : item.dueDate
        ? [item.dueDate]
        : item.due
          ? [extractYmdPrefix(item.due)].filter(Boolean)
          : []
    const layer: WorkspaceScheduleLayer =
      item.scheduleScope === "personal"
        ? "personal"
        : item.scheduleScope === "group"
          ? "group"
          : "agent"
    for (const d of dates) {
      if (!d || d < fromYmd || d > toYmd) continue
      out.push({
        id: `ledger:${item.role}:${item.id}:${d}`,
        title: item.title,
        startDate: d,
        endDate: d,
        layer,
        kind: layer === "agent" ? "agent" : layer === "personal" ? "personal" : "group",
        role: item.role,
        regularScheduleId: item.regularScheduleId ?? null,
        scheduleType: item.scheduleType,
      })
    }
  }
  return out
}

export function mergeWorkspaceScheduleSources(
  personalItems: readonly WorkspaceScheduleItem[],
  companyItems: readonly WorkspaceScheduleItem[],
  ledgerScheduleItems: readonly WorkspaceScheduleItem[],
): WorkspaceScheduleItem[] {
  // Deduplicate (regularScheduleId, date) preferring ledger items (live status & runHistory)
  const ledgerDedupKeys = new Set<string>()
  for (const l of ledgerScheduleItems) {
    const d = extractYmdPrefix(l.startDate ?? l.start ?? l.date ?? "")
    if (l.regularScheduleId && d) {
      ledgerDedupKeys.add(`${l.regularScheduleId}::${d}`)
    }
  }
  const filteredCompany = companyItems.filter((c) => {
    const d = extractYmdPrefix(c.startDate ?? c.start ?? c.date ?? "")
    if (c.regularScheduleId && d && ledgerDedupKeys.has(`${c.regularScheduleId}::${d}`)) {
      return false
    }
    return true
  })
  return [...personalItems, ...ledgerScheduleItems, ...filteredCompany]
}

export function filterWorkspaceScheduleByLayers(
  items: readonly WorkspaceScheduleItem[],
  layers: Partial<WorkspaceScheduleLayers> | null | undefined = DEFAULT_WORKSPACE_SCHEDULE_LAYERS,
): WorkspaceScheduleItem[] {
  const active = normalizeWorkspaceScheduleLayers(layers ?? DEFAULT_WORKSPACE_SCHEDULE_LAYERS)
  const filtered = items.filter((item) => {
    const kind = classifyWorkspaceScheduleKind(item)
    if (kind === "personal") return active.personal
    if (kind === "milestone") return active.milestone
    if (kind === "agent") return active.agent
    return active.group
  })
  return sortWorkspaceScheduleItems(filtered)
}

export function filterAndSortWorkspaceSchedule(
  items: readonly WorkspaceScheduleItem[],
  filter: WorkspaceScheduleFilter = "all",
): WorkspaceScheduleItem[] {
  const filtered = items.filter((item) => {
    if (filter === "all") return true
    const layer: WorkspaceScheduleLayer =
      item.layer === "personal"
        ? "personal"
        : item.layer === "agent"
          ? "agent"
          : item.layer === "group"
            ? "group"
            : "company"
    if (filter === "group" || filter === "company") {
      return layer === "group" || layer === "company"
    }
    return layer === filter
  })
  return sortWorkspaceScheduleItems(filtered)
}

const IN_PROGRESS_STATUSES = new Set(["open", "running", "in_progress", "review", "review_pending", "active"])
const DONE_STATUSES = new Set(["done", "completed", "passed", "dropped"])

export function classifyWorkStatus(status: string): "inProgress" | "pending" | "interrupted" | "done" {
  const norm = (status ?? "").trim().toLowerCase()
  if (norm === "interrupted") return "interrupted"
  if (IN_PROGRESS_STATUSES.has(norm)) return "inProgress"
  if (DONE_STATUSES.has(norm)) return "done"
  return "pending"
}

function resolveWorkGroupKey(item: WorkspaceWorkItem): string {
  return (item.group_id || item.group || item.role || item.owner || "").trim()
}

export function summarizeWorkspaceWork(items: WorkspaceWorkItem[]): {
  total: number
  inProgress: number
  pending: number
  interrupted: number
  done: number
  groups: Array<{ key: string; count: number }>
} {
  let inProgress = 0
  let pending = 0
  let interrupted = 0
  let done = 0
  const groupCounts = new Map<string, number>()

  for (const item of items) {
    const bucket = classifyWorkStatus(item.status)
    if (bucket === "inProgress") inProgress += 1
    else if (bucket === "interrupted") interrupted += 1
    else if (bucket === "done") done += 1
    else pending += 1

    const gKey = resolveWorkGroupKey(item)
    if (gKey) {
      groupCounts.set(gKey, (groupCounts.get(gKey) ?? 0) + 1)
    }
  }

  const groups = Array.from(groupCounts.entries())
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))

  return {
    total: items.length,
    inProgress,
    pending,
    interrupted,
    done,
    groups,
  }
}

// Server `summary.byGroup` buckets (`GET /api/portal/ledger`) keyed by group:
// `{ total, inProgress, pending, interrupted, done }`. Sorted by total desc,
// then key asc, so chip counts sum to `summary.total` 1:1.
export function summarizeWorkspaceWorkByGroup(
  byGroup: Record<string, WorkspaceWorkGroupSummary> | null | undefined,
): Array<{ key: string; total: number; inProgress: number; pending: number; interrupted: number; done: number }> {
  if (!byGroup || typeof byGroup !== "object") return []
  return Object.entries(byGroup)
    .filter(([key, value]) => typeof key === "string" && key.length > 0 && value !== null && typeof value === "object")
    .map(([key, value]) => ({
      key,
      total: typeof value.total === "number" ? value.total : 0,
      inProgress: typeof value.inProgress === "number" ? value.inProgress : 0,
      pending: typeof value.pending === "number" ? value.pending : 0,
      interrupted: typeof value.interrupted === "number" ? value.interrupted : 0,
      done: typeof value.done === "number" ? value.done : 0,
    }))
    .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key))
}

export type WorkspaceWorkStatusFilter = "all" | "inProgress" | "pending" | "interrupted" | "done"

// Group chip count for the active work status filter. Server groups carry the
// full `byGroup` roll-up, so an active status filter shows that bucket (not
// `total`) to keep chip counts coherent — including `interrupted` (중단됨).
export function resolveWorkGroupChipCount(
  g: { total: number; inProgress: number; pending: number; interrupted: number; done: number },
  workStatusFilter: WorkspaceWorkStatusFilter,
): number {
  if (workStatusFilter === "inProgress") return g.inProgress
  if (workStatusFilter === "pending") return g.pending
  if (workStatusFilter === "interrupted") return g.interrupted
  if (workStatusFilter === "done") return g.done
  return g.total
}

// Known agent role id -> localized owner badge label. Falls back to the raw
// role id (or generic Agent/에이전트 when empty).
export function workspaceAgentRoleLabel(role: string | null | undefined, locale: Locale = "ko"): string {
  const id = (role ?? "").trim()
  if (!id) return locale === "en" ? "Agent" : "에이전트"
  const ko: Record<string, string> = {
    minho: "민호",
    jina: "지나",
    alpha: "알파",
    naia: "나이아",
    muse: "뮤즈",
    "muse-ext": "뮤즈",
  }
  const en: Record<string, string> = {
    minho: "Minho",
    jina: "Jina",
    alpha: "Alpha",
    naia: "Naia",
    muse: "Muse",
    "muse-ext": "Muse",
  }
  const map = locale === "en" ? en : ko
  return map[id.toLowerCase()] ?? id
}

// Safe href allowlist for work-card evidence links: http(s) or site-relative.
export function isSafeWorkspaceWorkLink(href: string | null | undefined): boolean {
  if (!href) return false
  const value = href.trim()
  return value.startsWith("/") || /^https?:\/\//i.test(value)
}

// Clipboard write with `execCommand` fallback for headless/non-secure origins.
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the legacy path below
  }
  try {
    if (typeof document === "undefined") return false
    const textarea = document.createElement("textarea")
    textarea.value = text
    textarea.setAttribute("readonly", "")
    textarea.style.position = "fixed"
    textarea.style.opacity = "0"
    document.body.appendChild(textarea)
    textarea.select()
    const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

// Mention-ready portal URL for a docs folder or document.
export function buildWorkspaceDocsCopyLink(origin: string, source: string, path: string): string {
  const cleanOrigin = (origin || "").replace(/\/+$/, "")
  const q = new URLSearchParams({ source })
  if (path) q.set("path", path)
  return `${cleanOrigin}/docs?${q.toString()}`
}

// Single source of truth lives in decisions-client; re-exported here so
// existing importers (`MessengerView`, tests) keep working.
export { WORKSPACE_DECISIONS_CHANGED_EVENT, notifyWorkspaceDecisionsChanged } from "../decisions/decisions-client.ts"

export async function loadWorkspaceDecisions(
  fetchFn: typeof fetch = fetch,
): Promise<{ items: WorkspaceDecisionItem[] }> {
  const res = await fetchFn("/api/portal/decisions", { cache: "no-store" })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = (await res.json()) as { pending?: WorkspaceDecisionItem[]; history?: WorkspaceDecisionItem[] }
  const normalize = (item: WorkspaceDecisionItem): WorkspaceDecisionItem => ({
    id: item.id,
    title: item.title,
    status: item.status,
    ...(item.kind !== undefined ? { kind: item.kind } : {}),
    ...((item.detail ?? null) !== null ? { detail: item.detail } : {}),
    ...((item.fullDetail ?? null) !== null ? { fullDetail: item.fullDetail } : {}),
    ...((item.url ?? null) !== null ? { url: item.url } : {}),
    ...((item.displayId ?? null) !== null ? { displayId: item.displayId } : {}),
    ...((item.actor ?? null) !== null ? { actor: item.actor } : {}),
    ...((item.method ?? null) !== null ? { method: item.method } : {}),
    ...((item.source ?? null) !== null ? { source: item.source } : {}),
    ...((item.createdAt ?? null) !== null ? { createdAt: item.createdAt } : {}),
    ...((item.updatedAt ?? null) !== null ? { updatedAt: item.updatedAt } : {}),
  })
  const pending = Array.isArray(json?.pending) ? json.pending.map(normalize) : []
  const history = Array.isArray(json?.history) ? json.history.slice(0, 10).map(normalize) : []
  return { items: [...pending, ...history] }
}

// 1-click docs link copy with inline feedback. `getLink` runs on click only
// so server-side rendering stays free of `window`.
export function DocsCopyLinkButton({
  getLink,
  label,
  copiedLabel,
}: {
  getLink: () => string
  label: string
  copiedLabel: string
}) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (timerRef.current !== null && typeof window !== "undefined") window.clearTimeout(timerRef.current)
    },
    [],
  )
  return (
    <span className="inline-flex items-center gap-1 shrink-0">
      <button
        type="button"
        data-testid="workspace-docs-copy-link-btn"
        title={label}
        onClick={async () => {
          const ok = await copyTextToClipboard(getLink())
          if (!ok) return
          setCopied(true)
          if (timerRef.current !== null && typeof window !== "undefined") window.clearTimeout(timerRef.current)
          if (typeof window !== "undefined") {
            timerRef.current = window.setTimeout(() => setCopied(false), 1800)
          }
        }}
        className="inline-flex items-center gap-1 rounded border border-neutral-800 bg-neutral-900/70 px-1.5 py-0.5 text-[0.8125rem] text-neutral-300 hover:bg-neutral-800 hover:text-white transition-colors"
      >
        <span aria-hidden="true">⧉</span>
        <span>{label}</span>
      </button>
      {copied && (
        <span data-testid="workspace-docs-copy-link-copied" role="status" className="text-[0.8125rem] text-emerald-300">
          {copiedLabel}
        </span>
      )}
    </span>
  )
}

function monthRange(year: number, monthIndex0: number): { from: string; to: string; ym: string } {
  const mm = String(monthIndex0 + 1).padStart(2, "0")
  const lastDay = new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate()
  return {
    from: `${year}-${mm}-01`,
    to: `${year}-${mm}-${String(lastDay).padStart(2, "0")}`,
    ym: `${year}-${mm}`,
  }
}

export function WorkspaceDrawer({
  tab,
  onTabChange,
  onClose,
  onCiteToChat,
  onQuoteDocToChat,
  fetchFn = fetch,
  initialData,
  initialSelectedDocKey = null,
  initialDocSearch = "",
  initialDocTab,
  initialScheduleViewMode = "calendar",
  initialSelectedCalDate,
  initialScheduleLayers,
  expanded = false,
  onToggleExpand,
  pendingDecisionsCount = 0,
  onOpenDecisionsPopup,
}: {
  tab: WorkspaceTab
  onTabChange: (tab: WorkspaceTab) => void
  onClose: () => void
  onCiteToChat?: (markdown: string) => void
  onQuoteDocToChat?: (payload: DocQuotePayload) => void
  fetchFn?: typeof fetch
  initialData?: WorkspaceInitialData
  initialSelectedDocKey?: string | null
  initialDocSearch?: string
  initialDocTab?: string
  initialScheduleViewMode?: "calendar" | "list"
  initialSelectedCalDate?: string
  initialScheduleLayers?: Partial<WorkspaceScheduleLayers> | null
  expanded?: boolean
  onToggleExpand?: () => void
  pendingDecisionsCount?: number
  onOpenDecisionsPopup?: () => void
}) {
  const locale = useLocale()
  const t = useT()

  const [docsViewMode, setDocsViewMode] = useState<DocsViewMode>("auto")
  const [selectedDocKey, setSelectedDocKey] = useState<string | null>(initialSelectedDocKey)
  const [userBrowsingList, setUserBrowsingList] = useState<boolean>(false)
  useEffect(() => {
    const stored = readStoredDocsViewMode()
    if (stored !== "auto") {
      setDocsViewMode(stored)
      if (stored === "explorer") {
        setUserBrowsingList(true)
        setSelectedDocKey(null)
      }
    }
  }, [])
  const [docSearchQuery, setDocSearchQuery] = useState(initialDocSearch)
  const [activeDocTab, setActiveDocTab] = useState<string>(() => {
    if (initialDocTab) return initialDocTab
    if (initialData?.docs?.units && initialData.docs.units.length > 0) {
      return initialData.docs.units[0].id
    }
    if (initialSelectedDocKey) {
      const m = /^\/d\/([^/]+)\/(.+)$/.exec(initialSelectedDocKey)
      if (m) return inferTab(m[1], m[2], DEFAULT_DOC_TAB, DOC_TAB_RULES)
    }
    return DEFAULT_DOC_TAB
  })
  const [drilldown, setDrilldown] = useState<{ sourceId: string; unclassified: boolean; path: string } | null>(null)
  const [newDocOpen, setNewDocOpen] = useState(false)
  const [newDocName, setNewDocName] = useState("")
  const [newDocContent, setNewDocContent] = useState("")
  const [creatingDoc, setCreatingDoc] = useState(false)
  const [newDocError, setNewDocError] = useState<string | null>(null)
  const [docsState, setDocsState] = useState<WorkspaceDocsState>(
    initialData?.docs ?? { sources: [], source: "", path: "", folders: [], files: [] },
  )
  const [docsStatus, setDocsStatus] = useState<"idle" | "loading" | "ready" | "error">(initialData?.docs ? "ready" : "idle")

  const [scheduleItems, setScheduleItems] = useState<WorkspaceScheduleItem[]>(initialData?.schedule ?? [])
  const [scheduleLayers, setScheduleLayers] = useState<WorkspaceScheduleLayers>(() => ({
    ...readStoredWorkspaceScheduleLayers(),
    ...(initialScheduleLayers ?? {}),
  }))
  const toggleWorkspaceScheduleLayer = (key: keyof WorkspaceScheduleLayers) => {
    setScheduleLayers((prev) => {
      const next = normalizeWorkspaceScheduleLayers({ ...prev, [key]: !prev[key] })
      writeStoredWorkspaceScheduleLayers(next)
      return next
    })
  }
  const toggleAllWorkspaceScheduleLayers = () => {
    setScheduleLayers((prev) => {
      const allOn = prev.personal && prev.milestone && prev.agent && prev.group
      const next = allOn
        ? { ...DEFAULT_WORKSPACE_SCHEDULE_LAYERS }
        : { personal: true, milestone: true, agent: true, group: true }
      writeStoredWorkspaceScheduleLayers(next)
      return next
    })
  }
  const allWorkspaceLayersOn =
    scheduleLayers.personal && scheduleLayers.milestone && scheduleLayers.agent && scheduleLayers.group
  const [scheduleStatus, setScheduleStatus] = useState<"idle" | "loading" | "ready" | "error">(
    initialData?.schedule ? "ready" : "idle",
  )
  const [scheduleViewMode, setScheduleViewMode] = useState<"calendar" | "list">(initialScheduleViewMode)
  const todayStr = useMemo(() => new Date().toISOString().slice(0, 10), [])
  const [calMonth, setCalMonth] = useState<{ year: number; monthIndex0: number }>(() => {
    const seed = initialSelectedCalDate || (initialData?.schedule?.[0] ? extractScheduleDateKey(initialData.schedule[0]) : "")
    if (seed) {
      const [y, m] = seed.split("-").map(Number)
      if (y && m) return { year: y, monthIndex0: m - 1 }
    }
    const now = new Date()
    return { year: now.getFullYear(), monthIndex0: now.getMonth() }
  })
  const [selectedCalDate, setSelectedCalDate] = useState<string>(() => {
    if (initialSelectedCalDate) return initialSelectedCalDate
    const firstKey = initialData?.schedule?.[0] ? extractScheduleDateKey(initialData.schedule[0]) : ""
    return firstKey || new Date().toISOString().slice(0, 10)
  })

  const [decisionItems, setDecisionItems] = useState<WorkspaceDecisionItem[]>(initialData?.decisions ?? [])
  const [decisionsStatus, setDecisionsStatus] = useState<"idle" | "loading" | "ready" | "error">(
    initialData?.decisions ? "ready" : "idle",
  )

  const [workItems, setWorkItems] = useState<WorkspaceWorkItem[]>(initialData?.work ?? [])
  const [workLiveThreads, setWorkLiveThreads] = useState<WorkspaceWorkLiveThread[]>([])
  const [workMaxSubagents, setWorkMaxSubagents] = useState<number | null>(null)
  const [workIssueSlots, setWorkIssueSlots] = useState<number | null>(null)
  const [workSystemdProbeOk, setWorkSystemdProbeOk] = useState<boolean | null>(null)
  const [workWorkerUnits, setWorkWorkerUnits] = useState<WorkspaceWorkerUnit[]>([])
  const [workHostStats, setWorkHostStats] = useState<WorkspaceHostStats | null>(null)
  const [workSubscription, setWorkSubscription] = useState<WorkspaceSubscription | null>(null)
  const [workSubscriptions, setWorkSubscriptions] = useState<WorkspaceSubscriptionEntry[]>([])
  const [workThresholds, setWorkThresholds] = useState<WorkspaceThresholds>({ cpuPct: null, ramPct: null, diskPct: null, subPct: null, staleAfterSec: null })
  const [workPanelOpen, setWorkPanelOpen] = useState<boolean>(() => readWorkerPanelOpen(WORKER_PANEL_STORAGE_KEY))
  const [workRoles, setWorkRoles] = useState<string[]>([])
  const [workServerSummary, setWorkServerSummary] = useState<WorkspaceWorkSnapshot["summary"]>(null)
  const [workStatus, setWorkStatus] = useState<"idle" | "loading" | "ready" | "error">(initialData?.work ? "ready" : "idle")
  const [workStatusFilter, setWorkStatusFilter] = useState<WorkspaceWorkStatusFilter>("all")
  const [workGroupFilter, setWorkGroupFilter] = useState<string | null>(null)
  const [workAddOpen, setWorkAddOpen] = useState(false)
  const [workAddTitle, setWorkAddTitle] = useState("")
  const [workAddNote, setWorkAddNote] = useState("")
  const [workAddResultLinks, setWorkAddResultLinks] = useState("")
  const [expandedWorkIds, setExpandedWorkIds] = useState<ReadonlySet<string>>(new Set())
  const [expandedDecisionIds, setExpandedDecisionIds] = useState<ReadonlySet<string>>(new Set())
  const [workAddRole, setWorkAddRole] = useState("")
  const [workAddScope, setWorkAddScope] = useState<"personal" | "agent" | "group">("agent")
  const [workAddType, setWorkAddType] = useState<"once" | "ongoing" | "recurring" | "undecided">("once")
  const [workAddDue, setWorkAddDue] = useState("")
  const [workAddEvery, setWorkAddEvery] = useState<"day" | "week" | "month">("week")
  const [workAddTime, setWorkAddTime] = useState("09:00")
  const [workAddError, setWorkAddError] = useState<string | null>(null)
  const [workAdding, setWorkAdding] = useState(false)
  const [workMutatingId, setWorkMutatingId] = useState<string | null>(null)
  const [workMutateError, setWorkMutateError] = useState<string | null>(null)

  const [scheduleReloadTick, setScheduleReloadTick] = useState(0)
  const personalRevisionRef = useRef<string | null>(null)
  const [scheduleAgentFilter, setScheduleAgentFilter] = useState<string | null>(null)
  const [decisionsReloadTick, setDecisionsReloadTick] = useState(0)
  const decisionsLastRefreshRef = useRef(0)
  const [schedAddOpen, setSchedAddOpen] = useState(false)
  const [schedAddTitle, setSchedAddTitle] = useState("")
  const [schedAddScope, setSchedAddScope] = useState<"personal" | "agent" | "group">("personal")
  const [schedAddRole, setSchedAddRole] = useState("")
  const [schedAddType, setSchedAddType] = useState<"once" | "ongoing" | "recurring" | "undecided">("once")
  const [schedAddDate, setSchedAddDate] = useState(() => {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  })
  const [schedAddEvery, setSchedAddEvery] = useState<"day" | "week" | "month">("week")
  const [schedAddError, setSchedAddError] = useState<string | null>(null)
  const [schedMutating, setSchedMutating] = useState(false)

  const docsStartedRef = useRef(Boolean(initialData?.docs))
  const scheduleLoadedMonthRef = useRef<string | null>(
    initialData?.schedule ? monthRange(calMonth.year, calMonth.monthIndex0).ym : null,
  )
  const workStartedRef = useRef(Boolean(initialData?.work))

  const loadFolder = useCallback(
    async (source: string, folderPath: string, sourcesOverride?: WorkspaceDocSource[]) => {
      if (!source) {
        setDocsStatus("ready")
        return
      }
      setDocsStatus("loading")
      try {
        const q = new URLSearchParams({ source })
        if (folderPath) q.set("path", folderPath)
        const res = await fetchFn(`/api/portal/folder?${q.toString()}`, { cache: "no-store" })
        if (!res.ok) {
          const allSources = sourcesOverride ?? docsState.sources
          const match = allSources.find((s) => s.name === source)
          if (match?.tree) {
            const { folders, files } = listFromTree(match.tree, folderPath)
            setDocsState((prev) => ({
              sources: sourcesOverride ?? prev.sources,
              source,
              path: folderPath,
              folders,
              files,
            }))
            setDocsStatus("ready")
            return
          }
          throw new Error(`HTTP ${res.status}`)
        }
        const json = (await res.json()) as {
          entries?: PortalFolderEntry[]
          folders?: Array<string | { name: string; path?: string }>
          files?: Array<string | { name: string; path?: string }>
        }
        const { folders, files } = parsePortalFolderResponse(json, folderPath)
        setDocsState((prev) => ({
          sources: sourcesOverride ?? prev.sources,
          source,
          path: folderPath,
          folders,
          files,
        }))
        setDocsStatus("ready")
      } catch {
        setDocsStatus("error")
      }
    },
    [fetchFn],
  )

  useEffect(() => {
    if (tab !== "docs" || docsStartedRef.current) return
    docsStartedRef.current = true
    let alive = true
    let settled = false
    setDocsStatus("loading")
    fetchFn("/api/portal", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((json: { sources?: Array<{ id?: string; name?: string; title?: string; label?: string; tree?: PortalTreeNode[] }>; units?: PortalUnit[] }) => {
        settled = true
        if (!alive) return
        const sources = parsePortalSourcesResponse(json)
        const portalUnits = Array.isArray(json?.units) && json.units.length > 0 ? json.units : undefined
        const resolvedTab =
          portalUnits && !portalUnits.some((u) => u.id === activeDocTab) ? portalUnits[0].id : activeDocTab
        if (resolvedTab !== activeDocTab) {
          setActiveDocTab(resolvedTab)
        }
        if (sources.length === 0) {
          setDocsState({ sources: [], ...(portalUnits ? { units: portalUnits } : {}), source: "", path: "", folders: [], files: [] })
          setDocsStatus("ready")
          return
        }
        const initialSections = sectionsForUnitTab(toTabSourceItems(sources), portalUnits, resolvedTab, locale)
        const storedMode = readStoredDocsViewMode()
        const pickedFromSections = !initialData?.docs && storedMode !== "explorer" ? pickDefaultDocFromSections(initialSections) : null
        const autoKey =
          storedMode === "explorer"
            ? null
            : pickedFromSections
              ? `/d/${pickedFromSections.source}/${pickedFromSections.path}`
              : resolveAutoSelectedDocKey({
                  hasInitialDocs: Boolean(initialData?.docs),
                  userBrowsingList: false,
                  selectedDocKey: null,
                  source: sources[0],
                })
        if (autoKey) {
          setSelectedDocKey((prev) => prev ?? autoKey)
        }
        if (sources.some((s) => Array.isArray(s.tree))) {
          setDocsState({
            sources,
            ...(portalUnits ? { units: portalUnits } : {}),
            source: initialSections[0]?.sourceId ?? sources[0].name,
            path: "",
            folders: [],
            files: [],
          })
          setDocsStatus("ready")
        } else {
          void loadFolder(sources[0].name, "", sources)
        }
      })
      .catch(() => {
        settled = true
        if (alive) setDocsStatus("error")
      })
    return () => {
      alive = false
      if (!settled) docsStartedRef.current = false
    }
  }, [tab, fetchFn, loadFolder])

  useEffect(() => {
    if (tab !== "schedule") return
    const { from, to, ym } = monthRange(calMonth.year, calMonth.monthIndex0)
    if (scheduleLoadedMonthRef.current === ym) return
    scheduleLoadedMonthRef.current = ym
    let alive = true
    let settled = false
    setScheduleStatus("loading")
    Promise.allSettled([
      fetchFn(`/api/portal/schedule/company?from=${from}&to=${to}`, { cache: "no-store" }).then((res) =>
        res.ok ? (res.json() as Promise<{ items?: WorkspaceScheduleItem[] }>) : Promise.reject(new Error(`HTTP ${res.status}`)),
      ),
      fetchFn("/schedule-personal", { cache: "no-store" }).then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const etag = res.headers?.get?.("etag") ?? null
        const body = (await res.json()) as { items?: unknown[]; revision?: string }
        const rev = etag || (typeof body?.revision === "string" && body.revision ? `"${body.revision.replace(/^"|"$/g, "")}"` : null)
        if (rev) personalRevisionRef.current = rev
        return body
      }),
      fetchFn(`/api/portal/ledger?view=due&includeClosed=true&closedLimit=50&from=${from}&to=${to}`, { cache: "no-store" }).then((res) =>
        res.ok ? (res.json() as Promise<{ items?: WorkspaceWorkItem[]; roles?: string[] }>) : Promise.reject(new Error(`HTTP ${res.status}`)),
      ),
    ])
      .then(([companyRes, personalRes, ledgerRes]) => {
        settled = true
        if (!alive) return
        const companyOk = companyRes.status === "fulfilled"
        const personalOk = personalRes.status === "fulfilled"
        const ledgerOk = ledgerRes.status === "fulfilled"
        if (!companyOk && !personalOk && !ledgerOk) {
          setScheduleStatus("error")
          return
        }
        const companyItems: WorkspaceScheduleItem[] =
          companyOk && Array.isArray(companyRes.value?.items)
            ? companyRes.value.items.map((item) => ({
                ...item,
                layer: item.layer ?? (item.kind === "regular" && item.role ? "agent" : "group"),
              }))
            : []
        const personalItems: WorkspaceScheduleItem[] =
          personalOk ? normalizePersonalScheduleItems(personalRes.value?.items, from, to) : []
        const ledgerScheduleItems: WorkspaceScheduleItem[] =
          ledgerOk && Array.isArray(ledgerRes.value?.items)
            ? projectLedgerWorkToScheduleItems(ledgerRes.value.items, from, to)
            : []
        if (ledgerOk && Array.isArray(ledgerRes.value?.roles) && ledgerRes.value.roles.length > 0) {
          const safeRoles = ledgerRes.value.roles
            .map((r) => (typeof r === "string" ? r.trim() : ""))
            .filter((r) => r.length > 0 && !isReservedLedgerStem(r))
          if (safeRoles.length > 0) {
            setWorkRoles(safeRoles)
            setSchedAddRole((prev) => prev || safeRoles[0] || "")
          }
        }
        setScheduleItems(mergeWorkspaceScheduleSources(personalItems, companyItems, ledgerScheduleItems))
        setScheduleStatus("ready")
      })
      .catch(() => {
        settled = true
        if (alive) setScheduleStatus("error")
      })
    return () => {
      alive = false
      if (!settled) scheduleLoadedMonthRef.current = null
    }
  }, [tab, fetchFn, calMonth.year, calMonth.monthIndex0, scheduleReloadTick])

  // 결재 탭은 들어올 때마다 새로고침한다. 이미 목록이 있으면 로딩 문구를
  // 깜빡이지 않고 백그라운드로 갱신한다 (page reload 불필요).
  const reloadDecisions = useCallback(async () => {
    setDecisionsStatus((prev) => (prev === "ready" ? prev : "loading"))
    decisionsLastRefreshRef.current = Date.now()
    try {
      const { items } = await loadWorkspaceDecisions(fetchFn)
      setDecisionItems(items)
      setDecisionsStatus("ready")
    } catch {
      setDecisionsStatus((prev) => (prev === "ready" ? prev : "error"))
    }
  }, [fetchFn])

  useEffect(() => {
    if (tab !== "decisions") return
    void reloadDecisions()
  }, [tab, decisionsReloadTick, reloadDecisions])

  // 승인/반려/의견/철회 이벤트 + 창 포커스 복귀 시 결재 목록을 새로고침한다.
  useEffect(() => {
    if (typeof window === "undefined") return
    const onChanged = () => {
      void reloadDecisions()
    }
    const onFocus = () => {
      if (Date.now() - decisionsLastRefreshRef.current < 2000) return
      void reloadDecisions()
    }
    window.addEventListener(WORKSPACE_DECISIONS_CHANGED_EVENT, onChanged)
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onFocus)
    return () => {
      window.removeEventListener(WORKSPACE_DECISIONS_CHANGED_EVENT, onChanged)
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onFocus)
    }
  }, [reloadDecisions])

  const toggleWorkPanel = useCallback(() => {
    setWorkPanelOpen((prev) => {
      const next = !prev
      writeWorkerPanelOpen(WORKER_PANEL_STORAGE_KEY, next)
      return next
    })
  }, [])

  const reloadWorkLedger = useCallback(async () => {
    try {
      const res = await fetchFn("/api/portal/ledger?includeClosed=true&closedLimit=50", { cache: "no-store" })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = (await res.json()) as Parameters<typeof parsePortalLedgerSnapshot>[0]
      const snap = parsePortalLedgerSnapshot(json)
      setWorkItems(snap.items)
      setWorkLiveThreads(snap.liveThreads)
      setWorkMaxSubagents(snap.maxSubagents)
      setWorkIssueSlots(snap.activeSubagents)
      setWorkSystemdProbeOk(snap.systemdProbeOk)
      setWorkWorkerUnits(snap.workers)
      setWorkHostStats(snap.host)
      setWorkSubscription(snap.subscription)
      setWorkSubscriptions(snap.subscriptions)
      setWorkThresholds(snap.thresholds)
      setWorkServerSummary(snap.summary)
      if (snap.roles.length > 0) {
        setWorkRoles(snap.roles)
        setWorkAddRole((prev) => prev || snap.roles[0] || "")
      }
      setWorkStatus("ready")
      return true
    } catch {
      setWorkStatus("error")
      return false
    }
  }, [fetchFn])

  useEffect(() => {
    if (tab !== "work" || workStartedRef.current) return
    workStartedRef.current = true
    let alive = true
    let settled = false
    setWorkStatus("loading")
    fetchFn("/api/portal/ledger?includeClosed=true&closedLimit=50", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((json: Parameters<typeof parsePortalLedgerSnapshot>[0]) => {
        settled = true
        if (!alive) return
        const snap = parsePortalLedgerSnapshot(json)
        setWorkItems(snap.items)
        setWorkLiveThreads(snap.liveThreads)
        setWorkMaxSubagents(snap.maxSubagents)
        setWorkIssueSlots(snap.activeSubagents)
        setWorkSystemdProbeOk(snap.systemdProbeOk)
        setWorkWorkerUnits(snap.workers)
        setWorkHostStats(snap.host)
        setWorkSubscription(snap.subscription)
        setWorkSubscriptions(snap.subscriptions)
        setWorkThresholds(snap.thresholds)
        setWorkServerSummary(snap.summary)
        if (snap.roles.length > 0) {
          setWorkRoles(snap.roles)
          setWorkAddRole((prev) => prev || snap.roles[0] || "")
        }
        setWorkStatus("ready")
      })
      .catch(() => {
        settled = true
        if (alive) setWorkStatus("error")
      })
    return () => {
      alive = false
      if (!settled) workStartedRef.current = false
    }
  }, [tab, fetchFn])

  const tabs: Array<{ id: WorkspaceTab; label: string; Icon: typeof FileText }> = [
    { id: "docs", label: t("msg.wsDocs"), Icon: FileText },
    { id: "schedule", label: t("msg.wsSchedule"), Icon: Calendar },
    { id: "decisions", label: t("msg.wsDecisions"), Icon: CheckCircle2 },
    { id: "work", label: t("msg.wsWork"), Icon: ClipboardList },
  ]

  const parentPath = docsState.path.includes("/")
    ? docsState.path.slice(0, docsState.path.lastIndexOf("/"))
    : ""
  const hasTrees = useMemo(() => docsState.sources.some((s) => Array.isArray(s.tree)), [docsState.sources])
  const tabSources = useMemo(() => toTabSourceItems(docsState.sources), [docsState.sources])
  const tabSections = useMemo(
    () => sectionsForUnitTab(tabSources, docsState.units, activeDocTab, locale),
    [tabSources, docsState.units, activeDocTab, locale],
  )
  const activeDocTabs = useMemo(() => buildDynamicUnitTabs(docsState.units, locale), [docsState.units, locale])
  const activeDrillSection = useMemo(
    () =>
      drilldown
        ? tabSections.find((s) => s.sourceId === drilldown.sourceId && s.unclassified === drilldown.unclassified) ?? null
        : null,
    [drilldown, tabSections],
  )
  const newDocSource = drilldown?.sourceId ?? tabSections[0]?.sourceId ?? docsState.source
  const newDocFolderPath = drilldown?.path ?? (hasTrees ? "" : docsState.path)

  const handleDocTabChange = useCallback(
    (nextTab: string) => {
      setActiveDocTab(nextTab)
      setDrilldown(null)
      setDocSearchQuery("")
      const nextSections = sectionsForUnitTab(tabSources, docsState.units, nextTab, locale)
      setDocsState((prev) => ({
        ...prev,
        source: nextSections[0]?.sourceId ?? prev.source,
        path: "",
      }))
      if (docsViewMode !== "explorer" && !userBrowsingList) {
        const picked = pickDefaultDocFromSections(nextSections)
        setSelectedDocKey(picked ? `/d/${picked.source}/${picked.path}` : null)
      } else if (docsViewMode === "explorer") {
        setSelectedDocKey(null)
      }
    },
    [tabSources, docsState.units, locale, userBrowsingList, docsViewMode],
  )

  const handleDocsViewModeChange = useCallback(
    (nextMode: "doc" | "explorer") => {
      setDocsViewMode(nextMode)
      writeStoredDocsViewMode(nextMode)
      if (nextMode === "explorer") {
        setUserBrowsingList(true)
        setSelectedDocKey(null)
      } else {
        setUserBrowsingList(false)
        const picked = pickDefaultDocFromSections(tabSections)
        setSelectedDocKey(picked ? `/d/${picked.source}/${picked.path}` : null)
      }
    },
    [tabSections],
  )

  const flattenedDocs = useMemo(
    () => flattenPortalTree(docsState.sources),
    [docsState.sources],
  )
  const trimmedSearch = docSearchQuery.trim()
  const searchResults = useMemo(
    () => filterFlattenedDocs(flattenedDocs, trimmedSearch, 40),
    [flattenedDocs, trimmedSearch],
  )

  const openDoc = useCallback((docKey: string) => {
    setUserBrowsingList(false)
    setSelectedDocKey(docKey)
  }, [])

  const backToDocList = useCallback(() => {
    setUserBrowsingList(true)
    setSelectedDocKey(null)
  }, [])

  const handleNavigateFolder = useCallback(
    (src: string, folderPath: string, closeDoc: boolean) => {
      setDocSearchQuery("")
      if (closeDoc) {
        setUserBrowsingList(true)
        setSelectedDocKey(null)
      }
      if (hasTrees) {
        const target = resolveWorkspaceFolderTarget({
          sourceId: src,
          folderPath,
          tabSources,
          units: docsState.units,
          currentTab: activeDocTab,
          locale,
        })
        setActiveDocTab(target.tabId)
        setDrilldown(target.drilldown)
        setDocsState((prev) => ({ ...prev, source: src, path: folderPath }))
      } else {
        void loadFolder(src, folderPath)
      }
    },
    [hasTrees, tabSources, docsState.units, activeDocTab, locale, loadFolder],
  )

  const selectedDocLabel = useMemo(() => {
    if (!selectedDocKey) return ""
    const stripped = selectedDocKey.replace(/^\/d\/[^/]+\//, "")
    const match = flattenedDocs.find((d) => `/d/${d.source}/${d.path}` === selectedDocKey)
    return match?.title ? `${match.title} (${stripped})` : stripped
  }, [selectedDocKey, flattenedDocs])

  const docsExplorerPane = (
    <div className="p-3 space-y-2.5">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-neutral-500" />
        <input
          type="search"
          data-testid="workspace-doc-search"
          value={docSearchQuery}
          onChange={(e) => setDocSearchQuery(e.target.value)}
          placeholder={t("msg.wsDocSearchPlaceholder")}
          className="w-full rounded-md border border-neutral-800 bg-neutral-900/80 py-1.5 pl-7 pr-2 text-xs text-neutral-100 placeholder-neutral-500 focus:border-blue-500 focus:outline-none"
        />
      </div>
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1 min-w-0">
          {activeDocTabs.map((docTab) => (
            <button
              key={docTab.id}
              type="button"
              data-testid={`workspace-doc-tab-${docTab.id}`}
              onClick={() => handleDocTabChange(docTab.id)}
              className={`rounded px-2 py-0.5 text-xs ${
                activeDocTab === docTab.id
                  ? "bg-neutral-800 text-white"
                  : "bg-neutral-900 text-neutral-400 hover:text-neutral-200"
              }`}
            >
              {docTab.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <div
            role="group"
            aria-label={locale === "en" ? "Docs view mode" : "문서 보기 모드"}
            data-testid="workspace-docs-view-mode"
            className="inline-flex rounded-md border border-neutral-800 bg-neutral-900 p-0.5 text-[0.8125rem]"
          >
            <button
              type="button"
              data-testid="workspace-docs-mode-doc"
              aria-pressed={docsViewMode !== "explorer"}
              onClick={() => handleDocsViewModeChange("doc")}
              className={`rounded px-1.5 py-0.5 transition-colors ${
                docsViewMode !== "explorer"
                  ? "bg-neutral-700 text-white font-medium"
                  : "text-neutral-400 hover:text-neutral-200"
              }`}
            >
              {locale === "en" ? "Doc" : "문서"}
            </button>
            <button
              type="button"
              data-testid="workspace-docs-mode-explorer"
              aria-pressed={docsViewMode === "explorer"}
              onClick={() => handleDocsViewModeChange("explorer")}
              className={`rounded px-1.5 py-0.5 transition-colors ${
                docsViewMode === "explorer"
                  ? "bg-neutral-700 text-white font-medium"
                  : "text-neutral-400 hover:text-neutral-200"
              }`}
            >
              {locale === "en" ? "Explorer" : "탐색기"}
            </button>
          </div>
          {newDocSource && (
            <button
              type="button"
              data-testid="workspace-new-doc-btn"
              onClick={() => {
                setNewDocOpen((v) => !v)
                setNewDocError(null)
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-neutral-700 bg-neutral-900 px-2 py-1 text-xs font-medium text-neutral-200 hover:border-neutral-500 hover:text-white whitespace-nowrap"
            >
              <FilePlus2 className="w-3.5 h-3.5" />
              <span>{t("msg.wsNewDoc")}</span>
            </button>
          )}
        </div>
      </div>
      {newDocOpen && newDocSource && (
        <form
          data-testid="workspace-new-doc-form"
          className="space-y-2 rounded-md border border-neutral-800 bg-neutral-900/70 p-2.5"
          onSubmit={async (e) => {
            e.preventDefault()
            const targetPath = normalizeNewDocPath(newDocFolderPath, newDocName)
            if (!targetPath || creatingDoc) return
            setCreatingDoc(true)
            setNewDocError(null)
            try {
              const res = await fetchFn(
                `/api/portal/doc?source=${encodeURIComponent(newDocSource)}&path=${encodeURIComponent(targetPath)}`,
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ content: newDocContent }),
                },
              )
              if (res.ok) {
                setNewDocOpen(false)
                setNewDocName("")
                setNewDocContent("")
                await loadFolder(newDocSource, newDocFolderPath)
                openDoc(`/d/${newDocSource}/${targetPath}`)
              } else if (res.status === 409) {
                setNewDocError(t("msg.wsNewDocExists"))
              } else {
                setNewDocError(t("msg.wsNewDocCreateFailed"))
              }
            } catch {
              setNewDocError(t("msg.wsNewDocCreateFailed"))
            } finally {
              setCreatingDoc(false)
            }
          }}
        >
          <input
            type="text"
            data-testid="workspace-new-doc-name"
            value={newDocName}
            onChange={(e) => setNewDocName(e.target.value)}
            placeholder={t("msg.wsNewDocNamePlaceholder")}
            className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100 placeholder-neutral-500 focus:border-blue-500 focus:outline-none"
          />
          <textarea
            data-testid="workspace-new-doc-content"
            rows={5}
            value={newDocContent}
            onChange={(e) => setNewDocContent(e.target.value)}
            placeholder={t("msg.wsNewDocContentPlaceholder")}
            className="w-full resize-y rounded border border-neutral-700 bg-neutral-950 p-2 font-mono text-xs text-neutral-100 placeholder-neutral-500 focus:border-blue-500 focus:outline-none"
          />
          {newDocError && <p className="text-xs text-red-300">{newDocError}</p>}
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              data-testid="workspace-new-doc-cancel"
              onClick={() => {
                setNewDocOpen(false)
                setNewDocError(null)
              }}
              className="rounded border border-neutral-700 px-2.5 py-1 text-xs text-neutral-300 hover:text-white"
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              data-testid="workspace-new-doc-save"
              disabled={creatingDoc || !newDocName.trim()}
              className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {creatingDoc ? t("common.saving") : t("common.save")}
            </button>
          </div>
        </form>
      )}
      {trimmedSearch ? (
        searchResults.length === 0 ? (
          <p className="text-xs text-neutral-500">{t("msg.wsDocSearchEmpty")}</p>
        ) : (
          <ul className="space-y-1">
            {searchResults.map((doc) => {
              const docKey = `/d/${doc.source}/${doc.path}`
              const displayLabel = doc.title || doc.name
              const tooltipTitle = doc.title ? `${doc.title} (${doc.path})` : doc.path
              const isSelected = selectedDocKey === docKey
              return (
                <li
                  key={`s:${doc.source}:${doc.path}`}
                  className={`flex items-center justify-between gap-2 rounded-md px-2 py-1.5 ${
                    isSelected ? "bg-neutral-800/80" : "hover:bg-neutral-900"
                  }`}
                >
                  <button
                    type="button"
                    data-testid="workspace-doc-item"
                    title={tooltipTitle}
                    onClick={() => openDoc(docKey)}
                    className="flex min-w-0 flex-1 flex-col text-left text-xs text-neutral-100 hover:text-white"
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <FileText className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                      <span className="truncate">{displayLabel}</span>
                    </span>
                    <span className="pl-5 truncate text-xs text-neutral-500">{doc.path}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        )
      ) : hasTrees ? (
        <>
          {docsStatus === "loading" && <p className="text-xs text-neutral-400">{t("msg.wsLoading")}</p>}
          {docsStatus === "error" && <p className="text-xs text-red-300">{t("msg.wsError")}</p>}
          {activeDrillSection && drilldown ? (
            (() => {
              const drillParent = drilldown.path.includes("/")
                ? drilldown.path.slice(0, drilldown.path.lastIndexOf("/"))
                : ""
              const { folders, files } = listFromTree(
                activeDrillSection.tree as unknown as PortalTreeNode[],
                drilldown.path,
              )
              const drillSourceLabel =
                docsState.sources.find((s) => s.name === drilldown.sourceId)?.label ||
                activeDrillSection.title ||
                drilldown.sourceId
              const drillCrumbs = createBreadcrumbs(drillSourceLabel, drilldown.path)
              return (
                <>
                  <nav
                    data-testid="workspace-docs-breadcrumb"
                    aria-label={t("docs.folderPath")}
                    className="flex items-center gap-1 flex-wrap text-xs text-neutral-400 pb-1 border-b border-neutral-800/70"
                  >
                    <button
                      type="button"
                      data-testid="workspace-docs-breadcrumb-up"
                      aria-label={t("docs.goParentFolder")}
                      title={t("docs.goParentFolder")}
                      onClick={() => {
                        if (drillParent) {
                          setDrilldown({ ...drilldown, path: drillParent })
                          setDocsState((prev) => ({ ...prev, source: drilldown.sourceId, path: drillParent }))
                        } else {
                          setDrilldown(null)
                          setDocsState((prev) => ({ ...prev, source: drilldown.sourceId, path: "" }))
                        }
                      }}
                      className="inline-flex items-center justify-center px-1.5 py-0.5 rounded border border-neutral-800 bg-neutral-900/70 hover:bg-neutral-800 text-neutral-300 hover:text-white transition-colors shrink-0"
                    >
                      <span aria-hidden="true">↑</span>
                    </button>
                    <ol className="flex items-center gap-1 flex-wrap min-w-0">
                      {drillCrumbs.map((crumb, idx) => {
                        const isLast = idx === drillCrumbs.length - 1
                        return (
                          <li key={`${idx}:${crumb.path || "root"}`} className="flex items-center gap-1 min-w-0 max-w-full">
                            {isLast ? (
                              <span aria-current="page" title={crumb.name} className="font-medium text-neutral-200 truncate">
                                {crumb.name}
                              </span>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  data-testid={`workspace-docs-crumb-${idx}`}
                                  title={crumb.name}
                                  onClick={() => {
                                    if (crumb.path) {
                                      setDrilldown({ ...drilldown, path: crumb.path })
                                      setDocsState((prev) => ({ ...prev, source: drilldown.sourceId, path: crumb.path }))
                                    } else {
                                      setDrilldown(null)
                                      setDocsState((prev) => ({ ...prev, source: drilldown.sourceId, path: "" }))
                                    }
                                  }}
                                  className="hover:text-neutral-100 transition-colors truncate max-w-[10rem]"
                                >
                                  {crumb.name}
                                </button>
                                <span aria-hidden="true" className="text-neutral-600 shrink-0 select-none">/</span>
                              </>
                            )}
                          </li>
                        )
                      })}
                    </ol>
                    <DocsCopyLinkButton
                      getLink={() =>
                        buildWorkspaceDocsCopyLink(
                          typeof window === "undefined" ? "" : window.location.origin,
                          drilldown.sourceId,
                          drilldown.path,
                        )
                      }
                      label={t("msg.wsDocsCopyLink")}
                      copiedLabel={t("msg.wsDocsCopied")}
                    />
                  </nav>
                  {folders.length === 0 && files.length === 0 && (
                    <p className="text-xs text-neutral-500">{t("msg.wsDocsEmpty")}</p>
                  )}
                  <ul className="space-y-1">
                    {folders.map((folder) => {
                      const nextPath = `${drilldown.path}/${folder}`
                      return (
                        <li key={`f:${drilldown.sourceId}:${nextPath}`}>
                          <button
                            type="button"
                            data-testid="workspace-doc-folder"
                            onClick={() => {
                              setDrilldown({ ...drilldown, path: nextPath })
                              setDocsState((prev) => ({ ...prev, source: drilldown.sourceId, path: nextPath }))
                            }}
                            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-neutral-200 hover:bg-neutral-900"
                          >
                            <Folder className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                            <span className="truncate">{folder}</span>
                          </button>
                        </li>
                      )
                    })}
                    {files.map((file) => {
                      const docKey = `/d/${drilldown.sourceId}/${file.path}`
                      const href = `/docs?source=${encodeURIComponent(drilldown.sourceId)}&path=${encodeURIComponent(file.path)}`
                      const displayLabel = file.title || file.name
                      const tooltipTitle = file.title ? `${file.title} (${file.name})` : file.name
                      const isSelected = selectedDocKey === docKey
                      return (
                        <li
                          key={`d:${drilldown.sourceId}:${file.path}`}
                          className={`flex items-center justify-between gap-2 rounded-md px-2 py-1.5 ${
                            isSelected ? "bg-neutral-800/80" : "hover:bg-neutral-900"
                          }`}
                        >
                          <button
                            type="button"
                            data-testid="workspace-doc-item"
                            title={tooltipTitle}
                            onClick={() => openDoc(docKey)}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-neutral-100 hover:text-white"
                          >
                            <FileText className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                            <span className="truncate">{displayLabel}</span>
                          </button>
                          {onCiteToChat && (
                            <button
                              type="button"
                              data-testid="workspace-cite-btn"
                              title={t("msg.wsCiteInChat")}
                              onClick={() =>
                                onCiteToChat(formatWorkspaceCite("docs", { title: displayLabel, href }, locale))
                              }
                              className="inline-flex items-center gap-1 rounded border border-neutral-800 px-1.5 py-0.5 text-[0.8125rem] text-neutral-300 hover:border-neutral-600 hover:text-white shrink-0"
                            >
                              <MessageSquareQuote className="w-3 h-3" />
                              <span>{t("msg.wsCite")}</span>
                            </button>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                </>
              )
            })()
          ) : docsStatus === "ready" && tabSections.length === 0 ? (
            <p className="text-xs text-neutral-500">{t("msg.wsDocsEmpty")}</p>
          ) : (
            <div className="space-y-3">
              {tabSections.map((section) => {
                const { folders, files } = listFromTree(section.tree as unknown as PortalTreeNode[], "")
                return (
                  <div key={`sec:${section.sourceId}:${section.unclassified ? "u" : "c"}`} className="space-y-1">
                    <div className="px-1 text-[0.8125rem] font-semibold text-neutral-400">{section.title}</div>
                    <ul className="space-y-1">
                      {folders.map((folder) => (
                        <li key={`f:${section.sourceId}:${folder}`}>
                          <button
                            type="button"
                            data-testid="workspace-doc-folder"
                            onClick={() => {
                              setDrilldown({
                                sourceId: section.sourceId,
                                unclassified: section.unclassified,
                                path: folder,
                              })
                              setDocsState((prev) => ({ ...prev, source: section.sourceId, path: folder }))
                            }}
                            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-neutral-200 hover:bg-neutral-900"
                          >
                            <Folder className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                            <span className="truncate">{folder}</span>
                          </button>
                        </li>
                      ))}
                      {files.map((file) => {
                        const docKey = `/d/${section.sourceId}/${file.path}`
                        const href = `/docs?source=${encodeURIComponent(section.sourceId)}&path=${encodeURIComponent(file.path)}`
                        const displayLabel = file.title || file.name
                        const tooltipTitle = file.title ? `${file.title} (${file.name})` : file.name
                        const isSelected = selectedDocKey === docKey
                        return (
                          <li
                            key={`d:${section.sourceId}:${file.path}`}
                            className={`flex items-center justify-between gap-2 rounded-md px-2 py-1.5 ${
                              isSelected ? "bg-neutral-800/80" : "hover:bg-neutral-900"
                            }`}
                          >
                            <button
                              type="button"
                              data-testid="workspace-doc-item"
                              title={tooltipTitle}
                              onClick={() => openDoc(docKey)}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-neutral-100 hover:text-white"
                            >
                              <FileText className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                              <span className="truncate">{displayLabel}</span>
                            </button>
                            {onCiteToChat && (
                              <button
                                type="button"
                                data-testid="workspace-cite-btn"
                                title={t("msg.wsCiteInChat")}
                                onClick={() =>
                                  onCiteToChat(formatWorkspaceCite("docs", { title: displayLabel, href }, locale))
                                }
                                className="inline-flex items-center gap-1 rounded border border-neutral-800 px-1.5 py-0.5 text-[0.8125rem] text-neutral-300 hover:border-neutral-600 hover:text-white shrink-0"
                              >
                                <MessageSquareQuote className="w-3 h-3" />
                                <span>{t("msg.wsCite")}</span>
                              </button>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )
              })}
            </div>
          )}
        </>
      ) : (
        <>
          {docsState.path && (() => {
            const flatSourceLabel =
              docsState.sources.find((s) => s.name === docsState.source)?.label || docsState.source
            const flatCrumbs = createBreadcrumbs(flatSourceLabel, docsState.path)
            return (
              <nav
                data-testid="workspace-docs-breadcrumb"
                aria-label={t("docs.folderPath")}
                className="flex items-center gap-1 flex-wrap text-xs text-neutral-400 pb-1 border-b border-neutral-800/70"
              >
                <button
                  type="button"
                  data-testid="workspace-docs-breadcrumb-up"
                  aria-label={t("docs.goParentFolder")}
                  title={t("docs.goParentFolder")}
                  onClick={() => void loadFolder(docsState.source, parentPath)}
                  className="inline-flex items-center justify-center px-1.5 py-0.5 rounded border border-neutral-800 bg-neutral-900/70 hover:bg-neutral-800 text-neutral-300 hover:text-white transition-colors shrink-0"
                >
                  <span aria-hidden="true">↑</span>
                </button>
                <ol className="flex items-center gap-1 flex-wrap min-w-0">
                  {flatCrumbs.map((crumb, idx) => {
                    const isLast = idx === flatCrumbs.length - 1
                    return (
                      <li key={`${idx}:${crumb.path || "root"}`} className="flex items-center gap-1 min-w-0 max-w-full">
                        {isLast ? (
                          <span aria-current="page" title={crumb.name} className="font-medium text-neutral-200 truncate">
                            {crumb.name}
                          </span>
                        ) : (
                          <>
                            <button
                              type="button"
                              data-testid={`workspace-docs-crumb-${idx}`}
                              title={crumb.name}
                              onClick={() => void loadFolder(docsState.source, crumb.path)}
                              className="hover:text-neutral-100 transition-colors truncate max-w-[10rem]"
                            >
                              {crumb.name}
                            </button>
                            <span aria-hidden="true" className="text-neutral-600 shrink-0 select-none">/</span>
                          </>
                        )}
                      </li>
                    )
                  })}
                </ol>
                <DocsCopyLinkButton
                  getLink={() =>
                    buildWorkspaceDocsCopyLink(
                      typeof window === "undefined" ? "" : window.location.origin,
                      docsState.source,
                      docsState.path,
                    )
                  }
                  label={t("msg.wsDocsCopyLink")}
                  copiedLabel={t("msg.wsDocsCopied")}
                />
              </nav>
            )
          })()}
          {docsStatus === "loading" && <p className="text-xs text-neutral-400">{t("msg.wsLoading")}</p>}
          {docsStatus === "error" && <p className="text-xs text-red-300">{t("msg.wsError")}</p>}
          {docsStatus === "ready" && docsState.folders.length === 0 && docsState.files.length === 0 && (
            <p className="text-xs text-neutral-500">{t("msg.wsDocsEmpty")}</p>
          )}
          <ul className="space-y-1">
            {docsState.folders.map((folder) => (
              <li key={`f:${folder}`}>
                <button
                  type="button"
                  data-testid="workspace-doc-folder"
                  onClick={() => void loadFolder(docsState.source, docsState.path ? `${docsState.path}/${folder}` : folder)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-neutral-200 hover:bg-neutral-900"
                >
                  <Folder className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  <span className="truncate">{folder}</span>
                </button>
              </li>
            ))}
            {docsState.files.map((file) => {
              const docKey = `/d/${docsState.source}/${file.path}`
              const href = `/docs?source=${encodeURIComponent(docsState.source)}&path=${encodeURIComponent(file.path)}`
              const displayLabel = file.title || file.name
              const tooltipTitle = file.title ? `${file.title} (${file.name})` : file.name
              const isSelected = selectedDocKey === docKey
              return (
                <li
                  key={`d:${file.path}`}
                  className={`flex items-center justify-between gap-2 rounded-md px-2 py-1.5 ${
                    isSelected ? "bg-neutral-800/80" : "hover:bg-neutral-900"
                  }`}
                >
                  <button
                    type="button"
                    data-testid="workspace-doc-item"
                    title={tooltipTitle}
                    onClick={() => openDoc(docKey)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-neutral-100 hover:text-white"
                  >
                    <FileText className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                    <span className="truncate">{displayLabel}</span>
                  </button>
                  {onCiteToChat && (
                    <button
                      type="button"
                      data-testid="workspace-cite-btn"
                      title={t("msg.wsCiteInChat")}
                      onClick={() =>
                        onCiteToChat(formatWorkspaceCite("docs", { title: displayLabel, href }, locale))
                      }
                      className="inline-flex items-center gap-1 rounded border border-neutral-800 px-1.5 py-0.5 text-[0.8125rem] text-neutral-300 hover:border-neutral-600 hover:text-white shrink-0"
                    >
                      <MessageSquareQuote className="w-3 h-3" />
                      <span>{t("msg.wsCite")}</span>
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </>
      )}
    </div>
  )

  const [actionHint, setActionHint] = useState<string | null>(null)
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showHint = useCallback((label: string) => {
    setActionHint(label)
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
    hintTimerRef.current = setTimeout(() => setActionHint(null), 1800)
  }, [])
  useEffect(() => {
    return () => {
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
    }
  }, [])

  return (
    <section
      data-testid="workspace-drawer"
      aria-label="Workspace Hub"
      className="relative z-10 flex h-full min-h-0 flex-col bg-neutral-950"
    >
      <header className="relative flex items-center justify-between gap-1.5 border-b border-neutral-800 px-2.5 py-2">
        <div className="flex items-center gap-1 min-w-0 overflow-x-auto">
          {tabs.map(({ id, label, Icon }) => {
            const active = tab === id
            return (
              <button
                key={id}
                type="button"
                data-testid={`workspace-tab-${id}`}
                aria-label={label}
                title={label}
                onMouseEnter={() => showHint(label)}
                onFocus={() => showHint(label)}
                onClick={() => {
                  setSelectedDocKey(null)
                  onTabChange(id)
                  showHint(label)
                }}
                className={`inline-flex items-center justify-center rounded-md p-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "bg-neutral-800 text-white"
                    : "text-neutral-400 hover:bg-neutral-900 hover:text-neutral-200"
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="sr-only">{label}</span>
              </button>
            )
          })}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {onOpenDecisionsPopup && (
            <button
              type="button"
              data-testid="workspace-approval-popup-btn"
              onClick={() => {
                showHint(t("msg.wsApprovalPopup"))
                onOpenDecisionsPopup()
              }}
              onMouseEnter={() => showHint(t("msg.wsApprovalPopup"))}
              onFocus={() => showHint(t("msg.wsApprovalPopup"))}
              aria-label={t("msg.wsApprovalPopup")}
              title={t("msg.wsApprovalPopup")}
              className={`relative inline-flex items-center justify-center gap-1 rounded-md p-1.5 text-xs font-medium transition-colors ${
                pendingDecisionsCount > 0
                  ? "bg-amber-950/60 text-amber-300 border border-amber-700/70 hover:bg-amber-900/60 hover:text-amber-200"
                  : "text-neutral-400 hover:bg-neutral-900 hover:text-white"
              }`}
            >
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <span className="sr-only">{t("msg.wsApprovalPopup")}</span>
              {pendingDecisionsCount > 0 && (
                <span
                  data-testid="workspace-approval-popup-badge"
                  className="inline-flex min-w-[16px] h-4 items-center justify-center rounded-full bg-amber-500 px-1 text-xs font-bold leading-none text-neutral-950"
                >
                  {pendingDecisionsCount}
                </span>
              )}
            </button>
          )}
          {onToggleExpand && (
            <button
              type="button"
              data-testid="workspace-expand-btn"
              onClick={() => {
                const label = expanded ? t("msg.wsRestore") : t("msg.wsExpand")
                showHint(label)
                onToggleExpand()
              }}
              onMouseEnter={() => showHint(expanded ? t("msg.wsRestore") : t("msg.wsExpand"))}
              onFocus={() => showHint(expanded ? t("msg.wsRestore") : t("msg.wsExpand"))}
              aria-label={expanded ? t("msg.wsRestore") : t("msg.wsExpand")}
              title={expanded ? t("msg.wsRestore") : t("msg.wsExpand")}
              className="inline-flex items-center justify-center rounded-md p-1.5 text-xs text-neutral-400 hover:bg-neutral-900 hover:text-white"
            >
              {expanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
              <span className="sr-only">{expanded ? t("msg.wsRestore") : t("msg.wsExpand")}</span>
            </button>
          )}
          <a
            href={FULL_PAGE_HREF[tab]}
            data-testid="workspace-open-full"
            aria-label={t("msg.wsOpenFullPage")}
            title={t("msg.wsOpenFullPage")}
            onMouseEnter={() => showHint(t("msg.wsOpenFullPage"))}
            onFocus={() => showHint(t("msg.wsOpenFullPage"))}
            className="inline-flex items-center justify-center rounded-md p-1.5 text-xs text-neutral-400 hover:bg-neutral-900 hover:text-white"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span className="sr-only">{t("msg.wsOpenFullPage")}</span>
          </a>
          <button
            type="button"
            data-testid="workspace-close"
            onClick={onClose}
            onMouseEnter={() => showHint(t("common.close"))}
            onFocus={() => showHint(t("common.close"))}
            aria-label={t("common.close")}
            title={t("common.close")}
            className="inline-flex items-center justify-center rounded-md p-1.5 text-neutral-400 hover:bg-neutral-900 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        {actionHint && (
          <div
            data-testid="workspace-action-hint"
            role="status"
            aria-live="polite"
            className="pointer-events-none absolute left-1/2 top-full z-20 mt-1 -translate-x-1/2 whitespace-nowrap rounded-md border border-neutral-700 bg-neutral-900/95 px-2 py-0.5 text-[0.8125rem] font-medium text-neutral-100 shadow-lg"
          >
            {actionHint}
          </div>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === "docs" && expanded ? (
          <div data-testid="workspace-docs-split" className="flex h-full min-h-0">
            <div className="w-64 shrink-0 border-r border-neutral-800 overflow-y-auto">
              {docsExplorerPane}
            </div>
            <div className="flex-1 min-w-0 overflow-y-auto">
              {selectedDocKey ? (
                <DocPreview
                  docKey={selectedDocKey}
                  onClose={backToDocList}
                  onNavigateDoc={(nextKey) => setSelectedDocKey(nextKey)}
                  onNavigateFolder={(src, folderPath) => handleNavigateFolder(src, folderPath, false)}
                  onQuoteToChat={onQuoteDocToChat}
                  fetchFn={fetchFn}
                  expanded={expanded}
                  onToggleExpand={onToggleExpand}
                />
              ) : (
                <div className="flex h-full items-center justify-center p-4 text-xs text-neutral-500">
                  {t("msg.wsDocsEmpty")}
                </div>
              )}
            </div>
          </div>
        ) : tab === "docs" && selectedDocKey ? (
          <div className="flex h-full min-h-0 flex-col">
            <div className="flex items-center justify-between gap-2 border-b border-neutral-800 px-3 py-1.5">
              <button
                type="button"
                data-testid="workspace-doc-back"
                onClick={backToDocList}
                className="shrink-0 text-xs text-neutral-300 hover:text-white"
              >
                {t("msg.wsBackToList")}
              </button>
              {selectedDocLabel && (
                <span className="truncate text-xs text-neutral-400" title={selectedDocLabel}>
                  {selectedDocLabel}
                </span>
              )}
              {selectedDocKey && (
                <DocsCopyLinkButton
                  getLink={() => {
                    const m = /^\/d\/([^/]+)\/(.*)$/.exec(selectedDocKey ?? "")
                    return buildWorkspaceDocsCopyLink(
                      typeof window === "undefined" ? "" : window.location.origin,
                      m?.[1] ?? "",
                      m?.[2] ?? "",
                    )
                  }}
                  label={t("msg.wsDocsCopyLink")}
                  copiedLabel={t("msg.wsDocsCopied")}
                />
              )}
            </div>
            <div className="min-h-0 flex-1">
              <DocPreview
                docKey={selectedDocKey}
                onClose={backToDocList}
                onNavigateDoc={(nextKey) => setSelectedDocKey(nextKey)}
                onNavigateFolder={(src, folderPath) => handleNavigateFolder(src, folderPath, true)}
                onQuoteToChat={onQuoteDocToChat}
                fetchFn={fetchFn}
                expanded={expanded}
                onToggleExpand={onToggleExpand}
              />
            </div>
          </div>
        ) : tab === "docs" ? (
          docsExplorerPane
        ) : tab === "schedule" ? (
          (() => {
            const layerVisibleScheduleItems = filterWorkspaceScheduleByLayers(scheduleItems, scheduleLayers)
            const agentRoles = Array.from(
              new Set(
                scheduleItems
                  .filter((item) => classifyWorkspaceScheduleKind(item) === "agent" && Boolean((item.role ?? "").trim()))
                  .map((item) => (item.role ?? "").trim()),
              ),
            ).sort((a, b) => a.localeCompare(b))
            const effectiveAgentFilter =
              scheduleAgentFilter && agentRoles.includes(scheduleAgentFilter) ? scheduleAgentFilter : null
            const visibleScheduleItems = effectiveAgentFilter
              ? layerVisibleScheduleItems.filter(
                  (item) => classifyWorkspaceScheduleKind(item) === "agent" && (item.role ?? "").trim() === effectiveAgentFilter,
                )
              : layerVisibleScheduleItems
            const grid = buildCalendarMonthGrid(calMonth.year, calMonth.monthIndex0)
            const gridFrom = grid[0]?.dateStr
            const gridTo = grid[grid.length - 1]?.dateStr
            const grouped = groupScheduleByDate(visibleScheduleItems, gridFrom, gridTo)
            const { ym } = monthRange(calMonth.year, calMonth.monthIndex0)
            const weekdays =
              locale === "en"
                ? ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
                : ["일", "월", "화", "수", "목", "금", "토"]
            const selectedEvents = grouped[selectedCalDate] ?? []
            const selectedCounts = selectedEvents.reduce(
              (acc, item) => {
                acc[classifyWorkspaceScheduleKind(item)] += 1
                return acc
              },
              { personal: 0, agent: 0, milestone: 0, company: 0 } as Record<WorkspaceScheduleKind, number>,
            )
            const kindLabel = (kind: WorkspaceScheduleKind): string => {
              if (kind === "personal") return locale === "en" ? "Personal" : "개인"
              if (kind === "agent") return locale === "en" ? "Agent" : "에이전트"
              if (kind === "milestone") return t("msg.wsScheduleKindMilestone")
              return locale === "en" ? "Group" : "그룹"
            }
            const renderScheduleRow = (item: WorkspaceScheduleItem) => {
              const kind = classifyWorkspaceScheduleKind(item)
              const style = SCHEDULE_KIND_STYLES[kind]
              const dateLabel = formatScheduleDateLabel(item)
              const ownerRole = kind === "agent" && item.role ? workspaceAgentRoleLabel(item.role, locale) : ""
              return (
                <li
                  key={item.id}
                  data-schedule-kind={kind}
                  data-schedule-role={kind === "agent" && item.role ? item.role : undefined}
                  className="flex items-start justify-between gap-2 rounded-md border border-neutral-800/80 bg-neutral-900/40 px-2.5 py-2"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <span
                      data-testid={`schedule-kind-icon-${kind}`}
                      title={ownerRole ? `${kindLabel(kind)} · ${ownerRole}` : kindLabel(kind)}
                      className={`mt-0.5 inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-medium shrink-0 ${style.badge}`}
                    >
                      {renderScheduleKindIcon(kind, "w-3 h-3 shrink-0")}
                      <span>{ownerRole ? `${kindLabel(kind)} · ${ownerRole}` : kindLabel(kind)}</span>
                    </span>
                    {ownerRole && (
                      <span
                        data-testid="workspace-schedule-agent-role"
                        title={item.role}
                        className="mt-0.5 inline-flex items-center rounded-full bg-violet-900/70 px-1.5 py-0.5 text-xs font-semibold text-violet-100 shrink-0"
                      >
                        {ownerRole}
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[0.9375rem] font-medium text-neutral-100">{item.title}</div>
                      <div className="mt-0.5 text-[0.8125rem] text-neutral-400">{dateLabel}</div>
                    </div>
                  </div>
                  {onCiteToChat && (
                    <button
                      type="button"
                      data-testid="workspace-cite-btn"
                      title={t("msg.wsCiteInChat")}
                      onClick={() =>
                        onCiteToChat(formatWorkspaceCite("schedule", { title: item.title, meta: dateLabel }, locale))
                      }
                      className="inline-flex items-center gap-1 rounded border border-neutral-800 px-1.5 py-0.5 text-[0.8125rem] text-neutral-300 hover:border-neutral-600 hover:text-white shrink-0"
                    >
                      <MessageSquareQuote className="w-3 h-3" />
                      <span>{t("msg.wsCite")}</span>
                    </button>
                  )}
                </li>
              )
            }
            const shiftMonth = (delta: number) => {
              const d = new Date(Date.UTC(calMonth.year, calMonth.monthIndex0 + delta, 1))
              setCalMonth({ year: d.getUTCFullYear(), monthIndex0: d.getUTCMonth() })
            }
            const goToday = () => {
              const now = new Date()
              setCalMonth({ year: now.getFullYear(), monthIndex0: now.getMonth() })
              setSelectedCalDate(todayStr)
            }
            return (
              <div className="p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="inline-flex rounded-md border border-neutral-800 bg-neutral-900/60 p-0.5">
                    <button
                      type="button"
                      data-testid="workspace-schedule-view-calendar"
                      onClick={() => setScheduleViewMode("calendar")}
                      className={`rounded px-2 py-0.5 text-xs font-medium ${
                        scheduleViewMode === "calendar"
                          ? "bg-neutral-800 text-white"
                          : "text-neutral-400 hover:text-neutral-200"
                      }`}
                    >
                      {t("msg.wsCalView")}
                    </button>
                    <button
                      type="button"
                      data-testid="workspace-schedule-view-list"
                      onClick={() => setScheduleViewMode("list")}
                      className={`rounded px-2 py-0.5 text-xs font-medium ${
                        scheduleViewMode === "list"
                          ? "bg-neutral-800 text-white"
                          : "text-neutral-400 hover:text-neutral-200"
                      }`}
                    >
                      {t("msg.wsListView")}
                    </button>
                  </div>
                  {scheduleViewMode === "calendar" && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        data-testid="workspace-cal-prev"
                        onClick={() => shiftMonth(-1)}
                        className="rounded border border-neutral-800 px-1.5 py-0.5 text-xs text-neutral-300 hover:bg-neutral-800 hover:text-white"
                      >
                        ◀
                      </button>
                      <span className="min-w-[64px] text-center text-xs font-medium text-neutral-100">{ym}</span>
                      <button
                        type="button"
                        data-testid="workspace-cal-today"
                        onClick={goToday}
                        className="rounded border border-neutral-800 px-1.5 py-0.5 text-[0.8125rem] text-neutral-300 hover:bg-neutral-800 hover:text-white"
                      >
                        {t("msg.wsCalToday")}
                      </button>
                      <button
                        type="button"
                        data-testid="workspace-cal-next"
                        onClick={() => shiftMonth(1)}
                        className="rounded border border-neutral-800 px-1.5 py-0.5 text-xs text-neutral-300 hover:bg-neutral-800 hover:text-white"
                      >
                        ▶
                      </button>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    data-testid="workspace-schedule-filter"
                    className="inline-flex flex-wrap rounded-md border border-neutral-800 bg-neutral-900/60 p-0.5"
                  >
                    {(
                      [
                        ["personal", "workspace-schedule-filter-personal", locale === "en" ? "Personal" : "개인", "bg-emerald-700/80 text-white"],
                        ["milestone", "workspace-schedule-filter-milestone", t("msg.wsScheduleKindMilestone"), "bg-amber-700/80 text-white"],
                        ["agent", "workspace-schedule-filter-agent", locale === "en" ? "Agent" : "에이전트", "bg-violet-700/80 text-white"],
                        ["group", "workspace-schedule-filter-group", locale === "en" ? "Group" : "그룹", "bg-blue-700/80 text-white"],
                      ] as const
                    ).map(([key, testId, label, activeClass]) => (
                      <button
                        key={key}
                        type="button"
                        data-testid={testId}
                        aria-pressed={Boolean(scheduleLayers[key])}
                        onClick={() => toggleWorkspaceScheduleLayer(key)}
                        className={`rounded px-2 py-0.5 text-xs font-medium ${
                          scheduleLayers[key] ? activeClass : "text-neutral-400 hover:text-neutral-200"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                    <button
                      key="all"
                      type="button"
                      data-testid="workspace-schedule-filter-all"
                      aria-pressed={allWorkspaceLayersOn}
                      onClick={toggleAllWorkspaceScheduleLayers}
                      className={`rounded px-2 py-0.5 text-xs font-medium ${
                        allWorkspaceLayersOn ? "bg-neutral-800 text-white" : "text-neutral-400 hover:text-neutral-200"
                      }`}
                    >
                      {locale === "en" ? "All" : "전체"}
                    </button>
                  </div>
                  <button
                    type="button"
                    data-testid="workspace-schedule-add-toggle"
                    onClick={() => {
                      setSchedAddOpen((v) => !v)
                      setSchedAddError(null)
                    }}
                    className="inline-flex items-center gap-1 rounded border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-[0.8125rem] font-medium text-neutral-200 hover:border-neutral-500 hover:text-white"
                  >
                    <Plus className="w-3 h-3" />
                    <span>{locale === "en" ? "Add" : "일정 등록"}</span>
                  </button>
                </div>

                {scheduleLayers.agent && agentRoles.length > 0 && (
                  <div data-testid="workspace-schedule-agent-filters" className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      data-testid="workspace-schedule-agent-filter-all"
                      aria-pressed={effectiveAgentFilter === null}
                      onClick={() => setScheduleAgentFilter(null)}
                      className={`rounded-full px-2 py-0.5 text-[0.8125rem] ${
                        effectiveAgentFilter === null
                          ? "bg-violet-700 text-white"
                          : "bg-neutral-900 text-neutral-400 hover:text-neutral-200"
                      }`}
                    >
                      {locale === "en" ? "All" : "전체"}
                    </button>
                    {agentRoles.map((role) => {
                      const active = effectiveAgentFilter === role
                      return (
                        <button
                          key={role}
                          type="button"
                          data-testid={`workspace-schedule-agent-filter-${role}`}
                          aria-pressed={active}
                          onClick={() => setScheduleAgentFilter((prev) => (prev === role ? null : role))}
                          className={`rounded-full px-2 py-0.5 text-[0.8125rem] ${
                            active
                              ? "bg-violet-700 text-white"
                              : "bg-neutral-900 text-neutral-300 hover:bg-neutral-800"
                          }`}
                        >
                          {workspaceAgentRoleLabel(role, locale)}
                        </button>
                      )
                    })}
                  </div>
                )}

                {schedAddOpen && (
                  <form
                    data-testid="workspace-schedule-add-form"
                    className="rounded-md border border-neutral-800 bg-neutral-900/70 p-2.5 space-y-2 text-xs"
                    onSubmit={async (e) => {
                      e.preventDefault()
                      if (schedMutating) return
                      const title = schedAddTitle.trim()
                      if (!title) {
                        setSchedAddError(locale === "en" ? "Title is required." : "제목을 입력해 주세요.")
                        return
                      }
                      setSchedMutating(true)
                      setSchedAddError(null)
                      try {
                        if (schedAddScope === "personal") {
                          let rev = personalRevisionRef.current
                          if (!rev) {
                            const getRes = await fetchFn("/schedule-personal", { cache: "no-store" })
                            if (getRes.ok) {
                              const etag = getRes.headers?.get?.("etag") ?? null
                              const getBody = (await getRes.json()) as { revision?: string }
                              rev = etag || (typeof getBody?.revision === "string" && getBody.revision ? `"${getBody.revision.replace(/^"|"$/g, "")}"` : null)
                              if (rev) personalRevisionRef.current = rev
                            }
                          }
                          const res = await fetchFn("/schedule-personal", {
                            method: "POST",
                            headers: {
                              "content-type": "application/json",
                              ...(rev ? { "if-match": rev } : {}),
                            },
                            body: JSON.stringify({ title, start: schedAddDate, end: schedAddDate, allDay: true, memo: "" }),
                          })
                          if (!res.ok) throw new Error(`HTTP ${res.status}`)
                          const nextEtag = res.headers?.get?.("etag") ?? null
                          const postBody = (await res.json().catch(() => null)) as { revision?: string } | null
                          const nextRev = nextEtag || (typeof postBody?.revision === "string" && postBody.revision ? `"${postBody.revision.replace(/^"|"$/g, "")}"` : null)
                          if (nextRev) personalRevisionRef.current = nextRev
                        } else {
                          const targetRole = schedAddRole || workRoles[0] || ""
                          if (!targetRole) throw new Error(locale === "en" ? "Select an agent role." : "담당 에이전트를 선택해 주세요.")
                          const dueIso = schedAddDate ? `${schedAddDate}T00:00:00.000Z` : null
                          const res = await fetchFn("/api/portal/ledger", {
                            method: "POST",
                            headers: { "content-type": "application/json", "Idempotency-Key": makeClientRequestId("sched") },
                            body: JSON.stringify({
                              role: targetRole,
                              title,
                              scheduleScope: schedAddScope,
                              scheduleType: schedAddType,
                              ...(schedAddType === "recurring"
                                ? { recurrence: { every: schedAddEvery, time: "09:00", timezone: "Asia/Seoul", anchorDate: schedAddDate } }
                                : schedAddType === "once" && dueIso
                                  ? { due: dueIso }
                                  : {}),
                            }),
                          })
                          if (!res.ok) throw new Error(`HTTP ${res.status}`)
                        }
                        setSchedAddTitle("")
                        setSchedAddOpen(false)
                        scheduleLoadedMonthRef.current = null
                        setScheduleReloadTick((n) => n + 1)
                        if (schedAddScope !== "personal") {
                          workStartedRef.current = false
                        }
                      } catch (err: any) {
                        setSchedAddError(err?.message || "Failed")
                      } finally {
                        setSchedMutating(false)
                      }
                    }}
                  >
                    <input
                      type="text"
                      value={schedAddTitle}
                      onChange={(e) => setSchedAddTitle(e.target.value)}
                      placeholder={locale === "en" ? "Schedule / Task title" : "일정·작업 제목"}
                      className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                    />
                    <div className="grid grid-cols-2 gap-1.5">
                      <select
                        value={schedAddScope}
                        onChange={(e) => setSchedAddScope(e.target.value as "personal" | "agent" | "group")}
                        className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                      >
                        <option value="personal">{locale === "en" ? "Personal" : "개인 일정"}</option>
                        <option value="agent">{locale === "en" ? "Agent" : "에이전트 일정"}</option>
                        <option value="group">{locale === "en" ? "Group" : "그룹 일정"}</option>
                      </select>
                      <input
                        type="date"
                        value={schedAddDate}
                        onChange={(e) => setSchedAddDate(e.target.value)}
                        className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                      />
                    </div>
                    {schedAddScope !== "personal" && (
                      <div className="grid grid-cols-2 gap-1.5">
                        <select
                          value={schedAddRole}
                          onChange={(e) => setSchedAddRole(e.target.value)}
                          className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                        >
                          {workRoles.map((r) => (
                            <option key={r} value={r}>{r}</option>
                          ))}
                        </select>
                        <select
                          value={schedAddType}
                          onChange={(e) => setSchedAddType(e.target.value as "once" | "ongoing" | "recurring" | "undecided")}
                          className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                        >
                          <option value="once">{locale === "en" ? "One-off" : "단발 업무"}</option>
                          <option value="recurring">{locale === "en" ? "Recurring" : "반복 업무"}</option>
                          <option value="ongoing">{locale === "en" ? "Ongoing" : "상시 업무"}</option>
                          <option value="undecided">{locale === "en" ? "Undecided" : "미정"}</option>
                        </select>
                      </div>
                    )}
                    {schedAddScope !== "personal" && schedAddType === "recurring" && (
                      <select
                        value={schedAddEvery}
                        onChange={(e) => setSchedAddEvery(e.target.value as "day" | "week" | "month")}
                        className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                      >
                        <option value="day">{locale === "en" ? "Daily" : "매일 반복"}</option>
                        <option value="week">{locale === "en" ? "Weekly" : "매주 반복"}</option>
                        <option value="month">{locale === "en" ? "Monthly" : "매월 반복"}</option>
                      </select>
                    )}
                    {schedAddError && <p className="text-[0.8125rem] text-rose-300">{schedAddError}</p>}
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setSchedAddOpen(false)}
                        className="rounded border border-neutral-700 px-2 py-0.5 text-[0.8125rem] text-neutral-300"
                      >
                        {locale === "en" ? "Cancel" : "취소"}
                      </button>
                      <button
                        type="submit"
                        disabled={schedMutating}
                        className="rounded bg-blue-600 px-2.5 py-0.5 text-[0.8125rem] font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                      >
                        {locale === "en" ? "Save" : "저장"}
                      </button>
                    </div>
                  </form>
                )}

                <div
                  data-testid="workspace-schedule-legend"
                  className="flex flex-wrap items-center gap-3 rounded-md border border-neutral-800/70 bg-neutral-900/40 px-2.5 py-1 text-[0.8125rem]"
                >
                  {(["personal", "agent", "company", "milestone"] as WorkspaceScheduleKind[]).map((kind) => (
                    <span
                      key={kind}
                      className={`inline-flex items-center gap-1 font-medium ${SCHEDULE_KIND_STYLES[kind].legendText}`}
                    >
                      {renderScheduleKindIcon(kind, "w-3 h-3 shrink-0")}
                      <span>{kindLabel(kind)}</span>
                    </span>
                  ))}
                </div>

                {scheduleStatus === "loading" && <p className="text-xs text-neutral-400">{t("msg.wsLoading")}</p>}
                {scheduleStatus === "error" && <p className="text-xs text-red-300">{t("msg.wsError")}</p>}

                {scheduleViewMode === "calendar" ? (
                  <div data-testid="workspace-schedule-calendar" className="space-y-2.5">
                    <div className="grid grid-cols-7 gap-1 text-center text-[0.8125rem] font-medium text-neutral-400">
                      {weekdays.map((wd) => (
                        <div key={wd} className="py-1">
                          {wd}
                        </div>
                      ))}
                    </div>
                    <div className="space-y-1">
                      {Array.from({ length: Math.ceil(grid.length / 7) }, (_, weekIdx) => {
                        const weekCells = grid.slice(weekIdx * 7, weekIdx * 7 + 7)
                        const { bars: weekSpanBars, hiddenByCol } = layoutWeekSpanBars(
                          weekCells,
                          visibleScheduleItems,
                        )
                        return (
                          <div
                            key={weekCells[0]?.dateStr ?? weekIdx}
                            data-testid={`workspace-cal-week-${weekIdx}`}
                            className="space-y-0.5"
                          >
                            <div className="grid grid-cols-7 gap-1">
                              {weekCells.map((cell, colIdx) => {
                                const dayEvents = grouped[cell.dateStr] ?? []
                                const singleDayEvents = dayEvents.filter((ev) => {
                                  const s = extractScheduleDateKey(ev)
                                  const rawEnd = extractScheduleEndKey(ev)
                                  const e = rawEnd && rawEnd >= s ? rawEnd : s
                                  return !(s && e && e > s)
                                })
                                const isToday = cell.dateStr === todayStr
                                const isSelected = cell.dateStr === selectedCalDate
                                const previewEvents = singleDayEvents.slice(0, 2)
                                const overflowCount =
                                  Math.max(0, singleDayEvents.length - previewEvents.length) +
                                  (hiddenByCol[colIdx] ?? 0)
                                const tooltip = dayEvents
                                  .map((ev) => `[${kindLabel(classifyWorkspaceScheduleKind(ev))}] ${ev.title}`)
                                  .join("\n")
                                return (
                                  <button
                                    key={cell.dateStr}
                                    type="button"
                                    data-testid={`workspace-cal-day-${cell.dateStr}`}
                                    title={tooltip || undefined}
                                    onClick={() => setSelectedCalDate(cell.dateStr)}
                                    className={`relative flex min-h-[54px] flex-col items-stretch justify-start rounded-md border p-1 text-left text-xs transition-colors ${
                                      isSelected
                                        ? "border-blue-500 bg-blue-950/60 text-white"
                                        : isToday
                                          ? "border-amber-500/70 bg-amber-950/30 text-amber-200"
                                          : cell.inCurrentMonth
                                            ? "border-neutral-800/80 bg-neutral-900/40 text-neutral-200 hover:bg-neutral-800/70"
                                            : "border-transparent bg-neutral-950/40 text-neutral-600 hover:bg-neutral-900/40"
                                    }`}
                                  >
                                    <div className="flex items-center justify-between gap-0.5">
                                      <span className="text-[0.8125rem] leading-none">{cell.day}</span>
                                      {dayEvents.length > 0 && (
                                        <span className="inline-flex items-center gap-0.5">
                                          {dayEvents.some((ev) => ev.layer === "personal") && (
                                            <span
                                              data-testid={`workspace-cal-personal-dot-${cell.dateStr}`}
                                              className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400"
                                            />
                                          )}
                                          <span
                                            data-testid={`workspace-cal-badge-${cell.dateStr}`}
                                            className="inline-flex min-w-[14px] items-center justify-center rounded-full bg-neutral-800/90 px-1 text-[9px] font-semibold leading-tight text-neutral-200"
                                          >
                                            {dayEvents.length}
                                          </span>
                                        </span>
                                      )}
                                    </div>
                                    {(previewEvents.length > 0 || overflowCount > 0) && (
                                      <div className="mt-0.5 flex flex-col gap-0.5 overflow-hidden">
                                        {previewEvents.map((ev) => {
                                          const kind = classifyWorkspaceScheduleKind(ev)
                                          return (
                                            <span
                                              key={ev.id}
                                              data-schedule-kind={kind}
                                              className={`flex items-center gap-0.5 truncate rounded-sm px-1 py-0.5 text-[9px] leading-tight ${SCHEDULE_KIND_STYLES[kind].cellPill}`}
                                            >
                                              {renderScheduleKindIcon(kind, "w-2.5 h-2.5 shrink-0")}
                                              <span className="truncate">{ev.title}</span>
                                            </span>
                                          )
                                        })}
                                        {overflowCount > 0 && (
                                          <span className="text-[9px] leading-none text-neutral-400">
                                            +{overflowCount}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </button>
                                )
                              })}
                            </div>
                            {weekSpanBars.length > 0 && (
                              <div className="grid grid-cols-7 gap-x-0 gap-y-0.5">
                                {weekSpanBars.map((bar) => {
                                  const kind = classifyWorkspaceScheduleKind(bar.event)
                                  const roundClass =
                                    !bar.continuesLeft && !bar.continuesRight
                                      ? "rounded-sm"
                                      : !bar.continuesLeft
                                        ? "rounded-l-sm rounded-r-none"
                                        : !bar.continuesRight
                                          ? "rounded-r-sm rounded-l-none"
                                          : "rounded-none"
                                  return (
                                    <button
                                      key={`${bar.event.id}-${weekIdx}`}
                                      type="button"
                                      data-testid={`workspace-cal-span-${bar.event.id}`}
                                      data-span-cols={bar.span}
                                      data-schedule-kind={kind}
                                      title={`[${kindLabel(kind)}] ${bar.event.title}`}
                                      onClick={() => setSelectedCalDate(bar.clampedStart)}
                                      style={{
                                        gridColumn: `${bar.startCol} / span ${bar.span}`,
                                        gridRow: bar.lane + 1,
                                      }}
                                      className={`flex items-center gap-0.5 truncate px-1.5 py-0.5 text-left text-xs font-medium leading-tight transition-opacity hover:opacity-90 ${roundClass} ${SCHEDULE_KIND_STYLES[kind].cellPill}`}
                                    >
                                      {renderScheduleKindIcon(kind, "w-2.5 h-2.5 shrink-0")}
                                      <span className="truncate">{bar.event.title}</span>
                                    </button>
                                  )
                                })}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                    <div
                      data-testid="workspace-schedule-selected-day"
                      className="space-y-1.5 border-t border-neutral-800 pt-2"
                    >
                      <div className="text-[0.8125rem] font-semibold text-neutral-300">
                        {`${selectedCalDate} (${kindLabel("personal")} ${selectedCounts.personal} · ${kindLabel("agent")} ${selectedCounts.agent} · ${kindLabel("company")} ${selectedCounts.company} · ${kindLabel("milestone")} ${selectedCounts.milestone})`}
                      </div>
                      {selectedEvents.length === 0 ? (
                        <p className="text-xs text-neutral-500">{t("msg.wsCalNoEventsOnDate")}</p>
                      ) : (
                        <ul className="space-y-1.5">{selectedEvents.map(renderScheduleRow)}</ul>
                      )}
                    </div>
                  </div>
                ) : (
                  <div data-testid="workspace-schedule-list" className="space-y-1.5">
                    {scheduleStatus === "ready" && visibleScheduleItems.length === 0 && (
                      <p className="text-xs text-neutral-500">{t("msg.wsScheduleEmpty")}</p>
                    )}
                    <ul className="space-y-1.5">{visibleScheduleItems.map(renderScheduleRow)}</ul>
                  </div>
                )}
              </div>
            )
          })()
        ) : tab === "decisions" ? (
          <div className="p-3 space-y-2">
            <div className="flex items-center justify-end">
              <button
                type="button"
                data-testid="workspace-decisions-refresh"
                onClick={() => setDecisionsReloadTick((n) => n + 1)}
                className="inline-flex items-center gap-1 rounded border border-neutral-800 px-2 py-0.5 text-[0.8125rem] text-neutral-300 hover:border-neutral-600 hover:text-white"
              >
                <span aria-hidden="true">↻</span>
                <span>{t("msg.wsDecisionsRefresh")}</span>
              </button>
            </div>
            {decisionsStatus === "loading" && <p className="text-xs text-neutral-400">{t("msg.wsLoading")}</p>}
            {decisionsStatus === "error" && <p className="text-xs text-red-300">{t("msg.wsError")}</p>}
            {decisionsStatus === "ready" && decisionItems.length === 0 && (
              <p className="text-xs text-neutral-500">{t("msg.wsDecisionsEmpty")}</p>
            )}
            <ul className="space-y-1.5">
              {decisionItems.map((item) => {
                const requestIso = item.createdAt ?? item.updatedAt ?? null
                const requestLabel = formatDecisionTimestamp(requestIso)
                const expanded = expandedDecisionIds.has(item.id)
                const detailText = item.fullDetail ?? item.detail ?? null
                const createdLabel = item.createdAt ? formatDecisionTimestamp(item.createdAt) : null
                const updatedLabel = item.updatedAt ? formatDecisionTimestamp(item.updatedAt) : null
                return (
                <li
                  key={item.id}
                  className="rounded-md border border-neutral-800/80 bg-neutral-900/40 px-2.5 py-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      data-testid={`workspace-decision-card-toggle-${item.id}`}
                      aria-expanded={expanded}
                      title={expanded ? t("msg.wsWorkHideDetails") : t("msg.wsWorkShowDetails")}
                      onClick={() =>
                        setExpandedDecisionIds((prev) => {
                          const next = new Set(prev)
                          if (next.has(item.id)) next.delete(item.id)
                          else next.add(item.id)
                          return next
                        })
                      }
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="truncate text-[0.9375rem] font-medium text-neutral-100">{item.title}</div>
                      <div className="mt-1 flex items-center gap-1.5">
                        <span className="rounded bg-amber-950 px-1.5 py-0.5 text-xs font-medium text-amber-200">
                          {item.status}
                        </span>
                        {item.kind && <span className="text-[0.8125rem] text-neutral-500">{item.kind}</span>}
                        {requestLabel && (
                          <time
                            dateTime={requestIso ?? undefined}
                            title={requestIso ?? undefined}
                            data-testid={`decision-time-${item.id}`}
                            className="shrink-0 whitespace-nowrap text-xs font-medium text-neutral-300 tabular-nums"
                          >
                            {requestLabel}
                          </time>
                        )}
                      </div>
                    </button>
                    <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                      {onCiteToChat && (
                        <button
                          type="button"
                          data-testid="workspace-cite-btn"
                          title={t("msg.wsCiteInChat")}
                          onClick={() =>
                            onCiteToChat(formatWorkspaceCite("decisions", { title: item.title, meta: item.status }, locale))
                          }
                          className="inline-flex items-center gap-1 rounded border border-neutral-800 px-1.5 py-0.5 text-[0.8125rem] text-neutral-300 hover:border-neutral-600 hover:text-white shrink-0"
                        >
                          <MessageSquareQuote className="w-3 h-3" />
                          <span>{t("msg.wsCite")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  {expanded && (
                    <div
                      data-testid={`workspace-decision-card-detail-${item.id}`}
                      className="mt-2 space-y-1.5 border-t border-neutral-800/70 pt-2 text-[0.8125rem] text-neutral-300"
                    >
                      <div className="text-[0.9375rem] font-medium text-neutral-100">{item.title}</div>
                      {detailText && <div className="whitespace-pre-wrap text-neutral-200">{detailText}</div>}
                      {item.url && isSafeWorkspaceWorkLink(item.url) && (
                        <div>
                          <a href={item.url} target="_blank" rel="noreferrer" className="text-blue-300 underline break-all">
                            {item.url}
                          </a>
                        </div>
                      )}
                      {(item.displayId || item.source || item.actor) && (
                        <div className="text-xs text-neutral-500">
                          {[item.displayId ?? "", item.source ?? "", item.actor ?? ""].filter(Boolean).join(" · ")}
                        </div>
                      )}
                      {(createdLabel || updatedLabel) && (
                        <div className="text-xs text-neutral-500 tabular-nums">
                          {[
                            item.createdAt ? `${locale === "en" ? "created " : "생성 "}${createdLabel ?? item.createdAt}` : "",
                            item.updatedAt ? `${locale === "en" ? "updated " : "수정 "}${updatedLabel ?? item.updatedAt}` : "",
                          ].filter(Boolean).join(" · ")}
                        </div>
                      )}
                    </div>
                  )}
                </li>
                )
              })}
            </ul>
          </div>
        ) : (
          (() => {
            const localSummary = summarizeWorkspaceWork(workItems)
            // Server `summary.byGroup` (full ledger roll-up) beats the 40-item
            // slice: chip counts sum to `summary.total` 1:1. With a status
            // filter active the chip shows that bucket so counts stay coherent.
            const serverGroups = summarizeWorkspaceWorkByGroup(workServerSummary?.byGroup)
            const groupCountFor = (
              g: { total: number; inProgress: number; pending: number; interrupted: number; done: number },
            ): number => resolveWorkGroupChipCount(g, workStatusFilter)
            const summary = {
              total: workServerSummary ? workServerSummary.total : localSummary.total,
              inProgress: workServerSummary
                ? workServerSummary.open + workServerSummary.in_progress + workServerSummary.review_pending
                : localSummary.inProgress,
              pending: workServerSummary
                ? workServerSummary.waiting + workServerSummary.waiting_human + workServerSummary.escalated_human
                : localSummary.pending,
              interrupted: workServerSummary
                ? workServerSummary.interrupted
                : workItems.filter((item) => item.status === "interrupted").length,
              done: workServerSummary ? workServerSummary.done + workServerSummary.dropped : localSummary.done,
              groups: serverGroups.length > 0
                ? serverGroups.map((g) => ({ key: g.key, count: groupCountFor(g) }))
                : localSummary.groups,
            }
            const filteredWork = workItems.filter((item) => {
              if (workStatusFilter === "interrupted") {
                if (item.status !== "interrupted") return false
              } else if (workStatusFilter !== "all" && classifyWorkStatus(item.status) !== workStatusFilter) {
                return false
              }
              if (workGroupFilter && resolveWorkGroupKey(item) !== workGroupFilter) {
                return false
              }
              return true
            })
            const statusCards: Array<{
              key: "all" | "inProgress" | "pending" | "done" | "interrupted"
              label: string
              count: number
              tone: string
            }> = [
              { key: "all", label: t("msg.wsWorkTotal"), count: summary.total, tone: "text-neutral-100" },
              { key: "inProgress", label: t("msg.wsWorkInProgress"), count: summary.inProgress, tone: "text-blue-300" },
              { key: "pending", label: t("msg.wsWorkPending"), count: summary.pending, tone: "text-amber-300" },
              { key: "interrupted", label: t("msg.wsWorkInterrupted"), count: summary.interrupted, tone: "text-orange-300" },
              { key: "done", label: t("msg.wsWorkDone"), count: summary.done, tone: "text-emerald-300" },
            ]
            const scheduleTypeTag = (st: WorkspaceWorkItem["scheduleType"]) => {
              if (st === "recurring") return locale === "en" ? "Recurring" : "반복"
              if (st === "ongoing") return locale === "en" ? "Ongoing" : "상시"
              if (st === "once") return locale === "en" ? "One-off" : "단발"
              return locale === "en" ? "Undecided" : "미정"
            }
            const handleQuickCycle = async (item: WorkspaceWorkItem) => {
              const action = item.status === "waiting" ? "start_run" : "finish_run"
              const mutKey = `${item.role}:${item.id}`
              setWorkMutatingId(mutKey)
              setWorkMutateError(null)
              try {
                const res = await fetchFn(`/api/portal/ledger/${encodeURIComponent(item.role)}/${encodeURIComponent(item.id)}`, {
                  method: "PATCH",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ action }),
                })
                if (!res.ok) {
                  throw new Error(`HTTP ${res.status}`)
                }
                workStartedRef.current = false
                await reloadWorkLedger()
                scheduleLoadedMonthRef.current = null
                setScheduleReloadTick((n) => n + 1)
              } catch (err: any) {
                setWorkMutateError(err?.message || (locale === "en" ? "Status update failed" : "상태 전환에 실패했습니다."))
              } finally {
                setWorkMutatingId(null)
              }
            }
            return (
              <div className="p-3 space-y-2.5">
                {workStatus === "loading" && <p className="text-xs text-neutral-400">{t("msg.wsLoading")}</p>}
                {workStatus === "error" && <p className="text-xs text-red-300">{t("msg.wsError")}</p>}
                {workMutateError && <p className="text-xs text-rose-300">{workMutateError}</p>}

                {/* 실제 AI 동시작업 쓰레드 섹션: systemd 실측 유닛 + 호스트/구독 (기본 접힘) */}
                <WorkerPanel
                  workers={workWorkerUnits}
                  host={workHostStats}
                  subscription={workSubscription}
                  subscriptions={workSubscriptions}
                  thresholds={workThresholds}
                  maxSubagents={workMaxSubagents}
                  roles={workRoles.filter((r) => !isReservedLedgerStem(r))}
                  issueSlotCount={workIssueSlots}
                  systemdProbeOk={workSystemdProbeOk}
                  locale={locale}
                  open={workPanelOpen}
                  onToggle={toggleWorkPanel}
                />

                <div data-testid="workspace-work-dashboard" className="space-y-2">
                  <div className="grid grid-cols-5 gap-1.5">
                    {statusCards.map((card) => {
                      const active = workStatusFilter === card.key
                      return (
                        <button
                          key={card.key}
                          type="button"
                          data-testid={`workspace-work-stat-${card.key}`}
                          onClick={() =>
                            setWorkStatusFilter((prev) => (prev === card.key && card.key !== "all" ? "all" : card.key))
                          }
                          className={`rounded-md border px-2 py-1.5 text-left transition-colors ${
                            active
                              ? "border-blue-500 bg-blue-950/40"
                              : "border-neutral-800/80 bg-neutral-900/40 hover:bg-neutral-800/60"
                          }`}
                        >
                          <div className="truncate text-xs text-neutral-400">{card.label}</div>
                          <div className={`mt-0.5 text-sm font-semibold ${card.tone}`}>{card.count}</div>
                        </button>
                      )
                    })}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex flex-wrap gap-1">
                      <button
                        type="button"
                        data-testid="workspace-work-group-all"
                        onClick={() => setWorkGroupFilter(null)}
                        className={`rounded-full px-2 py-0.5 text-[0.8125rem] ${
                          workGroupFilter === null
                            ? "bg-neutral-700 text-white"
                            : "bg-neutral-900 text-neutral-400 hover:text-neutral-200"
                        }`}
                      >
                        {t("msg.wsWorkAllGroups")}
                      </button>
                      {summary.groups.map((g) => {
                        const active = workGroupFilter === g.key
                        return (
                          <button
                            key={g.key}
                            type="button"
                            data-testid={`workspace-work-group-${g.key}`}
                            onClick={() => setWorkGroupFilter((prev) => (prev === g.key ? null : g.key))}
                            className={`rounded-full px-2 py-0.5 text-[0.8125rem] ${
                              active
                                ? "bg-blue-700 text-white"
                                : "bg-neutral-900 text-neutral-300 hover:bg-neutral-800"
                            }`}
                          >
                            {g.key} ({g.count})
                          </button>
                        )
                      })}
                    </div>
                    {workRoles.length > 0 && (
                      <button
                        type="button"
                        data-testid="workspace-work-add-toggle"
                        onClick={() => {
                          setWorkAddOpen((v) => !v)
                          setWorkAddError(null)
                        }}
                        className="inline-flex items-center gap-1 rounded border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-[0.8125rem] font-medium text-neutral-200 hover:border-neutral-500 hover:text-white"
                      >
                        <Plus className="w-3 h-3" />
                        <span>{locale === "en" ? "New Work" : "작업 등록"}</span>
                      </button>
                    )}
                  </div>
                </div>

                {workAddOpen && (
                  <form
                    data-testid="workspace-work-add-form"
                    className="rounded-md border border-neutral-800 bg-neutral-900/70 p-2.5 space-y-2 text-xs"
                    onSubmit={async (e) => {
                      e.preventDefault()
                      if (workAdding) return
                      const title = workAddTitle.trim()
                      if (!title) {
                        setWorkAddError(locale === "en" ? "Title is required." : "작업 제목을 입력해 주세요.")
                        return
                      }
                      const targetRole = workAddRole || workRoles[0] || ""
                      if (!targetRole) {
                        setWorkAddError(locale === "en" ? "Role is required." : "담당 에이전트를 선택해 주세요.")
                        return
                      }
                      setWorkAdding(true)
                      setWorkAddError(null)
                      try {
                        const resultLinks = workAddResultLinks.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)
                        const note = workAddNote.trim()
                        const res = await fetchFn("/api/portal/ledger", {
                          method: "POST",
                          headers: { "content-type": "application/json", "Idempotency-Key": makeClientRequestId("work") },
                          body: JSON.stringify({
                            role: targetRole,
                            title,
                            ...(note ? { note } : {}),
                            resultLinks,
                            scheduleScope: workAddScope,
                            scheduleType: workAddType,
                            ...(workAddType === "recurring"
                              ? { recurrence: { every: workAddEvery, time: workAddTime, timezone: "Asia/Seoul" } }
                              : workAddType === "once" && workAddDue
                                ? { due: `${workAddDue}T00:00:00.000Z` }
                                : {}),
                          }),
                        })
                        if (!res.ok) throw new Error(`HTTP ${res.status}`)
                        setWorkAddTitle("")
                        setWorkAddNote("")
                        setWorkAddResultLinks("")
                        setWorkAddOpen(false)
                        workStartedRef.current = false
                        await reloadWorkLedger()
                        scheduleLoadedMonthRef.current = null
                        setScheduleReloadTick((n) => n + 1)
                      } catch (err: any) {
                        setWorkAddError(err?.message || "Failed")
                      } finally {
                        setWorkAdding(false)
                      }
                    }}
                  >
                    <input
                      type="text"
                      value={workAddTitle}
                      onChange={(e) => setWorkAddTitle(e.target.value)}
                      placeholder={locale === "en" ? "Work card title" : "작업 카드 제목"}
                      className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                    />
                    <textarea
                      aria-label={t("msg.wsWorkNoteLabel")}
                      data-testid="workspace-work-add-note"
                      value={workAddNote}
                      onChange={(e) => setWorkAddNote(e.target.value)}
                      placeholder={t("msg.wsWorkNotePlaceholder")}
                      rows={2}
                      className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                    />
                    <textarea
                      aria-label={locale === "en" ? "Result links" : "결과 링크"}
                      data-testid="workspace-work-add-result-links"
                      value={workAddResultLinks}
                      onChange={(e) => setWorkAddResultLinks(e.target.value)}
                      placeholder={locale === "en" ? "Result links, one per line" : "결과 링크를 한 줄에 하나씩 입력"}
                      className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                    />
                    <div className="grid grid-cols-3 gap-1.5">
                      <select
                        value={workAddRole}
                        onChange={(e) => setWorkAddRole(e.target.value)}
                        className="rounded border border-neutral-700 bg-neutral-950 px-1.5 py-1 text-xs text-neutral-100"
                      >
                        {workRoles.map((r) => (
                          <option key={r} value={r}>{r}</option>
                        ))}
                      </select>
                      <select
                        value={workAddScope}
                        onChange={(e) => setWorkAddScope(e.target.value as "personal" | "agent" | "group")}
                        className="rounded border border-neutral-700 bg-neutral-950 px-1.5 py-1 text-xs text-neutral-100"
                      >
                        <option value="agent">{locale === "en" ? "Agent" : "에이전트"}</option>
                        <option value="group">{locale === "en" ? "Group" : "그룹"}</option>
                        <option value="personal">{locale === "en" ? "Personal" : "개인"}</option>
                      </select>
                      <select
                        value={workAddType}
                        onChange={(e) => setWorkAddType(e.target.value as "once" | "ongoing" | "recurring" | "undecided")}
                        className="rounded border border-neutral-700 bg-neutral-950 px-1.5 py-1 text-xs text-neutral-100"
                      >
                        <option value="once">{locale === "en" ? "One-off" : "단발 업무"}</option>
                        <option value="recurring">{locale === "en" ? "Recurring" : "반복 업무"}</option>
                        <option value="ongoing">{locale === "en" ? "Ongoing" : "상시 업무"}</option>
                        <option value="undecided">{locale === "en" ? "Undecided" : "미정"}</option>
                      </select>
                    </div>
                    {workAddType === "once" && (
                      <input
                        type="date"
                        value={workAddDue}
                        onChange={(e) => setWorkAddDue(e.target.value)}
                        className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                      />
                    )}
                    {workAddType === "recurring" && (
                      <div className="grid grid-cols-2 gap-1.5">
                        <select
                          value={workAddEvery}
                          onChange={(e) => setWorkAddEvery(e.target.value as "day" | "week" | "month")}
                          className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                        >
                          <option value="day">{locale === "en" ? "Daily" : "매일"}</option>
                          <option value="week">{locale === "en" ? "Weekly" : "매주"}</option>
                          <option value="month">{locale === "en" ? "Monthly" : "매월"}</option>
                        </select>
                        <input
                          type="time"
                          value={workAddTime}
                          onChange={(e) => setWorkAddTime(e.target.value)}
                          className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                        />
                      </div>
                    )}
                    {workAddError && <p className="text-[0.8125rem] text-rose-300">{workAddError}</p>}
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setWorkAddOpen(false)}
                        className="rounded border border-neutral-700 px-2 py-0.5 text-[0.8125rem] text-neutral-300"
                      >
                        {locale === "en" ? "Cancel" : "취소"}
                      </button>
                      <button
                        type="submit"
                        disabled={workAdding}
                        className="rounded bg-blue-600 px-2.5 py-0.5 text-[0.8125rem] font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                      >
                        {locale === "en" ? "Save" : "저장"}
                      </button>
                    </div>
                  </form>
                )}

                {workStatus === "ready" && filteredWork.length === 0 && (
                  <p className="text-xs text-neutral-500">{t("msg.wsWorkEmpty")}</p>
                )}
                <ul className="space-y-1.5">
                  {filteredWork.map((item) => {
                    const groupLabel = resolveWorkGroupKey(item)
                    const isRecurringOrOngoing = item.scheduleType === "recurring" || item.scheduleType === "ongoing"
                    const mutKey = `${item.role}:${item.id}`
                    const cardId = item.id
                    const expanded = expandedWorkIds.has(cardId)
                    const notePreview = (item.note || item.quote || "").trim()
                    const evidenceLinks = (item.resultLinks ?? []).filter((link) => isSafeWorkspaceWorkLink(link?.href))
                    return (
                      <li
                        key={mutKey}
                        className="rounded-md border border-neutral-800/80 bg-neutral-900/40 px-2.5 py-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          data-testid={`workspace-work-card-toggle-${cardId}`}
                          aria-expanded={expanded}
                          title={expanded ? t("msg.wsWorkHideDetails") : t("msg.wsWorkShowDetails")}
                          onClick={() =>
                            setExpandedWorkIds((prev) => {
                              const next = new Set(prev)
                              if (next.has(cardId)) next.delete(cardId)
                              else next.add(cardId)
                              return next
                            })
                          }
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="line-clamp-2 text-[0.9375rem] font-medium text-neutral-100">{item.title}</div>
                          {notePreview && (
                            <div className="mt-0.5 line-clamp-2 text-[0.8125rem] text-neutral-400">{notePreview}</div>
                          )}
                          <div className="mt-1 flex flex-wrap items-center gap-1.5">
                            {groupLabel && (
                              <span className="rounded bg-blue-950 px-1.5 py-0.5 text-xs font-medium text-blue-200">
                                {groupLabel}
                              </span>
                            )}
                            {item.role && item.role !== groupLabel && (
                              <span className="rounded bg-neutral-800/80 px-1.5 py-0.5 text-xs text-neutral-300">
                                {item.role}
                              </span>
                            )}
                            <span className={`rounded px-1.5 py-0.5 text-xs ${
                              item.status === "waiting" || item.status === "in_progress"
                                ? "bg-violet-950 text-violet-200"
                                : item.status === "review_pending"
                                  ? "bg-cyan-950 text-cyan-200"
                                  : item.status === "interrupted"
                                    ? "bg-orange-950 text-orange-200"
                                    : item.status === "waiting_human"
                                      ? "bg-amber-950 text-amber-200"
                                      : "bg-neutral-800 text-neutral-300"
                            }`}>
                              {item.status === "waiting"
                                ? (locale === "en" ? "waiting" : "대기")
                                : item.status === "in_progress"
                                  ? (locale === "en" ? "in progress" : "실행 중")
                                  : item.status === "review_pending"
                                    ? (locale === "en" ? "review pending" : "리뷰 대기")
                                    : item.status === "interrupted"
                                      ? (locale === "en" ? "interrupted" : "중단됨")
                                      : item.status === "waiting_human"
                                        ? (locale === "en" ? "review" : "확인 대기")
                                        : item.status}
                            </span>
                            {item.scheduleType && (
                              <span className="rounded border border-neutral-700/80 bg-neutral-900 px-1.5 py-0.5 text-xs text-neutral-300">
                                {scheduleTypeTag(item.scheduleType)}
                                {typeof item.runCount === "number" && item.runCount > 0 ? ` · ${item.runCount}회` : ""}
                              </span>
                            )}
                          </div>
                        </button>
                        <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                          {isRecurringOrOngoing && (item.status === "waiting" || item.status === "open" || item.status === "in_progress") && (
                            <button
                              type="button"
                              disabled={workMutatingId === mutKey}
                              onClick={() => handleQuickCycle(item)}
                              title={item.status === "waiting" ? "진행중으로 전환" : "회차 완료 후 대기로 복귀"}
                              className="inline-flex items-center gap-1 rounded border border-violet-700/70 bg-violet-950/40 px-1.5 py-0.5 text-xs text-violet-200 hover:bg-violet-900/50 disabled:opacity-50"
                            >
                              {item.status === "waiting" ? <Play className="w-2.5 h-2.5" /> : <RotateCcw className="w-2.5 h-2.5" />}
                              <span>{item.status === "waiting" ? (locale === "en" ? "Start" : "진행") : (locale === "en" ? "To Wait" : "대기 복귀")}</span>
                            </button>
                          )}
                          {onCiteToChat && (
                            <button
                              type="button"
                              data-testid="workspace-cite-btn"
                              title={t("msg.wsCiteInChat")}
                              onClick={() =>
                                onCiteToChat(
                                  formatWorkspaceCite("work", { title: item.title, meta: `${item.role}/${item.status}` }, locale),
                                )
                              }
                              className="inline-flex items-center gap-1 rounded border border-neutral-800 px-1.5 py-0.5 text-[0.8125rem] text-neutral-300 hover:border-neutral-600 hover:text-white shrink-0"
                            >
                              <MessageSquareQuote className="w-3 h-3" />
                              <span>{t("msg.wsCite")}</span>
                            </button>
                          )}
                        </div>
                        </div>
                        {expanded && (
                          <div
                            data-testid={`workspace-work-card-detail-${cardId}`}
                            className="mt-2 space-y-1.5 border-t border-neutral-800/70 pt-2 text-[0.8125rem] text-neutral-300"
                          >
                            <div className="text-[0.9375rem] font-medium text-neutral-100">{item.title}</div>
                            {item.note && <div className="whitespace-pre-wrap text-neutral-200">{item.note}</div>}
                            {item.quote && (
                              <blockquote className="border-l-2 border-neutral-700 pl-2 text-neutral-400">{item.quote}</blockquote>
                            )}
                            {item.humanAction && (
                              <div><span className="text-neutral-500">{locale === "en" ? "Action needed: " : "필요한 조치: "}</span>{item.humanAction}</div>
                            )}
                            {item.sourceUrl && isSafeWorkspaceWorkLink(item.sourceUrl) && (
                              <div>
                                <a href={item.sourceUrl} target="_blank" rel="noreferrer" className="text-blue-300 underline break-all">
                                  {item.sourceUrl}
                                </a>
                              </div>
                            )}
                            {evidenceLinks.length > 0 && (
                              <ul className="space-y-0.5">
                                {evidenceLinks.map((link, idx) => (
                                  <li key={idx}>
                                    <a href={link.href ?? "#"} target="_blank" rel="noreferrer" className="text-blue-300 underline break-all">
                                      {link.label || link.displayPath || link.href}
                                    </a>
                                  </li>
                                ))}
                              </ul>
                            )}
                            {(item.createdAt || item.updatedAt || item.dueDate || item.due) && (
                              <div className="text-xs text-neutral-500">
                                {[item.createdAt ? `${locale === "en" ? "created " : "생성 "}${item.createdAt}` : "",
                                  item.updatedAt ? `${locale === "en" ? "updated " : "수정 "}${item.updatedAt}` : "",
                                  (item.dueDate || item.due) ? `${locale === "en" ? "due " : "기한 "}${item.dueDate || item.due}` : ""]
                                  .filter(Boolean).join(" · ")}
                              </div>
                            )}
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </div>
            )
          })()
        )}
      </div>
    </section>
  )
}
