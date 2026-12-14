// Single-source dashboard shell for browser hosts. Reuses the canonical
// ax.nextain.io components (FolderGrid, DocMarkdown, WorkBoard,
// ScheduleCalendarGrid) with zero next/* or host-missing dependencies.
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { topNavTabLabel } from "../components/nav-tabs.ts"
import { LinkProvider } from "../components/LinkContext.tsx"
import { I18nProvider } from "../i18n/provider.tsx"
import { tFor, type Locale } from "../i18n/index.ts"
import { computeSelectionPopupPosition } from "../docs/selection-popup.ts"
import { WorkBoard } from "../work/WorkBoard.tsx"
import type { LedgerPayload } from "../work/work-ledger-view.ts"
import type { RenderLedgerLink } from "../work/LedgerCardView.tsx"
import { EMBED_TABS, type AxDashboardAdapter, type EmbedTabId } from "./adapter.ts"
import { createAxEmbedController, type AxEmbedController, type EmbedState } from "./controller.ts"
import { EmbedDocsPane, isDirectoryInTree } from "./EmbedDocsPane.tsx"
import { EmbedSchedulePane } from "./EmbedSchedulePane.tsx"
import { EmbedDecisionsPane } from "./EmbedDecisionsPane.tsx"

export interface AxDashboardEmbedProps {
  adapter: AxDashboardAdapter
  locale?: Locale
  initialTab?: EmbedTabId
  initialDocPath?: string
  className?: string
}

function hrefDocPath(href: string): string | null {
  const q = href.indexOf("?")
  if (!href.startsWith("/docs")) return null
  if (q < 0) return ""
  return new URLSearchParams(href.slice(q + 1)).get("path") ?? ""
}

export interface EmbedViewProps {
  state: EmbedState
  locale: Locale
  controller: AxEmbedController
  adapter: AxDashboardAdapter
}

/** Presentational view wrapping canonical ax.nextain.io 4-tab components. */
export function AxDashboardEmbedView({ state, locale, controller, adapter }: EmbedViewProps) {
  const t = tFor(locale)
  const [currentFolder, setCurrentFolder] = useState("")

  const handleLinkNavigate = (href: string): boolean => {
    if (href.startsWith("/docs")) {
      const targetPath = hrefDocPath(href) ?? ""
      if (!targetPath || isDirectoryInTree(state.tree, targetPath)) {
        setCurrentFolder(targetPath)
        if (state.tab !== "docs" || state.doc) void controller.closeDoc()
      } else {
        void controller.openDoc(targetPath)
      }
      return false
    }
    if (href.startsWith("/decisions")) {
      void controller.setTab("decisions")
      return false
    }
    return true
  }

  const renderLink: RenderLedgerLink = ({ href, className, testId, children }) => (
    <a
      href={href}
      data-testid={testId}
      className={className}
      onClick={(e) => {
        if (!handleLinkNavigate(href)) {
          e?.preventDefault?.()
        }
      }}
    >
      {children}
    </a>
  )

  const ledgerPayload: LedgerPayload | null = useMemo(() => {
    if (!state.ledger) return null
    const roles = Array.from(new Set(state.ledger.items.map((item) => item.role))).sort()
    const now = new Date()
    const todayDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
    return {
      view: "board",
      configured: true,
      available: true,
      observedAt: now.toISOString(),
      todayDate,
      timezone: "Asia/Seoul",
      warnings: [],
      roles,
      items: state.ledger.items,
      summary: state.ledger.summary,
      filteredSummary: state.ledger.summary,
      maxSubagents: state.ledger.maxSubagents ?? null,
    }
  }, [state.ledger])

  let body: React.ReactNode = null
  if (state.tab === "docs") {
    body = (
      <EmbedDocsPane
        state={state}
        locale={locale}
        controller={controller}
        adapter={adapter}
        currentFolder={currentFolder}
        onChangeFolder={setCurrentFolder}
        onNavigateHref={handleLinkNavigate}
      />
    )
  } else if (state.tab === "work") {
    const s = state.ledger?.summary
    body = !ledgerPayload ? null : (
      <div className="space-y-3">
        {s && (
          <p data-testid="embed-work-summary" className="text-xs text-neutral-400">
            {`${t("work.title")}: ${s.total}`}
          </p>
        )}
        <WorkBoard
          status="ready"
          ledger={ledgerPayload}
          hasBoard={false}
          renderLink={renderLink}
          onRefresh={() => void controller.reload()}
        />
      </div>
    )
  } else if (state.tab === "schedule") {
    body = !state.schedule ? null : (
      <EmbedSchedulePane
        items={state.schedule}
        locale={locale}
        controller={controller}
        adapter={adapter}
      />
    )
  } else {
    body = !state.decisions ? null : (
      <EmbedDecisionsPane decisions={state.decisions} locale={locale} />
    )
  }

  return (
    <I18nProvider initialLocale={locale}>
      <LinkProvider onNavigate={handleLinkNavigate}>
        <div data-ax-embed className="ax-embed bg-neutral-950 text-neutral-100 min-h-full p-3 space-y-3">
          <nav role="tablist" className="flex flex-wrap gap-1 border-b border-neutral-800 pb-2">
            {EMBED_TABS.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={state.tab === id}
                data-testid={`embed-tab-${id}`}
                className={`rounded px-3 py-1 text-sm ${state.tab === id ? "bg-neutral-800 text-white" : "text-neutral-400 hover:text-neutral-200"}`}
                onClick={() => {
                  if (id === "docs") setCurrentFolder("")
                  void controller.setTab(id)
                }}
              >
                {topNavTabLabel(id, locale)}
              </button>
            ))}
          </nav>
          {state.error && <p role="alert" className="text-sm text-rose-300">{state.error}</p>}
          {state.loading && !body && <p className="text-sm text-neutral-500">{t("embed.loading")}</p>}
          {body}
          {state.selection && adapter.onPromptAgent && (
            <button
              type="button"
              data-testid="embed-ask-naia"
              style={{ position: "fixed", top: state.selection.top, left: state.selection.left }}
              className="z-50 rounded border border-blue-700 bg-blue-950 px-3 py-1.5 text-xs text-blue-200 shadow"
              onMouseDown={(e) => e?.preventDefault?.()}
              onClick={() => controller.askAgent()}
            >
              {t("embed.askNaia")}
            </button>
          )}
        </div>
      </LinkProvider>
    </I18nProvider>
  )
}

/** Stateful wrapper: wires the controller store and DOM text selection. */
export function AxDashboardEmbed({ adapter, locale = "ko", initialTab = "docs", initialDocPath, className }: AxDashboardEmbedProps) {
  const controller = useMemo(() => createAxEmbedController({ adapter, initialTab, initialDocPath }), [adapter, initialTab, initialDocPath])
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => { void controller.setTab(initialTab) }, [controller, initialTab])

  const onMouseUp = () => {
    const sel = typeof window !== "undefined" ? window.getSelection?.() : null
    const text = sel?.toString() ?? ""
    if (!sel || sel.rangeCount === 0 || !text.trim()) { controller.setSelection(null); return }
    const body = rootRef.current?.querySelector("[data-embed-doc-body]")
    if (!body || !body.contains(sel.anchorNode)) { controller.setSelection(null); return }
    const rects = sel.getRangeAt(0).getClientRects()
    const rect = rects[rects.length - 1] ?? sel.getRangeAt(0).getBoundingClientRect()
    const pos = computeSelectionPopupPosition({ rect, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight })
    controller.setSelection({ text: text.trim(), ...pos })
  }

  return (
    <div ref={rootRef} className={className} onMouseUp={onMouseUp}>
      <AxDashboardEmbedView state={state} locale={locale} controller={controller} adapter={adapter} />
    </div>
  )
}
