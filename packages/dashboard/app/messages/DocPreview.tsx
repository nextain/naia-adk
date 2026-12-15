"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ArrowLeft, ChevronDown, ChevronRight, ClipboardList, Download, ExternalLink, FileText, Maximize2, MessageSquare, MessageSquareQuote, Minimize2, Pencil, RefreshCw, X } from "lucide-react"
import { DocMarkdown } from "../docs/DocMarkdown"
import { saveDocument } from "../docs/DocEditor"
import { docHashFromResponse } from "../docs/doc-hash"
import { isExpectedDocResponse, shouldSkipPollTick } from "../docs/doc-reload"
import { createBreadcrumbs, inferKindFromPath, isBinaryMediaKind, type FileKind } from "../docs/kinds"
import { docHref, inferTab } from "../docs/tabs"
import { appendTeamQuery, useTeamSlug } from "../team/TeamSlugContext.tsx"
import { getMessengerStrings, resolveDocLink, searchMessages, syncPortalDocs, type SearchResultItem } from "./messenger"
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
  reloadNonce = 0,
}: {
  source: string
  path: string
  fileKind: "image" | "pdf" | "video" | "audio"
  reloadNonce?: number
}) {
  const t = useT()
  const teamSlug = useTeamSlug()
  const fileName = path.split("/").pop() || path
  const rawBase = `/api/portal/asset?source=${encodeURIComponent(source)}&path=${encodeURIComponent(path)}${reloadNonce > 0 ? `&v=${reloadNonce}` : ""}`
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
  pollIntervalMs = 15000,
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
  pollIntervalMs?: number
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
  const [reloading, setReloading] = useState(false)
  const [reloadError, setReloadError] = useState<string | null>(null)
  const [hasNewVersion, setHasNewVersion] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const bodyRef = useRef<HTMLDivElement>(null)
  // 늦은 응답이 새 문서를 덮지 않게 하는 단조 증가 표식 + 문서 표식 + 붙어 있음 표식.
  const reloadReqIdRef = useRef(0)
  const activeDocKeyRef = useRef(activeDocKey)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 문서를 바꾸면 새 판·실패 표시를 버리고, 날아가던 새로고침 응답은 무시한다.
  // 날아가던 새로고침이 끝나지 않은 채로 문서를 옮겨도 단추가 눌린 채로 굳지 않게 reloading도 푼다.
  useEffect(() => {
    activeDocKeyRef.current = activeDocKey
    reloadReqIdRef.current += 1
    setReloading(false)
    setHasNewVersion(false)
    setReloadError(null)
    setReloadNonce(0)
  }, [activeDocKey])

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
      return null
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
      setHasNewVersion(false)
    } else {
      setSaveError(res.error || t("msg.wsError"))
    }
  }

  const handleReload = useCallback(async () => {
    if (reloading || editing) return
    if (state.kind !== "ready" && state.kind !== "error") return
    const prevState = state
    const myReqId = reloadReqIdRef.current + 1
    reloadReqIdRef.current = myReqId
    const keyAtStart = activeDocKeyRef.current
    const stillCurrent = () =>
      mountedRef.current && reloadReqIdRef.current === myReqId && activeDocKeyRef.current === keyAtStart
    const savedScroll = bodyRef.current?.scrollTop ?? 0
    const restoreScroll = () => {
      requestAnimationFrame(() => {
        if (!stillCurrent()) return
        const el = bodyRef.current
        if (el) el.scrollTop = savedScroll
      })
    }
    setReloading(true)
    setReloadError(null)
    const impl = fetchFn ?? fetch
    // 되도록이면 서버 동기화를 먼저 건드린다. 404·502·504·망 끊김이어도 계속 간다.
    await syncPortalDocs(impl)
    if (!stillCurrent()) return
    // 그림·PDF·소리·영상은 글 API를 부르지 않는다. 주소에 판을 올려 다시 받는다.
    if (prevState.kind === "ready" && isBinaryMediaKind(inferKindFromPath(prevState.path, prevState.fileKind))) {
      if (!stillCurrent()) return
      setReloadNonce((n) => n + 1)
      setHasNewVersion(false)
      setReloading(false)
      restoreScroll()
      return
    }
    const readySource = prevState.kind === "ready" ? prevState.source : null
    const readyPath = prevState.kind === "ready" ? prevState.path : null
    // 글 문서는 바로 새 판을 받아 온다. 로그인 넘김 HTML이면 내용을 덮지 않는다.
    if (readySource && readyPath) {
      try {
        const res = await impl(
          `/api/portal/doc?source=${encodeURIComponent(readySource)}&path=${encodeURIComponent(readyPath)}`,
          { cache: "no-store", credentials: "same-origin" },
        )
        if (!isExpectedDocResponse(res)) throw new Error("unexpected-content")
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const content = await res.text()
        const baseHash = docHashFromResponse(res) || undefined
        if (!stillCurrent()) return
        setState({
          kind: "ready",
          source: readySource,
          path: readyPath,
          content,
          baseHash,
          fileKind: prevState.kind === "ready" ? prevState.fileKind : undefined,
        })
        setDraftContent(content)
        setHasNewVersion(false)
        setReloading(false)
        restoreScroll()
      } catch {
        if (!stillCurrent()) return
        setReloadError(t("docs.reloadFailed"))
        setReloading(false)
      }
      return
    }
    // 실패 화면에서는 짧은 키를 다시 풀어 받아 온다.
    try {
      const d = await resolveDocLink(keyAtStart, impl)
      if (!stillCurrent()) return
      setState({ kind: "ready", ...d })
      setDraftContent(d.content)
      setHasNewVersion(false)
      setReloading(false)
      restoreScroll()
    } catch {
      if (!stillCurrent()) return
      setReloadError(t("docs.reloadFailed"))
      setReloading(false)
    }
  }, [reloading, editing, state, fetchFn, t])

  // 15초마다 + 창 focus·보임 때 새 판을 본다. 글 문서만 보고, 편집 중·그림 등은 건너뛴다.
  useEffect(() => {
    if (state.kind !== "ready" || editing || isBinaryReady || !state.baseHash) return
    if (pollIntervalMs <= 0) return
    const impl = fetchFn ?? fetch
    const { source, path: docPath, baseHash } = state
    const watchedKey = activeDocKey
    let cancelled = false
    const check = async () => {
      // 숨은 탭·새로고침 중에는 15초 틱을 쉬게 한다.
      if (
        typeof document !== "undefined" &&
        shouldSkipPollTick({ visibilityState: document.visibilityState, docReloading: reloading })
      )
        return
      try {
        const res = await impl(
          `/api/portal/doc?source=${encodeURIComponent(source)}&path=${encodeURIComponent(docPath)}`,
          { method: "HEAD", cache: "no-store", credentials: "same-origin" },
        )
        if (cancelled) return
        if (activeDocKeyRef.current !== watchedKey) return
        // 실패 답·로그인 넘김 HTML이면 거짓 새 판을 올리지 않는다.
        if (!res.ok || !isExpectedDocResponse(res)) return
        const remote = docHashFromResponse(res)
        if (remote && remote !== baseHash) setHasNewVersion(true)
      } catch {
        // 판 감시 실패는 조용히 넘긴다.
      }
    }
    const timer = setInterval(check, pollIntervalMs)
    const onFocus = () => {
      void check()
    }
    const onVisibility = () => {
      if (document.visibilityState === "visible") void check()
    }
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      cancelled = true
      clearInterval(timer)
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [state, editing, isBinaryReady, activeDocKey, fetchFn, pollIntervalMs, reloading])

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
        {(state.kind === "ready" || state.kind === "error") && (
          <button
            type="button"
            data-testid="doc-preview-reload-btn"
            onClick={() => void handleReload()}
            disabled={reloading || editing}
            aria-busy={reloading}
            aria-label={reloading ? t("docs.reloading") : t("docs.reload")}
            title={reloading ? t("docs.reloading") : t("docs.reload")}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-900 hover:text-white whitespace-nowrap disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${reloading ? "animate-spin" : ""}`} />
            <span className="max-sm:hidden">{reloading ? t("docs.reloading") : t("docs.reload")}</span>
          </button>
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
      {state.kind === "ready" && hasNewVersion && !editing && (
        <div
          data-testid="doc-preview-new-version-banner"
          role="status"
          className="flex items-center gap-2 border-b border-emerald-800/60 bg-emerald-950/50 px-3 py-1.5 text-xs text-emerald-200"
        >
          <span className="min-w-0 flex-1 truncate">{t("docs.newVersionNotice")}</span>
          <button
            type="button"
            data-testid="doc-preview-new-version-btn"
            onClick={() => void handleReload()}
            disabled={reloading}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-700 px-2 py-1 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3 h-3 ${reloading ? "animate-spin" : ""}`} />
            <span>{t("docs.newVersionAction")}</span>
          </button>
        </div>
      )}
      {reloadError && !editing && (
        <div
          data-testid="doc-preview-reload-error"
          role="alert"
          className="border-b border-red-800/60 bg-red-950/50 px-3 py-1.5 text-xs text-red-200"
        >
          {reloadError}
        </div>
      )}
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
            <div className="text-[0.8125rem] font-medium text-sky-300">{S.docSelectionPreview}</div>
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
          <div onClick={handleDocContentClick}>
            {state.kind === "ready" &&
            (readyFileKind === "image" ||
              readyFileKind === "pdf" ||
              readyFileKind === "video" ||
              readyFileKind === "audio") ? (
              <DocPreviewBinaryAsset
                source={state.source}
                path={state.path}
                fileKind={readyFileKind}
                reloadNonce={reloadNonce}
              />
            ) : (
              <>{renderedDoc}</>
            )}
          </div>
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
                <span className="ml-1 rounded bg-neutral-800 px-1.5 py-0.5 text-xs font-normal text-neutral-400">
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
                          <div className="text-[0.8125rem] font-medium text-neutral-500">{t("msg.docBacklinksChats")}</div>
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
                                <div className="truncate text-[0.8125rem] text-neutral-400">{m.body}</div>
                              </div>
                            </a>
                          ))}
                        </div>
                      )}
                      {backlinks.work.length > 0 && (
                        <div className="space-y-1">
                          <div className="text-[0.8125rem] font-medium text-neutral-500">{t("msg.docBacklinksWork")}</div>
                          {backlinks.work.map((w) => (
                            <a
                              key={w.id}
                              href={`/work?id=${encodeURIComponent(w.id)}`}
                              data-testid={`doc-backlink-work-${w.id}`}
                              className="flex items-center gap-1.5 rounded-md border border-neutral-800/80 bg-neutral-900/50 px-2.5 py-1.5 text-neutral-300 hover:border-neutral-700 hover:text-white transition-colors"
                            >
                              <ClipboardList className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                              <span className="min-w-0 flex-1 truncate text-neutral-200">{w.title}</span>
                              <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-xs text-neutral-400">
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
