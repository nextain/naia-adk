import fs from "node:fs"
import path from "node:path"
import { safeUserKey } from "@naia-adk/core"

export type PersonalScheduleDelegatePolicy = Record<string, string[]>

export const PERSONAL_SCHEDULE_DELEGATES_ENV = "NAIA_PERSONAL_SCHEDULE_DELEGATES"

const AGENT_ROLE_RE = /^[a-z][a-z0-9_-]{0,63}$/

const DEFAULT_POLICY: PersonalScheduleDelegatePolicy = { alpha: ["luke"] }

function isValidPolicyShape(value: unknown): value is PersonalScheduleDelegatePolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  for (const [role, owners] of Object.entries(value as Record<string, unknown>)) {
    if (!AGENT_ROLE_RE.test(role) || !Array.isArray(owners)) return false
    for (const owner of owners) {
      if (typeof owner !== "string") return false
      try {
        safeUserKey(owner)
      } catch {
        return false
      }
    }
  }
  return true
}

function normalizePolicy(value: PersonalScheduleDelegatePolicy): PersonalScheduleDelegatePolicy {
  const out: PersonalScheduleDelegatePolicy = {}
  for (const [role, owners] of Object.entries(value)) out[role] = [...owners]
  return out
}

/**
 * Resolve the effective delegation policy. Explicit `override` wins; otherwise
 * `NAIA_PERSONAL_SCHEDULE_DELEGATES` is parsed. Absent both → `{ alpha: ["luke"] }`.
 * Malformed/invalid input fails closed to `{}` with a warning.
 */
export function parsePersonalScheduleDelegates(
  rawEnv?: string,
  override?: PersonalScheduleDelegatePolicy,
): PersonalScheduleDelegatePolicy {
  if (override !== undefined) {
    if (!isValidPolicyShape(override)) {
      console.warn("[personal-schedule-delegation] invalid delegates override; failing closed")
      return {}
    }
    return normalizePolicy(override)
  }
  const raw = rawEnv ?? process.env[PERSONAL_SCHEDULE_DELEGATES_ENV]
  if (raw === undefined || raw.trim() === "") return { ...DEFAULT_POLICY }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isValidPolicyShape(parsed)) {
      console.warn("[personal-schedule-delegation] invalid NAIA_PERSONAL_SCHEDULE_DELEGATES; failing closed")
      return {}
    }
    return normalizePolicy(parsed)
  } catch {
    console.warn("[personal-schedule-delegation] malformed NAIA_PERSONAL_SCHEDULE_DELEGATES; failing closed")
    return {}
  }
}

export type DelegatedOwnerResult =
  | { ok: true; owner: string }
  | { ok: false; status: 400 | 403; error: string }

/**
 * Resolve the target owner for a delegated agent. When `rawUser` is omitted and
 * the agent has exactly one allowed owner, that owner is the default. Otherwise
 * an explicit, valid user key is required and must be allowlisted.
 */
export function resolveDelegatedOwner(
  agentRole: string,
  rawUser: unknown,
  policy: PersonalScheduleDelegatePolicy,
): DelegatedOwnerResult {
  const allowed = policy[agentRole]
  if (rawUser === undefined || rawUser === null || (typeof rawUser === "string" && rawUser.trim() === "")) {
    if (Array.isArray(allowed) && allowed.length === 1) {
      return { ok: true, owner: allowed[0] }
    }
    return { ok: false, status: 400, error: "invalid-user" }
  }
  let owner: string
  try {
    owner = safeUserKey(rawUser)
  } catch {
    return { ok: false, status: 400, error: "invalid-user" }
  }
  if (!Array.isArray(allowed) || !allowed.includes(owner)) {
    return { ok: false, status: 403, error: "personal-schedule-delegation-forbidden" }
  }
  return { ok: true, owner }
}

export interface PersonalScheduleAuditRecord {
  actorAgent: string
  targetUser: string
  method: string
  itemId?: string
  beforeRevision?: string
  afterRevision?: string
  status: number
  outcome: "ok" | "denied" | "error"
  error?: string
}

/**
 * Append one JSONL audit line. Creates the parent dir as needed and never
 * throws: failures are logged and the primary response is unaffected.
 */
export function appendPersonalScheduleAudit(auditFile: string, record: PersonalScheduleAuditRecord): void {
  try {
    const dir = path.dirname(auditFile)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      actorAgent: record.actorAgent,
      targetUser: record.targetUser,
      method: record.method,
      itemId: record.itemId ?? null,
      beforeRevision: record.beforeRevision ?? null,
      afterRevision: record.afterRevision ?? null,
      status: record.status,
      outcome: record.outcome,
      ...(record.error !== undefined ? { error: record.error } : {}),
    })
    fs.appendFileSync(auditFile, `${line}\n`, { mode: 0o600 })
  } catch (error) {
    console.warn("[personal-schedule-delegation] audit append failed", String((error as Error)?.message ?? error))
  }
}
