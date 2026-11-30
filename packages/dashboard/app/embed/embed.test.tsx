import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { AxDashboardAdapter } from "./adapter.ts"
import { createAxEmbedController } from "./controller.ts"
import { AxDashboardEmbed, AxDashboardEmbedView } from "./AxDashboardEmbed.tsx"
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

// Expand function components (supporting hooks + Context) into a plain element tree.
function createTestHarness() {
  const stateByPath = new Map<string, Array<{ value: unknown }>>()
  const contextStack = new Map<unknown, unknown[]>()
  const R = React as any
  const internals = R.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE

  function renderTree(rootEl: any): any {
    const prevH = internals.H
    try {
      function expandNode(node: any, path: string): any {
        if (node == null || typeof node !== "object") return node
        if (Array.isArray(node)) return node.map((n, i) => expandNode(n, `${path}.${i}`))
        // React Context.Provider (React 19: Context itself or Context.Provider)
        const t = node.type
        const isProvider =
          t &&
          typeof t === "object" &&
          (t.$$typeof === Symbol.for("react.provider") || t.$$typeof === Symbol.for("react.context"))
        if (isProvider) {
          const ctx = t._context ?? t
          const stack = contextStack.get(ctx) ?? []
          stack.push(node.props?.value)
          contextStack.set(ctx, stack)
          try {
            return expandNode(node.props?.children, `${path}.ctx`)
          } finally {
            stack.pop()
          }
        }
        if (typeof t === "function") {
          const slots = stateByPath.get(path) ?? []
          stateByPath.set(path, slots)
          let idx = 0
          internals.H = {
            useState(initial: unknown) {
              const i = idx++
              if (!slots[i]) {
                slots[i] = { value: typeof initial === "function" ? (initial as () => unknown)() : initial }
              }
              const slot = slots[i]
              return [
                slot.value,
                (next: unknown) => {
                  slot.value = typeof next === "function" ? (next as (p: unknown) => unknown)(slot.value) : next
                },
              ]
            },
            useRef(initial: unknown) {
              const i = idx++
              if (!slots[i]) slots[i] = { value: { current: initial } }
              return slots[i].value
            },
            useMemo(fn: () => unknown) {
              return fn()
            },
            useCallback(fn: unknown) {
              return fn
            },
            useEffect() {},
            useLayoutEffect() {},
            useId: () => `id-${path}`,
            useContext(ctx: any) {
              const stack = contextStack.get(ctx)
              if (stack && stack.length > 0) return stack[stack.length - 1]
              return ctx?._currentValue
            },
          }
          const out = t({ ...node.props })
          return expandNode(out, `${path}.fn`)
        }
        const children = node.props?.children
        return {
          ...node,
          props: {
            ...node.props,
            children: children === undefined ? undefined : expandNode(children, `${path}.c`),
          },
        }
      }
      return expandNode(rootEl, "r")
    } finally {
      internals.H = prevH
    }
  }

  return { renderTree }
}

function expand(node: any): any {
  return createTestHarness().renderTree(node)
}
function find(node: any, testId: string): any {
  if (node == null || typeof node !== "object") return null
  if (Array.isArray(node)) { for (const n of node) { const r = find(n, testId); if (r) return r } return null }
  if (node.props?.["data-testid"] === testId) return node
  return find(node.props?.children, testId)
}
function findAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (node == null || typeof node !== "object") return out
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out }
  if (pred(node)) out.push(node)
  findAll(node.props?.children, pred, out)
  return out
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
  it("closeDoc clears open doc and returns to doc list; back button wired", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl: any = createAxEmbedController({ adapter })
    await ctl.openDoc("notes/spec.md")
    assert.match(html(ctl, "en", adapter), /Hello body/)
    await ctl.closeDoc()
    assert.equal(ctl.getState().doc, null)
    assert.equal(ctl.getState().tab, "docs")
    // back button click
    await ctl.openDoc("notes/spec.md")
    const back = find(tree(ctl, "en", adapter), "embed-doc-back")
    assert.ok(back)
    await back.props.onClick()
    assert.equal(ctl.getState().doc, null)
    assert.equal(ctl.getState().tab, "docs")
    const out = html(ctl, "en", adapter)
    assert.doesNotMatch(out, /Hello body/)
    assert.doesNotMatch(out, /data-testid="embed-doc"/)
    assert.match(out, /page\.html/)
  })

  it("setTab(\"docs\") while a doc is open clears doc", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl = createAxEmbedController({ adapter })
    await ctl.openDoc("notes/spec.md")
    await ctl.setTab("docs")
    assert.equal(ctl.getState().doc, null)
    assert.equal(ctl.getState().tab, "docs")
    assert.doesNotMatch(html(ctl, "en", adapter), /Hello body/)
  })

  it("closeDoc cancels in-flight slow openDoc (seq token)", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const base = makeAdapter(calls)
    let resolveSlow!: (v: string) => void
    const adapter: AxDashboardAdapter = {
      ...base,
      docs: { ...base.docs, readDoc: (p: string) => (p === "slow.md" ? new Promise<string>((r) => { resolveSlow = r }) : Promise.resolve("x")) },
    }
    const ctl: any = createAxEmbedController({ adapter })
    const pending = ctl.openDoc("slow.md")
    await ctl.closeDoc()
    resolveSlow("slow content")
    await pending
    assert.equal(ctl.getState().doc, null)
    assert.equal(ctl.getState().tab, "docs")
    assert.equal(ctl.getState().loading, false)
  })

  it("out-of-order openDoc: stale slow A.md result never overwrites newer B.md", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const base = makeAdapter(calls)
    let resolveA!: (v: string) => void
    const adapter: AxDashboardAdapter = {
      ...base,
      docs: { ...base.docs, readDoc: (p: string) => (p === "A.md" ? new Promise<string>((r) => { resolveA = r }) : Promise.resolve("B content")) },
    }
    const ctl = createAxEmbedController({ adapter })
    const a = ctl.openDoc("A.md")
    await ctl.openDoc("B.md")
    assert.deepEqual(ctl.getState().doc, { path: "B.md", content: "B content" })
    resolveA("A stale content")
    await a
    assert.deepEqual(ctl.getState().doc, { path: "B.md", content: "B content" })
    assert.equal(ctl.getState().loading, false)
    assert.equal(ctl.getState().error, null)
  })

  it("out-of-order openDoc: stale A.md rejection does not set error over clean B.md", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const base = makeAdapter(calls)
    let rejectA!: (e: Error) => void
    const adapter: AxDashboardAdapter = {
      ...base,
      docs: { ...base.docs, readDoc: (p: string) => (p === "A.md" ? new Promise<string>((_, r) => { rejectA = r }) : Promise.resolve("B content")) },
    }
    const ctl = createAxEmbedController({ adapter })
    const a = ctl.openDoc("A.md")
    await ctl.openDoc("B.md")
    rejectA(new Error("stale boom"))
    await a
    assert.equal(ctl.getState().doc?.path, "B.md")
    assert.equal(ctl.getState().doc?.content, "B content")
    assert.equal(ctl.getState().error, null)
    assert.equal(ctl.getState().loading, false)
  })

  it("DOM wiring: onMouseUp selection inside [data-embed-doc-body] opens popup and prompts agent", async () => {
    const calls = { prompts: [] as any[], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const bodyNode = {}
    const body = { contains: (n: unknown) => n === bodyNode }
    const root = { querySelector: (q: string) => (q === "[data-embed-doc-body]" ? body : null) }
    const rect = { top: 100, left: 50, right: 150, bottom: 120, width: 100, height: 20 }
    const fakeSel = (anchor: unknown) => ({
      rangeCount: 1, anchorNode: anchor, toString: () => "  Hello body  ",
      getRangeAt: () => ({ getClientRects: () => [rect], getBoundingClientRect: () => rect }),
    })
    const g = globalThis as any
    const prevWindow = g.window
    const R = React as any
    const internals = R.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const prevH = internals.H
    let ctlRef: ReturnType<typeof createAxEmbedController> | null = null
    internals.H = {
      useMemo: (f: () => any) => { ctlRef = f(); return ctlRef },
      useRef: () => ({ current: root }),
      useSyncExternalStore: (_s: any, get: () => any) => get(),
      useEffect: () => {},
    }
    try {
      g.window = { innerWidth: 1024, innerHeight: 768, getSelection: () => fakeSel(bodyNode) }
      const el: any = AxDashboardEmbed({ adapter, locale: "en" })
      const ctl = ctlRef!
      await ctl.openDoc("notes/spec.md")
      el.props.onMouseUp()
      const sel = ctl.getState().selection
      assert.ok(sel)
      assert.equal(sel!.text, "Hello body")
      const btn = find(tree(ctl, "en", adapter), "embed-ask-naia")
      assert.ok(btn)
      btn.props.onClick()
      assert.equal(calls.prompts.length, 1)
      assert.equal(calls.prompts[0].text, "Hello body")
      assert.equal(calls.prompts[0].docPath, "notes/spec.md")
      // selection outside doc body clears
      g.window.getSelection = () => fakeSel({})
      ctl.setSelection({ text: "x", top: 0, left: 0 })
      el.props.onMouseUp()
      assert.equal(ctl.getState().selection, null)
    } finally {
      internals.H = prevH
      g.window = prevWindow
    }
  })

  it("docs tab renders FolderGrid + 2-pane sidebar + search filter + DocMarkdown + edit/save", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const savedDocs: Array<{ path: string; content: string }> = []
    const base = makeAdapter(calls)
    const adapter: AxDashboardAdapter = {
      ...base,
      docs: {
        ...base.docs,
        readDoc: async (p: string) =>
          p.endsWith(".html")
            ? "<h1>hi</h1>"
            : "# Spec Title\n\n| ColA | ColB |\n| --- | --- |\n| v1 | v2 |\n",
        writeDoc: async (path: string, content: string) => {
          savedDocs.push({ path, content })
        },
      },
    }
    const ctl = createAxEmbedController({ adapter })
    await ctl.setTab("docs")

    const h = createTestHarness()
    const render = () => h.renderTree(<AxDashboardEmbedView state={ctl.getState()} locale="ko" controller={ctl} adapter={adapter} />)
    let root = render()

    // 2-pane sidebar with search input and doc tree
    assert.ok(find(root, "embed-doc-tree"), "sidebar tree rendered")
    const searchInput = find(root, "embed-doc-search")
    assert.ok(searchInput, "sidebar search input rendered")

    // FolderGrid rendered in main pane (contains breadcrumb nav & grid cards for root folder 'notes')
    const ssrFolder = html(ctl, "ko", adapter)
    assert.match(ssrFolder, /grid-cols-2/, "FolderGrid grid layout rendered")
    assert.match(ssrFolder, /aria-label="폴더 경로"/, "FolderGrid breadcrumb nav rendered")

    // Search filters tree entries
    searchInput.props.onChange({ target: { value: "page.html" } })
    root = render()
    assert.ok(find(root, "embed-doc-notes/page.html"), "matching file visible in filtered tree")
    assert.equal(find(root, "embed-doc-notes/spec.md"), null, "non-matching file hidden in filtered tree")

    // Reset search and navigate into folder via FolderGrid link
    searchInput.props.onChange({ target: { value: "" } })
    root = render()
    const folderLinks = findAll(root, (n) => n.type === "a" && typeof n.props?.href === "string" && n.props.href.includes("path=notes"))
    assert.ok(folderLinks.length > 0, "FolderGrid renders folder link for notes")
    folderLinks[0].props.onClick({ preventDefault() {} })
    root = render()
    const fileLinks = findAll(root, (n) => n.type === "a" && typeof n.props?.href === "string" && n.props.href.includes("spec.md"))
    assert.ok(fileLinks.length > 0, "navigating into notes folder shows spec.md in FolderGrid")

    // Open doc -> renders canonical DocMarkdown with heading id & GFM table
    await ctl.openDoc("notes/spec.md")
    const docHtml = html(ctl, "ko", adapter)
    assert.match(docHtml, /data-testid="doc-markdown"/, "canonical DocMarkdown rendered")
    assert.match(docHtml, /<table/, "GFM table rendered by DocMarkdown")
    assert.match(docHtml, /id="spec-title"/, "DocMarkdown heading anchor rendered")

    // Edit & save calls adapter.docs.writeDoc
    root = render()
    const editBtn = find(root, "embed-doc-edit-toggle")
    assert.ok(editBtn, "edit toggle button rendered when writeDoc exists")
    editBtn.props.onClick()
    root = render()
    const editor = find(root, "embed-doc-editor")
    assert.ok(editor, "textarea editor rendered in edit mode")
    editor.props.onChange({ target: { value: "# Updated Spec" } })
    root = render()
    const saveBtn = find(root, "embed-doc-save")
    assert.ok(saveBtn, "save button rendered in edit mode")
    await saveBtn.props.onClick()
    assert.deepEqual(savedDocs, [{ path: "notes/spec.md", content: "# Updated Spec" }])
  })

  it("work tab renders canonical WorkBoard KPI/columns/filters and keeps embed-work-summary", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const adapter = makeAdapter(calls)
    const ctl = createAxEmbedController({ adapter })
    await ctl.setTab("work")

    const out = html(ctl, "ko", adapter)
    assert.match(out, /data-testid="embed-work-summary"/, "keeps embed-work-summary")
    assert.match(out, /data-testid="work-ledger-board"/, "renders canonical WorkBoard")
    assert.match(out, /data-testid="work-kpi-processing"/, "renders WorkBoard processing KPI")
    assert.match(out, /data-testid="summary-todo-count"/, "renders WorkBoard todo KPI")
    assert.match(out, /data-testid="work-tab-summary"/, "renders WorkBoard view tabs")
    assert.match(out, /data-testid="role-filter-all"/, "renders WorkBoard role filters")
    assert.match(out, /data-testid="work-search-input"/, "renders WorkBoard search input")
  })

  it("schedule tab renders ScheduleCalendarGrid, month nav, event detail modal, add form, and keeps list", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const savedItems: any[] = []
    const base = makeAdapter(calls)
    const adapter: AxDashboardAdapter = {
      ...base,
      schedule: {
        ...base.schedule,
        saveScheduleItem: async (item) => {
          savedItems.push(item)
        },
      },
    }
    const ctl = createAxEmbedController({ adapter })
    await ctl.setTab("schedule")

    const h = createTestHarness()
    const render = () => h.renderTree(<AxDashboardEmbedView state={ctl.getState()} locale="ko" controller={ctl} adapter={adapter} />)
    let root = render()

    // Canonical ScheduleCalendarGrid + event bar + backward-compat list
    assert.ok(find(root, "schedule-calendar-grid"), "ScheduleCalendarGrid rendered")
    const eventBar = find(root, "calendar-event-personal-s1")
    assert.ok(eventBar, "event bar rendered on calendar grid for s1")
    assert.ok(find(root, "embed-schedule-s1"), "keeps embed-schedule-s1 list item")
    assert.ok(find(root, "embed-schedule-doc-s1"), "keeps embed-schedule-doc-s1 button")

    // Month navigation changes month label
    const monthLabelBefore = find(root, "embed-schedule-month-label")?.props?.children
    const nextBtn = find(root, "embed-schedule-next")
    const prevBtn = find(root, "embed-schedule-prev")
    assert.ok(prevBtn && nextBtn, "prev/next month buttons rendered")
    nextBtn.props.onClick()
    root = render()
    const monthLabelAfter = find(root, "embed-schedule-month-label")?.props?.children
    assert.notEqual(monthLabelAfter, monthLabelBefore, "clicking next month updates month label")
    prevBtn.props.onClick()
    root = render()

    // Clicking event bar opens detail modal
    find(root, "calendar-event-personal-s1").props.onClick()
    root = render()
    assert.ok(find(root, "embed-schedule-detail-modal"), "event detail modal opened")

    // Clicking add button opens add form and saves via saveScheduleItem
    const addBtn = find(root, "embed-schedule-add-btn")
    assert.ok(addBtn, "add schedule button rendered")
    addBtn.props.onClick()
    root = render()
    assert.ok(find(root, "embed-schedule-add-modal"), "add schedule modal opened")
    find(root, "embed-schedule-add-title").props.onChange({ target: { value: "Sprint Demo" } })
    find(root, "embed-schedule-add-start").props.onChange({ target: { value: "2026-12-03T14:00" } })
    find(root, "embed-schedule-add-end").props.onChange({ target: { value: "2026-12-03T15:00" } })
    root = render()
    await find(root, "embed-schedule-add-submit").props.onClick({ preventDefault() {} })
    assert.equal(savedItems.length, 1)
    assert.equal(savedItems[0].title, "Sprint Demo")
  })

  it("decisions tab renders summary KPI, verdict filter pills, and decision cards", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const base = makeAdapter(calls)
    const adapter: AxDashboardAdapter = {
      ...base,
      decisions: {
        ...base.decisions,
        loadDecisions: async () => [
          { id: "d1", code: "D-1", toolName: "write", target: "a.md", payloadHash: "abc", verdict: "allow", decidedAt: "2026-11-28T00:00:00Z" },
          { id: "d2", code: "D-2", toolName: "exec", target: "rm", payloadHash: "def", verdict: "deny", decidedAt: "2026-11-28T01:00:00Z" },
        ],
      },
    }
    const ctl = createAxEmbedController({ adapter })
    await ctl.setTab("decisions")

    const h = createTestHarness()
    const render = () => h.renderTree(<AxDashboardEmbedView state={ctl.getState()} locale="ko" controller={ctl} adapter={adapter} />)
    let root = render()

    assert.ok(find(root, "embed-decisions-summary"), "decisions summary strip rendered")
    assert.ok(find(root, "embed-decision-d1"), "d1 card rendered")
    assert.ok(find(root, "embed-decision-d2"), "d2 card rendered")

    const approvedPill = find(root, "embed-decision-filter-approved")
    const rejectedPill = find(root, "embed-decision-filter-rejected")
    assert.ok(approvedPill && rejectedPill, "verdict filter pills rendered")

    approvedPill.props.onClick()
    root = render()
    assert.ok(find(root, "embed-decision-d1"), "d1 visible under approved filter")
    assert.equal(find(root, "embed-decision-d2"), null, "d2 hidden under approved filter")

    rejectedPill.props.onClick()
    root = render()
    assert.equal(find(root, "embed-decision-d1"), null, "d1 hidden under rejected filter")
    assert.ok(find(root, "embed-decision-d2"), "d2 visible under rejected filter")
  })

  it("docs notes panel: hidden when listNotes/addNote absent, renders sorted notes + add + toggle + error surfacing", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const base = makeAdapter(calls)

    // 1) Neither listNotes nor addNote -> Notes panel not rendered
    const ctlNoNotes = createAxEmbedController({ adapter: base })
    await ctlNoNotes.openDoc("notes/spec.md")
    assert.equal(find(tree(ctlNoNotes, "en", base), "embed-doc-notes"), null, "notes panel hidden when adapter lacks listNotes/addNote")

    // 2) With listNotes, addNote, toggleNoteDone
    let notesStore: Array<{
      id: string; source: string; path: string; quote: string | null; body: string
      status: "open" | "resolved"; reply: string | null; createdAt: string; updatedAt: string; resolvedAt: string | null
    }> = [
      { id: "n-done", source: "workspace", path: "notes/spec.md", quote: null, body: "Resolved first", status: "resolved", reply: null, createdAt: "2026-11-29T10:00:00Z", updatedAt: "2026-11-29T10:00:00Z", resolvedAt: "2026-11-29T11:00:00Z" },
      { id: "n-old", source: "workspace", path: "notes/spec.md", quote: null, body: "Older open note", status: "open", reply: null, createdAt: "2026-11-28T09:00:00Z", updatedAt: "2026-11-28T09:00:00Z", resolvedAt: null },
      { id: "n-new", source: "workspace", path: "notes/spec.md", quote: null, body: "Newer open note", status: "open", reply: null, createdAt: "2026-11-29T09:00:00Z", updatedAt: "2026-11-29T09:00:00Z", resolvedAt: null },
    ]
    const added: Array<{ path: string; note: string }> = []
    const toggled: Array<{ path: string; noteId: string }> = []
    let failAdd = false
    const adapter: AxDashboardAdapter = {
      ...base,
      docs: {
        ...base.docs,
        listNotes: async () => notesStore.map((n) => ({ ...n })),
        addNote: async (path, note) => {
          if (failAdd) throw new Error("Disk quota exceeded")
          added.push({ path, note })
          notesStore = [
            ...notesStore,
            { id: `n-${added.length}`, source: "workspace", path, quote: null, body: note, status: "open", reply: null, createdAt: "2026-11-30T01:00:00Z", updatedAt: "2026-11-30T01:00:00Z", resolvedAt: null },
          ]
        },
        toggleNoteDone: async (path, noteId) => {
          toggled.push({ path, noteId })
          notesStore = notesStore.map((n) =>
            n.id === noteId ? { ...n, status: n.status === "open" ? "resolved" : "open" } : n,
          )
        },
      },
    }

    const ctl = createAxEmbedController({ adapter })
    await ctl.openDoc("notes/spec.md")

    const h = createTestHarness()
    const render = () => h.renderTree(<AxDashboardEmbedView state={ctl.getState()} locale="en" controller={ctl} adapter={adapter} />)
    let root = render()

    const panel = find(root, "embed-doc-notes")
    assert.ok(panel, "notes panel rendered when listNotes/addNote provided")
    const ssr = html(ctl, "en", adapter)
    assert.match(ssr, /2 open|open.*2|2/, "shows open note count")
    // Open notes sorted newest first before resolved notes
    const idxNew = ssr.indexOf("Newer open note")
    const idxOld = ssr.indexOf("Older open note")
    const idxDone = ssr.indexOf("Resolved first")
    assert.ok(idxNew >= 0 && idxOld > idxNew && idxDone > idxOld, "notes sorted open-first, newest-first")

    // Empty / whitespace submit does not call addNote
    const input = find(root, "embed-doc-note-input")
    const submit = find(root, "embed-doc-note-submit")
    assert.ok(input && submit, "note input and submit button rendered")
    input.props.onChange({ target: { value: "   " } })
    root = render()
    await find(root, "embed-doc-note-submit").props.onClick({ preventDefault() {} })
    assert.equal(added.length, 0, "whitespace-only note not submitted")

    // Non-empty submit calls addNote(path, trimmed), clears input, refreshes listNotes
    find(root, "embed-doc-note-input").props.onChange({ target: { value: "  Check section 2  " } })
    root = render()
    await find(root, "embed-doc-note-submit").props.onClick({ preventDefault() {} })
    root = render()
    assert.deepEqual(added, [{ path: "notes/spec.md", note: "Check section 2" }])
    assert.equal(find(root, "embed-doc-note-input").props.value, "", "input cleared after submit")
    assert.ok(find(root, "embed-doc-note-toggle-n-1"), "newly added note appears after listNotes refresh")

    // Toggle done calls toggleNoteDone and refreshes
    const toggleBtn = find(root, "embed-doc-note-toggle-n-new")
    assert.ok(toggleBtn, "per-note toggle button rendered when toggleNoteDone provided")
    await toggleBtn.props.onClick()
    root = render()
    assert.deepEqual(toggled, [{ path: "notes/spec.md", noteId: "n-new" }])

    // Error surfacing: addNote failure is rendered visibly, never swallowed
    failAdd = true
    find(root, "embed-doc-note-input").props.onChange({ target: { value: "Will fail" } })
    root = render()
    await find(root, "embed-doc-note-submit").props.onClick({ preventDefault() {} })
    root = render()
    const alerts = findAll(root, (n) => n.props?.role === "alert" || n.props?.["data-testid"] === "embed-doc-notes-error")
    assert.ok(alerts.length > 0, "note error rendered visibly")
    assert.match(JSON.stringify(alerts), /Disk quota exceeded/, "error message surfaced")
  })

  it("initial doc auto-open: initialDocPath, root index/Welcome/README priority, top-level docs dir, no reopen after closeDoc", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const base = makeAdapter(calls)

    // 1) Explicit initialDocPath auto-opens once; closeDoc clears and does not re-auto-open
    const ctl1 = createAxEmbedController({ adapter: base, initialDocPath: "notes/spec.md" } as any)
    await ctl1.setTab("docs")
    assert.equal(ctl1.getState().doc?.path, "notes/spec.md", "initialDocPath auto-opened on first docs load")
    await ctl1.closeDoc()
    assert.equal(ctl1.getState().doc, null, "closeDoc clears doc without re-auto-opening")
    await ctl1.setTab("docs")
    assert.equal(ctl1.getState().doc, null, "subsequent setTab('docs') does not re-auto-open")

    // 2) Root priority: index.md > Welcome.md > README.md (case-insensitive)
    const adapterWelcome: AxDashboardAdapter = {
      ...base,
      docs: {
        ...base.docs,
        listTree: async () => [
          { name: "README.md", path: "README.md", type: "file", kind: "doc" },
          { name: "welcome.MD", path: "welcome.MD", type: "file", kind: "doc" },
        ],
        readDoc: async (p) => `# ${p}`,
      },
    }
    const ctl2 = createAxEmbedController({ adapter: adapterWelcome })
    await ctl2.setTab("docs")
    assert.equal(ctl2.getState().doc?.path, "welcome.MD", "Welcome.md wins over README.md case-insensitively")

    const adapterIndex: AxDashboardAdapter = {
      ...base,
      docs: {
        ...base.docs,
        listTree: async () => [
          { name: "Welcome.md", path: "Welcome.md", type: "file", kind: "doc" },
          { name: "INDEX.md", path: "INDEX.md", type: "file", kind: "doc" },
        ],
        readDoc: async (p) => `# ${p}`,
      },
    }
    const ctl3 = createAxEmbedController({ adapter: adapterIndex })
    await ctl3.setTab("docs")
    assert.equal(ctl3.getState().doc?.path, "INDEX.md", "index.md wins over Welcome.md")

    // 3) Root has only directories -> search direct children of top-level docs directory
    const adapterDocsDir: AxDashboardAdapter = {
      ...base,
      docs: {
        ...base.docs,
        listTree: async () => [
          { name: "notes", path: "notes", type: "directory", children: [{ name: "a.md", path: "notes/a.md", type: "file", kind: "doc" }] },
          { name: "docs", path: "docs", type: "directory", children: [{ name: "Welcome.md", path: "docs/Welcome.md", type: "file", kind: "doc" }] },
        ],
        readDoc: async (p) => `# ${p}`,
      },
    }
    const ctl4 = createAxEmbedController({ adapter: adapterDocsDir })
    await ctl4.setTab("docs")
    assert.equal(ctl4.getState().doc?.path, "docs/Welcome.md", "auto-opens docs/Welcome.md when root has only directories")
    await ctl4.closeDoc()
    assert.equal(ctl4.getState().doc, null, "closeDoc returns to FolderGrid without re-auto-opening")
  })

  it("onActiveDocChange invoked on auto-open, openDoc, closeDoc, and setTab", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    const activeChanges: Array<{ tab: string; docPath: string | null }> = []
    const base = makeAdapter(calls)
    const adapter: AxDashboardAdapter = {
      ...base,
      docs: {
        ...base.docs,
        listTree: async () => [
          { name: "Welcome.md", path: "Welcome.md", type: "file", kind: "doc" },
          { name: "notes", path: "notes", type: "directory", children: [
            { name: "spec.md", path: "notes/spec.md", type: "file", kind: "doc" },
          ] },
        ],
        readDoc: async (p) => `# ${p}`,
      },
      onActiveDocChange: (info) => {
        activeChanges.push(info)
      },
    } as AxDashboardAdapter

    const ctl = createAxEmbedController({ adapter })
    await ctl.setTab("docs")
    assert.deepEqual(activeChanges[activeChanges.length - 1], { tab: "docs", docPath: "Welcome.md" })

    await ctl.closeDoc()
    assert.deepEqual(activeChanges[activeChanges.length - 1], { tab: "docs", docPath: null })

    await ctl.setTab("work")
    assert.deepEqual(activeChanges[activeChanges.length - 1], { tab: "work", docPath: null })

    await ctl.openDoc("notes/spec.md")
    assert.deepEqual(activeChanges[activeChanges.length - 1], { tab: "docs", docPath: "notes/spec.md" })

    await ctl.setTab("docs")
    assert.deepEqual(activeChanges[activeChanges.length - 1], { tab: "docs", docPath: null })
  })

  it("3-pane layout: right side panel is sticky side-by-side sibling, collapsible, 2-tab (notes/cards), and left tree collapses on desktop", async () => {
    const calls = { prompts: [], previews: [], recorded: [] }
    let ledgerLoads = 0
    const base = makeAdapter(calls)
    const adapter: AxDashboardAdapter = {
      ...base,
      docs: {
        ...base.docs,
        listNotes: async () => [
          {
            id: "n1",
            source: "workspace",
            path: "notes/spec.md",
            quote: null,
            body: "Side panel note",
            status: "open",
            reply: null,
            createdAt: "2026-11-30T09:00:00Z",
            updatedAt: "2026-11-30T09:00:00Z",
            resolvedAt: null,
          },
        ],
        addNote: async () => {},
      },
      work: {
        loadLedger: async () => {
          ledgerLoads++
          return {
            items: [
              card({ id: "c-linked", title: "Linked spec task", status: "open", role: "minho", dueDate: "2026-12-05" }),
              card({ id: "c-other", title: "Unrelated open task", status: "open", role: "alpha", resultLinks: [] }),
              card({ id: "c-done", title: "Done task", status: "done", role: "alpha", resultLinks: [] }),
            ],
            summary: { total: 3, todoCount: 2, open: 2, waiting_human: 0, escalated_human: 0, done: 1, dropped: 0, overdue: 0 },
          }
        },
      },
    }

    const ctl = createAxEmbedController({ adapter })
    await ctl.openDoc("notes/spec.md")
    assert.ok(ledgerLoads >= 1, "lazily loads work ledger on doc open before visiting Work tab")

    const h = createTestHarness()
    const render = () => h.renderTree(<AxDashboardEmbedView state={ctl.getState()} locale="ko" controller={ctl} adapter={adapter} />)
    let root = render()

    // 1) Side panel renders as a sticky side-by-side sibling of doc body inside an md:flex-row container
    const sidePanel = find(root, "embed-doc-side-panel")
    assert.ok(sidePanel, "embed-doc-side-panel rendered by default when notes/work available")
    const sidePanelClass = String(sidePanel.props?.className ?? "")
    assert.match(sidePanelClass, /\bmd:sticky\b/, "side panel has md:sticky")
    assert.match(sidePanelClass, /\bmd:w-72\b/, "side panel has md:w-72")
    assert.match(sidePanelClass, /\blg:w-80\b/, "side panel has lg:w-80")

    // Verify side panel is a direct sibling inside a container with md:flex-row (not stacked unconditionally)
    const flexContainers = findAll(
      root,
      (n) =>
        typeof n.props?.className === "string" &&
        /\bmd:flex-row\b/.test(n.props.className) &&
        Boolean(find(n, "embed-doc-side-panel")) &&
        Boolean(find(n, "doc-markdown")),
    )
    assert.ok(flexContainers.length > 0, "doc body and side panel share an md:flex-row flex container")
    const docAndSideFlex = flexContainers[flexContainers.length - 1]
    const directChildren = Array.isArray(docAndSideFlex.props?.children)
      ? docAndSideFlex.props.children.flat().filter(Boolean)
      : [docAndSideFlex.props?.children].filter(Boolean)
    assert.ok(
      directChildren.some((c: any) => c?.props?.["data-testid"] === "embed-doc-side-panel"),
      "embed-doc-side-panel is a direct sibling inside the md:flex-row container",
    )

    // 2) Side panel toggle collapses and expands with aria-expanded
    const sideToggle = find(root, "embed-docs-side-panel-toggle")
    assert.ok(sideToggle, "embed-docs-side-panel-toggle rendered")
    assert.equal(sideToggle.props["aria-expanded"], true)
    sideToggle.props.onClick()
    root = render()
    assert.equal(find(root, "embed-doc-side-panel"), null, "side panel collapses when toggled off")
    assert.equal(find(root, "embed-docs-side-panel-toggle").props["aria-expanded"], false)
    find(root, "embed-docs-side-panel-toggle").props.onClick()
    root = render()
    assert.ok(find(root, "embed-doc-side-panel"), "side panel expands when toggled back on")
    assert.equal(find(root, "embed-docs-side-panel-toggle").props["aria-expanded"], true)

    // 3) 2-tab switching between notes and work cards
    const tablist = find(root, "embed-docs-side-tabs")
    const notesTab = find(root, "embed-docs-side-tab-notes")
    const cardsTab = find(root, "embed-docs-side-tab-cards")
    assert.ok(tablist && notesTab && cardsTab, "2-tab side panel header rendered")
    assert.equal(tablist.props.role, "tablist")
    assert.equal(notesTab.props["aria-selected"], true)
    assert.equal(cardsTab.props["aria-selected"], false)
    assert.ok(find(root, "embed-doc-notes"), "notes panel visible on notes tab")
    assert.equal(find(root, "embed-doc-cards"), null, "cards panel hidden on notes tab")

    cardsTab.props.onClick()
    root = render()
    assert.equal(find(root, "embed-docs-side-tab-notes").props["aria-selected"], false)
    assert.equal(find(root, "embed-docs-side-tab-cards").props["aria-selected"], true)
    assert.equal(find(root, "embed-doc-notes"), null, "notes panel hidden on cards tab")
    const cardsPanel = find(root, "embed-doc-cards")
    assert.ok(cardsPanel, "cards panel visible on cards tab")
    assert.ok(find(cardsPanel, "embed-doc-card-c-linked"), "linked work card displayed for notes/spec.md")
    assert.equal(find(cardsPanel, "embed-doc-card-c-other"), null, "non-linked card omitted when linked cards exist")

    // Fallback to open cards when no card links to the open doc
    await ctl.openDoc("notes/page.html")
    root = render()
    const fallbackCards = find(root, "embed-doc-cards")
    assert.ok(fallbackCards, "cards panel still visible on cards tab for page.html")
    assert.ok(find(fallbackCards, "embed-doc-card-c-other"), "open ledger cards shown as fallback when none linked")
    assert.equal(find(fallbackCards, "embed-doc-card-c-done"), null, "done cards excluded from open fallback")

    // 4) Desktop tree collapse toggle collapses and expands left tree sidebar with aria-expanded
    const treeToggle = find(root, "embed-docs-tree-toggle")
    assert.ok(treeToggle, "embed-docs-tree-toggle rendered")
    assert.equal(treeToggle.props["aria-expanded"], true)
    assert.match(String(find(root, "embed-docs-sidebar").props?.className ?? ""), /\bmd:block\b/)
    treeToggle.props.onClick()
    root = render()
    assert.equal(find(root, "embed-docs-tree-toggle").props["aria-expanded"], false)
    assert.match(String(find(root, "embed-docs-sidebar").props?.className ?? ""), /\bmd:hidden\b/)
    find(root, "embed-docs-tree-toggle").props.onClick()
    root = render()
    assert.equal(find(root, "embed-docs-tree-toggle").props["aria-expanded"], true)
    assert.match(String(find(root, "embed-docs-sidebar").props?.className ?? ""), /\bmd:block\b/)
  })
})
