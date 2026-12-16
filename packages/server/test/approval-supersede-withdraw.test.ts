import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { createServer } from "../src/server.js"
import {
  MessengerStore,
  normalizeApprovalDocUrl,
  normalizeApprovalTitle,
} from "../src/messenger-store.js"
import { readAuditLog } from "../src/decisions-service.js"

process.env.NAIA_MESSENGER_ROLES = "coder,minho,reviewer"
process.env.NAIA_DASHBOARD_PUBLIC_URL = "https://dashboard.example.com"

const CHANNEL = "업무-요청"
const coder = { id: "coder", kind: "agent" } as const
const minho = { id: "minho", kind: "agent" } as const
const reviewer = { id: "reviewer", kind: "human" } as const

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const formBody = (code: string, title = "[배포] 조치", doc = "https://dashboard.example.com/d/test-01") =>
  [`1. 제목: ${title}`, "2. 요약: 승인 요청입니다", `3. 문서: ${doc}`, `4. 승인 코드: ${code}`].join("\n")

const legacyFormBody = (title: string, doc: string) =>
  [`1. 제목: ${title}`, "2. 요약: 승인 요청입니다", `3. 문서: ${doc}`, "4. 승인 코드 (다음 글)"].join("\n")

const approvalStatus = (store: MessengerStore, messageId: string) =>
  (store.db.prepare("SELECT status FROM approvals WHERE message_id=?").get(messageId) as any)?.status

const hash = (token: string) => crypto.createHash("sha256").update(token).digest("hex")

async function httpFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adk-supersede-"))
  const tokensFile = path.join(root, "tokens.json")
  fs.writeFileSync(
    tokensFile,
    JSON.stringify({ [hash("token-coder")]: "coder", [hash("token-minho")]: "minho" }),
  )
  const app = await createServer({ root, port: 3141, host: "127.0.0.1", messenger: { tokensFile } as any })
  ;(app as any).proxySecret = "fixture-secret"
  let closed = false
  app.addHook("onClose", async () => { closed = true })
  await app.ready()
  cleanups.push(async () => {
    if (!closed) await app.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const url = "/api/portal/messenger"
  const agentCoder = { host: "localhost:3141", "x-ax-agent-token": "token-coder" }
  const agentMinho = { host: "localhost:3141", "x-ax-agent-token": "token-minho" }
  const post = (body: unknown, headers: Record<string, string>) =>
    app.inject({
      method: "POST",
      url: `${url}/channels/${encodeURIComponent(CHANNEL)}/messages`,
      headers,
      payload: body,
    })
  return { root, app, url, agentCoder, agentMinho, post }
}

describe("Approval supersede matching helpers", () => {
  it("normalizes doc URLs (host case, query/hash, trailing punctuation/slashes)", () => {
    const body = (doc: string) =>
      `1. 제목: [배포] 조치\n2. 요약: x\n3. 문서: ${doc}\n4. 승인 코드: A-1`
    expect(normalizeApprovalDocUrl(body("https://dashboard.example.com/d/AbC"))).toBe(
      "https://dashboard.example.com/d/AbC",
    )
    expect(normalizeApprovalDocUrl(body("https://dashboard.example.com/d/AbC"))).toBe(
      normalizeApprovalDocUrl(body("https://DASHBOARD.EXAMPLE.COM/d/AbC?utm=1#top.")),
    )
    expect(normalizeApprovalDocUrl(body("https://dashboard.example.com/d/AbC/"))).toBe(
      "https://dashboard.example.com/d/AbC",
    )
    expect(normalizeApprovalDocUrl("1. 제목: [배포] 조치\n2. 요약: x\n4. 승인 코드: A-1")).toBeNull()
  })

  it("normalizes titles (whitespace collapse, trim, lowercase)", () => {
    const body = (title: string) =>
      `1. 제목: ${title}\n2. 요약: x\n3. 문서: https://dashboard.example.com/d/a\n4. 승인 코드: A-1`
    expect(normalizeApprovalTitle(body("[배포]   조치 "))).toBe("[배포] 조치")
    expect(normalizeApprovalTitle(body("[배포] 조치"))).toBe(normalizeApprovalTitle(body("[배포]   조치 ")))
    expect(normalizeApprovalTitle("2. 요약: x\n3. 문서: https://dashboard.example.com/d/a")).toBeNull()
  })
})

describe("Automatic supersede (same requester, same target)", () => {
  it("withdraws v1 when v2 shares the doc URL (different code, slightly different title)", () => {
    const store = new MessengerStore(":memory:")
    try {
      const v1 = store.createMessageWithStatus(CHANNEL, { ...coder }, formBody("SUP-000001", "[배포] 조치"))
      expect(v1.withdrawnApprovals).toEqual([])
      const v2 = store.createMessageWithStatus(CHANNEL, { ...coder }, formBody("SUP-000002", "[배포] 조치 수정"))
      expect(v2.withdrawnApprovals.map((w) => w.messageId)).toEqual([v1.message.id])
      expect(v2.withdrawnApprovals[0]).toMatchObject({ planCode: "SUP-000001", stepCode: "" })
      expect(approvalStatus(store, v1.message.id)).toBe("withdrawn")
      expect(approvalStatus(store, v2.message.id)).toBe("pending")
      const row = store.db.prepare("SELECT decided_by FROM approvals WHERE message_id=?").get(v1.message.id) as any
      expect(row.decided_by).toBe("coder")
    } finally {
      store.close()
    }
  })

  it("withdraws v1 when v2 shares the plan code (different doc and title)", () => {
    const store = new MessengerStore(":memory:")
    try {
      const v1 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000011", "[배포] 구버전", "https://dashboard.example.com/d/doc-a"),
      )
      const v2 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000011", "[배포] 신버전", "https://dashboard.example.com/d/doc-b"),
      )
      expect(v2.withdrawnApprovals.map((w) => w.messageId)).toEqual([v1.message.id])
      expect(approvalStatus(store, v1.message.id)).toBe("withdrawn")
      expect(approvalStatus(store, v2.message.id)).toBe("pending")
    } finally {
      store.close()
    }
  })

  it("withdraws v1 when v2 shares the normalized title (different doc and code)", () => {
    const store = new MessengerStore(":memory:")
    try {
      const v1 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000021", "[배포]   조치", "https://dashboard.example.com/d/doc-a"),
      )
      const v2 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000022", "[배포] 조치 ", "https://dashboard.example.com/d/doc-b"),
      )
      expect(v2.withdrawnApprovals.map((w) => w.messageId)).toEqual([v1.message.id])
      expect(approvalStatus(store, v1.message.id)).toBe("withdrawn")
    } finally {
      store.close()
    }
  })

  it("works for legacy 2-post standalone codes following the form", () => {
    const store = new MessengerStore(":memory:")
    try {
      const doc = "https://dashboard.example.com/d/legacy-01"
      const f1 = store.createMessageWithStatus(CHANNEL, { ...coder }, legacyFormBody("[배포] 구버전", doc))
      expect(f1.withdrawnApprovals).toEqual([])
      const c1 = store.createMessageWithStatus(CHANNEL, { ...coder }, "SUP-LEGACY01")
      expect(c1.withdrawnApprovals).toEqual([])
      expect(approvalStatus(store, f1.message.id)).toBe("pending")
      const f2 = store.createMessageWithStatus(CHANNEL, { ...coder }, legacyFormBody("[배포] 신버전", doc))
      expect(f2.withdrawnApprovals).toEqual([])
      const c2 = store.createMessageWithStatus(CHANNEL, { ...coder }, "SUP-LEGACY02")
      expect(c2.withdrawnApprovals.map((w) => w.messageId)).toEqual([f1.message.id])
      expect(approvalStatus(store, f1.message.id)).toBe("withdrawn")
      expect(approvalStatus(store, f2.message.id)).toBe("pending")
    } finally {
      store.close()
    }
  })

  it("never withdraws another agent's approval for the same doc URL", () => {
    const store = new MessengerStore(":memory:")
    try {
      const v1 = store.createMessageWithStatus(CHANNEL, { ...minho }, formBody("SUP-000031", "[배포] 조치"))
      const v2 = store.createMessageWithStatus(CHANNEL, { ...coder }, formBody("SUP-000032", "[배포] 조치 수정"))
      expect(v2.withdrawnApprovals).toEqual([])
      expect(approvalStatus(store, v1.message.id)).toBe("pending")
      expect(approvalStatus(store, v2.message.id)).toBe("pending")
    } finally {
      store.close()
    }
  })

  it("never withdraws an unrelated same-author approval (doc, code, and title all differ)", () => {
    const store = new MessengerStore(":memory:")
    try {
      const v1 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000041", "[배포] 조치", "https://dashboard.example.com/d/doc-a"),
      )
      const v2 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000042", "[정산] 마감", "https://dashboard.example.com/d/doc-b"),
      )
      expect(v2.withdrawnApprovals).toEqual([])
      expect(approvalStatus(store, v1.message.id)).toBe("pending")
      expect(approvalStatus(store, v2.message.id)).toBe("pending")
    } finally {
      store.close()
    }
  })

  it("leaves approved/rejected/withdrawn rows untouched by a later post", () => {
    const store = new MessengerStore(":memory:")
    try {
      const doc = "https://dashboard.example.com/d/terminal-01"
      const v1 = store.createMessageWithStatus(CHANNEL, { ...coder }, formBody("SUP-000051", "[배포] 하나", doc))
      store.decideApproval(v1.message.id, { ...reviewer }, "approve")
      const v2 = store.createMessageWithStatus(CHANNEL, { ...coder }, formBody("SUP-000052", "[배포] 둘", doc))
      expect(v2.withdrawnApprovals).toEqual([])
      expect(approvalStatus(store, v1.message.id)).toBe("approved")
      store.decideApproval(v2.message.id, { ...reviewer }, "reject")
      const v3 = store.createMessageWithStatus(CHANNEL, { ...coder }, formBody("SUP-000053", "[배포] 셋", doc))
      expect(v3.withdrawnApprovals).toEqual([])
      expect(approvalStatus(store, v2.message.id)).toBe("rejected")
      store.withdrawApproval(v3.message.id, { ...reviewer })
      const v4 = store.createMessageWithStatus(CHANNEL, { ...coder }, formBody("SUP-000054", "[배포] 넷", doc))
      expect(v4.withdrawnApprovals).toEqual([])
      expect(approvalStatus(store, v1.message.id)).toBe("approved")
      expect(approvalStatus(store, v2.message.id)).toBe("rejected")
      expect(approvalStatus(store, v3.message.id)).toBe("withdrawn")
      expect(approvalStatus(store, v4.message.id)).toBe("pending")
    } finally {
      store.close()
    }
  })
})

describe("Explicit supersede (supersede_message_ids)", () => {
  it("withdraws by bare id, approval:<id>, and plan code even when doc/title/code all differ", () => {
    const store = new MessengerStore(":memory:")
    try {
      const v1 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000061", "[배포] 하나", "https://dashboard.example.com/d/doc-a"),
      )
      const v2 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000062", "[정산] 둘", "https://dashboard.example.com/d/doc-b"),
      )
      const v3 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000063", "[공지] 셋", "https://dashboard.example.com/d/doc-c"),
      )
      const v4 = store.createMessageWithStatus(
        CHANNEL,
        { ...coder },
        formBody("SUP-000064", "[기타] 넷", "https://dashboard.example.com/d/doc-d"),
        undefined,
        false,
        { supersedeIds: [v1.message.id, `approval:${v2.message.id}`, "SUP-000063"] },
      )
      expect(v4.withdrawnApprovals.map((w) => w.messageId).sort()).toEqual(
        [v1.message.id, v2.message.id, v3.message.id].sort(),
      )
      expect(approvalStatus(store, v1.message.id)).toBe("withdrawn")
      expect(approvalStatus(store, v2.message.id)).toBe("withdrawn")
      expect(approvalStatus(store, v3.message.id)).toBe("withdrawn")
      expect(approvalStatus(store, v4.message.id)).toBe("pending")
    } finally {
      store.close()
    }
  })

  it("ignores unknown ids and empty lists without touching anything", () => {
    const store = new MessengerStore(":memory:")
    try {
      const v1 = store.createMessageWithStatus(CHANNEL, { ...coder }, formBody("SUP-000071"))
      const v2 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000072", "[정산] 마감", "https://dashboard.example.com/d/other"),
        undefined, false, { supersedeIds: ["01M9DOESNOTEXIST000000000001", "NOPE-000000"] },
      )
      expect(v2.withdrawnApprovals).toEqual([])
      expect(approvalStatus(store, v1.message.id)).toBe("pending")
      const v3 = store.createMessageWithStatus(
        CHANNEL, { ...coder }, formBody("SUP-000073", "[공지] 안내", "https://dashboard.example.com/d/third"),
        undefined, false, { supersedeIds: [] },
      )
      expect(v3.withdrawnApprovals).toEqual([])
    } finally {
      store.close()
    }
  })

  it("agent superseding another agent's approval fails closed with 403 and creates nothing", () => {
    const store = new MessengerStore(":memory:")
    try {
      const v1 = store.createMessageWithStatus(CHANNEL, { ...minho }, formBody("SUP-000081"))
      const before = (store.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as any).n
      let status: number | null = null
      try {
        store.createMessageWithStatus(
          CHANNEL, { ...coder }, formBody("SUP-000082", "[정산] 마감", "https://dashboard.example.com/d/other"),
          undefined, false, { supersedeIds: [v1.message.id] },
        )
      } catch (error: any) {
        status = typeof error?.statusCode === "number" ? error.statusCode : -1
      }
      expect(status).toBe(403)
      expect(approvalStatus(store, v1.message.id)).toBe("pending")
      expect((store.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as any).n).toBe(before)
    } finally {
      store.close()
    }
  })
})

describe("HTTP: supersede validation, response, SSE, and audit", () => {
  it("rejects invalid supersede_message_ids with 400", async () => {
    const { post, agentCoder } = await httpFixture()
    const body = formBody("SUP-000091")
    expect((await post({ body, supersede_message_ids: "nope" }, agentCoder)).statusCode).toBe(400)
    expect((await post({ body, supersede_message_ids: 42 }, agentCoder)).statusCode).toBe(400)
    expect((await post({ body, supersede_message_ids: Array(21).fill("x") }, agentCoder)).statusCode).toBe(400)
    expect((await post({ body, supersede_message_ids: ["   "] }, agentCoder)).statusCode).toBe(400)
    expect((await post({ body, supersede_message_ids: ["x".repeat(129)] }, agentCoder)).statusCode).toBe(400)
    expect((await post({ body, supersede_message_ids: [42] }, agentCoder)).statusCode).toBe(400)
    expect((await post({ body, supersede_message_ids: [] }, agentCoder)).statusCode).toBe(200)
  })

  it("auto-withdraw returns withdrawn_approval_ids, emits SSE, and audits via messenger-supersede", async () => {
    const { root, post, agentCoder } = await httpFixture()
    const doc = "https://dashboard.example.com/d/http-01"
    const first = await post({ body: formBody("SUP-000101", "[배포] 조치", doc) }, agentCoder)
    expect(first.statusCode).toBe(200)
    const v1 = first.json() as any
    expect(v1.approval.status).toBe("pending")
    expect("withdrawn_approval_ids" in v1).toBe(false)
    const second = await post({ body: formBody("SUP-000102", "[배포] 조치 수정", doc) }, agentCoder)
    expect(second.statusCode).toBe(200)
    const v2 = second.json() as any
    expect(v2.withdrawn_approval_ids).toEqual([v1.id])
    const dbPath = path.join(root, "data-company", "messenger", "messenger.db")
    const store = new MessengerStore(dbPath)
    try {
      expect(approvalStatus(store, v1.id)).toBe("withdrawn")
      expect(approvalStatus(store, v2.id)).toBe("pending")
      const events = store.db
        .prepare("SELECT type, data FROM messenger_events WHERE type='approval'")
        .all() as Array<{ type: string; data: string }>
      const forV1 = events.filter((e) => e.data.includes(v1.id))
      expect(forV1.length).toBeGreaterThan(0)
      expect(forV1.some((e) => e.data.includes('"withdrawn"'))).toBe(true)
    } finally {
      store.close()
    }
    const audit = readAuditLog(root)
    const mirrored = audit.filter((e: any) => e.action === "withdraw" && e.via === "messenger-supersede")
    expect(mirrored.length).toBeGreaterThan(0)
    expect(mirrored.some((e: any) => e.id === `approval:${v1.id}` && String(e.comment ?? "").includes(v2.id))).toBe(true)
  })

  it("explicit supersede over HTTP withdraws an unrelated card", async () => {
    const { post, agentCoder } = await httpFixture()
    const first = await post(
      { body: formBody("SUP-000111", "[배포] 하나", "https://dashboard.example.com/d/http-a") },
      agentCoder,
    )
    const v1 = first.json() as any
    const second = await post(
      {
        body: formBody("SUP-000112", "[정산] 둘", "https://dashboard.example.com/d/http-b"),
        supersede_message_ids: [`approval:${v1.id}`],
      },
      agentCoder,
    )
    expect(second.statusCode).toBe(200)
    expect((second.json() as any).withdrawn_approval_ids).toEqual([v1.id])
  })

  it("agent superseding another agent's card over HTTP fails with 403", async () => {
    const { post, agentCoder, agentMinho } = await httpFixture()
    const first = await post({ body: formBody("SUP-000121") }, agentMinho)
    expect(first.statusCode).toBe(200)
    const v1 = first.json() as any
    const second = await post(
      {
        body: formBody("SUP-000122", "[정산] 마감", "https://dashboard.example.com/d/http-other"),
        supersede_message_ids: [v1.id],
      },
      agentCoder,
    )
    expect(second.statusCode).toBe(403)
    expect((second.json() as any).message).toBe("Only the requester may withdraw")
  })
})

describe("HTTP: agent-direct withdraw route on /api/portal/messenger", () => {
  const withdraw = (app: any, url: string, idOrCode: string, headers: Record<string, string>, body?: unknown) =>
    app.inject({
      method: "POST",
      url: `${url}/approvals/${encodeURIComponent(idOrCode)}/withdraw`,
      headers,
      payload: body ?? {},
    })

  it("withdraws by bare ULID via agent token, emits SSE, and audits via messenger-withdraw", async () => {
    const { root, app, url, agentCoder, post } = await httpFixture()
    const first = await post({ body: formBody("SUP-000201") }, agentCoder)
    expect(first.statusCode).toBe(200)
    const v1 = first.json() as any
    const res = await withdraw(app, url, v1.id, agentCoder, { reason: "방향 변경" })
    expect(res.statusCode).toBe(200)
    const out = res.json() as any
    expect(out.ok).toBe(true)
    expect(out.message.approval.status).toBe("withdrawn")
    const dbPath = path.join(root, "data-company", "messenger", "messenger.db")
    const store = new MessengerStore(dbPath)
    try {
      expect(approvalStatus(store, v1.id)).toBe("withdrawn")
      const events = store.db
        .prepare("SELECT type, data FROM messenger_events WHERE type='approval'")
        .all() as Array<{ type: string; data: string }>
      const forV1 = events.filter((e) => e.data.includes(v1.id))
      expect(forV1.length).toBeGreaterThan(0)
      expect(forV1.some((e) => e.data.includes('"withdrawn"'))).toBe(true)
    } finally {
      store.close()
    }
    const audit = readAuditLog(root)
    const mirrored = audit.filter((e: any) => e.action === "withdraw" && e.via === "messenger-withdraw")
    expect(mirrored.length).toBeGreaterThan(0)
    expect(mirrored.some((e: any) => e.id === `approval:${v1.id}` && String(e.comment ?? "").includes("방향 변경"))).toBe(true)
  })

  it("withdraws by approval:<id> prefix", async () => {
    const { url, app, agentCoder, post } = await httpFixture()
    const first = await post({ body: formBody("SUP-000202") }, agentCoder)
    expect(first.statusCode).toBe(200)
    const v1 = first.json() as any
    const res = await withdraw(app, url, `approval:${v1.id}`, agentCoder)
    expect(res.statusCode).toBe(200)
    expect((res.json() as any).message.approval.status).toBe("withdrawn")
  })

  it("withdraws by bare plan_code", async () => {
    const { url, app, agentCoder, post } = await httpFixture()
    const first = await post({ body: formBody("SUP-000203") }, agentCoder)
    expect(first.statusCode).toBe(200)
    const res = await withdraw(app, url, "SUP-000203", agentCoder)
    expect(res.statusCode).toBe(200)
    expect((res.json() as any).message.approval.status).toBe("withdrawn")
  })

  it("withdraws by channel-approval:<code>", async () => {
    const { url, app, agentCoder, post } = await httpFixture()
    const first = await post({ body: formBody("SUP-000204") }, agentCoder)
    expect(first.statusCode).toBe(200)
    const res = await withdraw(app, url, "channel-approval:SUP-000204", agentCoder)
    expect(res.statusCode).toBe(200)
    expect((res.json() as any).message.approval.status).toBe("withdrawn")
  })

  it("rejects another agent's card with 403", async () => {
    const { url, app, agentCoder, agentMinho, post } = await httpFixture()
    const first = await post({ body: formBody("SUP-000205") }, agentMinho)
    expect(first.statusCode).toBe(200)
    const v1 = first.json() as any
    const res = await withdraw(app, url, v1.id, agentCoder)
    expect(res.statusCode).toBe(403)
    expect((res.json() as any).message).toBe("Only the requester may withdraw")
  })

  it("returns 409 for an already-decided approval", async () => {
    const { root, url, app, agentCoder, post } = await httpFixture()
    const first = await post({ body: formBody("SUP-000206") }, agentCoder)
    expect(first.statusCode).toBe(200)
    const v1 = first.json() as any
    const ok = await withdraw(app, url, v1.id, agentCoder)
    expect(ok.statusCode).toBe(200)
    const again = await withdraw(app, url, v1.id, agentCoder)
    expect(again.statusCode).toBe(409)
    expect((again.json() as any).message).toBe("Approval already decided")
    const dbPath = path.join(root, "data-company", "messenger", "messenger.db")
    const store = new MessengerStore(dbPath)
    try {
      expect(approvalStatus(store, v1.id)).toBe("withdrawn")
    } finally {
      store.close()
    }
  })

  it("returns 404 for unknown ids and codes", async () => {
    const { url, app, agentCoder } = await httpFixture()
    const unknownId = await withdraw(app, url, "01M9DOESNOTEXIST000000000001", agentCoder)
    expect(unknownId.statusCode).toBe(404)
    expect((unknownId.json() as any).message).toBe("Approval not found")
    const unknownCode = await withdraw(app, url, "NOPE-000000", agentCoder)
    expect(unknownCode.statusCode).toBe(404)
    expect((unknownCode.json() as any).message).toBe("Approval not found")
  })
})
