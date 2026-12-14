import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { WorkBoard } from "./WorkBoard.tsx"
import { isSafeVisibleText } from "../docs/kinds.ts"
import type { LedgerPayload } from "./work-ledger-view.ts"

const sampleLedger: LedgerPayload = {
  configured: true,
  available: true,
  view: "board",
  observedAt: "2026-11-18T06:00:00Z",
  todayDate: "2026-11-18",
  timezone: "Asia/Seoul",
  roles: ["jina", "minho"],
  summary: {
    total: 3,
    todoCount: 2,
    open: 1,
    waiting_human: 1,
    escalated_human: 0,
    done: 1,
    dropped: 0,
    overdue: 1,
  },
  filteredSummary: {
    total: 3,
    todoCount: 2,
    open: 1,
    waiting_human: 1,
    escalated_human: 0,
    done: 1,
    dropped: 0,
    overdue: 1,
  },
  warnings: [],
  items: [
    {
      id: "card-overdue",
      role: "minho",
      title: "장부 보드 연동",
      status: "open",
      due: "2026-11-17T06:00:00Z",
      dueDate: "2026-11-17",
      overdue: true,
      isTodo: true,
      createdAt: null,
      checkedAt: null,
      note: "기한 넘긴 작업",
      channel: "100",
      msgId: "200",
      quote: "",
      sourceUrl: "https://discord.com/channels/999/100/200",
      resultLinks: [
        {
          kind: "doc",
          label: "result.md",
          displayPath: "guides/result.md",
          href: "/docs?tab=developer&source=adk&path=guides%2Fresult.md",
          source: "adk",
          path: "guides/result.md",
        },
      ],
      workerName: null,
      hasDrive: false,
    },
    {
      id: "card-wait",
      role: "jina",
      title: "일정 화면 연결",
      status: "waiting_human",
      due: "2026-11-19T06:00:00Z",
      dueDate: "2026-11-19",
      overdue: false,
      isTodo: true,
      createdAt: null,
      checkedAt: null,
      note: "일정 화면 배치 승인 필요",
      channel: "300",
      msgId: "400",
      quote: "",
      sourceUrl: "https://discord.com/channels/999/300/400",
      resultLinks: [
        {
          kind: "doc",
          label: "schedule-spec.md",
          displayPath: "guides/schedule-spec.md",
          href: "/docs?tab=developer&source=adk&path=guides%2Fschedule-spec.md",
          source: "adk",
          path: "guides/schedule-spec.md",
        },
      ],
      workerName: null,
      hasDrive: false,
    },
    {
      id: "card-done",
      role: "jina",
      title: "검수 통과",
      status: "done",
      due: "2026-11-16T06:00:00Z",
      dueDate: "2026-11-16",
      overdue: false,
      isTodo: false,
      createdAt: null,
      checkedAt: "2026-11-16T07:00:00Z",
      note: "",
      channel: "300",
      msgId: "401",
      quote: "",
      sourceUrl: null,
      resultLinks: [],
      workerName: null,
      hasDrive: false,
    },
  ],
}

describe("WorkBoard render", () => {
  it("falls back to legacy /board/index.html iframe when work-ledger is unconfigured", () => {
    const html = renderToStaticMarkup(
      <WorkBoard
        status="ready"
        ledger={{ ...sampleLedger, configured: false, available: false, items: [] }}
        hasBoard={true}
      />,
    )
    assert.ok(html.includes('data-testid="legacy-board-iframe"'))
    assert.ok(html.includes('src="/board/index.html"'))
  })

  it("renders summary view with role filters, overdue indicator, discord link, and result doc link", () => {
    const html = renderToStaticMarkup(
      <WorkBoard
        status="ready"
        ledger={sampleLedger}
        hasBoard={true}
        nowMs={Date.parse("2026-11-18T06:00:00Z")}
      />,
    )
    assert.ok(html.includes('data-testid="work-tab-summary"'))
    assert.ok(html.includes('data-testid="work-tab-detail"'))
    assert.ok(html.includes('data-testid="work-tab-archive"'))
    assert.ok(html.includes(">보관(옛 대기열)<"))
    assert.ok(html.includes('data-testid="role-filter-minho"'))
    assert.ok(html.includes('data-testid="role-filter-jina"'))
    assert.ok(html.includes('data-testid="ledger-overdue-card-overdue"'))
    assert.ok(html.includes('href="https://discord.com/channels/999/100/200"'))
    assert.ok(html.includes('href="/docs?tab=developer&amp;source=adk&amp;path=guides%2Fresult.md"'))

    const visibleText = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
    assert.equal(isSafeVisibleText(visibleText), true)
  })

  it("renders detail view filtered by role and archive tab with legacy iframe", () => {
    const detailHtml = renderToStaticMarkup(
      <WorkBoard
        status="ready"
        ledger={sampleLedger}
        hasBoard={true}
        initialTab="detail"
        initialRole="jina"
        initialDetailStatus="all"
      />,
    )
    assert.ok(detailHtml.includes('data-testid="work-detail-view"'))
    assert.ok(detailHtml.includes('data-testid="detail-row-card-wait"'))
    assert.ok(detailHtml.includes('data-testid="detail-row-card-done"'))
    assert.ok(!detailHtml.includes('data-testid="detail-row-card-overdue"'))

    const archiveHtml = renderToStaticMarkup(
      <WorkBoard status="ready" ledger={sampleLedger} hasBoard={true} initialTab="archive" />,
    )
    assert.ok(archiveHtml.includes('data-testid="archive-board-iframe"'))
    assert.ok(archiveHtml.includes('src="/board/index.html"'))
  })

  it("renders processing KPI (N / M) and a dedicated processing section", () => {
    const processingLedger: LedgerPayload = {
      ...sampleLedger,
      maxSubagents: 3,
      summary: { ...sampleLedger.summary, processing: 2 },
      filteredSummary: { ...sampleLedger.filteredSummary, processing: 2 },
      items: [
        {
          ...sampleLedger.items[0],
          id: "card-run-1",
          title: "구동 중인 카드",
          status: "open",
          note: "현재 단계",
          workerName: "w1",
        },
        {
          ...sampleLedger.items[1],
          id: "card-run-2",
          title: "또 구동 중",
          status: "open",
          note: "",
          workerName: "w2",
        },
        sampleLedger.items[2],
      ],
    }
    const html = renderToStaticMarkup(
      <WorkBoard
        status="ready"
        ledger={processingLedger}
        hasBoard={true}
        nowMs={Date.parse("2026-11-18T06:00:00Z")}
      />,
    )
    assert.ok(html.includes('data-testid="work-kpi-processing"'))
    assert.ok(html.includes("2 / 3"))
    assert.ok(html.includes('data-testid="work-processing-section"'))
    assert.ok(html.includes("w1"))
    assert.ok(html.includes("현재 단계"))
    assert.ok(html.includes('data-testid="ledger-card-card-run-1"'))
    assert.ok(html.includes('href="/docs?tab=developer&amp;source=adk&amp;path=guides%2Fresult.md"'))
  })

  it("renders live threads and unrelated in_progress ledger cards side by side", () => {
    const ledger: LedgerPayload = {
      ...sampleLedger,
      liveThreads: [{ id: "thread-b", role: "jina", parentId: null, parentTitle: "Thread B", workerName: "worker-b", startedAt: null, source: "worker_row" }],
      items: [{ ...sampleLedger.items[0], id: "card-a", role: "naia", title: "Ledger A", status: "in_progress", workerName: null }],
    }
    const html = renderToStaticMarkup(<WorkBoard status="ready" ledger={ledger} hasBoard={true} />)
    assert.ok(html.includes("work-live-thread-thread-b"))
    const liveListStart = html.indexOf('data-testid="work-live-threads-list"')
    const processingSectionEnd = html.indexOf('data-testid="work-queued-waiting-section"')
    const liveList = html.slice(liveListStart, processingSectionEnd === -1 ? html.length : processingSectionEnd)
    assert.ok(liveList.includes("Ledger A"))
    assert.equal((liveList.match(/Ledger A/g) ?? []).length, 1)
    assert.ok(html.includes('data-testid="work-kpi-processing" class="text-2xl font-bold text-violet-200 mt-1">2</div>'))
    assert.ok(html.includes('data-testid="work-processing-section"'))
    assert.ok(html.includes('<span class="rounded-full bg-violet-950 px-2 py-0.5 text-xs text-violet-200">2</span>'))
    const summaryOpenCount = html.match(/data-testid="summary-open-count"[^>]*>(\d+)</)?.[1]
    assert.equal(summaryOpenCount, "0")
  })

  it("shows an empty processing notice and filters the detail tab by processing", () => {
    const html = renderToStaticMarkup(
      <WorkBoard status="ready" ledger={sampleLedger} hasBoard={true} />,
    )
    assert.ok(html.includes('data-testid="work-processing-section"'))
    assert.ok(html.includes("가동 중인 에이전트가 없습니다."))

    const processingLedger: LedgerPayload = {
      ...sampleLedger,
      summary: { ...sampleLedger.summary, processing: 1 },
      filteredSummary: { ...sampleLedger.filteredSummary, processing: 1 },
      items: [
        { ...sampleLedger.items[0], id: "card-run-1", status: "open", workerName: "w1" },
        sampleLedger.items[1],
      ],
    }
    const detailHtml = renderToStaticMarkup(
      <WorkBoard
        status="ready"
        ledger={processingLedger}
        hasBoard={true}
        initialTab="detail"
        initialDetailStatus="processing"
      />,
    )
    assert.ok(detailHtml.includes('data-testid="detail-status-processing"'))
    assert.ok(detailHtml.includes('data-testid="detail-row-card-run-1"'))
    assert.ok(!detailHtml.includes('data-testid="detail-row-card-wait"'))
  })

  it("highlights the target card and defaults detail status to all when initialCardId is provided", () => {
    const detailHtml = renderToStaticMarkup(
      <WorkBoard
        status="ready"
        ledger={sampleLedger}
        hasBoard={true}
        initialTab="detail"
        initialRole="jina"
        initialCardId="card-done"
      />,
    )
    // card-done is status="done"; without initialDetailStatus="all" it would be hidden by default "todo" filter.
    assert.ok(detailHtml.includes('data-testid="detail-row-card-done"'))
    assert.ok(detailHtml.includes('data-highlighted="true"'))
    assert.ok(detailHtml.includes("ring-2 ring-amber-400/80 border-amber-500/80"))

    const summaryHtml = renderToStaticMarkup(
      <WorkBoard
        status="ready"
        ledger={sampleLedger}
        hasBoard={true}
        initialTab="summary"
        initialCardId="card-wait"
      />,
    )
    assert.ok(summaryHtml.includes('data-testid="ledger-card-card-wait"'))
    assert.ok(summaryHtml.includes('data-highlighted="true"'))
    assert.ok(summaryHtml.includes("ring-2 ring-amber-400/80 border-amber-500/80"))
  })

  it("renders focus banner and filters by valid focusTaskId, ignoring XSS values", () => {
    const focused = renderToStaticMarkup(
      <WorkBoard status="ready" ledger={sampleLedger} hasBoard={false} focusTaskId="card-overdue" />,
    )
    assert.ok(focused.includes('data-testid="work-focus-task"'))
    assert.ok(focused.includes("card-overdue"))
    assert.ok(focused.includes("장부 보드 연동"))
    assert.ok(!focused.includes("일정 화면 연결"))

    const xss = renderToStaticMarkup(
      <WorkBoard status="ready" ledger={sampleLedger} hasBoard={false} focusTaskId='"><script>alert(1)</script>' />,
    )
    assert.ok(!xss.includes('data-testid="work-focus-task"'))
    assert.ok(!xss.includes("<script>"))
    assert.ok(xss.includes("장부 보드 연동"))
    assert.ok(xss.includes("일정 화면 연결"))
  })

  it("gates human confirm section to eligible top-level items and displays confirm reason + clickable doc link", () => {
    const gatedLedger: LedgerPayload = {
      ...sampleLedger,
      // Deliberately stale server summary (3) to ensure WorkBoard aligns KPI with eligible waitingItems (1)
      summary: {
        total: 3,
        todoCount: 3,
        open: 0,
        waiting_human: 3,
        escalated_human: 0,
        done: 0,
        dropped: 0,
        overdue: 0,
      },
      filteredSummary: {
        total: 3,
        todoCount: 3,
        open: 0,
        waiting_human: 3,
        escalated_human: 0,
        done: 0,
        dropped: 0,
        overdue: 0,
      },
      items: [
        {
          ...sampleLedger.items[1],
          id: "subagent-wait",
          title: "일꾼: 내부 API 정리",
          status: "waiting_human",
          workerName: "w-sub1",
          note: "서브에이전트 내부 작업",
          resultLinks: [
            {
              kind: "doc",
              label: "sub.md",
              displayPath: "common/sub.md",
              href: "/docs?tab=common&source=adk&path=common%2Fsub.md",
              source: "adk",
              path: "common/sub.md",
            },
          ],
        },
        {
          ...sampleLedger.items[1],
          id: "linkless-wait",
          title: "링크 없는 단순 확인",
          status: "waiting_human",
          workerName: null,
          note: "근거 링크 없음",
          resultLinks: [],
        },
        {
          ...sampleLedger.items[1],
          id: "real-wait",
          title: "업스트림 배포 승인 요청",
          status: "waiting_human",
          workerName: null,
          note: "운영 반영 전 최종 확인 필요",
          resultLinks: [
            {
              kind: "doc",
              label: "release-plan.md",
              displayPath: "common/release-plan.md",
              href: "/docs?tab=common&source=adk&path=common%2Frelease-plan.md",
              source: "adk",
              path: "common/release-plan.md",
            },
          ],
        },
      ],
    }

    const html = renderToStaticMarkup(
      <WorkBoard
        status="ready"
        ledger={gatedLedger}
        hasBoard={true}
        nowMs={Date.parse("2026-11-18T06:00:00Z")}
      />,
    )

    // KPI count must equal eligible waiting count (1), not stale 3
    assert.match(html, /data-testid="summary-waiting-count"[^>]*>1</)

    // Extract waiting section markup to verify only real-wait is in it
    const waitingMatch = html.match(/data-testid="work-waiting-section"[\s\S]*?<\/section>/)
    assert.ok(waitingMatch, "work-waiting-section must be rendered")
    const waitingSectionHtml = waitingMatch[0]
    assert.ok(waitingSectionHtml.includes('data-testid="ledger-card-real-wait"'))
    assert.ok(!waitingSectionHtml.includes('data-testid="ledger-card-subagent-wait"'))
    assert.ok(!waitingSectionHtml.includes('data-testid="ledger-card-linkless-wait"'))

    // Confirm reason and clickable evidence link must be explicitly shown on the waiting card
    assert.ok(waitingSectionHtml.includes('data-testid="ledger-confirm-reason-real-wait"'))
    assert.ok(waitingSectionHtml.includes("운영 반영 전 최종 확인 필요"))
    assert.ok(waitingSectionHtml.includes('data-testid="ledger-confirm-links-real-wait"'))
    assert.ok(waitingSectionHtml.includes('href="/docs?tab=common&amp;source=adk&amp;path=common%2Frelease-plan.md"'))
  })

  it("renders in_progress & review_pending filters, excludes reserved role stems, and renders the New Work POST creation form", () => {
    const ledgerWithReserved: LedgerPayload = {
      ...sampleLedger,
      roles: ["jina", "minho", "runtime-status", "watch-state"],
    }
    const html = renderToStaticMarkup(
      <WorkBoard
        status="ready"
        ledger={ledgerWithReserved}
        hasBoard={false}
        initialTab="detail"
        initialAddOpen={true}
      />,
    )
    assert.ok(html.includes('data-testid="detail-status-in_progress"'), "in_progress filter button must render")
    assert.ok(html.includes('data-testid="detail-status-review_pending"'), "review_pending filter button must render")
    assert.ok(html.includes('data-testid="work-add-toggle"'), "New Work toggle button must render")
    assert.ok(html.includes('data-testid="work-add-form"'), "New Work creation form must render when open")
    assert.ok(html.includes('data-testid="work-add-title"'))
    assert.ok(html.includes('data-testid="work-add-result-links"'))
    assert.ok(html.includes('data-testid="work-add-role"'))
    assert.ok(html.includes('data-testid="work-add-submit"'))
    assert.ok(!html.includes('value="runtime-status"'), "reserved stems must be excluded from WorkBoard role select")
    assert.ok(!html.includes('value="watch-state"'), "reserved stems must be excluded from WorkBoard role select")
  })
})
