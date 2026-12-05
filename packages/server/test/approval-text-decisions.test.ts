import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createServer } from "../src/server.js"
import { MessengerStore, parseHumanApprovalText } from "../src/messenger-store.js"
import { collectDecisions } from "../src/decisions-service.js"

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

function makeApprovalForm(planCode: string, stepCode: string, title = "[승인 요청] 배포 진행") {
  return [
    `1. 제목: ${title}`,
    "2. 요약: 텍스트 승인 결정 이력 반영 테스트",
    "3. 문서: https://docs.example.test/d/approval-doc",
    `${planCode} ${stepCode}`,
  ].join("\n")
}

describe("parseHumanApprovalText", () => {
  it("parses PLAN/STEP code pair as approve or reject", () => {
    expect(parseHumanApprovalText("승인 PLAN-AAAAAA STEP-BBBBBB", false)).toEqual({
      decision: "approve",
      planCode: "PLAN-AAAAAA",
      stepCode: "STEP-BBBBBB",
    })
    expect(parseHumanApprovalText("PLAN-123456 STEP-654321", false)).toEqual({
      decision: "approve",
      planCode: "PLAN-123456",
      stepCode: "STEP-654321",
    })
    expect(parseHumanApprovalText("반려 PLAN-AAAAAA STEP-BBBBBB", false)).toEqual({
      decision: "reject",
      planCode: "PLAN-AAAAAA",
      stepCode: "STEP-BBBBBB",
    })
    expect(parseHumanApprovalText("PLAN-AAAAAA STEP-BBBBBB reject", false)).toEqual({
      decision: "reject",
      planCode: "PLAN-AAAAAA",
      stepCode: "STEP-BBBBBB",
    })
  })

  it("parses clear approve/reject replies when targeting a pending approval", () => {
    expect(parseHumanApprovalText("승인", true)).toEqual({ decision: "approve" })
    expect(parseHumanApprovalText("진행", true)).toEqual({ decision: "approve" })
    expect(parseHumanApprovalText("LGTM", true)).toEqual({ decision: "approve" })
    expect(parseHumanApprovalText("반려", true)).toEqual({ decision: "reject" })
    expect(parseHumanApprovalText("거절합니다", true)).toEqual({ decision: "reject" })
    expect(parseHumanApprovalText("deny", true)).toEqual({ decision: "reject" })
  })

  it("returns null for questions, ambiguous text, or non-pending replies without codes", () => {
    expect(parseHumanApprovalText("승인할까요?", true)).toBeNull()
    expect(parseHumanApprovalText("반려할까요?", true)).toBeNull()
    expect(parseHumanApprovalText("approve?", true)).toBeNull()
    expect(parseHumanApprovalText("승인할지 반려할지 고민중", true)).toBeNull()
    expect(parseHumanApprovalText("확인했습니다", true)).toBeNull()
    expect(parseHumanApprovalText("승인", false)).toBeNull()
    expect(parseHumanApprovalText("반려", false)).toBeNull()
  })
})

describe("#업무-요청 text approval/rejection -> approvals & /api/portal/decisions", () => {
  let tempRoot: string
  let dbPath: string
  let app: Awaited<ReturnType<typeof createServer>>

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-text-approval-"))
    dbPath = path.join(tempRoot, "data-company", "messenger", "messenger.db")
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    app = await createServer({ root: tempRoot, port: 3141, host: "127.0.0.1" })
    ;(app as any).proxySecret = TEST_SECRET
  })

  afterEach(async () => {
    await app.close()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it("resolves pending approval when human posts approval code in #업무-요청 and reflects in /api/portal/decisions history", async () => {
    const store = new MessengerStore(dbPath)
    let approvalMsgId: string
    try {
      const card = store.createMessage(
        "업무-요청",
        { id: "assistant", kind: "agent" },
        makeApprovalForm("PLAN-AAAAAA", "STEP-BBBBBB"),
      )
      approvalMsgId = card.id
    } finally {
      store.close()
    }

    const postRes = await app.inject({
      method: "POST",
      url: `/api/portal/messenger/channels/${encodeURIComponent("업무-요청")}/messages`,
      headers: GATE_HEADERS,
      payload: { body: "승인 PLAN-AAAAAA STEP-BBBBBB" },
    })
    expect(postRes.statusCode).toBe(200)

    const verifyStore = new MessengerStore(dbPath)
    try {
      const row = verifyStore.db
        .prepare("SELECT status, decided_by FROM approvals WHERE message_id=?")
        .get(approvalMsgId) as { status: string; decided_by: string } | undefined
      expect(row?.status).toBe("approved")
      expect(row?.decided_by).toBe("reviewer")
    } finally {
      verifyStore.close()
    }

    const decisionsRes = await app.inject({
      method: "GET",
      url: "/api/portal/decisions",
      headers: READ_HEADERS,
    })
    expect(decisionsRes.statusCode).toBe(200)
    const decisions = decisionsRes.json()
    expect(decisions.pending.some((i: any) => i.id === `approval:${approvalMsgId}`)).toBe(false)
    const hist = decisions.history.find((i: any) => i.id === `approval:${approvalMsgId}`)
    expect(hist).toBeDefined()
    expect(hist.status).toBe("approved")

    const collected = await collectDecisions(tempRoot, process.env, { dbPath })
    expect(collected.pending.some((i) => i.id === `approval:${approvalMsgId}`)).toBe(false)
    expect(collected.history.some((i) => i.id === `approval:${approvalMsgId}` && i.status === "approved")).toBe(true)
  })

  it("never resolves pending approval when an agent posts the same approval code (Human approval required)", () => {
    const store = new MessengerStore(dbPath)
    try {
      const card = store.createMessage(
        "업무-요청",
        { id: "assistant", kind: "agent" },
        makeApprovalForm("PLAN-AAAAAA", "STEP-BBBBBB"),
      )
      const res = store.createMessageWithStatus(
        "업무-요청",
        { id: "assistant", kind: "agent" },
        "승인 PLAN-AAAAAA STEP-BBBBBB",
      )
      expect((res as any).resolvedApproval).toBeUndefined()
      const row = store.db
        .prepare("SELECT status FROM approvals WHERE message_id=?")
        .get(card.id) as { status: string } | undefined
      expect(row?.status).toBe("pending")
    } finally {
      store.close()
    }
  })

  it("resolves pending approval as rejected when human replies with '반려' and reflects in decisions.history", async () => {
    const store = new MessengerStore(dbPath)
    let approvalMsgId: string
    try {
      const card = store.createMessage(
        "업무-요청",
        { id: "assistant", kind: "agent" },
        makeApprovalForm("PLAN-CCCCCC", "STEP-DDDDDD", "[승인 요청] 롤백 여부"),
      )
      approvalMsgId = card.id
    } finally {
      store.close()
    }

    const replyRes = await app.inject({
      method: "POST",
      url: `/api/portal/messenger/channels/${encodeURIComponent("업무-요청")}/messages`,
      headers: GATE_HEADERS,
      payload: { body: "반려", reply_to_id: approvalMsgId },
    })
    expect(replyRes.statusCode).toBe(200)

    const verifyStore = new MessengerStore(dbPath)
    try {
      const row = verifyStore.db
        .prepare("SELECT status, decided_by FROM approvals WHERE message_id=?")
        .get(approvalMsgId) as { status: string; decided_by: string } | undefined
      expect(row?.status).toBe("rejected")
      expect(row?.decided_by).toBe("reviewer")
    } finally {
      verifyStore.close()
    }

    const decisionsRes = await app.inject({
      method: "GET",
      url: "/api/portal/decisions",
      headers: READ_HEADERS,
    })
    expect(decisionsRes.statusCode).toBe(200)
    const decisions = decisionsRes.json()
    expect(decisions.pending.some((i: any) => i.id === `approval:${approvalMsgId}`)).toBe(false)
    const hist = decisions.history.find((i: any) => i.id === `approval:${approvalMsgId}`)
    expect(hist).toBeDefined()
    expect(hist.status).toBe("rejected")
  })
})
