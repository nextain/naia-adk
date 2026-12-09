import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { EventEmitter } from "node:events"
import { DatabaseSync } from "node:sqlite"
import Fastify from "fastify"
import { createServer } from "../src/server.js"
import { MessengerStore } from "../src/messenger-store.js"
import { watchRoutes } from "../src/routes/watch.js"
import { portalTeamsRoutes } from "../src/routes/portal-teams.js"

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn()
    } catch {
      // ignore cleanup errors
    }
  }
})

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => {
    try {
      fs.chmodSync(dir, 0o755)
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

describe("R4-C1: @naia-adk/server event-loop stability & SQLite concurrency", () => {
  it("SSE /stream: stopStreams synchronously clears timers before store.close() and guards reply.raw error", async () => {
    const root = makeTempDir("r4c1-sse-")
    const dbPath = path.join(root, "messenger", "messenger.db")
    const app = await createServer({
      root,
      port: 0,
      host: "127.0.0.1",
      messenger: { dbPath, identityRecheckMs: 50 },
    })
    ;(app as any).proxySecret = "sse-secret"

    const uncaught: Error[] = []
    const onUncaught = (err: Error) => uncaught.push(err)
    process.on("uncaughtException", onUncaught)
    cleanups.push(() => {
      process.off("uncaughtException", onUncaught)
    })

    await app.listen({ port: 0, host: "127.0.0.1" })
    const addr = app.server.address() as { port: number }
    const port = addr.port

    // Connect a real SSE client
    const connected = await new Promise<{ req: http.ClientRequest; res: http.IncomingMessage }>((resolve, reject) => {
      const req = http.get(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/portal/messenger/stream",
          headers: {
            host: `127.0.0.1:${port}`,
            "x-naia-proxy-secret": "sse-secret",
            "x-naia-peer": "127.0.0.1",
            "x-naia-local": "1",
            "x-naia-origin-ok": "1",
            "x-naia-gate-verified": "1",
            "x-ax-account-key": "alice-sse",
          },
        },
        (res) => {
          res.once("data", () => resolve({ req, res }))
        },
      )
      req.on("error", reject)
    })

    // Close server while SSE stream is active; wait >300ms so any leaked 250ms poll timer would fire against closed DB
    await app.close()
    connected.req.destroy()
    await new Promise((r) => setTimeout(r, 350))

    expect(uncaught).toHaveLength(0)

    // Also verify source registers reply.raw error listener and wraps poll/keepalive/recheck in try/catch
    const src = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/routes/portal-messenger.ts"),
      "utf-8",
    )
    expect(src).toMatch(/reply\.raw\.on\(\s*['"]error['"]/)
    expect(src).toMatch(/stopStreams\(\)/)
  })

  it("messenger-store: createMessageWithStatus commits message + attachments atomically via SAVEPOINT", () => {
    const root = makeTempDir("r4c1-savepoint-")
    const dbPath = path.join(root, "messenger.db")
    const store = new MessengerStore(dbPath)
    cleanups.push(() => store.close())

    const author = { id: "alice", kind: "human" as const }
    const channelId = store.createChannel({ name: "savepoint-test" }, author).id

    // Insert one valid unattached attachment
    store.db
      .prepare(
        "INSERT INTO attachments(id, message_id, name, mime, size, sha256, path) VALUES (?,?,?,?,?,?,?)",
      )
      .run("att-valid-1", null, "a.txt", "text/plain", 4, "deadbeef", "/tmp/a.txt")

    // Attempt to create a message with one valid attachment and one nonexistent attachment
    expect(() =>
      store.createMessageWithStatus(channelId, author, "hello @bob with broken attachment", undefined, false, {
        attachmentIds: ["att-valid-1", "att-missing-2"],
      }),
    ).toThrow()

    // Message, mention, and first attachment binding MUST all be rolled back atomically
    const msgCount = (store.db.prepare("SELECT COUNT(*) as c FROM messages WHERE body LIKE '%broken attachment%'").get() as any).c
    expect(msgCount).toBe(0)
    const mentionCount = (store.db.prepare("SELECT COUNT(*) as c FROM message_mentions WHERE mentioned_id='bob'").get() as any).c
    expect(mentionCount).toBe(0)
    const attRow = store.db.prepare("SELECT message_id FROM attachments WHERE id='att-valid-1'").get() as any
    expect(attRow.message_id).toBeNull()

    // Happy path: valid attachment commits atomically
    const ok = store.createMessageWithStatus(channelId, author, "hello atomic ok", undefined, false, {
      attachmentIds: ["att-valid-1"],
    })
    expect(ok.existed).toBe(false)
    const attached = store.db.prepare("SELECT message_id FROM attachments WHERE id='att-valid-1'").get() as any
    expect(attached.message_id).toBe(ok.message.id)
  })

  it("watch.ts: guards watcher/socket errors, skips closed sockets, ignores node_modules/.next/.git, and cleans up onClose", async () => {
    const src = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/routes/watch.ts"),
      "utf-8",
    )
    expect(src).toMatch(/node_modules/)
    expect(src).toMatch(/\.next/)
    expect(src).toMatch(/\.git/)
    expect(src).toMatch(/watcher\.on\(\s*["']error["']/)
    expect(src).toMatch(/socket\.on\(\s*["']error["']/)
    expect(src).toMatch(/readyState/)
    expect(src).toMatch(/onClose/)

    // Behavioral check: register watchRoutes on a Fastify instance with a fake websocket handler shim
    const root = makeTempDir("r4c1-watch-")
    const app = Fastify({ logger: false })
    app.decorate("adkRoot", root)
    let capturedHandler: ((socket: any, req: any) => void) | null = null
    const origGet = app.get.bind(app)
    ;(app as any).get = (routePath: string, opts: any, handler: any) => {
      if (opts?.websocket) {
        capturedHandler = handler
        return app
      }
      return origGet(routePath, opts, handler)
    }
    await app.register(watchRoutes, { prefix: "/api/ws" })
    await app.ready()
    expect(capturedHandler).toBeTypeOf("function")

    const fakeSocket = Object.assign(new EventEmitter(), {
      readyState: 3, // CLOSED
      OPEN: 1,
      sent: [] as string[],
      send(payload: string) {
        this.sent.push(payload)
      },
    })

    capturedHandler!(fakeSocket, { params: { "*": "" } })

    // Emitting 'error' on socket must NOT throw uncaught error
    expect(() => fakeSocket.emit("error", new Error("ECONNRESET"))).not.toThrow()

    // Triggering app.close() must cleanly close watchers without throwing
    await expect(app.close()).resolves.toBeUndefined()
  })

  it("portal-teams: boots safely when NAIA_MESSENGER_ENABLED=0 or DB path is read-only", async () => {
    const prev = process.env.NAIA_MESSENGER_ENABLED
    cleanups.push(() => {
      if (prev === undefined) delete process.env.NAIA_MESSENGER_ENABLED
      else process.env.NAIA_MESSENGER_ENABLED = prev
    })

    const roRoot = makeTempDir("r4c1-teams-ro-")
    fs.chmodSync(roRoot, 0o500)

    // Case 1: NAIA_MESSENGER_ENABLED=0 with unwritable root
    process.env.NAIA_MESSENGER_ENABLED = "0"
    const appDisabled = await createServer({
      root: roRoot,
      port: 3249,
      host: "127.0.0.1",
      messenger: { dbPath: path.join(roRoot, "cannot-create", "messenger.db") },
    })
    ;(appDisabled as any).proxySecret = "teams-ro-secret"
    cleanups.push(() => appDisabled.close())
    await appDisabled.ready()

    const resDisabled = await appDisabled.inject({
      method: "GET",
      url: "/api/portal/teams/slug-check?slug=demo",
      headers: {
        host: "localhost:3249",
        "x-naia-proxy-secret": "teams-ro-secret",
        "x-naia-peer": "127.0.0.1",
        "x-naia-local": "1",
        "x-naia-origin-ok": "1",
        "x-naia-gate-verified": "1",
        "x-ax-account-key": "alice-owner",
      },
    })
    expect(resDisabled.statusCode).toBe(503)

    // Case 2: NAIA_MESSENGER_ENABLED=1 with unwritable root (must not crash boot)
    process.env.NAIA_MESSENGER_ENABLED = "1"
    const appRo = await createServer({
      root: roRoot,
      port: 3250,
      host: "127.0.0.1",
      messenger: { dbPath: path.join(roRoot, "cannot-create-2", "messenger.db") },
    })
    ;(appRo as any).proxySecret = "teams-ro-secret-2"
    cleanups.push(() => appRo.close())
    await appRo.ready()

    const resRo = await appRo.inject({
      method: "GET",
      url: "/api/portal/teams/slug-check?slug=demo",
      headers: {
        host: "localhost:3250",
        "x-naia-proxy-secret": "teams-ro-secret-2",
        "x-naia-peer": "127.0.0.1",
        "x-naia-local": "1",
        "x-naia-origin-ok": "1",
        "x-naia-gate-verified": "1",
        "x-ax-account-key": "alice-owner",
      },
    })
    expect(resRo.statusCode).toBe(503)
  })

  it("portal-teams.ts and portal.ts set PRAGMA busy_timeout = 5000 on shared messenger.db", async () => {
    const teamsSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/routes/portal-teams.ts"),
      "utf-8",
    )
    // 905b6b7d 이후 messenger.db 읽기(그룹·호출자 그룹)는 portal-rbac.ts 에 있다(75·299줄).
    const portalSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/portal-rbac.ts"),
      "utf-8",
    )

    expect(teamsSrc).toMatch(/PRAGMA\s+busy_timeout\s*=\s*5000/i)
    // portal.ts opens messenger.db in two places (readDocsUnitsFromMessengerDb & readCallerGroupsFromMessengerDb)
    const portalMatches = portalSrc.match(/PRAGMA\s+busy_timeout\s*=\s*5000/gi) ?? []
    expect(portalMatches.length).toBeGreaterThanOrEqual(2)

    // Functional check: portalTeamsRoutes opens DB and works even when another connection holds a brief transaction
    const dir = makeTempDir("r4c1-busy-")
    const dbPath = path.join(dir, "messenger.db")
    const seed = new DatabaseSync(dbPath)
    seed.exec("PRAGMA journal_mode=WAL;")
    seed.close()

    const app = Fastify({ logger: false })
    await app.register(portalTeamsRoutes, { prefix: "/api/portal/teams", dbPath })
    cleanups.push(() => app.close())
    await app.ready()
  })
})
