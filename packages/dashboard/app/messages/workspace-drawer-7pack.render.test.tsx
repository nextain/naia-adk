// WorkspaceDrawer + Messenger UX 7-pack: unit/render tests for items 1-5.
// Item 6 lives in messenger.test.ts, item 7 in nav-tabs.test.ts.
// Browser interactions (expand, filter clicks, copy feedback, refresh fetch)
// are covered by workspace-drawer-7pack.browser.test.tsx.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nProvider } from "../i18n/provider"
import {
  DocsCopyLinkButton,
  WORKSPACE_DECISIONS_CHANGED_EVENT,
  WorkspaceDrawer,
  buildWorkspaceDocsCopyLink,
  copyTextToClipboard,
  isSafeWorkspaceWorkLink,
  loadWorkspaceDecisions,
  parsePortalLedgerSnapshot,
  resolveWorkGroupChipCount,
  summarizeWorkspaceWorkByGroup,
  workspaceAgentRoleLabel,
  type WorkspaceScheduleItem,
  type WorkspaceWorkItem,
} from "./WorkspaceDrawer"

function renderWorkTab(locale: "ko" | "en", props: Record<string, unknown>): string {
  return renderToStaticMarkup(
    <I18nProvider initialLocale={locale}>
      <WorkspaceDrawer tab="work" onTabChange={() => {}} onClose={() => {}} {...props} />
    </I18nProvider>,
  )
}

describe("7-pack item 1: work summary.byGroup wiring", () => {
  const byGroup = {
    alpha: { total: 5000, inProgress: 3000, pending: 1500, interrupted: 200, done: 300 },
    jina: { total: 58, inProgress: 40, pending: 10, interrupted: 3, done: 5 },
  }

  it("parsePortalLedgerSnapshot keeps server byGroup", () => {
    const snap = parsePortalLedgerSnapshot({
      items: [],
      summary: { total: 5058, byGroup },
    })
    assert.deepEqual(snap.summary?.byGroup, byGroup)
    assert.equal(snap.summary?.total, 5058)
  })

  it("parsePortalLedgerSnapshot falls back to null byGroup when omitted or empty", () => {
    assert.equal(parsePortalLedgerSnapshot({ items: [], summary: { total: 3 } }).summary?.byGroup, null)
    assert.equal(parsePortalLedgerSnapshot({ items: [] }).summary, null)
    assert.equal(parsePortalLedgerSnapshot({ items: [], summary: { total: 1, byGroup: {} } }).summary?.byGroup, null)
    assert.equal(
      parsePortalLedgerSnapshot({ items: [], summary: { total: 1, byGroup: { x: null } } }).summary?.byGroup,
      null,
    )
  })

  it("summarizeWorkspaceWorkByGroup sorts by total desc then key asc", () => {
    const groups = summarizeWorkspaceWorkByGroup({
      b: { total: 10, inProgress: 5, pending: 3, interrupted: 1, done: 1 },
      a: { total: 10, inProgress: 1, pending: 1, interrupted: 0, done: 8 },
      c: { total: 99, inProgress: 90, pending: 9, interrupted: 0, done: 0 },
    })
    assert.deepEqual(groups.map((g) => g.key), ["c", "a", "b"])
    assert.deepEqual(groups[0], { key: "c", total: 99, inProgress: 90, pending: 9, interrupted: 0, done: 0 })
  })

  it("summarizeWorkspaceWorkByGroup guards non-numeric buckets and empty input", () => {
    assert.deepEqual(summarizeWorkspaceWorkByGroup(null), [])
    assert.deepEqual(summarizeWorkspaceWorkByGroup(undefined), [])
    assert.deepEqual(summarizeWorkspaceWorkByGroup({}), [])
    const groups = summarizeWorkspaceWorkByGroup({ x: { total: 5 } as never })
    assert.deepEqual(groups, [{ key: "x", total: 5, inProgress: 0, pending: 0, interrupted: 0, done: 0 }])
  })

  it("work tab renders server-bucket interrupted stat card", () => {
    const work: WorkspaceWorkItem[] = [
      { id: "w1", title: "멈춘 작업", role: "alpha", status: "interrupted" },
      { id: "w2", title: "대기 작업", role: "alpha", status: "waiting" },
    ]
    const html = renderWorkTab("ko", { initialData: { work } })
    assert.match(html, /data-testid="workspace-work-stat-interrupted"/)
    assert.ok(html.includes("중단됨"), "interrupted card label must render")
    const en = renderWorkTab("en", { initialData: { work } })
    assert.ok(en.includes("Interrupted"), "en interrupted card label must render")
  })

  it("group chip counts reflect the interrupted bucket when the 중단됨 filter is active", () => {
    const g = { total: 58, inProgress: 40, pending: 10, interrupted: 3, done: 5 }
    assert.equal(resolveWorkGroupChipCount(g, "interrupted"), 3)
    assert.equal(resolveWorkGroupChipCount(g, "inProgress"), 40)
    assert.equal(resolveWorkGroupChipCount(g, "pending"), 10)
    assert.equal(resolveWorkGroupChipCount(g, "done"), 5)
    assert.equal(resolveWorkGroupChipCount(g, "all"), 58)
  })

  it("중단됨 stat card doubles as the interrupted status filter toggle", () => {
    const work: WorkspaceWorkItem[] = [
      { id: "w1", title: "멈춘 작업", role: "alpha", status: "interrupted" },
      { id: "w2", title: "대기 작업", role: "alpha", status: "waiting" },
    ]
    const html = renderWorkTab("ko", { initialData: { work } })
    assert.match(html, /data-testid="workspace-work-stat-interrupted"/)
    assert.ok(html.includes("중단됨"), "interrupted filter card must render")
  })
})

describe("7-pack item 2: rich work card + manual note", () => {
  const work: WorkspaceWorkItem[] = [
    {
      id: "ut-w1",
      title: "첫 줄 제목이 길어지면 두 줄까지 보이는지 확인하는 작업 카드 제목",
      role: "jina",
      status: "in_progress",
      note: "배포 전 체크리스트 초안",
      quote: "사용자 원문 인용",
      sourceUrl: "https://example.com/spec",
      resultLinks: [{ kind: "url", label: "설계서", href: "https://example.com/design" }],
      humanAction: "승인 필요",
      createdAt: "2026-12-15T00:00:00.000Z",
    },
  ]

  it("card renders line-clamp-2 title, note preview, and expand toggle", () => {
    const html = renderWorkTab("ko", { initialData: { work } })
    assert.match(html, /data-testid="workspace-work-card-toggle-ut-w1"/)
    assert.ok(html.includes("line-clamp-2"), "title must use line-clamp-2")
    assert.ok(html.includes("배포 전 체크리스트 초안"), "note preview must render")
    assert.ok(!html.includes("workspace-work-card-detail-ut-w1"), "detail stays collapsed by default")
  })

  it("isSafeWorkspaceWorkLink allows http(s) and site-relative links only", () => {
    assert.equal(isSafeWorkspaceWorkLink("https://example.com/a"), true)
    assert.equal(isSafeWorkspaceWorkLink("http://example.com/a"), true)
    assert.equal(isSafeWorkspaceWorkLink("/docs?source=s"), true)
    assert.equal(isSafeWorkspaceWorkLink("javascript:alert(1)"), false)
    assert.equal(isSafeWorkspaceWorkLink("data:text/html,hi"), false)
    assert.equal(isSafeWorkspaceWorkLink(""), false)
    assert.equal(isSafeWorkspaceWorkLink(null), false)
    assert.equal(isSafeWorkspaceWorkLink(undefined), false)
  })

  it("note field stays hidden until the add form opens (submit covered in browser UT)", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer tab="work" onTabChange={() => {}} onClose={() => {}} initialData={{ work: [] }} />
      </I18nProvider>,
    )
    assert.ok(!html.includes("workspace-work-add-note"), "note field stays hidden until the form opens")
  })
})

describe("7-pack item 3: schedule agent role badge + filter chips", () => {
  it("workspaceAgentRoleLabel maps known roles per locale with fallback", () => {
    assert.equal(workspaceAgentRoleLabel("minho", "ko"), "민호")
    assert.equal(workspaceAgentRoleLabel("jina", "ko"), "지나")
    assert.equal(workspaceAgentRoleLabel("alpha", "ko"), "알파")
    assert.equal(workspaceAgentRoleLabel("naia", "ko"), "나이아")
    assert.equal(workspaceAgentRoleLabel("muse-ext", "ko"), "뮤즈")
    assert.equal(workspaceAgentRoleLabel("jina", "en"), "Jina")
    assert.equal(workspaceAgentRoleLabel("alpha", "en"), "Alpha")
    assert.equal(workspaceAgentRoleLabel("custom-role", "ko"), "custom-role")
    assert.equal(workspaceAgentRoleLabel("", "ko"), "에이전트")
    assert.equal(workspaceAgentRoleLabel(null, "en"), "Agent")
  })

  const agentItems: WorkspaceScheduleItem[] = [
    { id: "s-jina", title: "지나 야간 점검", startDate: "2026-12-15", layer: "agent", role: "jina" },
    { id: "s-minho", title: "민호 주간 보고", startDate: "2026-12-15", layer: "agent", role: "minho" },
  ]

  function renderSchedule(locale: "ko" | "en"): string {
    return renderToStaticMarkup(
      <I18nProvider initialLocale={locale}>
        <WorkspaceDrawer
          tab="schedule"
          onTabChange={() => {}}
          onClose={() => {}}
          initialScheduleViewMode="list"
          initialScheduleLayers={{ personal: true, milestone: true, agent: true, group: true }}
          initialData={{ schedule: agentItems }}
        />
      </I18nProvider>,
    )
  }

  it("agent rows show owner role badge instead of bare 에이전트", () => {
    const html = renderSchedule("ko")
    assert.ok(html.includes('data-testid="workspace-schedule-agent-role"'), "role pill must render")
    assert.ok(html.includes("에이전트 · 지나"), "kind badge must carry the owner role")
    assert.ok(html.includes(">지나<"), "role pill must show 지나")
    assert.ok(html.includes(">민호<"), "role pill must show 민호")
  })

  it("per-agent filter chips render when the agent layer is ON", () => {
    const html = renderSchedule("ko")
    assert.ok(html.includes('data-testid="workspace-schedule-agent-filters"'), "chip row must render")
    assert.ok(html.includes('data-testid="workspace-schedule-agent-filter-all"'), "all chip must render")
    assert.ok(html.includes('data-testid="workspace-schedule-agent-filter-jina"'), "jina chip must render")
    assert.ok(html.includes('data-testid="workspace-schedule-agent-filter-minho"'), "minho chip must render")
  })

  it("chip row hides when the agent layer is OFF", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="schedule"
          onTabChange={() => {}}
          onClose={() => {}}
          initialScheduleViewMode="list"
          initialScheduleLayers={{ personal: true, milestone: true, agent: false, group: false }}
          initialData={{ schedule: agentItems }}
        />
      </I18nProvider>,
    )
    assert.ok(!html.includes("workspace-schedule-agent-filter-jina"), "chips must hide with agent layer OFF")
  })
})

describe("7-pack item 4: decisions auto-refresh", () => {
  it("WORKSPACE_DECISIONS_CHANGED_EVENT channel is stable", () => {
    assert.equal(WORKSPACE_DECISIONS_CHANGED_EVENT, "naia:decisions-changed")
  })

  it("loadWorkspaceDecisions merges pending + capped history", async () => {
    const history = Array.from({ length: 12 }, (_, i) => ({ id: `h${i}`, title: `h${i}`, status: "approved" }))
    const mockFetch = (async () =>
      new Response(JSON.stringify({ pending: [{ id: "p1", title: "결재 요청", status: "pending" }], history }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch
    const { items } = await loadWorkspaceDecisions(mockFetch)
    assert.equal(items.length, 11)
    assert.equal(items[0]?.id, "p1")
    assert.equal(items[10]?.id, "h9")

    const timedFetch = (async () =>
      new Response(
        JSON.stringify({
          pending: [{ id: "t1", title: "시간 승인", status: "pending", kind: "approval", createdAt: "2026-12-16T06:42:00+09:00", updatedAt: "2026-12-16T06:42:00+09:00" }],
          history: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch
    const timed = await loadWorkspaceDecisions(timedFetch)
    assert.equal(timed.items[0]?.createdAt, "2026-12-16T06:42:00+09:00")
  })

  it("loadWorkspaceDecisions throws on HTTP error", async () => {
    const badFetch = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch
    await assert.rejects(() => loadWorkspaceDecisions(badFetch), /HTTP 500/)
  })

  it("decisions tab renders items plus a manual refresh button", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="decisions"
          onTabChange={() => {}}
          onClose={() => {}}
          initialData={{ decisions: [{ id: "d1", title: "예산 승인", status: "pending" }] }}
        />
      </I18nProvider>,
    )
    assert.ok(html.includes("예산 승인"), "decision item must render")
    assert.ok(html.includes('data-testid="workspace-decisions-refresh"'), "refresh button must render")
  })

  it("decisions tab renders visible MM/DD HH:mm request timestamps (decision-time-*)", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="decisions"
          onTabChange={() => {}}
          onClose={() => {}}
          initialData={{
            decisions: [
              { id: "d2", title: "야간 배포 승인", status: "pending", kind: "approval", createdAt: "2026-12-16T06:42:00+09:00", updatedAt: "2026-12-16T06:42:00+09:00" },
            ],
          }}
        />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="decision-time-d2"'), "decision row must render decision-time-* timestamp")
    assert.ok(html.includes("12/16 06:42"), "decision row must show MM/DD HH:mm request time")
    assert.ok(html.includes("tabular-nums"), "timestamp must use tabular-nums")
  })
})

describe("7-pack item 5: docs copy-link button", () => {
  it("buildWorkspaceDocsCopyLink builds mention-ready URLs", () => {
    assert.equal(
      buildWorkspaceDocsCopyLink("https://www.naia.land", "common", "a/b.md"),
      "https://www.naia.land/docs?source=common&path=a%2Fb.md",
    )
    assert.equal(
      buildWorkspaceDocsCopyLink("https://www.naia.land/", "s", ""),
      "https://www.naia.land/docs?source=s",
    )
  })

  it("copyTextToClipboard uses navigator.clipboard when available", async () => {
    const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")
    let written = ""
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: async (text: string) => { written = text } } },
      configurable: true,
      writable: true,
    })
    try {
      assert.equal(await copyTextToClipboard("hello"), true)
      assert.equal(written, "hello")
    } finally {
      if (prevDescriptor) Object.defineProperty(globalThis, "navigator", prevDescriptor)
      else delete (globalThis as Record<string, unknown>).navigator
    }
  })

  it("copyTextToClipboard returns false without any clipboard API", async () => {
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
    if (prevNavigator) delete (globalThis as Record<string, unknown>).navigator
    if (prevDocument) delete (globalThis as Record<string, unknown>).document
    try {
      assert.equal(await copyTextToClipboard("hello"), false)
    } finally {
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator)
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument)
    }
  })

  it("flat breadcrumb renders the copy-link button", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialData={{
            docs: {
              sources: [{ name: "s", label: "S" }],
              source: "s",
              path: "a/b",
              folders: [],
              files: [],
            },
          }}
        />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="workspace-docs-breadcrumb"'), "breadcrumb must render")
    assert.ok(html.includes('data-testid="workspace-docs-copy-link-btn"'), "copy button must render")
    assert.ok(html.includes("링크 복사"), "ko copy label must render")
  })

  it("open doc header renders the copy-link button", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="docs"
          onTabChange={() => {}}
          onClose={() => {}}
          initialSelectedDocKey="/d/s/a.md"
          initialData={{
            docs: { sources: [{ name: "s", label: "S" }], source: "s", path: "", folders: [], files: [] },
          }}
        />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="workspace-docs-copy-link-btn"'), "doc header copy button must render")
  })

  it("copied feedback uses the dedicated testid (interaction covered in browser UT)", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocsCopyLinkButton getLink={() => "https://www.naia.land/docs?source=s"} label="링크 복사" copiedLabel="복사됨" />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="workspace-docs-copy-link-btn"'), "copy button must render standalone")
    assert.ok(!html.includes("workspace-docs-copy-link-copied"), "copied feedback hidden before click")
  })
})
