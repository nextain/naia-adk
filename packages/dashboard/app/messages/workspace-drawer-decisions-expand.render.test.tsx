// WorkspaceDrawer 결재 tab click-to-expand + interrupted/inProgress separation.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nProvider } from "../i18n/provider"
import { formatDecisionTimestamp } from "../decisions/decisions-client"
import {
  classifyWorkStatus,
  loadWorkspaceDecisions,
  summarizeWorkspaceWork,
  WorkspaceDrawer,
  type WorkspaceDecisionItem,
  type WorkspaceWorkItem,
} from "./WorkspaceDrawer"

// Interactive harness (same approach as decisions-live-refresh.render.test.tsx):
// drives hooks/effects without a browser so expand toggles can be tested.
function createInteractiveHarness() {
  const stateByPath = new Map<string, Array<{ value: unknown }>>()
  const effectsByPath = new Map<string, Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>>()
  const pendingEffects: Array<() => void> = []
  const contextStack = new Map<unknown, unknown[]>()
  const R = React as any
  const internals = R.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE

  function renderTree(rootEl: any): any {
    const prevH = internals.H
    try {
      function expandNode(node: any, path: string): any {
        if (node == null || typeof node !== "object") return node
        if (Array.isArray(node)) return node.map((n, i) => expandNode(n, `${path}.${i}`))
        const t = node.type
        if (t === React.Suspense || t === React.Fragment) {
          return expandNode(node.props?.children, `${path}.frag`)
        }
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
          const effSlots = effectsByPath.get(path) ?? []
          effectsByPath.set(path, effSlots)
          let idx = 0
          let effIdx = 0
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
            useEffect(fn: () => void | (() => void), deps?: unknown[]) {
              const i = effIdx++
              const prev = effSlots[i]
              const changed =
                !prev ||
                !deps ||
                !prev.deps ||
                deps.length !== prev.deps.length ||
                deps.some((d, k) => !Object.is(d, prev.deps![k]))
              if (changed) {
                effSlots[i] = { deps, fn }
                pendingEffects.push(() => {
                  fn()
                })
              }
            },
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
            children: expandNode(children, `${path}.c`),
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

function findNode(root: any, pred: (n: any) => boolean): any {
  if (!root || typeof root !== "object") return null
  if (Array.isArray(root)) {
    for (const child of root) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }
  if (pred(root)) return root
  return findNode(root.props?.children, pred)
}

function collectText(node: any): string {
  if (node == null || typeof node === "boolean") return ""
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(collectText).join(" ")
  return collectText(node.props?.children)
}

const richDecision: WorkspaceDecisionItem = {
  id: "approval:m-expand",
  title: "배포 승인 요청",
  status: "pending",
  kind: "approval",
  detail: "짧은 요약",
  fullDetail: "전체 요청 원문\n2줄차",
  url: "https://example.com/spec",
  displayId: "MAIL-AAAAAA",
  source: "messenger:업무-요청",
  actor: "minho",
  method: "approval-code",
  createdAt: "2026-12-14T00:00:00.000Z",
  updatedAt: "2026-12-14T00:05:00.000Z",
}

const unsafeDecision: WorkspaceDecisionItem = {
  id: "approval:m-unsafe",
  title: "위험 링크 건",
  status: "pending",
  kind: "approval",
  detail: "본문",
  url: "javascript:alert(1)",
  createdAt: "2026-12-14T00:00:00.000Z",
  updatedAt: null,
}

function renderDecisions(locale: "ko" | "en", decisions: WorkspaceDecisionItem[]): string {
  return renderToStaticMarkup(
    <I18nProvider initialLocale={locale}>
      <WorkspaceDrawer tab="decisions" onTabChange={() => {}} onClose={() => {}} initialData={{ decisions }} />
    </I18nProvider>,
  )
}

function statCount(html: string, key: string): number | null {
  const m = html.match(new RegExp(`workspace-work-stat-${key}[\\s\\S]*?font-semibold [^"]*">(\\d+)<`))
  return m ? Number(m[1]) : null
}

describe("WorkspaceDrawer 결재 tab click-to-expand", () => {
  it("renders toggle buttons collapsed by default", () => {
    const html = renderDecisions("ko", [richDecision, unsafeDecision])
    assert.ok(html.includes('data-testid="workspace-decision-card-toggle-approval:m-expand"'), "toggle must render")
    assert.ok(html.includes('aria-expanded="false"'), "cards start collapsed")
    assert.ok(!html.includes("workspace-decision-card-detail-approval:m-expand"), "detail stays collapsed by default")
  })

  it("clicking the toggle expands detail with fullDetail, safe url, metadata and KST stamps", () => {
    const h = createInteractiveHarness()
    const render = () =>
      h.renderTree(
        <I18nProvider initialLocale="ko">
          <WorkspaceDrawer
            tab="decisions"
            onTabChange={() => {}}
            onClose={() => {}}
            initialData={{ decisions: [richDecision, unsafeDecision] }}
          />
        </I18nProvider>,
      )
    let tree = render()
    const toggle = findNode(tree, (n) => n.props?.["data-testid"] === "workspace-decision-card-toggle-approval:m-expand")
    assert.ok(toggle)
    assert.equal(toggle.props["aria-expanded"], false)
    toggle.props.onClick()
    tree = render()
    const toggled = findNode(tree, (n) => n.props?.["data-testid"] === "workspace-decision-card-toggle-approval:m-expand")
    assert.equal(toggled.props["aria-expanded"], true)
    const detail = findNode(tree, (n) => n.props?.["data-testid"] === "workspace-decision-card-detail-approval:m-expand")
    assert.ok(detail, "detail block must render after expand")
    const text = collectText(detail)
    assert.ok(text.includes("전체 요청 원문"), "fullDetail preferred over short detail")
    assert.ok(text.includes("https://example.com/spec"), "safe url renders")
    assert.ok(text.includes("MAIL-AAAAAA"), "displayId renders")
    assert.ok(text.includes("messenger:업무-요청"), "source renders")
    assert.ok(text.includes("minho"), "actor renders")
    const created = formatDecisionTimestamp(richDecision.createdAt)!
    const updated = formatDecisionTimestamp(richDecision.updatedAt)!
    assert.ok(text.includes(created), `created KST stamp ${created} renders`)
    assert.ok(text.includes(updated), `updated KST stamp ${updated} renders`)
    const link = findNode(detail, (n) => n.type === "a" && n.props?.href === "https://example.com/spec")
    assert.ok(link, "safe url renders as a clickable link")
  })

  it("unsafe urls never render as links in the expanded detail", () => {
    const h = createInteractiveHarness()
    const render = () =>
      h.renderTree(
        <I18nProvider initialLocale="ko">
          <WorkspaceDrawer tab="decisions" onTabChange={() => {}} onClose={() => {}} initialData={{ decisions: [unsafeDecision] }} />
        </I18nProvider>,
      )
    let tree = render()
    findNode(tree, (n) => n.props?.["data-testid"] === "workspace-decision-card-toggle-approval:m-unsafe").props.onClick()
    tree = render()
    const detail = findNode(tree, (n) => n.props?.["data-testid"] === "workspace-decision-card-detail-approval:m-unsafe")
    assert.ok(detail)
    assert.equal(findNode(detail, (n) => n.type === "a"), null, "javascript: url must not render as a link")
  })

  it("loadWorkspaceDecisions retains detail/fullDetail/url/displayId/actor/method", async () => {
    const fetchFn = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ pending: [richDecision], history: [] }),
    })) as unknown as typeof fetch
    const { items } = await loadWorkspaceDecisions(fetchFn)
    assert.equal(items.length, 1)
    assert.equal(items[0].detail, "짧은 요약")
    assert.equal(items[0].fullDetail, "전체 요청 원문\n2줄차")
    assert.equal(items[0].url, "https://example.com/spec")
    assert.equal(items[0].displayId, "MAIL-AAAAAA")
    assert.equal(items[0].actor, "minho")
    assert.equal(items[0].method, "approval-code")
  })
})

describe("WorkspaceDrawer interrupted/inProgress separation", () => {
  it("classifyWorkStatus maps interrupted to its own bucket", () => {
    assert.equal(classifyWorkStatus("interrupted"), "interrupted")
    assert.equal(classifyWorkStatus("INTERRUPTED"), "interrupted")
    assert.equal(classifyWorkStatus("in_progress"), "inProgress")
    assert.equal(classifyWorkStatus("review_pending"), "inProgress")
    assert.equal(classifyWorkStatus("waiting"), "pending")
    assert.equal(classifyWorkStatus("done"), "done")
  })

  it("summarizeWorkspaceWork never double-counts interrupted in inProgress", () => {
    const work: WorkspaceWorkItem[] = [
      { id: "w1", title: "실행 중", role: "minho", status: "in_progress" },
      { id: "w2", title: "중단됨", role: "minho", status: "interrupted" },
      { id: "w3", title: "대기", role: "jina", status: "waiting" },
      { id: "w4", title: "완료", role: "jina", status: "done" },
    ]
    const summary = summarizeWorkspaceWork(work)
    assert.equal(summary.total, 4)
    assert.equal(summary.inProgress, 1)
    assert.equal(summary.interrupted, 1)
    assert.equal(summary.pending, 1)
    assert.equal(summary.done, 1)
  })

  it("work tab stat cards show 진행중 without the 중단됨 count", () => {
    const work: WorkspaceWorkItem[] = [
      { id: "w1", title: "실행 중", role: "minho", status: "in_progress" },
      { id: "w2", title: "중단됨", role: "minho", status: "interrupted" },
      { id: "w3", title: "대기", role: "jina", status: "waiting" },
    ]
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer tab="work" onTabChange={() => {}} onClose={() => {}} initialData={{ work }} />
      </I18nProvider>,
    )
    assert.equal(statCount(html, "inProgress"), 1, "진행중 excludes interrupted")
    assert.equal(statCount(html, "interrupted"), 1, "중단됨 keeps its own count")
    assert.equal(statCount(html, "pending"), 1)
  })
})
