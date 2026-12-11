import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  formatMemMb,
  formatPct,
  formatWorkerElapsed,
  groupWorkersByRole,
  summarizeWorkerPanel,
  workerBarTone,
  type WorkspaceWorkerUnit,
} from "./WorkerPanel.tsx"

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
})
