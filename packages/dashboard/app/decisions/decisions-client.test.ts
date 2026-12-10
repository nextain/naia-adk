import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  countsOf,
  decisionDocHref,
  decisionHref,
  groupDecisionsByKind,
  resolveDecisionItem,
  workCardHref,
  workDecisionId,
  type DecisionItem,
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
  it("countsOf tallies kinds and total", () => {
    const counts = countsOf([
      item({ id: "a1", kind: "approval" }),
      item({ id: "n1", kind: "note" }),
      item({ id: "w1", kind: "work" }),
      item({ id: "p1", kind: "publish" }),
    ])
    assert.deepEqual(counts, { total: 4, approvals: 1, notes: 1, workWaits: 1, publish: 1 })
    assert.deepEqual(countsOf([]), { total: 0, approvals: 0, notes: 0, workWaits: 0, publish: 0 })
  })

  it("groupDecisionsByKind buckets every kind", () => {
    const groups = groupDecisionsByKind([
      item({ id: "a1", kind: "approval" }),
      item({ id: "n1", kind: "note" }),
    ])
    assert.equal(groups.approval.length, 1)
    assert.equal(groups.note.length, 1)
    assert.equal(groups.work.length, 0)
    assert.equal(groups.publish.length, 0)
  })

  it("decisionHref links notes to /docs and work waits to individual work card deep links", () => {
    assert.equal(
      decisionHref(item({ id: "note:1", kind: "note", source: "adk", path: "a.md" })),
      "/docs?source=adk&path=a.md",
    )
    assert.equal(decisionHref(item({ id: "note:1", kind: "note" })), null)
    assert.equal(
      decisionHref(item({ id: "work:helper:w1", decisionId: "helper:w1", kind: "work" })),
      "/work?tab=detail&role=helper&card=w1",
    )
    assert.equal(
      decisionHref(item({ id: "work:malformed", decisionId: "malformed", kind: "work" })),
      "/work",
    )
    assert.equal(decisionHref(item({ id: "approval:1", kind: "approval" })), null)
  })

  it("workCardHref parses work:<role>:<cardId> or decisionId <role>:<cardId> with /work fallback", () => {
    assert.equal(
      workCardHref(item({ id: "work:helper:card-1", decisionId: "helper:card-1", kind: "work" })),
      "/work?tab=detail&role=helper&card=card-1",
    )
    assert.equal(
      workCardHref(item({ id: "custom-id", decisionId: "alpha:card 2", kind: "work" })),
      "/work?tab=detail&role=alpha&card=card%202",
    )
    assert.equal(
      workCardHref(item({ id: "work:onlyrole", decisionId: "onlyrole", kind: "work" })),
      "/work",
    )
  })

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

  it("workDecisionId builds the namespaced work item id", () => {
    assert.equal(workDecisionId("helper", "w1"), "work:helper:w1")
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
})
