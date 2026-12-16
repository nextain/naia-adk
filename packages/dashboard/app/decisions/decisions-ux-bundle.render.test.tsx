import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nProvider } from "../i18n/provider.tsx"
import { DecisionCommentForm } from "./DecisionCommentForm.tsx"
import { DecisionsDrawer } from "./DecisionsDrawer.tsx"
import { DecisionFullDetailSheet } from "./DecisionFullDetail.tsx"
import {
  displayDecisionId,
  postDecisionComment,
  withdrawDecisionItem,
  type DecisionItem,
} from "./decisions-client.ts"

const approvalItem = (over: Partial<DecisionItem> = {}): DecisionItem => ({
  id: "approval:m1",
  decisionId: "PLAN-AAAAAA/STEP-BBBBBB",
  kind: "approval",
  status: "pending",
  title: "배포 승인 요청",
  detail: "1. 제목: 배포 승인 요청\n2. 요약: 배포 확인이 필요합니다. 자세히 검토한 뒤 승인해 주세요.\n3. 문서: https://docs.example.test/d/plan01\nPLAN-AAAAAA STEP-BBBBBB",
  fullDetail: "1. 제목: 배포 승인 요청\n2. 요약: 배포 확인이 필요합니다. 자세히 검토한 뒤 승인해 주세요.\n3. 문서: https://docs.example.test/d/plan01\n4. 승인 코드: PLAN-AAAAAA STEP-BBBBBB",
  source: "messenger:업무-요청",
  path: null,
  url: "https://docs.example.test/d/plan01",
  actor: "jina",
  method: "approval-code",
  createdAt: "2026-12-14T00:00:00.000Z",
  updatedAt: "2026-12-14T00:00:00.000Z",
  ...over,
})

const snapshotOf = (pending: DecisionItem[], history: DecisionItem[] = []) => ({
  pending,
  history,
  counts: { total: pending.length, approvals: pending.length, workWaits: 0, publish: 0 },
  warnings: [],
})

describe("UX bundle section 1: approval cards show exactly one full-detail button", () => {
  it("approval card has no inline expand toggle, only the full-detail button", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshotOf([approvalItem()])} />
      </I18nProvider>,
    )
    assert.ok(!html.includes('data-testid="decision-expand-approval:m1"'), "inline expand toggle must not render for approval kind")
    assert.ok(html.includes('data-testid="decision-full-detail-button-approval:m1"'), "exactly one full-detail button must render")
  })
})

describe("UX bundle section 2: approve/reject buttons are 44px touch targets on mobile", () => {
  it("drawer approve/reject buttons carry min-h-[44px] with sm compact fallback", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshotOf([approvalItem()])} />
      </I18nProvider>,
    )
    const approve = html.match(/<button[^>]*data-testid="decision-approve-approval:m1"[^>]*>/)?.[0] ?? ""
    assert.ok(approve.includes("min-h-[44px]"), `approve button must be 44px on mobile, got: ${approve}`)
    const reject = html.match(/<button[^>]*data-testid="decision-reject-approval:m1"[^>]*>/)?.[0] ?? ""
    assert.ok(reject.includes("min-h-[44px]"), `reject button must be 44px on mobile, got: ${reject}`)
  })

  it("full-detail sheet approve/reject buttons carry min-h-[44px]", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionFullDetailSheet
          item={approvalItem()}
          approvalCode="PLAN-AAAAAA STEP-BBBBBB"
          busy={false}
          onClose={() => {}}
          onResolve={() => {}}
        />
      </I18nProvider>,
    )
    const approve = html.match(/<button[^>]*data-testid="decision-full-approve-approval:m1"[^>]*>/)?.[0] ?? ""
    assert.ok(approve.includes("min-h-[44px]"), `sheet approve must be 44px on mobile, got: ${approve}`)
  })
})

describe("UX bundle section 5: displayDecisionId plus one-tap copy", () => {
  it("computes stable ids: code as-is, pair with space, DEC/PUB fallbacks", () => {
    assert.equal(
      displayDecisionId({ id: "channel-approval:MAIL-727484", decisionId: "MAIL-727484", kind: "approval" }),
      "MAIL-727484",
    )
    assert.equal(
      displayDecisionId({ id: "approval:m1", decisionId: "PLAN-AAAAAA/STEP-BBBBBB", kind: "approval" }),
      "PLAN-AAAAAA STEP-BBBBBB",
    )
    assert.equal(
      displayDecisionId({ id: "approval:01K9ZQ8W7E6R5T4Y3U2I1O0P", decisionId: "", kind: "approval" }),
      "DEC-3U2I1O0P",
    )
    assert.equal(
      displayDecisionId({ id: "publish:review_0123456789abcdef", decisionId: "review_0123456789abcdef", kind: "publish_review" }),
      "PUB-REVIEW_0",
    )
  })

  it("card shows a single amber copy pill when approvalCode === displayId (no duplicate ID pill, no <code>)", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshotOf([approvalItem()])} />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="decision-copy-code-approval:m1"'), "primary amber code pill must render")
    assert.ok(html.includes("PLAN-AAAAAA STEP-BBBBBB"), "display id text must render")
    assert.ok(!html.includes('data-testid="decision-copy-id-approval:m1"'), "secondary ID pill must NOT render when identical")
    assert.ok(!html.includes("<code"), "redundant <code> tag must be gone")
    assert.ok(html.includes("border-amber-800/60"), "primary pill must be amber styled")
  })

  it("card renders secondary ID pill ONLY when displayId !== approvalCode", () => {
    const diff = approvalItem({ id: "approval:diff-1", decisionId: "resubmit-1211", detail: "4. 승인 코드:\nMAIL-839102", fullDetail: "4. 승인 코드:\nMAIL-839102" })
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshotOf([diff])} />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="decision-copy-code-approval:diff-1"'), "primary code pill must render")
    assert.ok(html.includes('data-testid="decision-copy-id-approval:diff-1"'), "secondary ID pill renders ONLY when different")
  })

  it("sheet shows a single amber copy pill when identical, secondary ID pill only when different", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionFullDetailSheet
          item={approvalItem()}
          approvalCode="PLAN-AAAAAA STEP-BBBBBB"
          busy={false}
          onClose={() => {}}
          onResolve={() => {}}
        />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="decision-full-copy-code-approval:m1"'), "sheet primary amber pill must render")
    assert.ok(!html.includes('data-testid="decision-full-copy-id-approval:m1"'), "sheet secondary ID pill must NOT render when identical")
    const diffItem = approvalItem({ id: "approval:diff-1", decisionId: "resubmit-1211" })
    const diffHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionFullDetailSheet
          item={diffItem}
          approvalCode="MAIL-839102"
          busy={false}
          onClose={() => {}}
          onResolve={() => {}}
        />
      </I18nProvider>,
    )
    assert.ok(diffHtml.includes('data-testid="decision-full-copy-code-approval:diff-1"'), "sheet primary code pill must render when different")
    assert.ok(diffHtml.includes('data-testid="decision-full-copy-id-approval:diff-1"'), "sheet secondary ID pill renders ONLY when different")
  })

  it("client posts comments and withdraws through the new endpoints", async () => {
    const calls: Array<{ url: string; body: unknown }> = []
    const fetchFn = (async (url: string, init?: { body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : {}
      calls.push({ url, body })
      return { ok: true, json: async () => ({ ok: true, item: approvalItem() }) }
    }) as unknown as typeof fetch
    await postDecisionComment("approval:m1", "문구 확인했습니다", { fetchFn })
    assert.equal(calls[0]?.url, "/api/portal/decisions/approval%3Am1/comment")
    assert.deepEqual(calls[0]?.body, { comment: "문구 확인했습니다" })
    await withdrawDecisionItem("approval:m1", "방향 변경", { fetchFn })
    assert.equal(calls[1]?.url, "/api/portal/decisions/approval%3Am1/withdraw")
    assert.deepEqual(calls[1]?.body, { reason: "방향 변경" })
  })
})

describe("UX bundle sections 4 and 6: comment and withdraw UI", () => {
  it("pending approval card has comment toggle and withdraw buttons; shared form carries input/submit", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshotOf([approvalItem()])} />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="decision-comment-toggle-approval:m1"'), "comment toggle must render")
    assert.ok(html.includes('data-testid="decision-withdraw-approval:m1"'), "withdraw button must render")
    const formHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionCommentForm
          inputTestId="decision-comment-input-approval:m1"
          submitTestId="decision-comment-submit-approval:m1"
          onSubmit={async () => true}
        />
      </I18nProvider>,
    )
    assert.ok(formHtml.includes('data-testid="decision-comment-input-approval:m1"'), "comment input must render")
    assert.ok(formHtml.includes('data-testid="decision-comment-submit-approval:m1"'), "comment submit must render")
  })

  it("sheet has comment and withdraw controls", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionFullDetailSheet
          item={approvalItem()}
          approvalCode="PLAN-AAAAAA STEP-BBBBBB"
          busy={false}
          onClose={() => {}}
          onResolve={() => {}}
        />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="decision-full-comment-toggle-approval:m1"'))
    assert.ok(html.includes('data-testid="decision-full-withdraw-approval:m1"'))
    const formHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionCommentForm
          inputTestId="decision-full-comment-input-approval:m1"
          submitTestId="decision-full-comment-submit-approval:m1"
          onSubmit={async () => true}
        />
      </I18nProvider>,
    )
    assert.ok(formHtml.includes('data-testid="decision-full-comment-input-approval:m1"'))
    assert.ok(formHtml.includes('data-testid="decision-full-comment-submit-approval:m1"'))
  })

  it("withdrawn sheet renders the withdrawn badge and hides action buttons", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DecisionFullDetailSheet
          item={approvalItem({ status: "withdrawn" })}
          approvalCode="PLAN-AAAAAA STEP-BBBBBB"
          busy={false}
          onClose={() => {}}
          onResolve={() => {}}
        />
      </I18nProvider>,
    )
    assert.ok(html.includes("회수됨"), "withdrawn badge must render in ko")
    assert.ok(!html.includes('data-testid="decision-full-approve-approval:m1"'), "no approve on withdrawn")
    assert.ok(!html.includes('data-testid="decision-full-withdraw-approval:m1"'), "no withdraw on withdrawn")
  })
})
