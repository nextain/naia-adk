// Single-source dashboard shell for browser hosts. Reuses the canonical pure
// modules and shared Next-free components; all data comes from the injected adapter.
import React, { useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { topNavTabLabel } from "../components/nav-tabs.ts"
import { formatMessage, tFor, type Locale } from "../i18n/index.ts"
import { computeMemoButtonPosition } from "../docs/selection-popup.ts"
import { splitFrontmatter, type DocTreeNode } from "../docs/markdown.ts"
import { sortLedgerCards } from "../work/work-ledger-view.ts"
import { LedgerCardView, type RenderLedgerLink } from "../work/LedgerCardView.tsx"
import { EMBED_TABS, type AxDashboardAdapter, type EmbedTabId } from "./adapter.ts"
import { createAxEmbedController, isHtmlPath, type AxEmbedController, type EmbedState } from "./controller.ts"

export interface AxDashboardEmbedProps {
  adapter: AxDashboardAdapter
  locale?: Locale
  initialTab?: EmbedTabId
  className?: string
}

const btn = "rounded border border-neutral-700 bg-neutral-800 px-2 py-1 text-xs text-neutral-100 hover:bg-neutral-700"

function hrefDocPath(href: string): string | null {
  const q = href.indexOf("?")
  if (!href.startsWith("/docs") || q < 0) return null
  return new URLSearchParams(href.slice(q + 1)).get("path")
}

function flattenFiles(nodes: DocTreeNode[], depth = 0, out: Array<{ node: DocTreeNode; depth: number }> = []) {
  for (const node of nodes) {
    out.push({ node, depth })
    if (node.type === "directory" && node.children) flattenFiles(node.children, depth + 1, out)
  }
  return out
}

export interface EmbedViewProps {
  state: EmbedState
  locale: Locale
  controller: AxEmbedController
  adapter: AxDashboardAdapter
}

/** Hook-free presentational view (also directly testable). */
export function AxDashboardEmbedView({ state, locale, controller, adapter }: EmbedViewProps) {
  const t = tFor(locale)
  const renderLink: RenderLedgerLink = ({ href, className, testId, children }) => (
    <a
      href={href}
      data-testid={testId}
      className={className}
      onClick={(e) => {
        const docPath = hrefDocPath(href)
        if (docPath) { e?.preventDefault?.(); void controller.openDoc(docPath) }
        else if (href.startsWith("/decisions")) { e?.preventDefault?.(); void controller.setTab("decisions") }
      }}
    >
      {children}
    </a>
  )
  const empty = <p className="text-sm text-neutral-500">{t("embed.noItems")}</p>

  let body: React.ReactNode = null
  if (state.tab === "docs") {
    if (state.doc) {
      const { path, content } = state.doc
      const html = isHtmlPath(path)
      body = (
        <div data-testid="embed-doc" className="space-y-3">
          <div className="flex items-center gap-2">
            <button type="button" className={btn} onClick={() => controller.setTab("docs")} data-testid="embed-doc-back">{t("embed.back")}</button>
            <span className="text-xs font-mono text-neutral-400">{path}</span>
            {html && adapter.onOpenHtmlPreview && (
              <button type="button" className={btn} data-testid="embed-open-preview" onClick={() => controller.openPreview()}>{t("embed.openPreview")}</button>
            )}
          </div>
          {html ? (
            <pre className="overflow-auto rounded border border-neutral-800 bg-neutral-900 p-3 text-xs text-neutral-300">{content}</pre>
          ) : (
            <div data-embed-doc-body className="prose-invert text-sm text-neutral-200">
              <Markdown remarkPlugins={[remarkGfm]}>{splitFrontmatter(content).body}</Markdown>
            </div>
          )}
          {adapter.renderDocExtra?.(path)}
        </div>
      )
    } else if (!state.tree || state.tree.length === 0) {
      body = state.tree ? <p className="text-sm text-neutral-500">{t("docs.noDocs")}</p> : null
    } else {
      body = (
        <ul data-testid="embed-doc-tree" className="space-y-0.5 text-sm">
          {flattenFiles(state.tree).map(({ node, depth }) => (
            <li key={node.path} style={{ paddingLeft: depth * 12 }}>
              {node.type === "directory" ? (
                <span className="text-neutral-500">{node.name}/</span>
              ) : (
                <button type="button" data-testid={`embed-doc-${node.path}`} className="text-left text-neutral-200 hover:text-white" onClick={() => void controller.openDoc(node.path)}>{node.name}</button>
              )}
            </li>
          ))}
        </ul>
      )
    }
  } else if (state.tab === "work") {
    const items = state.ledger ? sortLedgerCards(state.ledger.items, locale) : null
    const s = state.ledger?.summary
    body = !items ? null : items.length === 0 ? empty : (
      <div className="space-y-2">
        {s && <p data-testid="embed-work-summary" className="text-xs text-neutral-400">{`${t("work.title")}: ${s.total}`}</p>}
        {items.map((item) => <LedgerCardView key={item.id} item={item} locale={locale} renderLink={renderLink} />)}
      </div>
    )
  } else if (state.tab === "schedule") {
    body = !state.schedule ? null : state.schedule.length === 0 ? empty : (
      <ul className="space-y-2">
        {state.schedule.map((it) => (
          <li key={it.id} data-testid={`embed-schedule-${it.id}`} className="rounded-lg border border-neutral-800 bg-neutral-900/50 p-3">
            <div className="text-sm font-medium text-white">{it.title}</div>
            <div className="text-[11px] font-mono text-neutral-400">{it.start}{it.end ? ` ~ ${it.end}` : ""}</div>
            {it.memo && <p className="text-xs text-neutral-400 whitespace-pre-wrap">{it.memo}</p>}
            {it.docPath && (
              <button type="button" className={`${btn} mt-1`} data-testid={`embed-schedule-doc-${it.id}`} onClick={() => void controller.openDoc(it.docPath!)}>{t("embed.openDoc")}</button>
            )}
          </li>
        ))}
      </ul>
    )
  } else {
    body = !state.decisions ? null : state.decisions.length === 0 ? empty : (
      <ul className="space-y-2">
        {state.decisions.map((d) => (
          <li key={d.id} data-testid={`embed-decision-${d.id}`} className="rounded-lg border border-neutral-800 bg-neutral-900/50 p-3 text-xs">
            <div className="flex gap-2"><span className="font-mono text-neutral-100">{d.code}</span><span className="font-semibold text-amber-300">{d.verdict}</span></div>
            <div className="text-neutral-300">{d.toolName} · {d.target}</div>
            <div className="font-mono text-neutral-500">{d.payloadHash} · {d.decidedAt}</div>
          </li>
        ))}
      </ul>
    )
  }

  return (
    <div data-ax-embed className="ax-embed bg-neutral-950 text-neutral-100 min-h-full p-3 space-y-3">
      <nav role="tablist" className="flex gap-1 border-b border-neutral-800 pb-2">
        {EMBED_TABS.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={state.tab === id}
            data-testid={`embed-tab-${id}`}
            className={`rounded px-3 py-1 text-sm ${state.tab === id ? "bg-neutral-800 text-white" : "text-neutral-400 hover:text-neutral-200"}`}
            onClick={() => void controller.setTab(id)}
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
  )
}

/** Stateful wrapper: wires the controller store and DOM text selection. */
export function AxDashboardEmbed({ adapter, locale = "ko", initialTab = "docs", className }: AxDashboardEmbedProps) {
  const controller = useMemo(() => createAxEmbedController({ adapter, initialTab }), [adapter, initialTab])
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
    const pos = computeMemoButtonPosition({ rect, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight })
    controller.setSelection({ text: text.trim(), ...pos })
  }

  return (
    <div ref={rootRef} className={className} onMouseUp={onMouseUp}>
      <AxDashboardEmbedView state={state} locale={locale} controller={controller} adapter={adapter} />
    </div>
  )
}
