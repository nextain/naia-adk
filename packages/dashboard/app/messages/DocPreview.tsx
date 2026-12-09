"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ArrowLeft, ChevronDown, ChevronRight, ClipboardList, Download, ExternalLink, FileText, Maximize2, MessageSquare, MessageSquareQuote, Minimize2, Pencil, X } from "lucide-react"
import { DocMarkdown } from "../docs/DocMarkdown"
import { saveDocument } from "../docs/DocEditor"
import { createBreadcrumbs, inferKindFromPath, isBinaryMediaKind, type FileKind } from "../docs/kinds"
import { docHref, inferTab } from "../docs/tabs"
import { appendTeamQuery, useTeamSlug } from "../team/TeamSlugContext.tsx"
import { getMessengerStrings, resolveDocLink, searchMessages, type SearchResultItem } from "./messenger"
import { useLocale, useT } from "../i18n/provider.tsx"

type DocState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; source: string; path: string; content: string; baseHash?: string; fileKind?: FileKind }

export interface DocQuotePayload {
  docKey: string
  title: string
  source: string
  path: string
  quote: string
}

export interface DocBacklinkWorkItem {
  id: string
  title: string
  role: string
  status: string
  due?: string | null
  [key: string]: unknown
}

export interface DocBacklinksData {
  messages: SearchResultItem[]
  work: DocBacklinkWorkItem[]
}

export function extractDocBacklinkQueries(docKey: string, docPath?: string): string[] {
  const out: string[] = []
  const push = (v: string | undefined) => {
    const cleaned = (v ?? "").trim().replace(/^\/d\//, "").replace(/^\/+/, "")
    if (cleaned.length >= 3 && !out.includes(cleaned)) out.push(cleaned)
  }
  push(docKey)
  push(docPath)
  if (docPath && docPath.includes("/")) {
    push(docPath.split("/").pop())
  }
  return out
}

export function matchBacklinkWorkItems(
  items: readonly DocBacklinkWorkItem[],
  queries: readonly string[],
): DocBacklinkWorkItem[] {
  const needles = queries.map((q) => q.toLowerCase()).filter((q) => q.length >= 3)
  if (needles.length === 0) return []
  return items.filter((item) => {
    const haystack = JSON.stringify(item).toLowerCase()
    return needles.some((n) => haystack.includes(n))
  })
}

function hasParentTraversal(raw: string): boolean {
  const check = (value: string) => value.split("/").some((seg) => seg === "..")
  if (check(raw)) return true
  try {
    return check(decodeURIComponent(raw))
  } catch {
    return true
  }
}

export function resolveInFrameDocKey(
  rawHref: string,
  currentSource: string,
  currentPath: string,
  currentOrigin?: string,
): string | null {
  const trimmed = rawHref.trim()
  if (!trimmed || trimmed.startsWith("#")) return null
  if (/^(mailto|tel|javascript):/i.test(trimmed)) return null

  let candidate = trimmed
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return null
    }
    if (!currentOrigin || parsed.origin !== currentOrigin) return null
    candidate = `${parsed.pathname}${parsed.search}`
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) {
    return null
  }

  const hashIdx = candidate.indexOf("#")
  const withoutHash = hashIdx >= 0 ? candidate.slice(0, hashIdx) : candidate
  if (!withoutHash) return null

  if (withoutHash.startsWith("/d/")) {
    const queryIdx = withoutHash.indexOf("?")
    const pathname = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash
    const rest = pathname.slice(3)
    if (!rest || hasParentTraversal(rest)) return null
    return pathname
  }

  if (withoutHash === "/docs" || withoutHash.startsWith("/docs?") || withoutHash.startsWith("/docs/?")) {
    const queryIdx = withoutHash.indexOf("?")
    if (queryIdx < 0) return null
    const params = new URLSearchParams(withoutHash.slice(queryIdx + 1))
    const source = (params.get("source") ?? "").trim()
    const docPath = (params.get("path") ?? "").trim().replace(/^\/+/, "")
    if (!source || !docPath) return null
    if (source.includes("/") || hasParentTraversal(source) || hasParentTraversal(docPath)) return null
    return `/d/${source}/${docPath}`
  }

  if (withoutHash.startsWith("/")) return null

  const queryIdx = withoutHash.indexOf("?")
  const rawRel = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash
  let decodedRel: string
  try {
    decodedRel = decodeURIComponent(rawRel)
  } catch {
    decodedRel = rawRel
  }
  if (!/\.md$/i.test(decodedRel)) return null

  const source = currentSource.trim()
  if (!source || source.includes("/") || hasParentTraversal(source)) return null

  const baseSegments = currentPath.split("/").filter(Boolean)
  baseSegments.pop()

  for (const seg of decodedRel.split("/")) {
    if (!seg || seg === ".") continue
    if (seg === "..") {
      if (baseSegments.length === 0) return null
      baseSegments.pop()
    } else {
      baseSegments.push(seg)
    }
  }

  if (baseSegments.length === 0) return null
  return `/d/${source}/${baseSegments.join("/")}`
}

function DocPreviewBinaryAsset({
  source,
  path,
  fileKind,
}: {
  source: string
  path: string
  fileKind: "image" | "pdf" | "video" | "audio"
}) {
  const t = useT()
  const teamSlug = useTeamSlug()
  const fileName = path.split("/").pop() || path
  const rawBase = `/api/portal/asset?source=${encodeURIComponent(source)}&path=${encodeURIComponent(path)}`
  const assetUrl = appendTeamQuery(rawBase, teamSlug)
  const downloadUrl = appendTeamQuery(`${rawBase}&download=1`, teamSlug)

  if (fileKind === "image") {
    return (
      <div className="flex items-center justify-center rounded-lg border border-neutral-800 bg-neutral-900/40 p-2">
        <img
          src={assetUrl}
          alt={fileName}
          data-testid="doc-preview-image"
          className="max-w-full max-h-[75vh] h-auto rounded object-contain"
        />
      </div>
    )
  }
  if (fileKind === "pdf") {
    return (
      <div
        data-testid="doc-preview-pdf-container"
        className="w-full rounded-lg border border-neutral-800 bg-neutral-950 overflow-hidden"
      >
        <object
          data={assetUrl}
          type="application/pdf"
          data-testid="doc-preview-pdf"
          className="block w-full h-[calc(100dvh-10rem)] min-h-[540px]"
        >
          <div className="p-8 text-center text-neutral-400 space-y-3">
            <FileText className="w-10 h-10 mx-auto text-neutral-500" />
            <p className="text-sm">{t("docs.pdfUnsupported")}</p>
            <a
              href={downloadUrl}
              download={fileName}
              data-testid="doc-preview-pdf-download"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-neutral-800 text-neutral-200 text-xs hover:bg-neutral-700"
            >
              <Download className="w-3.5 h-3.5" />
              {t("common.download")}
            </a>
          </div>
        </object>
      </div>
    )
  }
  if (fileKind === "video") {
    return (
      <video src={assetUrl} controls className="max-w-full max-h-[75vh] rounded" preload="metadata">
        {t("docs.videoUnsupported")}
      </video>
    )
  }
  return (
    <audio src={assetUrl} controls className="w-full" preload="metadata">
      {t("docs.audioUnsupported")}
    </audio>
  )
}

// 글 속 /d/<키> 또는 /docs?source=...&path=... 문서를 오른쪽 나뉜 창에서 기존 문서 보기(DocMarkdown)로 보여 준다.
export function DocPreview({
  docKey,
  onClose,
  onNavigateDoc,
  onNavigateFolder,
  onQuoteToChat,
  fetchFn,
  initial,
  initialSelectedQuote = "",
  initialEditing = false,
  expanded = false,
  onToggleExpand,
  initialBacklinks,
  initialBacklinksOpen = true,
}: {
  docKey: string
  onClose: () => void
  onNavigateDoc?: (nextDocKey: string) => void
  onNavigateFolder?: (source: string, folderPath: string) => void
  onQuoteToChat?: (payload: DocQuotePayload) => void
  fetchFn?: typeof fetch
  initial?: DocState
  initialSelectedQuote?: string
  initialEditing?: boolean
  expanded?: boolean
  onToggleExpand?: () => void
  initialBacklinks?: DocBacklinksData
  initialBacklinksOpen?: boolean
}) {
  const locale = useLocale()
  const t = useT()
  const S = getMessengerStrings(locale)
  const [internalDocKey, setInternalDocKey] = useState(docKey)
  const [docHistory, setDocHistory] = useState<string[]>([])
  const activeDocKey = onNavigateDoc ? docKey : internalDocKey
  const [state, setState] = useState<DocState>(initial ?? { kind: "loading" })
  const [selectedQuote, setSelectedQuote] = useState(initialSelectedQuote)
  const [editing, setEditing] = useState(initialEditing)
  const [draftContent, setDraftContent] = useState(initial?.kind === "ready" ? initial.content : "")
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [backlinks, setBacklinks] = useState<DocBacklinksData>(initialBacklinks ?? { messages: [], work: [] })
  const [backlinksLoading, setBacklinksLoading] = useState(false)
  const [backlinksOpen, setBacklinksOpen] = useState(initialBacklinksOpen)
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setInternalDocKey(docKey)
  }, [docKey])

  useEffect(() => {
    if (initial) return
    let alive = true
    setState({ kind: "loading" })
    setSelectedQuote("")
    setEditing(false)
    setSaveError(null)
    resolveDocLink(activeDocKey, fetchFn ?? fetch)
      .then((d) => {
        if (!alive) return
        setState({ kind: "ready", ...d })
        setDraftContent(d.content)
      })
      .catch(() => alive && setState({ kind: "error" }))
    return () => {
      alive = false
    }
  }, [activeDocKey, fetchFn, initial])

  const readyPath = state.kind === "ready" ? state.path : undefined
  useEffect(() => {
    if (initialBacklinks) return
    if (!readyPath) return
    const queries = extractDocBacklinkQueries(activeDocKey, readyPath)
    if (queries.length === 0) return
    let alive = true
    const impl = fetchFn ?? fetch
    setBacklinksLoading(true)
    const primaryQuery = queries[0]
    Promise.all([
      searchMessages(primaryQuery, undefined, 5, impl).catch(() => [] as SearchResultItem[]),
      impl("/api/portal/ledger", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : { items: [] }))
        .then((json: { items?: DocBacklinkWorkItem[] }) =>
          matchBacklinkWorkItems(Array.isArray(json?.items) ? json.items : [], queries).slice(0, 5),
        )
        .catch(() => [] as DocBacklinkWorkItem[]),
    ]).then(([messages, work]) => {
      if (!alive) return
      setBacklinks({ messages, work })
      setBacklinksLoading(false)
    })
    return () => {
      alive = false
    }
  }, [activeDocKey, readyPath, fetchFn, initialBacklinks])

  const readSelection = useCallback(() => {
    if (typeof window === "undefined") return
    const sel = window.getSelection()
    const root = bodyRef.current
    if (!sel || sel.isCollapsed || !root) {
      setSelectedQuote("")
      return
    }
    if (!root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) {
      setSelectedQuote("")
      return
    }
    const text = sel.toString().trim()
    setSelectedQuote(text)
  }, [])

  useEffect(() => {
    if (typeof document === "undefined") return
    const onSelectionChange = () => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed) {
        setSelectedQuote("")
      }
    }
    document.addEventListener("selectionchange", onSelectionChange)
    return () => document.removeEventListener("selectionchange", onSelectionChange)
  }, [])

  const tab = state.kind === "ready" ? inferTab(state.source, state.path) : "common"
  const readyFileKind: FileKind | undefined =
    state.kind === "ready" ? inferKindFromPath(state.path, state.fileKind) : undefined
  const isBinaryReady = isBinaryMediaKind(readyFileKind)
  const isPdfReady = readyFileKind === "pdf"
  const title = (state.kind === "ready" ? state.path.split("/").pop() : activeDocKey) || activeDocKey
  const renderedDoc = useMemo(() => {
    if (state.kind !== "ready") return null
    const fileKind = inferKindFromPath(state.path, state.fileKind)
    if (fileKind === "image" || fileKind === "pdf" || fileKind === "video" || fileKind === "audio") {
      return <DocPreviewBinaryAsset source={state.source} path={state.path} fileKind={fileKind} />
    }
    return <DocMarkdown content={state.content} sourceId={state.source} path={state.path} activeTab={tab} />
  }, [state, tab])

  const handleDocContentClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
      if (state.kind !== "ready") return
      const target = e.target as HTMLElement | null
      const anchor = target?.closest?.("a")
      if (!anchor) return
      const rawHref = anchor.getAttribute("href") ?? ""
      const currentOrigin = typeof window !== "undefined" ? window.location.origin : undefined
      const nextKey = resolveInFrameDocKey(rawHref, state.source, state.path, currentOrigin)
      if (!nextKey) return
      e.preventDefault()
      e.stopPropagation()
      if (nextKey === activeDocKey) return
      setDocHistory((prev) => [...prev, activeDocKey])
      if (onNavigateDoc) {
        onNavigateDoc(nextKey)
      } else {
        setInternalDocKey(nextKey)
      }
    },
    [state, activeDocKey, onNavigateDoc],
  )

  const handleBackDoc = useCallback(() => {
    setDocHistory((prev) => {
      if (prev.length === 0) return prev
      const prevKey = prev[prev.length - 1]
      if (onNavigateDoc) {
        onNavigateDoc(prevKey)
      } else {
        setInternalDocKey(prevKey)
      }
      return prev.slice(0, -1)
    })
  }, [onNavigateDoc])

  const handleQuote = () => {
    if (!onQuoteToChat || state.kind !== "ready" || !selectedQuote) return
    onQuoteToChat({
      docKey: activeDocKey,
      title,
      source: state.source,
      path: state.path,
      quote: selectedQuote,
    })
    setSelectedQuote("")
    if (typeof window !== "undefined") {
      window.getSelection()?.removeAllRanges()
    }
  }

  const handleStartEdit = () => {
    if (state.kind !== "ready") return
    setDraftContent(state.content)
    setSaveError(null)
    setEditing(true)
  }

  const handleCancelEdit = () => {
    setEditing(false)
    setSaveError(null)
    if (state.kind === "ready") {
      setDraftContent(state.content)
    }
  }

  const handleSaveEdit = async () => {
    if (state.kind !== "ready" || saving) return
    setSaving(true)
    setSaveError(null)
    const res = await saveDocument({
      source: state.source,
      path: state.path,
      content: draftContent,
      baseHash: state.baseHash ?? "",
      fetchFn: fetchFn ?? fetch,
      locale,
    })
    setSaving(false)
    if (res.ok) {
      setState({
        ...state,
        content: draftContent,
        baseHash: res.sha256 || state.baseHash,
      })
      setEditing(false)
      setSaveError(null)
    } else {
      setSaveError(res.error || t("msg.wsError"))
    }
  }

  return (
    <section data-testid="doc-preview" aria-label={S.docPreview} className="flex h-full min-h-0 flex-col bg-neutral-950">
      <header className="flex items-center gap-1.5 border-b border-neutral-800 px-3 py-2">
        {docHistory.length > 0 && (
          <button
            type="button"
            data-testid="doc-preview-back-btn"
            onClick={handleBackDoc}
            aria-label={locale === "en" ? "Previous document" : "이전 문서"}
            title={locale === "en" ? "Previous document" : "이전 문서"}
            className="inline-flex shrink-0 items-center justify-center rounded-md p-1.5 text-neutral-300 hover:bg-neutral-900 hover:text-white"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="text-xs text-neutral-500">{S.docPreview}</div>
          <div className="truncate text-sm font-semibold text-neutral-100" title={state.kind === "ready" ? state.path : activeDocKey}>
            {title}
          </div>
        </div>
        {state.kind === "ready" && !editing && !isBinaryReady && (
          <button
            type="button"
            data-testid="doc-preview-edit-btn"
            onClick={handleStartEdit}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-900 hover:text-white whitespace-nowrap"
          >
            <Pencil className="w-3.5 h-3.5" />
            <span>{t("common.edit")}</span>
          </button>
        )}
        {state.kind === "ready" && (
          <a
            href={docHref(tab, state.source, state.path)}
            data-testid="doc-preview-open"
            className="inline-flex shrink-0 items-center gap-1 px-2 py-1 rounded-md text-xs text-neutral-300 hover:text-white hover:bg-neutral-900 whitespace-nowrap"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span className="max-sm:hidden">{S.openDoc}</span>
          </a>
        )}
        {onToggleExpand && (
          <button
            type="button"
            data-testid="workspace-expand-btn"
            onClick={onToggleExpand}
            aria-label={expanded ? t("msg.wsRestore") : t("msg.wsExpand")}
            title={expanded ? t("msg.wsRestore") : t("msg.wsExpand")}
            className="inline-flex shrink-0 items-center gap-1 rounded-md p-1.5 text-xs text-neutral-400 hover:bg-neutral-900 hover:text-white"
          >
            {expanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            <span className="sr-only">{expanded ? t("msg.wsRestore") : t("msg.wsExpand")}</span>
          </button>
        )}
        <button type="button" data-testid="doc-preview-close" aria-label={S.closePanel} onClick={onClose} className="p-1.5 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-900">
          <X className="w-4 h-4" />
        </button>
      </header>
      {state.kind === "ready" && (
        <nav
          data-testid="doc-preview-breadcrumb"
          aria-label={t("docs.docPath")}
          className="flex items-center gap-1 flex-wrap border-b border-neutral-800/70 bg-neutral-900/40 px-3 py-1.5 text-xs text-neutral-400 min-w-0"
        >
          <ol className="flex items-center gap-1 flex-wrap min-w-0">
            {createBreadcrumbs(state.source, state.path).map((crumb, idx, arr) => {
              const isLast = idx === arr.length - 1
              const key = `${idx}:${crumb.path || "root"}`
              if (isLast) {
                return (
                  <li key={key} className="min-w-0 max-w-full">
                    <span
                      aria-current="page"
                      className="block font-medium text-neutral-200 truncate"
                      title={state.path}
                    >
                      {crumb.name}
                    </span>
                  </li>
                )
              }
              const folderHref = docHref(tab, state.source, crumb.path)
              return (
                <li key={key} className="flex items-center gap-1 min-w-0 max-w-full">
                  {onNavigateFolder ? (
                    <button
                      type="button"
                      data-testid={`doc-preview-crumb-${idx}`}
                      title={crumb.name}
                      onClick={() => onNavigateFolder(state.source, crumb.path)}
                      className="hover:text-neutral-100 transition-colors truncate max-w-[12rem]"
                    >
                      {crumb.name}
                    </button>
                  ) : (
                    <a
                      href={folderHref}
                      data-testid={`doc-preview-crumb-${idx}`}
                      title={crumb.name}
                      className="hover:text-neutral-100 transition-colors truncate max-w-[12rem]"
                    >
                      {crumb.name}
                    </a>
                  )}
                  <span aria-hidden="true" className="text-neutral-600 shrink-0 select-none">
                    /
                  </span>
                </li>
              )
            })}
          </ol>
        </nav>
      )}
      {selectedQuote && onQuoteToChat && state.kind === "ready" && !editing && (
        <div
          data-testid="doc-selection-quote-bar"
          className="flex items-center gap-2 border-b border-sky-900/60 bg-sky-950/50 px-3 py-2"
        >
          <div className="min-w-0 flex-1">
            <div className="text-[11px] font-medium text-sky-300">{S.docSelectionPreview}</div>
            <div className="truncate text-xs text-neutral-200">{selectedQuote}</div>
          </div>
          <button
            type="button"
            data-testid="doc-quote-to-chat-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleQuote}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-sky-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-sky-500 transition-colors"
          >
            <MessageSquareQuote className="w-3.5 h-3.5" />
            <span>{S.docQuoteToChat}</span>
          </button>
        </div>
      )}
      {editing && state.kind === "ready" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
          {saveError && (
            <div data-testid="doc-preview-save-error" className="rounded-md border border-red-800/70 bg-red-950/50 px-2.5 py-1.5 text-xs text-red-200">
              {saveError}
            </div>
          )}
          <textarea
            data-testid="doc-preview-editor"
            value={draftContent}
            onChange={(e) => setDraftContent(e.target.value)}
            className="min-h-0 flex-1 w-full resize-none rounded-md border border-neutral-800 bg-neutral-900/80 p-3 font-mono text-xs text-neutral-100 focus:border-blue-500 focus:outline-none"
          />
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              data-testid="doc-preview-cancel-btn"
              onClick={handleCancelEdit}
              disabled={saving}
              className="rounded-md border border-neutral-700 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-900 hover:text-white disabled:opacity-50"
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              data-testid="doc-preview-save-btn"
              onClick={() => void handleSaveEdit()}
              disabled={saving}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {saving ? t("common.saving") : t("common.save")}
            </button>
          </div>
        </div>
      ) : (
        <div
          ref={bodyRef}
          onMouseUp={readSelection}
          onKeyUp={readSelection}
          className={`min-h-0 flex-1 overflow-y-auto ${isPdfReady ? "p-2" : "px-4 py-3"}`}
        >
          {state.kind === "loading" && <p className="text-sm text-neutral-400">{S.docLoading}</p>}
          {state.kind === "error" && <p className="text-sm text-red-300">{S.docFailed}</p>}
          <div onClick={handleDocContentClick}>{renderedDoc}</div>
          {state.kind === "ready" && (
            <div
              data-testid="doc-backlinks-section"
              className="mt-6 border-t border-neutral-800 pt-3"
            >
              <button
                type="button"
                data-testid="doc-backlinks-toggle"
                onClick={() => setBacklinksOpen((prev) => !prev)}
                aria-expanded={backlinksOpen}
                className="flex w-full items-center gap-1.5 text-left text-xs font-semibold text-neutral-300 hover:text-white"
              >
                {backlinksOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
                <span>{t("msg.docBacklinksTitle")}</span>
                <span className="ml-1 rounded bg-neutral-800 px-1.5 py-0.5 text-[10px] font-normal text-neutral-400">
                  {backlinks.messages.length + backlinks.work.length}
                </span>
              </button>
              {backlinksOpen && (
                <div className="mt-2 space-y-2.5 text-xs">
                  {backlinksLoading ? (
                    <p className="text-neutral-500">{t("msg.wsLoading")}</p>
                  ) : backlinks.messages.length === 0 && backlinks.work.length === 0 ? (
                    <p data-testid="doc-backlinks-empty" className="text-neutral-500">
                      {t("msg.docBacklinksEmpty")}
                    </p>
                  ) : (
                    <>
                      {backlinks.messages.length > 0 && (
                        <div className="space-y-1">
                          <div className="text-[11px] font-medium text-neutral-500">{t("msg.docBacklinksChats")}</div>
                          {backlinks.messages.map((m) => (
                            <a
                              key={m.id}
                              href={`/messages/${encodeURIComponent(m.channel_id)}/${encodeURIComponent(m.id)}`}
                              data-testid={`doc-backlink-msg-${m.id}`}
                              className="flex items-start gap-1.5 rounded-md border border-neutral-800/80 bg-neutral-900/50 px-2.5 py-1.5 text-neutral-300 hover:border-neutral-700 hover:text-white transition-colors"
                            >
                              <MessageSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-400" />
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-medium text-neutral-200">{m.author}</div>
                                <div className="truncate text-[11px] text-neutral-400">{m.body}</div>
                              </div>
                            </a>
                          ))}
                        </div>
                      )}
                      {backlinks.work.length > 0 && (
                        <div className="space-y-1">
                          <div className="text-[11px] font-medium text-neutral-500">{t("msg.docBacklinksWork")}</div>
                          {backlinks.work.map((w) => (
                            <a
                              key={w.id}
                              href={`/work?id=${encodeURIComponent(w.id)}`}
                              data-testid={`doc-backlink-work-${w.id}`}
                              className="flex items-center gap-1.5 rounded-md border border-neutral-800/80 bg-neutral-900/50 px-2.5 py-1.5 text-neutral-300 hover:border-neutral-700 hover:text-white transition-colors"
                            >
                              <ClipboardList className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                              <span className="min-w-0 flex-1 truncate text-neutral-200">{w.title}</span>
                              <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-[10px] text-neutral-400">
                                {w.status}
                              </span>
                            </a>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
