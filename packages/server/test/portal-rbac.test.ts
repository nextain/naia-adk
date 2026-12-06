import { describe, it, expect, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createServer } from "../src/server.js"

describe("Portal RBAC for restricted units", () => {
  let root: string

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
  })

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("hides restricted unit docs in /api/portal, returns 404 in /api/portal/doc, and excludes from /api/portal/search for unauthorized callers (including Confused Deputy)", async () => {
    const app = await createServer({ root, port: 0, host: "127.0.0.1" })
    try {
      // Confused Deputy: caller only in dev, agent in dev + finance-team
      const headers = {
        host: "localhost:0",
        "x-ax-caller-groups": "dev",
        "x-ax-agent-groups": "dev,finance-team",
      }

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
      const searchHits = searchRes.json()
      expect(JSON.stringify(searchHits)).not.toContain("payroll.md")
    } finally {
      await app.close()
    }
  })

  it("allows restricted unit docs when caller ∩ agent intersection includes the unit groupHandle", async () => {
    const app = await createServer({ root, port: 0, host: "127.0.0.1" })
    try {
      const headers = {
        host: "localhost:0",
        "x-ax-caller-groups": "dev,finance-team",
        "x-ax-agent-groups": "dev,finance-team",
      }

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

    const app = await createServer({ root, port: 0, host: "127.0.0.1" })
    try {
      const blockedAnon = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=company:testco&path=finance/payroll.md",
        headers: {
          host: "localhost:0",
          "x-ax-caller-groups": "dev",
          "x-ax-agent-groups": "dev,finance-team",
        },
      })
      expect(blockedAnon.statusCode).toBe(404)

      const blockedVerified = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=company:testco&path=finance/payroll.md",
        headers: {
          host: "localhost:0",
          "x-naia-gate-verified": "1",
          "x-ax-account-key": "employee1",
          "x-ax-caller-groups": "dev",
          "x-ax-agent-groups": "finance-team",
        },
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
        callerGroups: ["dev"],
        agentGroups: ["dev", "finance-team"],
      })
      expect(typeof lines[0].ts).toBe("string")
      expect(Number.isFinite(Date.parse(lines[0].ts))).toBe(true)

      expect(lines[1]).toMatchObject({
        action: "restricted_doc_denied",
        caller: "employee1",
        source: "company:testco",
        path: "finance/payroll.md",
        callerGroups: ["dev"],
        agentGroups: ["finance-team"],
      })
    } finally {
      await app.close()
    }
  })
})
