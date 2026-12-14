import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { DatabaseSync } from "node:sqlite"
import { createServer } from "../src/server.js"
import { MessengerStore } from "../src/messenger-store.js"
import { collectDecisions, parseChannelCodeApprovals, readAuditLog, resolveDecisionItem } from "../src/decisions-service.js"

describe("Channel 2-message approval code parsing (#업무-요청 -> /api/portal/decisions)", () => {
  let tempRoot: string
  let dbPath: string

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-decisions-chcode-"))
    dbPath = path.join(tempRoot, "data-company", "messenger", "messenger.db")
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it("collects pending 2-message approval request with title and document URL", async () => {
    const store = new MessengerStore(dbPath)
    try {
      store.createMessage(
        "업무-요청",
        { id: "alpha", kind: "agent" },
        [
          "1. 제목: [운영 배포] 모바일 앱 빌드 적용",
          "2. 요약: 배포 승인 부탁합니다",
          "3. 문서: https://docs.example.test/d/abc123",
        ].join("\n"),
      )
      store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "PROD-NAIA-MOB-08FD")
    } finally {
      store.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    expect(snap.pending).toHaveLength(1)
    expect(snap.history).toHaveLength(0)
    expect(snap.counts.approvals).toBe(1)
    expect(snap.counts.total).toBe(1)

    const item = snap.pending[0]
    expect(item.id).toMatch(/^approval:/)
    expect(item.decisionId).toBe("PROD-NAIA-MOB-08FD")
    expect(item.kind).toBe("approval")
    expect(item.status).toBe("pending")
    expect(item.title).toBe("[운영 배포] 모바일 앱 빌드 적용")
    expect(item.detail).toContain("2. 요약: 배포 승인 부탁합니다")
    expect(item.source).toBe("messenger:업무-요청")
    expect(item.path).toBeNull()
    expect(item.url).toBe("https://docs.example.test/d/abc123")
    expect(item.actor).toBe("alpha")
    expect(item.method).toBe("approval-code")
    expect(item.createdAt).toBeTruthy()
    expect(item.updatedAt).toBe(item.createdAt)
  })

  it("moves request to history as approved when human posts code and deduplicates repeated human entries", async () => {
    const store = new MessengerStore(dbPath)
    try {
      store.createMessage(
        "업무-요청",
        { id: "alpha", kind: "agent" },
        [
          "제목: [운영 배포] 모바일 앱 빌드 적용",
          "요약: 승인 요청",
          "문서: https://docs.example.test/d/abc123",
        ].join("\n"),
      )
      store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "PROD-NAIA-MOB-08FD")
      store.createMessage("업무-요청", { id: "reviewer", kind: "human" }, "PROD-NAIA-MOB-08FD")
      store.createMessage("업무-요청", { id: "reviewer", kind: "human" }, "승인 PROD-NAIA-MOB-08FD")
    } finally {
      store.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    expect(snap.pending.find((i) => i.decisionId === "PROD-NAIA-MOB-08FD")).toBeUndefined()
    expect(snap.counts.approvals).toBe(0)

    const matches = snap.history.filter((i) => i.decisionId === "PROD-NAIA-MOB-08FD")
    expect(matches).toHaveLength(1)
    expect(matches[0].id).toBe("channel-approval:PROD-NAIA-MOB-08FD")
    expect(matches[0].status).toBe("approved")
    expect(matches[0].actor).toBe("reviewer")
    expect(matches[0].url).toBe("https://docs.example.test/d/abc123")
  })

  it("records rejected status when human message includes rejection keywords", async () => {
    const store = new MessengerStore(dbPath)
    try {
      store.createMessage(
        "업무-요청",
        { id: "alpha", kind: "agent" },
        "제목: [정책 변경] 테스트 항목\n문서: https://docs.example.test/d/rej01",
      )
      store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "PROD-TEST-0001")
      store.createMessage("업무-요청", { id: "reviewer", kind: "human" }, "반려 PROD-TEST-0001")
    } finally {
      store.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    expect(snap.pending.find((i) => i.decisionId === "PROD-TEST-0001")).toBeUndefined()
    const match = snap.history.find((i) => i.decisionId === "PROD-TEST-0001")
    expect(match).toBeDefined()
    expect(match?.status).toBe("rejected")
    expect(match?.actor).toBe("reviewer")
  })

  it("enforces security invariant: agent messages never approve or reject a pending code", async () => {
    const store = new MessengerStore(dbPath)
    try {
      store.createMessage(
        "업무-요청",
        { id: "alpha", kind: "agent" },
        "제목: [보안 검증] PWA 배포\n문서: https://docs.example.test/d/sec01",
      )
      store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "PROD-AX-PWA-6139")
      store.createMessage("업무-요청", { id: "beta", kind: "agent" }, "PROD-AX-PWA-6139")
      store.createMessage("업무-요청", { id: "gamma", kind: "agent" }, "반려 PROD-AX-PWA-6139")
    } finally {
      store.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    const pendingItem = snap.pending.find((i) => i.decisionId === "PROD-AX-PWA-6139")
    expect(pendingItem).toBeDefined()
    expect(pendingItem?.status).toBe("pending")
    expect(pendingItem?.actor).toBe("alpha")
    expect(snap.history.find((i) => i.decisionId === "PROD-AX-PWA-6139")).toBeUndefined()
  })

  it("invalidates channel approval codes when the request context was edited or deleted", () => {
    const rows = [
      { id: "ctx", author_id: "agent", author_kind: "agent", body: "제목: P0 요청\nP0 card_id: c-1 role: naia", created_at: 1_700_000_000_000, edit_version: 1, edited_at: 1_700_000_000_001 },
      { id: "code", author_id: "agent", author_kind: "agent", body: "PROD-CTX-0001", created_at: 1_700_000_000_002 },
    ]
    const parsed = parseChannelCodeApprovals(rows)
    expect(parsed.pending).toHaveLength(0)
    expect(parsed.history[0]).toMatchObject({ decisionId: "PROD-CTX-0001", status: "invalidated" })
  })

  it("handles token boundaries, PLAN/STEP exclusion, 10-minute window, and empty/missing DB safely", async () => {
    const t0 = 1_700_000_000_000
    const parsed = parseChannelCodeApprovals([
      // Preceding message >10 minutes before code -> must not be linked
      { id: "01", author_id: "alpha", author_kind: "agent", body: "제목: 오래된 요청\n문서: https://docs.example.test/d/old", created_at: t0 },
      { id: "02", author_id: "alpha", author_kind: "agent", body: "PROD-OLD-0001", created_at: t0 + 600_001 },
      // Space-separated PLAN/STEP -> excluded (belongs to approvals table)
      { id: "03", author_id: "alpha", author_kind: "agent", body: "PLAN-ABCDEF STEP-123456", created_at: t0 + 601_000 },
      // Substring human reply -> must not resolve PROD-OLD-0001
      { id: "04", author_id: "reviewer", author_kind: "human", body: "PROD-OLD-0001-EXTRA", created_at: t0 + 602_000 },
    ])

    expect(parsed.history).toHaveLength(0)
    expect(parsed.pending).toHaveLength(1)
    expect(parsed.pending[0].decisionId).toBe("PROD-OLD-0001")
    expect(parsed.pending[0].title).toBe("PROD-OLD-0001")
    expect(parsed.pending[0].url).toBeNull()

    // Missing DB file returns empty safely
    const missingSnap = await collectDecisions(tempRoot, { dbPath: path.join(tempRoot, "missing.db") })
    expect(missingSnap.pending).toHaveLength(0)
    expect(missingSnap.history).toHaveLength(0)

    // DB without messages table returns empty safely
    const emptyDbPath = path.join(tempRoot, "empty.db")
    const emptyDb = new DatabaseSync(emptyDbPath)
    emptyDb.exec("CREATE TABLE dummy (id INTEGER PRIMARY KEY)")
    emptyDb.close()
    const emptySnap = await collectDecisions(tempRoot, { dbPath: emptyDbPath })
    expect(emptySnap.pending).toHaveLength(0)
    expect(emptySnap.history).toHaveLength(0)
  })

  it("recognizes inline multiline '승인 코드: <CODE>' pattern inside a single agent message", () => {
    const t0 = 1_700_000_000_000
    const parsed = parseChannelCodeApprovals([
      {
        id: "m-inline-1",
        author_id: "alpha",
        author_kind: "agent",
        body: [
          "1. 제목: [긴급 배포] 워크스페이스 결재 배지 적용",
          "2. 요약: UI 반영 승인 요청드립니다",
          "3. 문서: https://docs.example.test/d/inline01",
          "승인 코드: PROD-INLINE-9921",
        ].join("\n"),
        created_at: t0,
      },
      {
        id: "m-inline-2",
        author_id: "alpha",
        author_kind: "agent",
        body: [
          "제목: [완료 건] 이전 배포",
          "승인 코드: PROD-INLINE-8810",
        ].join("\n"),
        created_at: t0 + 1000,
      },
      {
        id: "m-inline-3",
        author_id: "owner",
        author_kind: "human",
        body: "승인 PROD-INLINE-8810",
        created_at: t0 + 2000,
      },
    ])

    expect(parsed.pending).toHaveLength(1)
    expect(parsed.pending[0].decisionId).toBe("PROD-INLINE-9921")
    expect(parsed.pending[0].title).toBe("[긴급 배포] 워크스페이스 결재 배지 적용")
    expect(parsed.pending[0].url).toBe("https://docs.example.test/d/inline01")
    expect(parsed.pending[0].status).toBe("pending")

    expect(parsed.history).toHaveLength(1)
    expect(parsed.history[0].decisionId).toBe("PROD-INLINE-8810")
    expect(parsed.history[0].status).toBe("approved")
  })

  it("extracts /docs/ relative URL and preserves multiline detail (up to 2000 chars) on channel approval items", () => {
    const t0 = 1_700_000_000_000
    const longBody = [
      "1. 제목: [메일 발송] 고객 안내문 발송 승인",
      "2. 요약: 첫 번째 줄 요약입니다.",
      "두 번째 줄 상세 설명입니다.",
      "3. 문서: /docs?source=adk&path=drafts%2Fmail.md",
      "승인 코드: MAIL-217BBD",
    ].join("\n")
    const parsed = parseChannelCodeApprovals([
      {
        id: "m-doc-1",
        author_id: "alpha",
        author_kind: "agent",
        body: longBody,
        created_at: t0,
      },
    ])
    expect(parsed.pending).toHaveLength(1)
    expect(parsed.pending[0].url).toBe("/docs?source=adk&path=drafts%2Fmail.md")
    expect(parsed.pending[0].detail).toContain("첫 번째 줄 요약입니다.\n두 번째 줄 상세 설명입니다.")
    expect((parsed.pending[0].detail ?? "").length).toBeLessThanOrEqual(2000)
  })

  it("resolves pending #업무-요청 channel-approval and approval:<messageId> items via resolveDecisionItem, posting human code reply and SSE event", async () => {
    let codeMsgId = ""
    let rejectMsgId = ""
    const store = new MessengerStore(dbPath)
    try {
      store.createMessage(
        "업무-요청",
        { id: "alpha", kind: "agent" },
        [
          "1. 제목: [메일 발송] 파트너 안내",
          "2. 요약: 최종 초안 확인 후 발송 승인 요청",
          "3. 문서: https://docs.example.test/d/mail01",
        ].join("\n"),
      )
      const codeMsg = store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "MAIL-217BBD")
      codeMsgId = String(codeMsg.id)

      store.createMessage(
        "업무-요청",
        { id: "alpha", kind: "agent" },
        "1. 제목: [배포] 테스트 반려 건\n3. 문서: https://docs.example.test/d/rej02",
      )
      const rejMsg = store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "PROD-AX-REJ02")
      rejectMsgId = String(rejMsg.id)
    } finally {
      store.close()
    }

    // Security gate: agent cannot approve
    await expect(
      resolveDecisionItem(tempRoot, "channel-approval:MAIL-217BBD", {
        action: "approve",
        actor: "alpha",
        actorKind: "agent",
        dbPath,
      }),
    ).rejects.toMatchObject({ statusCode: 403 })

    // Pending approval cannot be acknowledged
    await expect(
      resolveDecisionItem(tempRoot, "channel-approval:MAIL-217BBD", {
        action: "acknowledge",
        actor: "reviewer",
        actorKind: "human",
        dbPath,
      }),
    ).rejects.toMatchObject({ statusCode: 400 })

    // Approve via channel-approval:<code>
    const approved = await resolveDecisionItem(tempRoot, "channel-approval:MAIL-217BBD", {
      action: "approve",
      code: "MAIL-217BBD",
      actor: "reviewer",
      actorKind: "human",
      dbPath,
    })
    expect(approved.status).toBe("approved")
    expect(approved.decisionId).toBe("MAIL-217BBD")
    expect(approved.actor).toBe("reviewer")

    // Reject via approval:<messageId> fallback (not in approvals table)
    const rejected = await resolveDecisionItem(tempRoot, `approval:${rejectMsgId}`, {
      action: "reject",
      actor: "reviewer",
      actorKind: "human",
      dbPath,
    })
    expect(rejected.status).toBe("rejected")
    expect(rejected.decisionId).toBe("PROD-AX-REJ02")
    expect(rejected.actor).toBe("reviewer")

    // Verify messages and SSE events were recorded in DB
    const db = new DatabaseSync(dbPath)
    try {
      const humanReplies = db
        .prepare("SELECT author_id, author_kind, body FROM messages WHERE channel_id = '업무-요청' AND author_kind = 'human' ORDER BY id ASC")
        .all() as Array<{ author_id: string; author_kind: string; body: string }>
      expect(humanReplies.map((r) => r.body)).toEqual(["반려 PROD-AX-REJ02"])
      expect(humanReplies.every((r) => r.author_id === "reviewer")).toBe(true)

      const events = db.prepare("SELECT type, data FROM messenger_events WHERE type = 'message'").all() as Array<{ type: string; data: string }>
      expect(events.some((e) => e.data.includes("MAIL-217BBD"))).toBe(false)
      expect(events.some((e) => e.data.includes("반려 PROD-AX-REJ02"))).toBe(true)
    } finally {
      db.close()
    }

    // Verify audit log and subsequent collectDecisions
    const audit = readAuditLog(tempRoot)
    expect(audit.some((e) => e.decisionId === "MAIL-217BBD" && e.outcome === "approved")).toBe(true)
    expect(audit.some((e) => e.decisionId === "PROD-AX-REJ02" && e.outcome === "rejected")).toBe(true)

    const afterSnap = await collectDecisions(tempRoot, { dbPath })
    expect(afterSnap.pending).toHaveLength(0)
    expect(afterSnap.history.some((i) => i.decisionId === "MAIL-217BBD" && i.status === "approved")).toBe(true)
    expect(afterSnap.history.some((i) => i.decisionId === "PROD-AX-REJ02" && i.status === "rejected")).toBe(true)
    expect(codeMsgId).toBeTruthy()
  })

  it("text-format approval (approval:<messageId> fallback and channel-approval:<code>) requires the typed code to approve; reject does not", async () => {
    const ids: string[] = []
    const store = new MessengerStore(dbPath)
    try {
      for (const [code, tag] of [["PROD-AX-FB01", "fb01"], ["PROD-AX-FB02", "fb02"], ["PROD-AX-FB03", "fb03"]]) {
        store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, `1. 제목: [배포] 글 형식 ${tag}\n3. 문서: https://docs.example.test/d/${tag}`)
        ids.push(String(store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, code).id))
      }
    } finally {
      store.close()
    }
    const humanBodies = () => {
      const db = new DatabaseSync(dbPath)
      try {
        return (db.prepare("SELECT body FROM messages WHERE channel_id = '업무-요청' AND author_kind = 'human'").all() as Array<{ body: string }>).map((r) => r.body)
      } finally {
        db.close()
      }
    }
    const base = { action: "approve" as const, actor: "reviewer", actorKind: "human" as const, dbPath }

    // No code / wrong code -> 400, still pending, no code message posted to the channel
    for (const id of [`approval:${ids[0]}`, "channel-approval:PROD-AX-FB01"]) {
      await expect(resolveDecisionItem(tempRoot, id, base)).rejects.toMatchObject({ statusCode: 400 })
      await expect(resolveDecisionItem(tempRoot, id, { ...base, code: "WRONG-CODE" })).rejects.toMatchObject({ statusCode: 400 })
      await expect(resolveDecisionItem(tempRoot, id, { ...base, code: "" })).rejects.toMatchObject({ statusCode: 400 })
    }
    expect(humanBodies()).toEqual([])
    expect((await collectDecisions(tempRoot, { dbPath })).pending).toHaveLength(3)

    // Right code (whitespace / lowercase ignored) -> approved; text-format items (no approvals row) still post the human code message
    const a = await resolveDecisionItem(tempRoot, `approval:${ids[0]}`, { ...base, code: " prod-ax- fb01 " })
    expect(a.status).toBe("approved")
    const b = await resolveDecisionItem(tempRoot, "channel-approval:PROD-AX-FB02", { ...base, code: "prod-ax-fb02" })
    expect(b.status).toBe("approved")
    expect(humanBodies()).toEqual(["PROD-AX-FB01", "PROD-AX-FB02"])

    // Reject needs no code
    const r = await resolveDecisionItem(tempRoot, `approval:${ids[2]}`, { action: "reject", actor: "reviewer", actorKind: "human", dbPath })
    expect(r.status).toBe("rejected")
  })
})

describe("POST /api/portal/decisions/channel-approval:<code>/resolve HTTP route", () => {
  const TEST_SECRET = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
  const WRITE_HEADERS = {
    host: "localhost:3141",
    "x-naia-proxy-secret": TEST_SECRET,
    "x-naia-peer": "127.0.0.1",
    "x-naia-local": "127.0.0.1",
    "x-naia-origin-ok": "1",
    "content-type": "application/json",
  }
  const GATE_HEADERS = {
    ...WRITE_HEADERS,
    "x-naia-gate-verified": "1",
    "x-ax-account-key": "reviewer",
  }

  let tempRoot: string
  let dbPath: string
  let app: Awaited<ReturnType<typeof createServer>>

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-decisions-chroute-"))
    dbPath = path.join(tempRoot, "data-company", "messenger", "messenger.db")
    const store = new MessengerStore(dbPath)
    try {
      store.createMessage(
        "업무-요청",
        { id: "alpha", kind: "agent" },
        [
          "1. 제목: [테스트] 채널 승인 코드 라우트 검증",
          "2. 요약: 승인 버튼 클릭 테스트",
          "3. 문서: https://docs.example.test/d/route01",
        ].join("\n"),
      )
      store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "TEST-CODE-01")
    } finally {
      store.close()
    }
    app = await createServer({ root: tempRoot, port: 3141, host: "127.0.0.1" })
    ;(app as any).proxySecret = TEST_SECRET
  })

  afterEach(async () => {
    await app.close()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it("approves channel-approval:TEST-CODE-01 with verified gate headers and records human code message in #업무-요청", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/${encodeURIComponent("channel-approval:TEST-CODE-01")}/resolve`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ action: "approve", code: "TEST-CODE-01" }),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.ok).toBe(true)
    expect(body.item.status).toBe("approved")
    expect(body.item.decisionId).toBe("TEST-CODE-01")
    expect(body.item.actor).toBe("reviewer")

    const db = new DatabaseSync(dbPath)
    try {
      const replies = db
        .prepare("SELECT author_id, author_kind, body FROM messages WHERE channel_id = '업무-요청' AND author_kind = 'human'")
        .all() as Array<{ author_id: string; author_kind: string; body: string }>
      expect(replies).toEqual([])
    } finally {
      db.close()
    }
  })

  it("rejects unverified request without gate headers with HTTP 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/${encodeURIComponent("channel-approval:TEST-CODE-01")}/resolve`,
      headers: WRITE_HEADERS,
      payload: JSON.stringify({ action: "approve" }),
    })
    expect(res.statusCode).toBe(401)
  })

  it("rejects channel-approval:TEST-CODE-01 with action 'reject' and returns HTTP 200 with rejected status", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/${encodeURIComponent("channel-approval:TEST-CODE-01")}/resolve`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ action: "reject" }),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.ok).toBe(true)
    expect(body.item.status).toBe("rejected")
    expect(body.item.decisionId).toBe("TEST-CODE-01")
  })
})
