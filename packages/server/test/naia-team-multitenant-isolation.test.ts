import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { createServer } from "../src/server.js"
import { MessengerStore } from "../src/messenger-store.js"
import { MessengerPushDispatcher } from "../src/messenger-push.js"
import { PublishService } from "../src/publish-service.js"
import type { FastifyInstance } from "fastify"

function mkTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

const PROXY_SECRET = "m2-multitenant-test-secret"

function gateHeaders(
  userId: string,
  displayName: string,
  teamSlug?: string | null,
  extra: Record<string, string> = {},
): Record<string, string> {
  const h: Record<string, string> = {
    host: "localhost:0",
    "x-naia-proxy-secret": PROXY_SECRET,
    "x-naia-peer": "127.0.0.1",
    "x-naia-local": "1",
    "x-naia-origin-ok": "1",
    "x-naia-gate-verified": "1",
    "x-ax-account-key": userId,
    "x-ax-user": encodeURIComponent(displayName),
    ...extra,
  }
  if (teamSlug) {
    h["x-naia-team"] = teamSlug
  }
  return h
}

describe("NAIA Team M2 multi-tenant isolation", () => {
  let root: string
  let dbPath: string
  let envBackup: Record<string, string | undefined>
  let app: FastifyInstance

  beforeEach(async () => {
    root = mkTmpDir("naia-m2-iso-")
    dbPath = path.join(root, "messenger.db")

    // Seed global workspace doc so global backward compatibility is testable
    fs.mkdirSync(path.join(root, "docs"), { recursive: true })
    fs.writeFileSync(path.join(root, "docs", "global-only.md"), "# Global Doc\n\nGlobal secret.\n", "utf8")

    // Set production-like global env var overrides to prove tenant isolation ignores/sub-scopes them
    const overrideBase = path.join(root, "global-overrides")
    fs.mkdirSync(overrideBase, { recursive: true })
    const keys = [
      "NAIA_PROXY_SECRET",
      "NAIA_DECISIONS_AUDIT_FILE",
      "NAIA_AX_DOC_STORE",
      "NAIA_DOC_NOTES_DIR",
      "NAIA_FAVORITES_FILE",
      "PUBLISH_STATE_DIR",
      "NAIA_SCHEDULE_OVERRIDES_FILE",
      "NAIA_SCHEDULE_COMMENTS_DIR",
      "NAIA_COMPANY_SCHEDULE_FILE",
      "NAIA_REGULAR_SCHEDULE_FILE",
      "NAIA_SHORT_LINKS_FILE",
      "NAIA_WORK_LEDGER_CONFIG",
      "NAIA_WORK_LEDGER_ROOT",
      "NAIA_WORK_LEDGER_DIR",
    ] as const
    envBackup = {}
    for (const k of keys) envBackup[k] = process.env[k]

    const publishOverrideDir = path.join(overrideBase, "publish")
    fs.mkdirSync(publishOverrideDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(publishOverrideDir, 0o700)

    process.env.NAIA_PROXY_SECRET = PROXY_SECRET
    process.env.NAIA_DECISIONS_AUDIT_FILE = path.join(overrideBase, "decisions-audit.jsonl")
    process.env.NAIA_AX_DOC_STORE = path.join(overrideBase, "doc-overlay.db")
    process.env.NAIA_DOC_NOTES_DIR = path.join(overrideBase, "notes")
    process.env.NAIA_FAVORITES_FILE = path.join(overrideBase, "favorites.json")
    process.env.PUBLISH_STATE_DIR = publishOverrideDir
    process.env.NAIA_SCHEDULE_OVERRIDES_FILE = path.join(overrideBase, "schedule-overrides.json")
    process.env.NAIA_SCHEDULE_COMMENTS_DIR = path.join(overrideBase, "schedule-comments")
    process.env.NAIA_COMPANY_SCHEDULE_FILE = path.join(overrideBase, "company-schedule.json")
    process.env.NAIA_REGULAR_SCHEDULE_FILE = path.join(overrideBase, "regular-schedule.json")
    process.env.NAIA_SHORT_LINKS_FILE = path.join(overrideBase, "short-links.json")
    process.env.NAIA_WORK_LEDGER_CONFIG = path.join(overrideBase, "work-ledger-config.json")
    process.env.NAIA_WORK_LEDGER_ROOT = overrideBase
    process.env.NAIA_WORK_LEDGER_DIR = path.join(overrideBase, "work-ledger-dir")

    app = await createServer({
      root,
      port: 0,
      host: "127.0.0.1",
      messenger: { dbPath },
    })
    ;(app as any).proxySecret = PROXY_SECRET

    // Create Team A ("alpha-corp", owner: alice) and Team B ("beta-labs", owner: bob)
    const createA = await app.inject({
      method: "POST",
      url: "/api/portal/teams",
      headers: gateHeaders("alice", "Alice", null, { "content-type": "application/json" }),
      payload: {
        name: "Alpha Corp",
        slug: "alpha-corp",
        preset: "product",
        execution_mode: "local_bridge",
      },
    })
    expect(createA.statusCode).toBe(201)

    const createB = await app.inject({
      method: "POST",
      url: "/api/portal/teams",
      headers: gateHeaders("bob", "Bob", null, { "content-type": "application/json" }),
      payload: {
        name: "Beta Labs",
        slug: "beta-labs",
        preset: "product",
        execution_mode: "local_bridge",
      },
    })
    expect(createB.statusCode).toBe(201)

    // Invite charlie to BOTH teams so we can test cross-tenant DM & RBAC isolation for a shared user
    for (const [slug, owner] of [
      ["alpha-corp", "alice"],
      ["beta-labs", "bob"],
    ] as const) {
      const invRes = await app.inject({
        method: "POST",
        url: `/api/portal/teams/${slug}/invites`,
        headers: gateHeaders(owner, owner, null, { "content-type": "application/json" }),
        payload: { role: "member" },
      })
      expect(invRes.statusCode).toBe(201)
      const token = (invRes.json().invite_token ?? invRes.json().token) as string
      const accRes = await app.inject({
        method: "POST",
        url: `/api/portal/teams/${slug}/invites/accept`,
        headers: gateHeaders("charlie", "Charlie", null, { "content-type": "application/json" }),
        payload: { invite_token: token },
      })
      expect(accRes.statusCode).toBe(200)
    }
  })

  afterEach(async () => {
    if (app) await app.close()
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("enforces fail-closed 403/400/404 for non-members and invalid/unknown team slugs across portal & messenger", async () => {
    // Non-member (bob) trying to access alpha-corp
    for (const url of [
      "/api/portal",
      "/api/portal/search?q=welcome",
      "/api/portal/notes",
      "/api/portal/favorites",
      "/api/portal/ledger",
      "/api/portal/schedule/company",
      "/api/portal/decisions",
      "/api/portal/messenger/channels",
      "/api/portal/messenger/groups",
      "/api/portal/messenger/avatars",
      "/api/portal/publish/review-todos",
    ]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: gateHeaders("bob", "Bob", "alpha-corp"),
      })
      expect(res.statusCode, `GET ${url} for non-member`).toBe(403)
    }

    // Invalid team slug -> 400
    const badSlug = await app.inject({
      method: "GET",
      url: "/api/portal/messenger/channels",
      headers: gateHeaders("alice", "Alice", "../etc"),
    })
    expect(badSlug.statusCode).toBe(400)

    // Unknown team slug -> 404
    const unknownSlug = await app.inject({
      method: "GET",
      url: "/api/portal/messenger/channels",
      headers: gateHeaders("alice", "Alice", "no-such-team"),
    })
    expect(unknownSlug.statusCode).toBe(404)
  })

  it("isolates messenger channels, messages, DMs (same pair in both teams), search, attachments, and avatars", async () => {
    // 1. Create channels in alpha-corp and beta-labs
    const chA = await app.inject({
      method: "POST",
      url: "/api/portal/messenger/channels",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { name: "alpha-secret", visibility: "public" },
    })
    expect(chA.statusCode).toBe(201)
    const chAId = (chA.json().channel?.id ?? chA.json().id) as string

    const chB = await app.inject({
      method: "POST",
      url: "/api/portal/messenger/channels",
      headers: gateHeaders("bob", "Bob", "beta-labs", { "content-type": "application/json" }),
      payload: { name: "beta-secret", visibility: "public" },
    })
    expect(chB.statusCode).toBe(201)
    const chBId = (chB.json().channel?.id ?? chB.json().id) as string

    // Verify channel list isolation
    const listA = await app.inject({
      method: "GET",
      url: "/api/portal/messenger/channels",
      headers: gateHeaders("alice", "Alice", "alpha-corp"),
    })
    expect(listA.statusCode).toBe(200)
    const channelsA = Array.isArray(listA.json()) ? listA.json() : listA.json().channels
    const namesA = (channelsA as any[]).map((c) => c.name)
    expect(namesA).toContain("alpha-secret")
    expect(namesA).not.toContain("beta-secret")

    const listGlobal = await app.inject({
      method: "GET",
      url: "/api/portal/messenger/channels",
      headers: gateHeaders("alice", "Alice", null),
    })
    expect(listGlobal.statusCode).toBe(200)
    const channelsGlobal = Array.isArray(listGlobal.json()) ? listGlobal.json() : listGlobal.json().channels
    const namesGlobal = (channelsGlobal as any[]).map((c) => c.name)
    expect(namesGlobal).not.toContain("alpha-secret")
    expect(namesGlobal).not.toContain("beta-secret")

    // 2. Post messages & verify cross-tenant read/search blocked
    const msgA = await app.inject({
      method: "POST",
      url: `/api/portal/messenger/channels/${chAId}/messages`,
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { body: "AlphaUniqueKeyword9911" },
    })
    expect([200, 201]).toContain(msgA.statusCode)
    const msgAId = (msgA.json().message?.id ?? msgA.json().id) as string

    // Charlie (member of BOTH teams) querying beta-labs cannot read alpha-corp channel or search its keyword
    const crossRead = await app.inject({
      method: "GET",
      url: `/api/portal/messenger/channels/${chAId}/messages`,
      headers: gateHeaders("charlie", "Charlie", "beta-labs"),
    })
    expect(crossRead.statusCode).toBe(403)

    const searchInB = await app.inject({
      method: "GET",
      url: "/api/portal/messenger/messages/search?q=AlphaUniqueKeyword9911",
      headers: gateHeaders("charlie", "Charlie", "beta-labs"),
    })
    expect(searchInB.statusCode).toBe(200)
    const searchBItems = Array.isArray(searchInB.json()) ? searchInB.json() : searchInB.json().results
    expect(searchBItems).toHaveLength(0)

    const searchInA = await app.inject({
      method: "GET",
      url: "/api/portal/messenger/messages/search?q=AlphaUniqueKeyword9911",
      headers: gateHeaders("charlie", "Charlie", "alpha-corp"),
    })
    expect(searchInA.statusCode).toBe(200)
    const searchAItems = Array.isArray(searchInA.json()) ? searchInA.json() : searchInA.json().results
    expect(searchAItems).toHaveLength(1)

    // 3. Same DM pair (charlie <-> agent:jina) in BOTH alpha-corp and beta-labs without PK collision
    const dmA = await app.inject({
      method: "POST",
      url: "/api/portal/messenger/dms",
      headers: gateHeaders("charlie", "Charlie", "alpha-corp", { "content-type": "application/json" }),
      payload: { peerId: "jina", peerKind: "agent" },
    })
    expect([200, 201]).toContain(dmA.statusCode)
    const dmAId = (dmA.json().channel?.id ?? dmA.json().id) as string

    const dmB = await app.inject({
      method: "POST",
      url: "/api/portal/messenger/dms",
      headers: gateHeaders("charlie", "Charlie", "beta-labs", { "content-type": "application/json" }),
      payload: { peerId: "jina", peerKind: "agent" },
    })
    expect([200, 201]).toContain(dmB.statusCode)
    const dmBId = (dmB.json().channel?.id ?? dmB.json().id) as string
    expect(dmAId).not.toBe(dmBId)

    // 4. Attachment isolation: upload in alpha-corp attached to msgA, charlie in beta-labs gets 404
    const boundary = "----NaiaBoundaryM2"
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    const mpBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="secret.png"\r\nContent-Type: image/png\r\n\r\n`),
      pngBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    const upRes = await app.inject({
      method: "POST",
      url: `/api/portal/messenger/attachments?message_id=${encodeURIComponent(msgAId)}`,
      headers: gateHeaders("alice", "Alice", "alpha-corp", {
        "content-type": `multipart/form-data; boundary=${boundary}`,
      }),
      payload: mpBody,
    })
    expect(upRes.statusCode).toBe(200)
    const attId = upRes.json().id as string
    expect(upRes.json().url).toContain("team=alpha-corp")

    const attOk = await app.inject({
      method: "GET",
      url: `/api/portal/messenger/attachments/${attId}?team=alpha-corp`,
      headers: gateHeaders("charlie", "Charlie", null),
    })
    expect(attOk.statusCode).toBe(200)

    const attCross = await app.inject({
      method: "GET",
      url: `/api/portal/messenger/attachments/${attId}?team=beta-labs`,
      headers: gateHeaders("charlie", "Charlie", null),
    })
    expect([403, 404]).toContain(attCross.statusCode)

    // 5. Avatars isolation: bob sets human emoji avatar, alpha-corp does NOT see bob; agent avatar mutation -> 403
    const setBobAvatar = await app.inject({
      method: "PUT",
      url: "/api/portal/messenger/avatars/me",
      headers: gateHeaders("bob", "Bob", "beta-labs", { "content-type": "application/json" }),
      payload: { emoji: "🦊" },
    })
    expect(setBobAvatar.statusCode).toBe(200)

    const avatarsA = await app.inject({
      method: "GET",
      url: "/api/portal/messenger/avatars",
      headers: gateHeaders("alice", "Alice", "alpha-corp"),
    })
    expect(avatarsA.statusCode).toBe(200)
    const humanIdsA = (avatarsA.json().avatars as any[])
      .filter((a) => a.actor_kind === "human")
      .map((a) => a.actor_id)
    expect(humanIdsA).not.toContain("bob")

    const agentAvatarInTenant = await app.inject({
      method: "PUT",
      url: "/api/portal/messenger/avatars/agents/jina",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { emoji: "🤖" },
    })
    expect(agentAvatarInTenant.statusCode).toBe(403)
  })

  it("isolates restricted group docs RBAC across teams with identical group handle", async () => {
    // Create restricted @strategy group in BOTH teams
    const grpA = await app.inject({
      method: "POST",
      url: "/api/portal/messenger/groups",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: {
        name: "Alpha Strategy",
        handle: "strategy",
        visibility: "restricted",
        has_docs_box: true,
        members: [{ member_id: "alice", member_kind: "human" }],
      },
    })
    expect(grpA.statusCode).toBe(201)

    const grpB = await app.inject({
      method: "POST",
      url: "/api/portal/messenger/groups",
      headers: gateHeaders("bob", "Bob", "beta-labs", { "content-type": "application/json" }),
      payload: {
        name: "Beta Strategy",
        handle: "strategy",
        visibility: "restricted",
        has_docs_box: true,
        members: [
          { member_id: "bob", member_kind: "human" },
          { member_id: "charlie", member_kind: "human" },
        ],
      },
    })
    expect(grpB.statusCode).toBe(201)

    // Write restricted doc inside alpha-corp's docs/strategy/
    const alphaStratDir = path.join(root, "data-tenants", "alpha-corp", "docs", "strategy")
    fs.mkdirSync(alphaStratDir, { recursive: true })
    fs.writeFileSync(path.join(alphaStratDir, "secret-plan.md"), "# Alpha Restricted\nTop secret.\n", "utf8")

    // Alice (member of alpha-corp @strategy) CAN read it
    const aliceDoc = await app.inject({
      method: "GET",
      url: "/api/portal/doc?source=adk&path=strategy/secret-plan.md",
      headers: gateHeaders("alice", "Alice", "alpha-corp"),
    })
    expect(aliceDoc.statusCode).toBe(200)
    expect(aliceDoc.body).toContain("Alpha Restricted")

    // Charlie is a member of beta-labs @strategy, NOT alpha-corp @strategy -> MUST get 404 in alpha-corp!
    const charlieDoc = await app.inject({
      method: "GET",
      url: "/api/portal/doc?source=adk&path=strategy/secret-plan.md",
      headers: gateHeaders("charlie", "Charlie", "alpha-corp"),
    })
    expect(charlieDoc.statusCode).toBe(404)
  })

  it("isolates docs, overlay, notes, favorites, ledger, and decisions even when global env overrides are set", async () => {
    // Seed a doc in alpha-corp and a doc in beta-labs
    const alphaDocs = path.join(root, "data-tenants", "alpha-corp", "docs")
    const betaDocs = path.join(root, "data-tenants", "beta-labs", "docs")
    fs.mkdirSync(alphaDocs, { recursive: true })
    fs.mkdirSync(betaDocs, { recursive: true })
    fs.writeFileSync(path.join(alphaDocs, "readme.md"), "# Alpha Readme\nInitial alpha.\n", "utf8")
    fs.writeFileSync(path.join(betaDocs, "readme.md"), "# Beta Readme\nInitial beta.\n", "utf8")

    // 1. Doc read & overlay write in alpha-corp does NOT leak to beta-labs or global
    const getAlpha = await app.inject({
      method: "GET",
      url: "/api/portal/doc?source=adk&path=readme.md",
      headers: gateHeaders("alice", "Alice", "alpha-corp"),
    })
    expect(getAlpha.statusCode).toBe(200)
    expect(getAlpha.body).toContain("Initial alpha.")
    const alphaHash = String(getAlpha.headers["x-doc-sha256"])

    const putAlpha = await app.inject({
      method: "PUT",
      url: "/api/portal/doc?source=adk&path=readme.md",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { content: "# Alpha Readme\nUpdated in Alpha Overlay!\n", baseHash: alphaHash },
    })
    expect(putAlpha.statusCode).toBe(200)

    const getBeta = await app.inject({
      method: "GET",
      url: "/api/portal/doc?source=adk&path=readme.md",
      headers: gateHeaders("bob", "Bob", "beta-labs"),
    })
    expect(getBeta.statusCode).toBe(200)
    expect(getBeta.body).toContain("Initial beta.")
    expect(getBeta.body).not.toContain("Updated in Alpha Overlay!")

    // Global doc is still readable without x-naia-team and unaffected
    const getGlobal = await app.inject({
      method: "GET",
      url: "/api/portal/doc?source=adk&path=global-only.md",
      headers: gateHeaders("alice", "Alice", null),
    })
    expect(getGlobal.statusCode).toBe(200)
    expect(getGlobal.body).toContain("Global secret.")

    // 2. Notes isolation (despite NAIA_DOC_NOTES_DIR global env var)
    const noteA = await app.inject({
      method: "POST",
      url: "/api/portal/notes",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { source: "adk", path: "readme.md", body: "Alpha-only note", awaiting: "human" },
    })
    expect(noteA.statusCode).toBe(201)

    const notesB = await app.inject({
      method: "GET",
      url: "/api/portal/notes",
      headers: gateHeaders("bob", "Bob", "beta-labs"),
    })
    expect(notesB.statusCode).toBe(200)
    expect(notesB.json().notes).toHaveLength(0)

    const notesGlobal = await app.inject({
      method: "GET",
      url: "/api/portal/notes",
      headers: gateHeaders("alice", "Alice", null),
    })
    expect(notesGlobal.statusCode).toBe(200)
    expect(notesGlobal.json().notes).toHaveLength(0)

    // 3. Favorites isolation (despite NAIA_FAVORITES_FILE global env var)
    const favA = await app.inject({
      method: "POST",
      url: "/api/portal/favorites",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { source: "adk", path: "readme.md" },
    })
    expect(favA.statusCode).toBe(200)

    const favsB = await app.inject({
      method: "GET",
      url: "/api/portal/favorites",
      headers: gateHeaders("bob", "Bob", "beta-labs"),
    })
    expect(favsB.statusCode).toBe(200)
    expect(favsB.json().items).toHaveLength(0)

    // 4. Ledger isolation (despite NAIA_WORK_LEDGER_FILE global env var)
    for (const slug of ["alpha-corp", "beta-labs"]) {
      const tRoot = path.join(root, "data-tenants", slug)
      fs.mkdirSync(path.join(tRoot, "config"), { recursive: true })
      fs.mkdirSync(path.join(tRoot, ".agents", "work", "ledger"), { recursive: true })
      fs.writeFileSync(
        path.join(tRoot, "config", "work-ledger.json"),
        JSON.stringify({ version: 1, roles: [{ role: "jina" }] }),
        "utf8",
      )
    }
    const ledgerA = await app.inject({
      method: "POST",
      url: "/api/portal/ledger",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: {
        role: "jina",
        title: "Alpha Milestone",
        kind: "once",
        due_date: "2026-12-20",
      },
    })
    expect(ledgerA.statusCode).toBe(201)

    const ledgerListB = await app.inject({
      method: "GET",
      url: "/api/portal/ledger",
      headers: gateHeaders("bob", "Bob", "beta-labs"),
    })
    expect(ledgerListB.statusCode).toBe(200)
    expect(ledgerListB.json().items).toHaveLength(0)

    // 5. Decisions inbox isolation
    const decA = await app.inject({
      method: "GET",
      url: "/api/portal/decisions",
      headers: gateHeaders("alice", "Alice", "alpha-corp"),
    })
    expect(decA.statusCode).toBe(200)
    expect(JSON.stringify(decA.json())).toContain("Alpha-only note")
    const decB = await app.inject({
      method: "GET",
      url: "/api/portal/decisions",
      headers: gateHeaders("bob", "Bob", "beta-labs"),
    })
    expect(decB.statusCode).toBe(200)
    expect(JSON.stringify(decB.json())).not.toContain("Alpha-only note")

    // 6. Schedule comment isolation (despite NAIA_SCHEDULE_COMMENTS_DIR global env var)
    const schedCommentA = await app.inject({
      method: "POST",
      url: "/api/portal/schedule/company/item-alpha-1/comments",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { body: "Alpha schedule note" },
    })
    expect(schedCommentA.statusCode).toBe(201)
    const schedCommentsB = await app.inject({
      method: "GET",
      url: "/api/portal/schedule/company/item-alpha-1/comments",
      headers: gateHeaders("bob", "Bob", "beta-labs"),
    })
    expect(schedCommentsB.statusCode).toBe(200)
    expect(schedCommentsB.json().comments).toHaveLength(0)

    // 7. Tenant publish state dir (0o700) works without 503 under PUBLISH_STATE_DIR override
    const pubSvcA = new PublishService(
      path.join(root, "data-tenants", "alpha-corp"),
      process.env,
      undefined,
      undefined,
      "alpha-corp",
    )
    const tenantPubDir = path.join(process.env.PUBLISH_STATE_DIR!, "tenants", "alpha-corp")
    expect(pubSvcA.store.root).toBe(fs.realpathSync.native(tenantPubDir))
    expect(fs.statSync(tenantPubDir).mode & 0o077).toBe(0)

    // 8. Query-fallback /api/portal/asset?team=... isolation & non-member 403
    fs.writeFileSync(path.join(alphaDocs, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    const assetA = await app.inject({
      method: "GET",
      url: "/api/portal/asset?source=adk&path=pic.png&team=alpha-corp",
      headers: gateHeaders("alice", "Alice", null),
    })
    expect(assetA.statusCode).toBe(200)
    const assetCross = await app.inject({
      method: "GET",
      url: "/api/portal/asset?source=adk&path=pic.png&team=alpha-corp",
      headers: gateHeaders("bob", "Bob", null),
    })
    expect(assetCross.statusCode).toBe(403)
  })

  it("supports tenant channel reorder, CRUD, pins, threads, filtered reads, read_only write guard, and rejects cross-tenant DM/member invites", async () => {
    // Unauthenticated request with x-naia-team -> 401
    const unauth = await app.inject({
      method: "GET",
      url: "/api/portal",
      headers: {
        host: "localhost:0",
        "x-naia-proxy-secret": PROXY_SECRET,
        "x-naia-peer": "127.0.0.1",
        "x-naia-local": "1",
        "x-naia-team": "alpha-corp",
      },
    })
    expect(unauth.statusCode).toBe(401)

    // Non-member SSE /stream?team=alpha-corp -> 403
    const sseNonMember = await app.inject({
      method: "GET",
      url: "/api/portal/messenger/stream?team=alpha-corp",
      headers: gateHeaders("bob", "Bob", null),
    })
    expect(sseNonMember.statusCode).toBe(403)

    // Create channel in alpha-corp
    const chRes = await app.inject({
      method: "POST",
      url: "/api/portal/messenger/channels",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { name: "alpha-ops", visibility: "private" },
    })
    expect(chRes.statusCode).toBe(201)
    const chId = (chRes.json().channel?.id ?? chRes.json().id) as string

    // H1: Reorder tenant channel succeeds and only returns tenant channels
    const reorderOk = await app.inject({
      method: "POST",
      url: "/api/portal/messenger/channels/reorder",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { order: [chId] },
    })
    expect(reorderOk.statusCode).toBe(200)
    expect((reorderOk.json().channels as any[]).some((c) => c.id === chId)).toBe(true)

    // H2: Reject adding non-member human (bob) to alpha-corp private channel or DM
    const addNonMember = await app.inject({
      method: "POST",
      url: `/api/portal/messenger/channels/${chId}/members`,
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { memberId: "bob", memberKind: "human" },
    })
    expect(addNonMember.statusCode).toBe(403)

    const dmNonMember = await app.inject({
      method: "POST",
      url: "/api/portal/messenger/dms",
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { peerId: "bob", peerKind: "human" },
    })
    expect(dmNonMember.statusCode).toBe(403)

    // H4: Channel PATCH, thread POST/GET/PATCH/DELETE, message PATCH/DELETE, pin POST/DELETE, filtered GET
    const patchCh = await app.inject({
      method: "PATCH",
      url: `/api/portal/messenger/channels/${chId}`,
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { name: "alpha-ops-renamed" },
    })
    expect(patchCh.statusCode).toBe(200)

    const threadRes = await app.inject({
      method: "POST",
      url: `/api/portal/messenger/channels/${chId}/threads`,
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { title: "Alpha Thread", body: "Initial thread body" },
    })
    expect(threadRes.statusCode).toBe(201)
    const rootId = threadRes.json().thread.id as string

    const listThreads = await app.inject({
      method: "GET",
      url: `/api/portal/messenger/channels/${chId}/threads`,
      headers: gateHeaders("alice", "Alice", "alpha-corp"),
    })
    expect(listThreads.statusCode).toBe(200)
    expect(listThreads.json().threads).toHaveLength(1)

    const patchThread = await app.inject({
      method: "PATCH",
      url: `/api/portal/messenger/channels/${chId}/threads/${rootId}`,
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { title: "Alpha Thread v2" },
    })
    expect(patchThread.statusCode).toBe(200)

    const pinRes = await app.inject({
      method: "POST",
      url: `/api/portal/messenger/channels/${chId}/pins/${rootId}`,
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: {},
    })
    expect(pinRes.statusCode).toBe(200)

    const unpinRes = await app.inject({
      method: "DELETE",
      url: `/api/portal/messenger/channels/${chId}/pins/${rootId}`,
      headers: gateHeaders("alice", "Alice", "alpha-corp"),
    })
    expect(unpinRes.statusCode).toBe(200)

    const editMsg = await app.inject({
      method: "PATCH",
      url: `/api/portal/messenger/messages/${rootId}`,
      headers: gateHeaders("alice", "Alice", "alpha-corp", { "content-type": "application/json" }),
      payload: { body: "Edited thread body" },
    })
    expect(editMsg.statusCode).toBe(200)

    const filtered = await app.inject({
      method: "GET",
      url: `/api/portal/messenger/channels/${chId}/messages?authorKind=human`,
      headers: gateHeaders("alice", "Alice", "alpha-corp"),
    })
    expect(filtered.statusCode).toBe(200)
    expect(filtered.json().messages.length).toBeGreaterThanOrEqual(1)

    const delThread = await app.inject({
      method: "DELETE",
      url: `/api/portal/messenger/channels/${chId}/threads/${rootId}`,
      headers: gateHeaders("alice", "Alice", "alpha-corp"),
    })
    expect(delThread.statusCode).toBe(200)

    const delCh = await app.inject({
      method: "DELETE",
      url: `/api/portal/messenger/channels/${chId}`,
      headers: gateHeaders("alice", "Alice", "alpha-corp"),
    })
    expect(delCh.statusCode).toBe(200)

    // M4: read_only member can GET but is blocked (403) on POST
    const patchMemberRo = await app.inject({
      method: "PATCH",
      url: "/api/portal/teams/alpha-corp/members/charlie",
      headers: gateHeaders("alice", "Alice", null, { "content-type": "application/json" }),
      payload: { status: "read_only" },
    })
    expect(patchMemberRo.statusCode).toBe(200)

    const roRead = await app.inject({
      method: "GET",
      url: "/api/portal/messenger/channels",
      headers: gateHeaders("charlie", "Charlie", "alpha-corp"),
    })
    expect(roRead.statusCode).toBe(200)

    const roWrite = await app.inject({
      method: "POST",
      url: "/api/portal/messenger/channels",
      headers: gateHeaders("charlie", "Charlie", "alpha-corp", { "content-type": "application/json" }),
      payload: { name: "should-fail-ro", visibility: "public" },
    })
    expect(roWrite.statusCode).toBe(403)
  })

  it("isolates Web Push public-channel subscriptions to team members", async () => {
    const store = new MessengerStore(dbPath)
    try {
      const chA = store.createChannel(
        { name: "alpha-push-pub", visibility: "public" },
        { id: "alice", kind: "human" },
        "alpha-corp",
      )
      store.upsertPushSubscription("alice", {
        endpoint: "https://push.example/alice",
        keys: { p256dh: "k1", auth: "a1" },
      })
      store.upsertPushSubscription("bob", {
        endpoint: "https://push.example/bob",
        keys: { p256dh: "k2", auth: "a2" },
      })
      store.upsertPushSubscription("charlie", {
        endpoint: "https://push.example/charlie",
        keys: { p256dh: "k3", auth: "a3" },
      })

      // Message sent by alice in alpha-corp public channel -> charlie receives push, bob does NOT
      const sentTo: string[] = []
      const dispatcher = new MessengerPushDispatcher(store, {
        sender: {
          async sendNotification(sub) {
            sentTo.push(sub.endpoint)
          },
        },
      })
      const msg = store.createMessage(chA.id, { id: "alice", kind: "human" }, "Hello team!")
      await dispatcher.dispatchForMessage(msg)
      expect(sentTo).toContain("https://push.example/charlie")
      expect(sentTo).not.toContain("https://push.example/bob")
      expect(sentTo).not.toContain("https://push.example/alice")
    } finally {
      store.close()
    }
  })
})
