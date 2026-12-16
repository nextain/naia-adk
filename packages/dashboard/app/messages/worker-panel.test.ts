import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  formatMemMb,
  formatPct,
  formatResetCountdown,
  formatStaleLabel,
  formatWorkerElapsed,
  groupWorkersByRole,
  maxSubscriptionUsedPct,
  readWorkerPanelOpen,
  summarizeWorkerPanel,
  workerBarTone,
  writeWorkerPanelOpen,
  type WorkspaceSubscriptionEntry,
  type WorkspaceWorkerUnit,
} from "./WorkerPanel.tsx"
import {
  classifyWorkStatus,
  makeClientRequestId,
  parsePortalLedgerSnapshot,
  parseSnapshotHost,
  parseSnapshotSubscription,
  parseSnapshotSubscriptions,
  parseSnapshotThresholds,
  parseSnapshotWorkers,
  sanitizeWorkerDocUrl,
  summarizeWorkspaceWork,
} from "./WorkspaceDrawer.tsx"

function unit(partial: Partial<WorkspaceWorkerUnit> & { unit: string }): WorkspaceWorkerUnit {
  return {
    role: partial.role ?? "minho",
    description: partial.description ?? null,
    startedAt: partial.startedAt ?? null,
    cpuPct: partial.cpuPct ?? null,
    memMb: partial.memMb ?? null,
    ...partial,
  }
}

describe("worker panel pure helpers", () => {
  it("formats elapsed time in Korean units", () => {
    const now = Date.parse("2026-12-11T03:00:00Z")
    assert.equal(formatWorkerElapsed(null, now), null)
    assert.equal(formatWorkerElapsed("garbage", now), null)
    assert.equal(formatWorkerElapsed("2026-12-11T02:59:30Z", now), "방금")
    assert.equal(formatWorkerElapsed("2026-12-11T02:15:00Z", now), "45분")
    assert.equal(formatWorkerElapsed("2026-12-11T00:00:00Z", now), "3시간")
    assert.equal(formatWorkerElapsed("2026-12-11T00:30:00Z", now), "2시간 30분")
    assert.equal(formatWorkerElapsed("2026-12-08T03:00:00Z", now), "3일")
  })

  it("tones bars by server-provided warning threshold only", () => {
    assert.equal(workerBarTone(null, 80), "idle")
    assert.equal(workerBarTone(79.9, 80), "ok")
    assert.equal(workerBarTone(80, 80), "warn")
    assert.equal(workerBarTone(95, null), "ok")
  })

  it("summarizes collapsed line with dashes for missing values", () => {
    assert.equal(
      summarizeWorkerPanel({ workerCount: 7, maxSubagents: 24, cpuPct: 60, ramPct: 35.9, maxDiskPct: 87.6, maxSubPct: 20, locale: "ko" }),
      "일꾼 7/24 · CPU 60% · RAM 36% · 디스크 88% · 구독 사용 20%",
    )
    assert.equal(
      summarizeWorkerPanel({ workerCount: 0, maxSubagents: null, cpuPct: null, ramPct: null, maxDiskPct: null, maxSubPct: null, locale: "en" }),
      "Workers 0 · CPU – · RAM – · Disk – · Plan used –",
    )
  })

  it("formats memory and percent", () => {
    assert.equal(formatMemMb(792.4), "792.4 MB")
    assert.equal(formatMemMb(2048), "2.0 GB")
    assert.equal(formatMemMb(null), null)
    assert.equal(formatPct(87.55), "88%")
    assert.equal(formatPct(null), "–")
  })

  it("groups workers by role, keeping configured roles with zero units", () => {
    const groups = groupWorkersByRole(
      [unit({ unit: "w-minho-a" }), unit({ unit: "q-jina-b", role: "jina" }), unit({ unit: "w-zzz", role: "zzz" })],
      ["minho", "jina", "jun"],
    )
    assert.deepEqual(groups.map((g) => [g.role, g.units.length]), [
      ["minho", 1],
      ["jina", 1],
      ["jun", 0],
      ["zzz", 1],
    ])
  })

  it("labels a stale host snapshot with the Seoul HH:MM (L3)", () => {
    const now = Date.parse("2026-12-11T03:00:00Z")
    assert.equal(formatStaleLabel("2026-12-11T02:10:00Z", 600, now, "ko"), "낡음(마지막 11:10)")
    assert.equal(formatStaleLabel("2026-12-11T02:10:00Z", 600, now, "en"), "stale (last 11:10)")
    // fresh, missing, or invalid inputs show nothing
    assert.equal(formatStaleLabel("2026-12-11T02:55:00Z", 600, now, "ko"), null)
    assert.equal(formatStaleLabel(null, 600, now, "ko"), null)
    assert.equal(formatStaleLabel("2026-12-11T02:10:00Z", null, now, "ko"), null)
    assert.equal(formatStaleLabel("2026-12-11T02:10:00Z", 0, now, "ko"), null)
    assert.equal(formatStaleLabel("garbage", 600, now, "ko"), null)
  })

  it("persists the collapsed/expanded toggle in localStorage (L2)", () => {
    const KEY = "ax-worker-panel-open"
    const g = globalThis as unknown as Record<string, unknown>
    const prevWindow = g.window
    const store = new Map<string, string>()
    g.window = {
      localStorage: {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => { store.set(k, String(v)) },
        removeItem: (k: string) => { store.delete(k) },
      },
    }
    try {
      // default closed
      assert.equal(readWorkerPanelOpen(KEY), false)
      // toggle open -> persisted
      writeWorkerPanelOpen(KEY, !readWorkerPanelOpen(KEY))
      assert.equal(readWorkerPanelOpen(KEY), true)
      assert.equal(store.get(KEY), "1")
      // toggle closed -> persisted
      writeWorkerPanelOpen(KEY, !readWorkerPanelOpen(KEY))
      assert.equal(readWorkerPanelOpen(KEY), false)
      assert.equal(store.get(KEY), "0")
      // reopen restores from storage
      writeWorkerPanelOpen(KEY, true)
      assert.equal(readWorkerPanelOpen(KEY), true)
    } finally {
      if (prevWindow === undefined) delete g.window
      else g.window = prevWindow
    }
  })
})

describe("workspace drawer snapshot parsers (server JSON -> screen, L2)", () => {
  const serverJson = () => ({
    items: [],
    liveThreads: [],
    maxSubagents: 24,
    activeSubagents: 7,
    workerUnits: [
      { unit: "w-minho-a", role: "minho", description: "카드 제목", startedAt: "2026-12-11T02:00:00Z", cpuPct: 5.5, memMb: 100 },
      { unit: "w-minho-a", role: "minho", description: "dup", startedAt: null, cpuPct: 1, memMb: 1 },
      { unit: "", role: "minho", description: "bad", startedAt: null, cpuPct: 1, memMb: 1 },
    ],
    hostStats: {
      cpu: { cores: 16, load1: 2.0, load5: 1.0, busyPct: 55.5 },
      ram: { totalMb: 8000, usedMb: 4000, availMb: 4000, pct: 50 },
      disks: [{ mount: "/", totalGb: 100, usedGb: 87.6, pct: 87.6 }],
      observedAt: "2026-12-11T02:10:00Z",
    },
    subscription: { museWindowPct: 6, museWeeklyPct: 20, stale: false, reason: null, observedAt: "2026-12-11T02:10:00Z" },
    thresholds: { cpuPct: 80, ramPct: 85, diskPct: 90, subPct: null, staleAfterSec: 600 },
    roles: ["minho", "jina"],
  })

  it("parses the full panel snapshot, including real issue slots", () => {
    const snap = parsePortalLedgerSnapshot(serverJson())
    assert.equal(snap.maxSubagents, 24)
    assert.equal(snap.activeSubagents, 7)
    assert.deepEqual(snap.roles, ["minho", "jina"])
    assert.equal(snap.workers.length, 1)
    assert.equal(snap.workers[0].description, "카드 제목")
    assert.equal(snap.host?.cpu.busyPct, 55.5)
    assert.equal(snap.subscription?.museWeeklyPct, 20)
    assert.deepEqual(snap.thresholds, { cpuPct: 80, ramPct: 85, diskPct: 90, subPct: null, staleAfterSec: 600 })
  })

  it("preserves zero slots and systemd probe errors, preserves cardId/parentCardId, filters reserved roles, and sanitizes worker links", () => {
    const snap = parsePortalLedgerSnapshot({
      ...serverJson(),
      activeSubagents: 0,
      systemdProbeOk: false,
      roles: ["minho", "jina", "runtime-status", "watch-state"],
      workerUnits: [
        {
          unit: "worker-one",
          role: "minho",
          title: "Task",
          stage: "impl",
          docUrl: "/docs?tab=developer&source=adk&path=guide.md",
          originUrl: "javascript:alert(1)",
          cardId: "w-minho-1",
          parentCardId: "w-parent-0",
        },
        {
          unit: "worker-two",
          role: "jina",
          title: "Short & origin",
          stage: "design",
          doc_url: "/d/df7f2d",
          origin_url: "/messages?channel=ch-1&msg=01M9ABC",
          card_id: "w-jina-2",
          parent_card_id: "w-parent-1",
        },
        {
          unit: "worker-three",
          role: "jina",
          title: "External https",
          stage: "fix",
          docUrl: "https://ax.example.test/d/df7f2d",
          originUrl: "https://ax.example.test/messages?channel=ch-1&msg=01M9XYZ",
        },
        { unit: "reserved", role: "runtime-status", title: "runtime" },
      ],
    })
    assert.equal(snap.activeSubagents, 0)
    assert.equal(snap.systemdProbeOk, false)
    assert.deepEqual(snap.roles, ["minho", "jina"])
    assert.equal(snap.workers.length, 3)
    assert.equal(snap.workers[0].stage, "impl")
    assert.equal(snap.workers[0].docUrl, "/docs?tab=developer&source=adk&path=guide.md")
    assert.equal(snap.workers[0].originUrl, null)
    assert.equal(snap.workers[0].cardId, "w-minho-1")
    assert.equal(snap.workers[0].parentCardId, "w-parent-0")
    assert.equal(snap.workers[1].docUrl, "/d/df7f2d")
    assert.equal(snap.workers[1].originUrl, "/messages?channel=ch-1&msg=01M9ABC")
    assert.equal(snap.workers[1].cardId, "w-jina-2")
    assert.equal(snap.workers[1].parentCardId, "w-parent-1")
    assert.equal(snap.workers[2].docUrl, "https://ax.example.test/d/df7f2d")
    assert.equal(snap.workers[2].originUrl, "https://ax.example.test/messages?channel=ch-1&msg=01M9XYZ")
  })

  it("sanitizeWorkerDocUrl allows safe portal/short/messages/https URLs and rejects traversal, protocol-relative, and dangerous schemes", () => {
    assert.equal(sanitizeWorkerDocUrl("/docs?source=adk&path=common%2Fspec.md"), "/docs?source=adk&path=common%2Fspec.md")
    assert.equal(sanitizeWorkerDocUrl("/d/df7f2d"), "/d/df7f2d")
    assert.equal(sanitizeWorkerDocUrl("/d/common/spec.md"), "/d/common/spec.md")
    assert.equal(sanitizeWorkerDocUrl("/messages?channel=ch-1&msg=m1"), "/messages?channel=ch-1&msg=m1")
    assert.equal(sanitizeWorkerDocUrl("https://ax.example.test/d/df7f2d"), "https://ax.example.test/d/df7f2d")

    assert.equal(sanitizeWorkerDocUrl("javascript:alert(1)"), null)
    assert.equal(sanitizeWorkerDocUrl("data:text/html,<script>alert(1)</script>"), null)
    assert.equal(sanitizeWorkerDocUrl("http://insecure.example.test/d/df7f2d"), null)
    assert.equal(sanitizeWorkerDocUrl("//evil.example.test/d/df7f2d"), null)
    assert.equal(sanitizeWorkerDocUrl("/d/common/../secret.md"), null)
    assert.equal(sanitizeWorkerDocUrl("/d/common/%2e%2e/secret.md"), null)
    assert.equal(sanitizeWorkerDocUrl("/docs?source=adk&path=..%2Fsecret.md"), null)
    assert.equal(sanitizeWorkerDocUrl("https://ax.example.test/a/../secret"), null)
    assert.equal(sanitizeWorkerDocUrl("https://user:pass@ax.example.test/d/df7f2d"), null)
  })

  it("preserves in_progress, review_pending, and interrupted in WorkspaceDrawer snapshot parsing and status classification", () => {
    const snap = parsePortalLedgerSnapshot({
      items: [
        { id: "c-ip", role: "minho", title: "In progress task", status: "in_progress", workerName: "w-1" },
        { id: "c-rp", role: "jina", title: "Review pending task", status: "review_pending", workerName: "w-2" },
        { id: "c-int", role: "jun", title: "Interrupted task", status: "interrupted" },
        { id: "c-done", role: "minho", title: "Done task", status: "done" },
      ],
      summary: {
        total: 4,
        waiting: 0,
        open: 0,
        in_progress: 1,
        waiting_human: 0,
        escalated_human: 0,
        interrupted: 1,
        review_pending: 1,
        done: 1,
        dropped: 0,
        processing: 2,
      },
      roles: ["minho", "jina", "jun"],
    })
    assert.deepEqual(snap.items.map((i) => i.id), ["c-ip", "c-rp", "c-int", "c-done"])
    assert.deepEqual(snap.liveThreads.map((t) => t.id), ["c-ip", "c-rp"])
    assert.equal(snap.summary?.in_progress, 1)
    assert.equal(snap.summary?.review_pending, 1)
    assert.equal(snap.summary?.interrupted, 1)
    assert.equal(classifyWorkStatus("in_progress"), "inProgress")
    assert.equal(classifyWorkStatus("review_pending"), "inProgress")
    assert.equal(classifyWorkStatus("interrupted"), "interrupted")
    const local = summarizeWorkspaceWork(snap.items)
    assert.equal(local.inProgress, 2)
    assert.equal(local.interrupted, 1)
    assert.equal(local.done, 1)
  })

  it("makeClientRequestId falls back cleanly when crypto.randomUUID is unavailable in non-HTTPS contexts", () => {
    const origCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto")
    try {
      Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined })
      const fallback = makeClientRequestId("work")
      assert.match(fallback, /^work-[a-z0-9]+-[a-z0-9]+$/)
    } finally {
      if (origCrypto) Object.defineProperty(globalThis, "crypto", origCrypto)
    }
  })

  it("drops invalid issue slots, hosts, and subscriptions", () => {
    assert.equal(parsePortalLedgerSnapshot({ ...serverJson(), activeSubagents: "x" }).activeSubagents, null)
    assert.equal(parsePortalLedgerSnapshot({ ...serverJson(), activeSubagents: -1 }).activeSubagents, null)
    assert.equal(parsePortalLedgerSnapshot({ ...serverJson(), activeSubagents: 2.5 }).activeSubagents, null)
    assert.equal(parsePortalLedgerSnapshot({ ...serverJson(), hostStats: null }).host, null)
    assert.equal(parsePortalLedgerSnapshot({ ...serverJson(), subscription: { a: 1 } }).subscription?.museWindowPct, null)
    assert.deepEqual(parsePortalLedgerSnapshot({}).thresholds,
      { cpuPct: null, ramPct: null, diskPct: null, subPct: null, staleAfterSec: null })
  })

  it("dedupes worker units and validates each parser", () => {
    assert.equal(parseSnapshotWorkers(serverJson()).length, 1)
    assert.deepEqual(parseSnapshotWorkers({}), [])
    assert.equal(parseSnapshotThresholds(serverJson()).staleAfterSec, 600)
    assert.equal(parseSnapshotThresholds({ thresholds: { staleAfterSec: -3 } }).staleAfterSec, null)
    assert.equal(parseSnapshotThresholds({ thresholds: { staleAfterSec: 0 } }).staleAfterSec, null)
    assert.equal(parseSnapshotHost(serverJson())?.disks.length, 1)
    assert.equal(parseSnapshotHost({ hostStats: null }), null)
    assert.equal(parseSnapshotSubscription(serverJson())?.museWindowPct, 6)
    assert.equal(parseSnapshotSubscription({}), null)
  })
})

describe("multi-provider subscriptions[] snapshot parsing (Tier 3)", () => {
  const multiJson = () => ({
    subscriptions: [
      {
        provider: "agy-gemini",
        modelGroup: "Gemini 4",
        windowUsedPct: 9,
        weeklyUsedPct: 37,
        windowRemainingPct: 91,
        weeklyRemainingPct: 63,
        windowResetAt: "2026-12-15T05:00:00Z",
        weeklyResetAt: "2026-12-20T00:00:00Z",
        stale: false,
        reason: null,
        observedAt: "2026-12-15T02:10:00Z",
      },
      {
        provider: "Muse",
        model_group: "Sonnet",
        window_used_pct: 45,
        weekly_used_pct: 60,
        window_remaining_pct: 55,
        weekly_remaining_pct: 40,
        window_reset_at: "2026-12-15T06:00:00Z",
        weekly_reset_at: "2026-12-21T00:00:00Z",
        stale: false,
        reason: null,
        observed_at: "2026-12-15T02:10:00Z",
      },
      {
        provider: "codex",
        modelGroup: "GPT-5.3-Codex",
        muse_window_pct: 12,
        muse_weekly_pct: 30,
        remaining_window_pct: 88,
        remaining_weekly_pct: 70,
        stale: true,
        reason: "quota paused",
        observedAt: "2026-12-15T01:00:00Z",
      },
      { provider: "" },
      { provider: "   " },
      { provider: 123 },
      null,
      "gemini",
      { modelGroup: "no provider at all" },
    ],
  })

  it("parses camelCase and snake_case entries, drops malformed rows", () => {
    const parsed = parseSnapshotSubscriptions(multiJson())
    assert.equal(parsed.length, 3)
    assert.equal(parsed[0].provider, "agy-gemini")
    assert.equal(parsed[0].modelGroup, "Gemini 4")
    assert.equal(parsed[0].windowUsedPct, 9)
    assert.equal(parsed[0].weeklyRemainingPct, 63)
    assert.equal(parsed[0].windowResetAt, "2026-12-15T05:00:00Z")
    assert.equal(parsed[0].stale, false)
    // snake_case entry
    assert.equal(parsed[1].provider, "Muse")
    assert.equal(parsed[1].modelGroup, "Sonnet")
    assert.equal(parsed[1].windowUsedPct, 45)
    assert.equal(parsed[1].windowRemainingPct, 55)
    assert.equal(parsed[1].windowResetAt, "2026-12-15T06:00:00Z")
    // legacy muse_* key fallbacks + stale flag
    assert.equal(parsed[2].provider, "codex")
    assert.equal(parsed[2].windowUsedPct, 12)
    assert.equal(parsed[2].windowRemainingPct, 88)
    assert.equal(parsed[2].stale, true)
    assert.equal(parsed[2].reason, "quota paused")
  })

  it("returns [] for missing, non-array, or empty subscriptions", () => {
    assert.deepEqual(parseSnapshotSubscriptions({}), [])
    assert.deepEqual(parseSnapshotSubscriptions({ subscriptions: null }), [])
    assert.deepEqual(parseSnapshotSubscriptions({ subscriptions: "agy-gemini" }), [])
    assert.deepEqual(parseSnapshotSubscriptions({ subscriptions: [] }), [])
  })

  it("stores subscriptions on the portal snapshot while preserving the legacy single-object fallback", () => {
    const snap = parsePortalLedgerSnapshot({
      ...multiJson(),
      subscription: { provider: "agy-gemini", museWindowPct: 9, museWeeklyPct: 37, stale: false, reason: null, observedAt: "2026-12-15T02:10:00Z" },
    })
    assert.equal(snap.subscriptions.length, 3)
    assert.equal(snap.subscriptions[0].provider, "agy-gemini")
    assert.equal(snap.subscription?.museWindowPct, 9)
    // no subscriptions key -> empty array, legacy still parsed
    const legacyOnly = parsePortalLedgerSnapshot({
      subscription: { museWindowPct: 6, museWeeklyPct: 20, stale: false, reason: null, observedAt: "2026-12-11T02:10:00Z" },
    })
    assert.deepEqual(legacyOnly.subscriptions, [])
    assert.equal(legacyOnly.subscription?.museWeeklyPct, 20)
  })
})

describe("subscription reset countdown (pure helper)", () => {
  const now = Date.parse("2026-12-15T00:00:00Z")

  it("formats days+hours, hours+minutes, and minutes-only in ko and en", () => {
    const d4h19 = new Date(now + ((4 * 24 + 19) * 3600 + 5 * 60) * 1000).toISOString()
    assert.equal(formatResetCountdown(d4h19, now, "en"), "4d 19h")
    assert.equal(formatResetCountdown(d4h19, now, "ko"), "4일 19시간 후 초기화")
    const h2m54 = new Date(now + (2 * 3600 + 54 * 60) * 1000).toISOString()
    assert.equal(formatResetCountdown(h2m54, now, "en"), "2h 54m")
    assert.equal(formatResetCountdown(h2m54, now, "ko"), "2시간 54분 후 초기화")
    const m18 = new Date(now + 18 * 60 * 1000).toISOString()
    assert.equal(formatResetCountdown(m18, now, "en"), "18m")
    assert.equal(formatResetCountdown(m18, now, "ko"), "18분 후 초기화")
  })

  it("returns null for past, present, invalid, or missing ISO", () => {
    assert.equal(formatResetCountdown(new Date(now - 1000).toISOString(), now, "en"), null)
    assert.equal(formatResetCountdown(new Date(now).toISOString(), now, "ko"), null)
    assert.equal(formatResetCountdown("garbage", now, "ko"), null)
    assert.equal(formatResetCountdown(null, now, "en"), null)
    assert.equal(formatResetCountdown("", now, "ko"), null)
  })
})

describe("multi-provider maxSubPct prefers fresh entries", () => {
  const entry = (partial: Partial<WorkspaceSubscriptionEntry> & { provider: string }): WorkspaceSubscriptionEntry => ({
    modelGroup: null,
    windowUsedPct: null,
    weeklyUsedPct: null,
    windowRemainingPct: null,
    weeklyRemainingPct: null,
    windowResetAt: null,
    weeklyResetAt: null,
    stale: false,
    reason: null,
    observedAt: null,
    ...partial,
  })

  it("ignores stale entries when any fresh entry exists", () => {
    const subs = [
      entry({ provider: "agy-gemini", windowUsedPct: 9, weeklyUsedPct: 37 }),
      entry({ provider: "Muse", windowUsedPct: 95, weeklyUsedPct: 90, stale: true }),
    ]
    assert.equal(maxSubscriptionUsedPct(subs, null), 37)
  })

  it("falls back to stale entries when every entry is stale", () => {
    const subs = [entry({ provider: "codex", windowUsedPct: 95, weeklyUsedPct: 90, stale: true })]
    assert.equal(maxSubscriptionUsedPct(subs, null), 95)
  })

  it("falls back to the legacy single subscription when subscriptions[] is empty", () => {
    assert.equal(
      maxSubscriptionUsedPct([], { museWindowPct: 6, museWeeklyPct: 20, stale: false, reason: null, observedAt: null }),
      20,
    )
    assert.equal(maxSubscriptionUsedPct([], null), null)
    assert.equal(maxSubscriptionUsedPct([], { museWindowPct: null, museWeeklyPct: null, stale: false, reason: "down", observedAt: null }), null)
  })
})
