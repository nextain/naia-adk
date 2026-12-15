import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createServer } from "../src/server.js"
import { queryPortalWorkLedger, WorkWakeOutboxSweeper } from "../src/work-ledger-portal.js"

const savedLedgerDir = process.env.NAIA_WORK_LEDGER_DIR
afterEach(() => {
  if (savedLedgerDir === undefined) delete process.env.NAIA_WORK_LEDGER_DIR
  else process.env.NAIA_WORK_LEDGER_DIR = savedLedgerDir
})

describe("Portal work-ledger routes (/api/portal/ledger)", () => {
  const TEST_SECRET = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
  const TRUSTED_HEADERS = {
    host: "localhost:3141",
    "x-naia-proxy-secret": TEST_SECRET,
    "x-naia-peer": "127.0.0.1",
    "x-naia-local": "127.0.0.1",
    "x-naia-origin-ok": "1",
  }

  let unconfiguredRoot: string
  let configuredRoot: string
  let reportsDir: string
  let appUnconfigured: Awaited<ReturnType<typeof createServer>>
  let appConfigured: Awaited<ReturnType<typeof createServer>>

  beforeAll(async () => {
    unconfiguredRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ledger-unconf-"))
    configuredRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ledger-conf-"))
    reportsDir = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ledger-reports-"))

    // Configured root: docs + view-folders + work-ledger.json + ledgers
    fs.mkdirSync(path.join(configuredRoot, "docs/guides"), { recursive: true })
    fs.writeFileSync(path.join(configuredRoot, "docs/guides/result-doc.md"), "# 결과 보고서\n")
    fs.writeFileSync(path.join(configuredRoot, "docs/guides/review-plan.md"), "# 검토 계획서\n")

    fs.mkdirSync(path.join(configuredRoot, ".agents/work/ledger"), { recursive: true })
    fs.writeFileSync(path.join(reportsDir, ".naia-view"), "")
    fs.writeFileSync(path.join(reportsDir, "report-r1.md"), "# 외부 폴더 결과\n")
    fs.writeFileSync(
      path.join(configuredRoot, ".agents/work/view-folders.json"),
      JSON.stringify({
        schemaVersion: 1,
        folders: [{ id: "reports", label: "결과 폴더", path: reportsDir, tab: "developer" }],
      }),
    )

    fs.mkdirSync(path.join(configuredRoot, "config"), { recursive: true })
    fs.writeFileSync(
      path.join(configuredRoot, "config/work-ledger.json"),
      JSON.stringify({
        version: 1,
        provider: { type: "discord", guild_id: "999888777" },
        roles: [{ role: "minho" }, { role: "jina" }],
      }),
    )

    fs.writeFileSync(
      path.join(configuredRoot, ".agents/work/ledger/minho.json"),
      JSON.stringify({
        version: 1,
        role: "minho",
        report: { every_min: 60, channel: "100", last_msg_id: null, last_at: null },
        publication: { max_subagents: 3 },
        items: [
          {
            id: "m-overdue",
            title: "민호 기한 넘은 카드",
            from: { channel: "100", msg_id: "200", quote: "" },
            due: "2020-01-01T00:00:00Z",
            status: "open",
            worker: { name: "w1", result: "docs/guides/result-doc.md", done_file: "w1.done" },
            checked_at: null,
            note: "긴급",
          },
          {
            id: "m-wait",
            title: "대표님 확인 대기",
            from: { channel: "100", msg_id: "201", quote: "" },
            due: "2035-05-01T16:00:00Z", // 2035-05-02 KST
            status: "waiting_human",
            worker: null,
            result: "docs/guides/review-plan.md",
            checked_at: null,
            note: "최종 승인 필요",
          },
          {
            id: "m-outside",
            title: "포털 밖 결과물",
            from: { channel: "100", msg_id: "202", quote: "" },
            due: "2025-01-01T00:00:00Z",
            status: "done",
            worker: { name: "w2", result: "/var/private/secret-path/hidden-result.md", done_file: "w2.done" },
            checked_at: "2025-01-01T01:00:00Z",
            note: "",
          },
        ],
      }),
    )

    fs.writeFileSync(
      path.join(configuredRoot, ".agents/work/ledger/jina.json"),
      JSON.stringify({
        version: 1,
        role: "jina",
        report: { every_min: 0, channel: "", last_msg_id: null, last_at: null },
        items: [
          {
            id: "j-data-res",
            title: "지나 뷰폴더 결과 카드",
            from: { channel: "300", msg_id: "400", quote: "" },
            due: "2035-05-01T10:00:00Z", // 2035-05-01 KST
            status: "open",
            worker: { name: "wj", result: path.join(reportsDir, "report-r1.md"), done_file: "wj.done" },
            checked_at: null,
            note: "",
          },
          {
            id: "j-url-res",
            title: "URL 결과 링크 카드",
            from: { channel: "300", msg_id: "401", quote: "" },
            due: "2025-02-01T00:00:00Z",
            status: "dropped",
            worker: {
              name: "wj2",
              result: "https://ax.nextain.io/docs?source=adk&path=guides%2Fresult-doc.md",
              done_file: "wj2.done",
            },
            checked_at: null,
            note: "",
          },
        ],
      }),
    )

    appUnconfigured = await createServer({ root: unconfiguredRoot, port: 3141, host: "127.0.0.1" })
    ;(appUnconfigured as any).proxySecret = TEST_SECRET

    appConfigured = await createServer({ root: configuredRoot, port: 3141, host: "127.0.0.1" })
    ;(appConfigured as any).proxySecret = TEST_SECRET
  })

  afterAll(async () => {
    await appUnconfigured.close()
    await appConfigured.close()
    fs.rmSync(unconfiguredRoot, { recursive: true, force: true })
    fs.rmSync(configuredRoot, { recursive: true, force: true })
    fs.rmSync(reportsDir, { recursive: true, force: true })
  })

  it("rejects untrusted requests and cross-site fetch with 403", async () => {
    const noSecret = await appConfigured.inject({
      method: "GET",
      url: "/api/portal/ledger",
      headers: { host: "localhost:3141" },
    })
    expect(noSecret.statusCode).toBe(403)

    const crossSite = await appConfigured.inject({
      method: "GET",
      url: "/api/portal/ledger?view=due",
      headers: { ...TRUSTED_HEADERS, "sec-fetch-site": "cross-site" },
    })
    expect(crossSite.statusCode).toBe(403)
  })

  it("returns configured: false when server has no work-ledger config", async () => {
    const res = await appUnconfigured.inject({
      method: "GET",
      url: "/api/portal/ledger?includeClosed=true&closedLimit=50",
      headers: TRUSTED_HEADERS,
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.configured).toBe(false)
    expect(body.items).toEqual([])
    expect(body.summary.todoCount).toBe(0)
  })

  it("serves sorted ledger items, role filter, discord sourceUrl, and safe portal resultLinks", async () => {
    const res = await appConfigured.inject({
      method: "GET",
      url: "/api/portal/ledger",
      headers: TRUSTED_HEADERS,
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.configured).toBe(true)
    expect(body.roles).toEqual(["jina", "minho"])
    expect(body.summary).toMatchObject({
      total: 5,
      todoCount: 3, // m-overdue(open) + m-wait(waiting_human) + j-data-res(open)
      open: 2,
      waiting_human: 1,
      done: 1,
      dropped: 1,
      overdue: 1,
    })

    // First item must be overdue active item
    expect(body.items.map((item: any) => item.id)).not.toContain("m-outside")
    expect(body.items[0].id).toBe("m-overdue")
    expect(body.items[0].overdue).toBe(true)
    expect(body.items[0].sourceUrl).toBeNull()
    expect(body.items[0].resultLinks[0]).toMatchObject({
      kind: "doc",
      source: "adk",
      path: "guides/result-doc.md",
      href: "/docs?tab=developer&source=adk&path=guides%2Fresult-doc.md",
    })
    expect(body.items[0].note).toBe("")
    expect(body.items[0].msgId).toBe("")
    expect(body.items[0].quote).toBe("")
    expect(body.items[0]).not.toHaveProperty("workerName")
    expect(body.items[0].channel).toBe("")
    expect(body.items[0].sourceUrl).toBeNull()

    // Outside server path must not leak directory prefix
    const outsideRes = await appConfigured.inject({ method: "GET", url: "/api/portal/ledger?includeClosed=true&closedLimit=50", headers: TRUSTED_HEADERS })
    const outsideItem = JSON.parse(outsideRes.payload).items.find((i: any) => i.id === "m-outside")
    expect(outsideItem.resultLinks[0]).toEqual({
      kind: "unlinked",
      label: "hidden-result.md",
      displayPath: null,
      href: null,
      source: null,
      path: null,
    })
    expect(res.payload).not.toContain("/var/private/secret-path")

    // Role filter
    const jinaRes = await appConfigured.inject({
      method: "GET",
      url: "/api/portal/ledger?role=jina",
      headers: TRUSTED_HEADERS,
    })
    const jinaBody = JSON.parse(jinaRes.payload)
    expect(jinaBody.items.every((i: any) => i.role === "jina")).toBe(true)
    expect(jinaBody.filteredSummary.total).toBe(1)
  })

  it("includes a capped closed projection only when includeClosed=true", async () => {
    const defaultRes = await appConfigured.inject({ method: "GET", url: "/api/portal/ledger", headers: TRUSTED_HEADERS })
    const includeRes = await appConfigured.inject({ method: "GET", url: "/api/portal/ledger?includeClosed=true&closedLimit=1", headers: TRUSTED_HEADERS })
    expect(JSON.parse(defaultRes.payload).items.map((item: any) => item.id)).not.toContain("m-outside")
    expect(JSON.parse(includeRes.payload).items.map((item: any) => item.id)).toHaveLength(4)
    expect(includeRes.payload).not.toContain(" 긴급")
    expect(JSON.parse(includeRes.payload).items.some((item: any) => item.status === "done" || item.status === "dropped")).toBe(true)
  })

  it("uses the shared public projector for POST and both PATCH response routes", async () => {
    const input = { role: "minho", title: "safe card", scheduleType: "undecided", note: "private note", client_request_id: "portal-route-idempotency" }
    const create = (key: string) => appConfigured.inject({ method: "POST", url: "/api/portal/ledger", headers: { ...TRUSTED_HEADERS, "idempotency-key": key }, payload: input })
    const first = await create("portal-route-idempotency")
    const retry = await create("portal-route-idempotency")
    expect(first.statusCode).toBe(201)
    expect(retry.statusCode).toBe(200)
    expect(first.payload).not.toContain("private note")
    expect(first.payload).not.toContain("client_request_id")
    expect(JSON.parse(first.payload).item.channel).toBe("")
    expect(JSON.parse(first.payload).item.sourceUrl).toBeNull()
    const created = JSON.parse(first.payload)
    const patchRoleAndId = await appConfigured.inject({
      method: "PATCH", url: `/api/portal/ledger/${created.role}/${created.id}`, headers: TRUSTED_HEADERS,
      payload: { title: "updated" },
    })
    const patchById = await appConfigured.inject({
      method: "PATCH", url: `/api/portal/ledger/${created.id}`, headers: TRUSTED_HEADERS,
      payload: { role: created.role, title: "updated again" },
    })
    for (const response of [patchRoleAndId, patchById]) {
      expect(response.statusCode).toBe(200)
      expect(response.payload).not.toContain("private note")
      expect(response.payload).not.toContain("client_request_id")
      expect(response.payload).not.toContain("private note")
    }
  })

  it("rejects task-worker done transitions through both PATCH routes without a verified receipt", async () => {
    const ledgerPath = path.join(configuredRoot, ".agents/work/ledger/minho.json")
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
    ledger.items.push({
      id: "w-review-route", title: "Review-gated route card", status: "review_pending", due: null,
      created_at: new Date().toISOString(), checked_at: null, worker: { name: "w-review-route" },
      card_kind: "task_worker", require_review: true, current_attempt_id: "attempt-1",
      schedule_type: "undecided", schedule_scope: "agent", from: {},
    })
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
    const byRole = await appConfigured.inject({
      method: "PATCH", url: "/api/portal/ledger/minho/w-review-route",
      headers: TRUSTED_HEADERS, payload: { status: "done" },
    })
    const byId = await appConfigured.inject({
      method: "PATCH", url: "/api/portal/ledger/w-review-route",
      headers: TRUSTED_HEADERS, payload: { role: "minho", status: "done" },
    })
    for (const response of [byRole, byId]) {
      expect(response.statusCode).toBe(409)
      expect(response.json()).toMatchObject({ error: "REVIEW_REQUIRED" })
    }
  })

  it("rejects FAIL review receipts and accepts schema-2 PASS receipts without verdict", async () => {
    const ledgerPath = path.join(configuredRoot, ".agents/work/ledger/minho.json")
    const receiptDir = path.join(configuredRoot, ".agents/work/ledger/receipts/minho")
    fs.mkdirSync(receiptDir, { recursive: true })
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
    ledger.items.push(
      { id: "w-fail-receipt", title: "FAIL receipt", status: "review_pending", current_attempt_id: "attempt-fail", card_kind: "task_worker", require_review: true, completion_scope: "full", schedule_type: "undecided", schedule_scope: "agent", due: null, from: {} },
      { id: "w-schema2-receipt", title: "Schema 2 receipt", status: "review_pending", current_attempt_id: "attempt-schema2", card_kind: "task_worker", require_review: true, completion_scope: "full", schedule_type: "undecided", schedule_scope: "agent", due: null, from: {} },
    )
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
    const { p0ReceiptFileName } = await import("../src/p0-approval-verify.js")
    fs.writeFileSync(path.join(receiptDir, p0ReceiptFileName("minho", "w-fail-receipt", "attempt-fail")), JSON.stringify({ schema: 2, role: "minho", card_id: "w-fail-receipt", attempt_id: "attempt-fail", verdict: "FAIL", reviewed_sha: "a".repeat(40), origin_sha256: "b".repeat(64), scope_mode: "full", verified_at: new Date().toISOString() }))
    fs.writeFileSync(path.join(receiptDir, p0ReceiptFileName("minho", "w-schema2-receipt", "attempt-schema2")), JSON.stringify({ schema: 2, role: "minho", card_id: "w-schema2-receipt", attempt_id: "attempt-schema2", reviewed_sha: "c".repeat(40), origin_sha256: "d".repeat(64), scope_mode: "full", verified_at: new Date().toISOString() }))
    process.env.NAIA_WORK_LEDGER_DIR = path.join(configuredRoot, ".agents/work/ledger")

    const failed = await appConfigured.inject({ method: "PATCH", url: "/api/portal/ledger/minho/w-fail-receipt", headers: TRUSTED_HEADERS, payload: { status: "done" } })
    expect(failed.statusCode).toBe(409)
    expect(failed.json()).toMatchObject({ error: "REVIEW_REQUIRED" })
    const passed = await appConfigured.inject({ method: "PATCH", url: "/api/portal/ledger/minho/w-schema2-receipt", headers: TRUSTED_HEADERS, payload: { status: "done" } })
    expect(passed.statusCode).toBe(200)
    expect(passed.json().item.status).toBe("done")
  })

  it("rejects a P0 review receipt when its live approval message has been edited", async () => {
    const ledgerPath = path.join(configuredRoot, ".agents/work/ledger/minho.json")
    const receiptDir = path.join(configuredRoot, ".agents/work/ledger/receipts/minho")
    fs.mkdirSync(receiptDir, { recursive: true })
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
    ledger.items.push({ id: "w-p0-live", title: "P0 gated", status: "review_pending", current_attempt_id: 1, card_kind: "task_worker", require_review: true, completion_scope: "p0", schedule_type: "undecided", schedule_scope: "agent", due: null, from: {} })
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
    const { p0ReceiptFileName } = await import("../src/p0-approval-verify.js")
    const store = new (await import("../src/messenger-store.js")).MessengerStore(path.join(configuredRoot, "data-company/messenger/messenger.db"))
    const form = store.createMessage("업무-요청", { id: "coder", kind: "agent" }, ["P0 scope", "role: minho", "card_id: w-p0-live", "1. 제목: [승인 요청] P0", "2. 요약: security approval", "3. 문서: https://docs.example.test/d/p0", "4. 승인 코드: P0-000001"].join("\n"))
    store.createMessage("업무-요청", { id: "reviewer", kind: "human" }, "승인", form.id)
    store.editMessage({ id: "coder", kind: "agent" }, form.id, form.body + "\nchanged")
    store.close()
    fs.writeFileSync(path.join(receiptDir, p0ReceiptFileName("minho", "w-p0-live", "1")), JSON.stringify({ schema: 2, role: "minho", card_id: "w-p0-live", attempt_id: 1, reviewed_sha: "a".repeat(40), origin_sha256: "b".repeat(64), scope_mode: "p0", verdict: "PASS", verified_at: new Date().toISOString(), approval_channel_id: "업무-요청", approval_message_id: form.id }))
    process.env.NAIA_WORK_LEDGER_DIR = path.join(configuredRoot, ".agents/work/ledger")
    const response = await appConfigured.inject({ method: "PATCH", url: "/api/portal/ledger/minho/w-p0-live", headers: TRUSTED_HEADERS, payload: { status: "done" } })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: "APPROVAL_STALE_OR_INVALIDATED", code: "APPROVAL_STALE_OR_INVALIDATED" })
  })

  it("allows non-done edits and drops when a P0 approval was invalidated", async () => {
    const ledgerPath = path.join(configuredRoot, ".agents/work/ledger/minho.json")
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
    ledger.items.push({ id: "w-p0-editable", title: "P0 gated", status: "open", current_attempt_id: 1, card_kind: "task_worker", require_review: true, completion_scope: "p0", schedule_type: "undecided", schedule_scope: "agent", due: null, from: {} })
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
    const { p0ReceiptFileName } = await import("../src/p0-approval-verify.js")
    const receiptDir = path.join(configuredRoot, ".agents/work/ledger/receipts/minho")
    fs.mkdirSync(receiptDir, { recursive: true })
    fs.writeFileSync(path.join(receiptDir, p0ReceiptFileName("minho", "w-p0-editable", "1")), JSON.stringify({ schema: 2, role: "minho", card_id: "w-p0-editable", attempt_id: 1, reviewed_sha: "a".repeat(40), origin_sha256: "b".repeat(64), scope_mode: "p0", verdict: "PASS", verified_at: new Date().toISOString(), approval_channel_id: "missing", approval_message_id: "deleted" }))
    process.env.NAIA_WORK_LEDGER_DIR = path.join(configuredRoot, ".agents/work/ledger")
    for (const payload of [{ note: "annotation" }, { title: "Retitled" }, { status: "review_pending" }, { status: "dropped" }]) {
      const response = await appConfigured.inject({ method: "PATCH", url: "/api/portal/ledger/minho/w-p0-editable", headers: TRUSTED_HEADERS, payload })
      expect(response.statusCode).toBe(200)
    }
  })

  it("matches cards linked to a specific document (source + path)", async () => {
    const adkDocRes = await appConfigured.inject({
      method: "GET",
      url: "/api/portal/ledger?includeClosed=true&source=adk&path=guides/result-doc.md",
      headers: TRUSTED_HEADERS,
    })
    expect(adkDocRes.statusCode).toBe(200)
    const adkDocBody = JSON.parse(adkDocRes.payload)
    expect(adkDocBody.items.map((i: any) => i.id)).toEqual(["m-overdue", "j-url-res"])

    const dataDocRes = await appConfigured.inject({
      method: "GET",
      url: "/api/portal/ledger?includeClosed=true&source=data:reports&path=report-r1.md",
      headers: TRUSTED_HEADERS,
    })
    const dataDocBody = JSON.parse(dataDocRes.payload)
    expect(dataDocBody.items.map((i: any) => i.id)).toEqual(["j-data-res"])
  })

  it("supports status=processing filter and exposes maxSubagents + summary.processing", async () => {
    const res = await appConfigured.inject({
      method: "GET",
      url: "/api/portal/ledger?status=processing",
      headers: TRUSTED_HEADERS,
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.maxSubagents).toBe(3)
    expect(body.summary.processing).toBe(2)
    expect(body.filteredSummary.processing).toBe(2)
    expect(body.items.map((i: any) => i.id).sort()).toEqual(["j-data-res", "m-overdue"])
  })

  it("serves GET /api/portal/ledger?view=due grouped by Asia/Seoul due date", async () => {
    const res = await appConfigured.inject({
      method: "GET",
        url: "/api/portal/ledger?view=due&includeClosed=true&closedLimit=50",
      headers: TRUSTED_HEADERS,
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.view).toBe("due")
    expect(body.timezone).toBe("Asia/Seoul")
    expect(Array.isArray(body.dates)).toBe(true)
    const dateKeys = body.dates.map((d: any) => d.date)
    expect(dateKeys).toEqual(["2020-01-01", "2025-01-01", "2025-02-01", "2035-05-01", "2035-05-02"])
    const may2 = body.dates.find((d: any) => d.date === "2035-05-02")
    expect(may2.items.map((i: any) => i.id)).toEqual(["m-wait"])
  })

  it("gates waiting_human in summary and status=waiting_human filter: excludes subagent and linkless items", async () => {
    const gateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ledger-gate-"))
    let gateApp: Awaited<ReturnType<typeof createServer>> | null = null
    try {
      fs.mkdirSync(path.join(gateRoot, "docs/guides"), { recursive: true })
      fs.writeFileSync(path.join(gateRoot, "docs/guides/approval.md"), "# 승인 문서\n")
      fs.mkdirSync(path.join(gateRoot, "config"), { recursive: true })
      fs.writeFileSync(
        path.join(gateRoot, "config/work-ledger.json"),
        JSON.stringify({
          version: 1,
          provider: { type: "discord", guild_id: "999888777" },
          roles: [{ role: "minho" }],
        }),
      )
      fs.mkdirSync(path.join(gateRoot, ".agents/work/ledger"), { recursive: true })
      fs.writeFileSync(
        path.join(gateRoot, ".agents/work/ledger/minho.json"),
        JSON.stringify({
          version: 1,
          role: "minho",
          report: { every_min: 60, channel: "100", last_msg_id: null, last_at: null },
          items: [
            {
              id: "subagent-wait",
              title: "일꾼: 내부 서브작업",
              from: { channel: "100", msg_id: "301", quote: "" },
              due: null,
              status: "waiting_human",
              worker: { name: "w-sub", result: "docs/guides/approval.md", done_file: "w-sub.done" },
              checked_at: null,
              note: "내부 확인",
            },
            {
              id: "parent-child-wait",
              title: "하위 작업 단위",
              parent: "epic-100",
              from: { channel: "100", msg_id: "302", quote: "" },
              due: null,
              status: "waiting_human",
              worker: null,
              links: ["docs/guides/approval.md"],
              checked_at: null,
              note: "하위 확인",
            },
            {
              id: "linkless-wait",
              title: "문서 링크 없는 단순 확인",
              from: { channel: "100", msg_id: "303", quote: "" },
              due: null,
              status: "waiting_human",
              worker: null,
              checked_at: null,
              note: "링크 없음",
            },
            {
              id: "round-prefix-wait",
              title: "회차 3: 내부 수집 정리",
              from: { channel: "100", msg_id: "305", quote: "" },
              due: null,
              status: "waiting_human",
              worker: null,
              links: ["docs/guides/approval.md"],
              checked_at: null,
              note: "회차 접두사 서브태스크",
            },
            {
              id: "eligible-round-mid",
              title: "11월 2회차 정산 승인 요청",
              from: { channel: "100", msg_id: "306", quote: "" },
              due: null,
              status: "waiting_human",
              worker: null,
              links: ["docs/guides/approval.md"],
              checked_at: null,
              note: "정산 승인 필요",
            },
            {
              id: "eligible-wait",
              title: "업스트림 배포 승인",
              from: { channel: "100", msg_id: "304", quote: "" },
              due: null,
              status: "waiting_human",
              worker: null,
              links: ["docs/guides/approval.md"],
              checked_at: null,
              note: "최종 승인 필요",
            },
          ],
        }),
      )

      gateApp = await createServer({ root: gateRoot, port: 3141, host: "127.0.0.1" })
      ;(gateApp as any).proxySecret = TEST_SECRET

      const allRes = await gateApp.inject({
        method: "GET",
        url: "/api/portal/ledger?includeClosed=true&closedLimit=50",
        headers: TRUSTED_HEADERS,
      })
      expect(allRes.statusCode).toBe(200)
      const allBody = JSON.parse(allRes.payload)
      expect(allBody.summary).toMatchObject({
        total: 6,
        waiting_human: 2,
        open: 4,
      })
      expect(allBody.filteredSummary).toMatchObject({
        total: 6,
        waiting_human: 2,
        open: 4,
      })
      expect(allBody.items.filter((i: any) => i.status === "waiting_human").map((i: any) => i.id).sort()).toEqual([
        "eligible-round-mid",
        "eligible-wait",
      ])
      expect(allBody.items.find((i: any) => i.id === "subagent-wait")?.status).toBe("open")
      expect(allBody.items.find((i: any) => i.id === "linkless-wait")?.status).toBe("open")
      expect(allBody.items.find((i: any) => i.id === "round-prefix-wait")?.status).toBe("open")

      const waitRes = await gateApp.inject({
        method: "GET",
        url: "/api/portal/ledger?status=waiting_human",
        headers: TRUSTED_HEADERS,
      })
      expect(waitRes.statusCode).toBe(200)
      const waitBody = JSON.parse(waitRes.payload)
      expect(waitBody.items.map((i: any) => i.id).sort()).toEqual(["eligible-round-mid", "eligible-wait"])
      expect(waitBody.filteredSummary.waiting_human).toBe(2)
    } finally {
      if (gateApp) await gateApp.close()
      fs.rmSync(gateRoot, { recursive: true, force: true })
    }
  })

  it("passes through normalized group_id (from group_id or group, or null) in /api/portal/ledger items", async () => {
    const grpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-portal-ledger-group-"))
    let grpApp: Awaited<ReturnType<typeof createServer>> | null = null
    try {
      const ledgerDir = path.join(grpRoot, ".agents", "work", "ledger")
      fs.mkdirSync(path.join(grpRoot, "config"), { recursive: true })
      fs.mkdirSync(ledgerDir, { recursive: true })
      fs.writeFileSync(
        path.join(grpRoot, "config", "work-ledger.json"),
        JSON.stringify({ version: 1, provider: { type: "discord", guild_id: "111" }, roles: [{ role: "minho" }] }),
      )
      fs.writeFileSync(
        path.join(ledgerDir, "minho.json"),
        JSON.stringify({
          version: 1,
          role: "minho",
          items: [
            { id: "grp-1", title: "개발 태스크", status: "open", group_id: " dev " },
            { id: "grp-2", title: "마케팅 태스크", status: "open", group: "marketing-ops" },
            { id: "grp-3", title: "미지정 태스크", status: "open" },
          ],
        }),
      )

      grpApp = await createServer({ root: grpRoot, port: 3141, host: "127.0.0.1" })
      ;(grpApp as any).proxySecret = TEST_SECRET
      const res = await grpApp.inject({
        method: "GET",
        url: "/api/portal/ledger",
        headers: TRUSTED_HEADERS,
      })
      expect(res.statusCode).toBe(200)
      const body = JSON.parse(res.payload)
      const byId = new Map<string, any>(body.items.map((i: any) => [i.id, i]))
      expect(byId.get("grp-1")?.group_id).toBe("dev")
      expect(byId.get("grp-2")?.group_id).toBe("marketing-ops")
      expect(byId.get("grp-3")?.group_id).toBeNull()
    } finally {
      if (grpApp) await grpApp.close()
      fs.rmSync(grpRoot, { recursive: true, force: true })
    }
  })
})

describe("Portal worker panel passthrough (/api/portal/ledger)", () => {
  it("validates and passes through workerUnits/hostStats/subscription/thresholds", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ledger-panel-"))
    try {
      const ledgerDir = path.join(root, ".agents", "work", "ledger")
      fs.mkdirSync(ledgerDir, { recursive: true })
      const publication = {
        max_subagents: 24,
        active_subagents: 7,
        workers: [
          { unit: "w-minho-a", owner_role: "minho", description: "run a", started_at: "2026-12-11T02:00:00Z", cpu_pct: 5.5, mem_mb: 100 },
          { unit: "w-minho-a", owner_role: "minho", description: "dup", started_at: null, cpu_pct: 1, mem_mb: 1 },
          { unit: "!!!", owner_role: "minho", description: "bad", started_at: null, cpu_pct: 1, mem_mb: 1 },
        ],
        host: {
          cpu: { cores: 16, load1: 2.0, load5: 1.0, busy_pct: 55.5 },
          ram: { total_mb: 8000, used_mb: 4000, avail_mb: 4000, pct: 50 },
          disks: [{ mount: "/", total_gb: 100, used_gb: 87.6, pct: 87.6 }],
          observed_at: "2026-12-11T02:10:00Z",
        },
        subscription: { muse_window_pct: 6, muse_weekly_pct: 20, stale: false, reason: null, observed_at: "2026-12-11T02:10:00Z" },
        thresholds: { cpu_pct: 80, ram_pct: 85, disk_pct: 90, sub_pct: "x", stale_after_sec: 600 },
      }
      fs.writeFileSync(path.join(ledgerDir, "minho.json"), JSON.stringify({ version: 1, role: "minho", publication, items: [] }))
      fs.writeFileSync(path.join(ledgerDir, "jina.json"), JSON.stringify({ version: 1, role: "jina", publication, items: [] }))

      const body = await queryPortalWorkLedger(root, { env: { NAIA_WORK_LEDGER_DIR: ledgerDir } })
      expect(body.configured).toBe(true)
      expect(body.maxSubagents).toBe(24)
      // identical snapshot embedded in both role files -> deduped once
      expect(body.workerUnits).toEqual([
        { unit: "w-minho-a", role: "minho", description: "run a", startedAt: "2026-12-11T02:00:00Z", cpuPct: 5.5, memMb: 100 },
      ])
      expect(body.hostStats?.cpu.busyPct).toBe(55.5)
      expect(body.hostStats?.disks).toEqual([{ mount: "/", totalGb: 100, usedGb: 87.6, pct: 87.6 }])
      expect(body.subscription).toEqual({ museWindowPct: 6, museWeeklyPct: 20, stale: false, reason: null, observedAt: "2026-12-11T02:10:00Z" })
      expect(body.thresholds).toEqual({ cpuPct: 80, ramPct: 85, diskPct: 90, subPct: null, staleAfterSec: 600 })
      expect(body.activeSubagents).toBe(7)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("exposes subscriptions[] from runtime-status.json through queryPortalWorkLedger", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ledger-subs-"))
    try {
      const ledgerDir = path.join(root, ".agents", "work", "ledger")
      fs.mkdirSync(ledgerDir, { recursive: true })
      fs.writeFileSync(path.join(ledgerDir, "minho.json"), JSON.stringify({ version: 1, role: "minho", items: [] }))
      fs.writeFileSync(
        path.join(ledgerDir, "runtime-status.json"),
        JSON.stringify({
          team_slug: "acme",
          subscriptions: [
            {
              provider: "agy-gemini",
              model_group: "Gemini Models",
              window_used_pct: 9,
              weekly_used_pct: 37,
              remaining_window_pct: 91,
              remaining_weekly_pct: 63,
              window_reset_at: "2026-12-15T07:00:00Z",
              weekly_reset_at: "2026-12-22T00:00:00Z",
              stale: false,
              reason: null,
              observed_at: "2026-12-15T02:00:00Z",
            },
            {
              provider: "agy-claude",
              model_group: "Claude and GPT models",
              window_used_pct: 5,
              weekly_used_pct: 20,
              remaining_window_pct: 95,
              remaining_weekly_pct: 80,
              window_reset_at: "2026-12-15T06:00:00Z",
              weekly_reset_at: "2026-12-21T12:00:00Z",
              stale: false,
              reason: null,
              observed_at: "2026-12-15T02:00:00Z",
            },
          ],
        }),
      )
      const body = await queryPortalWorkLedger(root, { env: { NAIA_WORK_LEDGER_DIR: ledgerDir } })
      expect(body.subscriptions).toHaveLength(2)
      expect(body.subscriptions?.[0]?.provider).toBe("agy-gemini")
      expect(body.subscriptions?.[1]?.provider).toBe("agy-claude")
      expect(body.subscription?.provider).toBe("agy-gemini")
      expect(body.subscription?.windowResetAt).toBe("2026-12-15T07:00:00Z")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("returns empty panel fields when ledgers carry no projection", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ledger-panel-empty-"))
    try {
      const ledgerDir = path.join(root, ".agents", "work", "ledger")
      fs.mkdirSync(ledgerDir, { recursive: true })
      fs.writeFileSync(path.join(ledgerDir, "minho.json"), JSON.stringify({ version: 1, role: "minho", items: [] }))
      const body = await queryPortalWorkLedger(root, { env: { NAIA_WORK_LEDGER_DIR: ledgerDir } })
      expect(body.workerUnits).toEqual([])
      expect(body.hostStats).toBeNull()
      expect(body.subscription).toBeNull()
      expect(body.thresholds).toEqual({ cpuPct: null, ramPct: null, diskPct: null, subPct: null, staleAfterSec: null })
      expect(body.activeSubagents).toBeNull()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("returns systemdProbeOk false from runtime-status.json through the portal API", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ledger-systemd-probe-"))
    let app: Awaited<ReturnType<typeof createServer>> | undefined
    try {
      const ledgerDir = path.join(root, ".agents/work/ledger")
      fs.mkdirSync(ledgerDir, { recursive: true })
      fs.mkdirSync(path.join(root, "config"), { recursive: true })
      fs.writeFileSync(path.join(ledgerDir, "minho.json"), JSON.stringify({ version: 1, role: "minho", publication: { systemd_probe_ok: false, active_subagents: 0 }, items: [] }))
      fs.writeFileSync(path.join(ledgerDir, "runtime-status.json"), JSON.stringify({ systemd_probe_ok: false, active_subagents: 0 }))
      fs.writeFileSync(path.join(root, "config/work-ledger.json"), JSON.stringify({ version: 1, roles: [{ role: "minho" }] }))
      app = await createServer({ root, port: 3141, host: "127.0.0.1" })
      ;(app as any).proxySecret = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
      const response = await app.inject({ method: "GET", url: "/api/portal/ledger", headers: {
        host: "localhost:3141",
        "x-naia-proxy-secret": "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        "x-naia-peer": "127.0.0.1",
        "x-naia-local": "127.0.0.1",
        "x-naia-origin-ok": "1",
      } })
      expect(response.statusCode).toBe(200)
      expect(response.json().systemdProbeOk).toBe(false)
    } finally {
      await app?.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("filters in_progress directly and includes it in todo summaries", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ledger-progress-filter-"))
    try {
      const ledgerDir = path.join(root, ".agents/work/ledger")
      fs.mkdirSync(ledgerDir, { recursive: true })
      fs.writeFileSync(path.join(ledgerDir, "helper.json"), JSON.stringify({ version: 1, role: "helper", items: [
        { id: "progress", title: "progress card", due: null, status: "in_progress", worker: { name: "worker-1" } },
        { id: "review", title: "review card", due: null, status: "review_pending", worker: { name: "worker-2" } },
        { id: "open", title: "open card", due: null, status: "open", worker: null },
      ] }))
      const progress = await queryPortalWorkLedger(root, { env: { NAIA_WORK_LEDGER_DIR: ledgerDir }, query: { status: "in_progress" } })
      expect(progress.items.map((item) => item.id)).toEqual(["progress"])
      const todo = await queryPortalWorkLedger(root, { env: { NAIA_WORK_LEDGER_DIR: ledgerDir }, query: { status: "todo" } })
      expect(todo.items.map((item) => item.id)).toEqual(expect.arrayContaining(["progress", "review", "open"]))
      expect(todo.summary.open).toBe(2)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it("never treats runtime-status.json as a role ledger or returns it from portal work APIs", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ledger-reserved-"))
    try {
      const ledgerDir = path.join(root, ".agents/work/ledger")
      fs.mkdirSync(ledgerDir, { recursive: true })
      fs.writeFileSync(path.join(ledgerDir, "runtime-status.json"), JSON.stringify({ version: 1, role: "runtime-status", items: [{ id: "snapshot", title: "not a card", status: "open" }] }))
      fs.writeFileSync(path.join(ledgerDir, "watch-state.json"), JSON.stringify({ version: 1, role: "watch-state", items: [] }))
      fs.writeFileSync(path.join(ledgerDir, "historical-role.json"), JSON.stringify({ version: 1, role: "historical-role", items: [] }))
      const result = await queryPortalWorkLedger(root, { env: { NAIA_WORK_LEDGER_DIR: ledgerDir }, query: { includeClosed: "true" } })
      expect(result.roles).toEqual(["historical-role"])
      expect(result.items.map((item) => item.role)).not.toContain("runtime-status")
      expect(result.items.map((item) => item.role)).not.toContain("watch-state")
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
})
