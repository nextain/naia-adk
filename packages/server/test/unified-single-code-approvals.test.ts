import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { DatabaseSync } from "node:sqlite"
import { createServer } from "../src/server.js"
import { MessengerStore, extractApprovalCodes, parseHumanApprovalText } from "../src/messenger-store.js"
import { collectDecisions, readAuditLog, resolveDecisionItem } from "../src/decisions-service.js"

const TEST_SECRET = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
const READ_HEADERS = {
  host: "localhost:3141",
  "x-naia-proxy-secret": TEST_SECRET,
  "x-naia-peer": "127.0.0.1",
  "x-naia-local": "127.0.0.1",
}
const GATE_HEADERS = {
  ...READ_HEADERS,
  "x-naia-origin-ok": "1",
  "content-type": "application/json",
  "x-naia-gate-verified": "1",
  "x-ax-account-key": "reviewer",
}

function makeSingleCodeForm(code: string, title = "[메일 발송] 고객 안내문 발송") {
  return [
    `1. 제목: ${title}`,
    "2. 요약: 대외 메일 발송 승인 요청입니다.",
    "3. 문서: https://docs.example.test/d/mail-draft-01",
    `4. 승인 코드: ${code}`,
  ].join("\n")
}

function makePairCodeForm(planCode: string, stepCode: string, title = "[승인 요청] 운영 배포") {
  return [
    `1. 제목: ${title}`,
    "2. 요약: PLAN/STEP 기존 승인 테스트",
    "3. 문서: https://docs.example.test/d/plan-step-01",
    `${planCode} ${stepCode}`,
  ].join("\n")
}

describe("Unified single-code approval helpers", () => {
  it("extracts pair codes, inline single codes, and standalone single codes", () => {
    expect(extractApprovalCodes(makePairCodeForm("PLAN-AAAAAA", "STEP-BBBBBB"), true)).toEqual({
      planCode: "PLAN-AAAAAA",
      stepCode: "STEP-BBBBBB",
    })
    expect(extractApprovalCodes(makeSingleCodeForm("MAIL-B8FBD3"), true)).toEqual({
      planCode: "MAIL-B8FBD3",
      stepCode: "",
    })
    expect(extractApprovalCodes(makeSingleCodeForm("MAIL-ITD1208"), true)).toEqual({
      planCode: "MAIL-ITD1208",
      stepCode: "",
    })
    expect(extractApprovalCodes("MAIL-B8FBD3", false)).toEqual({
      planCode: "MAIL-B8FBD3",
      stepCode: "",
    })
    expect(extractApprovalCodes("`MAIL-ITD1208`", false)).toEqual({
      planCode: "MAIL-ITD1208",
      stepCode: "",
    })
  })

  it("parses single approval codes in human text while rejecting questions and ambiguous messages", () => {
    expect(parseHumanApprovalText("MAIL-B8FBD3", false)).toEqual({
      decision: "approve",
      planCode: "MAIL-B8FBD3",
      stepCode: "",
    })
    expect(parseHumanApprovalText("승인 MAIL-B8FBD3", false)).toEqual({
      decision: "approve",
      planCode: "MAIL-B8FBD3",
      stepCode: "",
    })
    expect(parseHumanApprovalText("반려 MAIL-B8FBD3", false)).toEqual({
      decision: "reject",
      planCode: "MAIL-B8FBD3",
      stepCode: "",
    })
    expect(parseHumanApprovalText("거절 MAIL-ITD1208", false)).toEqual({
      decision: "reject",
      planCode: "MAIL-ITD1208",
      stepCode: "",
    })
    expect(parseHumanApprovalText("MAIL-B8FBD3 맞나요?", false)).toBeNull()
    expect(parseHumanApprovalText("MAIL-B8FBD3 승인할지 반려할지 고민중", false)).toBeNull()
    expect(parseHumanApprovalText("https://docs.example.test/d/MAIL-B8FBD3", false)).toBeNull()
  })
})

describe("Unified single-code approvals (#업무-요청 -> approvals table -> /api/portal/decisions)", () => {
  let tempRoot: string
  let dbPath: string
  let app: Awaited<ReturnType<typeof createServer>>

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-unified-single-code-"))
    dbPath = path.join(tempRoot, "data-company", "messenger", "messenger.db")
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    app = await createServer({ root: tempRoot, port: 3141, host: "127.0.0.1" })
    ;(app as any).proxySecret = TEST_SECRET
  })

  afterEach(async () => {
    await app.close()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it("1. inline 4. 승인 코드: MAIL-B8FBD3 creates pending approvals row and single deduplicated pending decision", async () => {
    const store = new MessengerStore(dbPath)
    let formMsgId: string
    try {
      const msg = store.createMessage(
        "업무-요청",
        { id: "minho", kind: "agent" },
        makeSingleCodeForm("MAIL-B8FBD3"),
      )
      formMsgId = msg.id
      expect(msg.approval).toEqual({
        plan_code: "MAIL-B8FBD3",
        step_code: "",
        status: "pending",
      })
    } finally {
      store.close()
    }

    const res = await app.inject({
      method: "GET",
      url: "/api/portal/decisions",
      headers: READ_HEADERS,
    })
    expect(res.statusCode).toBe(200)
    const snap = res.json()
    expect(snap.counts.approvals).toBe(1)
    expect(snap.pending).toHaveLength(1)
    expect(snap.pending[0]).toMatchObject({
      id: `approval:${formMsgId}`,
      decisionId: "MAIL-B8FBD3",
      kind: "approval",
      status: "pending",
      title: "[메일 발송] 고객 안내문 발송",
      url: "https://docs.example.test/d/mail-draft-01",
    })
    expect(snap.pending[0].decisionId).not.toContain("/")
  })

  it("2. human posting MAIL-B8FBD3 resolves approvals row to approved, emits SSE + audit, and shows once in history", async () => {
    const store = new MessengerStore(dbPath)
    let formMsgId: string
    try {
      const msg = store.createMessage(
        "업무-요청",
        { id: "minho", kind: "agent" },
        makeSingleCodeForm("MAIL-B8FBD3"),
      )
      formMsgId = msg.id
      // Security invariant: agent posting code must NOT resolve approval
      const agentEcho = store.createMessageWithStatus(
        "업무-요청",
        { id: "minho", kind: "agent" },
        "MAIL-B8FBD3",
      )
      expect(agentEcho.resolvedApproval).toBeUndefined()
    } finally {
      store.close()
    }

    const postRes = await app.inject({
      method: "POST",
      url: `/api/portal/messenger/channels/${encodeURIComponent("업무-요청")}/messages`,
      headers: GATE_HEADERS,
      payload: { body: "MAIL-B8FBD3" },
    })
    expect(postRes.statusCode).toBe(200)

    const verifyStore = new MessengerStore(dbPath)
    try {
      const row = verifyStore.db
        .prepare("SELECT plan_code, step_code, status, decided_by, decided_at FROM approvals WHERE message_id=?")
        .get(formMsgId) as any
      expect(row).toMatchObject({
        plan_code: "MAIL-B8FBD3",
        step_code: "",
        status: "approved",
        decided_by: "reviewer",
      })
      expect(Number(row.decided_at)).toBeGreaterThan(0)

      const sseApprovalEvents = verifyStore.db
        .prepare("SELECT type, data FROM messenger_events WHERE type='approval'")
        .all() as Array<{ type: string; data: string }>
      expect(sseApprovalEvents.some((e) => e.data.includes(formMsgId) && e.data.includes('"approved"'))).toBe(true)
    } finally {
      verifyStore.close()
    }

    const audit = readAuditLog(tempRoot)
    expect(audit.some((e) => e.id === `approval:${formMsgId}` && e.decisionId === "MAIL-B8FBD3" && e.outcome === "approved")).toBe(true)

    const decisionsRes = await app.inject({
      method: "GET",
      url: "/api/portal/decisions",
      headers: READ_HEADERS,
    })
    expect(decisionsRes.statusCode).toBe(200)
    const snap = decisionsRes.json()
    expect(snap.pending).toHaveLength(0)
    const histMatches = snap.history.filter((i: any) => i.decisionId === "MAIL-B8FBD3")
    expect(histMatches).toHaveLength(1)
    expect(histMatches[0]).toMatchObject({
      id: `approval:${formMsgId}`,
      decisionId: "MAIL-B8FBD3",
      status: "approved",
      actor: "reviewer",
    })
  })

  it("3. decideApproval and resolveDecisionItem post clean single code without trailing space and support reject", async () => {
    const store = new MessengerStore(dbPath)
    let approveId: string
    let rejectId: string
    try {
      approveId = store.createMessage(
        "업무-요청",
        { id: "minho", kind: "agent" },
        makeSingleCodeForm("MAIL-B8FBD3", "[메일 발송] 승인 버튼 테스트"),
      ).id
      rejectId = store.createMessage(
        "업무-요청",
        { id: "minho", kind: "agent" },
        makeSingleCodeForm("MAIL-REJ001", "[메일 발송] 반려 버튼 테스트"),
      ).id

      const approved = store.decideApproval(approveId, { id: "reviewer", kind: "human" }, "approve")
      expect(approved.message.approval?.status).toBe("approved")
      expect(approved.codeMessage?.body).toBe("MAIL-B8FBD3")
      expect(approved.codeMessage?.body.endsWith(" ")).toBe(false)
    } finally {
      store.close()
    }

    const rejectedItem = await resolveDecisionItem(tempRoot, `approval:${rejectId}`, {
      action: "reject",
      actor: "reviewer",
      actorKind: "human",
      dbPath,
    })
    expect(rejectedItem).toMatchObject({
      id: `approval:${rejectId}`,
      decisionId: "MAIL-REJ001",
      status: "rejected",
      actor: "reviewer",
    })

    const snap = await collectDecisions(tempRoot, { dbPath })
    expect(snap.pending).toHaveLength(0)
    expect(snap.history.filter((i) => i.decisionId === "MAIL-B8FBD3")).toHaveLength(1)
    expect(snap.history.filter((i) => i.decisionId === "MAIL-REJ001")).toHaveLength(1)
  })

  it("4. startup backfill migrates historical MAIL-ITD1208 & MAIL-B8FBD3 messages idempotently", async () => {
    // Initialize schema first, then insert raw historical messages bypassing createMessage
    const initStore = new MessengerStore(dbPath)
    initStore.close()

    const rawDb = new DatabaseSync(dbPath)
    const t0 = 1796700000000
    try {
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01HIST00000000000000000001", "업무-요청", "minho", "agent", makeSingleCodeForm("MAIL-ITD1208", "[메일 발송] ITD 안내"), t0)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01HIST00000000000000000002", "업무-요청", "ceo", "human", "MAIL-ITD1208", t0 + 1000)

      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01HIST00000000000000000003", "업무-요청", "minho", "agent", makeSingleCodeForm("MAIL-B8FBD3", "[메일 발송] 파트너 안내"), t0 + 2000)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01HIST00000000000000000004", "업무-요청", "ceo", "human", "승인 MAIL-B8FBD3", t0 + 3000)

      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01HIST00000000000000000005", "업무-요청", "minho", "agent", makeSingleCodeForm("MAIL-REJ999", "[메일 발송] 취소 건"), t0 + 4000)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01HIST00000000000000000006", "업무-요청", "ceo", "human", "반려 MAIL-REJ999", t0 + 5000)

      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01HIST00000000000000000007", "업무-요청", "minho", "agent", makeSingleCodeForm("MAIL-OPEN01", "[메일 발송] 대기 건"), t0 + 6000)

      expect((rawDb.prepare("SELECT count(*) AS c FROM approvals").get() as any).c).toBe(0)
    } finally {
      rawDb.close()
    }

    // First startup triggers automatic backfill
    const migratedStore = new MessengerStore(dbPath)
    try {
      const rows = migratedStore.db
        .prepare("SELECT message_id, plan_code, step_code, status, decided_by, decided_at FROM approvals ORDER BY message_id ASC")
        .all() as any[]
      expect(rows).toEqual([
        { message_id: "01HIST00000000000000000001", plan_code: "MAIL-ITD1208", step_code: "", status: "approved", decided_by: "ceo", decided_at: t0 + 1000 },
        { message_id: "01HIST00000000000000000003", plan_code: "MAIL-B8FBD3", step_code: "", status: "approved", decided_by: "ceo", decided_at: t0 + 3000 },
        { message_id: "01HIST00000000000000000005", plan_code: "MAIL-REJ999", step_code: "", status: "rejected", decided_by: "ceo", decided_at: t0 + 5000 },
        { message_id: "01HIST00000000000000000007", plan_code: "MAIL-OPEN01", step_code: "", status: "pending", decided_by: null, decided_at: null },
      ])
      // Idempotency: re-running backfill inserts 0 rows
      expect(migratedStore.backfillSingleCodeApprovals()).toBe(0)
    } finally {
      migratedStore.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    expect(snap.pending.map((i) => i.decisionId)).toEqual(["MAIL-OPEN01"])
    expect(snap.history.map((i) => ({ decisionId: i.decisionId, status: i.status, actor: i.actor }))).toEqual([
      { decisionId: "MAIL-ITD1208", status: "approved", actor: "ceo" },
      { decisionId: "MAIL-B8FBD3", status: "approved", actor: "ceo" },
      { decisionId: "MAIL-REJ999", status: "rejected", actor: "ceo" },
    ])
  })

  it("5. preserves existing PLAN-XXXXXX STEP-YYYYYY pair approval behavior 100%", async () => {
    const store = new MessengerStore(dbPath)
    let pairMsgId: string
    try {
      const msg = store.createMessage(
        "업무-요청",
        { id: "minho", kind: "agent" },
        makePairCodeForm("PLAN-AB12CD", "STEP-EF34GH"),
      )
      pairMsgId = msg.id
      expect(msg.approval).toEqual({
        plan_code: "PLAN-AB12CD",
        step_code: "STEP-EF34GH",
        status: "pending",
      })
      const decided = store.decideApproval(pairMsgId, { id: "reviewer", kind: "human" }, "approve")
      expect(decided.codeMessage?.body).toBe("PLAN-AB12CD STEP-EF34GH")
    } finally {
      store.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    expect(snap.pending).toHaveLength(0)
    const hist = snap.history.find((i) => i.id === `approval:${pairMsgId}`)
    expect(hist).toMatchObject({
      id: `approval:${pairMsgId}`,
      decisionId: "PLAN-AB12CD/STEP-EF34GH",
      status: "approved",
      actor: "reviewer",
    })
  })
})
