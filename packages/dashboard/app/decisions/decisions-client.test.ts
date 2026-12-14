import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  decisionDocHref,
  decisionHref,
  decisionStatusBadgeClass,
  isApprovalInvalidatedError,
  resolveDecisionItem,
  type DecisionItem,
  type DecisionStatus,
} from "./decisions-client.ts"

const item = (over: Partial<DecisionItem> & { id: string; kind: DecisionItem["kind"] }): DecisionItem => ({
  decisionId: over.id,
  status: "pending",
  title: over.id,
  detail: null,
  source: null,
  path: null,
  url: null,
  actor: null,
  method: null,
  createdAt: null,
  updatedAt: null,
  ...over,
})

describe("decisions-client (pure helpers)", () => {
  it("decisionDocHref resolves internal docs, relative paths, safe http(s) URLs, and rejects unsafe URLs", () => {
    assert.deepEqual(
      decisionDocHref(item({ id: "work:helper:w1", kind: "work", source: "adk", path: "common/spec.md", url: "https://example.test/ignored" })),
      { href: "/docs?source=adk&path=common%2Fspec.md", external: false },
    )
    assert.deepEqual(
      decisionDocHref(item({ id: "work:helper:w2", kind: "work", url: "/docs?source=adk&path=a.md" })),
      { href: "/docs?source=adk&path=a.md", external: false },
    )
    assert.deepEqual(
      decisionDocHref(item({ id: "work:helper:w3", kind: "work", url: "https://example.test/report" })),
      { href: "https://example.test/report", external: true },
    )
    assert.equal(
      decisionDocHref(item({ id: "work:helper:w4", kind: "work", url: "//evil.example.test/phish" })),
      null,
    )
    assert.equal(
      decisionDocHref(item({ id: "work:helper:w5", kind: "work", url: "javascript:alert(1)" })),
      null,
    )
    assert.equal(
      decisionDocHref(item({ id: "work:helper:w6", kind: "work" })),
      null,
    )
  })

})

describe("resolveDecisionItem approval code", () => {
  const item = { id: "approval:m1", kind: "approval", status: "approved" }
  const capture = () => {
    const calls: { url: string; body: any }[] = []
    const fetchFn = (async (url: string, init: any) => {
      calls.push({ url, body: JSON.parse(init.body) })
      return { ok: true, status: 200, json: async () => ({ item }) }
    }) as unknown as typeof fetch
    return { calls, fetchFn }
  }
  it("sends the typed code with approve and omits it for reject", async () => {
    const a = capture()
    await resolveDecisionItem("approval:m1", "approve", { code: "PLAN-AAAAAA STEP-BBBBBB", fetchFn: a.fetchFn })
    assert.deepEqual(a.calls[0]!.body, { action: "approve", code: "PLAN-AAAAAA STEP-BBBBBB" })
    const r = capture()
    await resolveDecisionItem("approval:m1", "reject", { fetchFn: r.fetchFn })
    assert.deepEqual(r.calls[0]!.body, { action: "reject" })
  })

  it("recognizes 409 APPROVAL_INVALIDATED and maps invalidated status to non-amber badge classes", async () => {
    const invalidatedStatus: DecisionStatus = "invalidated"
    const badge = decisionStatusBadgeClass(invalidatedStatus)
    assert.ok(badge.includes("red") || badge.includes("neutral"), `expected red/neutral badge, got: ${badge}`)
    assert.ok(!badge.includes("amber"), `invalidated badge must never be amber, got: ${badge}`)
    assert.ok(!decisionStatusBadgeClass("expired").includes("amber"))

    const fetch409 = (async () => ({
      ok: false,
      status: 409,
      json: async () => ({ error: "APPROVAL_INVALIDATED" }),
    })) as unknown as typeof fetch
    const res = await resolveDecisionItem("approval:m1", "approve", { code: "PLAN-1", fetchFn: fetch409 })
    assert.equal(res.ok, false)
    assert.equal(isApprovalInvalidatedError(res), true)
    assert.equal(isApprovalInvalidatedError({ status: 409, code: "APPROVAL_INVALIDATED", error: "invalidated" }), true)
    assert.equal(isApprovalInvalidatedError({ status: 409, error: "OTHER_CONFLICT" }), false)
    assert.equal(isApprovalInvalidatedError({ status: 400, error: "APPROVAL_INVALIDATED" }), false)
  })
})
