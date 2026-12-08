import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createPortalWorkLedgerItem, LedgerWriteError, patchPortalWorkLedgerItem } from "../src/work-ledger-write.js"
import { queryPortalWorkLedger } from "../src/work-ledger-portal.js"

const tempDirs: string[] = []

function setupTempAdk(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "naia-ledger-write-"))
  tempDirs.push(dir)
  fs.mkdirSync(path.join(dir, "config"), { recursive: true })
  fs.mkdirSync(path.join(dir, ".agents/work/ledger"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, "config/work-ledger.json"),
    JSON.stringify({ version: 1, roles: [{ role: "naia" }, { role: "jina" }] }),
  )
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("work-ledger write API & recurring cycle", () => {
  it("creates recurring card with CLI scaffold, cycles waiting <-> open with idempotency, and projects calendar dates", async () => {
    const dir = setupTempAdk()
    const t0 = Date.parse("2026-12-07T00:00:00.000Z")

    const created = await createPortalWorkLedgerItem(
      dir,
      {
        id: "webtoon-pub",
        role: "naia",
        title: "에만퇴 화·목 공개",
        scheduleType: "recurring",
        scheduleScope: "agent",
        recurrence: { every: "week", daysOfWeek: [2, 4], time: "14:00", timezone: "Asia/Seoul", anchorDate: "2026-12-01" },
        regularScheduleId: "naia-webtoon-pub",
      },
      { env: {}, now: t0 },
    )
    expect(created.item.status).toBe("waiting")
    expect(created.item.schedule_type).toBe("recurring")
    expect(created.item.schedule_scope).toBe("agent")
    expect(created.item.due).toBe("2026-12-08T05:00:00.000Z")
    expect(created.item.next_run_at).toBe("2026-12-08T05:00:00.000Z")
    expect(created.item.from).toEqual({ msg_id: "", channel: "", quote: "" })

    // start_run: waiting -> open
    const started = await patchPortalWorkLedgerItem(
      dir,
      "naia",
      "webtoon-pub",
      { action: "start_run", runId: "r-1", workerName: "naia-pub-1" },
      { env: {}, now: Date.parse("2026-12-08T05:00:00.000Z") },
    )
    expect(started.item.status).toBe("open")

    // idempotent start_run retry with same runId succeeds
    const startedAgain = await patchPortalWorkLedgerItem(
      dir,
      "naia",
      "webtoon-pub",
      { action: "start_run", runId: "r-1" },
      { env: {}, now: Date.parse("2026-12-08T05:01:00.000Z") },
    )
    expect(startedAgain.item.status).toBe("open")

    // different runId while open -> 409
    await expect(
      patchPortalWorkLedgerItem(
        dir,
        "naia",
        "webtoon-pub",
        { action: "start_run", runId: "r-2" },
        { env: {}, now: Date.parse("2026-12-08T05:02:00.000Z") },
      ),
    ).rejects.toMatchObject({ statusCode: 409 })

    // finish_run: open -> waiting (NOT done), increments run_count, advances due === next_run_at
    const finished = await patchPortalWorkLedgerItem(
      dir,
      "naia",
      "webtoon-pub",
      {
        action: "finish_run",
        runId: "r-1",
        outcome: "done",
        resultLinks: ["/d/adk/common/naia/webtoon-ep12.md"],
      },
      { env: {}, now: Date.parse("2026-12-08T05:30:00.000Z") },
    )
    expect(finished.item.status).toBe("waiting")
    expect(finished.item.run_count).toBe(1)
    expect(finished.item.next_run_at).toBe("2026-12-10T05:00:00.000Z")
    expect(finished.item.due).toBe("2026-12-10T05:00:00.000Z")

    // Query due view projects recurring dates
    const queried = await queryPortalWorkLedger(dir, {
      env: {},
      now: Date.parse("2026-12-08T06:00:00.000Z"),
      query: { view: "due", from: "2026-12-01", to: "2026-12-15", tz: "Asia/Seoul" },
    })
    const card = queried.items.find((i) => i.id === "webtoon-pub")!
    expect(card.projectedDates).toEqual(["2026-12-01", "2026-12-03", "2026-12-08", "2026-12-10", "2026-12-15"])
    expect(card.regularScheduleId).toBe("naia-webtoon-pub")
    expect(queried.summary.waiting).toBe(1)

    // Explicit archive moves recurring card to done
    const archived = await patchPortalWorkLedgerItem(
      dir,
      "naia",
      "webtoon-pub",
      { action: "archive" },
      { env: {}, now: Date.parse("2026-12-08T07:00:00.000Z") },
    )
    expect(archived.item.status).toBe("done")
  })

  it("enforces role allowlist, watch-state rejection, and safe resultLinks", async () => {
    const dir = setupTempAdk()
    await expect(
      createPortalWorkLedgerItem(dir, { role: "watch-state", title: "bad", scheduleType: "undecided" }, { env: {} }),
    ).rejects.toBeInstanceOf(LedgerWriteError)

    await expect(
      createPortalWorkLedgerItem(dir, { role: "unknown-role", title: "bad", scheduleType: "undecided" }, { env: {} }),
    ).rejects.toMatchObject({ statusCode: 403 })

    await expect(
      createPortalWorkLedgerItem(
        dir,
        { role: "naia", title: "xss", scheduleType: "undecided", resultLinks: ["javascript:alert(1)"] },
        { env: {} },
      ),
    ).rejects.toMatchObject({ statusCode: 400 })
  })
})
