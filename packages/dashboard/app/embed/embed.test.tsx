import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { AxDashboardAdapter } from "./adapter.ts"
import { createAxEmbedController } from "./controller.ts"
import { AxDashboardEmbedView } from "./AxDashboardEmbed.tsx"
import * as embedIndex from "./index.ts"
import type { LedgerCardItem } from "../work/work-ledger-view.ts"

const card = (over: Partial<LedgerCardItem>): LedgerCardItem => ({
  id: "c1", role: "alpha", title: "Write spec", status: "open", due: null, dueDate: null, overdue: false,
  isTodo: true, createdAt: null, checkedAt: null, note: "", channel: "", msgId: "", quote: "",
  sourceUrl: null, resultLinks: [{ kind: "doc", label: "spec.md", href: "/docs?tab=common&source=adk&path=notes%2Fspec.md" }] as any,
  workerName: null, hasDrive: false, ...over,
})

function makeAdapter(calls: { prompts: any[]; previews: any[]; recorded: any[] }): AxDashboardAdapter {
  return {
    docs: {
      listTree: async () => [
        { name: "notes", path: "notes", type: "directory", children: [
          { name: "spec.md", path: "notes/spec.md", type: "file", kind: "doc" },
          { name: "page.html", path: "notes/page.html", type: "file", kind: "doc" },
        ] },
      ],
      readDoc: async (p: string) => (p.endsWith(".html") ? "<h1>hi</h1>" : "# Spec\n\nHello body"),
    },
    work: { loadLedger: async () => ({
      items: [card({}), card({ id: "c2", status: "waiting_human", title: "Needs human", resultLinks: [] })],
      summary: { total: 2, todoCount: 2, open: 1, waiting_human: 1, escalated_human: 0, done: 0, dropped: 0, overdue: 0 },
    }) },
    schedule: {
      loadSchedule: async () => [{ id: "s1", title: "Review", start: "2026-12-01T09:00", end: "2026-12-01T10:00", allDay: false, memo: "", docPath: "notes/spec.md" }],
    },
    decisions: {
      loadDecisions: async () => [{ id: "d1", code: "D-1", toolName: "write", target: "a.md", payloadHash: "abc", verdict: "allow", decidedAt: "2026-11-28T00:00:00Z" }],
      recordDecision: async (e) => { calls.recorded.push(e) },
    },
    onPromptAgent: (p) => { calls.prompts.push(p) },
    onOpenHtmlPreview: (t) => { calls.previews.push(t) },
    renderDocExtra: (p) => <span data-testid="doc-extra">extra:{p}</span>,
  }
}

// Expand function components (hook-free view layer) into a plain element tree.
function expand(node: any): any {
  if (node == null || typeof node !== "object") return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === "function") return expand(node.type({ ...node.props }))
  const children = node.props?.children
  return { ...node, props: { ...node.props, children: children === undefined ? undefined : expand(children) } }
}
function find(node: any, testId: string): any {
  if (node == null || typeof node !== "object") return null
  if (Array.isArray(node)) { for (const n of node) { const r = find(n, testId); if (r) return r } return null }
  if (node.props?.["data-testid"] === testId) return node
  return find(node.props?.children, testId)
}
const html = (ctl: ReturnType<typeof createAxEmbedController>, locale: "ko" | "en", adapter: AxDashboardAdapter) =>
  renderToStaticMarkup(<AxDashboardEmbedView state={ctl.getState()} locale={locale} controller={ctl} adapter={adapter} />)
const tree = (ctl: any, locale: "ko" | "en", adapter: AxDashboardAdapter) =>
  expand(<AxDashboardEmbedView state={ctl.getState()} locale={locale} controller={ctl} adapter={adapter} />)

describe("AxDashboardEmbed", () => {
  it("exposes public API from index", () => {
    assert.equal(typeof embedIndex.AxDashboardEmbed, "function")
    assert.equal(typeof embedIndex.createAxEmbedController, "function")
  })

  it("renders 4 tabs with KO and EN labels", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl = createAxEmbedController({ adapter })
    const ko = html(ctl, "ko", adapter)
    for (const l of ["문서", "작업", "일정", "결정"]) assert.match(ko, new RegExp(l))
    const en = html(ctl, "en", adapter)
    for (const l of ["Docs", "Work", "Schedule", "Decisions"]) assert.match(en, new RegExp(l))
    assert.doesNotMatch(en, /Matrix/)
    assert.equal((en.match(/data-testid="embed-tab-/g) ?? []).length, 4)
  })

  it("docs tab lists tree and reads a doc with renderDocExtra", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl = createAxEmbedController({ adapter })
    await ctl.setTab("docs")
    assert.match(html(ctl, "en", adapter), /spec\.md/)
    await ctl.openDoc("notes/spec.md")
    const out = html(ctl, "en", adapter)
    assert.match(out, /Hello body/)
    assert.match(out, /extra:notes\/spec\.md/)
  })

  it("work tab renders ledger; Work->Doc link opens the doc", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl = createAxEmbedController({ adapter })
    await ctl.setTab("work")
    assert.match(html(ctl, "en", adapter), /Write spec/)
    const link = find(tree(ctl, "en", adapter), "ledger-result-doc-c1")
    assert.ok(link, "doc result link rendered")
    link.props.onClick({ preventDefault() {} })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(ctl.getState().tab, "docs")
    assert.equal(ctl.getState().doc?.path, "notes/spec.md")
    const dec = find(tree(ctl, "en", adapter), "ledger-decisions-link-c2")
    assert.equal(dec, null) // docs tab now, work cards not rendered
  })

  it("work waiting_human link switches to decisions tab", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl = createAxEmbedController({ adapter })
    await ctl.setTab("work")
    const dec = find(tree(ctl, "ko", adapter), "ledger-decisions-link-c2")
    dec.props.onClick({ preventDefault() {} })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(ctl.getState().tab, "decisions")
  })

  it("schedule tab links to doc", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl = createAxEmbedController({ adapter })
    await ctl.setTab("schedule")
    assert.match(html(ctl, "en", adapter), /Review/)
    find(tree(ctl, "en", adapter), "embed-schedule-doc-s1").props.onClick()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(ctl.getState().tab, "docs")
    assert.equal(ctl.getState().doc?.path, "notes/spec.md")
  })

  it("decisions tab renders entries", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl = createAxEmbedController({ adapter })
    await ctl.setTab("decisions")
    const out = html(ctl, "en", adapter)
    assert.match(out, /D-1/)
    assert.match(out, /allow/)
  })

  it("selection popup calls onPromptAgent", async () => {
    const calls = { prompts: [] as any[], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl = createAxEmbedController({ adapter })
    await ctl.openDoc("notes/spec.md")
    assert.equal(find(tree(ctl, "en", adapter), "embed-ask-naia"), null)
    ctl.setSelection({ text: "Hello body", section: "Spec", top: 10, left: 20 })
    const btn = find(tree(ctl, "en", adapter), "embed-ask-naia")
    assert.ok(btn)
    btn.props.onClick()
    assert.deepEqual(calls.prompts, [{ text: "Hello body", docPath: "notes/spec.md", section: "Spec" }])
    assert.equal(ctl.getState().selection, null)
  })

  it("html doc triggers onOpenHtmlPreview", async () => {
    const calls = { prompts: [], previews: [] as any[], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl = createAxEmbedController({ adapter })
    await ctl.openDoc("notes/page.html")
    const btn = find(tree(ctl, "ko", adapter), "embed-open-preview")
    assert.ok(btn)
    btn.props.onClick()
    assert.deepEqual(calls.previews, [{ path: "notes/page.html", content: "<h1>hi</h1>" }])
  })

  it("optional hooks absent: no popup/preview crash", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const { onPromptAgent, onOpenHtmlPreview, ...rest } = makeAdapter(calls)
    const adapter = rest as AxDashboardAdapter
    const ctl = createAxEmbedController({ adapter })
    await ctl.openDoc("notes/page.html")
    assert.equal(find(tree(ctl, "en", adapter), "embed-open-preview"), null)
    ctl.setSelection({ text: "x", top: 0, left: 0 })
    assert.equal(ctl.getState().selection, null)
  })
})
