import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { createServer } from "../src/server.js"

const hash = (token: string) => crypto.createHash("sha256").update(token).digest("hex")
const ENV_KEY = "NAIA_PERSONAL_SCHEDULE_DELEGATES"

const apps: Array<Awaited<ReturnType<typeof createServer>>> = []
const roots: string[] = []
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  delete process.env[ENV_KEY]
})

async function setup(opts?: { tokensFile?: string }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegation-test-")); roots.push(root)
  const tokensFile = opts?.tokensFile ?? path.join(root, "tokens.json")
  if (!opts?.tokensFile) {
    fs.writeFileSync(
      tokensFile,
      JSON.stringify({ [hash("token-alpha")]: "alpha", [hash("token-minho")]: "minho", [hash("token-jina")]: "jina" }),
    )
  }
  const scheduleDir = path.join(root, "personal"); fs.mkdirSync(scheduleDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(scheduleDir, "luke.yaml"), [
    'user: "luke"',
    'updatedAt: "2026-12-16T00:00:00.000Z"',
    "items:",
    "  - id: seed-1",
    "    title: Seed meeting",
    '    start: "2026-12-16 09:30"',
    '    end: "2026-12-16 10:30"',
    "    allDay: false",
    "    memo: seed",
    "",
  ].join("\n"))
  const auditFile = path.join(root, "audit", "delegation.jsonl")
  const app = await createServer({
    root, port: 3141, host: "127.0.0.1",
    personalScheduleDir: scheduleDir, personalScheduleAuditFile: auditFile,
    messenger: { tokensFile } as any,
  })
  apps.push(app)
  return { app, scheduleDir, auditFile }
}

const agent = (token: string, extra?: Record<string, string>) => ({
  host: "localhost:3141", "content-type": "application/json", "x-ax-agent-token": token, ...extra,
})
const readAudit = (auditFile: string) =>
  fs.existsSync(auditFile)
    ? fs.readFileSync(auditFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : []
const revisionOf = (res: { headers: Record<string, string | string[] | undefined> }) => {
  const etag = res.headers.etag
  expect(typeof etag).toBe("string")
  expect(etag).toMatch(/^"[a-f0-9]{64}"$/)
  return etag as string
}

describe("personal schedule delegation (alpha -> luke)", () => {
  it("alpha reads luke schedule with revision + ETag and delegates by default", async () => {
    const { app } = await setup()
    const res = await app.inject({ method: "GET", url: "/api/portal/schedule/personal", headers: { host: "localhost:3141", "x-ax-agent-token": "token-alpha" } })
    expect(res.statusCode).toBe(200)
    expect(res.headers["cache-control"]).toBe("private, no-store")
    expect(res.headers["x-content-type-options"]).toBe("nosniff")
    const body = JSON.parse(res.body)
    expect(body.revision).toMatch(/^"[a-f0-9]{64}"$/)
    expect(res.headers.etag).toBe(body.revision)
    expect(body).toMatchObject({ delegatedBy: "luke", actorAgent: "alpha" })
    expect(body.items).toHaveLength(1)
    const explicit = await app.inject({ method: "GET", url: "/api/portal/schedule/personal?user=luke", headers: { host: "localhost:3141", "x-ax-agent-token": "token-alpha" } })
    expect(explicit.statusCode).toBe(200)
    expect(JSON.parse(explicit.body)).toMatchObject({ delegatedBy: "luke", actorAgent: "alpha" })
  })

  it("alpha POST (alarm + beforeMinutes) + PATCH + PUT + DELETE round-trips with audit", async () => {
    const { app, scheduleDir, auditFile } = await setup()
    const headers = agent("token-alpha")
    const read = () => app.inject({ method: "GET", url: "/api/portal/schedule/personal?user=luke", headers })
    let rev = revisionOf(await read())

    const created = await app.inject({
      method: "POST", url: "/api/portal/schedule/personal?user=luke", headers: { ...headers, "if-match": rev },
      payload: {
        title: "Dentist", start: "2026-12-20 10:00", end: "2026-12-20 11:00", beforeMinutes: 30,
        alarm: { enabled: true, triggerAt: "2026-12-20T09:30", sound: true, vibrate: false, speakTitle: true },
      },
    })
    expect(created.statusCode).toBe(201)
    const createdBody = JSON.parse(created.body)
    const itemId = createdBody.items.find((item: any) => item.title === "Dentist")?.id as string
    expect(itemId).toMatch(/^ps-/)
    const posted = createdBody.items.find((item: any) => item.id === itemId)
    expect(posted.beforeMinutes).toBe(30)
    expect(posted.alarm).toMatchObject({ enabled: true, triggerAt: "2026-12-20T09:30" })
    rev = revisionOf(created)
    expect(fs.readFileSync(path.join(scheduleDir, "luke.yaml"), "utf8")).toContain("Dentist")

    const patched = await app.inject({
      method: "PATCH", url: "/api/portal/schedule/personal?user=luke", headers: { ...headers, "if-match": rev },
      payload: { id: itemId, memo: "bring card" },
    })
    expect(patched.statusCode).toBe(200)
    expect(JSON.parse(patched.body).items.find((item: any) => item.id === itemId)).toMatchObject({ title: "Dentist", memo: "bring card", beforeMinutes: 30 })
    rev = revisionOf(patched)

    const put = await app.inject({
      method: "PUT", url: "/api/portal/schedule/personal", headers: { ...headers, "if-match": rev },
      payload: { user: "luke", id: itemId, title: "Dentist visit", start: "2026-12-20 10:00" },
    })
    expect(put.statusCode).toBe(200)
    const putItem = JSON.parse(put.body).items.find((item: any) => item.id === itemId)
    expect(putItem).toMatchObject({ title: "Dentist visit", beforeMinutes: 30 })
    expect(putItem.alarm).toMatchObject({ enabled: true })
    rev = revisionOf(put)

    const { "content-type": _dropped, ...deleteHeaders } = headers
    const deleted = await app.inject({
      method: "DELETE", url: `/api/portal/schedule/personal?id=${itemId}`, headers: { ...deleteHeaders, "if-match": rev },
    })
    expect(deleted.statusCode).toBe(200)
    const afterDelete = JSON.parse(deleted.body)
    expect(afterDelete.items.some((item: any) => item.id === itemId)).toBe(false)
    expect(afterDelete.items).toHaveLength(1)

    const lines = readAudit(auditFile)
    expect(lines).toHaveLength(4)
    expect(lines.map((line) => [line.method, line.outcome, line.status])).toEqual([
      ["POST", "ok", 201], ["PATCH", "ok", 200], ["PUT", "ok", 200], ["DELETE", "ok", 200],
    ])
    for (const line of lines) {
      expect(line).toMatchObject({ actorAgent: "alpha", targetUser: "luke" })
      expect(typeof line.ts).toBe("string")
      expect(line.beforeRevision).toMatch(/^"[a-f0-9]{64}"$/)
      expect(line.afterRevision).toMatch(/^"[a-f0-9]{64}"$/)
    }
    expect(lines[0].itemId).toBe(itemId)
  })

  it("rejects missing/invalid If-Match with 428 and stale revision with 409", async () => {
    const { app } = await setup()
    const headers = agent("token-alpha")
    const noMatch = await app.inject({
      method: "POST", url: "/api/portal/schedule/personal?user=luke", headers,
      payload: { title: "No rev", start: "2026-12-20 10:00" },
    })
    expect(noMatch.statusCode).toBe(428)
    expect(JSON.parse(noMatch.body)).toEqual({ error: "personal-schedule-revision-required" })
    const badMatch = await app.inject({
      method: "POST", url: "/api/portal/schedule/personal?user=luke", headers: { ...headers, "if-match": "stale" },
      payload: { title: "Bad rev", start: "2026-12-20 10:00" },
    })
    expect(badMatch.statusCode).toBe(428)

    const read = await app.inject({ method: "GET", url: "/api/portal/schedule/personal?user=luke", headers })
    const rev = revisionOf(read)
    const created = await app.inject({
      method: "POST", url: "/api/portal/schedule/personal?user=luke", headers: { ...headers, "if-match": rev },
      payload: { title: "First", start: "2026-12-20 10:00" },
    })
    expect(created.statusCode).toBe(201)
    const stale = await app.inject({
      method: "PATCH", url: "/api/portal/schedule/personal?user=luke", headers: { ...headers, "if-match": rev },
      payload: { id: "seed-1", memo: "stale write" },
    })
    expect(stale.statusCode).toBe(409)
    expect(JSON.parse(stale.body)).toEqual({ error: "personal-schedule-conflict" })
  })

  it("denies minho/jina on luke and alpha on other with denied audit lines", async () => {
    const { app, auditFile } = await setup()
    for (const token of ["token-minho", "token-jina"]) {
      const res = await app.inject({ method: "GET", url: "/api/portal/schedule/personal?user=luke", headers: { host: "localhost:3141", "x-ax-agent-token": token } })
      expect(res.statusCode).toBe(403)
      expect(JSON.parse(res.body)).toEqual({ error: "personal-schedule-delegation-forbidden" })
    }
    const other = await app.inject({ method: "GET", url: "/api/portal/schedule/personal?user=other", headers: { host: "localhost:3141", "x-ax-agent-token": "token-alpha" } })
    expect(other.statusCode).toBe(403)
    expect(JSON.parse(other.body)).toEqual({ error: "personal-schedule-delegation-forbidden" })
    const denied = readAudit(auditFile).filter((line) => line.outcome === "denied")
    expect(denied).toHaveLength(3)
    expect(denied.map((line) => [line.actorAgent, line.targetUser, line.status])).toEqual([
      ["minho", "luke", 403], ["jina", "luke", 403], ["alpha", "other", 403],
    ])
  })

  it("requires agent auth and rejects public proxy requests", async () => {
    const { app } = await setup()
    const url = "/api/portal/schedule/personal?user=luke"
    expect((await app.inject({ method: "GET", url, headers: { host: "localhost:3141" } })).statusCode).toBe(401)
    expect((await app.inject({ method: "GET", url, headers: { host: "localhost:3141", "x-ax-agent-token": "bogus" } })).statusCode).toBe(401)
    const proxy = await app.inject({
      method: "GET", url, headers: { host: "localhost:3141", "x-ax-agent-token": "token-alpha", "x-naia-user-email": "user@example.test" },
    })
    expect(proxy.statusCode).toBe(403)
    expect(JSON.parse(proxy.body)).toEqual({ error: "Forbidden" })
  })

  it("returns 503 when agent authentication is unavailable", async () => {
    const { app } = await setup({ tokensFile: path.join(os.tmpdir(), "delegation-missing-tokens.json") })
    const res = await app.inject({ method: "GET", url: "/api/portal/schedule/personal?user=luke", headers: { host: "localhost:3141", "x-ax-agent-token": "token-alpha" } })
    expect(res.statusCode).toBe(503)
  })

  it("fails closed on malformed NAIA_PERSONAL_SCHEDULE_DELEGATES", async () => {
    const { app, auditFile } = await setup()
    for (const raw of ["{not-json", JSON.stringify({ alpha: "luke" }), JSON.stringify({ alpha: ["../evil"] })]) {
      process.env[ENV_KEY] = raw
      const res = await app.inject({ method: "GET", url: "/api/portal/schedule/personal?user=luke", headers: { host: "localhost:3141", "x-ax-agent-token": "token-alpha" } })
      expect(res.statusCode).toBe(403)
      expect(JSON.parse(res.body)).toEqual({ error: "personal-schedule-delegation-forbidden" })
    }
    expect(readAudit(auditFile).filter((line) => line.outcome === "denied")).toHaveLength(3)
  })
})
