import { describe, it, expect, beforeAll, afterAll, vi } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createServer } from "../src/server.js"
import { MessengerStore } from "../src/messenger-store.js"
import { appendDecisionAudit, backfillMissingApprovalAudits, collectDecisions, messengerApprovalAuditEntry } from "../src/decisions-service.js"
import { generateNoteId, readNote, saveNote, type DocNote } from "../src/notes.js"

const APPROVAL_BODY = [
  "1. 제목: [승인 요청] 새 문서 발행",
  "2. 요약: 테스트 요약입니다",
  "3. 문서: https://docs.example.test/d/abc123",
  "PLAN-AAAAAA STEP-BBBBBB",
].join("\n")

// P2-1: /notes HTTP routes removed — tests write note files directly via notes.js
// (decisions-service still aggregates them; only the portal routes are gone).
function writeTestNote(
  root: string,
  params: { source: string; path: string; body: string; awaiting?: "human" | "agent"; authorKind?: "human" | "agent" },
): string {
  const awaiting = params.awaiting ?? (params.authorKind === "agent" ? "human" : "agent")
  if (params.awaiting !== undefined && params.awaiting !== "human" && params.awaiting !== "agent") {
    throw new Error("Invalid body: awaiting must be 'human' or 'agent'")
  }
  const now = new Date().toISOString()
  const note: DocNote = {
    schemaVersion: 1,
    id: generateNoteId(),
    source: params.source,
    path: params.path,
    quote: null,
    body: params.body,
    status: "open",
    createdAt: now,
    updatedAt: now,
    reply: null,
    resolvedAt: null,
    awaiting,
  }
  saveNote(root, note)
  return note.id
}

function patchTestNoteAwaiting(root: string, id: string, awaiting: "human" | "agent"): void {
  const existing = readNote(root, id)
  if (!existing) throw new Error("Note not found")
  existing.awaiting = awaiting
  existing.updatedAt = new Date().toISOString()
  saveNote(root, existing)
}

describe("Portal unified decisions (/api/portal/decisions)", () => {
  const TEST_SECRET = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
  const READ_HEADERS = {
    host: "localhost:3141",
    "x-naia-proxy-secret": TEST_SECRET,
    "x-naia-peer": "127.0.0.1",
    "x-naia-local": "127.0.0.1",
  }
  const WRITE_HEADERS = {
    ...READ_HEADERS,
    "x-naia-origin-ok": "1",
    "content-type": "application/json",
  }
  // 로그인 게이트가 확인한 사람 신원(대시보드가 넘기는 표시 + 계정 키).
  const GATE_HEADERS = {
    ...WRITE_HEADERS,
    "x-naia-gate-verified": "1",
    "x-ax-account-key": "reviewer",
  }
  const PUBLIC_HEADERS = {
    ...READ_HEADERS,
    "x-naia-user-email": "staff@example.com",
  }
  const PUBLIC_WRITE_HEADERS = {
    ...PUBLIC_HEADERS,
    "x-naia-origin-ok": "1",
    "content-type": "application/json",
  }

  let tempRoot: string
  let app: Awaited<ReturnType<typeof createServer>>
  let noteId: string
  let approvalMessageId: string
  let secondApprovalMessageId: string

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-decisions-"))
    fs.mkdirSync(path.join(tempRoot, "docs"), { recursive: true })
    fs.writeFileSync(path.join(tempRoot, "docs", "plan.md"), "# 계획 문서\n", "utf-8")

    // Work ledger with one waiting_human item.
    fs.mkdirSync(path.join(tempRoot, "config"), { recursive: true })
    fs.writeFileSync(
      path.join(tempRoot, "config", "work-ledger.json"),
      JSON.stringify({ version: 1, provider: { type: "discord", guild_id: "1" }, roles: [{ role: "helper" }] }),
    )
    fs.mkdirSync(path.join(tempRoot, ".agents", "work", "ledger"), { recursive: true })
    fs.writeFileSync(
      path.join(tempRoot, ".agents", "work", "ledger", "helper.json"),
      JSON.stringify({
        version: 1,
        role: "helper",
        report: { every_min: 60, channel: "10", last_msg_id: null, last_at: null },
        publication: { max_subagents: 3 },
        items: [
          {
            id: "w1",
            title: "사람 확인 필요",
            from: { channel: "10", msg_id: "11", quote: "" },
            due: null,
            status: "waiting_human",
            worker: null,
            links: ["docs/plan.md"],
            checked_at: null,
            note: "검토 바람",
          },
        ],
      }),
    )

    // Messenger approval (pending) written straight into the store.
    const dbPath = path.join(tempRoot, "data-company", "messenger", "messenger.db")
    const store = new MessengerStore(dbPath)
    try {
      const msg = store.createMessage("업무-요청", { id: "boss", kind: "human" }, APPROVAL_BODY)
      approvalMessageId = msg.id
      const row = store.db.prepare("SELECT status FROM approvals WHERE message_id=?").get(msg.id) as any
      if (!row || row.status !== "pending") throw new Error("approval row missing")
    } finally {
      store.close()
    }

    app = await createServer({ root: tempRoot, port: 3141, host: "127.0.0.1" })
    ;(app as any).proxySecret = TEST_SECRET

    // One open doc note (agent asked a human: awaiting human).
    // P2-1: /notes HTTP routes removed; write the note file directly via notes.js.
    noteId = writeTestNote(tempRoot, { source: "adk", path: "plan.md", body: "방향을 확인해 주세요", awaiting: "human" })
  })

  afterAll(async () => {
    await app.close()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it("aggregates approvals, notes, and work waits with counts", async () => {
    const res = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    expect(res.statusCode).toBe(200)
    const json = JSON.parse(res.body)
    expect(json.counts).toMatchObject({ total: 3, approvals: 1, notes: 1, workWaits: 1, publish: 0 })
    const ids = json.pending.map((i: any) => i.id)
    expect(ids).toContain(`approval:${approvalMessageId}`)
    expect(ids).toContain(`note:${noteId}`)
    expect(ids).toContain("work:helper:w1")
    expect(json.history).toEqual([])
  })

  it("dedupes by explicit linkage id (same plan/step twice -> one item)", async () => {
    const store = new MessengerStore(path.join(tempRoot, "data-company", "messenger", "messenger.db"))
    try {
      secondApprovalMessageId = store.createMessage("업무-요청", { id: "boss", kind: "human" }, `${APPROVAL_BODY}\n추가 설명`).id
    } finally {
      store.close()
    }
    const res = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    const json = JSON.parse(res.body)
    const approvals = json.pending.filter((i: any) => i.kind === "approval")
    expect(approvals).toHaveLength(1)
    expect(json.counts.total).toBe(3)
  })

  it("acknowledging a note moves it to permanent history with an audit trail", async () => {
    const resolve = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/note:${noteId}/resolve`,
      headers: WRITE_HEADERS,
      payload: JSON.stringify({ action: "acknowledge", comment: "확인했습니다" }),
    })
    expect(resolve.statusCode).toBe(200)
    const item = JSON.parse(resolve.body).item
    expect(item.status).toBe("acknowledged")

    const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    const json = JSON.parse(snap.body)
    expect(json.pending.map((i: any) => i.id)).not.toContain(`note:${noteId}`)
    expect(json.history.map((i: any) => i.id)).toContain(`note:${noteId}`)
    expect(json.counts).toMatchObject({ total: 2, notes: 0 })

    const audit = fs.readFileSync(path.join(tempRoot, ".agents", "work", "state", "decisions-audit.jsonl"), "utf-8")
    expect(audit).toContain(`note:${noteId}`)
    expect(audit).toContain("acknowledge")
  })

  it("approving a messenger approval writes back and preserves history", async () => {
    const resolve = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${approvalMessageId}/resolve`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ action: "approve", code: "PLAN-AAAAAA STEP-BBBBBB" }),
    })
    expect(resolve.statusCode).toBe(200)
    expect(JSON.parse(resolve.body).item.status).toBe("approved")

    const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    const json = JSON.parse(snap.body)
    expect(json.pending.map((i: any) => i.id)).not.toContain(`approval:${approvalMessageId}`)
    const hist = json.history.find((i: any) => i.id === `approval:${approvalMessageId}`)
    expect(hist?.status).toBe("approved")
    // The duplicate request for the same plan/step stays pending until resolved itself.
    expect(json.pending.map((i: any) => i.id)).toContain(`approval:${secondApprovalMessageId}`)
    expect(json.counts.approvals).toBe(1)
  })

  it("rejects bad actions, unknown ids, and untrusted writes", async () => {
    const bad = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/note:${noteId}/resolve`,
      headers: WRITE_HEADERS,
      payload: JSON.stringify({ action: "explode" }),
    })
    expect(bad.statusCode).toBe(400)

    const missing = await app.inject({
      method: "POST",
      url: "/api/portal/decisions/note:20990101-000000-abcdef/resolve",
      headers: WRITE_HEADERS,
      payload: JSON.stringify({ action: "acknowledge" }),
    })
    expect(missing.statusCode).toBe(404)

    const untrusted = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/work:helper:w1/resolve`,
      headers: { host: "localhost:3141", "content-type": "application/json" },
      payload: JSON.stringify({ action: "acknowledge" }),
    })
    expect(untrusted.statusCode).toBe(403)
  })

  it("public-mode proxy requests never see decisions (403, no leak)", async () => {
    const get = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: PUBLIC_HEADERS })
    expect(get.statusCode).toBe(403)
    expect(get.body).not.toContain("approval:")
    const post = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${approvalMessageId}/resolve`,
      headers: PUBLIC_WRITE_HEADERS,
      payload: JSON.stringify({ action: "approve", code: "PLAN-AAAAAA STEP-BBBBBB" }),
    })
    expect(post.statusCode).toBe(403)
    expect(post.body).not.toContain("approval:")
  })

  it("approval resolve without the verified human gate is rejected", async () => {
    const pendingId = makeApproval("PLAN-CCCCC1", "STEP-DDDDD1")
    const noGate = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${pendingId}/resolve`,
      headers: WRITE_HEADERS,
      payload: JSON.stringify({ action: "approve", code: "PLAN-CCCCC1 STEP-DDDDD1" }),
    })
    expect(noGate.statusCode).toBe(401)
    const displayOnly = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${pendingId}/resolve`,
      headers: { ...WRITE_HEADERS, "x-ax-user": "boss" },
      payload: JSON.stringify({ action: "approve", code: "PLAN-CCCCC1 STEP-DDDDD1" }),
    })
    expect(displayOnly.statusCode).toBe(401)
    const synthetic = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${pendingId}/resolve`,
      headers: { ...WRITE_HEADERS, "x-naia-gate-verified": "1", "x-ax-account-key": "dashboard" },
      payload: JSON.stringify({ action: "approve", code: "PLAN-CCCCC1 STEP-DDDDD1" }),
    })
    expect(synthetic.statusCode).toBe(403)
    const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    expect(JSON.parse(snap.body).pending.map((i: any) => i.id)).toContain(`approval:${pendingId}`)
  })

  it("acknowledging a pending approval is rejected and keeps it pending", async () => {
    const pendingId = makeApproval("PLAN-CCCCC2", "STEP-DDDDD2")
    const ack = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${pendingId}/resolve`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ action: "acknowledge" }),
    })
    expect(ack.statusCode).toBe(400)
    const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    const json = JSON.parse(snap.body)
    expect(json.pending.map((i: any) => i.id)).toContain(`approval:${pendingId}`)
    expect(json.history.map((i: any) => i.id)).not.toContain(`approval:${pendingId}`)
  })

  it("approve from the decisions inbox requires the typed approval code", async () => {
    const pendingId = makeApproval("PLAN-EEEEE1", "STEP-FFFFF1")
    const post = (payload: object) =>
      app.inject({
        method: "POST",
        url: `/api/portal/decisions/approval:${pendingId}/resolve`,
        headers: GATE_HEADERS,
        payload: JSON.stringify(payload),
      })
    const stillPending = async () => {
      const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
      return JSON.parse(snap.body).pending.map((i: any) => i.id).includes(`approval:${pendingId}`)
    }
    expect((await post({ action: "approve" })).statusCode).toBe(400)
    expect(await stillPending()).toBe(true)
    expect((await post({ action: "approve", code: "PLAN-EEEEE1 STEP-WRONG0" })).statusCode).toBe(400)
    expect((await post({ action: "approve", code: "PLAN-EEEEE1" })).statusCode).toBe(400)
    expect((await post({ action: "approve", code: 12345 })).statusCode).toBe(400)
    expect(await stillPending()).toBe(true)
    const ok = await post({ action: "approve", code: " plan-eeeee1   step-fffff1 " })
    expect(ok.statusCode).toBe(200)
    expect(JSON.parse(ok.body).item.status).toBe("approved")
    expect(await stillPending()).toBe(false)
  })

  it("reject from the decisions inbox needs no code", async () => {
    const pendingId = makeApproval("PLAN-EEEEE2", "STEP-FFFFF2")
    const res = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${pendingId}/resolve`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ action: "reject" }),
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).item.status).toBe("rejected")
  })

  it("verified resolve emits SSE events and writes permanent audit history", async () => {
    const pendingId = makeApproval("PLAN-CCCCC3", "STEP-DDDDD3")
    const resolve = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${pendingId}/resolve`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ action: "approve", code: "PLAN-CCCCC3 STEP-DDDDD3" }),
    })
    expect(resolve.statusCode).toBe(200)
    expect(JSON.parse(resolve.body).item.actor).toBe("reviewer")
    const store = new MessengerStore(path.join(tempRoot, "data-company", "messenger", "messenger.db"))
    try {
      const types = (store.db.prepare("SELECT type FROM messenger_events ORDER BY id").all() as any[]).map((r) => String(r.type))
      expect(types).toContain("approval")
      expect(types).not.toContain("message")
    } finally {
      store.close()
    }
    const audit = fs.readFileSync(path.join(tempRoot, ".agents", "work", "state", "decisions-audit.jsonl"), "utf-8")
    expect(audit).toContain(`approval:${pendingId}`)
  })

  it("only human-turn notes count; agent-turn feedback stays out of the inbox", async () => {
    const before = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    const notesBefore = JSON.parse(before.body).counts.notes
    // Human-authored feedback (no explicit turn) is the agent's turn: not counted.
    const feedbackId = writeTestNote(tempRoot, { source: "adk", path: "plan.md", body: "방향 좋습니다" })
    expect(readNote(tempRoot, feedbackId)?.awaiting).toBe("agent")
    // Agent-authored question defaults to the human's turn: counted.
    const questionId = writeTestNote(tempRoot, { source: "adk", path: "plan.md", body: "어느 안이 좋을까요", authorKind: "agent" })
    expect(readNote(tempRoot, questionId)?.awaiting).toBe("human")
    writeTestNote(tempRoot, { source: "adk", path: "plan.md", body: "사람 확인 요청", awaiting: "human" })
    expect(() =>
      writeTestNote(tempRoot, { source: "adk", path: "plan.md", body: "x", awaiting: "someone" as any }),
    ).toThrow("Invalid body: awaiting must be 'human' or 'agent'")
    const after = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    expect(JSON.parse(after.body).counts.notes).toBe(notesBefore + 2)
    // Flipping the feedback note to the human's turn brings it into the inbox.
    patchTestNoteAwaiting(tempRoot, feedbackId, "human")
    const flipped = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    expect(JSON.parse(flipped.body).counts.notes).toBe(notesBefore + 3)
  })

  it("a one-shot post-commit audit failure self-heals on retry/read and survives DB removal", async () => {
    // 독립 루트에서 돌린다: DB 제거가 공용 suite DB의 WAL을 깨지 않게 한다.
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "adk-decisions-heal-"))
    fs.mkdirSync(path.join(root2, "docs"), { recursive: true })
    fs.writeFileSync(path.join(root2, "docs", "plan.md"), "# 계획 문서\n", "utf-8")
    const dbPath = path.join(root2, "data-company", "messenger", "messenger.db")
    const setup = new MessengerStore(dbPath)
    let pendingId: string
    try {
      pendingId = setup.createMessage("업무-요청", { id: "boss", kind: "human" }, APPROVAL_BODY).id
    } finally {
      setup.close()
    }
    const app2 = await createServer({ root: root2, port: 3142, host: "127.0.0.1" })
    ;(app2 as any).proxySecret = TEST_SECRET
    try {
      const auditFile = path.join(root2, ".agents", "work", "state", "decisions-audit.jsonl")
      // 커밋 뒤 감사 쓰기 한 번만 실패시킨다: pre-check(503)는 통과하고 append에서 500.
      const appendSpy = vi.spyOn(fs, "appendFileSync").mockImplementationOnce(() => {
        throw new Error("injected post-commit audit failure")
      })
      try {
        const failed = await app2.inject({
          method: "POST",
          url: `/api/portal/messenger/approvals/${pendingId}`,
          headers: { ...GATE_HEADERS, host: "localhost:3142" },
          payload: JSON.stringify({ decision: "reject" }),
        })
        expect(failed.statusCode).toBe(500)
        expect(JSON.parse(failed.body)).toEqual({ error: "Audit log unavailable" })
      } finally {
        appendSpy.mockRestore()
      }
      // 커밋은 됐지만 감사 기록은 비어 있다.
      const decided = new MessengerStore(dbPath)
      try {
        expect((decided.db.prepare("SELECT status FROM approvals WHERE message_id=?").get(pendingId) as any)?.status).toBe("rejected")
      } finally {
        decided.close()
      }
      expect(fs.readFileSync(auditFile, "utf-8")).not.toContain(`approval:${pendingId}`)
      // 재시도는 409이지만 그 전에 영구 기록을 치유한다.
      const retry = await app2.inject({
        method: "POST",
        url: `/api/portal/messenger/approvals/${pendingId}`,
        headers: { ...GATE_HEADERS, host: "localhost:3142" },
        payload: JSON.stringify({ decision: "reject" }),
      })
      expect(retry.statusCode).toBe(409)
      expect(fs.readFileSync(auditFile, "utf-8")).toContain(`approval:${pendingId}`)
      // 읽기 경로도 치유한다: 다시 읽어도 감사 기록이 유지된다.
      const reread = await app2.inject({ method: "GET", url: "/api/portal/decisions", headers: { ...READ_HEADERS, host: "localhost:3142" } })
      expect(reread.statusCode).toBe(200)
      expect(JSON.parse(reread.body).history.map((i: any) => i.id)).toContain(`approval:${pendingId}`)
      // 메신저 DB를 통째로 치워도 영구 history에 결정이 남는다.
      await app2.close()
      fs.renameSync(dbPath, `${dbPath}.healed`)
      try {
        fs.rmSync(`${dbPath}-wal`, { force: true })
        fs.rmSync(`${dbPath}-shm`, { force: true })
      } catch {}
      const app3 = await createServer({ root: root2, port: 3143, host: "127.0.0.1" })
      ;(app3 as any).proxySecret = TEST_SECRET
      try {
        const snap = await app3.inject({ method: "GET", url: "/api/portal/decisions", headers: { ...READ_HEADERS, host: "localhost:3143" } })
        expect(snap.statusCode).toBe(200)
        const hist = (JSON.parse(snap.body).history as any[]).find((i) => i.id === `approval:${pendingId}`)
        expect(hist?.status).toBe("rejected")
      } finally {
        await app3.close()
      }
    } finally {
      try {
        await app2.close()
      } catch {}
      fs.rmSync(root2, { recursive: true, force: true })
    }
  })

  it("messenger-side resolution stays in history even when its DB is gone", async () => {
    const pendingId = makeApproval("PLAN-CCCCC4", "STEP-DDDDD4")
    const decided = await app.inject({
      method: "POST",
      url: `/api/portal/messenger/approvals/${pendingId}`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ decision: "reject" }),
    })
    expect(decided.statusCode).toBe(200)
    const audit = fs.readFileSync(path.join(tempRoot, ".agents", "work", "state", "decisions-audit.jsonl"), "utf-8")
    expect(audit).toContain(`approval:${pendingId}`)
    const dbPath = path.join(tempRoot, "data-company", "messenger", "messenger.db")
    fs.renameSync(dbPath, `${dbPath}.gone`)
    try {
      fs.rmSync(`${dbPath}-wal`, { force: true })
      fs.rmSync(`${dbPath}-shm`, { force: true })
    } catch {}
    const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    expect(snap.statusCode).toBe(200)
    const json = JSON.parse(snap.body)
    expect(json.pending.map((i: any) => i.id)).not.toContain(`approval:${pendingId}`)
    const hist = json.history.find((i: any) => i.id === `approval:${pendingId}`)
    expect(hist?.status).toBe("rejected")
  })

  it("heals a post-commit audit gap from a configured messenger dbPath on GET-only read", async () => {
    // Custom `createServer({ messenger: { dbPath } })`: no 409 retry at all —
    // one GET must heal the audit, stay at one row, and survive DB removal.
    const root3 = fs.mkdtempSync(path.join(os.tmpdir(), "adk-decisions-customdb-"))
    fs.mkdirSync(path.join(root3, "docs"), { recursive: true })
    fs.writeFileSync(path.join(root3, "docs", "plan.md"), "# 계획 문서\n", "utf-8")
    const customDbPath = path.join(root3, "custom", "msg.db")
    const setup = new MessengerStore(customDbPath)
    let pendingId: string
    try {
      pendingId = setup.createMessage("업무-요청", { id: "boss", kind: "human" }, APPROVAL_BODY).id
    } finally {
      setup.close()
    }
    const app3 = await createServer({ root: root3, port: 3144, host: "127.0.0.1", messenger: { dbPath: customDbPath } })
    ;(app3 as any).proxySecret = TEST_SECRET
    try {
      const auditFile = path.join(root3, ".agents", "work", "state", "decisions-audit.jsonl")
      const appendSpy = vi.spyOn(fs, "appendFileSync").mockImplementationOnce(() => {
        throw new Error("injected post-commit audit failure")
      })
      try {
        const failed = await app3.inject({
          method: "POST",
          url: `/api/portal/messenger/approvals/${pendingId}`,
          headers: { ...GATE_HEADERS, host: "localhost:3144" },
          payload: JSON.stringify({ decision: "approve", code: "PLAN-AAAAAA STEP-BBBBBB" }),
        })
        expect(failed.statusCode).toBe(500)
        expect(JSON.parse(failed.body)).toEqual({ error: "Audit log unavailable" })
      } finally {
        appendSpy.mockRestore()
      }
      const decided = new MessengerStore(customDbPath)
      try {
        expect((decided.db.prepare("SELECT status FROM approvals WHERE message_id=?").get(pendingId) as any)?.status).toBe("approved")
      } finally {
        decided.close()
      }
      expect(fs.readFileSync(auditFile, "utf-8")).not.toContain(`approval:${pendingId}`)
      // GET-only healing: no 409 retry happens before this read.
      const first = await app3.inject({ method: "GET", url: "/api/portal/decisions", headers: { ...READ_HEADERS, host: "localhost:3144" } })
      expect(first.statusCode).toBe(200)
      expect(JSON.parse(first.body).history.map((i: any) => i.id)).toContain(`approval:${pendingId}`)
      expect(fs.readFileSync(auditFile, "utf-8").split("\n").filter((l) => l.trim())).toHaveLength(1)
      // A second GET stays at exactly one row (no duplicate append).
      const second = await app3.inject({ method: "GET", url: "/api/portal/decisions", headers: { ...READ_HEADERS, host: "localhost:3144" } })
      expect(second.statusCode).toBe(200)
      expect(fs.readFileSync(auditFile, "utf-8").split("\n").filter((l) => l.trim())).toHaveLength(1)
      // Removing the custom DB keeps the decision in permanent history.
      await app3.close()
      fs.rmSync(customDbPath, { force: true })
      try {
        fs.rmSync(`${customDbPath}-wal`, { force: true })
        fs.rmSync(`${customDbPath}-shm`, { force: true })
      } catch {}
      const app4 = await createServer({ root: root3, port: 3145, host: "127.0.0.1", messenger: { dbPath: customDbPath } })
      ;(app4 as any).proxySecret = TEST_SECRET
      try {
        const snap = await app4.inject({ method: "GET", url: "/api/portal/decisions", headers: { ...READ_HEADERS, host: "localhost:3145" } })
        expect(snap.statusCode).toBe(200)
        const hist = (JSON.parse(snap.body).history as any[]).find((i) => i.id === `approval:${pendingId}`)
        expect(hist?.status).toBe("approved")
      } finally {
        await app4.close()
      }
    } finally {
      try {
        await app3.close()
      } catch {}
      fs.rmSync(root3, { recursive: true, force: true })
    }
  })

  it("concurrent backfills append exactly one audit line per decision", async () => {
    const rootC = fs.mkdtempSync(path.join(os.tmpdir(), "adk-decisions-race-"))
    fs.mkdirSync(path.join(rootC, "docs"), { recursive: true })
    fs.writeFileSync(path.join(rootC, "docs", "plan.md"), "# 계획 문서\n", "utf-8")
    const customDbPath = path.join(rootC, "custom", "msg.db")
    const setup = new MessengerStore(customDbPath)
    let pendingId: string
    try {
      pendingId = setup.createMessage("업무-요청", { id: "boss", kind: "human" }, APPROVAL_BODY).id
      setup.decideApproval(pendingId, { id: "boss", kind: "human" }, "approve")
    } finally {
      setup.close()
    }
    const results = await Promise.all(
      Array.from({ length: 8 }, () => backfillMissingApprovalAudits(rootC, process.env, customDbPath)),
    )
    expect(results.reduce((sum, n) => sum + n, 0)).toBe(1)
    const lines = fs.readFileSync(path.join(rootC, ".agents", "work", "state", "decisions-audit.jsonl"), "utf-8")
      .split("\n")
      .filter((l) => l.trim())
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(`approval:${pendingId}`)
    fs.rmSync(rootC, { recursive: true, force: true })
  })

  it("normal append after backfill keeps exactly one audit row per approval", async () => {
    // V5 race: messenger commit -> bulk backfill fills the audit -> the normal
    // messenger append bypassed the lock and appended the same id a second time.
    // The unified lock + dedupe in appendDecisionAudit must keep exactly one row.
    const rootD = fs.mkdtempSync(path.join(os.tmpdir(), "adk-decisions-dedupe-"))
    fs.mkdirSync(path.join(rootD, "docs"), { recursive: true })
    fs.writeFileSync(path.join(rootD, "docs", "plan.md"), "# 계획 문서\n", "utf-8")
    const customDbPath = path.join(rootD, "custom", "msg.db")
    const setup = new MessengerStore(customDbPath)
    let pendingId: string
    try {
      pendingId = setup.createMessage("업무-요청", { id: "boss", kind: "human" }, APPROVAL_BODY).id
      setup.decideApproval(pendingId, { id: "boss", kind: "human" }, "approve")
    } finally {
      setup.close()
    }
    try {
      // Commit happened, but the normal audit append has not run yet:
      // backfill heals the gap first.
      expect(await backfillMissingApprovalAudits(rootD, process.env, customDbPath)).toBe(1)
      // Then the normal messenger append for the same approval runs late.
      await appendDecisionAudit(rootD, messengerApprovalAuditEntry({
        messageId: pendingId,
        body: APPROVAL_BODY,
        planCode: "PLAN-AAAAAA",
        stepCode: "STEP-BBBBBB",
        action: "approve",
        outcome: "approved",
        actor: "boss",
        via: "messenger",
      }))
      const lines = fs.readFileSync(path.join(rootD, ".agents", "work", "state", "decisions-audit.jsonl"), "utf-8")
        .split("\n")
        .filter((l) => l.trim())
      expect(lines).toHaveLength(1)
      expect(lines.filter((l) => l.includes(`approval:${pendingId}`))).toHaveLength(1)
    } finally {
      fs.rmSync(rootD, { recursive: true, force: true })
    }
  })

  function makeApproval(plan: string, step: string): string {
    const store = new MessengerStore(path.join(tempRoot, "data-company", "messenger", "messenger.db"))
    try {
      return store.createMessage(
        "업무-요청",
        { id: "boss", kind: "human" },
        ["1. 제목: [승인 요청] 새 문서 발행", "2. 요약: 테스트 요약입니다", "3. 문서: https://docs.example.test/d/abc123", `${plan} ${step}`].join("\n"),
      ).id
    } finally {
      store.close()
    }
  }

  it("gates work-wait items in decisions and propagates doc/url links and quote detail for eligible items", async () => {
    const rootW = fs.mkdtempSync(path.join(os.tmpdir(), "adk-decisions-work-links-"))
    try {
      fs.mkdirSync(path.join(rootW, "docs"), { recursive: true })
      fs.writeFileSync(path.join(rootW, "docs", "spec.md"), "# Spec\n", "utf-8")
      fs.mkdirSync(path.join(rootW, "config"), { recursive: true })
      fs.writeFileSync(
        path.join(rootW, "config", "work-ledger.json"),
        JSON.stringify({ version: 1, provider: { type: "discord", guild_id: "1" }, roles: [{ role: "helper" }] }),
      )
      fs.mkdirSync(path.join(rootW, ".agents", "work", "ledger"), { recursive: true })
      fs.writeFileSync(
        path.join(rootW, ".agents", "work", "ledger", "helper.json"),
        JSON.stringify({
          version: 1,
          role: "helper",
          report: { every_min: 60, channel: "10", last_msg_id: null, last_at: null },
          publication: { max_subagents: 3 },
          items: [
            {
              id: "card-doc",
              title: "문서 결과 링크 우선",
              from: { channel: "10", msg_id: "11", quote: "인용문" },
              due: null,
              status: "waiting_human",
              worker: null,
              links: ["docs/spec.md", "https://external.example.test/second"],
              checked_at: null,
              note: "문서 검토 요청 https://external.example.test/second",
            },
            {
              id: "card-url",
              title: "외부 URL 결과 링크 차선",
              from: { channel: "10", msg_id: "12", quote: "" },
              due: null,
              status: "waiting_human",
              worker: null,
              links: ["https://external.example.test/report"],
              checked_at: null,
              note: "외부 링크 검토",
            },
            {
              id: "card-quote",
              title: "문서 링크와 quote detail 폴백",
              from: { channel: "10", msg_id: "13", quote: "원글 인용 맥락입니다" },
              due: null,
              status: "waiting_human",
              worker: null,
              links: ["docs/spec.md"],
              checked_at: null,
              note: "",
            },
            {
              id: "card-human-action",
              title: "11월 2회차 정산 승인 요청",
              from: { channel: "10", msg_id: "17", quote: "원글 인용" },
              due: null,
              status: "waiting_human",
              worker: null,
              links: ["docs/spec.md"],
              human_action: "정산 금액 최종 승인 필요",
              checked_at: null,
              note: "보조 메모",
            },
            {
              id: "card-round-prefix",
              title: "회차 3: 내부 수집 정리",
              from: { channel: "10", msg_id: "18", quote: "" },
              due: null,
              status: "waiting_human",
              worker: null,
              links: ["docs/spec.md"],
              checked_at: null,
              note: "회차 접두사 서브태스크",
            },
            {
              id: "card-worker",
              title: "담당 일꾼 서브태스크",
              from: { channel: "10", msg_id: "14", quote: "" },
              due: null,
              status: "waiting_human",
              worker: { name: "w-doc", result: "docs/spec.md" },
              checked_at: null,
              note: "내부 작업",
            },
            {
              id: "card-prefix",
              title: "일꾼: 어드민 게시 2단계",
              from: { channel: "10", msg_id: "15", quote: "" },
              due: null,
              status: "waiting_human",
              worker: null,
              links: ["docs/spec.md"],
              checked_at: null,
              note: "서브에이전트 접두사",
            },
            {
              id: "card-source-only",
              title: "원글 링크만 있고 근거 문서 없음",
              from: { channel: "10", msg_id: "16", quote: "원글만 있음" },
              due: null,
              status: "waiting_human",
              worker: null,
              checked_at: null,
              note: "",
            },
            {
              id: "card-none",
              title: "링크 없음",
              from: { channel: "", msg_id: "", quote: "" },
              due: null,
              status: "waiting_human",
              worker: null,
              checked_at: null,
              note: "",
            },
          ],
        }),
      )

      const snap = await collectDecisions(rootW, { env: {} })
      const byId = new Map(snap.pending.map((i) => [i.id, i]))

      expect(snap.counts.workWaits).toBe(4)
      expect(byId.has("work:helper:card-worker")).toBe(false)
      expect(byId.has("work:helper:card-prefix")).toBe(false)
      expect(byId.has("work:helper:card-round-prefix")).toBe(false)
      expect(byId.has("work:helper:card-source-only")).toBe(false)
      expect(byId.has("work:helper:card-none")).toBe(false)

      const humanActionItem = byId.get("work:helper:card-human-action")
      expect(humanActionItem).toBeDefined()
      expect(humanActionItem?.detail).toBe("정산 금액 최종 승인 필요")

      const docItem = byId.get("work:helper:card-doc")
      expect(docItem).toBeDefined()
      expect(docItem?.source).toBe("adk")
      expect(docItem?.path).toBe("spec.md")
      expect(docItem?.url).toContain("/docs?")
      expect(docItem?.url).toContain("source=adk")
      expect(docItem?.url).toContain("path=spec.md")
      expect(docItem?.detail).toBe("문서 검토 요청 https://external.example.test/second")

      const urlItem = byId.get("work:helper:card-url")
      expect(urlItem).toBeDefined()
      expect(urlItem?.source).toBeNull()
      expect(urlItem?.path).toBeNull()
      expect(urlItem?.url).toBe("https://external.example.test/report")

      const quoteItem = byId.get("work:helper:card-quote")
      expect(quoteItem).toBeDefined()
      expect(quoteItem?.source).toBe("adk")
      expect(quoteItem?.path).toBe("spec.md")
      expect(quoteItem?.detail).toBe("원글 인용 맥락입니다")
    } finally {
      fs.rmSync(rootW, { recursive: true, force: true })
    }
  })

  it("parses single 4-line inline approval code messages alongside legacy 2-message pattern and ignores completion reports", async () => {
    const rootInline = fs.mkdtempSync(path.join(os.tmpdir(), "adk-decisions-inline-code-"))
    const dbPath = path.join(rootInline, "data-company", "messenger", "messenger.db")
    try {
      const store = new MessengerStore(dbPath)
      try {
        // 1. 4-line single message with inline `승인 코드:`
        store.createMessage(
          "업무-요청",
          { id: "alpha", kind: "agent" },
          [
            "제목: [운영 배포] 인라인 승인 코드 테스트",
            "요약: 단일 4줄 양식 승인 요청입니다",
            "문서: https://docs.example.test/d/inline01",
            "승인 코드: PROD-AX-INLINE-01",
          ].join("\n"),
        )
        // 2. Markdown bullet + bold + backtick variant
        store.createMessage(
          "업무-요청",
          { id: "alpha", kind: "agent" },
          [
            "제목: [운영 배포] 마크다운 인라인 승인 코드",
            "문서: https://docs.example.test/d/inline02",
            "- **승인 코드**: `PROD-AX-INLINE-02`",
          ].join("\n"),
        )
        // 3. Inline code without `제목:` falls back to preceding agent message
        store.createMessage(
          "업무-요청",
          { id: "alpha", kind: "agent" },
          [
            "제목: [폴백 확인] 직전 메시지 제목 사용",
            "문서: https://docs.example.test/d/fallback03",
          ].join("\n"),
        )
        store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "승인 코드: PROD-AX-FALLBACK-03")
        // 4. Legacy 2-message standalone code pattern
        store.createMessage(
          "업무-요청",
          { id: "alpha", kind: "agent" },
          [
            "1. 제목: [운영 배포] 기존 2메시지 패턴",
            "2. 요약: 단독 코드 메시지 테스트",
            "3. 문서: https://docs.example.test/d/legacy04",
          ].join("\n"),
        )
        store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "PROD-AX-LEGACY-04")
        // 5. Completion report must NOT be misidentified as an approval request
        store.createMessage(
          "업무-요청",
          { id: "alpha", kind: "agent" },
          [
            "제목: [반영 완료] 운영 배포 결과",
            "반영 완료: PROD-AX-DONE-99",
          ].join("\n"),
        )
        // 6. Security invariant: agent echoing the code must NOT approve it
        store.createMessage("업무-요청", { id: "beta", kind: "agent" }, "PROD-AX-INLINE-01")
      } finally {
        store.close()
      }

      const snapPending = await collectDecisions(rootInline, { dbPath })
      const pendingByCode = new Map(snapPending.pending.map((item) => [item.decisionId, item]))

      expect(snapPending.counts.approvals).toBe(4)
      expect(pendingByCode.has("PROD-AX-DONE-99")).toBe(false)
      expect(snapPending.history).toHaveLength(0)

      const inline1 = pendingByCode.get("PROD-AX-INLINE-01")
      expect(inline1).toBeDefined()
      expect(inline1?.id).toBe("channel-approval:PROD-AX-INLINE-01")
      expect(inline1?.status).toBe("pending")
      expect(inline1?.title).toBe("[운영 배포] 인라인 승인 코드 테스트")
      expect(inline1?.url).toBe("https://docs.example.test/d/inline01")
      expect(inline1?.actor).toBe("alpha")

      const inline2 = pendingByCode.get("PROD-AX-INLINE-02")
      expect(inline2).toBeDefined()
      expect(inline2?.title).toBe("[운영 배포] 마크다운 인라인 승인 코드")
      expect(inline2?.url).toBe("https://docs.example.test/d/inline02")

      const fallback3 = pendingByCode.get("PROD-AX-FALLBACK-03")
      expect(fallback3).toBeDefined()
      expect(fallback3?.title).toBe("[폴백 확인] 직전 메시지 제목 사용")
      expect(fallback3?.url).toBe("https://docs.example.test/d/fallback03")

      const legacy4 = pendingByCode.get("PROD-AX-LEGACY-04")
      expect(legacy4).toBeDefined()
      expect(legacy4?.title).toBe("[운영 배포] 기존 2메시지 패턴")
      expect(legacy4?.url).toBe("https://docs.example.test/d/legacy04")

      // Human replies approve inline1 & legacy4 and reject inline2
      const store2 = new MessengerStore(dbPath)
      try {
        store2.createMessage("업무-요청", { id: "reviewer", kind: "human" }, "PROD-AX-INLINE-01")
        store2.createMessage("업무-요청", { id: "reviewer", kind: "human" }, "반려 PROD-AX-INLINE-02")
        store2.createMessage("업무-요청", { id: "reviewer", kind: "human" }, "승인 PROD-AX-LEGACY-04")
      } finally {
        store2.close()
      }

      const snapDecided = await collectDecisions(rootInline, { dbPath })
      expect(snapDecided.pending.map((i) => i.decisionId)).toEqual(["PROD-AX-FALLBACK-03"])
      expect(snapDecided.counts.approvals).toBe(1)

      const historyByCode = new Map(snapDecided.history.map((item) => [item.decisionId, item]))
      expect(historyByCode.get("PROD-AX-INLINE-01")?.status).toBe("approved")
      expect(historyByCode.get("PROD-AX-INLINE-01")?.actor).toBe("reviewer")
      expect(historyByCode.get("PROD-AX-INLINE-02")?.status).toBe("rejected")
      expect(historyByCode.get("PROD-AX-INLINE-02")?.actor).toBe("reviewer")
      expect(historyByCode.get("PROD-AX-LEGACY-04")?.status).toBe("approved")
      expect(historyByCode.get("PROD-AX-LEGACY-04")?.actor).toBe("reviewer")
    } finally {
      fs.rmSync(rootInline, { recursive: true, force: true })
    }
  })
})
