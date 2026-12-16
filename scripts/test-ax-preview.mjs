import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
import { fileURLToPath } from "node:url"
import { bundleLocalAssets } from "./ax-preview.mjs"

const CLI = fileURLToPath(new URL("./ax-preview.mjs", import.meta.url))

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

// 1x1 PNG (투명) — 가장 작은 유효 PNG
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
)

describe("bundleLocalAssets", () => {
  it("로컬 PNG·CSS 를 인라인하고 https·data 는 그대로 둔다", () => {
    const dir = tmpDir("ax-preview-bundle-")
    try {
      fs.writeFileSync(path.join(dir, "pic.png"), PNG_1X1)
      fs.writeFileSync(
        path.join(dir, "a.css"),
        "p { color: red; background: url(bg.png); }",
      )
      fs.writeFileSync(path.join(dir, "bg.png"), PNG_1X1)
      const html =
        '<html><head><link rel="stylesheet" href="a.css"></head><body>' +
        '<img src="pic.png"><img src="https://example.com/x.png"><img src="data:image/png;base64,AAA">' +
        "</body></html>"
      const out = bundleLocalAssets(html, dir)
      assert.ok(out.includes("<style>"), "CSS가 <style>로 인라인되어야 함")
      assert.ok(out.includes("color: red"), "CSS 본문이 유지되어야 함")
      assert.ok(!out.includes('href="a.css"'), "원본 link 태그가 사라져야 함")
      assert.ok(out.includes("data:image/png;base64,"), "PNG가 data URI로 바뀌어야 함")
      assert.ok(out.includes('src="https://example.com/x.png"'), "https는 그대로")
      assert.ok(out.includes('src="data:image/png;base64,AAA"'), "data URI는 그대로")
      assert.ok(out.includes("url(data:image/png;base64,"), "CSS 안 url()도 인라인")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("../ 탈출과 없는 파일은 거절한다", () => {
    const dir = tmpDir("ax-preview-escape-")
    try {
      assert.throws(
        () => bundleLocalAssets('<img src="../secret.png">', dir),
        /escapes/,
      )
      assert.throws(
        () => bundleLocalAssets('<img src="missing.png">', dir),
        /not found/i,
      )
      assert.throws(
        () => bundleLocalAssets('<link rel="stylesheet" href="../x.css">', dir),
        /escapes/,
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("ax-preview CLI publish/list/delete round-trip", () => {
  async function withMockApi() {
    const store = new Map()
    const server = http.createServer((req, res) => {
      const send = (status, body) => {
        res.statusCode = status
        res.setHeader("content-type", "application/json; charset=utf-8")
        res.end(JSON.stringify(body))
      }
      if (req.headers["x-ax-agent-token"] !== "test-token") {
        send(401, { error: "Unauthorized" })
        return
      }
      const url = new URL(req.url, "http://127.0.0.1")
      if (req.method === "POST" && url.pathname === "/api/portal/previews") {
        let data = ""
        req.on("data", (c) => (data += c))
        req.on("end", () => {
          const body = JSON.parse(data)
          const html = body.html
          const meta = {
            slug: body.slug,
            title: body.title || body.slug,
            author: "agent:test",
            bytes: Buffer.byteLength(html, "utf8"),
            updatedAt: new Date().toISOString(),
          }
          store.set(body.slug, { meta, html })
          send(200, { ok: true, ...meta, path: `/preview/${body.slug}`, url: `http://127.0.0.1:${server.address().port}/preview/${body.slug}` })
        })
        return
      }
      if (req.method === "GET" && url.pathname === "/api/portal/previews") {
        send(200, { ok: true, previews: [...store.values()].map((v) => v.meta) })
        return
      }
      const m = /^\/api\/portal\/previews\/([A-Za-z0-9-]+)$/.exec(url.pathname)
      if (m) {
        const entry = store.get(m[1])
        if (req.method === "GET") {
          if (!entry) return send(404, { error: "Not found" })
          res.statusCode = 200
          res.setHeader("content-type", "text/html; charset=utf-8")
          res.end(entry.html)
          return
        }
        if (req.method === "DELETE") {
          if (!entry) return send(404, { error: "Not found" })
          store.delete(m[1])
          send(200, { ok: true, deleted: m[1] })
          return
        }
      }
      send(404, { error: "Not found" })
    })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    return { server, port: server.address().port, store }
  }

  it("publish → list → delete 가 목 서버와 왕복한다", async () => {
    const { server, port } = await withMockApi()
    const dir = tmpDir("ax-preview-cli-")
    try {
      const htmlFile = path.join(dir, "deck.html")
      fs.writeFileSync(htmlFile, "<html><body><p>검수용</p></body></html>")
      const env = { ...process.env, AX_AGENT_TOKEN: "test-token", AX_API_BASE: `http://127.0.0.1:${port}` }
      const { stdout: pub } = await execFileAsync("node", [CLI, "publish", "cli-deck", htmlFile, "--title", "검수 덱"], { env, encoding: "utf8" })
      assert.ok(pub.includes("/preview/cli-deck"), `publish 출력에 URL이 있어야 함: ${pub}`)
      assert.ok(pub.includes("bytes"), `publish 출력에 바이트가 있어야 함: ${pub}`)

      const { stdout: listed } = await execFileAsync("node", [CLI, "list"], { env, encoding: "utf8" })
      assert.ok(listed.includes("cli-deck"), `list에 슬러그가 있어야 함: ${listed}`)

      const { stdout: deleted } = await execFileAsync("node", [CLI, "delete", "cli-deck"], { env, encoding: "utf8" })
      assert.ok(deleted.includes("cli-deck"), `delete 확인에 슬러그가 있어야 함: ${deleted}`)

      const { stdout: listed2 } = await execFileAsync("node", [CLI, "list"], { env, encoding: "utf8" })
      assert.ok(!listed2.includes("cli-deck"), "삭제 후 list에 없어야 함")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      await new Promise((r) => server.close(r))
    }
  })

  it("잘못된 슬러그는 실패한다", async () => {
    const { server, port } = await withMockApi()
    try {
      const env = { ...process.env, AX_AGENT_TOKEN: "test-token", AX_API_BASE: `http://127.0.0.1:${port}` }
      await assert.rejects(() => execFileAsync("node", [CLI, "publish", "Bad_Slug", CLI], { env, encoding: "utf8" }), (err) => typeof err?.code === "number" && err.code !== 0)
    } finally {
      await new Promise((r) => server.close(r))
    }
  })
})
