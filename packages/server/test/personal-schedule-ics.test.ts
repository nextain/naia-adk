import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createServer } from "../src/server.js"

const secret = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
const baseHeaders = { host: "localhost:3141", "x-naia-proxy-secret": secret, "x-naia-peer": "127.0.0.1", "x-naia-local": "127.0.0.1", "x-naia-origin-ok": "1" }
const humanHeaders = { ...baseHeaders, "content-type": "application/json", "x-naia-gate-verified": "1", "x-ax-account-key": "reader" }
const apps: Array<Awaited<ReturnType<typeof createServer>>> = []
const roots: string[] = []
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ics-server-test-")); roots.push(root)
  const scheduleDir = path.join(root, "personal"); fs.mkdirSync(scheduleDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(scheduleDir, "reader.yaml"), `user: reader\nitems:\n  - id: event-1\n    title: Calendar review\n    start: "2026-12-15 09:30"\n    end: "2026-12-15 10:30"\n    allDay: false\n    memo: Check the draft\n`)
  const app = await createServer({ root, port: 3141, host: "127.0.0.1", personalScheduleDir: scheduleDir }); (app as any).proxySecret = secret; apps.push(app)
  return { app }
}

describe("personal schedule iCalendar feed", () => {
  it("requires a trusted verified human and denies public proxy token management", async () => {
    const { app } = await setup()
    expect((await app.inject({ method: "POST", url: "/api/portal/schedule/personal/ics-token", headers: baseHeaders, payload: {} })).statusCode).toBe(401)
    expect((await app.inject({ method: "POST", url: "/api/portal/schedule/personal/ics-token", headers: { ...humanHeaders, "x-naia-origin-ok": "0" }, payload: {} })).statusCode).toBe(403)
    expect((await app.inject({ method: "POST", url: "/api/portal/schedule/personal/ics-token", headers: { ...humanHeaders, "x-naia-user-email": "user@example.test" }, payload: {} })).statusCode).toBe(403)
    const issued = await app.inject({ method: "POST", url: "/api/portal/schedule/personal/ics-token", headers: humanHeaders, payload: {} })
    expect(issued.statusCode).toBe(200)
    expect(JSON.parse(issued.body)).toMatchObject({ ok: true, user: "reader" })
  })

  it("serves private VCALENDAR content and revokes access without leaking tokens or paths", async () => {
    const { app } = await setup()
    const issued = await app.inject({ method: "POST", url: "/api/portal/schedule/personal/ics-token", headers: humanHeaders, payload: {} })
    const token = JSON.parse(issued.body).token as string
    const feed = await app.inject({ method: "GET", url: `/api/portal/schedule/personal/ics?token=${token}`, headers: { host: "localhost:3141" } })
    expect(feed.statusCode).toBe(200)
    expect(feed.headers["content-type"]).toBe("text/calendar; charset=utf-8")
    expect(feed.headers["cache-control"]).toBe("private, no-store")
    expect(feed.headers["x-content-type-options"]).toBe("nosniff")
    expect(feed.body).toContain("BEGIN:VCALENDAR")
    expect(feed.body).toContain("SUMMARY:Calendar review")
    expect(feed.body).toContain("DTSTART;TZID=Asia/Seoul:20261215T093000")
    for (const url of ["/api/portal/schedule/personal/ics", "/api/portal/schedule/personal/ics?token=bad"]) {
      const rejected = await app.inject({ method: "GET", url, headers: { host: "localhost:3141" } })
      expect(rejected.statusCode).toBe(401)
      expect(rejected.body).not.toContain(token)
      expect(rejected.body).not.toContain("personal")
    }
    const rotated = await app.inject({ method: "POST", url: "/api/portal/schedule/personal/ics-token", headers: humanHeaders, payload: {} })
    expect((await app.inject({ method: "GET", url: `/api/portal/schedule/personal/ics?token=${token}`, headers: { host: "localhost:3141" } })).statusCode).toBe(401)
    const currentToken = JSON.parse(rotated.body).token as string
    const deleted = await app.inject({ method: "DELETE", url: "/api/portal/schedule/personal/ics-token", headers: humanHeaders, payload: {} })
    expect(JSON.parse(deleted.body)).toMatchObject({ ok: true, user: "reader", revoked: true })
    expect((await app.inject({ method: "GET", url: `/api/portal/schedule/personal/ics?token=${currentToken}`, headers: { host: "localhost:3141" } })).statusCode).toBe(401)
  })
})
