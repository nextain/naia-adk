import fs from "node:fs"
import path from "node:path"
import { validateCompanyConfig } from "@naia-adk/core"

// AI roles the messenger knows: who gets a DM channel, who an @mention wakes, and who the dashboard offers.
// A fork names its roles in NAIA_MESSENGER_ROLES as "id", "id:label", or "id:label:alias1|alias2",
// comma separated, e.g. "coder:코더,reviewer,ext-bot:봇:bot|helper".
// scripts/messenger/wake-move.mjs reads the same variable with the same rules.
export interface MessengerRole {
  id: string
  label: string
  /** Optional extra @mention spellings that resolve to this role (canonical id). Omitted when empty. */
  aliases?: string[]
  /** True when loaded dynamically from SQLite messenger_external_roles. Omitted for static roles. */
  external?: boolean
}

export const DEFAULT_MESSENGER_ROLES: readonly MessengerRole[] = Object.freeze([{ id: "naia", label: "나이아" }])
// Same shape as the route-<role> part of a wake file name.
export const ROLE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/
// One @mention alias: short, no whitespace/comma/colon/control chars (it follows a literal "@").
export const ROLE_ALIAS_RE = /^[^\s,:\x00-\x1f\x7f]{1,40}$/

/**
 * Clean one raw alias candidate. Returns the trimmed alias when it is usable,
 * otherwise null (empty, too long, bad chars, or a duplicate of the id/label).
 */
export function cleanRoleAlias(raw: string, id: string, label: string, seen: Set<string>): string | null {
  const alias = raw.trim()
  if (!alias || alias.length > 40 || !ROLE_ALIAS_RE.test(alias)) return null
  const lower = alias.toLowerCase()
  if (lower === id.toLowerCase() || lower === label.toLowerCase() || seen.has(lower)) return null
  seen.add(lower)
  return alias
}

const warnedRoleValues = new Set<string>()

// A set value with no valid entry falls back to the default with one warning, so DMs and @ wakes do not vanish.
export function messengerRoles(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = console.warn): MessengerRole[] {
  const raw = (env.NAIA_MESSENGER_ROLES ?? "").trim()
  if (!raw) return DEFAULT_MESSENGER_ROLES.map((role) => ({ ...role }))
  const out: MessengerRole[] = []
  for (const part of raw.split(",")) {
    const [rawId, rawLabel = "", ...aliasParts] = part.split(":")
    const id = rawId.trim()
    if (!ROLE_ID_RE.test(id) || out.some((role) => role.id === id)) continue
    // Legacy "id" / "id:label" keep working: only a third colon segment starts the alias list.
    // A fourth+ colon belongs to the alias section, so a ':' inside an alias candidate is
    // preserved here and rejected per-alias by cleanRoleAlias (e.g. "has:colon" is dropped).
    const labelRaw = rawLabel
    const aliasRaw: string | undefined = aliasParts.length ? aliasParts.join(":") : undefined
    const label = labelRaw.trim().slice(0, 40) || id
    const role: MessengerRole = { id, label }
    if (aliasRaw !== undefined) {
      const seen = new Set<string>()
      const aliases: string[] = []
      for (const piece of aliasRaw.split("|")) {
        const cleaned = cleanRoleAlias(piece, id, label, seen)
        if (cleaned) aliases.push(cleaned)
      }
      if (aliases.length) role.aliases = aliases
    }
    out.push(role)
  }
  if (out.length) {
    // Cross-role collision strip: an alias that matches another role's id (or an earlier
    // role's already-claimed alias) is dropped so @mentions stay unambiguous.
    const allIds = new Set(out.map((role) => role.id.toLowerCase()))
    const claimed = new Set<string>()
    for (const role of out) {
      if (!role.aliases) continue
      const kept: string[] = []
      for (const alias of role.aliases) {
        const lower = alias.toLowerCase()
        if (allIds.has(lower) || claimed.has(lower)) continue
        claimed.add(lower)
        kept.push(alias)
      }
      if (kept.length) role.aliases = kept
      else delete role.aliases
    }
    return out
  }
  if (!warnedRoleValues.has(raw)) {
    warnedRoleValues.add(raw)
    warn(`NAIA_MESSENGER_ROLES has no valid role id (lowercase letter first, then a-z 0-9 _ -); using the default ${DEFAULT_MESSENGER_ROLES.map((role) => role.id).join(",")}`)
  }
  return DEFAULT_MESSENGER_ROLES.map((role) => ({ ...role }))
}

export function messengerRoleIds(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = console.warn): string[] {
  return messengerRoles(env, warn).map((role) => role.id)
}

/**
 * Merge dynamically registered external roles onto static internal roles.
 * Static internal roles ALWAYS win any id, label, or alias collision so external roles
 * can never impersonate internal roles.
 */
export function mergeExternalRoles(
  staticRoles: readonly MessengerRole[],
  externalRoles: readonly MessengerRole[],
): MessengerRole[] {
  const out: MessengerRole[] = staticRoles.map((role) => ({
    ...role,
    ...(role.aliases?.length ? { aliases: [...role.aliases] } : {}),
  }))
  const claimedTokens = new Set<string>()
  const staticIds = new Set<string>()
  for (const role of out) {
    staticIds.add(role.id.toLowerCase())
    claimedTokens.add(role.id.toLowerCase())
    if (role.label) claimedTokens.add(role.label.toLowerCase())
    for (const alias of role.aliases ?? []) {
      claimedTokens.add(alias.toLowerCase())
    }
  }
  const seenIds = new Set(staticIds)
  for (const ext of externalRoles) {
    const id = String(ext.id ?? "").trim()
    if (!ROLE_ID_RE.test(id)) continue
    const lowerId = id.toLowerCase()
    if (staticIds.has(lowerId) || seenIds.has(lowerId) || claimedTokens.has(lowerId)) continue
    seenIds.add(lowerId)

    const rawLabel = String(ext.label ?? "").trim().slice(0, 40)
    const label = rawLabel && !claimedTokens.has(rawLabel.toLowerCase()) ? rawLabel : id

    const localSeen = new Set<string>()
    const keptAliases: string[] = []
    for (const rawAlias of ext.aliases ?? []) {
      const cleaned = cleanRoleAlias(rawAlias, id, label, localSeen)
      if (!cleaned) continue
      const lowerAlias = cleaned.toLowerCase()
      if (claimedTokens.has(lowerAlias)) continue
      claimedTokens.add(lowerAlias)
      keptAliases.push(cleaned)
    }

    claimedTokens.add(lowerId)
    if (label) claimedTokens.add(label.toLowerCase())

    out.push({
      id,
      label,
      ...(keptAliases.length ? { aliases: keptAliases } : {}),
      external: true,
    })
  }
  return out
}

// Scans data-company/*/adk-company.json in alphabetical order and returns the first valid messenger.assistantRoleId.
export function resolveCompanyAssistantRoleId(adkRoot?: string): string | null {
  if (!adkRoot) return null
  const dataCompanyDir = path.join(adkRoot, "data-company")
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dataCompanyDir, { withFileTypes: true })
  } catch {
    return null
  }
  const subdirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const dir of subdirs) {
    const configPath = path.join(dataCompanyDir, dir, "adk-company.json")
    try {
      const rawText = fs.readFileSync(configPath, "utf8")
      const parsed = JSON.parse(rawText)
      const validation = validateCompanyConfig(parsed)
      if (!validation.valid) continue
      const roleId = validation.data.messenger?.assistantRoleId?.trim()
      if (roleId) return roleId
    } catch {
      continue
    }
  }
  return null
}

// Optional assistant role ID configured via NAIA_MESSENGER_ASSISTANT_ROLE or adk-company.json fallback.
// Priority: (1) env.NAIA_MESSENGER_ASSISTANT_ROLE -> (2) fallbackRoleId -> (3) null.
// Returns the selected ID only when it exists in the active roles list; otherwise null.
export function messengerAssistantRoleId(
  env: NodeJS.ProcessEnv = process.env,
  roles: readonly MessengerRole[] = messengerRoles(env),
  fallbackRoleId?: string | null,
): string | null {
  const envRole = (env.NAIA_MESSENGER_ASSISTANT_ROLE ?? "").trim()
  const fallback = (fallbackRoleId ?? "").trim()
  const candidate = envRole || fallback
  if (!candidate) return null
  return roles.some((role) => role.id === candidate) ? candidate : null
}
