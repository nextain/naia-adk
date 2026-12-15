import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createServer } from "../src/server.js"
import { createDocSyncService } from "../src/doc-sync.js"

const TEST_SECRET = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
const TRUSTED_HEADERS = {
  host: "localhost:3141",
  "x-naia-proxy-secret": TEST_SECRET,
  "x-naia-peer": "127.0.0.1",
  "x-naia-local": "127.0.0.1",
  "x-naia-origin-ok": "1",
}
const roots: string[] = []
const apps: Array<Awaited<ReturnType<typeof createServer>>> = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adk-doc-sync-"))
  roots.push(root)
  return root
}

async function appFor(docSyncOptions?: { triggerFile?: string; resultFile?: string; pollIntervalMs?: number; timeoutMs?: number; cooldownMs?: number }) {
  const app = await createServer({ root: tempRoot(), port: 3141, host: "127.0.0.1", docSyncOptions })
  ;(app as any).proxySecret = TEST_SECRET
  apps.push(app)
  return app
}

function responseBody(response: { payload: string }) { return JSON.parse(response.payload) }
function wait(ms: number) { return new Promise((resolve) => setTimeout(resolve, ms)) }

describe("POST /api/portal/docs/sync", () => {
  it("returns noop without configuration and disables caching", async () => {
    const app = await appFor()
    const response = await app.inject({ method: "POST", url: "/api/portal/docs/sync", headers: TRUSTED_HEADERS })
    expect(response.statusCode).toBe(200)
    expect(response.headers["cache-control"]).toBe("private, no-store")
    expect(responseBody(response)).toMatchObject({ ok: true, status: "noop", head: null, syncedAt: null, durationMs: 0, cooldownRemainingMs: 0 })
  })

  it("writes a trigger and returns the matching watcher result", async () => {
    const root = tempRoot()
    const triggerFile = path.join(root, "trigger.json")
    const app = await createServer({ root, port: 3141, host: "127.0.0.1", docSyncOptions: { triggerFile, pollIntervalMs: 2, timeoutMs: 500, cooldownMs: 100 } })
    ;(app as any).proxySecret = TEST_SECRET
    apps.push(app)
    const responsePromise = app.inject({ method: "POST", url: "/api/portal/docs/sync", headers: TRUSTED_HEADERS })
    let trigger: { nonce: string } | undefined
    for (let attempt = 0; attempt < 100 && !trigger; attempt++) {
      try { trigger = JSON.parse(fs.readFileSync(triggerFile, "utf8")) } catch {}
      if (!trigger) await wait(2)
    }
    expect(trigger?.nonce).toBeTruthy()
    fs.writeFileSync(`${triggerFile}.result.json`, JSON.stringify({ nonce: trigger!.nonce, ok: true, head: "abc1234", syncedAt: "2026-12-15T00:00:00.000Z" }))
    const response = await responsePromise
    expect(response.statusCode).toBe(200)
    expect(responseBody(response)).toMatchObject({ ok: true, status: "synced", head: "abc1234", syncedAt: "2026-12-15T00:00:00.000Z" })
    expect(fs.statSync(triggerFile).mode & 0o777).toBe(0o644)
  })

  it("coalesces concurrent calls and honors cooldown before triggering again", async () => {
    const root = tempRoot()
    const triggerFile = path.join(root, "trigger.json")
    const service = createDocSyncService({ triggerFile, pollIntervalMs: 2, timeoutMs: 500, cooldownMs: 100 })
    let triggerCount = 0
    const watcher = setInterval(() => {
      try {
        const trigger = JSON.parse(fs.readFileSync(triggerFile, "utf8"))
        if (trigger.nonce && trigger.nonce !== (globalThis as any).__lastDocSyncNonce) {
          ;(globalThis as any).__lastDocSyncNonce = trigger.nonce
          triggerCount++
          fs.writeFileSync(`${triggerFile}.result.json`, JSON.stringify({ nonce: trigger.nonce, ok: true, head: "abc1234" }))
        }
      } catch {}
    }, 2)
    try {
      const results = await Promise.all([service.sync(), service.sync(), service.sync()])
      expect(results.map((result) => result.status)).toEqual(["synced", "synced", "synced"])
      expect(results.map((result) => result.head)).toEqual(["abc1234", "abc1234", "abc1234"])
      expect(triggerCount).toBe(1)
      const cooldown = await service.sync()
      expect(cooldown).toMatchObject({ ok: true, status: "cooldown", head: "abc1234" })
      expect(cooldown.cooldownRemainingMs).toBeGreaterThan(0)
      expect(triggerCount).toBe(1)
      await wait(110)
      const fresh = service.sync()
      for (let attempt = 0; attempt < 100 && triggerCount < 2; attempt++) await wait(2)
      expect((await fresh).status).toBe("synced")
      expect(triggerCount).toBe(2)
    } finally {
      clearInterval(watcher)
      delete (globalThis as any).__lastDocSyncNonce
    }
  })

  it("ignores stale results and permits retries after watcher errors and timeouts", async () => {
    const root = tempRoot()
    const triggerFile = path.join(root, "trigger.json")
    fs.writeFileSync(`${triggerFile}.result.json`, JSON.stringify({ nonce: "old-nonce", ok: true, head: "stale" }))
    const service = createDocSyncService({ triggerFile, pollIntervalMs: 2, timeoutMs: 500, cooldownMs: 1000 })
    const first = service.sync()
    let trigger: { nonce: string } | undefined
    for (let attempt = 0; attempt < 100 && !trigger; attempt++) {
      try { trigger = JSON.parse(fs.readFileSync(triggerFile, "utf8")) } catch {}
      if (!trigger) await wait(2)
    }
    expect(trigger?.nonce).not.toBe("old-nonce")
    fs.writeFileSync(`${triggerFile}.result.json`, JSON.stringify({ nonce: trigger!.nonce, ok: false, error: "git fetch failed" }))
    expect(await first).toMatchObject({ ok: false, status: "error", error: "git fetch failed" })
    const second = service.sync()
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const latest = JSON.parse(fs.readFileSync(triggerFile, "utf8"))
        if (latest.nonce !== trigger!.nonce) {
          fs.writeFileSync(`${triggerFile}.result.json`, JSON.stringify({ nonce: latest.nonce, ok: true, head: "retry" }))
          break
        }
      } catch {}
      await wait(2)
    }
    expect(await second).toMatchObject({ ok: true, status: "synced", head: "retry" })

    const timeoutService = createDocSyncService({ triggerFile: path.join(root, "timeout.json"), timeoutMs: 500, pollIntervalMs: 2, cooldownMs: 1000 })
    expect(await timeoutService.sync()).toMatchObject({ ok: false, status: "timeout", error: "Docs sync timed out" })
    const retry = timeoutService.sync()
    let timedTrigger: { nonce: string } | undefined
    let previousNonce: string | undefined
    try { previousNonce = JSON.parse(fs.readFileSync(path.join(root, "timeout.json"), "utf8")).nonce } catch {}
    for (let attempt = 0; attempt < 100; attempt++) {
      try { timedTrigger = JSON.parse(fs.readFileSync(path.join(root, "timeout.json"), "utf8")) } catch {}
      if (timedTrigger?.nonce && timedTrigger.nonce !== previousNonce) break
      await wait(2)
    }
    fs.writeFileSync(path.join(root, "timeout.json.result.json"), JSON.stringify({ nonce: timedTrigger!.nonce, ok: true, head: "after-timeout" }))
    expect(await retry).toMatchObject({ ok: true, status: "synced", head: "after-timeout" })
  })

  it("rejects symlinked trigger and result paths", async () => {
    const root = tempRoot()
    const external = path.join(root, "external.json")
    fs.writeFileSync(external, "untouched")
    const triggerLink = path.join(root, "trigger-link.json")
    fs.symlinkSync(external, triggerLink)
    const triggerApp = await appFor({ triggerFile: triggerLink })
    const triggerResponse = await triggerApp.inject({ method: "POST", url: "/api/portal/docs/sync", headers: TRUSTED_HEADERS })
    expect(triggerResponse.statusCode).toBe(502)
    expect(fs.readFileSync(external, "utf8")).toBe("untouched")

    const triggerFile = path.join(root, "normal-trigger.json")
    const resultLink = `${triggerFile}.result.json`
    fs.symlinkSync(external, resultLink)
    const resultApp = await appFor({ triggerFile, timeoutMs: 500, pollIntervalMs: 2 })
    const resultResponse = await resultApp.inject({ method: "POST", url: "/api/portal/docs/sync", headers: TRUSTED_HEADERS })
    expect(resultResponse.statusCode).toBe(502)
    expect(fs.readFileSync(external, "utf8")).toBe("untouched")
  })

  it("rejects untrusted, bad-origin, and public-proxy requests while accepting a bodyless trusted POST", async () => {
    const app = await appFor()
    const untrusted = await app.inject({ method: "POST", url: "/api/portal/docs/sync", headers: { host: "localhost:3141" } })
    expect(untrusted.statusCode).toBe(403)
    const badOrigin = await app.inject({ method: "POST", url: "/api/portal/docs/sync", headers: { ...TRUSTED_HEADERS, "x-naia-origin-ok": "0" } })
    expect(badOrigin.statusCode).toBe(403)
    const publicProxy = await app.inject({ method: "POST", url: "/api/portal/docs/sync", headers: { ...TRUSTED_HEADERS, "x-naia-user-email": "person@example.test" } })
    expect(publicProxy.statusCode).toBe(403)
    const bodyless = await app.inject({ method: "POST", url: "/api/portal/docs/sync", headers: TRUSTED_HEADERS })
    expect(bodyless.statusCode).toBe(200)
    expect(responseBody(bodyless).status).toBe("noop")
  })
})
