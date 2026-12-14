import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  formatMemMb,
  formatPct,
  formatStaleLabel,
  formatWorkerElapsed,
  groupWorkersByRole,
  readWorkerPanelOpen,
  summarizeWorkerPanel,
  workerBarTone,
  writeWorkerPanelOpen,
  type WorkspaceWorkerUnit,
} from "./WorkerPanel.tsx"
import {
  parsePortalLedgerSnapshot,
  parseSnapshotHost,
  parseSnapshotSubscription,
  parseSnapshotThresholds,
  parseSnapshotWorkers,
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
      "일꾼 7/24 · CPU 60% · RAM 36% · 디스크 88% · 구독 20%",
    )
    assert.equal(
      summarizeWorkerPanel({ workerCount: 0, maxSubagents: null, cpuPct: null, ramPct: null, maxDiskPct: null, maxSubPct: null, locale: "en" }),
      "Workers 0 · CPU – · RAM – · Disk – · Plan –",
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

  it("preserves zero slots and systemd probe errors, and sanitizes worker links", () => {
    const snap = parsePortalLedgerSnapshot({
      ...serverJson(),
      activeSubagents: 0,
      systemdProbeOk: false,
      workerUnits: [
        { unit: "worker-one", role: "minho", title: "Task", stage: "impl", docUrl: "/docs?tab=developer&source=adk&path=guide.md", originUrl: "javascript:alert(1)" },
        { unit: "reserved", role: "runtime-status", title: "runtime" },
      ],
    })
    assert.equal(snap.activeSubagents, 0)
    assert.equal(snap.systemdProbeOk, false)
    assert.equal(snap.workers.length, 1)
    assert.equal(snap.workers[0].stage, "impl")
    assert.equal(snap.workers[0].docUrl, "/docs?tab=developer&source=adk&path=guide.md")
    assert.equal(snap.workers[0].originUrl, null)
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
