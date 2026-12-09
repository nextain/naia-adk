import { describe, it, expect, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { createServer } from "../src/server.js"
import { MessengerStore } from "../src/messenger-store.js"

describe("Portal RBAC for restricted units", () => {
  let root: string
  let dbPath: string
  let tokensFile: string
  const financeAgentToken = "tok-test-finance-agent-secret"
  const devOnlyAgentToken = "tok-dev-agent-secret"

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "adk-portal-rbac-"))
    const companyDir = path.join(root, "data-company", "testco")
    fs.mkdirSync(path.join(companyDir, "dev"), { recursive: true })
    fs.mkdirSync(path.join(companyDir, "finance"), { recursive: true })

    fs.writeFileSync(
      path.join(companyDir, "adk-company.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          title: "TestCo",
          docs: { include: ["dev", "finance"] },
          units: [
            {
              id: "dev",
              label: { ko: "개발", en: "Dev" },
              kind: "department",
              visibility: "open",
              docs: [{ source: "company", path: "dev/" }],
            },
            {
              id: "admin-finance",
              label: { ko: "재무", en: "Finance" },
              kind: "department",
              visibility: "restricted",
              groupHandle: "finance-team",
              docs: [{ source: "company", path: "finance/" }],
            },
          ],
        },
        null,
        2,
      ),
    )

    fs.writeFileSync(path.join(companyDir, "dev", "guide.md"), "# Dev Guide\n\nOpen developer documentation.\n")
    fs.writeFileSync(
      path.join(companyDir, "finance", "payroll.md"),
      "# Payroll Secret\n\nConfidential payroll2026 figures.\n",
    )

    dbPath = path.join(root, "data-company", "messenger", "messenger.db")
    const prevAdmins = process.env.NAIA_ADMIN_ACCOUNTS
    process.env.NAIA_ADMIN_ACCOUNTS = "cfo"
    const store = new MessengerStore(dbPath)
    try {
      store.createGroup(
        {
          handle: "dev",
          name: "개발",
          has_docs_box: true,
          visibility: "open",
          members: [
            { member_id: "employee1", member_kind: "human" },
            { member_id: "cfo", member_kind: "human" },
            { member_id: "finbot", member_kind: "agent" },
            { member_id: "devbot", member_kind: "agent" },
          ],
        },
        { id: "cfo", kind: "human" },
      )
      store.createGroup(
        {
          handle: "finance-team",
          name: "재무팀",
          has_docs_box: true,
          visibility: "restricted",
          members: [
            { member_id: "cfo", member_kind: "human" },
            { member_id: "finbot", member_kind: "agent" },
          ],
        },
        { id: "cfo", kind: "human" },
      )
    } finally {
      store.close()
      if (prevAdmins === undefined) delete process.env.NAIA_ADMIN_ACCOUNTS
      else process.env.NAIA_ADMIN_ACCOUNTS = prevAdmins
    }

    tokensFile = path.join(root, "agent-tokens.json")
    const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
    fs.writeFileSync(
      tokensFile,
      JSON.stringify({
        [sha256(financeAgentToken)]: "finbot",
        [sha256(devOnlyAgentToken)]: "devbot",
      }),
    )
  })

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  const trustedHeaders = (app: any, extra: Record<string, string> = {}) => {
    const secret = "test-proxy-secret"
    ;(app as any).proxySecret = secret
    return {
      host: "localhost:0",
      "x-naia-proxy-secret": secret,
      "x-naia-peer": "127.0.0.1",
      "x-naia-local": "1",
      "x-naia-origin-ok": "1",
      ...extra,
    }
  }

  it("hides restricted unit docs in /api/portal, returns 404 in /api/portal/doc & /folder, ignores forged group headers, and blocks Confused Deputy", async () => {
    const app = await createServer({
      root,
      port: 0,
      host: "127.0.0.1",
      messenger: { dbPath, tokensFile },
    })
    try {
      // Confused Deputy: human employee1 (only in dev) + finbot (in dev + finance-team) + forged headers
      const headers = trustedHeaders(app, {
        "x-naia-gate-verified": "1",
        "x-ax-account-key": "employee1",
        "x-ax-agent-token": financeAgentToken,
        "x-ax-caller-groups": "dev,finance-team",
        "x-ax-agent-groups": "dev,finance-team",
      })

      const portalRes = await app.inject({ method: "GET", url: "/api/portal", headers })
      expect(portalRes.statusCode).toBe(200)
      const portalBody = portalRes.json()
      const unitIds = (portalBody.units ?? []).map((u: any) => u.id)
      expect(unitIds).toContain("dev")
      expect(unitIds).not.toContain("admin-finance")
      const companySource = portalBody.sources.find((s: any) => s.id === "company:testco")
      const treeJson = JSON.stringify(companySource?.tree ?? [])
      expect(treeJson).toContain("guide.md")
      expect(treeJson).not.toContain("payroll.md")

      const docBlocked = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=company:testco&path=finance/payroll.md",
        headers,
      })
      expect(docBlocked.statusCode).toBe(404)

      const folderBlocked = await app.inject({
        method: "GET",
        url: "/api/portal/folder?source=company:testco&path=finance",
        headers,
      })
      expect(folderBlocked.statusCode).toBe(404)

      const docAllowed = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=company:testco&path=dev/guide.md",
        headers,
      })
      expect(docAllowed.statusCode).toBe(200)

      const searchRes = await app.inject({
        method: "GET",
        url: "/api/portal/search?q=payroll2026",
        headers,
      })
      expect(searchRes.statusCode).toBe(200)
      expect(JSON.stringify(searchRes.json())).not.toContain("payroll.md")

      // Non-member agent alone is also blocked
      const agentBlocked = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=company:testco&path=finance/payroll.md",
        headers: {
          host: "localhost:0",
          "x-ax-agent-token": devOnlyAgentToken,
        },
      })
      expect(agentBlocked.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })

  it("allows restricted unit docs when verified human ∩ verified agent DB membership includes the unit groupHandle", async () => {
    const app = await createServer({
      root,
      port: 0,
      host: "127.0.0.1",
      messenger: { dbPath, tokensFile },
    })
    try {
      const headers = trustedHeaders(app, {
        "x-naia-gate-verified": "1",
        "x-ax-account-key": "cfo",
        "x-ax-agent-token": financeAgentToken,
      })

      const portalRes = await app.inject({ method: "GET", url: "/api/portal", headers })
      expect(portalRes.statusCode).toBe(200)
      const portalBody = portalRes.json()
      const unitIds = (portalBody.units ?? []).map((u: any) => u.id)
      expect(unitIds).toContain("admin-finance")
      const companySource = portalBody.sources.find((s: any) => s.id === "company:testco")
      expect(JSON.stringify(companySource?.tree ?? [])).toContain("payroll.md")

      const docAllowed = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=company:testco&path=finance/payroll.md",
        headers,
      })
      expect(docAllowed.statusCode).toBe(200)
      expect(docAllowed.body).toContain("payroll2026")

      const searchRes = await app.inject({
        method: "GET",
        url: "/api/portal/search?q=payroll2026",
        headers,
      })
      expect(searchRes.statusCode).toBe(200)
      expect(JSON.stringify(searchRes.json())).toContain("payroll.md")
    } finally {
      await app.close()
    }
  })

  it("appends a JSONL audit entry to .agents/work/state/docs-rbac-audit.jsonl when GET /api/portal/doc blocks a restricted document", async () => {
    const auditPath = path.join(root, ".agents", "work", "state", "docs-rbac-audit.jsonl")
    fs.rmSync(auditPath, { force: true })

    const app = await createServer({
      root,
      port: 0,
      host: "127.0.0.1",
      messenger: { dbPath, tokensFile },
    })
    try {
      const blockedAnon = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=company:testco&path=finance/payroll.md",
        headers: {
          host: "localhost:0",
          "x-ax-caller-groups": "finance-team",
        },
      })
      expect(blockedAnon.statusCode).toBe(404)

      const blockedVerified = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=company:testco&path=finance/payroll.md",
        headers: trustedHeaders(app, {
          "x-naia-gate-verified": "1",
          "x-ax-account-key": "employee1",
          "x-ax-agent-token": financeAgentToken,
        }),
      })
      expect(blockedVerified.statusCode).toBe(404)

      expect(fs.existsSync(auditPath)).toBe(true)
      const lines = fs
        .readFileSync(auditPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      expect(lines).toHaveLength(2)

      expect(lines[0]).toMatchObject({
        action: "restricted_doc_denied",
        caller: "anonymous",
        source: "company:testco",
        path: "finance/payroll.md",
        callerGroups: [],
        agentGroups: [],
      })
      expect(typeof lines[0].ts).toBe("string")
      expect(Number.isFinite(Date.parse(lines[0].ts))).toBe(true)

      expect(lines[1]).toMatchObject({
        action: "restricted_doc_denied",
        caller: "employee1+agent:finbot",
        source: "company:testco",
        path: "finance/payroll.md",
        callerGroups: ["dev"],
        agentGroups: ["dev", "finance-team"],
      })
    } finally {
      await app.close()
    }
  })
})
