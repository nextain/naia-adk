// Injectable data adapter contract for the single-source dashboard embed shell.
// Browser hosts (e.g. an OPFS-backed shell) implement this; the Next.js server
// dashboard keeps its own fetch-based data path. Zero host/instance values here.
import type { ReactNode } from "react"
import type { DocTreeNode } from "../docs/markdown.ts"
import type { LedgerCardItem, LedgerSummary } from "../work/work-ledger-view.ts"

export type EmbedTabId = "docs" | "work" | "schedule" | "decisions"
export const EMBED_TABS: readonly EmbedTabId[] = ["docs", "work", "schedule", "decisions"]

export interface EmbedScheduleItem {
  id: string
  title: string
  start: string
  end: string
  allDay: boolean
  memo: string
  beforeMinutes?: number
  /** Optional link target: enables Schedule -> Doc cross-tab navigation. */
  docPath?: string
}

export interface EmbedDecisionEntry {
  id: string
  code: string
  toolName: string
  target: string
  payloadHash: string
  verdict: string
  decidedAt: string
}

export interface EmbedLedger {
  items: LedgerCardItem[]
  summary: LedgerSummary
  maxSubagents?: number | null
}

export interface AxDashboardAdapter {
  docs: {
    listTree(): Promise<DocTreeNode[]>
    readDoc(path: string): Promise<string>
    /** @deprecated Notes are no longer part of the embed docs controller. */
    listNotes?(path?: string): Promise<unknown[]>
    /** @deprecated Notes are no longer part of the embed docs controller. */
    addNote?(path?: string, note?: unknown): Promise<unknown>
    /** @deprecated Notes are no longer part of the embed docs controller. */
    toggleNoteDone?(path?: string, id?: string): Promise<unknown>
    writeDoc?(path: string, content: string): Promise<void>
    onUploadFile?(files: FileList | File[]): Promise<void> | void
    onDownloadDoc?(path: string): Promise<void> | void
  }
  work: {
    loadLedger(): Promise<EmbedLedger>
  }
  schedule: {
    loadSchedule(): Promise<EmbedScheduleItem[]>
    saveScheduleItem?(item: EmbedScheduleItem): Promise<void>
    deleteScheduleItem?(id: string): Promise<void>
  }
  decisions: {
    loadDecisions(): Promise<EmbedDecisionEntry[]>
    recordDecision?(entry: EmbedDecisionEntry): Promise<void>
  }
  /** Text-selection "Ask Naia" popup -> host chat input. */
  onPromptAgent?(prompt: { text: string; docPath?: string; section?: string }): void
  /** Open a generated HTML artifact in a host browser / preview proxy / iframe viewer. */
  onOpenHtmlPreview?(target: { path: string; url?: string; content?: string }): void
  /** Notifies host whenever the active tab or open document path changes. */
  onActiveDocChange?(info: { tab: EmbedTabId; docPath: string | null }): void
  /** Extension slot for host-specific doc viewers/actions. */
  renderDocExtra?(docPath: string): ReactNode
}
