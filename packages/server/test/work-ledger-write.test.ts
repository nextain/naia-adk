import fs from "node:fs"
import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createPortalWorkLedgerItem, LedgerWriteError, patchPortalWorkLedgerItem, resolveWorkWakeSpoolDir } from "../src/work-ledger-write.js"
import { queryPortalWorkLedger, WorkWakeOutboxSweeper } from "../src/work-ledger-portal.js"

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
  it("shares the default wake spool path with the sweeper and removes terminal outbox files", async () => {
    const dir = setupTempAdk()
    const ledgerDir = path.join(dir, ".agents/work/ledger")
    const spoolDir = resolveWorkWakeSpoolDir(ledgerDir, {})
    const created = await createPortalWorkLedgerItem(dir, { role: "naia", title: "default spool route", scheduleType: "undecided" }, { env: {}, now: Date.parse("2026-12-14T12:34:56.789Z") })
    expect(spoolDir).toBe(path.join(path.dirname(fs.realpathSync(ledgerDir)), "wake-spool"))
    expect(fs.existsSync(path.join(spoolDir, (created.item.wake_pending as any).spool_file))).toBe(true)
    const wakeName = (created.item.wake_pending as any).spool_file
    const wakeRecord = JSON.parse(fs.readFileSync(path.join(spoolDir, wakeName), "utf8"))
    expect(wakeRecord.v).toBe(1)
    expect(wakeRecord.file).toBe(wakeName.replace(/\.json$/, ".md"))
    expect(typeof wakeRecord.body).toBe("string")
    expect(wakeName).toMatch(new RegExp(`-route-${created.role}\.json$`))
    const sweeper = new WorkWakeOutboxSweeper(ledgerDir, spoolDir, 1000, () => Date.parse("2026-12-14T12:35:56.789Z"))
    expect(fs.readdirSync(spoolDir).filter((name) => name.endsWith(".json"))).toHaveLength(1)
    const ledgerPath = path.join(ledgerDir, "naia.json")
    const terminalLedger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
    terminalLedger.items[0].status = "done"
    fs.writeFileSync(ledgerPath, JSON.stringify(terminalLedger))
    await sweeper.sweep()
    expect(fs.readdirSync(spoolDir).filter((name) => name.endsWith(".json"))).toEqual([])
    expect(fs.existsSync(path.join(ledgerDir, "wake-spool"))).toBe(false)
  })

  it("prefers messenger wake spool override when work wake override is absent", () => {
    const ledgerDir = path.join(os.tmpdir(), "ledger-real")
    expect(resolveWorkWakeSpoolDir(ledgerDir, { NAIA_MESSENGER_WAKE_SPOOL_DIR: "/tmp/messenger-spool" }))
      .toBe(path.resolve("/tmp/messenger-spool"))
  })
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
    expect(card.sourceUrl).toBeNull()
    expect(card.channel).toBe("")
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

  it("rejects a wake spool directory outside the configured ledger directory", async () => {
    const dir = setupTempAdk()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "naia-ledger-spool-outside-"))
    tempDirs.push(outside)
    await expect(createPortalWorkLedgerItem(dir, { role: "naia", title: "unsafe spool", scheduleType: "undecided" }, {
      env: { NAIA_MESSENGER_ROLES: "naia", NAIA_WORK_WAKE_SPOOL_DIR: outside },
    })).rejects.toMatchObject({ statusCode: 400, code: "INVALID_PATH" })
  })

  it("uses independent ledger registration and wake-routing role allowlists", async () => {
    const dir = setupTempAdk()
    const result = await createPortalWorkLedgerItem(dir, { role: "archive-role", title: "Historical role", scheduleType: "undecided" }, {
      env: { NAIA_WORK_LEDGER_ROLES: "naia,jina,archive-role", NAIA_MESSENGER_ROLES: "naia,jina" },
    })
    expect(result.role).toBe("archive-role")
    expect(result.item.wake_pending).toBeUndefined()
    await expect(createPortalWorkLedgerItem(dir, { role: "runtime-status", title: "reserved", scheduleType: "undecided" }, { env: { NAIA_WORK_LEDGER_ROLES: "runtime-status" } }))
      .rejects.toMatchObject({ code: "FORBIDDEN_ROLE" })
  })

  it("deduplicates creates inside the ledger lock and records wake metadata for active roles", async () => {
    const dir = setupTempAdk()
    const input = { role: "naia", title: "Once", scheduleType: "undecided" as const, client_request_id: "request-1" }
    const first = await createPortalWorkLedgerItem(dir, input, { env: { NAIA_MESSENGER_ROLES: "naia,jina" }, now: 1700000000000 })
    const second = await createPortalWorkLedgerItem(dir, { ...input, title: "Changed retry" }, { env: { NAIA_MESSENGER_ROLES: "naia,jina" }, now: 1700000001000 })
    expect(second.idempotent).toBe(true)
    expect(second.id).toBe(first.id)
    expect(second.item.wake_pending).toMatchObject({
      event_key: `work-${createHash("sha256").update(`naia:${first.id}`).digest("hex").slice(0, 16)}`,
      role: "naia",
      spool_file: /^\d{17}-work-[0-9a-f]{16}-route-naia\.json$/,
    })
    expect(JSON.parse(fs.readFileSync(path.join(dir, ".agents/work/ledger/naia.json"), "utf8")).items).toHaveLength(1)
    const pending = first.item.wake_pending as { spool_file: string }
    expect(fs.existsSync(path.join(dir, ".agents/work/wake-spool", pending.spool_file))).toBe(true)
    const record = JSON.parse(fs.readFileSync(path.join(dir, ".agents/work/wake-spool", pending.spool_file), "utf8"))
    expect(record).toMatchObject({ v: 1, file: pending.spool_file.replace(/\.json$/, ".md") })
    expect(typeof record.body).toBe("string")
    expect(pending.spool_file).toMatch(/-route-naia\.json$/)
  })

  it("requires a review receipt before legacy task-worker cards can close as done", async () => {
    const dir = setupTempAdk()
    await createPortalWorkLedgerItem(dir, { id: "manual-card", role: "naia", title: "Review me", scheduleType: "undecided" }, { env: {} })
    const ledgerPath = path.join(dir, ".agents/work/ledger/naia.json")
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
    ledger.items[0].worker = { name: "w-task" }
    ledger.items[0].kind = "task_worker"
    ledger.items[0].require_review = true
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
    await expect(patchPortalWorkLedgerItem(dir, "naia", "manual-card", { status: "done" }, { env: {} }))
      .rejects.toMatchObject({ statusCode: 409, code: "REVIEW_REQUIRED" })
  })

  it("auto-ID manual cards close cleanly and finish_run enforces review gates", async () => {
    const dir = setupTempAdk()
    const manual = await createPortalWorkLedgerItem(dir, { role: "naia", title: "Manual closes", scheduleType: "undecided" }, { env: {} })
    expect(manual.id).toMatch(/^w-[0-9a-f]{8}$/)
    expect(manual.item).toMatchObject({ card_kind: "manual", require_review: false })
    const done = await patchPortalWorkLedgerItem(dir, "naia", manual.id, { action: "finish_run", outcome: "done" }, { env: {} })
    expect(done.item.status).toBe("done")

    const worker = await createPortalWorkLedgerItem(dir, { id: "worker-card", role: "naia", title: "Worker closes", scheduleType: "undecided" }, { env: {} })
    const ledgerPath = path.join(dir, ".agents/work/ledger/naia.json")
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
    const card = ledger.items.find((item: any) => item.id === worker.id)
    card.card_kind = "task_worker"
    card.require_review = true
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
    await expect(patchPortalWorkLedgerItem(dir, "naia", worker.id, { action: "finish_run", outcome: "done" }, { env: {} }))
      .rejects.toMatchObject({ statusCode: 409, code: "REVIEW_REQUIRED" })
  })

  it("normalizes review_gated_worker to a review-required task worker and refuses done without a receipt", async () => {
    const dir = setupTempAdk()
    const created = await createPortalWorkLedgerItem(dir, { role: "naia", title: "Gated", scheduleType: "undecided", card_kind: "review_gated_worker" }, { env: {} })
    expect(created.item).toMatchObject({ card_kind: "task_worker", require_review: true })
    await expect(patchPortalWorkLedgerItem(dir, "naia", created.id, { status: "done" }, { env: {} }))
      .rejects.toMatchObject({ statusCode: 409, code: "REVIEW_REQUIRED" })
  })

  it("allows start_run retries from in_progress and finishes in_progress cards", async () => {
    const dir = setupTempAdk()
    const card = await createPortalWorkLedgerItem(dir, { role: "naia", title: "Progress", scheduleType: "undecided" }, { env: {} })
    const ledgerPath = path.join(dir, ".agents/work/ledger/naia.json")
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
    ledger.items[0].status = "in_progress"
    ledger.items[0].run_history = [{ run_id: "run-active", started_at: new Date().toISOString(), status: "running" }]
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
    await expect(patchPortalWorkLedgerItem(dir, "naia", card.id, { action: "start_run", runId: "run-active" }, { env: {} }))
      .resolves.toMatchObject({ item: { status: "in_progress" } })
    const finished = await patchPortalWorkLedgerItem(dir, "naia", card.id, { action: "finish_run", runId: "run-active", outcome: "done" }, { env: {} })
    expect(finished.item.status).toBe("done")
  })

  it("repairs missing wake spool files and removes terminal wake metadata without leaving the ledger root", async () => {
    const dir = setupTempAdk()
    const ledgerDir = path.join(dir, ".agents/work/ledger")
    const spoolDir = path.join(dir, ".agents/work/wake-spool")
    const created = await createPortalWorkLedgerItem(dir, { role: "naia", title: "wake me", scheduleType: "undecided" }, {
      env: { NAIA_MESSENGER_ROLES: "naia" }, now: 1700000000000,
    })
    const spoolFile = (created.item.wake_pending as any).spool_file
    const sweeper = new WorkWakeOutboxSweeper(ledgerDir, spoolDir, 1000, () => 1700000001000)
    await sweeper.sweep()
    expect(JSON.parse(fs.readFileSync(path.join(spoolDir, spoolFile), "utf8"))).toMatchObject({ role: "naia", card_id: created.id })

    const ledgerPath = path.join(ledgerDir, "naia.json")
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
    ledger.items[0].status = "done"
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
    await sweeper.sweep()
    const terminal = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
    expect(terminal.items[0].wake_pending).toBeUndefined()
    expect(fs.existsSync(path.join(spoolDir, spoolFile))).toBe(false)
  })
})
