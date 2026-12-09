import { describe, it, expect, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { createServer } from "../src/server.js"

describe("NAIA Team Phase 1 — Fresh-Tenant Onboarding & Full Security RBAC", () => {
  let root: string
  let dbPath: string
  let tokensFile: string
  const proxySecret = "phase1-test-proxy-secret"
  const nonMemberAgentToken = "tok-agent-dev-only"
  const stratAgentToken = "tok-test-agent-strategy-member"

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "naia-team-phase1-"))
    fs.mkdirSync(path.join(root, "docs"), { recursive: true })
    dbPath = path.join(root, "data-company", "messenger", "messenger.db")
    tokensFile = path.join(root, "agent-tokens.json")
    const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
    fs.writeFileSync(
      tokensFile,
      JSON.stringify({
        [sha256(nonMemberAgentToken)]: "devbot",
        [sha256(stratAgentToken)]: "stratbot",
      }),
    )
  })

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  const humanHeaders = (accountKey: string, extra: Record<string, string> = {}) => ({
    host: "localhost:0",
    "x-naia-proxy-secret": proxySecret,
    "x-naia-peer": "127.0.0.1",
    "x-naia-local": "1",
    "x-naia-origin-ok": "1",
    "x-naia-gate-verified": "1",
    "x-ax-account-key": accountKey,
    ...extra,
  })

  it("executes full fresh-tenant lifecycle: team bootstrap, invite accept, group RBAC (H-01), full portal/notes/favorites/agent RBAC (H-02/H-04)", async () => {
    const app = await createServer({
      root,
      port: 0,
      host: "127.0.0.1",
      messenger: { dbPath, tokensFile },
    })
    ;(app as any).proxySecret = proxySecret

    try {
      // 1. Fresh tenant team creation by ceo -> auto-bootstraps preset channels, groups, and tenant-scoped docs
      const createTeamRes = await app.inject({
        method: "POST",
        url: "/api/portal/teams",
        headers: humanHeaders("ceo", { "content-type": "application/json" }),
        payload: { name: "Acme AI", slug: "acme-ai", execution_mode: "local_bridge", preset: "product" },
      })
      expect(createTeamRes.statusCode).toBe(201)
      expect(fs.existsSync(path.join(root, "data-tenants", "acme-ai", "docs", "base", "index.md"))).toBe(true)
      expect(fs.existsSync(path.join(root, "data-tenants", "acme-ai", "docs", "product", "index.md"))).toBe(true)

      const verifyDb = new DatabaseSync(dbPath)
      const tenantChNames = (
        verifyDb.prepare("SELECT name FROM channels WHERE team_slug = ? AND deleted_at IS NULL").all("acme-ai") as Array<{ name: string }>
      ).map((r) => r.name)
      verifyDb.close()
      expect(tenantChNames).toContain("일반")
      expect(tenantChNames).toContain("업무-요청")
      expect(tenantChNames).toContain("기획-스펙")
      expect(tenantChNames).toContain("개발-리뷰")

      // Tenant-seeded channels do NOT leak into global unscoped /channels
      const chRes = await app.inject({
        method: "GET",
        url: "/api/portal/messenger/channels",
        headers: humanHeaders("ceo"),
      })
      expect(chRes.statusCode).toBe(200)
      const chNames = (chRes.json() as any[]).map((c) => c.name)
      expect(chNames).not.toContain("기획-스펙")

      // 2. Invite staff and accept invite
      const inviteRes = await app.inject({
        method: "POST",
        url: "/api/portal/teams/acme-ai/invites",
        headers: humanHeaders("ceo", { "content-type": "application/json" }),
        payload: { role: "member" },
      })
      expect(inviteRes.statusCode).toBe(201)
      const inviteToken = inviteRes.json().invite_token
      expect(typeof inviteToken).toBe("string")

      const acceptRes = await app.inject({
        method: "POST",
        url: "/api/portal/teams/acme-ai/invites/accept",
        headers: humanHeaders("staff", { "content-type": "application/json" }),
        payload: { invite_token: inviteToken },
      })
      expect(acceptRes.statusCode).toBe(200)

      // 3. CEO creates open groups (business, dev, marketing-ops) and restricted group (strategy)
      for (const g of [
        { handle: "business", name: "사업", visibility: "open", members: [{ member_id: "ceo", member_kind: "human" }, { member_id: "staff", member_kind: "human" }] },
        { handle: "dev", name: "개발", visibility: "open", members: [{ member_id: "ceo", member_kind: "human" }, { member_id: "staff", member_kind: "human" }] },
        { handle: "marketing-ops", name: "마켓팅/운영", visibility: "open", members: [{ member_id: "ceo", member_kind: "human" }, { member_id: "staff", member_kind: "human" }] },
        { handle: "strategy", name: "전략", visibility: "restricted", members: [{ member_id: "ceo", member_kind: "human" }, { member_id: "stratbot", member_kind: "agent" }] },
      ]) {
        const res = await app.inject({
          method: "POST",
          url: "/api/portal/messenger/groups",
          headers: humanHeaders("ceo", { "content-type": "application/json" }),
          payload: { ...g, has_docs_box: true },
        })
        expect(res.statusCode).toBe(201)
        expect(fs.existsSync(path.join(root, "docs", g.handle, "index.md"))).toBe(true)
      }

      // Seed a secret strategy doc + note + favorite as CEO
      fs.writeFileSync(path.join(root, "docs", "strategy", "secret-plan.md"), "# Strategy Secret\n\nTOP_SECRET_STRATEGY_2026\n")
      const ceoNoteRes = await app.inject({
        method: "POST",
        url: "/api/portal/notes",
        headers: humanHeaders("ceo", { "content-type": "application/json" }),
        payload: { source: "adk", path: "strategy/secret-plan.md", body: "Confidential board note" },
      })
      expect(ceoNoteRes.statusCode).toBe(201)
      const secretNoteId = ceoNoteRes.json().note.id

      const ceoFavRes = await app.inject({
        method: "POST",
        url: "/api/portal/favorites",
        headers: humanHeaders("ceo", { "content-type": "application/json" }),
        payload: { source: "adk", path: "strategy/secret-plan.md" },
      })
      expect(ceoFavRes.statusCode).toBe(200)

      // 4. H-01 Group RBAC: staff cannot see/mutate @strategy or escalate via 2-step POST->PATCH
      const ceoGroups = (await app.inject({ method: "GET", url: "/api/portal/messenger/groups", headers: humanHeaders("ceo") })).json().groups as any[]
      const strategyGroup = ceoGroups.find((g) => g.handle === "strategy")
      expect(strategyGroup).toBeTruthy()

      const staffGroups = (await app.inject({ method: "GET", url: "/api/portal/messenger/groups", headers: humanHeaders("staff") })).json().groups as any[]
      expect(staffGroups.some((g) => g.handle === "strategy")).toBe(false)

      const selfAdd = await app.inject({
        method: "POST",
        url: `/api/portal/messenger/groups/${strategyGroup.id}/members`,
        headers: humanHeaders("staff", { "content-type": "application/json" }),
        payload: { member_id: "staff", member_kind: "human" },
      })
      expect(selfAdd.statusCode).toBe(403)

      const flipOpen = await app.inject({
        method: "PATCH",
        url: `/api/portal/messenger/groups/${strategyGroup.id}`,
        headers: humanHeaders("staff", { "content-type": "application/json" }),
        payload: { visibility: "open" },
      })
      expect(flipOpen.statusCode).toBe(403)

      const delStrat = await app.inject({
        method: "DELETE",
        url: `/api/portal/messenger/groups/${strategyGroup.id}`,
        headers: humanHeaders("staff"),
      })
      expect(delStrat.statusCode).toBe(403)

      // 2-step privilege escalation attempt: create open(has_docs_box=false) then PATCH has_docs_box=true
      const staffOpenGrp = await app.inject({
        method: "POST",
        url: "/api/portal/messenger/groups",
        headers: humanHeaders("staff", { "content-type": "application/json" }),
        payload: { handle: "lunch", name: "점심", has_docs_box: false, visibility: "open" },
      })
      expect(staffOpenGrp.statusCode).toBe(201)
      const escalateDocs = await app.inject({
        method: "PATCH",
        url: `/api/portal/messenger/groups/${staffOpenGrp.json().id}`,
        headers: humanHeaders("staff", { "content-type": "application/json" }),
        payload: { has_docs_box: true },
      })
      expect(escalateDocs.statusCode).toBe(403)

      // Side-team self-promotion attempt must NOT grant global workspace admin
      const sideTeamRes = await app.inject({
        method: "POST",
        url: "/api/portal/teams",
        headers: humanHeaders("staff", { "content-type": "application/json" }),
        payload: { name: "Side Team", slug: "side-team", execution_mode: "local_bridge", preset: "solo" },
      })
      expect(sideTeamRes.statusCode).toBe(201)
      const staffGroupsAfterSideTeam = (await app.inject({ method: "GET", url: "/api/portal/messenger/groups", headers: humanHeaders("staff") })).json().groups as any[]
      expect(staffGroupsAfterSideTeam.some((g) => g.handle === "strategy")).toBe(false)
      const selfAddAfterSideTeam = await app.inject({
        method: "POST",
        url: `/api/portal/messenger/groups/${strategyGroup.id}/members`,
        headers: humanHeaders("staff", { "content-type": "application/json" }),
        payload: { member_id: "staff", member_kind: "human" },
      })
      expect(selfAddAfterSideTeam.statusCode).toBe(403)

      // 5. H-02 Full Portal RBAC: ceo sees 5 tabs, staff sees 4 tabs & gets 404 on every direct endpoint
      const ceoPortal = (await app.inject({ method: "GET", url: "/api/portal", headers: humanHeaders("ceo") })).json()
      expect(ceoPortal.units.map((u: any) => u.id)).toEqual(["base", "business", "dev", "marketing-ops", "strategy"])

      const staffSpoofHeaders = humanHeaders("staff", { "x-ax-caller-groups": "strategy" })
      const staffPortal = (await app.inject({ method: "GET", url: "/api/portal", headers: staffSpoofHeaders })).json()
      expect(staffPortal.units.map((u: any) => u.id)).toEqual(["base", "business", "dev", "marketing-ops"])

      const staffSearch = (await app.inject({ method: "GET", url: "/api/portal/search?q=TOP_SECRET_STRATEGY_2026", headers: staffSpoofHeaders })).json()
      expect(JSON.stringify(staffSearch)).not.toContain("secret-plan.md")

      for (const blockedUrl of [
        "/api/portal/doc?source=adk&path=strategy/secret-plan.md",
        "/api/portal/text?source=adk&path=strategy/secret-plan.md",
        "/api/portal/asset?source=adk&path=strategy/secret-plan.md",
        "/api/portal/folder?source=adk&path=strategy",
        `/api/portal/notes/${secretNoteId}`,
      ]) {
        const res = await app.inject({ method: "GET", url: blockedUrl, headers: staffSpoofHeaders })
        expect(res.statusCode, `Expected 404 for ${blockedUrl}`).toBe(404)
      }

      const staffNotesList = (await app.inject({ method: "GET", url: "/api/portal/notes", headers: staffSpoofHeaders })).json()
      expect(staffNotesList.notes).toEqual([])

      const staffCounts = (await app.inject({ method: "GET", url: "/api/portal/notes/counts", headers: staffSpoofHeaders })).json()
      expect(Object.keys(staffCounts)).toEqual([])

      const staffFavs = (await app.inject({ method: "GET", url: "/api/portal/favorites", headers: staffSpoofHeaders })).json()
      expect(staffFavs.items).toEqual([])

      const staffWriteBlocked = await app.inject({
        method: "POST",
        url: "/api/portal/doc?source=adk&path=strategy/hack.md",
        headers: humanHeaders("staff", { "content-type": "application/json" }),
        payload: { content: "# Hack" },
      })
      expect(staffWriteBlocked.statusCode).toBe(404)

      // 6. H-04 Agent RBAC: non-member agent 404; stratbot delegated by staff (human ∩ agent) 404; stratbot alone 200
      const devBotRes = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=adk&path=strategy/secret-plan.md",
        headers: { host: "localhost:0", "x-ax-agent-token": nonMemberAgentToken },
      })
      expect(devBotRes.statusCode).toBe(404)

      const delegatedDenied = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=adk&path=strategy/secret-plan.md",
        headers: humanHeaders("staff", { "x-ax-agent-token": stratAgentToken }),
      })
      expect(delegatedDenied.statusCode).toBe(404)

      const stratBotDirect = await app.inject({
        method: "GET",
        url: "/api/portal/doc?source=adk&path=strategy/secret-plan.md",
        headers: { host: "localhost:0", "x-ax-agent-token": stratAgentToken },
      })
      expect(stratBotDirect.statusCode).toBe(200)
      expect(stratBotDirect.body).toContain("TOP_SECRET_STRATEGY_2026")
    } finally {
      await app.close()
    }
  })
})
