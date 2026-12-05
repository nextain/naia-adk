"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ExternalLink, Maximize2, MessageSquareQuote, Minimize2, Pencil, X } from "lucide-react"
import { DocMarkdown } from "../docs/DocMarkdown"
import { saveDocument } from "../docs/DocEditor"
import { docHref, inferTab } from "../docs/tabs"
import { getMessengerStrings, resolveDocLink } from "./messenger"
import { useLocale, useT } from "../i18n/provider.tsx"

type DocState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; source: string; path: string; content: string; baseHash?: string }

export interface DocQuotePayload {
  docKey: string
  title: string
  source: string
  path: string
  quote: string
}

// 글 속 /d/<키> 또는 /docs?source=...&path=... 문서를 오른쪽 나뉜 창에서 기존 문서 보기(DocMarkdown)로 보여 준다.
export function DocPreview({
  docKey,
  onClose,
  onQuoteToChat,
  fetchFn,
  initial,
  initialSelectedQuote = "",
  initialEditing = false,
  expanded = false,
  onToggleExpand,
}: {
  docKey: string
  onClose: () => void
  onQuoteToChat?: (payload: DocQuotePayload) => void
  fetchFn?: typeof fetch
  initial?: DocState
  initialSelectedQuote?: string
  initialEditing?: boolean
  expanded?: boolean
  onToggleExpand?: () => void
}) {
  const locale = useLocale()
  const t = useT()
  const S = getMessengerStrings(locale)
  const [state, setState] = useState<DocState>(initial ?? { kind: "loading" })
  const [selectedQuote, setSelectedQuote] = useState(initialSelectedQuote)
  const [editing, setEditing] = useState(initialEditing)
  const [draftContent, setDraftContent] = useState(initial?.kind === "ready" ? initial.content : "")
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (initial) return
    let alive = true
    setState({ kind: "loading" })
    setSelectedQuote("")
    setEditing(false)
    setSaveError(null)
    resolveDocLink(docKey, fetchFn ?? fetch)
      .then((d) => {
        if (!alive) return
        setState({ kind: "ready", ...d })
        setDraftContent(d.content)
      })
      .catch(() => alive && setState({ kind: "error" }))
    return () => {
      alive = false
    }
  }, [docKey, fetchFn, initial])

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
  const title = (state.kind === "ready" ? state.path.split("/").pop() : docKey) || docKey
  const renderedDoc = useMemo(
    () =>
      state.kind === "ready" ? (
        <DocMarkdown content={state.content} sourceId={state.source} path={state.path} activeTab={tab} />
      ) : null,
    [state, tab],
  )

  const handleQuote = () => {
    if (!onQuoteToChat || state.kind !== "ready" || !selectedQuote) return
    onQuoteToChat({
      docKey,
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
        <div className="min-w-0 flex-1">
          <div className="text-xs text-neutral-500">{S.docPreview}</div>
          <div className="truncate text-sm font-semibold text-neutral-100" title={state.kind === "ready" ? state.path : docKey}>
            {title}
          </div>
        </div>
        {state.kind === "ready" && !editing && (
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
          className="min-h-0 flex-1 overflow-y-auto px-4 py-3"
        >
          {state.kind === "loading" && <p className="text-sm text-neutral-400">{S.docLoading}</p>}
          {state.kind === "error" && <p className="text-sm text-red-300">{S.docFailed}</p>}
          {renderedDoc}
        </div>
      )}
    </section>
  )
}
