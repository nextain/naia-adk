import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DecisionsDrawer } from "./DecisionsDrawer"
import {
  DecisionFullDetailSheet,
  decisionAttachmentHref,
  decisionFullText,
  parseAttachmentLines,
} from "./DecisionFullDetail"
import { formatDecisionTimestamp, type DecisionItem, type DecisionsSnapshot } from "./decisions-client"

const LONG_BODY = [
  "1. 제목: [메일 발송] 고객 안내문 발송",
  "2. 요약: 본문 전문과 첨부 목록을 확인한 뒤 승인할 수 있어야 합니다",
  "3. 문서: https://docs.example.test/d/mail01",
  "받는 사람: customer@example.test",
  ...Array.from({ length: 60 }, (_, i) => `본문 ${i + 1}행: ` + "가나다라마바사아자차카타파하".repeat(8)),
  "첨부: 견적서.pdf, 계약서.pdf",
  "PLAN-AAAAAA STEP-BBBBBB",
].join("\n")

function mailItem(): DecisionItem {
  return {
    id: "channel-approval:MAIL-217BBD",
    decisionId: "MAIL-217BBD",
    kind: "approval",
    status: "pending",
    title: "[메일 발송] 고객 안내문 발송",
    detail: LONG_BODY.slice(0, 2000),
    fullDetail: LONG_BODY,
    attachments: [{ id: "att-mail-1", name: "안내문.pdf", mime: "application/pdf", size: 999 }],
    source: "messenger:업무-요청",
    path: null,
    url: "https://docs.example.test/d/mail01",
    actor: "alpha",
    method: "approval-code",
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
  }
}

describe("승인 전문 시트 (DecisionFullDetailSheet)", () => {
  it("첨부: 줄을 번호·전각 콜론·구분자 변형까지 목록으로 정리한다", () => {
    assert.deepEqual(parseAttachmentLines("첨부: 견적서.pdf, 계약서.pdf"), ["견적서.pdf", "계약서.pdf"])
    assert.deepEqual(parseAttachmentLines("3. 첨부： 안내문.pdf；견적서.pdf"), ["안내문.pdf", "견적서.pdf"])
    assert.deepEqual(parseAttachmentLines("본문만 있음"), [])
    assert.deepEqual(parseAttachmentLines("첨부 파일은 별도 전달"), [])
  })

  it("fullDetail이 있으면 전문을, 없으면 목록 detail을 쓴다", () => {
    const item = mailItem()
    assert.equal(decisionFullText(item), LONG_BODY)
    assert.equal(decisionFullText({ ...item, fullDetail: null }), item.detail)
    assert.equal(decisionFullText({ ...item, fullDetail: "  ", detail: null }), "")
  })

  it("시트에 잘리지 않은 전문·첨부 목록·첨부 열기 링크·승인/거절·코드 복사가 있다", () => {
    assert.ok(LONG_BODY.length > 2000, "fixture must exceed the list truncation cap")
    const item = mailItem()
    const html = renderToStaticMarkup(
      <DecisionFullDetailSheet item={item} approvalCode="MAIL-217BBD" busy={false} onClose={() => {}} onResolve={() => {}} />,
    )
    assert.ok(html.includes('data-testid="decision-full-sheet-channel-approval:MAIL-217BBD"'))
    assert.ok(html.includes('data-testid="decision-full-text-channel-approval:MAIL-217BBD"'))
    assert.ok(html.includes("whitespace-pre-wrap"), "full text must preserve whitespace")
    // 잘리지 않은 뒷부분(첨부 줄 + 마지막 본문)이 그대로 있어야 한다.
    assert.ok(html.includes("첨부: 견적서.pdf, 계약서.pdf"))
    assert.ok(html.includes("본문 60행:"))
    assert.ok(html.includes('data-testid="decision-full-attachments-channel-approval:MAIL-217BBD"'))
    assert.ok(html.includes("견적서.pdf"))
    assert.ok(html.includes('data-testid="decision-attachment-att-mail-1"'))
    assert.ok(html.includes(decisionAttachmentHref("att-mail-1")))
    assert.ok(html.includes("/api/portal/messenger/attachments/att-mail-1"))
    assert.ok(html.includes('data-testid="decision-full-approve-channel-approval:MAIL-217BBD"'))
    assert.ok(html.includes('data-testid="decision-full-reject-channel-approval:MAIL-217BBD"'))
    assert.ok(html.includes('data-testid="decision-full-copy-code-channel-approval:MAIL-217BBD"'))
    assert.ok(!html.includes('data-testid="decision-full-copy-id-channel-approval:MAIL-217BBD"'), "identical code/displayId must render exactly 1 pill")
    assert.ok(!html.includes("<code"), "no redundant <code> tag in sheet")
    assert.ok(html.includes("MAIL-217BBD"))
    assert.ok(html.includes('data-testid="decision-full-close-channel-approval:MAIL-217BBD"'))
    assert.ok(html.includes("요청 전문"))
    // 휴대폰 전체 화면 + PC 중앙 모달.
    assert.ok(html.includes("fixed inset-0"))
    assert.ok(html.includes("sm:max-w-2xl"))
    assert.ok(html.includes("sm:rounded-2xl"))
  })

  it("전문 시트 상단에 요청 시각(decision-full-detail-time)이 뚜렷이 보인다", () => {
    const item = mailItem()
    const html = renderToStaticMarkup(
      <DecisionFullDetailSheet item={item} approvalCode="MAIL-217BBD" busy={false} onClose={() => {}} onResolve={() => {}} />,
    )
    const expected = formatDecisionTimestamp("2026-12-10T00:00:00.000Z")!
    assert.ok(html.includes('data-testid="decision-full-detail-time"'), "full detail sheet must render decision-full-detail-time")
    assert.ok(html.includes(expected), `full detail sheet must show formatted request time ${expected}`)
    assert.ok(html.includes("tabular-nums"), "full detail timestamp must use tabular-nums")
  })

  it("서랍 승인 행은 detail 길이에 관계없이 전문 보기 버튼을 항상 보인다", () => {
    const short: DecisionItem = {
      id: "approval:short-1",
      decisionId: "PLAN-AAAAAA/STEP-BBBBBB",
      kind: "approval",
      status: "pending",
      title: "짧은 승인",
      detail: "짧음",
      fullDetail: "짧음",
      attachments: null,
      source: "messenger:업무-요청",
      path: null,
      url: null,
      actor: "boss",
      method: "approval-code",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    }
    const snapshot: DecisionsSnapshot = {
      pending: [short],
      history: [],
      counts: { total: 1, approvals: 1, workWaits: 0, publish: 0 },
      warnings: [],
    }
    const html = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshot} />)
    assert.ok(html.includes('data-testid="decision-full-detail-button-approval:short-1"'), "short approval must still show the full-detail button")
    assert.ok(html.includes("전문 보기"))
    assert.ok(!html.includes('data-testid="decision-full-sheet-approval:short-1"'), "sheet starts closed")
  })
})
