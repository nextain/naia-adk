import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ApprovalCodeConfirm } from "./ApprovalCodeConfirm"
import { DecisionFullDetailSheet } from "./DecisionFullDetail"
import type { DecisionItem } from "./decisions-client"

const item: DecisionItem = {
  id: "approval:m1",
  decisionId: "PLAN-AAAAAA/STEP-BBBBBB",
  kind: "approval",
  status: "pending",
  title: "새 문서 발행",
  detail: "PLAN-AAAAAA STEP-BBBBBB",
  source: "messenger:업무-요청",
  path: null,
  url: null,
  actor: "boss",
  method: "approval-code",
  createdAt: "2026-11-27T00:00:00.000Z",
  updatedAt: "2026-11-27T00:00:00.000Z",
}

describe("결재 보관함 승인 코드 확인", () => {
  it("확인 칸은 빈 입력으로 시작하고 '승인 확정'은 꺼져 있다", () => {
    const html = renderToStaticMarkup(
      <ApprovalCodeConfirm expectedCode="PLAN-AAAAAA STEP-BBBBBB" busy={false} testIdPrefix="x" onConfirm={() => {}} onCancel={() => {}} />,
    )
    assert.match(html, /data-testid="x-confirm-input"/)
    assert.doesNotMatch(html, /value="PLAN/)
    assert.match(html, /<button[^>]*data-testid="x-confirm-submit"[^>]*disabled/)
  })

  it("전문 시트의 승인 버튼은 확인 칸을 열기만 한다(처음엔 칸 없음, 바로 승인 호출 없음)", () => {
    let calls = 0
    const html = renderToStaticMarkup(
      <DecisionFullDetailSheet item={item} approvalCode="PLAN-AAAAAA STEP-BBBBBB" busy={false} onClose={() => {}} onResolve={() => void calls++} />,
    )
    assert.match(html, /data-testid="decision-full-approve-approval:m1"/)
    assert.doesNotMatch(html, /confirm-input/)
    assert.equal(calls, 0)
  })
})
