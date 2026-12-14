import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { setLedgerLockOpenForTests } from "../../ledger-lock.mjs"
import { afterEach, describe, expect, it } from "vitest"
import {
  atomicJson,
  computeNextRunAt,
  isActiveWorkLedgerStatus,
  isSubagentWorkLedgerItem,
  isTodoWorkLedgerStatus,
  loadWorkLedgers,
  projectRecurrenceDates,
  withLock,
} from "../index.js"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "naia-work-sched-core-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("work-schedule recurrence & liveThreads", () => {
  it("does not chmod an already shared lock file and tolerates EPERM when group rw is present", async () => {
    const target = path.join(makeTempDir(), "shared.json")
    const lockFile = `${target}.lock`
    fs.writeFileSync(lockFile, "")
    fs.chmodSync(lockFile, 0o660)
    await expect(withLock(target, async () => "locked", { mode: 0o660 })).resolves.toBe("locked")
    const lockFs = await import("node:fs/promises")
    let chmodCalls = 0
    setLedgerLockOpenForTests(async (...args: any[]) => {
      const handle = await lockFs.open(...args as [any, any, any])
      handle.chmod = async (mode: number) => {
        chmodCalls++
        expect(mode).toBe(0o660)
        throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
      }
      return handle
    })
    await expect(withLock(target, async () => "locked", { mode: 0o660 })).resolves.toBe("locked")
    expect(chmodCalls).toBe(0)
    setLedgerLockOpenForTests(null)
    fs.chmodSync(lockFile, 0o600)
    setLedgerLockOpenForTests(async (...args: any[]) => {
      const handle = await lockFs.open(...args as [any, any, any])
      handle.chmod = async (mode: number) => {
        chmodCalls++
        expect(mode).toBe(0o660)
        await lockFs.chmod(lockFile, 0o660)
        throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
      }
      return handle
    })
    await expect(withLock(target, async () => "locked", { mode: 0o660 })).resolves.toBe("locked")
    expect(chmodCalls).toBe(1)
    setLedgerLockOpenForTests(null)
  })
  it("computes daily, weekly, monthly (clamped), quarterly, and clamped-range projections", () => {
    // Weekly Tue/Thu
    const weekly = projectRecurrenceDates(
      { every: "week", daysOfWeek: [2, 4], time: "14:00", timezone: "Asia/Seoul", anchorDate: "2026-12-01" },
      "2026-12-01",
      "2026-12-10",
    )
    expect(weekly).toEqual(["2026-12-01", "2026-12-03", "2026-12-08", "2026-12-10"])

    // Monthly day 31 clamps to Feb 28 in non-leap year 2027
    const nextFeb = computeNextRunAt(
      { every: "month", dayOfMonth: 31, time: "09:00", timezone: "Asia/Seoul", anchorDate: "2027-01-31" },
      "2027-01-31T01:00:00.000Z",
    )
    expect(nextFeb).toBe("2027-02-28T00:00:00.000Z")

    // Quarterly monthOfQuarter: 2, day 15
    const nextQ = computeNextRunAt(
      { every: "quarter", monthOfQuarter: 2, dayOfMonth: 15, time: "10:00", timezone: "Asia/Seoul", anchorDate: "2026-02-15" },
      "2026-02-15T02:00:00.000Z",
    )
    expect(nextQ).toBe("2026-05-15T01:00:00.000Z")

    // Range clamp to 62 days max
    const daily = projectRecurrenceDates(
      { every: "day", anchorDate: "2026-01-01" },
      "2026-01-01",
      "2026-12-31",
    )
    expect(daily.length).toBe(63) // inclusive 0..62
  })

  it("parses kind:worker running threads without double-counting drive.run.worker_id and preserves waiting semantics", async () => {
    const dir = makeTempDir()
    fs.mkdirSync(path.join(dir, "config"), { recursive: true })
    fs.mkdirSync(path.join(dir, ".agents/work/ledger"), { recursive: true })
    fs.writeFileSync(
      path.join(dir, "config/work-ledger.json"),
      JSON.stringify({ version: 1, roles: [{ role: "naia" }] }),
    )
    const now = Date.parse("2026-12-08T06:00:00.000Z")
    fs.writeFileSync(
      path.join(dir, ".agents/work/ledger/naia.json"),
      JSON.stringify({
        version: 1,
        role: "naia",
        publication: { max_subagents: 3 },
        items: [
          {
            id: "parent-driven",
            title: "블로그 선행 제작",
            status: "open",
            due: "2026-12-08T09:00:00.000Z",
            schedule_type: "recurring",
            schedule_scope: "agent",
            recurrence: { every: "week", daysOfWeek: [1], time: "14:00", timezone: "Asia/Seoul" },
            drive: { run: { worker_id: "w-101", ended_at: null } },
          },
          {
            id: "w-101",
            kind: "worker",
            parent: "parent-driven",
            name: "블로그 초안 워커",
            status: "running",
            tool: "claude",
            started: "2026-12-08T05:50:00.000Z",
            worker: null,
          },
          {
            id: "parent-finished-drive",
            title: "검토 대기 카드",
            status: "waiting_human",
            due: "2026-12-08T10:00:00.000Z",
            drive: { run: { worker_id: "w-old", ended_at: "2026-12-08T05:00:00.000Z" } },
          },
          {
            id: "recurring-wait",
            title: "화·목 웹툰 공개",
            status: "waiting",
            due: "2026-12-10T05:00:00.000Z",
            next_run_at: "2026-12-10T05:00:00.000Z",
            schedule_type: "recurring",
            schedule_scope: "agent",
            run_count: 4,
          },
        ],
      }),
    )

    const loaded = await loadWorkLedgers(dir, { env: {}, now })
    expect(loaded.warnings).toEqual([])
    expect(loaded.liveThreads).toHaveLength(1)
    expect(loaded.liveThreads[0]).toMatchObject({
      id: "w-101",
      role: "naia",
      parentId: "parent-driven",
      parentTitle: "블로그 선행 제작",
      workerName: "블로그 초안 워커",
      source: "worker_row",
    })
    expect(loaded.summary.processing).toBe(1)
    expect(loaded.summary.waiting).toBe(1)
    expect(loaded.summary.todoCount).toBe(2) // open + waiting_human (NOT waiting)
    expect(isActiveWorkLedgerStatus("waiting")).toBe(true)
    expect(isTodoWorkLedgerStatus("waiting")).toBe(false)

    // Parent card with finished drive is NOT misclassified as subagent
    const humanCard = loaded.items.find((i) => i.id === "parent-finished-drive")!
    expect(humanCard.workerName).toBeNull()
    expect(humanCard.activeWorkerName).toBeUndefined()
    expect(isSubagentWorkLedgerItem(humanCard)).toBe(false)
  })

  it("serializes writes via shared flock ledger-lock without unlinking lockfile", async () => {
    const dir = makeTempDir()
    const target = path.join(dir, "naia.json")
    const events: string[] = []
    await Promise.all([
      withLock(target, async () => {
        events.push("enter-1")
        await new Promise((r) => setTimeout(r, 30))
        await atomicJson(target, { step: 1 })
        events.push("exit-1")
      }, { timeoutSec: 5 }),
      withLock(target, async () => {
        events.push("enter-2")
        await new Promise((r) => setTimeout(r, 30))
        await atomicJson(target, { step: 2 })
        events.push("exit-2")
      }, { timeoutSec: 5 }),
    ])
    // Mutual exclusion: one critical section must completely finish before the other enters
    const firstOrder = JSON.stringify(events) === JSON.stringify(["enter-1", "exit-1", "enter-2", "exit-2"])
    const secondOrder = JSON.stringify(events) === JSON.stringify(["enter-2", "exit-2", "enter-1", "exit-1"])
    expect(firstOrder || secondOrder).toBe(true)
    expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ step: firstOrder ? 2 : 1 })
    expect(fs.existsSync(`${target}.lock`)).toBe(true)
  })
})
