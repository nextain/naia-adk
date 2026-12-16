import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nProvider } from "../i18n/provider.tsx"
import DecisionsPage from "./page.tsx"
import { DecisionsDrawer } from "./DecisionsDrawer.tsx"
import { formatDecisionTimestamp, type DecisionsSnapshot } from "./decisions-client.ts"

const require = createRequire(import.meta.url)
const { SearchParamsContext } = require("next/dist/shared/lib/hooks-client-context.shared-runtime") as {
  SearchParamsContext: React.Context<URLSearchParams | null>
}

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

  async function flushEffects() {
    while (pendingEffects.length > 0) {
      const fn = pendingEffects.shift()!
      fn()
      await new Promise((r) => setTimeout(r, 0))
    }
  }

  return { renderTree, flushEffects }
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

const sampleSnapshot: DecisionsSnapshot = {
  pending: [
    {
      id: "approval:m-pending",
      decisionId: "PLAN-111111/STEP-222222",
      kind: "approval",
      status: "pending",
      title: "Deploy prod build",
      detail: "1. Title: Deploy\n4. Code: PLAN-111111 STEP-222222",
      source: "adk",
      path: "common/deploy-plan.md",
      url: "https://docs.example.test/d/dep01",
      actor: "minho",
      method: "approval-code",
      createdAt: "2026-12-14T00:00:00Z",
      updatedAt: "2026-12-14T00:00:00Z",
    },
  ],
  history: [
    {
      id: "approval:m-inv",
      decisionId: "MAIL-DEAD01",
      kind: "approval",
      status: "invalidated",
      title: "Edited approval request",
      detail: "Request was edited after posting",
      source: null,
      path: null,
      url: "https://docs.example.test/d/inv01",
      actor: "alpha",
      method: "approval-code",
      createdAt: "2026-12-14T00:00:00Z",
      updatedAt: "2026-12-14T00:05:00Z",
    },
  ],
  counts: { total: 1, approvals: 1, workWaits: 0, publish: 0 },
  warnings: [],
}

describe("DecisionsPage & DecisionsDrawer invalidated status, approval docLink, and 409 handling", () => {
  it("renders approval docLink and dedicated non-amber invalidated badge in DecisionsPage, and refreshes on 409 APPROVAL_INVALIDATED", async () => {
    let fetchCalls = 0
    let resolveCalls = 0
    const prevFetch = globalThis.fetch
    const refreshedSnapshot: DecisionsSnapshot = {
      ...sampleSnapshot,
      pending: [],
      history: [
        ...sampleSnapshot.history,
        { ...sampleSnapshot.pending[0]!, status: "invalidated" },
      ],
      counts: { total: 0, approvals: 0, workWaits: 0, publish: 0 },
    }
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const s = String(url)
      if (s.includes("/resolve")) {
        resolveCalls++
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: "APPROVAL_INVALIDATED" }),
        } as unknown as Response
      }
      fetchCalls++
      const payload = resolveCalls > 0 ? refreshedSnapshot : sampleSnapshot
      return {
        ok: true,
        status: 200,
        json: async () => payload,
      } as unknown as Response
    }) as typeof fetch

    try {
      const h = createInteractiveHarness()
      const render = () =>
        h.renderTree(
          <SearchParamsContext.Provider value={new URLSearchParams()}>
            <I18nProvider initialLocale="en">
              <DecisionsPage />
            </I18nProvider>
          </SearchParamsContext.Provider>,
        )

      let tree = render()
      await h.flushEffects()
      tree = render()
      assert.equal(fetchCalls, 1)

      // 1) Approval item in Pending shows docLink (NOT gated on kind === "work")
      const docLink = findNode(tree, (n) => n.props?.["data-testid"] === "decision-doc-link-approval:m-pending")
      assert.ok(docLink, "approval item must render decision-doc-link in DecisionsPage")
      assert.equal(docLink.props.href, "/docs?source=adk&path=common%2Fdeploy-plan.md")

      // 2) Switch to History tab -> invalidated item has Invalidated label & red badge (NEVER amber Pending!)
      const historyTab = findNode(tree, (n) => n.props?.["data-testid"] === "decisions-main-tab-history")
      assert.ok(historyTab)
      historyTab.props.onClick()
      tree = render()
      const invRow = findNode(tree, (n) => n.props?.["data-testid"] === "decision-row-approval:m-inv")
      assert.ok(invRow, "invalidated history row rendered")
      const invBadge = findNode(invRow, (n) => n.type === "span" && typeof n.props?.className === "string" && n.props.className.includes("rounded-full"))
      assert.ok(invBadge, "status badge rendered")
      assert.equal(collectText(invBadge).trim(), "Invalidated")
      assert.ok(!String(invBadge.props.className).includes("amber"), `invalidated badge must not be amber: ${invBadge.props.className}`)
      assert.ok(String(invBadge.props.className).includes("red"), `invalidated badge should be red/neutral: ${invBadge.props.className}`)
      const invDocLink = findNode(invRow, (n) => n.props?.["data-testid"] === "decision-doc-link-approval:m-inv")
      assert.ok(invDocLink, "external approval doc link rendered")
      assert.equal(invDocLink.props.href, "https://docs.example.test/d/inv01")

      // 3) Switch back to Pending and click Reject -> triggers 409 APPROVAL_INVALIDATED -> refreshes & shows clear invalidated notice
      const pendingTab = findNode(tree, (n) => n.props?.["data-testid"] === "decisions-main-tab-pending")
      pendingTab.props.onClick()
      tree = render()
      const pendingRow = findNode(tree, (n) => n.props?.["data-testid"] === "decision-row-approval:m-pending")
      const rejectBtn = findNode(pendingRow, (n) => n.type === "button" && collectText(n).trim() === "Reject")
      assert.ok(rejectBtn, "reject button rendered for pending approval")
      await rejectBtn.props.onClick()
      tree = render()

      assert.equal(resolveCalls, 1)
      assert.equal(fetchCalls, 2, "409 APPROVAL_INVALIDATED must trigger refresh()")
      const alert = findNode(tree, (n) => n.props?.role === "alert")
      assert.ok(alert, "409 APPROVAL_INVALIDATED must render an alert notice")
      assert.match(collectText(alert), /invalidated/i)
      // Stale pending item was removed by the refresh
      assert.equal(findNode(tree, (n) => n.props?.["data-testid"] === "decision-row-approval:m-pending"), null)
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it("renders prominent MM/DD HH:mm request timestamps on pending and history cards (decision-page-time-*)", async () => {
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => sampleSnapshot,
    })) as unknown as typeof fetch
    try {
      const h = createInteractiveHarness()
      const render = () =>
        h.renderTree(
          <SearchParamsContext.Provider value={new URLSearchParams()}>
            <I18nProvider initialLocale="en">
              <DecisionsPage />
            </I18nProvider>
          </SearchParamsContext.Provider>,
        )
      let tree = render()
      await h.flushEffects()
      tree = render()
      const pendingTime = findNode(tree, (n) => n.props?.["data-testid"] === "decision-page-time-approval:m-pending")
      assert.ok(pendingTime, "pending card must render decision-page-time-* in its header")
      assert.equal(collectText(pendingTime).trim(), formatDecisionTimestamp("2026-12-14T00:00:00Z"))
      const historyTab = findNode(tree, (n) => n.props?.["data-testid"] === "decisions-main-tab-history")
      assert.ok(historyTab)
      historyTab.props.onClick()
      tree = render()
      const historyTime = findNode(tree, (n) => n.props?.["data-testid"] === "decision-page-time-approval:m-inv")
      assert.ok(historyTime, "history card must render decision-page-time-* prominently, not only at the bottom")
      const historyText = collectText(historyTime).trim()
      assert.ok(historyText.includes(formatDecisionTimestamp("2026-12-14T00:00:00Z")!), `history card shows request time, got: ${historyText}`)
      assert.ok(historyText.includes(formatDecisionTimestamp("2026-12-14T00:05:00Z")!), `history card shows updated time, got: ${historyText}`)
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it("handles 409 APPROVAL_INVALIDATED in DecisionsDrawer by showing clear notice, refreshing, and notifying parent", async () => {
    let fetchCalls = 0
    let changedCalls = 0
    const refreshedSnapshot: DecisionsSnapshot = {
      pending: [],
      history: [{ ...sampleSnapshot.pending[0]!, status: "invalidated" }],
      counts: { total: 0, approvals: 0, workWaits: 0, publish: 0 },
      warnings: [],
    }
    const fetchFn = (async (url: string | URL) => {
      if (String(url).includes("/resolve")) {
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: "APPROVAL_INVALIDATED" }),
        } as unknown as Response
      }
      fetchCalls++
      return {
        ok: true,
        status: 200,
        json: async () => refreshedSnapshot,
      } as unknown as Response
    }) as typeof fetch

    const h = createInteractiveHarness()
    const render = () =>
      h.renderTree(
        <I18nProvider initialLocale="ko">
          <DecisionsDrawer
            open={true}
            onClose={() => {}}
            onChanged={() => {
              changedCalls++
            }}
            initialSnapshot={sampleSnapshot}
            fetchFn={fetchFn}
          />
        </I18nProvider>,
      )

    let tree = render()
    const rejectBtn = findNode(tree, (n) => n.props?.["data-testid"] === "decision-reject-approval:m-pending")
    assert.ok(rejectBtn)
    await rejectBtn.props.onClick()
    tree = render()

    assert.equal(fetchCalls, 1, "DecisionsDrawer must refresh after 409 APPROVAL_INVALIDATED")
    assert.equal(changedCalls, 1, "DecisionsDrawer must invoke onChanged after 409 APPROVAL_INVALIDATED")
    const alert = findNode(tree, (n) => n.props?.role === "alert")
    assert.ok(alert, "DecisionsDrawer must render invalidated notice")
    assert.match(collectText(alert), /무효화/)
    assert.equal(findNode(tree, (n) => n.props?.["data-testid"] === "decision-row-approval:m-pending"), null)

    // Sanity check SSR render stays clean
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={refreshedSnapshot} />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="decisions-drawer"'))
  })

  it("renders a single amber copy pill when approvalCode === displayId, ID pill only when different", async () => {
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => sampleSnapshot,
    })) as unknown as typeof fetch
    try {
      const h = createInteractiveHarness()
      const render = () =>
        h.renderTree(
          <SearchParamsContext.Provider value={new URLSearchParams()}>
            <I18nProvider initialLocale="en">
              <DecisionsPage />
            </I18nProvider>
          </SearchParamsContext.Provider>,
        )
      let tree = render()
      await h.flushEffects()
      tree = render()
      const pendingRow = findNode(tree, (n) => n.props?.["data-testid"] === "decision-row-approval:m-pending")
      assert.ok(pendingRow, "pending approval row rendered")
      const primary = findNode(pendingRow, (n) => n.props?.["data-testid"] === "decision-copy-code-approval:m-pending")
      assert.ok(primary, "primary amber code pill must render when approvalCode === displayId")
      assert.ok(String(primary.props.className ?? "").includes("border-amber-800/60"), "primary pill must be amber styled")
      assert.equal(
        findNode(pendingRow, (n) => n.props?.["data-testid"] === "decision-copy-id-approval:m-pending"),
        null,
        "secondary ID pill must NOT render when identical",
      )
      const historyTab = findNode(tree, (n) => n.props?.["data-testid"] === "decisions-main-tab-history")
      assert.ok(historyTab)
      historyTab.props.onClick()
      tree = render()
      const invRow = findNode(tree, (n) => n.props?.["data-testid"] === "decision-row-approval:m-inv")
      assert.ok(invRow, "invalidated history row rendered")
      const invPrimary = findNode(invRow, (n) => n.props?.["data-testid"] === "decision-copy-code-approval:m-inv")
      assert.ok(invPrimary, "history approval renders a single primary pill (code from decisionId)")
      assert.ok(String(invPrimary.props.className ?? "").includes("border-amber-800/60"), "history primary pill must be amber styled")
      assert.equal(
        findNode(invRow, (n) => n.props?.["data-testid"] === "decision-copy-id-approval:m-inv"),
        null,
        "no secondary ID pill when approvalCode === displayId",
      )
    } finally {
      globalThis.fetch = prevFetch
    }
  })
})
