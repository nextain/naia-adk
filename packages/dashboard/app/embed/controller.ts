// Framework-agnostic store driving the embed shell (no React, no host APIs).
import type { DocTreeNode } from "../docs/markdown.ts"
import type { AxDashboardAdapter, EmbedDecisionEntry, EmbedLedger, EmbedScheduleItem, EmbedTabId } from "./adapter.ts"

export interface EmbedSelection {
  text: string
  section?: string
  top: number
  left: number
}

export interface EmbedState {
  tab: EmbedTabId
  tree: DocTreeNode[] | null
  doc: { path: string; content: string } | null
  ledger: EmbedLedger | null
  schedule: EmbedScheduleItem[] | null
  decisions: EmbedDecisionEntry[] | null
  selection: EmbedSelection | null
  loading: boolean
  error: string | null
}

export interface AxEmbedController {
  getState(): EmbedState
  subscribe(listener: () => void): () => void
  setTab(tab: EmbedTabId): Promise<void>
  reload(): Promise<void>
  openDoc(path: string): Promise<void>
  closeDoc(): Promise<void>
  setSelection(sel: EmbedSelection | null): void
  askAgent(): void
  openPreview(): void
}

export const isHtmlPath = (path: string): boolean => /\.html?$/i.test(path)

export function createAxEmbedController(opts: { adapter: AxDashboardAdapter; initialTab?: EmbedTabId }): AxEmbedController {
  const { adapter } = opts
  let state: EmbedState = {
    tab: opts.initialTab ?? "docs", tree: null, doc: null, ledger: null, schedule: null,
    decisions: null, selection: null, loading: false, error: null,
  }
  const listeners = new Set<() => void>()
  const set = (patch: Partial<EmbedState>) => {
    state = { ...state, ...patch }
    for (const l of [...listeners]) l()
  }
  // Monotonic sequence token per async key: only the latest call for a key may commit state.
  const seqs = new Map<string, number>()
  const guard = async (key: string, fn: () => Promise<Partial<EmbedState>>) => {
    const seq = (seqs.get(key) ?? 0) + 1
    seqs.set(key, seq)
    const isStale = () => seqs.get(key) !== seq
    set({ loading: true, error: null })
    try {
      const patch = await fn()
      if (isStale()) return
      set({ ...patch, loading: false })
    } catch (e) {
      if (isStale()) return
      set({ loading: false, error: e instanceof Error ? e.message : String(e) })
    }
  }
  const loadTab = async (tab: EmbedTabId) => {
    if (tab === "docs") return guard("tab:docs", async () => ({ tree: await adapter.docs.listTree() }))
    if (tab === "work") return guard("tab:work", async () => ({ ledger: await adapter.work.loadLedger() }))
    if (tab === "schedule") return guard("tab:schedule", async () => ({ schedule: await adapter.schedule.loadSchedule() }))
    return guard("tab:decisions", async () => ({ decisions: await adapter.decisions.loadDecisions() }))
  }
  // Cancels any in-flight openDoc (seq bump), clears the open doc and returns to the doc list.
  const closeDoc = async () => {
    seqs.set("doc", (seqs.get("doc") ?? 0) + 1)
    set({ tab: "docs", doc: null, selection: null, loading: false, error: null })
    await loadTab("docs")
  }
  return {
    getState: () => state,
    subscribe(l) { listeners.add(l); return () => { listeners.delete(l) } },
    async setTab(tab) {
      if (tab === "docs") return closeDoc()
      set({ tab, selection: null })
      await loadTab(tab)
    },
    async reload() {
      if (state.tab === "docs" && state.doc) {
        const docPath = state.doc.path
        await guard("doc", async () => ({
          doc: { path: docPath, content: await adapter.docs.readDoc(docPath) },
          tree: await adapter.docs.listTree(),
        }))
        return
      }
      await loadTab(state.tab)
    },
    closeDoc,
    async openDoc(path) {
      set({ tab: "docs", selection: null })
      await guard("doc", async () => ({
        doc: { path, content: await adapter.docs.readDoc(path) },
        tree: state.tree ?? (await adapter.docs.listTree()),
      }))
    },
    setSelection(sel) {
      if (sel && (!adapter.onPromptAgent || !sel.text.trim())) sel = null
      set({ selection: sel })
    },
    askAgent() {
      const sel = state.selection
      if (!sel || !adapter.onPromptAgent) return
      const prompt: { text: string; docPath?: string; section?: string } = { text: sel.text }
      if (state.doc) prompt.docPath = state.doc.path
      if (sel.section) prompt.section = sel.section
      adapter.onPromptAgent(prompt)
      set({ selection: null })
    },
    openPreview() {
      const doc = state.doc
      if (!doc || !adapter.onOpenHtmlPreview || !isHtmlPath(doc.path)) return
      adapter.onOpenHtmlPreview({ path: doc.path, content: doc.content })
    },
  }
}
