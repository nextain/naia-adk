import { describe, it, expect, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { createServer } from "../src/server.js"

// 문서 판 확인용 HEAD /api/portal/doc — GET 과 동일한 검사·머리글 계약.
// DESIGN-v2 §2: 동일 순서 검사, Cache-Control: private, no-store,
// X-Doc-Sha256 + ETag 동등, 304 없음, 실패 시 머리글 누출 없음.

const TEST_SECRET = "headparheadparheadparheadparheadparheadparheadpar12"
const READ_HEADERS = {
  host: "localhost:3141",
  "x-naia-proxy-secret": TEST_SECRET,
  "x-naia-peer": "127.0.0.1",
  "x-naia-local": "127.0.0.1",
}

describe("HEAD /api/portal/doc version contract (doc-reload)", () => {
  let tempRoot: string
  let overlayFile: string
  let app: Awaited<ReturnType<typeof createServer>>
  let prevOverlayEnv: string | undefined

  const GIT_BODY = "# 안내문\n판 확인용 본문\n"
  const OVERLAY_BODY = "# 안내문\n바뀐 판 본문\n"

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-doc-head-"))
    overlayFile = path.join(tempRoot, "overlay.sqlite")
    fs.mkdirSync(path.join(tempRoot, "docs"), { recursive: true })
    fs.writeFileSync(path.join(tempRoot, "docs", "guide.md"), GIT_BODY, "utf-8")
    fs.writeFileSync(path.join(tempRoot, "docs", "empty.md"), "", "utf-8")
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "adk-doc-head-out-"))
    fs.writeFileSync(path.join(outside, "secret.md"), "# 밖의 비밀\n")
    fs.symlinkSync(path.join(outside, "secret.md"), path.join(tempRoot, "docs", "escape.md"))

    prevOverlayEnv = process.env.NAIA_AX_DOC_STORE
    process.env.NAIA_AX_DOC_STORE = overlayFile
    app = await createServer({ root: tempRoot, port: 3141, host: "127.0.0.1" })
    ;(app as any).proxySecret = TEST_SECRET
  })

  afterAll(async () => {
    await app.close()
    if (prevOverlayEnv === undefined) delete process.env.NAIA_AX_DOC_STORE
    else process.env.NAIA_AX_DOC_STORE = prevOverlayEnv
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  const getDoc = (docPath: string, headers = READ_HEADERS, extraHeaders: Record<string, string> = {}) =>
    app.inject({
      method: "GET",
      url: `/api/portal/doc?source=adk&path=${encodeURIComponent(docPath)}`,
      headers: { ...headers, ...extraHeaders },
    })

  const headDoc = (docPath: string, headers = READ_HEADERS, extraHeaders: Record<string, string> = {}) =>
    app.inject({
      method: "HEAD",
      url: `/api/portal/doc?source=adk&path=${encodeURIComponent(docPath)}`,
      headers: { ...headers, ...extraHeaders },
    })

  it("GET 성공 응답에 Cache-Control: private, no-store 를 붙인다", async () => {
    const res = await getDoc("guide.md")
    expect(res.statusCode).toBe(200)
    expect(res.headers["cache-control"]).toBe("private, no-store")
  })

  it("HEAD 는 200·빈 본문으로 GET 과 동일한 판 머리글을 돌려준다 (git)", async () => {
    const get = await getDoc("guide.md")
    const head = await headDoc("guide.md")
    expect(head.statusCode).toBe(200)
    expect(head.body).toBe("")
    expect(head.headers["cache-control"]).toBe("private, no-store")
    expect(head.headers["x-content-type-options"]).toBe("nosniff")
    expect(head.headers["etag"]).toBe(get.headers["etag"])
    expect(head.headers["x-doc-sha256"]).toBe(get.headers["x-doc-sha256"])
    expect(head.headers["x-doc-source"]).toBe("git")
    const expected = crypto.createHash("sha256").update(GIT_BODY, "utf-8").digest("hex")
    expect(head.headers["x-doc-sha256"]).toBe(expected)
    expect(head.headers["etag"]).toBe(`"${expected}"`)
  })

  it("빈 오버레이 문서도 유효한 판 머리글을 가진다", async () => {
    const head = await headDoc("empty.md")
    expect(head.statusCode).toBe(200)
    expect(head.body).toBe("")
    const expected = crypto.createHash("sha256").update("", "utf-8").digest("hex")
    expect(head.headers["x-doc-sha256"]).toBe(expected)
  })

  it("오버레이 판도 GET·HEAD 머리글이 같고 바뀌면 바로 바뀐다", async () => {
    const gitHash = crypto.createHash("sha256").update(GIT_BODY, "utf-8").digest("hex")
    const put = await app.inject({
      method: "PUT",
      url: "/api/portal/doc?source=adk&path=guide.md",
      headers: { ...READ_HEADERS, "x-naia-origin-ok": "1", "content-type": "application/json" },
      payload: JSON.stringify({ content: OVERLAY_BODY, baseHash: gitHash }),
    })
    expect(put.statusCode).toBe(200)
    const get = await getDoc("guide.md")
    const head = await headDoc("guide.md")
    expect(get.headers["x-doc-source"]).toBe("overlay")
    expect(head.headers["x-doc-source"]).toBe("overlay")
    expect(head.headers["cache-control"]).toBe("private, no-store")
    expect(head.headers["etag"]).toBe(get.headers["etag"])
    expect(head.headers["x-doc-sha256"]).toBe(get.headers["x-doc-sha256"])
    expect(head.headers["x-overlay-updated-at"]).toBe(get.headers["x-overlay-updated-at"])
    expect(head.body).toBe("")
    const expected = crypto.createHash("sha256").update(OVERLAY_BODY, "utf-8").digest("hex")
    expect(head.headers["x-doc-sha256"]).toBe(expected)
  })

  it("If-None-Match 를 보내도 304 없이 200 + 전체 판 머리글을 돌려준다", async () => {
    const first = await getDoc("guide.md")
    const etag = first.headers["etag"] as string
    const fresh = await getDoc("guide.md", READ_HEADERS, { "if-none-match": etag })
    expect(fresh.statusCode).toBe(200)
    expect(fresh.headers["x-doc-sha256"]).toBe(first.headers["x-doc-sha256"])
    const headFresh = await headDoc("guide.md", READ_HEADERS, { "if-none-match": etag })
    expect(headFresh.statusCode).toBe(200)
    expect(headFresh.headers["x-doc-sha256"]).toBe(first.headers["x-doc-sha256"])
  })

  it("빠진 source/path·숨김 경로·비md·탈출 링크는 ETag/X-Doc-Sha256 없이 막는다", async () => {
    const cases: Array<{ method: "GET" | "HEAD"; url: string; status: number }> = [
      { method: "GET", url: "/api/portal/doc?source=adk", status: 404 },
      { method: "HEAD", url: "/api/portal/doc?source=adk", status: 404 },
      { method: "GET", url: "/api/portal/doc?source=adk&path=.hidden.md", status: 404 },
      { method: "HEAD", url: "/api/portal/doc?source=adk&path=.hidden.md", status: 404 },
      { method: "GET", url: "/api/portal/doc?source=adk&path=guide.txt", status: 404 },
      { method: "HEAD", url: "/api/portal/doc?source=adk&path=guide.txt", status: 404 },
      { method: "GET", url: "/api/portal/doc?source=adk&path=..%2Fsecret.md", status: 404 },
      { method: "HEAD", url: "/api/portal/doc?source=adk&path=..%2Fsecret.md", status: 404 },
      { method: "GET", url: "/api/portal/doc?source=adk&path=escape.md", status: 404 },
      { method: "HEAD", url: "/api/portal/doc?source=adk&path=escape.md", status: 404 },
    ]
    for (const c of cases) {
      const res = await app.inject({ method: c.method, url: c.url, headers: READ_HEADERS })
      expect(res.statusCode).toBe(c.status)
      expect(res.headers["etag"]).toBeUndefined()
      expect(res.headers["x-doc-sha256"]).toBeUndefined()
      expect(res.headers["x-doc-source"]).toBeUndefined()
      expect(res.headers["x-overlay-updated-at"]).toBeUndefined()
    }
  })

  it("없는 출처·없는 문서는 판 머리글 없이 404 다", async () => {
    for (const p of ["missing.md", "no/such.md"]) {
      const head = await headDoc(p)
      expect(head.statusCode).toBe(404)
      expect(head.headers["etag"]).toBeUndefined()
      expect(head.headers["x-doc-sha256"]).toBeUndefined()
    }
    const noSource = await app.inject({ method: "HEAD", url: "/api/portal/doc?path=guide.md", headers: READ_HEADERS })
    expect(noSource.statusCode).toBe(404)
    expect(noSource.headers["x-doc-sha256"]).toBeUndefined()
  })
})
