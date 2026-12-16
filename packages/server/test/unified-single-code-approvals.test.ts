import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { DatabaseSync } from "node:sqlite"
import { createServer } from "../src/server.js"
import { MessengerStore, extractApprovalCodes, parseHumanApprovalText } from "../src/messenger-store.js"
import { collectDecisions, parseChannelCodeApprovals, readAuditLog, resolveDecisionItem } from "../src/decisions-service.js"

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

function makeSingleCodeForm(code: string, title = "[메일 발송] 고객 안내문 발송", doc = "https://docs.example.test/d/mail-draft-01") {
  return [
    `1. 제목: ${title}`,
    "2. 요약: 대외 메일 발송 승인 요청입니다.",
    `3. 문서: ${doc}`,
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
    // 한 글 꼴(msg.mjs 가 안내하는 "4. 승인 코드: <코드>"): 코드 복사 칸 백틱도 받는다
    expect(extractApprovalCodes(makeSingleCodeForm("MAIL-ABC123"), true)).toEqual({
      planCode: "MAIL-ABC123",
      stepCode: "",
    })
    expect(extractApprovalCodes(makeSingleCodeForm("`MAIL-ABC123`"), true)).toEqual({
      planCode: "MAIL-ABC123",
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
      singleCodes: ["MAIL-B8FBD3"],
    })
    expect(parseHumanApprovalText("승인 MAIL-B8FBD3", false)).toEqual({
      decision: "approve",
      planCode: "MAIL-B8FBD3",
      stepCode: "",
      singleCodes: ["MAIL-B8FBD3"],
    })
    expect(parseHumanApprovalText("반려 MAIL-B8FBD3", false)).toEqual({
      decision: "reject",
      planCode: "MAIL-B8FBD3",
      stepCode: "",
      singleCodes: ["MAIL-B8FBD3"],
    })
    expect(parseHumanApprovalText("거절 MAIL-ITD1208", false)).toEqual({
      decision: "reject",
      planCode: "MAIL-ITD1208",
      stepCode: "",
      singleCodes: ["MAIL-ITD1208"],
    })
    expect(parseHumanApprovalText("MAIL-B8FBD3 맞나요?", false)).toBeNull()
    expect(parseHumanApprovalText("MAIL-B8FBD3 승인할지 반려할지 고민중", false)).toBeNull()
    expect(parseHumanApprovalText("https://docs.example.test/d/MAIL-B8FBD3", false)).toBeNull()
  })

  it("R1 regressions (HIGH-2, LOW-2, LOW-3): strips blockquotes/tildes/relative URLs, guards PLAN/STEP & hesitation prose, and supports multi-token matching", () => {
    // HIGH-2: blockquotes, tilde fences, relative URLs stripped before matching & decision classification
    expect(parseHumanApprovalText("> MAIL-B8FBD3\n확인 부탁드립니다", false)).toBeNull()
    expect(parseHumanApprovalText("~~~text\nMAIL-B8FBD3\n~~~\n참고용", false)).toBeNull()
    expect(parseHumanApprovalText("/d/MAIL-B8FBD3 확인했습니다", false)).toBeNull()
    expect(parseHumanApprovalText("/docs/MAIL-B8FBD3 확인했습니다", false)).toBeNull()
    expect(parseHumanApprovalText("> 반려 사유 문의\nMAIL-B8FBD3", false)).toEqual({
      decision: "approve",
      planCode: "MAIL-B8FBD3",
      stepCode: "",
      singleCodes: ["MAIL-B8FBD3"],
    })
    // HIGH-2: multi-token capture
    expect(parseHumanApprovalText("PR-190 반영 건 MAIL-B8FBD3 승인", false)).toEqual({
      decision: "approve",
      planCode: "PR-190",
      stepCode: "",
      singleCodes: ["PR-190", "MAIL-B8FBD3"],
    })

    // LOW-2: PLAN/STEP question and mutual-exclusion guards
    expect(parseHumanApprovalText("PLAN-AAAAAA STEP-BBBBBB?", false)).toBeNull()
    expect(parseHumanApprovalText("PLAN-AAAAAA STEP-BBBBBB？", false)).toBeNull()
    expect(parseHumanApprovalText("승인할까 반려할까 PLAN-AAAAAA STEP-BBBBBB", false)).toBeNull()

    // LOW-3: hesitation / non-approval prose must NOT default to approve
    expect(parseHumanApprovalText("MAIL-B8FBD3 보류", false)).toBeNull()
    expect(parseHumanApprovalText("승인 불가 MAIL-B8FBD3", false)).toBeNull()
    expect(parseHumanApprovalText("MAIL-B8FBD3 대기", false)).toBeNull()
    expect(parseHumanApprovalText("MAIL-B8FBD3 검토 중", false)).toBeNull()
    expect(parseHumanApprovalText("승인 불가", true)).toBeNull()
    expect(parseHumanApprovalText("보류", true)).toBeNull()
  })

  it("R1 regression (MEDIUM-1): parseChannelCodeApprovals applies question, blockquote, fence, URL, hold, and ambiguity guards", () => {
    const t0 = 1_700_000_000_000
    const guarded = parseChannelCodeApprovals([
      { id: "m1", author_id: "minho", author_kind: "agent", body: "제목: [검증] 채널 코드 가드\n승인 코드: PROD-GUARD-01", created_at: t0 },
      { id: "m2", author_id: "ceo", author_kind: "human", body: "PROD-GUARD-01 맞나요?", created_at: t0 + 1000 },
      { id: "m3", author_id: "ceo", author_kind: "human", body: "PROD-GUARD-01 확인？", created_at: t0 + 2000 },
      { id: "m4", author_id: "ceo", author_kind: "human", body: "> PROD-GUARD-01\n검토하겠습니다", created_at: t0 + 3000 },
      { id: "m5", author_id: "ceo", author_kind: "human", body: "```\nPROD-GUARD-01\n```\n예시입니다", created_at: t0 + 4000 },
      { id: "m6", author_id: "ceo", author_kind: "human", body: "~~~txt\nPROD-GUARD-01\n~~~\n예시입니다", created_at: t0 + 5000 },
      { id: "m7", author_id: "ceo", author_kind: "human", body: "https://docs.example.test/d/PROD-GUARD-01 확인", created_at: t0 + 6000 },
      { id: "m8", author_id: "ceo", author_kind: "human", body: "/d/PROD-GUARD-01 및 /docs/PROD-GUARD-01 참고", created_at: t0 + 7000 },
      { id: "m9", author_id: "ceo", author_kind: "human", body: "PROD-GUARD-01 승인할지 반려할지 고민중", created_at: t0 + 8000 },
      { id: "m10", author_id: "ceo", author_kind: "human", body: "PROD-GUARD-01 보류", created_at: t0 + 9000 },
      { id: "m11", author_id: "ceo", author_kind: "human", body: "승인 불가 PROD-GUARD-01", created_at: t0 + 10000 },
    ])
    expect(guarded.pending).toHaveLength(1)
    expect(guarded.pending[0].decisionId).toBe("PROD-GUARD-01")
    expect(guarded.history).toHaveLength(0)

    const quotedApprove = parseChannelCodeApprovals([
      { id: "m1", author_id: "minho", author_kind: "agent", body: "제목: [검증] 인용 후 승인\n승인 코드: PROD-GUARD-02", created_at: t0 },
      { id: "m2", author_id: "ceo", author_kind: "human", body: "> 반려 여부 문의\nPROD-GUARD-02", created_at: t0 + 1000 },
    ])
    expect(quotedApprove.pending).toHaveLength(0)
    expect(quotedApprove.history).toHaveLength(1)
    expect(quotedApprove.history[0].status).toBe("approved")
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
        decided_by: null,
        decided_at: null,
        // P1-3 provenance: NULL until the form is decided.
        approved_body_sha256: null,
        decision_method: null,
        decision_message_id: null,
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
        makeSingleCodeForm("MAIL-B8FBD3", "[메일 발송] 승인 버튼 테스트", "https://docs.example.test/d/mail-approve-btn"),
      ).id
      rejectId = store.createMessage(
        "업무-요청",
        { id: "minho", kind: "agent" },
        makeSingleCodeForm("MAIL-REJ001", "[메일 발송] 반려 버튼 테스트", "https://docs.example.test/d/mail-reject-btn"),
      ).id

      const approved = store.decideApproval(approveId, { id: "reviewer", kind: "human" }, "approve")
      expect(approved.message.approval?.status).toBe("approved")
      expect((approved as any).codeMessage).toBeUndefined()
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
        decided_by: null,
        decided_at: null,
        // P1-3 provenance: NULL until the form is decided.
        approved_body_sha256: null,
        decision_method: null,
        decision_message_id: null,
      })
      const decided = store.decideApproval(pairMsgId, { id: "reviewer", kind: "human" }, "approve")
      expect((decided as any).codeMessage).toBeUndefined()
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

  it("6. R1 regression (HIGH-2): multi-token channel messages and direct replies with incidental PR-190 resolve the right pending row", () => {
    const store = new MessengerStore(dbPath)
    try {
      const m1 = store.createMessage("업무-요청", { id: "minho", kind: "agent" }, makeSingleCodeForm("MAIL-B8FBD3", "[메일] 멀티토큰"))
      const r1 = store.createMessageWithStatus("업무-요청", { id: "reviewer", kind: "human" }, "PR-190 반영 건 MAIL-B8FBD3 승인")
      expect(r1.resolvedApproval).toMatchObject({
        messageId: m1.id,
        planCode: "MAIL-B8FBD3",
        decision: "approve",
      })

      const m2 = store.createMessage("업무-요청", { id: "minho", kind: "agent" }, makeSingleCodeForm("MAIL-REPLY01", "[메일] 답장 우선"))
      // Non-decision incidental PR-190 reply must NOT approve
      const r2Noop = store.createMessageWithStatus("업무-요청", { id: "reviewer", kind: "human" }, "PR-190 확인만 했습니다", m2.id)
      expect(r2Noop.resolvedApproval).toBeUndefined()
      // Under P1-3 strict isExactPositiveP0Reply, freeform sentence without target code does NOT approve
      const r2Loose = store.createMessageWithStatus("업무-요청", { id: "reviewer", kind: "human" }, "PR-190 반영해서 승인", m2.id)
      expect(r2Loose.resolvedApproval).toBeUndefined()
      // Explicit code reply mentioning incidental PR-190 MUST resolve pendingReplyRow
      const r2Ok = store.createMessageWithStatus("업무-요청", { id: "reviewer", kind: "human" }, "PR-190 반영 건 MAIL-REPLY01 승인", m2.id)
      expect(r2Ok.resolvedApproval).toMatchObject({
        messageId: m2.id,
        planCode: "MAIL-REPLY01",
        decision: "approve",
      })

      // Blockquote containing '반려' must not flip direct reply '승인' to rejected/null
      const m3 = store.createMessage("업무-요청", { id: "minho", kind: "agent" }, makeSingleCodeForm("MAIL-QUOTE01", "[메일] 인용 답장"))
      const r3 = store.createMessageWithStatus("업무-요청", { id: "reviewer", kind: "human" }, "> 반려 여부 확인\n승인", m3.id)
      expect(r3.resolvedApproval).toMatchObject({
        messageId: m3.id,
        planCode: "MAIL-QUOTE01",
        decision: "approve",
      })
    } finally {
      store.close()
    }
  })

  it("7. R1 regression (MEDIUM-2 & LOW-1): channel-approval:<code> prioritizes pending row and soft-deleted approvals surface as invalidated history", async () => {
    const store = new MessengerStore(dbPath)
    let olderPendingId: string
    let newerApprovedId: string
    let deletedPendingId: string
    try {
      olderPendingId = store.createMessage("업무-요청", { id: "minho", kind: "agent" }, makeSingleCodeForm("DUP-CODE-01", "[중복] 이전 대기 건", "https://docs.example.test/d/dup-older")).id
      // Same plan code, different requester: independent pending rows that must
      // NOT auto-supersede each other, so channel-approval:<code> can prioritize one.
      newerApprovedId = store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, makeSingleCodeForm("DUP-CODE-01", "[중복] 최신 완료 건", "https://docs.example.test/d/dup-newer")).id
      store.decideApproval(newerApprovedId, { id: "reviewer", kind: "human" }, "approve")

      deletedPendingId = store.createMessage("업무-요청", { id: "minho", kind: "agent" }, makeSingleCodeForm("DEL-GHOST-01", "[삭제] 고스트 방지", "https://docs.example.test/d/del-ghost")).id
      store.db.prepare("UPDATE messages SET deleted_at=? WHERE id=?").run(Date.now(), deletedPendingId)
    } finally {
      store.close()
    }

    // LOW-1 (P1-3): a soft-deleted pending approval leaves pending and surfaces
    // as invalidated history instead of vanishing from collectDecisions.
    const beforeSnap = await collectDecisions(tempRoot, { dbPath })
    expect(beforeSnap.pending.some((i) => i.id === `approval:${deletedPendingId}`)).toBe(false)
    expect(beforeSnap.history.find((i) => i.id === `approval:${deletedPendingId}`)).toMatchObject({ status: "invalidated" })

    // MEDIUM-2: resolving channel-approval:DUP-CODE-01 must pick and resolve the pending row, not the already-approved newer row
    const resolved = await resolveDecisionItem(tempRoot, "channel-approval:DUP-CODE-01", {
      action: "approve",
      code: "DUP-CODE-01",
      actor: "reviewer",
      actorKind: "human",
      dbPath,
    })
    expect(resolved).toMatchObject({
      id: `approval:${olderPendingId}`,
      decisionId: "DUP-CODE-01",
      status: "approved",
    })

    const verifyStore = new MessengerStore(dbPath)
    try {
      const olderRow = verifyStore.db.prepare("SELECT status FROM approvals WHERE message_id=?").get(olderPendingId) as any
      expect(olderRow.status).toBe("approved")
    } finally {
      verifyStore.close()
    }
  })

  it("8. R1 regression (HIGH-2 & LOW-3 backfill): backfill handles direct reply_to_id bare replies, ignores hold/quoted/fenced noise", () => {
    const initStore = new MessengerStore(dbPath)
    initStore.close()

    const rawDb = new DatabaseSync(dbPath)
    const t0 = 1796800000000
    try {
      // Case A: hesitation & quoted noise -> must remain pending
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01BF0000000000000000000001", "업무-요청", "minho", "agent", makeSingleCodeForm("MAIL-HOLD01", "[메일] 보류 테스트"), t0)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01BF0000000000000000000002", "업무-요청", "ceo", "human", "MAIL-HOLD01 보류", t0 + 1000)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01BF0000000000000000000003", "업무-요청", "ceo", "human", "승인 불가 MAIL-HOLD01", t0 + 2000)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01BF0000000000000000000004", "업무-요청", "ceo", "human", "> MAIL-HOLD01\n확인", t0 + 3000)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01BF0000000000000000000005", "업무-요청", "ceo", "human", "~~~txt\nMAIL-HOLD01\n~~~", t0 + 4000)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01BF0000000000000000000006", "업무-요청", "ceo", "human", "/d/MAIL-HOLD01 확인", t0 + 5000)

      // Case B: direct reply_to_id bare reply '승인' -> approved
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01BF0000000000000000000007", "업무-요청", "minho", "agent", makeSingleCodeForm("MAIL-BARE01", "[메일] 직접 답장 승인"), t0 + 6000)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,reply_to_id,created_at) VALUES (?,?,?,?,?,?,?)",
      ).run("01BF0000000000000000000008", "업무-요청", "ceo", "human", "승인", "01BF0000000000000000000007", t0 + 7000)

      // Case C: direct reply_to_id bare reply '반려' -> rejected
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01BF0000000000000000000009", "업무-요청", "minho", "agent", makeSingleCodeForm("MAIL-BARE02", "[메일] 직접 답장 반려"), t0 + 8000)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,reply_to_id,created_at) VALUES (?,?,?,?,?,?,?)",
      ).run("01BF0000000000000000000010", "업무-요청", "ceo", "human", "반려", "01BF0000000000000000000009", t0 + 9000)

      // Case D: blockquote with '반려' + code -> cleaned has no '반려' -> approved
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01BF0000000000000000000011", "업무-요청", "minho", "agent", makeSingleCodeForm("MAIL-CLN01", "[메일] 인용문 제외"), t0 + 10000)
      rawDb.prepare(
        "INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES (?,?,?,?,?,?)",
      ).run("01BF0000000000000000000012", "업무-요청", "ceo", "human", "> 반려 여부 문의\nMAIL-CLN01", t0 + 11000)
    } finally {
      rawDb.close()
    }

    const store = new MessengerStore(dbPath)
    try {
      const rows = store.db
        .prepare("SELECT message_id, plan_code, status, decided_by FROM approvals ORDER BY message_id ASC")
        .all() as any[]
      expect(rows).toEqual([
        { message_id: "01BF0000000000000000000001", plan_code: "MAIL-HOLD01", status: "pending", decided_by: null },
        { message_id: "01BF0000000000000000000007", plan_code: "MAIL-BARE01", status: "approved", decided_by: "ceo" },
        { message_id: "01BF0000000000000000000009", plan_code: "MAIL-BARE02", status: "rejected", decided_by: "ceo" },
        { message_id: "01BF0000000000000000000011", plan_code: "MAIL-CLN01", status: "approved", decided_by: "ceo" },
      ])
    } finally {
      store.close()
    }
  })
})
