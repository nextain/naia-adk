import { describe, it } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { parseAllowedShellOrigins, buildFrameHeaders, isAllowedShellOrigin } from "./frame-policy.mjs"
import { createRequestHandler } from "./server.mjs"
import { classifyPublicPath } from "./public-access.mjs"

describe("frame-policy (NAIA Shell embed CSP & X-Frame-Options)", () => {
  it("defaults to SAMEORIGIN + frame-ancestors 'self' when NAIA_SHELL_ALLOWED_ORIGINS is unset", () => {
    assert.deepEqual(parseAllowedShellOrigins({}), [])
    const hdrs = buildFrameHeaders({})
    assert.equal(hdrs.cspFrameAncestors, "frame-ancestors 'self'")
    assert.equal(hdrs.xFrameOptions, "SAMEORIGIN")
    assert.deepEqual(hdrs.allowedOrigins, [])
  })

  it("parses valid https and loopback http origins and rejects wildcards, paths, non-loopback http, and injection tokens", () => {
    const origins = parseAllowedShellOrigins({
      NAIA_SHELL_ALLOWED_ORIGINS: [
        "https://shell.naia.land",
        "https://shell.naia.land/",
        "http://localhost:4173",
        "http://127.0.0.1:8080",
        "http://[::1]:3000",
        "http://evil.example.com",
        "https://*.naia.land",
        "https://shell.naia.land/path",
        "https://user:pass@shell.naia.land",
        "https://ok.example.com; script-src 'unsafe-inline'",
        "javascript:alert(1)",
      ].join(", "),
    })
    assert.deepEqual(origins, [
      "https://shell.naia.land",
      "http://localhost:4173",
      "http://127.0.0.1:8080",
      "http://[::1]:3000",
    ])

    const hdrs = buildFrameHeaders({
      NAIA_SHELL_ALLOWED_ORIGINS: "https://shell.naia.land, http://localhost:4173",
    })
    assert.equal(hdrs.cspFrameAncestors, "frame-ancestors 'self' https://shell.naia.land http://localhost:4173")
    assert.equal(hdrs.xFrameOptions, null)
    assert.equal(isAllowedShellOrigin("https://shell.naia.land", { NAIA_SHELL_ALLOWED_ORIGINS: "https://shell.naia.land" }), true)
    assert.equal(isAllowedShellOrigin("https://evil.example.com", { NAIA_SHELL_ALLOWED_ORIGINS: "https://shell.naia.land" }), false)
  })

  it("hard-locks SAMEORIGIN in NAIA_DASHBOARD_PUBLIC=1 or forceSameOrigin=true even when NAIA_SHELL_ALLOWED_ORIGINS is set", () => {
    const env = {
      NAIA_DASHBOARD_PUBLIC: "1",
      NAIA_SHELL_ALLOWED_ORIGINS: "https://shell.naia.land",
    }
    const pubHdrs = buildFrameHeaders(env)
    assert.equal(pubHdrs.cspFrameAncestors, "frame-ancestors 'self'")
    assert.equal(pubHdrs.xFrameOptions, "SAMEORIGIN")
    assert.deepEqual(pubHdrs.allowedOrigins, [])
    assert.equal(isAllowedShellOrigin("https://shell.naia.land", env), false)

    const forced = buildFrameHeaders({ NAIA_SHELL_ALLOWED_ORIGINS: "https://shell.naia.land" }, { forceSameOrigin: true })
    assert.equal(forced.cspFrameAncestors, "frame-ancestors 'self'")
    assert.equal(forced.xFrameOptions, "SAMEORIGIN")
    assert.deepEqual(forced.allowedOrigins, [])
  })

  it("serves GET /api/portal/shell-manifest with SSOT manifest, allowed origin CORS only, and dynamic frame-ancestors", async () => {
    const api = http.createServer((_req, res) => {
      res.setHeader("x-frame-options", "DENY")
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise((r) => api.listen(0, "127.0.0.1", r))
    const apiPort = api.address().port
    const env = {
      NAIA_API_PORT: String(apiPort),
      NAIA_SHELL_ALLOWED_ORIGINS: "https://shell.naia.land, http://localhost:4173",
    }
    const handler = createRequestHandler(
      async (_req, res) => {
        res.statusCode = 200
        res.setHeader("content-type", "text/html; charset=utf-8")
        res.end("<html><body>shell</body></html>")
      },
      () => "proxy",
      env,
    )
    const dash = http.createServer(handler)
    await new Promise((r) => dash.listen(0, "127.0.0.1", r))
    const dashPort = dash.address().port
    try {
      // 1. Allowed origin gets exact CORS header + SSOT manifest + dynamic CSP without X-Frame-Options
      const okRes = await fetch(`http://127.0.0.1:${dashPort}/api/portal/shell-manifest`, {
        headers: { origin: "https://shell.naia.land" },
      })
      assert.equal(okRes.status, 200)
      assert.equal(okRes.headers.get("access-control-allow-origin"), "https://shell.naia.land")
      assert.equal(
        okRes.headers.get("content-security-policy"),
        "frame-ancestors 'self' https://shell.naia.land http://localhost:4173",
      )
      assert.equal(okRes.headers.get("x-frame-options"), null)
      const body = await okRes.json()
      assert.equal(body.id, "land.naia.team")
      assert.equal(body.entry, "/shell/team")
      assert.equal(body.onboarding, "/team/new")
      assert.deepEqual(body.allowed_shell_origins, ["https://shell.naia.land", "http://localhost:4173"])

      // 2. Disallowed origin gets NO access-control-allow-origin header
      const badOriginRes = await fetch(`http://127.0.0.1:${dashPort}/api/portal/shell-manifest`, {
        headers: { origin: "https://evil.example.com" },
      })
      assert.equal(badOriginRes.status, 200)
      assert.equal(badOriginRes.headers.get("access-control-allow-origin"), null)

      // 3. POST rejected with 405
      const postRes = await fetch(`http://127.0.0.1:${dashPort}/api/portal/shell-manifest`, { method: "POST" })
      assert.equal(postRes.status, 405)

      // 4. Proxied API response strips upstream X-Frame-Options and emits dynamic frame-ancestors
      const proxyRes = await fetch(`http://127.0.0.1:${dashPort}/api/portal`)
      assert.equal(proxyRes.status, 200)
      assert.equal(proxyRes.headers.get("x-frame-options"), null)
      assert.equal(
        proxyRes.headers.get("content-security-policy"),
        "frame-ancestors 'self' https://shell.naia.land http://localhost:4173",
      )

      // 5. Next.js page route (/shell/team) emits dynamic frame-ancestors and omits X-Frame-Options
      const pageRes = await fetch(`http://127.0.0.1:${dashPort}/shell/team`)
      assert.equal(pageRes.status, 200)
      assert.equal(pageRes.headers.get("x-frame-options"), null)
      assert.equal(
        pageRes.headers.get("content-security-policy"),
        "frame-ancestors 'self' https://shell.naia.land http://localhost:4173",
      )

      // 6. Public mode blocks /api/portal/shell-manifest directly at classifier boundary (incl. percent-encoded aliases)
      assert.equal(classifyPublicPath("/api/portal/shell-manifest"), null)
      assert.equal(classifyPublicPath("/api/portal/shell-manifest/extra"), null)
      assert.equal(classifyPublicPath("/api/portal/%73hell-manifest"), null)
      assert.equal(classifyPublicPath("/api/portal/shell%2dmanifest"), null)
    } finally {
      dash.close()
      api.close()
    }
  })
})
