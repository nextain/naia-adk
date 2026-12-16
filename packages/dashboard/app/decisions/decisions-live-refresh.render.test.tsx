import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nProvider } from "../i18n/provider.tsx"
import { DecisionsBadge } from "./DecisionsBadge.tsx"
import { DecisionsDrawer } from "./DecisionsDrawer.tsx"
import {
  WORKSPACE_DECISIONS_CHANGED_EVENT,
  formatDecisionTimestamp,
  type DecisionsSnapshot,
} from "./decisions-client.ts"

// Interactive harness (same approach as decisions-page.render.test.tsx):
// drives hooks/effects without a browser so event subscriptions can be tested.
function createInteractiveHarness() {
  const stateByPath = new Map<string, Array<{ value: unknown }>>()
  const effectsByPath = new Map<string, Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>>()
  const pendingEffects: Array<() => void> = []
  const cleanups: Array<() => void> = []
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
                  const cleanup = fn()
                  if (typeof cleanup === "function") cleanups.push(cleanup)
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

  async function flushEffects() {
    while (pendingEffects.length > 0) {
      const fn = pendingEffects.shift()!
      fn()
      await new Promise((r) => setTimeout(r, 0))
    }
  }

  function cleanup() {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      try {
        fn()
      } catch {
        // ignore cleanup errors in test harness
      }
    }
  }

  return { renderTree, flushEffects, cleanup }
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

function findAll(root: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!root || typeof root !== "object") return out
  if (Array.isArray(root)) {
    for (const child of root) findAll(child, pred, out)
    return out
  }
  if (pred(root)) out.push(root)
  findAll(root.props?.children, pred, out)
  return out
}

// Minimal window/document stubs so the cross-surface event bus works in node.
function installEventStubs() {
  const prevWindow = (globalThis as any).window
  const prevDocument = (globalThis as any).document
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  const dispatched: string[] = []
  ;(globalThis as any).window = {
    addEventListener: (type: string, fn: (...args: any[]) => void) => {
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    },
    removeEventListener: (type: string, fn: (...args: any[]) => void) => {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent: (ev: { type: string }) => {
      dispatched.push(ev.type)
      for (const fn of listeners.get(ev.type) ?? []) fn(ev)
      return true
    },
  }
  ;(globalThis as any).document = {
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  return {
    dispatched,
    restore() {
      if (prevWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = prevWindow
      if (prevDocument === undefined) delete (globalThis as any).document
      else (globalThis as any).document = prevDocument
    },
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const pendingApproval = {
  id: "approval:m-live",
  decisionId: "PLAN-111111/STEP-222222",
  kind: "approval" as const,
  status: "pending" as const,
  title: "배포 승인 요청",
  detail: "1. 제목: 배포\n4. 승인 코드:\nPLAN-111111 STEP-222222",
  source: "messenger:업무-요청",
  path: null,
  url: null,
  actor: "minho",
  method: "approval-code",
  createdAt: "2026-12-14T00:00:00.000Z",
  updatedAt: "2026-12-14T00:00:00.000Z",
}

const approvedHistory = {
  id: "approval:m-done",
  decisionId: "MAIL-839102",
  kind: "approval" as const,
  status: "approved" as const,
  title: "주간 보고서 발행 승인",
  detail: "4. 승인 코드:\nMAIL-839102",
  source: "messenger:업무-요청",
  path: null,
  url: null,
  actor: "boss",
  method: "approval-code",
  createdAt: "2026-12-14T00:00:00.000Z",
  updatedAt: "2026-12-14T00:05:00.000Z",
}

const rejectedPublishHistory = {
  id: "publish:review_abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
  decisionId: "review_abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
  kind: "publish_review" as const,
  status: "rejected" as const,
  title: "발행 반려",
  detail: "문서 반려",
  source: null,
  path: null,
  url: null,
  actor: "alpha",
  method: "publish-review",
  createdAt: "2026-12-14T01:00:00.000Z",
  updatedAt: "2026-12-14T01:10:00.000Z",
}

function snapshotOf(pending: DecisionsSnapshot["pending"], history: DecisionsSnapshot["history"]): DecisionsSnapshot {
  return {
    pending,
    history,
    counts: { total: pending.length, approvals: pending.length, workWaits: 0, publish: 0 },
    warnings: [],
  }
}

describe("DecisionsDrawer live refresh + recent history", () => {
  it("renders decisions-drawer-history with status badge, code tag and KST timestamp", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshotOf([pendingApproval], [approvedHistory, rejectedPublishHistory])} />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="decisions-drawer-history"'), "history section must render")
    assert.ok(html.includes("완료 이력 (2)"), "history header shows localized tab + count")
    assert.ok(html.includes('data-testid="decision-history-row-approval:m-done"'))
    assert.ok(html.includes("border-emerald-800/70"), "approved item shows emerald status badge")
    assert.ok(html.includes(">승인<"), "approved item shows localized status label")
    assert.ok(html.includes(">MAIL-839102</span>"), "single approval code tag renders once")
    assert.equal(html.match(/>MAIL-839102<\/span>/g)?.length ?? 0, 1, "code tag must not duplicate")
    const stamp = formatDecisionTimestamp(approvedHistory.updatedAt)!
    assert.match(stamp, /^\d{2}\/\d{2} \d{2}:\d{2}$/)
    assert.ok(html.includes(stamp), `history row shows KST timestamp ${stamp}`)
    assert.ok(html.includes("발행 반려"), "publish_review history item renders under 전체 tab")
  })

  it("keeps dec.empty in the pending block when pending is empty, history still renders", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshotOf([], [approvedHistory])} />
      </I18nProvider>,
    )
    assert.ok(html.includes("항목이 없습니다."), "empty pending block keeps dec.empty")
    assert.ok(html.includes('data-testid="decisions-drawer-history"'), "history still renders with empty pending")
  })

  it("omits the history section when snapshot.history has no review items", () => {
    const html = renderToStaticMarkup(
      <DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshotOf([pendingApproval], [])} />,
    )
    assert.ok(!html.includes('data-testid="decisions-drawer-history"'))
  })

  it("approval tab filters history to the approval kind", () => {
    const h = createInteractiveHarness()
    try {
      const render = () =>
        h.renderTree(
          <I18nProvider initialLocale="ko">
            <DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshotOf([pendingApproval], [approvedHistory, rejectedPublishHistory])} />
          </I18nProvider>,
        )
      let tree = render()
      assert.ok(findNode(tree, (n) => n.props?.["data-testid"] === "decision-history-row-publish:review_abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"))
      const tabBtn = findNode(tree, (n) => n.props?.["data-testid"] === "decisions-tab-approval")
      assert.ok(tabBtn)
      tabBtn.props.onClick()
      tree = render()
      assert.ok(findNode(tree, (n) => n.props?.["data-testid"] === "decision-history-row-approval:m-done"))
      assert.equal(
        findNode(tree, (n) => n.props?.["data-testid"] === "decision-history-row-publish:review_abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"),
        null,
        "publish_review history hidden under 승인/결재 tab",
      )
      assert.match(collectText(tree), /완료 이력\s*\(\s*1\s*\)/)
    } finally {
      h.cleanup()
    }
  })

  it("resolving dispatches WORKSPACE_DECISIONS_CHANGED_EVENT and refreshes pending + history", async () => {
    assert.equal(WORKSPACE_DECISIONS_CHANGED_EVENT, "naia:decisions-changed")
    const stubs = installEventStubs()
    const h = createInteractiveHarness()
    try {
      let changedCalls = 0
      let decisionCalls = 0
      const refreshed = snapshotOf([], [{ ...pendingApproval, status: "rejected" as const }])
      const fetchFn = (async (url: string | URL) => {
        if (String(url).includes("/resolve")) {
          return { ok: true, status: 200, json: async () => ({ item: { ...pendingApproval, status: "rejected" } }) } as unknown as Response
        }
        decisionCalls++
        return { ok: true, status: 200, json: async () => refreshed } as unknown as Response
      }) as typeof fetch
      const render = () =>
        h.renderTree(
          <I18nProvider initialLocale="ko">
            <DecisionsDrawer
              open={true}
              onClose={() => {}}
              onChanged={() => {
                changedCalls++
              }}
              initialSnapshot={snapshotOf([pendingApproval], [])}
              fetchFn={fetchFn}
            />
          </I18nProvider>,
        )
      let tree = render()
      const rejectBtn = findNode(tree, (n) => n.props?.["data-testid"] === "decision-reject-approval:m-live")
      assert.ok(rejectBtn)
      await rejectBtn.props.onClick()
      tree = render()
      assert.equal(decisionCalls, 1, "drawer refreshes after resolve")
      assert.equal(changedCalls, 1, "drawer invokes onChanged after resolve")
      assert.ok(stubs.dispatched.includes(WORKSPACE_DECISIONS_CHANGED_EVENT), "resolve broadcasts the cross-surface event")
      assert.equal(findNode(tree, (n) => n.props?.["data-testid"] === "decision-row-approval:m-live"), null, "resolved item leaves pending")
      assert.ok(findNode(tree, (n) => n.props?.["data-testid"] === "decision-history-row-approval:m-live"), "resolved item appears in history")
      assert.match(collectText(tree), /완료 이력\s*\(\s*1\s*\)/)
    } finally {
      h.cleanup()
      stubs.restore()
    }
  })

  it("external WORKSPACE_DECISIONS_CHANGED_EVENT refreshes an open DecisionsDrawer", async () => {
    const stubs = installEventStubs()
    const h = createInteractiveHarness()
    try {
      let decisionCalls = 0
      let current = snapshotOf([pendingApproval], [])
      const fetchFn = (async () => {
        decisionCalls++
        return { ok: true, status: 200, json: async () => current } as unknown as Response
      }) as typeof fetch
      const render = () =>
        h.renderTree(
          <I18nProvider initialLocale="ko">
            <DecisionsDrawer open={true} onClose={() => {}} fetchFn={fetchFn} />
          </I18nProvider>,
        )
      let tree = render()
      await h.flushEffects()
      await sleep(20)
      tree = render()
      assert.equal(decisionCalls, 1, "open drawer loads once on mount")
      assert.ok(findNode(tree, (n) => n.props?.["data-testid"] === "decision-row-approval:m-live"))
      current = snapshotOf([], [approvedHistory])
      ;(globalThis as any).window.dispatchEvent(new CustomEvent(WORKSPACE_DECISIONS_CHANGED_EVENT))
      await sleep(20)
      tree = render()
      assert.equal(decisionCalls, 2, "external event triggers refresh")
      assert.equal(findNode(tree, (n) => n.props?.["data-testid"] === "decision-row-approval:m-live"), null)
      assert.ok(findNode(tree, (n) => n.props?.["data-testid"] === "decisions-drawer-history"))
    } finally {
      h.cleanup()
      stubs.restore()
    }
  })

  it("external WORKSPACE_DECISIONS_CHANGED_EVENT refreshes DecisionsBadge count", async () => {
    const stubs = installEventStubs()
    const prevFetch = (globalThis as any).fetch
    const h = createInteractiveHarness()
    try {
      let snap = snapshotOf([pendingApproval, { ...pendingApproval, id: "approval:m-live-2" }], [])
      ;(globalThis as any).fetch = (async () => {
        return { ok: true, status: 200, json: async () => snap } as unknown as Response
      }) as typeof fetch
      const render = () =>
        h.renderTree(
          <I18nProvider initialLocale="ko">
            <DecisionsBadge />
          </I18nProvider>,
        )
      let tree = render()
      await h.flushEffects()
      await sleep(20)
      tree = render()
      assert.match(collectText(tree), /결재\/확인 2/)
      snap = snapshotOf([{ ...pendingApproval, id: "approval:m-live-2" }], [approvedHistory])
      ;(globalThis as any).window.dispatchEvent(new CustomEvent(WORKSPACE_DECISIONS_CHANGED_EVENT))
      await sleep(20)
      tree = render()
      assert.match(collectText(tree), /결재\/확인 1/, "badge count refreshes on external approval event")
    } finally {
      h.cleanup()
      if (prevFetch === undefined) delete (globalThis as any).fetch
      else (globalThis as any).fetch = prevFetch
      stubs.restore()
    }
  })

  it("MessengerView DecisionsDrawer onChanged notifies WorkspaceDrawer; event constant has one source of truth", () => {
    let dir = (globalThis as any).__dirname ?? process.cwd()
    if (typeof dir !== "string" || !existsSync(path.join(dir, "app", "messages", "MessengerView.tsx"))) {
      dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
    }
    for (let i = 0; i < 8; i++) {
      if (existsSync(path.join(dir, "app", "messages", "MessengerView.tsx"))) break
      dir = path.dirname(dir)
    }
    const viewSrc = readFileSync(path.join(dir, "app", "messages", "MessengerView.tsx"), "utf8")
    const drawerBlock = viewSrc.match(/<DecisionsDrawer[\s\S]*?\/>/)?.[0] ?? ""
    assert.ok(drawerBlock.includes("refreshDecisionsCount"), "MessengerView drawer onChanged refreshes count")
    assert.ok(drawerBlock.includes("notifyWorkspaceDecisionsChanged"), "MessengerView drawer onChanged notifies WorkspaceDrawer")
    const workspaceSrc = readFileSync(path.join(dir, "app", "messages", "WorkspaceDrawer.tsx"), "utf8")
    assert.ok(
      workspaceSrc.includes('export { WORKSPACE_DECISIONS_CHANGED_EVENT, notifyWorkspaceDecisionsChanged } from "../decisions/decisions-client'),
      "WorkspaceDrawer re-exports the single event source from decisions-client",
    )
  })
})
