"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ExternalLink, MessageSquareQuote, X } from "lucide-react"
import { DocMarkdown } from "../docs/DocMarkdown"
import { docHref, inferTab } from "../docs/tabs"
import { getMessengerStrings, resolveDocLink } from "./messenger"
import { useLocale } from "../i18n/provider.tsx"

type DocState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; source: string; path: string; content: string }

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
}: {
  docKey: string
  onClose: () => void
  onQuoteToChat?: (payload: DocQuotePayload) => void
  fetchFn?: typeof fetch
  initial?: DocState
  initialSelectedQuote?: string
}) {
  const S = getMessengerStrings(useLocale())
  const [state, setState] = useState<DocState>(initial ?? { kind: "loading" })
  const [selectedQuote, setSelectedQuote] = useState(initialSelectedQuote)
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (initial) return
    let alive = true
    setState({ kind: "loading" })
    setSelectedQuote("")
    resolveDocLink(docKey, fetchFn ?? fetch)
      .then((d) => alive && setState({ kind: "ready", ...d }))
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

  return (
    <section data-testid="doc-preview" aria-label={S.docPreview} className="flex h-full min-h-0 flex-col bg-neutral-950">
      <header className="flex items-center gap-2 border-b border-neutral-800 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs text-neutral-500">{S.docPreview}</div>
          <div className="truncate text-sm font-semibold text-neutral-100" title={state.kind === "ready" ? state.path : docKey}>
            {title}
          </div>
        </div>
        {state.kind === "ready" && (
          <a
            href={docHref(tab, state.source, state.path)}
            data-testid="doc-preview-open"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs text-neutral-300 hover:text-white hover:bg-neutral-900"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span className="max-sm:hidden">{S.openDoc}</span>
          </a>
        )}
        <button type="button" data-testid="doc-preview-close" aria-label={S.closePanel} onClick={onClose} className="p-1.5 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-900">
          <X className="w-4 h-4" />
        </button>
      </header>
      {selectedQuote && onQuoteToChat && state.kind === "ready" && (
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
    </section>
  )
}
