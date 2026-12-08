import { describe, it, expect, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { DatabaseSync } from "node:sqlite"
import { createServer } from "../src/server.js"

function createMessengerDbWithGroups(
  dbPath: string,
  groups: Array<{
    id: string
    handle: string
    name: string
    created_at: number
    has_docs_box: number
    visibility: "open" | "restricted"
    master_agent_id?: string | null
  }>,
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS messenger_groups (
        id TEXT PRIMARY KEY,
        handle TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        has_docs_box INTEGER NOT NULL DEFAULT 0,
        visibility TEXT NOT NULL DEFAULT 'open' CHECK(visibility IN ('open','restricted')),
        master_agent_id TEXT DEFAULT NULL
      );
      CREATE TABLE IF NOT EXISTS messenger_group_members (
        group_id TEXT NOT NULL REFERENCES messenger_groups(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL,
        member_kind TEXT NOT NULL CHECK(member_kind IN ('human','agent')),
        PRIMARY KEY(group_id, member_id, member_kind)
      );
    `)
    const stmt = db.prepare(
      `INSERT INTO messenger_groups(id, handle, name, created_by, created_at, has_docs_box, visibility, master_agent_id)
       VALUES (?, ?, ?, 'admin', ?, ?, ?, ?)`,
    )
    for (const g of groups) {
      stmt.run(g.id, g.handle, g.name, g.created_at, g.has_docs_box, g.visibility, g.master_agent_id ?? null)
    }
  } finally {
    db.close()
  }
}

describe("Portal fallback units from messenger_groups (has_docs_box=1)", () => {
  let rootNoUnits: string
  let rootWithUnits: string
  let dbPathNoUnits: string
  let dbPathWithUnits: string

  beforeAll(() => {
    rootNoUnits = fs.mkdtempSync(path.join(os.tmpdir(), "adk-portal-group-units-"))
    const companyDir = path.join(rootNoUnits, "data-company", "democo")
    fs.mkdirSync(path.join(companyDir, "dev"), { recursive: true })
    fs.writeFileSync(
      path.join(companyDir, "adk-company.json"),
      JSON.stringify({ schemaVersion: 1, title: "DemoCo", docs: { include: ["dev"] } }, null, 2),
    )
    fs.writeFileSync(path.join(companyDir, "dev", "readme.md"), "# Dev\n\nDev docs.\n")

    dbPathNoUnits = path.join(rootNoUnits, "messenger.db")
    createMessengerDbWithGroups(dbPathNoUnits, [
      {
        id: "g-open",
        handle: "engineering",
        name: "엔지니어링",
        created_at: 1000,
        has_docs_box: 1,
        visibility: "open",
      },
      {
        id: "g-nodocs",
        handle: "casual",
        name: "자유",
        created_at: 2000,
        has_docs_box: 0,
        visibility: "open",
      },
      {
        id: "g-restricted",
        handle: "finance",
        name: "재무팀",
        created_at: 3000,
        has_docs_box: 1,
        visibility: "restricted",
      },
    ])

    rootWithUnits = fs.mkdtempSync(path.join(os.tmpdir(), "adk-portal-explicit-units-"))
    const companyDir2 = path.join(rootWithUnits, "data-company", "democo2")
    fs.mkdirSync(path.join(companyDir2, "custom"), { recursive: true })
    fs.writeFileSync(
      path.join(companyDir2, "adk-company.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          title: "DemoCo2",
          docs: { include: ["custom"] },
          units: [
            {
              id: "custom-unit",
              label: "커스텀",
              kind: "department",
              visibility: "open",
              docs: [{ source: "company", path: "custom" }],
            },
          ],
        },
        null,
        2,
      ),
    )
    fs.writeFileSync(path.join(companyDir2, "custom", "index.md"), "# Custom\n")
    dbPathWithUnits = path.join(rootWithUnits, "messenger.db")
    createMessengerDbWithGroups(dbPathWithUnits, [
      {
        id: "g-db-only",
        handle: "db-only",
        name: "DB그룹",
        created_at: 1000,
        has_docs_box: 1,
        visibility: "open",
      },
    ])
  })

  afterAll(() => {
    fs.rmSync(rootNoUnits, { recursive: true, force: true })
    fs.rmSync(rootWithUnits, { recursive: true, force: true })
  })

  it("synthesizes units[] from messenger_groups(has_docs_box=1) in order and preserves restricted visibility when adk-company.json has no units[]", async () => {
    const app = await createServer({
      root: rootNoUnits,
      port: 0,
      host: "127.0.0.1",
      messenger: { dbPath: dbPathNoUnits },
    })
    try {
      const secret = "test-proxy-secret"
      ;(app as any).proxySecret = secret
      // Seed real DB membership for finance-member and eng-only-member
      const db = new DatabaseSync(dbPathNoUnits)
      db.prepare("INSERT OR IGNORE INTO messenger_group_members(group_id, member_id, member_kind) VALUES ('g-open', 'finuser', 'human')").run()
      db.prepare("INSERT OR IGNORE INTO messenger_group_members(group_id, member_id, member_kind) VALUES ('g-restricted', 'finuser', 'human')").run()
      db.prepare("INSERT OR IGNORE INTO messenger_group_members(group_id, member_id, member_kind) VALUES ('g-open', 'enguser', 'human')").run()
      db.close()

      // Verified caller belongs to finance in DB so both open + restricted units are visible in /api/portal
      const res = await app.inject({
        method: "GET",
        url: "/api/portal",
        headers: {
          host: "localhost:0",
          "x-naia-proxy-secret": secret,
          "x-naia-peer": "127.0.0.1",
          "x-naia-local": "1",
          "x-naia-gate-verified": "1",
          "x-ax-account-key": "finuser",
        },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      expect(Array.isArray(body.units)).toBe(true)
      expect(body.units.map((u: any) => u.id)).toEqual(["base", "engineering", "finance"])
      expect(body.units[1]).toMatchObject({
        id: "engineering",
        label: "엔지니어링",
        kind: "department",
        visibility: "open",
        docs: [
          { source: "adk", path: "engineering" },
          { source: "adk", path: "common/engineering" },
          { source: "company", path: "engineering" },
        ],
      })
      expect(body.units[2]).toMatchObject({
        id: "finance",
        label: "재무팀",
        kind: "department",
        visibility: "restricted",
        docs: [
          { source: "adk", path: "finance" },
          { source: "adk", path: "common/finance" },
          { source: "company", path: "finance" },
        ],
      })

      // Unauthorized caller (even with forged x-ax-caller-groups) should not see the restricted unit
      const unauthRes = await app.inject({
        method: "GET",
        url: "/api/portal",
        headers: {
          host: "localhost:0",
          "x-naia-proxy-secret": secret,
          "x-naia-gate-verified": "1",
          "x-ax-account-key": "enguser",
          "x-ax-caller-groups": "engineering,finance",
        },
      })
      expect(unauthRes.statusCode).toBe(200)
      const unauthBody = unauthRes.json()
      expect(unauthBody.units.map((u: any) => u.id)).toEqual(["base", "engineering"])
    } finally {
      await app.close()
    }
  })

  it("merges explicit adk-company.json units[] with messenger_groups(has_docs_box=1) into a single SSOT", async () => {
    const app = await createServer({
      root: rootWithUnits,
      port: 0,
      host: "127.0.0.1",
      messenger: { dbPath: dbPathWithUnits },
    })
    try {
      const res = await app.inject({
        method: "GET",
        url: "/api/portal",
        headers: { host: "localhost:0" },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      expect(body.units.map((u: any) => u.id)).toEqual(["base", "custom-unit", "db-only"])
    } finally {
      await app.close()
    }
  })
})
