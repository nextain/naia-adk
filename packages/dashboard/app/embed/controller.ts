// Framework-agnostic store driving the embed shell (no React, no host APIs).
import type { DocTreeNode } from "../docs/markdown.ts"
import type { DocNoteItem } from "../docs/kinds.ts"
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
  notes: DocNoteItem[] | null
  notesError: string | null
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

const WELCOME_CANDIDATES = ["index.md", "welcome.md", "readme.md"]

function findFileInTree(nodes: DocTreeNode[], targetPath: string): string | null {
  for (const node of nodes) {
    if (node.type === "file" && node.path === targetPath) return node.path
    if (node.type === "directory" && node.children) {
      const found = findFileInTree(node.children, targetPath)
      if (found) return found
    }
  }
  return null
}

function pickWelcomeFromNodes(nodes: DocTreeNode[]): string | null {
  const files = nodes.filter((n) => n.type === "file")
  for (const candidate of WELCOME_CANDIDATES) {
    const match = files.find((n) => n.name.toLowerCase() === candidate)
    if (match) return match.path
  }
  return null
}

export function resolveInitialDocPath(tree: DocTreeNode[], initialDocPath?: string): string | null {
  if (initialDocPath) {
    const found = findFileInTree(tree, initialDocPath)
    if (found) return found
  }
  const rootMatch = pickWelcomeFromNodes(tree)
  if (rootMatch) return rootMatch
  if (tree.length > 0 && tree.every((n) => n.type === "directory")) {
    const docsDir = tree.find((n) => n.type === "directory" && n.name.toLowerCase() === "docs")
    if (docsDir?.children) {
      return pickWelcomeFromNodes(docsDir.children)
    }
  }
  return null
}

export function createAxEmbedController(opts: {
  adapter: AxDashboardAdapter
  initialTab?: EmbedTabId
  initialDocPath?: string
}): AxEmbedController {
  const { adapter } = opts
  let state: EmbedState = {
    tab: opts.initialTab ?? "docs", tree: null, doc: null, notes: null, notesError: null,
    ledger: null, schedule: null, decisions: null, selection: null, loading: false, error: null,
  }
  let autoOpenAttempted = false
  let lastActive: { tab: EmbedTabId; docPath: string | null } | null = null
  const listeners = new Set<() => void>()
  const set = (patch: Partial<EmbedState>) => {
    state = { ...state, ...patch }
    for (const l of [...listeners]) l()
  }
  const notifyActiveChange = () => {
    if (!adapter.onActiveDocChange) return
    const next: { tab: EmbedTabId; docPath: string | null } = {
      tab: state.tab,
      docPath: state.tab === "docs" ? (state.doc?.path ?? null) : null,
    }
    if (lastActive && lastActive.tab === next.tab && lastActive.docPath === next.docPath) return
    lastActive = next
    adapter.onActiveDocChange(next)
  }
  // Monotonic sequence token per async key: only the latest call for a key may commit state.
  const seqs = new Map<string, number>()
  const guard = async (key: string, fn: () => Promise<Partial<EmbedState>>): Promise<boolean> => {
    const seq = (seqs.get(key) ?? 0) + 1
    seqs.set(key, seq)
    const isStale = () => seqs.get(key) !== seq
    set({ loading: true, error: null })
    try {
      const patch = await fn()
      if (isStale()) return false
      set({ ...patch, loading: false })
      return true
    } catch (e) {
      if (isStale()) return false
      set({ loading: false, error: e instanceof Error ? e.message : String(e) })
      return true
    }
  }
  const loadNotesForPath = async (path: string): Promise<Pick<EmbedState, "notes" | "notesError">> => {
    if (!adapter.docs.listNotes) return { notes: null, notesError: null }
    try {
      const notes = await adapter.docs.listNotes(path)
      return { notes, notesError: null }
    } catch (e) {
      return { notes: [], notesError: e instanceof Error ? e.message : String(e) }
    }
  }
  const loadLedgerLazy = async (): Promise<Partial<EmbedState>> => {
    if (state.ledger !== null || !adapter.work?.loadLedger) return {}
    try {
      return { ledger: await adapter.work.loadLedger() }
    } catch {
      return {}
    }
  }
  const loadTab = async (tab: EmbedTabId): Promise<boolean> => {
    if (tab === "docs") return guard("tab:docs", async () => ({ tree: await adapter.docs.listTree() }))
    if (tab === "work") return guard("tab:work", async () => ({ ledger: await adapter.work.loadLedger() }))
    if (tab === "schedule") return guard("tab:schedule", async () => ({ schedule: await adapter.schedule.loadSchedule() }))
    return guard("tab:decisions", async () => ({ decisions: await adapter.decisions.loadDecisions() }))
  }
  const openDoc = async (path: string) => {
    autoOpenAttempted = true
    set({ tab: "docs", selection: null })
    const committed = await guard("doc", async () => {
      const content = await adapter.docs.readDoc(path)
      const tree = state.tree ?? (await adapter.docs.listTree())
      const notesPatch = await loadNotesForPath(path)
      const ledgerPatch = await loadLedgerLazy()
      return {
        doc: { path, content },
        tree,
        ...notesPatch,
        ...ledgerPatch,
      }
    })
    if (committed) notifyActiveChange()
  }
  // Cancels any in-flight openDoc (seq bump), clears the open doc and returns to the doc list.
  const closeDoc = async () => {
    autoOpenAttempted = true
    seqs.set("doc", (seqs.get("doc") ?? 0) + 1)
    set({ tab: "docs", doc: null, notes: null, notesError: null, selection: null, loading: false, error: null })
    notifyActiveChange()
    await loadTab("docs")
  }
  return {
    getState: () => state,
    subscribe(l) { listeners.add(l); return () => { listeners.delete(l) } },
    async setTab(tab) {
      if (tab === "docs") {
        if (!autoOpenAttempted && !state.doc) {
          autoOpenAttempted = true
          const docSeqBefore = seqs.get("doc") ?? 0
          set({ tab: "docs", doc: null, notes: null, notesError: null, selection: null })
          let fetchedTree: DocTreeNode[] | null = null
          const committed = await guard("tab:docs", async () => {
            fetchedTree = await adapter.docs.listTree()
            return { tree: fetchedTree }
          })
          const autoPath = committed && fetchedTree ? resolveInitialDocPath(fetchedTree, opts.initialDocPath) : null
          if (autoPath && state.tab === "docs" && !state.doc && (seqs.get("doc") ?? 0) === docSeqBefore) {
            await openDoc(autoPath)
            return
          }
          if (committed) notifyActiveChange()
          return
        }
        return closeDoc()
      }
      set({ tab, selection: null })
      notifyActiveChange()
      await loadTab(tab)
    },
    async reload() {
      if (state.tab === "docs" && state.doc) {
        const docPath = state.doc.path
        await guard("doc", async () => {
          const content = await adapter.docs.readDoc(docPath)
          const tree = await adapter.docs.listTree()
          const notesPatch = await loadNotesForPath(docPath)
          return {
            doc: { path: docPath, content },
            tree,
            ...notesPatch,
          }
        })
        return
      }
      await loadTab(state.tab)
    },
    closeDoc,
    openDoc,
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
