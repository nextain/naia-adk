import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { MessengerStore } from "../src/messenger-store.js"
import { collectDecisions } from "../src/decisions-service.js"

const LONG_BODY = [
  "1. 제목: [메일 발송] 고객 안내문 발송",
  "2. 요약: 본문 전문과 첨부 목록을 확인한 뒤 승인할 수 있어야 합니다",
  "3. 문서: https://docs.example.test/d/mail01",
  "받는 사람: customer@example.test",
  "참조: cfo@example.test",
  ...Array.from({ length: 60 }, (_, i) => `본문 ${i + 1}행: ` + "가나다라마바사아자차카타파하".repeat(8)),
  "첨부: 견적서.pdf, 계약서.pdf",
  "PLAN-AAAAAA STEP-BBBBBB",
].join("\n")

function seedAttachment(store: MessengerStore, messageId: string, over?: { id?: string; name?: string; mime?: string; size?: number }) {
  const row = {
    id: over?.id ?? `att-${messageId.slice(-6)}`,
    name: over?.name ?? "견적서.pdf",
    mime: over?.mime ?? "application/pdf",
    size: over?.size ?? 12345,
  }
  store.db
    .prepare("INSERT INTO attachments(id,message_id,name,mime,size,sha256,path) VALUES(?,?,?,?,?,?,?)")
    .run(row.id, messageId, row.name, row.mime, row.size, "deadbeef", `/tmp/${row.id}`)
  return row
}

describe("Decision fullDetail (untruncated approval text + attachments)", () => {
  let tempRoot: string
  let dbPath: string

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-decisions-fulldetail-"))
    dbPath = path.join(tempRoot, "data-company", "messenger", "messenger.db")
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it("approval:* keeps list detail truncated but exposes the full untruncated body as fullDetail", async () => {
    expect(LONG_BODY.length).toBeGreaterThan(2000)
    const store = new MessengerStore(dbPath)
    let messageId: string
    try {
      const msg = store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, LONG_BODY)
      messageId = msg.id
    } finally {
      store.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    const item = snap.pending.find((i) => i.id === `approval:${messageId}`)
    expect(item).toBeTruthy()
    expect(item!.detail!.length).toBeLessThanOrEqual(2000)
    expect(item!.fullDetail).toBe(LONG_BODY.trim())
  })

  it("approval:* caps fullDetail at 20000 chars", async () => {
    const huge = `1. 제목: [초대형] 메일\n2. 요약: 초대형 본문\n3. 문서: https://docs.example.test/d/huge\n${"본문 ".repeat(7000)}\nPLAN-AAAAAA STEP-BBBBBB`
    expect(huge.length).toBeGreaterThan(20000)
    const store = new MessengerStore(dbPath)
    let messageId: string
    try {
      const msg = store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, huge)
      messageId = msg.id
    } finally {
      store.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    const item = snap.pending.find((i) => i.id === `approval:${messageId}`)
    expect(item).toBeTruthy()
    expect(item!.fullDetail!.length).toBe(20000)
    expect(item!.fullDetail).toBe(huge.trim().slice(0, 20000))
  })

  it("channel-approval:* exposes the preceding request message as fullDetail with its attachments", async () => {
    expect(LONG_BODY.length).toBeGreaterThan(2000)
    const store = new MessengerStore(dbPath)
    let requestId: string
    let attached: { id: string; name: string; mime: string; size: number }
    try {
      const req = store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, LONG_BODY)
      requestId = req.id
      attached = seedAttachment(store, requestId)
      store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "MAIL-217BBD")
    } finally {
      store.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    const item = snap.pending.find((i) => i.id === "channel-approval:MAIL-217BBD")
    expect(item).toBeTruthy()
    expect(item!.fullDetail).toBe(LONG_BODY.trim())
    expect(item!.detail!.length).toBeLessThanOrEqual(2000)
    expect(item!.attachments).toEqual([
      { id: attached!.id, name: attached!.name, mime: attached!.mime, size: attached!.size },
    ])
  })

  it("approval:* exposes the request message messenger attachments", async () => {
    const store = new MessengerStore(dbPath)
    let messageId: string
    let attached: { id: string; name: string; mime: string; size: number }
    try {
      const msg = store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, LONG_BODY)
      messageId = msg.id
      attached = seedAttachment(store, messageId, { id: "att-mail-1", name: "안내문.pdf", size: 999 })
    } finally {
      store.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    const item = snap.pending.find((i) => i.id === `approval:${messageId}`)
    expect(item).toBeTruthy()
    expect(item!.attachments).toEqual([
      { id: attached!.id, name: attached!.name, mime: attached!.mime, size: attached!.size },
    ])
  })

  it("approval:* exposes only its own message attachments (no cross-message leakage)", async () => {
    const secondBody = LONG_BODY.replace("PLAN-AAAAAA STEP-BBBBBB", "PLAN-CCCCCC STEP-DDDDDD")
    const store = new MessengerStore(dbPath)
    let firstId: string
    let secondId: string
    try {
      const first = store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, LONG_BODY)
      firstId = first.id
      seedAttachment(store, firstId, { id: "att-first-1", name: "첫번째.pdf", size: 111 })
      const second = store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, secondBody)
      secondId = second.id
      seedAttachment(store, secondId, { id: "att-second-1", name: "두번째.pdf", size: 222 })
    } finally {
      store.close()
    }

    const snap = await collectDecisions(tempRoot, { dbPath })
    const first = snap.pending.find((i) => i.id === `approval:${firstId}`)
    const second = snap.pending.find((i) => i.id === `approval:${secondId}`)
    expect(first).toBeTruthy()
    expect(second).toBeTruthy()
    expect(first!.attachments).toEqual([
      { id: "att-first-1", name: "첫번째.pdf", mime: "application/pdf", size: 111 },
    ])
    expect(second!.attachments).toEqual([
      { id: "att-second-1", name: "두번째.pdf", mime: "application/pdf", size: 222 },
    ])
  })
})
