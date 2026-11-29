import React, { useMemo, useRef, useState } from "react"
import { FolderGrid } from "../docs/FolderGrid.tsx"
import { DocMarkdown } from "../docs/DocMarkdown.tsx"
import { inferKindFromPath, type FolderGridEntry } from "../docs/kinds.ts"
import type { DocTreeNode } from "../docs/markdown.ts"
import { tFor, type Locale } from "../i18n/index.ts"
import {
  ArrowLeft,
  BookOpen,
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
import type { AxDashboardAdapter } from "./adapter.ts"
import { isHtmlPath, type AxEmbedController, type EmbedState } from "./controller.ts"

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
    } else if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) {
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
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const [saving, setSaving] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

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
                data-testid={`embed-doc-${node.path}`}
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
      return (
        <li key={node.path}>
          <button
            type="button"
            data-testid={`embed-doc-${node.path}`}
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
            <span className="truncate">{node.name}</span>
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
        } md:block w-full md:w-64 shrink-0 rounded-lg border border-neutral-800 bg-neutral-900/40 p-2.5 space-y-2.5 self-start`}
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
            return (
              <div data-testid="embed-doc" className="space-y-3 min-w-0">
                <div className="flex flex-wrap items-center gap-2 pb-2 border-b border-neutral-800">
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
                  </div>
                </div>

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
            )
          })()
        ) : (
          <FolderGrid
            sourceId="workspace"
            sourceTitle={t("nav.docs")}
            path={currentFolder}
            tab="common"
            entries={folderEntries}
            onNavigate={onNavigateHref}
          />
        )}
      </div>
    </div>
  )
}
