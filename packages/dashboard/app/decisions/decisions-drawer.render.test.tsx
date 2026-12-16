import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DecisionsBadge } from "./DecisionsBadge"
import { DecisionsDrawer, extractDecisionApprovalCode } from "./DecisionsDrawer"
import { formatDecisionTimestamp, type DecisionsSnapshot } from "./decisions-client"

const snapshot: DecisionsSnapshot = {
  pending: [
    {
      id: "approval:m1",
      decisionId: "PLAN-AAAAAA/STEP-BBBBBB",
      kind: "approval",
      status: "pending",
      title: "새 문서 발행",
      detail: "PLAN-AAAAAA STEP-BBBBBB · 업무-요청",
      source: "messenger:업무-요청",
      path: null,
      url: null,
      actor: "boss",
      method: "approval-code",
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z",
    },
    {
      id: "work:helper:w1",
      decisionId: "helper:w1",
      kind: "work",
      status: "pending",
      title: "사람 확인 필요",
      detail: "검토 바람",
      source: null,
      path: null,
      url: null,
      actor: "w1",
      method: "work-wait",
      createdAt: null,
      updatedAt: null,
    },
  ],
  history: [],
  counts: { total: 2, approvals: 1, workWaits: 1, publish: 0 },
  warnings: [],
}

describe("단일 앰버 결재/확인 배지 + 오른쪽 퀵 서랍", () => {
  it("배지가 카운트와 함께 그려지고 닫힘 상태의 서랍은 DOM에 없다", () => {
    const html = renderToStaticMarkup(<DecisionsBadge initialCount={3} />)
    assert.ok(html.includes('data-testid="decisions-badge"'))
    assert.ok(html.includes("결재/확인 3"))
    assert.ok(html.includes("bg-amber-600"))
    assert.ok(!html.includes('data-testid="decisions-drawer"'))
  })

  it("0건이거나 알 수 없으면(null) 배지를 숨긴다", () => {
    const zero = renderToStaticMarkup(<DecisionsBadge initialCount={0} />)
    assert.ok(!zero.includes('data-testid="decisions-badge"'))
    assert.ok(!zero.includes("결재/확인 0"))

    const hidden = renderToStaticMarkup(<DecisionsBadge />)
    assert.ok(!hidden.includes('data-testid="decisions-badge"'))
  })

  it("서랍이 단일 승인 목록(탭 2개: 전체·승인/결재)으로 그려지고 work 항목은 숨긴다", () => {
    const html = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshot} />)
    assert.ok(html.includes('data-testid="decisions-drawer"'))
    assert.ok(html.includes('data-testid="decisions-tab-all"'))
    assert.ok(html.includes('data-testid="decisions-tab-approval"'))
    assert.ok(!html.includes('data-testid="decisions-tab-work"'), "work tab removed")
    // P2-1: 헤더·탭 카운트는 리뷰 대상(approval/publish/publish_review)만 집계한다.
    assert.ok(html.includes("전체 (1)"), `single approvals list shows filtered total, got: ${html.slice(0, 400)}`)
    assert.ok(html.includes("새 문서 발행"))
    assert.ok(!html.includes("사람 확인 필요"), "work item hidden from drawer")
    assert.ok(html.includes('data-testid="decision-approve-approval:m1"'))
    assert.ok(html.includes('data-testid="decision-reject-approval:m1"'))
    assert.ok(!html.includes('data-testid="decision-ack-work:helper:w1"'), "work ack hidden")
    assert.ok(html.includes('href="/decisions"'))
    assert.ok(html.includes("전체 페이지 열기"))
    assert.ok(!html.includes("/work?tab=detail"), "no work deep links in single approvals list")
  })

  it("P2-1: work 대기만 있는 스냅샷이면 서랍 목록이 비어 있고 승인 탭에도 행이 없다", () => {
    const workOnly: DecisionsSnapshot = {
      pending: [{
          id: "work:helper:w1",
          decisionId: "helper:w1",
          kind: "work",
          status: "pending",
          title: "사람 확인 필요",
          detail: "검토 바람",
          source: null,
          path: null,
          url: null,
          actor: "w1",
          method: "work-wait",
          createdAt: null,
          updatedAt: null,
      }],
      history: [],
      counts: { total: 1, approvals: 0, workWaits: 1, publish: 0 },
      warnings: [],
    }
    const html = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={workOnly} />)
    assert.ok(html.includes("전체 (0)"), "filtered total is 0 when only work remains")
    assert.ok(!html.includes("사람 확인 필요"))
  })

  it("닫힌 서랍은 그려지지 않는다", () => {
    const html = renderToStaticMarkup(<DecisionsDrawer open={false} onClose={() => {}} initialSnapshot={snapshot} />)
    assert.equal(html, "")
  })

  it("게시 확인 항목은 일반 결재 버튼 없이 문서 딥링크만 보인다", () => {
    const publishSnapshot: DecisionsSnapshot = {
      pending: [
        {
          id: "publish:review_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          decisionId: "review_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          kind: "publish_review",
          status: "pending",
          title: "게시 확인: 시험 원고",
          detail: "대상 site-alpha.example · 판 rev_abc",
          source: "publish",
          path: "source:adk/article/draft.md",
          url: "/docs?tab=common&source=adk&path=article%2Fdraft.md&publishReview=review_abc&publishRevision=rev_abc",
          actor: "writer",
          method: "publish_review",
          createdAt: "2026-11-27T00:00:00.000Z",
          updatedAt: "2026-11-27T00:00:00.000Z",
        },
      ],
      history: [],
      counts: { total: 1, approvals: 0, workWaits: 0, publish: 1 },
      warnings: [],
    }
    const html = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={publishSnapshot} />)
    // 딥링크는 /docs?publishReview=… 로 그대로 열린다.
    assert.ok(html.includes("publishReview=review_abc"))
    // 일반 결재(승인·거절·확인) 버튼은 절대 없다.
    assert.ok(!html.includes("decision-ack-publish:"))
    assert.ok(!html.includes("decision-approve-publish:"))
    assert.ok(!html.includes("decision-reject-publish:"))
  })

  it("승인 항목에 문서 링크와 긴/여러 줄 본문 전문 보기 토글을 노출한다", () => {
    const approvalDocSnapshot: DecisionsSnapshot = {
      pending: [
        {
          id: "channel-approval:MAIL-217BBD",
          decisionId: "MAIL-217BBD",
          kind: "approval",
          status: "pending",
          title: "[메일 발송] 고객 안내문 발송",
          detail: "1. 제목: [메일 발송] 고객 안내문 발송\n2. 요약: 본문 전체를 확인한 뒤 승인할 수 있어야 합니다.\n3. 문서: https://docs.example.test/d/mail01",
          source: "messenger:업무-요청",
          path: null,
          url: "https://docs.example.test/d/mail01",
          actor: "alpha",
          method: "approval-code",
          createdAt: "2026-12-06T00:00:00.000Z",
          updatedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
      history: [],
      counts: { total: 1, approvals: 1, workWaits: 0, publish: 0 },
      warnings: [],
    }
    const html = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={approvalDocSnapshot} />)
    assert.ok(html.includes('data-testid="decision-doc-link-channel-approval:MAIL-217BBD"'), "approval doc link must render")
    assert.ok(html.includes('href="https://docs.example.test/d/mail01"'), "approval doc href must match")
    assert.ok(!html.includes('data-testid="decision-expand-channel-approval:MAIL-217BBD"'), "approval cards show a single full-detail button, no inline expand toggle")
    assert.ok(html.includes('data-testid="decision-full-detail-button-channel-approval:MAIL-217BBD"'), "full-detail button must render")
    assert.ok(html.includes("전문 보기"), "Korean full-detail label must render")
    assert.ok(html.includes("whitespace-pre-wrap"), "multiline detail must preserve whitespace")
    assert.ok(html.includes('data-testid="decision-approve-channel-approval:MAIL-217BBD"'))
  })

  it("승인 항목(channel-approval: 및 본문 코드)에 승인 코드 원클릭 복사 버튼을 렌더링하고 work에는 렌더링하지 않는다", () => {
    const codeSnapshot: DecisionsSnapshot = {
      pending: [
        {
          id: "channel-approval:DEV-AIEAS-PR190",
          decisionId: "DEV-AIEAS-PR190",
          kind: "approval",
          status: "pending",
          title: "PR190 배포 승인",
          detail: "운영 반영 요청",
          source: "messenger:업무-요청",
          path: null,
          url: null,
          actor: "alpha",
          method: "approval-code",
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
        },
        {
          id: "approval:body-1",
          decisionId: "DEPLOY-2026-01",
          kind: "approval",
          status: "pending",
          title: "배포 승인 요청",
          detail: "코드 DEPLOY-2026-01 확인 부탁드립니다",
          source: "messenger:업무-요청",
          path: null,
          url: null,
          actor: "boss",
          method: "approval-code",
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
        },
        {
          id: "work:helper:w2",
          decisionId: "helper:w2",
          kind: "work",
          status: "pending",
          title: "작업 대기",
          detail: "검토 필요",
          source: null,
          path: null,
          url: null,
          actor: "helper",
          method: "work-wait",
          createdAt: null,
          updatedAt: null,
        },
      ],
      history: [],
      counts: { total: 4, approvals: 2, workWaits: 1, publish: 0 },
      warnings: [],
    }

    assert.equal(extractDecisionApprovalCode(codeSnapshot.pending[0]!), "DEV-AIEAS-PR190")
    assert.equal(extractDecisionApprovalCode(codeSnapshot.pending[1]!), "DEPLOY-2026-01")
    assert.equal(extractDecisionApprovalCode(codeSnapshot.pending[2]!), null)

    const html = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={codeSnapshot} />)
    assert.ok(html.includes('data-testid="decision-copy-code-channel-approval:DEV-AIEAS-PR190"'), "channel-approval copy button must render")
    assert.ok(html.includes("DEV-AIEAS-PR190"), "channel-approval code text must render")
    assert.ok(html.includes('data-testid="decision-copy-code-approval:body-1"'), "body-extracted approval copy button must render")
    assert.ok(html.includes("DEPLOY-2026-01"), "body-extracted code text must render")
    assert.ok(!html.includes('data-testid="decision-copy-code-work:helper:w2"'), "work item must not render copy button")
  })

  it("단일 코드 approval:<messageId> 및 PLAN/STEP decisionId에서도 코드 배지와 복사 버튼을 렌더링한다", () => {
    const unifiedSnapshot: DecisionsSnapshot = {
      pending: [
        {
          id: "approval:m-single-1",
          decisionId: "MAIL-B8FBD3",
          kind: "approval",
          status: "pending",
          title: "[DEV-PR190 배포] 고객 안내문",
          detail: "1. 제목: [DEV-PR190 배포] 고객 안내문\n2. 요약: [DEV-PR190 배포] 반영 후 발송 승인 요청\n3. 문서: https://docs.example.test/d/mail01\n4. 승인 코드: MAIL-B8FBD3",
          source: "messenger:업무-요청",
          path: null,
          url: "https://docs.example.test/d/mail01",
          actor: "minho",
          method: "approval-code",
          createdAt: "2026-12-08T00:00:00.000Z",
          updatedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          id: "approval:m-pair-1",
          decisionId: "PLAN-AAAAAA/STEP-BBBBBB",
          kind: "approval",
          status: "pending",
          title: "[배포] 운영 반영",
          detail: "1. 제목: [배포] 운영 반영\n2. 요약: 배포 확인\n3. 문서: https://docs.example.test/d/plan01\nPLAN-AAAAAA STEP-BBBBBB",
          source: "messenger:업무-요청",
          path: null,
          url: "https://docs.example.test/d/plan01",
          actor: "minho",
          method: "approval-code",
          createdAt: "2026-12-08T00:00:00.000Z",
          updatedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      history: [],
      counts: { total: 2, approvals: 2, workWaits: 0, publish: 0 },
      warnings: [],
    }
    assert.equal(extractDecisionApprovalCode(unifiedSnapshot.pending[0]!), "MAIL-B8FBD3")
    assert.equal(extractDecisionApprovalCode(unifiedSnapshot.pending[1]!), "PLAN-AAAAAA STEP-BBBBBB")
    const html = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={unifiedSnapshot} />)
    assert.ok(html.includes('data-testid="decision-copy-code-approval:m-single-1"'))
    assert.ok(html.includes(">MAIL-B8FBD3</span>"), "single-code amber pill must render MAIL-B8FBD3, not DEV-PR190")
    assert.ok(!html.includes('data-testid="decision-copy-id-approval:m-single-1"'), "same code/displayId must render exactly 1 pill, no secondary ID pill")
    assert.ok(!html.includes(">DEV-PR190</span>"), "incidental title/summary token must not shadow decisionId")
    assert.ok(!html.includes("MAIL-B8FBD3/"))
    assert.ok(html.includes('data-testid="decision-copy-code-approval:m-pair-1"'))
    assert.ok(!html.includes('data-testid="decision-copy-id-approval:m-pair-1"'), "pair with same code/displayId must render exactly 1 pill")
    assert.ok(html.includes(">PLAN-AAAAAA STEP-BBBBBB</span>"), "pair pill must render full PLAN/STEP pair, not truncated PLAN-AAAAAA")
    assert.ok(!html.includes("<code"), "redundant non-clickable <code> tag must be gone")
  })

  it("every approval card header shows a prominent unclipped MM/DD HH:mm request timestamp", () => {
    const html = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={snapshot} />)
    const expected = formatDecisionTimestamp("2026-11-27T00:00:00.000Z")!
    assert.match(expected, /^\d{2}\/\d{2} \d{2}:\d{2}$/)
    assert.ok(html.includes('data-testid="decision-time-approval:m1"'), "pending approval card must render decision-time-*")
    assert.ok(html.includes(expected), `pending card must show formatted request time ${expected}`)
    assert.ok(html.includes("tabular-nums"), "timestamp must use tabular-nums")
    assert.ok(html.includes("shrink-0"), "timestamp must stay unclipped (shrink-0)")
  })

  it("updated history items show both request time and updated time", () => {
    const historySnapshot: DecisionsSnapshot = {
      pending: [
        {
          id: "approval:m-upd",
          decisionId: "MAIL-AAAAAA",
          kind: "approval",
          status: "rejected",
          title: "수정 후 거절",
          detail: "사유",
          source: null,
          path: null,
          url: null,
          actor: "boss",
          method: "approval-code",
          createdAt: "2026-12-14T00:00:00.000Z",
          updatedAt: "2026-12-14T00:05:00.000Z",
        },
      ],
      history: [],
      counts: { total: 1, approvals: 1, workWaits: 0, publish: 0 },
      warnings: [],
    }
    const html = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={historySnapshot} />)
    assert.ok(html.includes('data-testid="decision-time-approval:m-upd"'))
    assert.ok(html.includes(formatDecisionTimestamp("2026-12-14T00:00:00.000Z")!))
    assert.ok(html.includes('data-testid="decision-time-updated-approval:m-upd"'))
    assert.ok(html.includes(formatDecisionTimestamp("2026-12-14T00:05:00.000Z")!))
  })

  it("extractDecisionApprovalCode surfaces the section-4 code, never superseded 2.요약 codes", () => {
    const resubmit = {
      id: "approval:resubmit",
      decisionId: "resubmit-1211",
      kind: "approval" as const,
      status: "pending" as const,
      title: "[메일 발송] 고객 안내문 재상정",
      detail: [
        "1. 제목: [메일 발송] 고객 안내문 재상정",
        "2. 요약: 앞 코드 `MAIL-727484`, `MAIL-618290`는 쓰지 않습니다. 문구 수정본으로 재상정합니다.",
        "3. 문서: https://docs.example.test/d/mail-v3",
        "4. 승인 코드:",
        "이 채널에 아래 한 줄만 적어 주세요.",
        "MAIL-839102",
      ].join("\n"),
      source: "messenger:업무-요청",
      path: null,
      url: null,
      actor: "alpha",
      method: "approval-code",
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
    }
    assert.equal(extractDecisionApprovalCode(resubmit), "MAIL-839102")

    const emptySection = {
      ...resubmit,
      id: "approval:empty",
      detail: "1. 제목: t\n2. 요약: 앞 코드 MAIL-111111은 폐기\n4. 승인 코드:",
      title: "[MAIL-111111 재상정]",
    }
    assert.equal(extractDecisionApprovalCode(emptySection), null)

    const html = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={{
      pending: [resubmit],
      history: [],
      counts: { total: 1, approvals: 1, workWaits: 0, publish: 0 },
      warnings: [],
    }} />)
    assert.ok(html.includes('data-testid="decision-copy-code-approval:resubmit"'), "active code copy button must render")
    const copyButtons = html.match(/data-testid="decision-copy-code-/g) ?? []
    assert.equal(copyButtons.length, 1, "exactly one approval copy button must render")
    assert.ok(html.includes(">MAIL-839102</span>"), "active section-4 code must render in copy button")
  })

  it("single amber copy pill when approvalCode === displayId; secondary ID pill ONLY when they differ", () => {
    const same: DecisionsSnapshot = {
      pending: [
        {
          id: "channel-approval:MAIL-AAAAAA",
          decisionId: "MAIL-AAAAAA",
          kind: "approval",
          status: "pending",
          title: "같은 코드",
          detail: "4. 승인 코드: MAIL-AAAAAA",
          source: "messenger:업무-요청",
          path: null,
          url: null,
          actor: "boss",
          method: "approval-code",
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
        },
      ],
      history: [],
      counts: { total: 1, approvals: 1, workWaits: 0, publish: 0 },
      warnings: [],
    }
    const sameHtml = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={same} />)
    assert.ok(sameHtml.includes('data-testid="decision-copy-code-channel-approval:MAIL-AAAAAA"'), "primary amber pill must render")
    assert.ok(!sameHtml.includes('data-testid="decision-copy-id-channel-approval:MAIL-AAAAAA"'), "secondary ID pill must NOT render when identical")
    assert.ok(!sameHtml.includes("<code"), "no redundant <code> tag")
    assert.ok(sameHtml.includes("border-amber-800/60"), "primary pill must be amber styled")
    assert.ok(sameHtml.includes('<span className="font-mono">') || sameHtml.includes('class="font-mono"'), "primary pill code must be mono")

    const different: DecisionsSnapshot = {
      pending: [
        {
          id: "approval:diff-1",
          decisionId: "resubmit-1211",
          kind: "approval",
          status: "pending",
          title: "다른 코드",
          detail: "4. 승인 코드:\nMAIL-839102",
          source: "messenger:업무-요청",
          path: null,
          url: null,
          actor: "boss",
          method: "approval-code",
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
        },
      ],
      history: [],
      counts: { total: 1, approvals: 1, workWaits: 0, publish: 0 },
      warnings: [],
    }
    const diffHtml = renderToStaticMarkup(<DecisionsDrawer open={true} onClose={() => {}} initialSnapshot={different} />)
    assert.ok(diffHtml.includes('data-testid="decision-copy-code-approval:diff-1"'), "primary code pill must render when different")
    assert.ok(diffHtml.includes('data-testid="decision-copy-id-approval:diff-1"'), "secondary ID pill must render ONLY when different")
  })
})
