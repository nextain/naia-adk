import React, { useEffect, useMemo, useRef, useState } from "react"
import { FolderGrid } from "../docs/FolderGrid.tsx"
import { DocMarkdown } from "../docs/DocMarkdown.tsx"
import { inferKindFromPath, sortNotes, type DocNoteItem, type FolderGridEntry } from "../docs/kinds.ts"
import type { DocTreeNode } from "../docs/markdown.ts"
import { tFor, type Locale } from "../i18n/index.ts"
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  File,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  Image,
  Music,
  PanelLeft,
  Pencil,
  Save,
  Search,
  Upload,
  Video,
  X,
} from "../components/icons.tsx"
import type { AxDashboardAdapter, EmbedLedger } from "./adapter.ts"
import { isHtmlPath, type AxEmbedController, type EmbedState } from "./controller.ts"
import { ledgerStatusLabel, type LedgerCardItem, type LedgerStatus } from "../work/work-ledger-view.ts"

export interface EmbedDocsPaneProps {
  state: EmbedState
  locale: Locale
  controller: AxEmbedController
  adapter: AxDashboardAdapter
  currentFolder: string
  onChangeFolder: (folder: string) => void
  onNavigateHref: (href: string) => boolean
}

const btn =
  "inline-flex items-center gap-1.5 rounded border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-xs text-neutral-100 hover:bg-neutral-700 transition-colors"

export function findDirectoryNodes(tree: DocTreeNode[], folderPath: string): DocTreeNode[] {
  if (!folderPath) return tree
  const walk = (nodes: DocTreeNode[]): DocTreeNode[] | null => {
    for (const node of nodes) {
      if (node.type === "directory") {
        if (node.path === folderPath) return node.children ?? []
        if (node.children) {
          const found = walk(node.children)
          if (found) return found
        }
      }
    }
    return null
  }
  return walk(tree) ?? tree
}

export function isDirectoryInTree(tree: DocTreeNode[] | null, targetPath: string): boolean {
  if (!tree || !targetPath) return !targetPath
  const walk = (nodes: DocTreeNode[]): boolean => {
    for (const node of nodes) {
      if (node.type === "directory") {
        if (node.path === targetPath) return true
        if (node.children && walk(node.children)) return true
      }
    }
    return false
  }
  return walk(tree)
}

function filterTree(nodes: DocTreeNode[], query: string): DocTreeNode[] {
  const q = query.trim().toLowerCase()
  if (!q) return nodes
  const out: DocTreeNode[] = []
  for (const node of nodes) {
    if (node.type === "directory") {
      const filteredChildren = node.children ? filterTree(node.children, q) : []
      if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q) || filteredChildren.length > 0) {
        out.push({ ...node, children: filteredChildren })
      }
    } else if (
      node.name.toLowerCase().includes(q) ||
      node.path.toLowerCase().includes(q) ||
      (typeof node.title === "string" && node.title.toLowerCase().includes(q))
    ) {
      out.push(node)
    }
  }
  return out
}

function TreeFileIcon({ node }: { node: DocTreeNode }) {
  const kind = inferKindFromPath(node.path, node.kind)
  switch (kind) {
    case "doc":
      return <BookOpen className="w-3.5 h-3.5 text-blue-400 shrink-0" />
    case "image":
      return <Image className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
    case "video":
      return <Video className="w-3.5 h-3.5 text-purple-400 shrink-0" />
    case "audio":
      return <Music className="w-3.5 h-3.5 text-pink-400 shrink-0" />
    case "pdf":
      return <FileText className="w-3.5 h-3.5 text-rose-400 shrink-0" />
    case "text":
      return <FileCode className="w-3.5 h-3.5 text-sky-400 shrink-0" />
    default:
      return <File className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
  }
}

function isCardLinkedToDoc(card: LedgerCardItem, docPath: string): boolean {
  const normDoc = docPath.replace(/^\/+/, "").trim()
  if (!normDoc) return false
  const matches = (candidate: string | null | undefined): boolean => {
    if (!candidate) return false
    const trimmed = candidate.trim()
    if (!trimmed) return false
    const norm = trimmed.replace(/^\/+/, "")
    if (norm === normDoc || norm.endsWith(`/${normDoc}`) || norm.endsWith(normDoc) || norm.includes(normDoc)) {
      return true
    }
    try {
      const decoded = decodeURIComponent(norm)
      if (decoded !== norm && (decoded === normDoc || decoded.endsWith(normDoc) || decoded.includes(normDoc))) {
        return true
      }
    } catch {
      // ignore malformed URI sequences
    }
    return false
  }
  const rawResult = (card as { result?: unknown }).result
  if (typeof rawResult === "string" && matches(rawResult)) return true
  for (const link of card.resultLinks ?? []) {
    if (matches(link.path) || matches(link.displayPath) || matches(link.href) || matches(link.label)) {
      return true
    }
  }
  return false
}

function cardStatusBadgeClass(status: LedgerStatus): string {
  switch (status) {
    case "waiting":
      return "border-violet-800/70 bg-violet-950/50 text-violet-300"
    case "open":
      return "border-blue-800/70 bg-blue-950/50 text-blue-300"
    case "waiting_human":
    case "escalated_human":
      return "border-amber-800/70 bg-amber-950/50 text-amber-300"
    case "done":
      return "border-emerald-800/70 bg-emerald-950/50 text-emerald-300"
    case "dropped":
      return "border-neutral-700 bg-neutral-900 text-neutral-400"
  }
}

export function EmbedDocsPane({
  state,
  locale,
  controller,
  adapter,
  currentFolder,
  onChangeFolder,
  onNavigateHref,
}: EmbedDocsPaneProps) {
  const t = tFor(locale)
  const [searchQuery, setSearchQuery] = useState("")
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({})
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false)
  const [desktopTreeCollapsed, setDesktopTreeCollapsed] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const [saving, setSaving] = useState(false)
  const [localNotes, setLocalNotes] = useState<{ path: string; items: DocNoteItem[] } | null>(null)
  const [localNoteError, setLocalNoteError] = useState<{ path: string; message: string } | null>(null)
  const [noteInput, setNoteInput] = useState("")
  const [noteBusy, setNoteBusy] = useState(false)
  const [localLedger, setLocalLedger] = useState<EmbedLedger | null>(null)
  const ledgerFetchedRef = useRef(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const docPath = state.doc?.path ?? null
  const hasNotesFeature = Boolean(adapter.docs.listNotes || adapter.docs.addNote)
  const hasCardsFeature = Boolean(adapter.work?.loadLedger || state.ledger || localLedger)
  const hasSidePanelFeature = hasNotesFeature || hasCardsFeature
  const [sidePanelOpen, setSidePanelOpen] = useState<boolean>(hasSidePanelFeature)
  const [sidePanelTab, setSidePanelTab] = useState<"notes" | "cards">(hasNotesFeature ? "notes" : "cards")

  useEffect(() => {
    if (!docPath || state.ledger !== null || localLedger !== null) return
    if (ledgerFetchedRef.current || !adapter.work?.loadLedger) return
    ledgerFetchedRef.current = true
    let cancelled = false
    adapter.work.loadLedger().then(
      (ledger) => {
        if (!cancelled) setLocalLedger(ledger)
      },
      () => {
        // non-fatal: keep cards empty if work ledger fails to load
      },
    )
    return () => {
      cancelled = true
    }
  }, [docPath, state.ledger, localLedger, adapter.work])

  useEffect(() => {
    if (!docPath || !adapter.docs.listNotes) return
    if (state.notes !== null || state.notesError !== null) return
    let cancelled = false
    adapter.docs.listNotes(docPath).then(
      (items) => {
        if (!cancelled) {
          setLocalNotes({ path: docPath, items })
          setLocalNoteError(null)
        }
      },
      (err) => {
        if (!cancelled) {
          setLocalNoteError({ path: docPath, message: err instanceof Error ? err.message : String(err) })
        }
      },
    )
    return () => {
      cancelled = true
    }
  }, [docPath, adapter.docs.listNotes, state.notes, state.notesError])

  const activeNotes: DocNoteItem[] = useMemo(() => {
    if (!docPath) return []
    const raw = localNotes && localNotes.path === docPath ? localNotes.items : (state.notes ?? [])
    return sortNotes(raw)
  }, [docPath, localNotes, state.notes])

  const activeNoteError =
    docPath && localNoteError && localNoteError.path === docPath
      ? localNoteError.message
      : state.notesError

  const openNoteCount = useMemo(
    () => activeNotes.filter((n) => n.status === "open").length,
    [activeNotes],
  )

  const ledgerItems = useMemo(
    () => state.ledger?.items ?? localLedger?.items ?? [],
    [state.ledger, localLedger],
  )

  const { displayedCards, isFallbackOpenCards } = useMemo(() => {
    if (!docPath) return { displayedCards: [] as LedgerCardItem[], isFallbackOpenCards: false }
    const linked = ledgerItems.filter((c) => isCardLinkedToDoc(c, docPath))
    if (linked.length > 0) return { displayedCards: linked, isFallbackOpenCards: false }
    const openCards = ledgerItems.filter((c) => c.status === "open")
    return { displayedCards: openCards, isFallbackOpenCards: true }
  }, [docPath, ledgerItems])

  const refreshNotes = async (path: string) => {
    if (!adapter.docs.listNotes) return
    const items = await adapter.docs.listNotes(path)
    setLocalNotes({ path, items })
  }

  const handleAddNote = async (e?: { preventDefault?: () => void }) => {
    e?.preventDefault?.()
    if (!docPath || !adapter.docs.addNote) return
    const trimmed = noteInput.trim()
    if (!trimmed) return
    setNoteBusy(true)
    setLocalNoteError(null)
    try {
      await adapter.docs.addNote(docPath, trimmed)
      setNoteInput("")
      await refreshNotes(docPath)
    } catch (err) {
      setLocalNoteError({ path: docPath, message: err instanceof Error ? err.message : String(err) })
    } finally {
      setNoteBusy(false)
    }
  }

  const handleToggleNote = async (noteId: string) => {
    if (!docPath || !adapter.docs.toggleNoteDone) return
    setNoteBusy(true)
    setLocalNoteError(null)
    try {
      await adapter.docs.toggleNoteDone(docPath, noteId)
      await refreshNotes(docPath)
    } catch (err) {
      setLocalNoteError({ path: docPath, message: err instanceof Error ? err.message : String(err) })
    } finally {
      setNoteBusy(false)
    }
  }

  const tree = state.tree ?? []
  const filteredTree = useMemo(() => filterTree(tree, searchQuery), [tree, searchQuery])

  const folderEntries: FolderGridEntry[] = useMemo(() => {
    const children = findDirectoryNodes(tree, currentFolder)
    return children.map((node) => ({
      name: node.name,
      path: node.path,
      type: node.type,
      kind: node.type === "file" ? inferKindFromPath(node.path, node.kind) : undefined,
      size: node.size,
    }))
  }, [tree, currentFolder])

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }))
  }

  const handleStartEdit = () => {
    if (!state.doc) return
    setDraft(state.doc.content)
    setEditing(true)
  }

  const handleSave = async () => {
    if (!state.doc || !adapter.docs.writeDoc) return
    setSaving(true)
    try {
      await adapter.docs.writeDoc(state.doc.path, draft)
      setEditing(false)
      await controller.openDoc(state.doc.path)
    } finally {
      setSaving(false)
    }
  }

  const handleUploadChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files || files.length === 0 || !adapter.docs.onUploadFile) return
    await adapter.docs.onUploadFile(files)
    e.target.value = ""
    await controller.reload()
  }

  const renderTreeNodes = (nodes: DocTreeNode[], depth = 0): React.ReactNode =>
    nodes.map((node) => {
      if (node.type === "directory") {
        const isCollapsed = !searchQuery.trim() && Boolean(collapsedDirs[node.path])
        const isActiveDir = !state.doc && currentFolder === node.path
        return (
          <li key={node.path}>
            <div
              className={`flex items-center gap-1 rounded px-1.5 py-1 text-xs transition-colors ${
                isActiveDir ? "bg-neutral-800 text-white font-medium" : "text-neutral-300 hover:bg-neutral-900"
              }`}
              style={{ paddingLeft: depth * 12 + 6 }}
            >
              <button
                type="button"
                aria-label={isCollapsed ? "expand" : "collapse"}
                onClick={() => toggleDir(node.path)}
                className="p-0.5 text-neutral-500 hover:text-neutral-200 shrink-0"
              >
                {isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                data-testid={`embed-doc-dir-${node.path}`}
                onClick={() => {
                  setEditing(false)
                  onChangeFolder(node.path)
                  if (state.doc) void controller.closeDoc()
                  setMobileSidebarOpen(false)
                }}
                className="flex items-center gap-1.5 min-w-0 flex-1 text-left truncate"
              >
                {isCollapsed ? (
                  <Folder className="w-3.5 h-3.5 text-amber-500/80 shrink-0" />
                ) : (
                  <FolderOpen className="w-3.5 h-3.5 text-amber-400/90 shrink-0" />
                )}
                <span className="truncate">{node.name}</span>
              </button>
            </div>
            {!isCollapsed && node.children && node.children.length > 0 && (
              <ul className="space-y-0.5">{renderTreeNodes(node.children, depth + 1)}</ul>
            )}
          </li>
        )
      }

      const isSelected = state.doc?.path === node.path
      const displayLabel = node.title || node.name
      const tooltipTitle = node.title ? `${node.title} (${node.name})` : node.name
      return (
        <li key={node.path}>
          <button
            type="button"
            data-testid={`embed-doc-${node.path}`}
            title={tooltipTitle}
            onClick={() => {
              setEditing(false)
              void controller.openDoc(node.path)
              setMobileSidebarOpen(false)
            }}
            style={{ paddingLeft: depth * 12 + 22 }}
            className={`w-full flex items-center gap-1.5 rounded px-2 py-1 text-xs text-left truncate transition-colors ${
              isSelected
                ? "bg-blue-950/60 text-blue-200 border border-blue-800/60 font-medium"
                : "text-neutral-300 hover:bg-neutral-900 hover:text-white"
            }`}
          >
            <TreeFileIcon node={node} />
            <span className="truncate">{displayLabel}</span>
          </button>
        </li>
      )
    })

  if (!state.doc && (!state.tree || state.tree.length === 0)) {
    return state.tree ? <p className="text-sm text-neutral-500">{t("docs.noDocs")}</p> : null
  }

  return (
    <div className="flex flex-col md:flex-row gap-4 min-w-0">
      {/* Mobile sidebar toggle */}
      <div className="flex items-center justify-between md:hidden">
        <button
          type="button"
          data-testid="embed-docs-sidebar-toggle"
          onClick={() => setMobileSidebarOpen((v) => !v)}
          className={btn}
        >
          <PanelLeft className="w-3.5 h-3.5" />
          <span>{t("nav.docs")}</span>
        </button>
        {adapter.docs.onUploadFile && (
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className={btn}
          >
            <Upload className="w-3.5 h-3.5" />
            <span>{locale === "en" ? "Upload" : "업로드"}</span>
          </button>
        )}
      </div>

      {/* Left sidebar */}
      <aside
        data-testid="embed-docs-sidebar"
        className={`${
          mobileSidebarOpen ? "block" : "hidden"
        } ${
          desktopTreeCollapsed ? "md:hidden" : "md:block"
        } w-full md:w-56 lg:w-60 shrink-0 rounded-lg border border-neutral-800 bg-neutral-900/40 p-2.5 space-y-2.5 self-start`}
      >
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1 min-w-0">
            <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("docs.searchPlaceholder")}
              aria-label={t("docs.searchPlaceholder")}
              data-testid="embed-doc-search"
              className="w-full rounded border border-neutral-800 bg-neutral-950 pl-7 pr-2 py-1 text-xs text-neutral-100 placeholder:text-neutral-500 focus:border-neutral-600 focus:outline-none"
            />
          </div>
          {adapter.docs.onUploadFile && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => void handleUploadChange(e)}
              />
              <button
                type="button"
                data-testid="embed-doc-upload"
                title={locale === "en" ? "Upload file" : "파일 업로드"}
                onClick={() => fileInputRef.current?.click()}
                className="p-1.5 rounded border border-neutral-800 bg-neutral-950 text-neutral-300 hover:bg-neutral-800 hover:text-white shrink-0"
              >
                <Upload className="w-3.5 h-3.5" />
              </button>
            </>
          )}
        </div>

        <ul data-testid="embed-doc-tree" className="space-y-0.5 max-h-[65vh] overflow-y-auto">
          {filteredTree.length === 0 ? (
            <li className="px-2 py-3 text-xs text-neutral-500 text-center">{t("embed.noItems")}</li>
          ) : (
            renderTreeNodes(filteredTree)
          )}
        </ul>
      </aside>

      {/* Right main pane */}
      <div className="min-w-0 flex-1">
        {state.doc ? (
          (() => {
            const { path, content } = state.doc
            const html = isHtmlPath(path)
            const showSidePanel = hasSidePanelFeature && sidePanelOpen
            return (
              <div data-testid="embed-doc" className="space-y-3 min-w-0">
                <div className="flex flex-wrap items-center gap-2 pb-2 border-b border-neutral-800">
                  <button
                    type="button"
                    data-testid="embed-docs-tree-toggle"
                    aria-expanded={!desktopTreeCollapsed}
                    title={desktopTreeCollapsed ? (locale === "en" ? "Show tree" : "문서 트리 펼치기") : (locale === "en" ? "Hide tree" : "문서 트리 접기")}
                    onClick={() => setDesktopTreeCollapsed((v) => !v)}
                    className={`hidden md:inline-flex items-center gap-1.5 rounded border border-neutral-700 bg-neutral-800 px-2 py-1 text-xs text-neutral-100 hover:bg-neutral-700 transition-colors`}
                  >
                    <PanelLeft className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    className={btn}
                    onClick={() => {
                      setEditing(false)
                      void controller.closeDoc()
                    }}
                    data-testid="embed-doc-back"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>{t("embed.back")}</span>
                  </button>
                  <span className="text-xs font-mono text-neutral-400 truncate flex-1 min-w-0">{path}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {adapter.docs.writeDoc && !html && (
                      <button
                        type="button"
                        data-testid="embed-doc-edit-toggle"
                        className={btn}
                        onClick={() => (editing ? setEditing(false) : handleStartEdit())}
                      >
                        {editing ? <Eye className="w-3.5 h-3.5" /> : <Pencil className="w-3.5 h-3.5" />}
                        <span>{editing ? (locale === "en" ? "Preview" : "미리보기") : (locale === "en" ? "Edit" : "편집")}</span>
                      </button>
                    )}
                    {html && adapter.onOpenHtmlPreview && (
                      <button
                        type="button"
                        className={btn}
                        data-testid="embed-open-preview"
                        onClick={() => controller.openPreview()}
                      >
                        {t("embed.openPreview")}
                      </button>
                    )}
                    {adapter.docs.onDownloadDoc && (
                      <button
                        type="button"
                        data-testid="embed-doc-download"
                        className={btn}
                        onClick={() => void adapter.docs.onDownloadDoc?.(path)}
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>{locale === "en" ? "Download" : "다운로드"}</span>
                      </button>
                    )}
                    {hasSidePanelFeature && (
                      <button
                        type="button"
                        data-testid="embed-docs-side-panel-toggle"
                        aria-expanded={sidePanelOpen}
                        onClick={() => setSidePanelOpen((v) => !v)}
                        className={btn}
                      >
                        <span>
                          {sidePanelOpen
                            ? (locale === "en" ? "Hide panel" : "메모·카드 접기")
                            : (locale === "en" ? "Show panel" : "메모·카드 펼치기")}
                        </span>
                        {openNoteCount > 0 && (
                          <span className="rounded bg-neutral-700 px-1.5 py-0.5 text-[10px] font-medium text-neutral-200">
                            {openNoteCount}
                          </span>
                        )}
                      </button>
                    )}
                  </div>
                </div>

                <div className={showSidePanel ? "flex flex-col md:flex-row gap-4 items-start" : "block"}>
                  <div className="min-w-0 flex-1 w-full space-y-3">
                    {editing && adapter.docs.writeDoc ? (
                      <div className="space-y-2">
                        <textarea
                          data-testid="embed-doc-editor"
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          rows={18}
                          className="w-full rounded-lg border border-neutral-700 bg-neutral-900 p-3 font-mono text-xs text-neutral-100 focus:border-blue-500 focus:outline-none"
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            data-testid="embed-doc-save"
                            disabled={saving}
                            onClick={() => void handleSave()}
                            className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                          >
                            <Save className="w-3.5 h-3.5" />
                            <span>{locale === "en" ? "Save" : "저장"}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditing(false)}
                            className={btn}
                          >
                            <X className="w-3.5 h-3.5" />
                            <span>{locale === "en" ? "Cancel" : "취소"}</span>
                          </button>
                        </div>
                      </div>
                    ) : html ? (
                      <pre className="overflow-auto rounded border border-neutral-800 bg-neutral-900 p-3 text-xs text-neutral-300">
                        {content}
                      </pre>
                    ) : (
                      <div data-embed-doc-body className="min-w-0">
                        <DocMarkdown
                          content={content}
                          sourceId="workspace"
                          path={path}
                          sources={[{ id: "workspace", title: t("nav.docs"), tree }]}
                          activeTab="common"
                          onNavigate={onNavigateHref}
                        />
                      </div>
                    )}

                    {adapter.renderDocExtra?.(path)}
                  </div>

                  {showSidePanel && (
                    <aside
                      data-testid="embed-doc-side-panel"
                      className="w-full md:w-72 lg:w-80 shrink-0 space-y-2.5 md:sticky md:top-3 md:max-h-[calc(100dvh-8rem)] md:overflow-y-auto"
                    >
                      <div
                        role="tablist"
                        data-testid="embed-docs-side-tabs"
                        className="grid grid-cols-2 rounded-lg border border-neutral-800 bg-neutral-900 p-1"
                      >
                        <button
                          type="button"
                          role="tab"
                          data-testid="embed-docs-side-tab-notes"
                          aria-selected={sidePanelTab === "notes"}
                          onClick={() => setSidePanelTab("notes")}
                          className={`rounded px-2 py-1.5 text-xs transition-colors ${
                            sidePanelTab === "notes"
                              ? "bg-neutral-800 text-white font-medium"
                              : "text-neutral-400 hover:text-neutral-200"
                          }`}
                        >
                          {locale === "en" ? `Notes (${activeNotes.length})` : `메모 (${activeNotes.length})`}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          data-testid="embed-docs-side-tab-cards"
                          aria-selected={sidePanelTab === "cards"}
                          onClick={() => setSidePanelTab("cards")}
                          className={`rounded px-2 py-1.5 text-xs transition-colors ${
                            sidePanelTab === "cards"
                              ? "bg-neutral-800 text-white font-medium"
                              : "text-neutral-400 hover:text-neutral-200"
                          }`}
                        >
                          {locale === "en" ? `Cards (${displayedCards.length})` : `작업 카드 (${displayedCards.length})`}
                        </button>
                      </div>

                      {sidePanelTab === "notes" ? (
                        hasNotesFeature ? (
                          <section
                            data-testid="embed-doc-notes"
                            className="rounded-lg border border-neutral-800 bg-neutral-900/60 p-3 space-y-2.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <h3 className="text-xs font-semibold text-neutral-200">
                                {locale === "en" ? "Notes" : t("docs.notesTab")}
                              </h3>
                              <span
                                data-testid="embed-doc-notes-count"
                                className="rounded bg-neutral-800 px-2 py-0.5 text-[11px] font-medium text-neutral-300"
                              >
                                {locale === "en" ? `${openNoteCount} open` : `열림 ${openNoteCount}`}
                              </span>
                            </div>

                            {activeNoteError && (
                              <p
                                role="alert"
                                data-testid="embed-doc-notes-error"
                                className="rounded border border-rose-800/70 bg-rose-950/50 px-2.5 py-1.5 text-xs text-rose-200"
                              >
                                {activeNoteError}
                              </p>
                            )}

                            {activeNotes.length === 0 ? (
                              <p className="text-xs text-neutral-500">{t("embed.noItems")}</p>
                            ) : (
                              <ul className="space-y-1.5">
                                {activeNotes.map((note) => {
                                  const isDone = note.status === "resolved"
                                  return (
                                    <li
                                      key={note.id}
                                      data-testid={`embed-doc-note-${note.id}`}
                                      className="flex items-start justify-between gap-2 rounded border border-neutral-800 bg-neutral-950/70 px-2.5 py-2 text-xs"
                                    >
                                      <div className="min-w-0 flex-1 space-y-1">
                                        {note.quote && (
                                          <p className="border-l-2 border-neutral-700 pl-2 text-[11px] text-neutral-400 truncate">
                                            {note.quote}
                                          </p>
                                        )}
                                        <p className={isDone ? "line-through text-neutral-500 whitespace-pre-wrap break-words" : "text-neutral-200 whitespace-pre-wrap break-words"}>
                                          {note.body}
                                        </p>
                                        {note.reply && (
                                          <p className="text-[11px] text-blue-300/90 whitespace-pre-wrap break-words">
                                            {note.reply}
                                          </p>
                                        )}
                                      </div>
                                      {adapter.docs.toggleNoteDone && (
                                        <button
                                          type="button"
                                          data-testid={`embed-doc-note-toggle-${note.id}`}
                                          disabled={noteBusy}
                                          onClick={() => handleToggleNote(note.id)}
                                          className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] shrink-0 transition-colors disabled:opacity-50 ${
                                            isDone
                                              ? "border-neutral-700 bg-neutral-900 text-neutral-400 hover:text-neutral-200"
                                              : "border-emerald-800/70 bg-emerald-950/50 text-emerald-300 hover:bg-emerald-900/60"
                                          }`}
                                        >
                                          <Check className="w-3 h-3" />
                                          <span>
                                            {isDone
                                              ? (locale === "en" ? "Reopen" : "다시 열기")
                                              : (locale === "en" ? "Done" : "완료")}
                                          </span>
                                        </button>
                                      )}
                                    </li>
                                  )
                                })}
                              </ul>
                            )}

                            {adapter.docs.addNote && (
                              <div className="space-y-1.5 pt-1 border-t border-neutral-800/80">
                                <textarea
                                  data-testid="embed-doc-note-input"
                                  value={noteInput}
                                  onChange={(e) => setNoteInput(e.target.value)}
                                  rows={2}
                                  placeholder={locale === "en" ? "Add a note..." : "메모를 입력하세요..."}
                                  className="w-full rounded border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 text-xs text-neutral-100 placeholder:text-neutral-500 focus:border-neutral-600 focus:outline-none"
                                />
                                <div className="flex justify-end">
                                  <button
                                    type="button"
                                    data-testid="embed-doc-note-submit"
                                    disabled={noteBusy || !noteInput.trim()}
                                    onClick={(e) => handleAddNote(e)}
                                    className="inline-flex items-center gap-1 rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                                  >
                                    {locale === "en" ? "Add note" : "메모 추가"}
                                  </button>
                                </div>
                              </div>
                            )}
                          </section>
                        ) : (
                          <p className="rounded-lg border border-neutral-800 bg-neutral-900/60 p-3 text-xs text-neutral-500">
                            {t("embed.noItems")}
                          </p>
                        )
                      ) : (
                        <section
                          data-testid="embed-doc-cards"
                          className="rounded-lg border border-neutral-800 bg-neutral-900/60 p-3 space-y-2.5"
                        >
                          {displayedCards.length === 0 ? (
                            <p className="text-xs text-neutral-500">{t("embed.noItems")}</p>
                          ) : (
                            <>
                              {isFallbackOpenCards && (
                                <p
                                  data-testid="embed-doc-cards-fallback-label"
                                  className="text-[11px] font-medium text-neutral-400"
                                >
                                  {locale === "en" ? "Open work cards" : "열린 작업 카드"}
                                </p>
                              )}
                              <ul className="space-y-1.5">
                                {displayedCards.map((card) => (
                                  <li
                                    key={card.id}
                                    data-testid={`embed-doc-card-${card.id}`}
                                    className="rounded border border-neutral-800 bg-neutral-950/70 px-2.5 py-2 text-xs space-y-1"
                                  >
                                    <div className="flex items-start justify-between gap-2">
                                      <span className="font-medium text-neutral-100 break-words min-w-0 flex-1">
                                        {card.title}
                                      </span>
                                      <span
                                        className={`rounded border px-1.5 py-0.5 text-[10px] font-medium shrink-0 ${cardStatusBadgeClass(card.status)}`}
                                      >
                                        {ledgerStatusLabel(card.status, locale)}
                                      </span>
                                    </div>
                                    {(card.workerName || card.role || card.dueDate || card.due) && (
                                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-neutral-400">
                                        {(card.workerName || card.role) && <span>{card.workerName || card.role}</span>}
                                        {(card.dueDate || card.due) && (
                                          <span className={card.overdue ? "text-rose-400" : "text-neutral-500"}>
                                            {card.dueDate || card.due}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            </>
                          )}
                        </section>
                      )}
                    </aside>
                  )}
                </div>
              </div>
            )
          })()
        ) : (
          <div className="space-y-2 min-w-0">
            <div className="hidden md:flex items-center">
              <button
                type="button"
                data-testid="embed-docs-tree-toggle"
                aria-expanded={!desktopTreeCollapsed}
                title={desktopTreeCollapsed ? (locale === "en" ? "Show tree" : "문서 트리 펼치기") : (locale === "en" ? "Hide tree" : "문서 트리 접기")}
                onClick={() => setDesktopTreeCollapsed((v) => !v)}
                className={btn}
              >
                <PanelLeft className="w-3.5 h-3.5" />
                <span>{desktopTreeCollapsed ? (locale === "en" ? "Show tree" : "트리 펼치기") : (locale === "en" ? "Hide tree" : "트리 접기")}</span>
              </button>
            </div>
            <FolderGrid
              sourceId="workspace"
              sourceTitle={t("nav.docs")}
              path={currentFolder}
              tab="common"
              entries={folderEntries}
              onNavigate={onNavigateHref}
            />
          </div>
        )}
      </div>
    </div>
  )
}
