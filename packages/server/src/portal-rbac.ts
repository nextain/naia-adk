import type { FastifyRequest } from "fastify"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import {
  validateCompanyConfig,
  resolveEffectiveUnitIds,
  type CompanyUnitConfig,
} from "@naia-adk/core"

export class PortalRbacError extends Error {
  readonly statusCode: number
  constructor(statusCode: number, message: string) {
    super(message)
    this.name = "PortalRbacError"
    this.statusCode = statusCode
  }
}

const ACCOUNT_KEY_RE = /^[a-z][a-z0-9-]{1,31}$/
const AGENT_ROLE_RE = /^[a-z][a-z0-9_-]{0,63}$/

export const WELL_KNOWN_GROUP_DOC_PATHS: Record<string, Array<{ source: string; path: string }>> = {
  dev: [{ source: "adk", path: "developer" }],
  "marketing-ops": [
    { source: "adk", path: "brand-marketing" },
    { source: "adk", path: "marketing" },
  ],
  marketing: [
    { source: "adk", path: "brand-marketing" },
    { source: "adk", path: "marketing" },
  ],
}

export function mergeUnitDocBindings(
  handle: string,
  configUnit: CompanyUnitConfig | undefined,
): Array<{ source: string; path: string }> {
  const seen = new Set<string>()
  const bindings: Array<{ source: string; path: string }> = []
  const pushUnique = (item: { source: string; path: string }) => {
    const key = `${item.source}:${item.path}`
    if (seen.has(key)) return
    seen.add(key)
    bindings.push(item)
  }
  const normHandle = handle.normalize("NFC").toLowerCase()
  for (const d of configUnit?.docs ?? []) pushUnique(d)
  for (const d of WELL_KNOWN_GROUP_DOC_PATHS[normHandle] ?? []) pushUnique(d)
  if (normHandle === "base") {
    pushUnique({ source: "adk", path: "common" })
    pushUnique({ source: "adk", path: "base" })
    pushUnique({ source: "company", path: "base" })
  }
  pushUnique({ source: "adk", path: normHandle })
  pushUnique({ source: "adk", path: `common/${normHandle}` })
  pushUnique({ source: "company", path: normHandle })
  return bindings
}

function isMissingTableError(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err ?? "").toLowerCase()
  return msg.includes("no such table")
}

export function readDocsUnitsFromMessengerDb(
  dbPath: string | undefined,
  teamSlug?: string | null,
): CompanyUnitConfig[] {
  if (!dbPath || !fs.existsSync(dbPath)) return []
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec("PRAGMA busy_timeout = 5000")
    const hasTeamSlugCol = (
      db.prepare("PRAGMA table_info(messenger_groups)").all() as Array<{ name?: string }>
    ).some((c) => c.name === "team_slug")
    if (!hasTeamSlugCol && teamSlug) return []
    const rows = (
      hasTeamSlugCol
        ? teamSlug
          ? db
              .prepare(
                "SELECT handle, name, visibility, master_agent_id FROM messenger_groups WHERE has_docs_box = 1 AND team_slug = ? ORDER BY created_at ASC, id ASC",
              )
              .all(teamSlug)
          : db
              .prepare(
                "SELECT handle, name, visibility, master_agent_id FROM messenger_groups WHERE has_docs_box = 1 AND team_slug IS NULL ORDER BY created_at ASC, id ASC",
              )
              .all()
        : db
            .prepare(
              "SELECT handle, name, visibility, master_agent_id FROM messenger_groups WHERE has_docs_box = 1 ORDER BY created_at ASC, id ASC",
            )
            .all()
    ) as Array<{
      handle?: unknown
      name?: unknown
      visibility?: unknown
      master_agent_id?: unknown
    }>
    const seenHandles = new Set<string>()
    const out: CompanyUnitConfig[] = []
    for (const row of rows) {
      const handle = typeof row.handle === "string" ? row.handle.trim().normalize("NFC") : ""
      if (!handle) continue
      const lowerHandle = handle.toLowerCase()
      if (seenHandles.has(lowerHandle)) continue
      seenHandles.add(lowerHandle)
      const label = typeof row.name === "string" && row.name.trim() ? row.name : handle
      const visibility = row.visibility === "restricted" ? "restricted" : "open"
      out.push({
        id: handle,
        label,
        kind: lowerHandle === "base" ? "base" : "department",
        visibility,
        docs: mergeUnitDocBindings(handle, undefined),
      })
    }
    return out
  } catch (err) {
    if (isMissingTableError(err)) return []
    throw new PortalRbacError(503, "RBAC store unavailable")
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

export function loadCompanyUnitsFromRoot(root: string): CompanyUnitConfig[] | undefined {
  const candidates: string[] = []
  const dataCompanyDir = path.join(root, "data-company")
  try {
    if (fs.existsSync(dataCompanyDir) && fs.statSync(dataCompanyDir).isDirectory()) {
      const entries = fs.readdirSync(dataCompanyDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
      for (const dirName of entries) {
        const p = path.join(dataCompanyDir, dirName, "adk-company.json")
        if (fs.existsSync(p)) candidates.push(p)
      }
    }
  } catch {
    // Ignore unreadable data-company directory
  }
  const rootConfig = path.join(root, "adk-company.json")
  if (fs.existsSync(rootConfig)) candidates.push(rootConfig)

  const byKey = new Map<string, CompanyUnitConfig>()
  const order: string[] = []
  for (const configPath of candidates) {
    try {
      const parsed = validateCompanyConfig(JSON.parse(fs.readFileSync(configPath, "utf8")))
      if (!parsed.valid || !Array.isArray(parsed.data.units)) continue
      for (const u of parsed.data.units) {
        const key = u.id.toLowerCase()
        const existing = byKey.get(key)
        if (!existing) {
          order.push(key)
          byKey.set(key, u)
        } else {
          const visibility: "open" | "restricted" =
            existing.visibility === "restricted" || u.visibility === "restricted" ? "restricted" : "open"
          byKey.set(key, {
            ...existing,
            visibility,
            docs: mergeUnitDocBindings(u.id, { ...existing, docs: [...(existing.docs ?? []), ...(u.docs ?? [])] }),
          })
        }
      }
    } catch {
      // Ignore malformed config here; portal config validation handles reporting
    }
  }
  return order.length > 0 ? order.map((k) => byKey.get(k)!) : undefined
}

export function loadProtectedGroupHandlesFromRoot(root: string): Set<string> {
  const out = new Set<string>(["base"])
  const units = loadCompanyUnitsFromRoot(root)
  for (const u of units ?? []) {
    if (typeof u.id === "string" && u.id.trim()) out.add(u.id.trim().normalize("NFC").toLowerCase())
    if (typeof u.groupHandle === "string" && u.groupHandle.trim()) out.add(u.groupHandle.trim().normalize("NFC").toLowerCase())
  }
  return out
}

/**
 * Single merged SSOT for portal units:
 * merges `adk-company.json` units and `messenger_groups(has_docs_box=1)`.
 * On handle collision, `restricted` visibility always wins (fail-closed)
 * and document bindings are unioned.
 */
export function mergePortalUnits(
  configUnits: CompanyUnitConfig[] | undefined,
  dbPath: string | undefined,
  teamSlug?: string | null,
): CompanyUnitConfig[] | undefined {
  const dbUnits = readDocsUnitsFromMessengerDb(dbPath, teamSlug)
  const mergedByKey = new Map<string, CompanyUnitConfig>()
  const order: string[] = []

  for (const cu of configUnits ?? []) {
    const key = cu.id.normalize("NFC").toLowerCase()
    const normalized: CompanyUnitConfig = {
      ...cu,
      docs: key === "base" ? mergeUnitDocBindings(cu.id, cu) : cu.docs,
    }
    if (!mergedByKey.has(key)) order.push(key)
    mergedByKey.set(key, normalized)
  }

  for (const du of dbUnits) {
    const key = du.id.normalize("NFC").toLowerCase()
    const existing = mergedByKey.get(key)
    if (!existing) {
      order.push(key)
      mergedByKey.set(key, du)
    } else {
      const visibility: "open" | "restricted" =
        existing.visibility === "restricted" || du.visibility === "restricted" ? "restricted" : "open"
      mergedByKey.set(key, {
        ...existing,
        label: du.label || existing.label,
        kind: key === "base" ? "base" : existing.kind,
        visibility,
        docs: mergeUnitDocBindings(du.id, existing),
      })
    }
  }

  if (order.length === 0) return undefined
  const result = order.map((k) => mergedByKey.get(k)!)
  const baseIdx = result.findIndex((u) => u.id.toLowerCase() === "base" || u.kind === "base")
  if (baseIdx === -1) {
    result.unshift({
      id: "base",
      label: { ko: "기본", en: "General" },
      kind: "base",
      visibility: "open",
      docs: mergeUnitDocBindings("base", undefined),
    })
  } else if (baseIdx > 0) {
    const [baseUnit] = result.splice(baseIdx, 1)
    result.unshift(baseUnit)
  }
  return result
}

export function verifiedHumanAccountFromRequest(req: FastifyRequest): string | null {
  const trust = (req as any).trust
  if (!trust?.trusted || !trust?.secretValid) return null
  if (req.headers["x-naia-gate-verified"] !== "1") return null
  const raw = req.headers["x-ax-account-key"]
  const account = Array.isArray(raw) ? raw[0] : raw
  if (typeof account !== "string" || !ACCOUNT_KEY_RE.test(account)) return null
  return account
}

export function verifiedAgentRoleFromRequest(
  req: FastifyRequest,
  tokensFile?: string,
): string | null {
  const token = req.headers["x-ax-agent-token"]
  if (token === undefined) return null
  if (typeof token !== "string" || !token || token.includes(",")) {
    throw new PortalRbacError(401, "Invalid agent token")
  }
  const tokenPath = tokensFile ?? process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE
  let roles: Record<string, string> = {}
  try {
    if (!tokenPath) throw new Error("Missing token path")
    roles = JSON.parse(fs.readFileSync(tokenPath, "utf8"))
  } catch {
    throw new PortalRbacError(503, "Agent authentication unavailable")
  }
  const digest = crypto.createHash("sha256").update(token).digest("hex")
  const role = roles[digest]
  if (typeof role !== "string" || !AGENT_ROLE_RE.test(role)) {
    throw new PortalRbacError(401, "Invalid agent token")
  }
  return role
}

export function readMemberGroupsFromMessengerDb(
  dbPath: string | undefined,
  memberId: string | null,
  memberKind: "human" | "agent",
  teamSlug?: string | null,
): string[] {
  if (!dbPath || !memberId || !fs.existsSync(dbPath)) return []
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec("PRAGMA busy_timeout = 5000")
    const hasTeamSlugCol = (
      db.prepare("PRAGMA table_info(messenger_groups)").all() as Array<{ name?: string }>
    ).some((c) => c.name === "team_slug")
    if (!hasTeamSlugCol && teamSlug) return []
    const rows = (
      hasTeamSlugCol
        ? teamSlug
          ? db
              .prepare(
                "SELECT g.handle FROM messenger_groups g JOIN messenger_group_members m ON m.group_id = g.id WHERE LOWER(m.member_id) = LOWER(?) AND m.member_kind = ? AND g.team_slug = ?",
              )
              .all(memberId, memberKind, teamSlug)
          : db
              .prepare(
                "SELECT g.handle FROM messenger_groups g JOIN messenger_group_members m ON m.group_id = g.id WHERE LOWER(m.member_id) = LOWER(?) AND m.member_kind = ? AND g.team_slug IS NULL",
              )
              .all(memberId, memberKind)
        : db
            .prepare(
              "SELECT g.handle FROM messenger_groups g JOIN messenger_group_members m ON m.group_id = g.id WHERE LOWER(m.member_id) = LOWER(?) AND m.member_kind = ?",
            )
            .all(memberId, memberKind)
    ) as Array<{ handle?: unknown }>
    return rows.map((r) => (typeof r.handle === "string" ? r.handle : "")).filter(Boolean)
  } catch (err) {
    if (isMissingTableError(err)) return []
    throw new PortalRbacError(503, "RBAC store unavailable")
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

export interface PortalRbacContext {
  effectiveUnitIds: Set<string>
  caller: string
  callerGroups: string[]
  agentGroups: string[]
  isAgent: boolean
}

export function resolveEffectiveUnitsContext(
  req: FastifyRequest,
  units: CompanyUnitConfig[] | undefined,
  opts: { dbPath?: string; tokensFile?: string; teamSlug?: string | null },
): PortalRbacContext | null {
  // Always validate agent token if supplied, even when there are no restricted units.
  const agentRole = verifiedAgentRoleFromRequest(req, opts.tokensFile)
  if (!units || units.length === 0 || !units.some((u) => u.visibility === "restricted")) {
    return null
  }
  const humanAccount = verifiedHumanAccountFromRequest(req)
  let callerGroups: string[]
  let agentGroups: string[] | undefined
  let caller: string

  if (humanAccount && agentRole) {
    callerGroups = readMemberGroupsFromMessengerDb(opts.dbPath, humanAccount, "human", opts.teamSlug)
    agentGroups = readMemberGroupsFromMessengerDb(opts.dbPath, agentRole, "agent", opts.teamSlug)
    caller = `${humanAccount}+agent:${agentRole}`
  } else if (agentRole) {
    callerGroups = readMemberGroupsFromMessengerDb(opts.dbPath, agentRole, "agent", opts.teamSlug)
    agentGroups = callerGroups
    caller = `agent:${agentRole}`
  } else if (humanAccount) {
    callerGroups = readMemberGroupsFromMessengerDb(opts.dbPath, humanAccount, "human", opts.teamSlug)
    agentGroups = undefined
    caller = humanAccount
  } else {
    callerGroups = []
    agentGroups = undefined
    caller = "anonymous"
  }

  const normHandleKey = (g: string) => g.trim().normalize("NFC").toLowerCase()
  const normUnits = units.map((u) => ({
    ...u,
    ...(u.groupHandle ? { groupHandle: normHandleKey(u.groupHandle) } : { groupHandle: normHandleKey(u.id) }),
  }))
  const effectiveUnitIds = resolveEffectiveUnitIds({
    units: normUnits,
    callerGroupHandles: callerGroups.map(normHandleKey),
    ...(agentGroups !== undefined ? { agentGroupHandles: agentGroups.map(normHandleKey) } : {}),
  })
  return {
    effectiveUnitIds,
    caller,
    callerGroups,
    agentGroups: agentGroups ?? [],
    isAgent: Boolean(agentRole),
  }
}

export function appendDocsRbacAuditLog(
  root: string,
  entry: {
    action: "restricted_doc_denied" | "restricted_publish_denied" | "restricted_storage_denied"
    caller: string
    source: string
    path: string
    callerGroups: string[]
    agentGroups: string[]
  },
): void {
  try {
    const auditPath = path.join(root, ".agents", "work", "state", "docs-rbac-audit.jsonl")
    fs.mkdirSync(path.dirname(auditPath), { recursive: true })
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      ...entry,
    })
    fs.appendFileSync(auditPath, `${line}\n`, "utf8")
  } catch {
    // Best-effort audit logging must never break API responses.
  }
}

export function isDocPathRestrictedForCaller(
  sourceId: string,
  docPath: string,
  units: readonly CompanyUnitConfig[],
  effectiveUnitIds: ReadonlySet<string>,
): boolean {
  const clean = docPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "").normalize("NFC").toLowerCase()
  for (const unit of units) {
    if (unit.visibility !== "restricted") continue
    if (effectiveUnitIds.has(unit.id)) continue
    if (!unit.docs || unit.docs.length === 0) continue
    for (const rule of unit.docs) {
      const sourceMatches =
        rule.source === sourceId || (rule.source === "company" && sourceId.startsWith("company:"))
      if (!sourceMatches) continue
      const cleanRule = rule.path.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "").normalize("NFC").toLowerCase()
      if (cleanRule === "") return true
      if (clean === cleanRule || clean.startsWith(`${cleanRule}/`)) return true
    }
  }
  return false
}
