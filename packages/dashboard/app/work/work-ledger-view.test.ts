import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  createPortalWorkItem,
  detailStatusFilters,
  effectiveLedgerStatus,
  filterLedgerCards,
  formatDueLabel,
  isHumanConfirmEligible,
  isProcessingWorkerItem,
  isReservedLedgerStem,
  isSafeHttpUrl,
  ledgerStatusLabel,
  makeClientRequestId,
  normalizeWorkTab,
  sortLedgerCards,
  splitSummaryColumns,
  summarizeLedgerCards,
  summarizeRoles,
  type LedgerCardItem,
} from "./work-ledger-view.ts"

function card(partial: Partial<LedgerCardItem> & { id: string }): LedgerCardItem {
  return {
    id: partial.id,
    role: partial.role ?? "minho",
    title: partial.title ?? partial.id,
    status: partial.status ?? "open",
    due: partial.due ?? "2026-11-18T12:00:00Z",
    dueDate: partial.dueDate ?? "2026-11-18",
    overdue: partial.overdue ?? false,
    isTodo: partial.isTodo ?? (partial.status === undefined || partial.status === "open" || partial.status === "waiting_human"),
    createdAt: null,
    checkedAt: partial.checkedAt ?? null,
    note: partial.note ?? "",
    channel: partial.channel ?? "100",
    msgId: partial.msgId ?? "200",
    quote: "",
    sourceUrl: partial.sourceUrl ?? null,
    resultLinks: partial.resultLinks ?? [],
    workerName: null,
    hasDrive: false,
  }
}

describe("work-ledger-view pure helpers", () => {
  it("sortLedgerCards places overdue active items first, then active upcoming, then closed", () => {
    const items = [
      card({ id: "done-1", status: "done", isTodo: false, due: "2026-11-10T00:00:00Z", checkedAt: "2026-11-18T01:00:00Z" }),
      card({ id: "upcoming-2", status: "open", overdue: false, due: "2026-11-20T00:00:00Z" }),
      card({ id: "overdue-later", status: "waiting_human", overdue: true, due: "2026-11-15T00:00:00Z" }),
      card({ id: "overdue-earlier", status: "open", overdue: true, due: "2026-11-14T00:00:00Z" }),
      card({ id: "upcoming-1", status: "open", overdue: false, due: "2026-11-19T00:00:00Z" }),
    ]
    assert.deepEqual(
      sortLedgerCards(items).map((i) => i.id),
      ["overdue-earlier", "overdue-later", "upcoming-1", "upcoming-2", "done-1"],
    )
  })

  it("filters by role, status, overdueOnly, and search query, and splits summary columns", () => {
    const items = [
      card({ id: "a", role: "minho", status: "open", overdue: true, title: "메신저 통합" }),
      card({
        id: "b",
        role: "jina",
        status: "waiting_human",
        overdue: false,
        title: "화면 검수",
        note: "검수 승인 요청",
        resultLinks: [
          {
            kind: "doc",
            label: "review.md",
            displayPath: "guides/review.md",
            href: "/docs?tab=common&source=adk&path=guides%2Freview.md",
            source: "adk",
            path: "guides/review.md",
          },
        ],
      }),
      card({ id: "c", role: "jina", status: "done", isTodo: false, overdue: false, title: "완료됨" }),
    ]
    assert.deepEqual(filterLedgerCards(items, { role: "jina", statusFilter: "todo" }).map((i) => i.id), ["b"])
    assert.deepEqual(filterLedgerCards(items, { overdueOnly: true }).map((i) => i.id), ["a"])
    assert.deepEqual(filterLedgerCards(items, { query: "메신저" }).map((i) => i.id), ["a"])

    const cols = splitSummaryColumns(items, { role: "jina" })
    assert.deepEqual(cols.openItems.map((i) => i.id), [])
    assert.deepEqual(cols.waitingItems.map((i) => i.id), ["b"])
    assert.deepEqual(cols.recentDoneItems.map((i) => i.id), ["c"])

    assert.deepEqual(summarizeRoles(items, ["alpha", "jina", "minho"]), [
      { role: "alpha", total: 0, todoCount: 0, overdueCount: 0 },
      { role: "jina", total: 2, todoCount: 1, overdueCount: 0 },
      { role: "minho", total: 1, todoCount: 1, overdueCount: 1 },
    ])
  })

  it("separates processing worker items from unit-task open items", () => {
    const running = { ...card({ id: "run-1", status: "open" }), workerName: "w1", note: "현재 단계" }
    const queued = card({ id: "open-1", status: "open" })
    const doneWorker = { ...card({ id: "done-1", status: "done", isTodo: false }), workerName: "w9" }

    assert.equal(isProcessingWorkerItem(running), true)
    assert.equal(isProcessingWorkerItem(queued), false)
    assert.equal(isProcessingWorkerItem(doneWorker), false)

    const cols = splitSummaryColumns([running, queued, doneWorker], {})
    assert.deepEqual(cols.processingItems.map((i) => i.id), ["run-1"])
    assert.deepEqual(cols.openItems.map((i) => i.id), ["open-1"])

    assert.deepEqual(
      filterLedgerCards([running, queued, doneWorker], { statusFilter: "processing" }).map((i) => i.id),
      ["run-1"],
    )

    const koFilters = detailStatusFilters("ko")
    assert.ok(koFilters.some((f) => f.id === "processing" && f.label === "AI 동시작업 쓰레드"))
    assert.ok(koFilters.some((f) => f.id === "waiting"))
    const enFilters = detailStatusFilters("en")
    assert.ok(enFilters.some((f) => f.id === "processing" && f.label === "AI Live Threads"))
    assert.ok(enFilters.some((f) => f.id === "waiting"))
  })

  it("formats due labels and validates URLs and tabs safely", () => {
    const now = Date.parse("2026-11-18T06:00:00Z")
    assert.match(formatDueLabel("2026-11-16T06:00:00Z", true, now, "Asia/Seoul"), /2일 지남/)
    assert.equal(formatDueLabel(null, false, now), "기한 없음")
    assert.equal(normalizeWorkTab("detail", null), "detail")
    assert.equal(normalizeWorkTab(null, "archive"), "archive")
    assert.equal(normalizeWorkTab(null, null), "summary")
    assert.equal(isSafeHttpUrl("https://discord.com/channels/1/2/3"), true)
    assert.equal(isSafeHttpUrl("javascript:alert(1)"), false)
  })

  it("gates waiting_human eligibility: excludes subagent/worker units and linkless items, keeps top-level linked items", () => {
    const docLink = {
      kind: "doc" as const,
      label: "plan.md",
      displayPath: "common/plan.md",
      href: "/docs?tab=common&source=adk&path=common%2Fplan.md",
      source: "adk",
      path: "common/plan.md",
    }
    const urlLink = {
      kind: "url" as const,
      label: "example.org/report",
      displayPath: null,
      href: "https://example.org/report",
      source: null,
      path: null,
    }
    const unlinkedOnly = {
      kind: "unlinked" as const,
      label: "local-only.md",
      displayPath: null,
      href: null,
      source: null,
      path: null,
    }

    const subagentByWorker = { ...card({ id: "w-sub-1", status: "waiting_human", title: "API 수정", resultLinks: [docLink] }), workerName: "minho-worker-1" }
    const subagentByFlag = { ...card({ id: "sub-flag", status: "waiting_human", title: "내부 작업", resultLinks: [docLink] }), isSubagent: true }
    const subagentByParent = { ...card({ id: "child-1", status: "waiting_human", title: "하위 스텝", resultLinks: [docLink] }), parentId: "epic-1" }
    const subagentByPrefix = card({ id: "pref-1", status: "waiting_human", title: "일꾼: 어드민 게시 2단계", resultLinks: [docLink] })
    const subagentByRound = card({ id: "round-1", status: "waiting_human", title: "회차 3: 사용 통계 정리", resultLinks: [docLink] })
    const linklessPlain = card({ id: "no-link", status: "waiting_human", title: "링크 없는 단순 확인", sourceUrl: "https://discord.com/channels/1/2/3", resultLinks: [] })
    const unlinkedCard = card({ id: "unlinked-1", status: "waiting_human", title: "클릭 불가 링크만 있음", resultLinks: [unlinkedOnly] })
    const eligibleDoc = card({ id: "real-doc", status: "waiting_human", title: "업스트림 배포 승인", note: "배포 전 검토 필요", resultLinks: [docLink] })
    const eligibleRoundInMiddle = card({ id: "real-round-mid", status: "waiting_human", title: "11월 2회차 정산 승인 요청", note: "정산 검토 필요", resultLinks: [docLink] })
    const eligibleUrl = card({ id: "real-url", status: "waiting_human", title: "외부 리포트 승인", note: "결과 링크 확인", resultLinks: [urlLink] })
    const escalated = card({ id: "esc-1", status: "escalated_human", title: "긴급 장애 에스컬레이션", note: "즉시 판단 필요", resultLinks: [] })

    assert.equal(isHumanConfirmEligible(subagentByWorker), false)
    assert.equal(isHumanConfirmEligible(subagentByFlag), false)
    assert.equal(isHumanConfirmEligible(subagentByParent), false)
    assert.equal(isHumanConfirmEligible(subagentByPrefix), false)
    assert.equal(isHumanConfirmEligible(subagentByRound), false)
    assert.equal(isHumanConfirmEligible(linklessPlain), false)
    assert.equal(isHumanConfirmEligible(unlinkedCard), false)
    assert.equal(isHumanConfirmEligible(eligibleDoc), true)
    assert.equal(isHumanConfirmEligible(eligibleRoundInMiddle), true)
    assert.equal(isHumanConfirmEligible(eligibleUrl), true)

    assert.equal(effectiveLedgerStatus(subagentByWorker), "open")
    assert.equal(effectiveLedgerStatus(linklessPlain), "open")
    assert.equal(effectiveLedgerStatus(eligibleDoc), "waiting_human")
    assert.equal(effectiveLedgerStatus(eligibleRoundInMiddle), "waiting_human")
    assert.equal(effectiveLedgerStatus(escalated), "escalated_human")

    const all = [
      subagentByWorker,
      subagentByFlag,
      subagentByParent,
      subagentByPrefix,
      subagentByRound,
      linklessPlain,
      unlinkedCard,
      eligibleDoc,
      eligibleRoundInMiddle,
      eligibleUrl,
      escalated,
    ]
    const cols = splitSummaryColumns(all, {})
    assert.deepEqual(
      cols.waitingItems.map((i) => i.id).sort(),
      ["esc-1", "real-doc", "real-round-mid", "real-url"],
    )
    assert.deepEqual(cols.processingItems.map((i) => i.id), ["w-sub-1"])
    assert.ok(cols.openItems.some((i) => i.id === "no-link"))
    assert.ok(cols.openItems.some((i) => i.id === "pref-1"))

    const summary = summarizeLedgerCards(all)
    assert.equal(summary.waiting_human, 3)
    assert.equal(summary.escalated_human, 1)
    assert.equal(summary.waiting_human + summary.escalated_human, cols.waitingItems.length)
    assert.equal(summary.open, 7)
    assert.equal(summary.processing, 1)

    assert.deepEqual(
      filterLedgerCards(all, { statusFilter: "waiting_human" }).map((i) => i.id).sort(),
      ["real-doc", "real-round-mid", "real-url"],
    )
  })

  it("renders interrupted and review_pending cleanly in todo, openItems, labels, and summary", () => {
    assert.equal(ledgerStatusLabel("interrupted", "ko"), "중단됨")
    assert.equal(ledgerStatusLabel("interrupted", "en"), "Interrupted")
    assert.equal(ledgerStatusLabel("review_pending", "ko"), "리뷰 대기")
    assert.equal(ledgerStatusLabel("review_pending", "en"), "Review Pending")

    const items: LedgerCardItem[] = [
      card({ id: "int-1", status: "interrupted", isTodo: true }),
      card({ id: "rev-1", status: "review_pending", isTodo: true }),
      card({ id: "open-1", status: "open", isTodo: true }),
      card({ id: "done-1", status: "done", isTodo: false }),
    ]

    assert.deepEqual(
      filterLedgerCards(items, { statusFilter: "todo" }).map((i) => i.id).sort(),
      ["int-1", "open-1", "rev-1"],
    )
    assert.deepEqual(
      filterLedgerCards(items, { statusFilter: "interrupted" }).map((i) => i.id),
      ["int-1"],
    )
    assert.deepEqual(
      filterLedgerCards(items, { statusFilter: "review_pending" }).map((i) => i.id),
      ["rev-1"],
    )

    const cols = splitSummaryColumns(items, {})
    assert.deepEqual(cols.openItems.map((i) => i.id).sort(), ["int-1", "open-1"])
    assert.deepEqual(cols.processingItems.map((i) => i.id), ["rev-1"])

    const summary = summarizeLedgerCards(items)
    assert.equal(summary.interrupted, 1)
    assert.equal(summary.review_pending, 1)
    assert.equal(summary.todoCount, 3)
  })

  it("treats in_progress as an active processing state and exposes in_progress & review_pending in detailStatusFilters", () => {
    const active = { ...card({ id: "progress-1", status: "in_progress" }), workerName: "worker" }
    assert.equal(isProcessingWorkerItem(active), true)
    const cols = splitSummaryColumns([active], {})
    assert.deepEqual(cols.processingItems.map((item) => item.id), ["progress-1"])
    assert.equal(ledgerStatusLabel("in_progress", "en"), "In Progress")
    const summary = summarizeLedgerCards([active])
    assert.equal(summary.in_progress, 1)
    assert.equal(summary.open, 0)

    const koFilters = detailStatusFilters("ko")
    assert.ok(koFilters.some((f) => f.id === "in_progress" && f.label === "실행 중"))
    assert.ok(koFilters.some((f) => f.id === "review_pending" && f.label === "리뷰 대기"))
    assert.ok(koFilters.some((f) => f.id === "interrupted" && f.label === "중단됨"))
    const enFilters = detailStatusFilters("en")
    assert.ok(enFilters.some((f) => f.id === "in_progress" && f.label === "In Progress"))
    assert.ok(enFilters.some((f) => f.id === "review_pending" && f.label === "Review Pending"))
    assert.ok(enFilters.some((f) => f.id === "interrupted" && f.label === "Interrupted"))
  })

  it("createPortalWorkItem POSTs /api/portal/ledger with resultLinks and Idempotency-Key even without crypto.randomUUID", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: any }> = []
    const fetchFn = (async (url: string | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")),
      })
      return { ok: true, status: 201, json: async () => ({ ok: true }) } as unknown as Response
    }) as typeof fetch

    const origCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto")
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: {
        getRandomValues: (arr: Uint8Array) => {
          arr.fill(0xab)
          return arr
        },
      },
    })
    try {
      const id = makeClientRequestId("work")
      assert.match(id, /^work-[0-9a-f]{32}$/)
      const res = await createPortalWorkItem(
        {
          role: "minho",
          title: "Implement stage-a fix",
          resultLinks: "/d/df7f2d\nhttps://docs.example.test/spec\n  \n",
          scheduleScope: "agent",
          scheduleType: "once",
          due: "2026-12-20T00:00:00.000Z",
        },
        { fetchFn },
      )
      assert.equal(res.ok, true)
      assert.equal(calls.length, 1)
      assert.equal(calls[0]!.url, "/api/portal/ledger")
      assert.equal(calls[0]!.method, "POST")
      assert.equal(calls[0]!.headers["Idempotency-Key"], res.idempotencyKey)
      assert.ok(calls[0]!.headers["Idempotency-Key"]!.length > 8)
      assert.deepEqual(calls[0]!.body.resultLinks, ["/d/df7f2d", "https://docs.example.test/spec"])
      assert.equal(calls[0]!.body.role, "minho")
      assert.equal(calls[0]!.body.title, "Implement stage-a fix")
      assert.equal(isReservedLedgerStem("runtime-status"), true)
      assert.equal(isReservedLedgerStem("watch-state"), true)
      assert.equal(isReservedLedgerStem("minho"), false)
    } finally {
      if (origCrypto) Object.defineProperty(globalThis, "crypto", origCrypto)
    }
  })
})
