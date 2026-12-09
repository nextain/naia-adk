import assert from "node:assert/strict"
import fs from "node:fs"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DecisionFullDetailSheet } from "./DecisionFullDetail"
import type { DecisionItem } from "./decisions-client"

// Reviewer finding r2: 휴대폰에서 전역 floating "N" 버튼이 전문 시트 푸터의
// 코드 복사 버튼을 가렸다. 정체는 dev 서버의 Next.js dev 인디케이터
// (`button#next-logo`, bottom-left, `--top-z-index: 2147483647`, dev 전용).
// 인앱 z-index로는 절대 위에 설 수 없으므로 "hide it" 방향으로 막는다.
const DECISIONS_DIR = new URL("./", import.meta.url)

function readSource(name: string): string {
  return fs.readFileSync(new URL(name, DECISIONS_DIR), "utf8")
}

function sheetOverlayZ(src: string): number | null {
  const match = src.match(/className="fixed inset-0 z-\[(\d+)\]/)
  return match?.[1] ? Number(match[1]) : null
}

function fixture(): DecisionItem {
  return {
    id: "channel-approval:MAIL-217BBD",
    decisionId: "MAIL-217BBD",
    kind: "approval",
    status: "pending",
    title: "[메일 발송] 고객 안내문 발송",
    detail: "요약",
    fullDetail: "전문",
    attachments: null,
    source: "messenger:업무-요청",
    path: null,
    url: null,
    actor: "alpha",
    method: "approval-code",
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
  }
}

describe("전문 시트 오버레이 floating 가림 회귀", () => {
  it("dev 서버의 전역 Next.js 인디케이터(bottom-left #next-logo)를 숨긴다", () => {
    const config = fs.readFileSync(new URL("../../next.config.ts", DECISIONS_DIR), "utf8")
    assert.match(
      config,
      /devIndicators\s*:\s*false/,
      "next.config.ts must set devIndicators:false so no floating element overlaps the sheet footer (dev-only, production unaffected)",
    )
  })

  it("시트 오버레이 z-index가 결정 서랍(z-50)보다 높아 푸터가 가려지지 않는다", () => {
    const sheetZ = sheetOverlayZ(readSource("DecisionFullDetail.tsx"))
    assert.ok(sheetZ !== null, "sheet overlay must declare an explicit z-index")
    assert.ok(
      readSource("DecisionsDrawer.tsx").includes("z-50"),
      "drawer baseline must still be z-50 for this comparison",
    )
    assert.ok(sheetZ > 50, `sheet overlay z (${sheetZ}) must sit above the drawer (z-50)`)
  })

  it("시트 푸터에 코드 복사·승인/거절 버튼이 그대로 있다", () => {
    const html = renderToStaticMarkup(
      <DecisionFullDetailSheet item={fixture()} approvalCode="MAIL-217BBD" busy={false} onClose={() => {}} onResolve={() => {}} />,
    )
    assert.ok(html.includes('data-testid="decision-full-copy-code-channel-approval:MAIL-217BBD"'))
    assert.ok(html.includes('data-testid="decision-full-approve-channel-approval:MAIL-217BBD"'))
    assert.ok(html.includes('data-testid="decision-full-reject-channel-approval:MAIL-217BBD"'))
  })
})
