import { describe, it, expect, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createServer } from "../src/server.js"

// P2-1 delete-first proof: every removed /api/portal/notes route returns 404
// (removed cleanly; Fastify default 404). Publish review behavior is covered by
// the decisions drawer and publish approval tests.
describe("Portal notes routes removed (P2-1)", () => {
  const TEST_SECRET = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
  let tempRoot: string
  let app: Awaited<ReturnType<typeof createServer>>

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

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-notes-removed-"))
    fs.mkdirSync(path.join(tempRoot, "docs"), { recursive: true })
    fs.writeFileSync(path.join(tempRoot, "docs", "plan.md"), "# 계획 문서\n", "utf-8")
    app = await createServer({ root: tempRoot, port: 3141, host: "127.0.0.1" })
    ;(app as any).proxySecret = TEST_SECRET
  })

  afterAll(async () => {
    await app.close()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it("GET /notes (list) returns 404", async () => {
    const res = await app.inject({ method: "GET", url: "/api/portal/notes", headers: READ_HEADERS })
    expect(res.statusCode).toBe(404)
  })

  it("GET /notes/counts returns 404", async () => {
    const res = await app.inject({ method: "GET", url: "/api/portal/notes/counts", headers: READ_HEADERS })
    expect(res.statusCode).toBe(404)
  })

  it("GET /notes/:id returns 404", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/portal/notes/20261127-120000-abcdef",
      headers: READ_HEADERS,
    })
    expect(res.statusCode).toBe(404)
  })

  it("POST /notes returns 404 and writes no note file", async () => {
    const before = fs.existsSync(path.join(tempRoot, ".agents", "work", "doc-notes"))
    const res = await app.inject({
      method: "POST",
      url: "/api/portal/notes",
      headers: WRITE_HEADERS,
      payload: JSON.stringify({ source: "adk", path: "plan.md", body: "삭제된 라우트" }),
    })
    expect(res.statusCode).toBe(404)
    expect(fs.existsSync(path.join(tempRoot, ".agents", "work", "doc-notes"))).toBe(before)
  })

  it("PATCH /notes/:id returns 404", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: "/api/portal/notes/20261127-120000-abcdef",
      headers: WRITE_HEADERS,
      payload: JSON.stringify({ reply: "답변" }),
    })
    expect(res.statusCode).toBe(404)
  })

  it("DELETE /notes/:id returns 404", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/portal/notes/20261127-120000-abcdef",
      headers: READ_HEADERS,
    })
    expect(res.statusCode).toBe(404)
  })
})
