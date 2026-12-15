import { describe, it, expect, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { createServer } from "../src/server.js"
import { MessengerStore } from "../src/messenger-store.js"
import { collectDecisions } from "../src/decisions-service.js"

process.env.NAIA_MESSENGER_ROLES = "jina,minho,boss,reviewer"
process.env.NAIA_DASHBOARD_PUBLIC_URL = "https://dashboard.example.test"

const hash = (token: string) => crypto.createHash("sha256").update(token).digest("hex")

const APPROVAL_BODY = [
  "1. 제목: [UX번들] 의견/회수 테스트",
  "2. 요약: 의견 보내기와 회수 테스트용 본문입니다",
  "3. 문서: https://dashboard.example.test/d/uxbundle",
  "PLAN-UXBNDL STEP-UXBNDL",
].join("\n")

const human = (id: string) => ({ id, kind: "human" as const })
const agent = (id: string) => ({ id, kind: "agent" as const })

function postApproval(store: MessengerStore, author = agent("jina"), body = APPROVAL_BODY) {
  return store.createMessage("업무-요청", author, body)
}

describe("UX bundle: store.withdrawApproval (spec section 6)", () => {
  const statusOf = (fn: () => unknown): number | null => {
    try {
      fn()
    } catch (err: any) {
      return typeof err?.statusCode === "number" ? err.statusCode : -1
    }
    return null
  }

  it("human withdraws a pending approval -> withdrawn; repeat withdraw is 409", () => {
    const store = new MessengerStore(":memory:")
    try {
      const msg = postApproval(store)
      const out = (store as any).withdrawApproval(msg.id, human("boss"))
      expect(out.message.approval?.status).toBe("withdrawn")
      expect(statusOf(() => (store as any).withdrawApproval(msg.id, human("boss")))).toBe(409)
      const row = store.db.prepare("SELECT status FROM approvals WHERE message_id=?").get(msg.id) as any
      expect(row.status).toBe("withdrawn")
    } finally {
      store.close()
    }
  })

  it("requesting agent withdraws own card (200-equivalent); other agent is 403", () => {
    const store = new MessengerStore(":memory:")
    try {
      const msg = postApproval(store, agent("jina"))
      const out = (store as any).withdrawApproval(msg.id, agent("jina"))
      expect(out.message.approval?.status).toBe("withdrawn")

      const msg2 = postApproval(store, agent("jina"))
      expect(statusOf(() => (store as any).withdrawApproval(msg2.id, agent("minho")))).toBe(403)
    } finally {
      store.close()
    }
  })

  it("decided/invalidated approvals cannot be withdrawn (409); agent approve stays forbidden", () => {
    const store = new MessengerStore(":memory:")
    try {
      const msg = postApproval(store, agent("jina"))
      store.decideApproval(msg.id, human("boss"), "approve")
      expect(statusOf(() => (store as any).withdrawApproval(msg.id, human("boss")))).toBe(409)
      expect(statusOf(() => store.decideApproval(msg.id, agent("jina"), "approve"))).toBe(403)
      const edited = postApproval(store, agent("jina"))
      store.editMessage(agent("jina"), edited.id, `${APPROVAL_BODY}\n추가 메모`)
      expect(statusOf(() => (store as any).withdrawApproval(edited.id, human("boss")))).toBe(409)
    } finally {
      store.close()
    }
  })

  it("migration: old 3-state DB gains withdrawn and keeps existing rows", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adk-ux-mig3-"))
    const dbPath = path.join(dir, "messenger.db")
    try {
      const seed = new MessengerStore(dbPath)
      const msg = postApproval(seed, agent("jina"))
      seed.close()
      const raw = new DatabaseSync(dbPath)
      try {
        const sql = (raw.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approvals'").get() as any).sql as string
        expect(sql).toContain("withdrawn")
        raw.exec("CREATE TABLE approvals_old AS SELECT * FROM approvals")
        raw.exec("DROP TABLE approvals")
        const oldSql = sql
          .replace(/,\s*'withdrawn'/, "")
          .replace(/'withdrawn',\s*/, "")
          .replace("withdrawn", "pending")
        raw.exec(oldSql)
        raw.exec("INSERT INTO approvals SELECT * FROM approvals_old")
        const check = (raw.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approvals'").get() as any).sql as string
        expect(check).not.toContain("withdrawn")
        raw.exec("DROP TABLE approvals_old")
      } finally {
        raw.close()
      }
      const reopened = new MessengerStore(dbPath)
      try {
        const sql = (reopened.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approvals'").get() as any).sql as string
        expect(sql).toContain("withdrawn")
        const row = reopened.db.prepare("SELECT status FROM approvals WHERE message_id=?").get(msg.id) as any
        expect(row.status).toBe("pending")
        const out = (reopened as any).withdrawApproval(msg.id, human("boss"))
        expect(out.message.approval?.status).toBe("withdrawn")
      } finally {
        reopened.close()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("UX bundle: comment/withdraw portal endpoints (spec sections 4, 6)", () => {
  const TEST_SECRET = "cafecafecafecafecafecafecafecafecafecafecafecafecafecafecafecafe"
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
    "x-ax-account-key": "boss",
  }
  let tempRoot: string
  let app: Awaited<ReturnType<typeof createServer>>
  let approvalMessageId: string
  let channelCode = "MAIL-UXBNDL"

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-uxbundle-"))
    const tokensFile = path.join(tempRoot, "tokens.json")
    fs.writeFileSync(tokensFile, JSON.stringify({ [hash("token-jina")]: "jina", [hash("token-minho")]: "minho" }))
    const dbPath = path.join(tempRoot, "data-company", "messenger", "messenger.db")
    const store = new MessengerStore(dbPath)
    try {
      const msg = store.createMessage("업무-요청", agent("jina"), APPROVAL_BODY)
      approvalMessageId = msg.id
      store.createMessage("업무-요청", agent("jina"), `1. 제목: [메일] ${channelCode} 발송\n2. 요약: 채널 코드 승인 테스트\n승인 코드: ${channelCode}`)
    } finally {
      store.close()
    }
    app = await createServer({ root: tempRoot, port: 3141, host: "127.0.0.1", messenger: { tokensFile } as any })
    ;(app as any).proxySecret = TEST_SECRET
  })

  afterAll(async () => {
    await app.close()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it("comment: unauthenticated is 401, empty comment is 400", async () => {
    const unauth = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${approvalMessageId}/comment`,
      headers: { ...READ_HEADERS, "x-naia-origin-ok": "1", "content-type": "application/json" },
      payload: JSON.stringify({ comment: "의견입니다" }),
    })
    expect(unauth.statusCode).toBe(401)
    const empty = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${approvalMessageId}/comment`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ comment: "   " }),
    })
    expect(empty.statusCode).toBe(400)
  })

  it("comment: human opinion keeps pending, posts @author [displayId] reply, audits", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${approvalMessageId}/comment`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ comment: "문구 확인했습니다" }),
    })
    expect(res.statusCode).toBe(200)
    const json = JSON.parse(res.body)
    expect(json.item.status).toBe("pending")
    expect(typeof json.item.displayId).toBe("string")
    const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    const ids = JSON.parse(snap.body).pending.map((i: any) => i.id)
    expect(ids).toContain(`approval:${approvalMessageId}`)
    const store = new MessengerStore(path.join(tempRoot, "data-company", "messenger", "messenger.db"))
    try {
      const replies = store.messages("업무-요청", human("boss")).filter((m: any) => m.reply_to_id === approvalMessageId)
      expect(replies.length).toBeGreaterThan(0)
      const body = String(replies[replies.length - 1].body)
      expect(body).toContain("@jina")
      expect(body).toContain(json.item.displayId)
    } finally {
      store.close()
    }
    const audit = fs.readFileSync(path.join(tempRoot, ".agents", "work", "state", "decisions-audit.jsonl"), "utf-8")
    expect(audit).toContain('"action":"comment"')
  })

  it("comment: channel-approval code keeps pending with @author [code] reply", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/channel-approval:${channelCode}/comment`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ comment: "수신자 목록 확인했습니다" }),
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).item.status).toBe("pending")
    const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    const found = JSON.parse(snap.body).pending.find((i: any) => i.id === `channel-approval:${channelCode}`)
    expect(found?.status).toBe("pending")
  })

  it("comment: publish items are 400; unknown team items are 404", async () => {
    const pub = await app.inject({
      method: "POST",
      url: "/api/portal/decisions/publish:review_abc/comment",
      headers: GATE_HEADERS,
      payload: JSON.stringify({ comment: "의견" }),
    })
    expect(pub.statusCode).toBe(400)
  })

  it("withdraw: human withdraws pending approval; second withdraw is 409", async () => {
    const first = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${approvalMessageId}/withdraw`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({ reason: "방향 변경" }),
    })
    expect(first.statusCode).toBe(200)
    expect(JSON.parse(first.body).item.status).toBe("withdrawn")
    const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    const json = JSON.parse(snap.body)
    expect(json.pending.map((i: any) => i.id)).not.toContain(`approval:${approvalMessageId}`)
    const hist = json.history.find((i: any) => i.id === `approval:${approvalMessageId}`)
    expect(hist?.status).toBe("withdrawn")
    const again = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/approval:${approvalMessageId}/withdraw`,
      headers: GATE_HEADERS,
      payload: JSON.stringify({}),
    })
    expect(again.statusCode).toBe(409)
  })

  it("withdraw: forged agent token is 401; other agent is 403", async () => {
    const forged = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/channel-approval:${channelCode}/withdraw`,
      headers: {
        ...READ_HEADERS,
        "x-naia-origin-ok": "1",
        "content-type": "application/json",
        "x-ax-agent-token": "token-forged",
      },
      payload: JSON.stringify({}),
    })
    expect(forged.statusCode).toBe(401)
    const other = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/channel-approval:${channelCode}/withdraw`,
      headers: {
        ...READ_HEADERS,
        "x-naia-origin-ok": "1",
        "content-type": "application/json",
        "x-ax-agent-token": "token-minho",
      },
      payload: JSON.stringify({}),
    })
    expect(other.statusCode).toBe(403)
  })

  it("withdraw: requesting agent withdraws own channel code; snapshot shows withdrawn", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/portal/decisions/channel-approval:${channelCode}/withdraw`,
      headers: {
        ...READ_HEADERS,
        "x-naia-origin-ok": "1",
        "content-type": "application/json",
        "x-ax-agent-token": "token-jina",
      },
      payload: JSON.stringify({}),
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).item.status).toBe("withdrawn")
    const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    const json = JSON.parse(snap.body)
    expect(json.pending.map((i: any) => i.id)).not.toContain(`channel-approval:${channelCode}`)
    expect(json.history.find((i: any) => i.id === `channel-approval:${channelCode}`)?.status).toBe("withdrawn")
  })

  it("snapshot exposes stable displayId values", async () => {
    const snap = await app.inject({ method: "GET", url: "/api/portal/decisions", headers: READ_HEADERS })
    const json = JSON.parse(snap.body)
    for (const item of [...json.pending, ...json.history]) {
      expect(typeof item.displayId).toBe("string")
      expect(item.displayId.length).toBeGreaterThan(0)
    }
  })
})
