import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { WorkerPanel } from "./WorkerPanel.tsx"
import type { WorkspaceHostStats, WorkspaceSubscription, WorkspaceSubscriptionEntry, WorkspaceThresholds } from "./WorkerPanel.tsx"

const host: WorkspaceHostStats = {
  cpu: { cores: 16, load1: 2.5, load5: 1.5, busyPct: 60 },
  ram: { totalMb: 8000, usedMb: 6000, availMb: 2000, pct: 75 },
  disks: [{ mount: "/", totalGb: 100, usedGb: 87.6, pct: 87.6 }],
  observedAt: "2026-12-11T02:10:00Z",
}

const subscription: WorkspaceSubscription = {
  museWindowPct: 6,
  museWeeklyPct: 20,
  stale: false,
  reason: null,
  observedAt: "2026-12-11T02:10:00Z",
}

const thresholds: WorkspaceThresholds = { cpuPct: 80, ramPct: 85, diskPct: 90, subPct: 85, staleAfterSec: null }

describe("worker panel render contract", () => {
  it("keeps the live-threads test ids, count badge, and one-line summary when collapsed", () => {
    const html = renderToStaticMarkup(
      <WorkerPanel
        workers={[{ unit: "w-minho-a", role: "minho", description: "run a", startedAt: "2026-12-11T02:00:00Z", cpuPct: 5, memMb: 100 }]}
        host={host}
        subscription={subscription}
        thresholds={thresholds}
        maxSubagents={24}
        roles={["minho", "jina"]}
        issueSlotCount={4}
        locale="ko"
        open={false}
        onToggle={() => {}}
      />,
    )
    assert.match(html, /data-testid="workspace-work-live-threads"/)
    assert.match(html, /data-testid="workspace-work-live-threads-count"/)
    assert.match(html, /data-testid="workspace-work-live-threads-toggle"/)
    assert.match(html, /1\s*\/\s*24/)
    assert.match(html, /data-testid="workspace-worker-panel-summary"/)
    assert.match(html, /일꾼 1\/24/)
    // collapsed: no role rows, no bars
    assert.doesNotMatch(html, /workspace-worker-panel-role-/)
    assert.doesNotMatch(html, /workspace-worker-panel-cpu/)
  })

  it("expands role groups with a zero-worker notice, bars, and issue-slot line", () => {
    const hotHost: WorkspaceHostStats = { ...host, cpu: { ...host.cpu, busyPct: 90 } }
    const html = renderToStaticMarkup(
      <WorkerPanel
        workers={[{ unit: "w-minho-a", role: "minho", description: "run a", startedAt: "2026-12-11T02:00:00Z", cpuPct: 5, memMb: 2048 }]}
        host={hotHost}
        subscription={subscription}
        thresholds={thresholds}
        maxSubagents={24}
        roles={["minho", "jina"]}
        issueSlotCount={4}
        locale="ko"
        open={true}
        onToggle={() => {}}
      />,
    )
    assert.match(html, /data-testid="workspace-worker-panel-role-minho"/)
    assert.match(html, /data-testid="workspace-worker-panel-role-jina"/)
    assert.match(html, /도는 일꾼 없음/)
    assert.match(html, /w-minho-a/)
    assert.match(html, /data-testid="workspace-worker-panel-cpu"/)
    assert.match(html, /data-testid="workspace-worker-panel-ram"/)
    assert.match(html, /data-testid="workspace-worker-panel-disk"/)
    assert.match(html, /data-testid="workspace-worker-panel-sub"/)
    assert.match(html, /이슈 칸 4 \/ 24/)
    // cpu 90 >= warn 80 renders the warn tone
    assert.match(html, /bg-amber-400/)
  })

  it("renders staged worker links for sanitized portal/https paths, rejects unsafe schemes, and distinguishes probe failure from zero workers", () => {
    const html = renderToStaticMarkup(
      <WorkerPanel
        workers={[{ unit: "unit-a", role: "role-a", description: "worker", startedAt: null, cpuPct: null, memMb: null, title: "Implement endpoint", stage: "impl", docUrl: "/docs?tab=developer&source=adk&path=guide.md", originUrl: "javascript:alert(1)" }, { unit: "unit-b", role: "role-a", description: "short", startedAt: null, cpuPct: null, memMb: null, title: "Design review", stage: "design", docUrl: "/d/df7f2d", originUrl: "/messages?channel=ch-1&msg=m1" }, { unit: "unit-c", role: "role-a", description: "https", startedAt: null, cpuPct: null, memMb: null, title: "External", stage: "impl", docUrl: "https://ax.example.test/d/abc123", originUrl: "//evil.example/raw" }, { unit: "unit-reserved", role: "runtime-status", description: "snapshot", startedAt: null, cpuPct: null, memMb: null }] }
        host={null} subscription={null} thresholds={thresholds} maxSubagents={12} roles={["role-a", "runtime-status"]}
        issueSlotCount={0} systemdProbeOk={false} locale="en" open={true} onToggle={() => {}}
      />,
    )
    assert.match(html, /\[impl\] Implement endpoint/)
    assert.match(html, /href="\/docs\?tab=developer&amp;source=adk&amp;path=guide.md"/)
    assert.match(html, /href="\/d\/df7f2d"/)
    assert.match(html, /href="\/messages\?channel=ch-1&amp;msg=m1"/)
    assert.match(html, /href="https:\/\/ax\.example\.test\/d\/abc123"/)
    assert.doesNotMatch(html, /javascript:|evil\.example|unit-reserved|workspace-worker-panel-role-runtime-status/)
    assert.match(html, /workspace-systemd-probe-error/)
    assert.match(html, /Issue slots 0 \/ 12/)
    assert.doesNotMatch(html, /No running workers/)
  })

  it("renders missing host and subscription without crashing (mobile-safe truncate classes kept)", () => {
    const html = renderToStaticMarkup(
      <WorkerPanel
        workers={[]}
        host={null}
        subscription={null}
        thresholds={null}
        maxSubagents={null}
        roles={["minho"]}
        issueSlotCount={null}
        locale="en"
        open={true}
        onToggle={() => {}}
      />,
    )
    assert.match(html, /Workers 0 · CPU –/)
    assert.match(html, /No running workers\./)
    assert.match(html, /Issue slots –/)
    assert.match(html, /truncate/)
    assert.doesNotMatch(html, /workspace-worker-panel-stale/)
  })

  it("displays probe failures distinctly from an idle zero issue-slot count", () => {
    const html = renderToStaticMarkup(
      <WorkerPanel workers={[]} host={null} subscription={null} thresholds={null} maxSubagents={null} roles={["minho"]} issueSlotCount={0} systemdProbeOk={false} locale="en" open={true} onToggle={() => {}} />,
    )
    assert.match(html, /Issue slots 0/)
    assert.match(html, /workspace-systemd-probe-error/)
    assert.doesNotMatch(html, /No running workers\./)
  })

  it("renders staged worker links only for sanitized portal/https paths and hides reserved role cards", () => {
    const html = renderToStaticMarkup(
      <WorkerPanel
        workers={[
          { unit: "unit-a", role: "role-a", description: "worker", startedAt: null, cpuPct: null, memMb: null, title: "Implement endpoint", stage: "impl", docUrl: "/docs?tab=developer&source=adk&path=guide.md", originUrl: "data:text/html,<script>alert(1)</script>" },
          { unit: "unit-reserved", role: "runtime-status", description: "snapshot", startedAt: null, cpuPct: null, memMb: null },
        ]}
        host={null} subscription={null} thresholds={thresholds} maxSubagents={12} roles={["role-a", "runtime-status"]}
        issueSlotCount={0} systemdProbeOk={true} locale="en" open={true} onToggle={() => {}}
      />,
    )
    assert.match(html, /\[impl\] Implement endpoint/)
    assert.match(html, /href="\/docs\?tab=developer&amp;source=adk&amp;path=guide.md"/)
    assert.doesNotMatch(html, /data:text\/html|unit-reserved|workspace-worker-panel-role-runtime-status/)
    assert.match(html, /Issue slots 0 \/ 12/)
  })

  it("shows the real issue slots and a stale line when the host snapshot is old", () => {
    const staleThresholds: WorkspaceThresholds = { cpuPct: 80, ramPct: 85, diskPct: 90, subPct: 85, staleAfterSec: 600 }
    const html = renderToStaticMarkup(
      <WorkerPanel
        workers={[{ unit: "w-minho-a", role: "minho", description: "카드 제목", startedAt: "2026-12-11T02:00:00Z", cpuPct: 5, memMb: 100 }]}
        host={{ ...host, observedAt: "2020-01-01T00:00:00Z" }}
        subscription={subscription}
        thresholds={staleThresholds}
        maxSubagents={24}
        roles={["minho", "jina"]}
        issueSlotCount={7}
        locale="ko"
        open={true}
        onToggle={() => {}}
      />,
    )
    assert.match(html, /이슈 칸 7 \/ 24/)
    assert.match(html, /data-testid="workspace-worker-panel-stale"/)
    assert.match(html, /낡음\(마지막 \d{2}:\d{2}\)/)
    // human-readable description, not the raw command line
    assert.match(html, /카드 제목/)
  })

  it("drawer hosts the worker panel toggle, collapsed with a summary by default", async () => {
    // L4: the Drawer wires open/onToggle into WorkerPanel; in node (no
    // localStorage) it starts collapsed, so the toggle and the one-line
    // summary render but no role rows do.
    const { WorkspaceDrawer } = await import("./WorkspaceDrawer.tsx")
    const { I18nProvider } = await import("../i18n/provider.tsx")
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer tab="work" onTabChange={() => {}} onClose={() => {}} />
      </I18nProvider>,
    )
    assert.match(html, /data-testid="workspace-work-live-threads-toggle"/)
    assert.match(html, /data-testid="workspace-worker-panel-summary"/)
    assert.doesNotMatch(html, /workspace-worker-panel-role-/)
  })

  it("renders subscription provider name and remaining % in ko and en when present", () => {
    const multiSub: WorkspaceSubscription = {
      provider: "agy-gemini",
      museWindowPct: 10,
      museWeeklyPct: 37,
      remainingWindowPct: 90,
      remainingWeeklyPct: 63,
      stale: false,
      reason: null,
      observedAt: "2026-12-15T02:10:00Z",
    }

    const koHtml = renderToStaticMarkup(
      <WorkerPanel
        workers={[]}
        host={host}
        subscription={multiSub}
        thresholds={thresholds}
        maxSubagents={8}
        roles={["minho"]}
        issueSlotCount={0}
        locale="ko"
        open={true}
        onToggle={() => {}}
      />,
    )
    assert.match(koHtml, /Gemini 4 · Window 10% \(잔여 90%\) · Weekly 37% \(잔여 63%\)/)

    const enHtml = renderToStaticMarkup(
      <WorkerPanel
        workers={[]}
        host={host}
        subscription={multiSub}
        thresholds={thresholds}
        maxSubagents={8}
        roles={["minho"]}
        issueSlotCount={0}
        locale="en"
        open={true}
        onToggle={() => {}}
      />,
    )
    assert.match(enHtml, /Gemini 4 · Window 10% \(90% left\) · Weekly 37% \(63% left\)/)
  })
})

describe("worker panel multi-provider subscriptions[] render contract", () => {
  const futureWindow = new Date(Date.now() + (2 * 3600 + 54 * 60 + 30) * 1000).toISOString()
  const futureWeekly = new Date(Date.now() + ((4 * 24 + 19) * 3600 + 30 * 60) * 1000).toISOString()

  const multiSubs = (): WorkspaceSubscriptionEntry[] => [
    {
      provider: "agy-gemini",
      modelGroup: "Gemini 4",
      windowUsedPct: 9,
      weeklyUsedPct: 37,
      windowRemainingPct: 91,
      weeklyRemainingPct: 63,
      windowResetAt: futureWindow,
      weeklyResetAt: futureWeekly,
      stale: false,
      reason: null,
      observedAt: "2026-12-15T02:10:00Z",
    },
    {
      provider: "Muse",
      modelGroup: "Sonnet",
      windowUsedPct: 45,
      weeklyUsedPct: 60,
      windowRemainingPct: 55,
      weeklyRemainingPct: 40,
      windowResetAt: futureWindow,
      weeklyResetAt: futureWeekly,
      stale: true,
      reason: null,
      observedAt: "2026-12-15T02:10:00Z",
    },
    {
      provider: "codex",
      modelGroup: "GPT-5.3-Codex",
      windowUsedPct: null,
      weeklyUsedPct: null,
      windowRemainingPct: null,
      weeklyRemainingPct: null,
      windowResetAt: null,
      weeklyResetAt: null,
      stale: false,
      reason: "quota paused",
      observedAt: "2026-12-15T01:00:00Z",
    },
  ]

  const renderOpen = (locale: "ko" | "en", subscriptions: WorkspaceSubscriptionEntry[]) =>
    renderToStaticMarkup(
      <WorkerPanel
        workers={[]}
        host={host}
        subscription={subscription}
        subscriptions={subscriptions}
        thresholds={thresholds}
        maxSubagents={8}
        roles={["minho"]}
        issueSlotCount={0}
        locale={locale}
        open={true}
        onToggle={() => {}}
      />,
    )

  it("renders every provider card with remaining+used %, countdowns, and a stale badge in ko", () => {
    const html = renderOpen("ko", multiSubs())
    assert.match(html, /data-testid="workspace-worker-panel-subscriptions"/)
    assert.match(html, /data-testid="workspace-worker-panel-sub-entry-0"/)
    assert.match(html, /data-testid="workspace-worker-panel-sub-entry-1"/)
    assert.match(html, /data-testid="workspace-worker-panel-sub-entry-2"/)
    assert.match(html, /Gemini 4/)
    assert.match(html, /Muse/)
    assert.match(html, /Codex/)
    assert.match(html, /Sonnet/)
    assert.match(html, /5시간/)
    assert.match(html, /잔여 91% \(사용 9%\)/)
    assert.match(html, /주간/)
    assert.match(html, /잔여 63% \(사용 37%\)/)
    assert.match(html, /2시간 54분 후 초기화/)
    assert.match(html, /4일 19시간 후 초기화/)
    assert.match(html, /오래된 값/)
    assert.match(html, /quota paused/)
    // Plan (max) prefers the fresh max (60 from Muse weekly? no — Muse is stale, so fresh max 37)
    assert.match(html, /구독 \(최고\)/)
    // mobile-safe truncate classes kept, no stray horizontal-scroll wrappers
    assert.match(html, /min-w-0/)
    assert.match(html, /truncate/)
  })

  it("renders the same section in en with stale pill and countdowns", () => {
    const html = renderOpen("en", multiSubs())
    assert.match(html, /data-testid="workspace-worker-panel-subscriptions"/)
    assert.match(html, /5h/)
    assert.match(html, /91% left \(9% used\)/)
    assert.match(html, /Weekly/)
    assert.match(html, /63% left \(37% used\)/)
    assert.match(html, /2h 54m/)
    assert.match(html, /4d 19h/)
    assert.match(html, /stale/)
    assert.match(html, /Plan \(max\)/)
  })

  it("keeps legacy subscription-only rendering when subscriptions[] is empty", () => {
    const html = renderToStaticMarkup(
      <WorkerPanel
        workers={[]}
        host={host}
        subscription={subscription}
        thresholds={thresholds}
        maxSubagents={8}
        roles={["minho"]}
        issueSlotCount={0}
        locale="ko"
        open={true}
        onToggle={() => {}}
      />,
    )
    assert.match(html, /data-testid="workspace-worker-panel-sub"/)
    assert.doesNotMatch(html, /workspace-worker-panel-subscriptions/)
    assert.doesNotMatch(html, /workspace-worker-panel-sub-entry-/)
  })

  it("omits the subscriptions section when the panel is collapsed", () => {
    const html = renderToStaticMarkup(
      <WorkerPanel
        workers={[]}
        host={host}
        subscription={subscription}
        subscriptions={multiSubs()}
        thresholds={thresholds}
        maxSubagents={8}
        roles={["minho"]}
        issueSlotCount={0}
        locale="ko"
        open={false}
        onToggle={() => {}}
      />,
    )
    assert.doesNotMatch(html, /workspace-worker-panel-subscriptions/)
  })
})
