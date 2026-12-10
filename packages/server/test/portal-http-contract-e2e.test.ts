import { describe, it, expect, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import os from "node:os"
import { DatabaseSync } from "node:sqlite"
import { createServer } from "../src/server.js"
import { MessengerStore } from "../src/messenger-store.js"

function buildMultipart(boundary: string, filename: string, contentType: string, content: Buffer | string) {
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    "utf8",
  )
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8")
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8")
  return Buffer.concat([head, body, tail])
}

describe("Portal Real Fastify HTTP Contract E2E (R3-H2)", () => {
  const TEST_SECRET = "deadbeef00000000deadbeef00000000deadbeef00000000deadbeef00000000"
  let tempRoot: string
  let dbPath: string
  let notesDir: string
  let app: Awaited<ReturnType<typeof createServer>>
  let baseUrl: string
  let hostHeader: string
  let savedNotesEnv: string | undefined

  function trustedHeaders(extra: Record<string, string> = {}) {
    return {
      host: hostHeader,
      "x-naia-proxy-secret": TEST_SECRET,
      "x-naia-peer": "127.0.0.1",
      "x-naia-local": "127.0.0.1",
      "x-naia-origin-ok": "1",
      ...extra,
    }
  }

  function humanGateHeaders(accountKey = "reviewer", extra: Record<string, string> = {}) {
    return trustedHeaders({
      "x-naia-gate-verified": "1",
      "x-ax-account-key": accountKey,
      ...extra,
    })
  }

  beforeAll(async () => {
    savedNotesEnv = process.env.NAIA_DOC_NOTES_DIR
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-http-e2e-root-"))
    notesDir = fs.mkdtempSync(path.join(os.tmpdir(), "adk-http-e2e-notes-"))
    fs.mkdirSync(path.join(tempRoot, "docs"), { recursive: true })
    fs.writeFileSync(path.join(tempRoot, "docs", "contract.md"), "# HTTP Contract Doc\nReal Fastify E2E.\n", "utf8")

    dbPath = path.join(tempRoot, "data-company", "messenger", "messenger.db")
    const store = new MessengerStore(dbPath)
    try {
      store.createMessage(
        "업무-요청",
        { id: "alpha", kind: "agent" },
        [
          "1. 제목: [E2E 계약] 실 Fastify 채널 승인 검증",
          "2. 요약: 실 HTTP 라우트 200/401/403 계약 확인",
          "3. 문서: https://docs.example.test/d/e2e-contract",
        ].join("\n"),
      )
      store.createMessage("업무-요청", { id: "alpha", kind: "agent" }, "PROD-E2E-0001")
    } finally {
      store.close()
    }

    app = await createServer({
      root: tempRoot,
      port: 0,
      host: "127.0.0.1",
      messenger: { dbPath },
    })
    await app.listen({ port: 0, host: "127.0.0.1" })
    ;(app as any).proxySecret = TEST_SECRET
    const addr = app.server.address()
    if (!addr || typeof addr !== "object") {
      throw new Error("Expected Fastify to bind to an ephemeral TCP port")
    }
    baseUrl = `http://127.0.0.1:${addr.port}`
    hostHeader = `127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    if (savedNotesEnv === undefined) delete process.env.NAIA_DOC_NOTES_DIR
    else process.env.NAIA_DOC_NOTES_DIR = savedNotesEnv
    try {
      fs.chmodSync(tempRoot, 0o755)
    } catch {}
    await app.close()
    fs.rmSync(tempRoot, { recursive: true, force: true })
    fs.rmSync(notesDir, { recursive: true, force: true })
  })

  it("1. GET /api/health returns HTTP 200 with { ok: true, status: 'ok' }", async () => {
    const res = await fetch(`${baseUrl}/api/health`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.status).toBe("ok")
    expect(typeof body.timestamp).toBe("string")
  })

  it("2. GET /api/portal returns valid portal structure and enforces host/path security", async () => {
    const res = await fetch(`${baseUrl}/api/portal`, {
      headers: trustedHeaders(),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      sources: Array<{ id: string; tree: unknown[] }>
      board: unknown
      messenger: { enabled: boolean }
    }
    expect(Array.isArray(body.sources)).toBe(true)
    expect(body.sources.some((s) => s.id === "adk")).toBe(true)
    expect(body.messenger).toEqual({ enabled: true })

    // Security boundary check via real Fastify onRequest hook
    const badHost = await app.inject({
      method: "GET",
      url: "/api/portal",
      headers: { host: "evil.example:9999" },
    })
    expect(badHost.statusCode).toBe(421)

    const traversalStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: Number(new URL(baseUrl).port),
          path: "/api/portal/brand-logo/%2e%2e",
          method: "GET",
          headers: trustedHeaders(),
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on("error", reject)
      req.end()
    })
    expect(traversalStatus).toBe(400)
  })

  it("3a. channel-approval: decisions routes enforce 401/403 permissions and allow verified human approval (blocks 64c73676 403 regression)", async () => {
    // Untrusted/public proxy cannot read decisions
    const publicRead = await fetch(`${baseUrl}/api/portal/decisions`, {
      headers: trustedHeaders({ "x-naia-user-email": "guest@example.test" }),
    })
    expect(publicRead.status).toBe(403)

    // Trusted session reads pending channel-approval:PROD-E2E-0001
    const listRes = await fetch(`${baseUrl}/api/portal/decisions`, {
      headers: trustedHeaders(),
    })
    expect(listRes.status).toBe(200)
    const snap = (await listRes.json()) as { pending: Array<{ id: string; decisionId: string; status: string }> }
    expect(snap.pending.some((item) => item.decisionId === "PROD-E2E-0001" && item.id.startsWith("approval:"))).toBe(true)

    const resolveUrl = `${baseUrl}/api/portal/decisions/${encodeURIComponent("channel-approval:PROD-E2E-0001")}/resolve`

    // Missing verified gate headers -> 401
    const unverifiedRes = await fetch(resolveUrl, {
      method: "POST",
      headers: trustedHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ action: "approve" }),
    })
    expect(unverifiedRes.status).toBe(401)

    // Public proxy attempt -> 403
    const publicResolveRes = await fetch(resolveUrl, {
      method: "POST",
      headers: humanGateHeaders("reviewer", {
        "content-type": "application/json",
        "x-naia-user-email": "guest@example.test",
      }),
      body: JSON.stringify({ action: "approve" }),
    })
    expect(publicResolveRes.status).toBe(403)

    // Verified human gate headers -> 200 (must NOT regress to 403)
    const approveRes = await fetch(resolveUrl, {
      method: "POST",
      headers: humanGateHeaders("reviewer", { "content-type": "application/json" }),
      body: JSON.stringify({ action: "approve", code: "PROD-E2E-0001" }),
    })
    expect(approveRes.status).toBe(200)
    const approveBody = (await approveRes.json()) as {
      ok: boolean
      item: { status: string; decisionId: string; actor: string }
    }
    expect(approveBody.ok).toBe(true)
    expect(approveBody.item.status).toBe("approved")
    expect(approveBody.item.decisionId).toBe("PROD-E2E-0001")
    expect(approveBody.item.actor).toBe("reviewer")

    const db = new DatabaseSync(dbPath)
    try {
      const rows = db
        .prepare("SELECT author_id, author_kind, body FROM messages WHERE channel_id = '업무-요청' AND author_kind = 'human'")
        .all() as Array<{ author_id: string; author_kind: string; body: string }>
      expect(rows.some((r) => r.author_id === "reviewer" && r.body === "PROD-E2E-0001")).toBe(true)
    } finally {
      db.close()
    }
  })

  it("3b. messenger message, thread, and attachment routes enforce auth/ownership and complete HTTP roundtrips", async () => {
    // Untrusted/unauthenticated messenger call -> 403
    const unauthChannels = await fetch(`${baseUrl}/api/portal/messenger/channels`)
    expect(unauthChannels.status).toBe(403)

    // Trusted proxy without login gate verification -> 401
    const noGateChannels = await fetch(`${baseUrl}/api/portal/messenger/channels`, {
      headers: trustedHeaders(),
    })
    expect(noGateChannels.status).toBe(401)

    // Create a public channel for E2E message/thread/attachment roundtrip
    const chanRes = await fetch(`${baseUrl}/api/portal/messenger/channels`, {
      method: "POST",
      headers: humanGateHeaders("alice", { "content-type": "application/json" }),
      body: JSON.stringify({ name: "e2e-contract", visibility: "public" }),
    })
    expect(chanRes.status).toBe(201)
    const chan = (await chanRes.json()) as { id: string }
    const chanId = encodeURIComponent(chan.id)

    // Create a channel message
    const msgPost = await fetch(`${baseUrl}/api/portal/messenger/channels/${chanId}/messages`, {
      method: "POST",
      headers: humanGateHeaders("alice", { "content-type": "application/json" }),
      body: JSON.stringify({ body: "Real HTTP E2E message" }),
    })
    expect(msgPost.status).toBe(200)
    const createdMsg = (await msgPost.json()) as { id: string; body: string }
    expect(createdMsg.body).toBe("Real HTTP E2E message")

    const msgList = await fetch(`${baseUrl}/api/portal/messenger/channels/${chanId}/messages`, {
      headers: humanGateHeaders("alice"),
    })
    expect(msgList.status).toBe(200)
    const listed = (await msgList.json()) as { messages: Array<{ id: string; body: string }> }
    expect(listed.messages.some((m) => m.id === createdMsg.id)).toBe(true)

    // Create and read a thread
    const threadPost = await fetch(`${baseUrl}/api/portal/messenger/channels/${chanId}/threads`, {
      method: "POST",
      headers: humanGateHeaders("alice", { "content-type": "application/json" }),
      body: JSON.stringify({ title: "E2E Thread", body: "Thread root body" }),
    })
    expect(threadPost.status).toBe(201)
    const threadData = (await threadPost.json()) as { thread: { id: string; title: string }; message: { id: string } }
    expect(threadData.thread.title).toBe("E2E Thread")

    // Post a reply inside the thread and verify GET /threads/:rootId/messages
    const threadReply = await fetch(`${baseUrl}/api/portal/messenger/channels/${chanId}/messages`, {
      method: "POST",
      headers: humanGateHeaders("alice", { "content-type": "application/json" }),
      body: JSON.stringify({ body: "Thread reply body", thread_root_id: threadData.thread.id }),
    })
    expect(threadReply.status).toBe(200)

    const threadMsgs = await fetch(
      `${baseUrl}/api/portal/messenger/channels/${chanId}/threads/${encodeURIComponent(threadData.thread.id)}/messages`,
      { headers: humanGateHeaders("alice") },
    )
    expect(threadMsgs.status).toBe(200)
    const threadMsgsBody = (await threadMsgs.json()) as {
      root?: { id: string; body: string }
      messages: Array<{ id: string; body: string }>
    }
    expect(threadMsgsBody.root?.body ?? threadMsgsBody.messages[0]?.body).toBe("Thread root body")
    expect(threadMsgsBody.messages.some((m) => m.body === "Thread reply body")).toBe(true)

    // Upload an attachment via multipart/form-data, check ownership 403, then attach to message and download
    const boundary = "----AdkE2eBoundary987654"
    const fileBytes = Buffer.from("hello real fastify attachment\n", "utf8")
    const uploadRes = await fetch(`${baseUrl}/api/portal/messenger/attachments`, {
      method: "POST",
      headers: humanGateHeaders("alice", {
        "content-type": `multipart/form-data; boundary=${boundary}`,
      }),
      body: buildMultipart(boundary, "proof.txt", "text/plain", fileBytes),
    })
    expect(uploadRes.status).toBe(200)
    const uploaded = (await uploadRes.json()) as { id: string; name: string; size: number; url: string }
    expect(uploaded.name).toBe("proof.txt")
    expect(uploaded.size).toBe(fileBytes.length)

    // Another user cannot download unattached upload -> 403
    const otherDownload = await fetch(`${baseUrl}/api/portal/messenger/attachments/${encodeURIComponent(uploaded.id)}`, {
      headers: humanGateHeaders("bob"),
    })
    expect(otherDownload.status).toBe(403)

    // Attach upload to a message by the owner -> 200
    const attachedMsg = await fetch(`${baseUrl}/api/portal/messenger/channels/${chanId}/messages`, {
      method: "POST",
      headers: humanGateHeaders("alice", { "content-type": "application/json" }),
      body: JSON.stringify({ body: "Message with attachment", attachment_ids: [uploaded.id] }),
    })
    expect(attachedMsg.status).toBe(200)

    // Download attached file -> 200 with exact bytes
    const dlRes = await fetch(`${baseUrl}/api/portal/messenger/attachments/${encodeURIComponent(uploaded.id)}`, {
      headers: humanGateHeaders("alice"),
    })
    expect(dlRes.status).toBe(200)
    const dlBytes = Buffer.from(await dlRes.arrayBuffer())
    expect(dlBytes.equals(fileBytes)).toBe(true)
  })

  it("4. NAIA_DOC_NOTES_DIR supports real HTTP POST -> GET roundtrip even when adkRoot is read-only", async () => {
    const customNotesDir = path.join(notesDir, "e2e-roundtrip")
    process.env.NAIA_DOC_NOTES_DIR = customNotesDir
    fs.chmodSync(tempRoot, 0o500)
    try {
      // Untrusted write must fail with 403
      const untrustedPost = await fetch(`${baseUrl}/api/portal/notes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "adk", path: "contract.md", body: "unauthorized" }),
      })
      expect(untrustedPost.status).toBe(403)

      // Trusted POST -> 201
      const createRes = await fetch(`${baseUrl}/api/portal/notes`, {
        method: "POST",
        headers: trustedHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          source: "adk",
          path: "contract.md",
          quote: "Real Fastify E2E.",
          body: "Persisted via NAIA_DOC_NOTES_DIR",
        }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as { note: { id: string; body: string; path: string } }
      expect(created.note.id).toBeTruthy()
      expect(created.note.body).toBe("Persisted via NAIA_DOC_NOTES_DIR")
      expect(fs.existsSync(path.join(customNotesDir, `${created.note.id}.json`))).toBe(true)
      expect(fs.existsSync(path.join(tempRoot, ".agents", "work", "doc-notes"))).toBe(false)

      // Trusted GET single note -> 200
      const getOneRes = await fetch(`${baseUrl}/api/portal/notes/${encodeURIComponent(created.note.id)}`, {
        headers: trustedHeaders(),
      })
      expect(getOneRes.status).toBe(200)
      const fetched = (await getOneRes.json()) as { note: { id: string; body: string; quote: string } }
      expect(fetched.note.id).toBe(created.note.id)
      expect(fetched.note.body).toBe("Persisted via NAIA_DOC_NOTES_DIR")
      expect(fetched.note.quote).toBe("Real Fastify E2E.")

      // Trusted GET notes list -> 200 includes created note
      const listRes = await fetch(`${baseUrl}/api/portal/notes?source=adk&path=contract.md`, {
        headers: trustedHeaders(),
      })
      expect(listRes.status).toBe(200)
      const listed = (await listRes.json()) as { notes: Array<{ id: string }> }
      expect(listed.notes.some((n) => n.id === created.note.id)).toBe(true)
    } finally {
      fs.chmodSync(tempRoot, 0o755)
    }
  })
})
