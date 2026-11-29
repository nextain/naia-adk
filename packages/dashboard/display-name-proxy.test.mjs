import { describe, it } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequestHandler, clearProxySecretCache } from "./server.mjs"

const EP = "/api/workspace/settings/display-name"

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler)
    s.listen(0, "127.0.0.1", () => resolve(s))
  })
}
function call(port, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, (res) => {
      let d = ""
      res.on("data", (c) => (d += c))
      res.on("end", () => resolve({ status: res.statusCode, body: d }))
    })
    r.on("error", reject)
    if (body) r.write(body)
    r.end()
  })
}

describe("dashboard server forwards display-name PATCH to API", () => {
  it("PATCH is proxied with proxy-secret and origin-ok; other methods/paths are not", async () => {
    const seen = []
    const api = await listen((req, res) => {
      let b = ""
      req.on("data", (c) => (b += c))
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: b })
        res.setHeader("content-type", "application/json")
        res.end(JSON.stringify({ workspaceDisplayName: "X", displayNameSource: "adk-json" }))
      })
    })
    const apiPort = api.address().port
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dn-"))
    const prevX = process.env.XDG_RUNTIME_DIR
    const prevP = process.env.NAIA_API_PORT
    process.env.XDG_RUNTIME_DIR = dir
    process.env.NAIA_API_PORT = String(apiPort)
    fs.mkdirSync(path.join(dir, "naia-adk"), { recursive: true })
    fs.writeFileSync(path.join(dir, "naia-adk", `portal-proxy-secret-${apiPort}`), "sek")
    clearProxySecretCache()
    const nextCalls = []
    const dash = await listen(createRequestHandler((req, res) => {
      nextCalls.push(req.url)
      res.statusCode = 200
      res.end("next")
    }))
    const dp = dash.address().port
    try {
      const host = `localhost:${dp}`
      const r = await call(dp, "PATCH", EP, JSON.stringify({ displayName: "X" }), {
        host, origin: `http://${host}`, "content-type": "application/json", "x-naia-origin-ok": "1",
      })
      assert.equal(r.status, 200)
      assert.equal(seen.length, 1)
      assert.equal(seen[0].method, "PATCH")
      assert.equal(seen[0].url, EP)
      assert.equal(seen[0].headers["x-naia-proxy-secret"], "sek")
      assert.equal(seen[0].headers["x-naia-origin-ok"], "1")
      assert.equal(seen[0].body, JSON.stringify({ displayName: "X" }))
      assert.equal(nextCalls.length, 0)

      // cross-origin: origin-ok must not be set
      await call(dp, "PATCH", EP, "{}", { host, origin: "http://evil.example", "content-type": "application/json" })
      assert.equal(seen[1].headers["x-naia-origin-ok"], undefined)

      // not a generic /api/workspace proxy: other methods/paths fall to Next
      const g = await call(dp, "GET", "/api/workspace/settings", null, { host })
      assert.equal(seen.length, 2, "only PATCH display-name is forwarded")
      assert.equal(g.body, "next")
      const g2 = await call(dp, "GET", EP, null, { host })
      assert.equal(g2.status, 405)
      assert.equal(seen.length, 2)
      const g3 = await call(dp, "PATCH", "/api/workspace/files", "{}", { host })
      assert.equal(g3.body, "next")
    } finally {
      dash.close(); api.close()
      if (prevX === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = prevX
      if (prevP === undefined) delete process.env.NAIA_API_PORT; else process.env.NAIA_API_PORT = prevP
      clearProxySecretCache()
    }
  })
})
