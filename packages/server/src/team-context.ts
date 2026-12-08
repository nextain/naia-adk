import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { FastifyRequest } from 'fastify'

export const TEAM_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/
const ACCOUNT_KEY_RE = /^[a-z][a-z0-9-]{1,31}$/

export class TeamContextError extends Error {
  readonly statusCode: number
  constructor(statusCode: number, message: string) {
    super(message)
    this.statusCode = statusCode
    this.name = 'TeamContextError'
  }
}

export interface ResolvedTeamContext {
  teamSlug: string
  tenantRoot: string
}

export function normalizeValidTeamSlug(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw new TeamContextError(400, 'Invalid team slug')
  }
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return null
  if (!TEAM_SLUG_RE.test(normalized)) {
    throw new TeamContextError(400, 'Invalid team slug format')
  }
  return normalized
}

export function extractRequestedTeamSlug(
  req: FastifyRequest,
  opts?: { allowQueryFallback?: boolean },
): string | null {
  const rawHeader = req.headers['x-naia-team']
  if (Array.isArray(rawHeader)) {
    throw new TeamContextError(400, 'Duplicate x-naia-team header')
  }
  if (typeof rawHeader === 'string' && rawHeader.trim() !== '') {
    return normalizeValidTeamSlug(rawHeader)
  }
  if (opts?.allowQueryFallback && (req.method === 'GET' || req.method === 'HEAD')) {
    const q = (req.query as Record<string, unknown> | undefined)?.team
    if (Array.isArray(q)) {
      throw new TeamContextError(400, 'Duplicate team query parameter')
    }
    if (typeof q === 'string' && q.trim() !== '') {
      return normalizeValidTeamSlug(q)
    }
  }
  return null
}

export function inferTenantSlugFromRoot(root: string): string | null {
  if (!root || typeof root !== 'string') return null
  const normalized = path.resolve(root)
  const parent = path.basename(path.dirname(normalized))
  if (parent !== 'data-tenants') return null
  const candidate = path.basename(normalized)
  return TEAM_SLUG_RE.test(candidate) ? candidate : null
}

export function resolveTenantRoot(adkRoot: string, safeSlug: string): string {
  const slug = normalizeValidTeamSlug(safeSlug)
  if (!slug) {
    throw new TeamContextError(400, 'Invalid team slug')
  }
  fs.mkdirSync(adkRoot, { recursive: true, mode: 0o755 })
  const rootReal = fs.realpathSync.native(adkRoot)
  const tenantsBase = path.join(rootReal, 'data-tenants')
  fs.mkdirSync(tenantsBase, { recursive: true, mode: 0o755 })
  const tenantsBaseReal = fs.realpathSync.native(tenantsBase)
  if (tenantsBaseReal !== path.join(rootReal, 'data-tenants') && !tenantsBaseReal.startsWith(`${rootReal}${path.sep}`)) {
    throw new TeamContextError(403, 'Tenant storage boundary violation')
  }
  const tenantDir = path.join(tenantsBaseReal, slug)
  if (!tenantDir.startsWith(`${tenantsBaseReal}${path.sep}`)) {
    throw new TeamContextError(403, 'Tenant storage boundary violation')
  }
  fs.mkdirSync(tenantDir, { recursive: true, mode: 0o755 })
  const tenantReal = fs.realpathSync.native(tenantDir)
  if (!tenantReal.startsWith(`${tenantsBaseReal}${path.sep}`)) {
    throw new TeamContextError(403, 'Tenant storage boundary violation')
  }
  return tenantReal
}

/**
 * Derive a tenant-isolated path from an absolute production env-var override
 * (e.g. NAIA_DECISIONS_AUDIT_FILE, NAIA_AX_DOC_STORE, NAIA_DOC_NOTES_DIR, PUBLISH_STATE_DIR).
 * Enforces realpathSync.native containment under `<base>/tenants/<safeSlug>`.
 */
export function resolveTenantOverridePath(
  overridePath: string,
  safeSlug: string,
  opts?: { isDir?: boolean; mode?: number },
): string {
  const slug = normalizeValidTeamSlug(safeSlug)
  if (!slug) {
    throw new TeamContextError(400, 'Invalid team slug')
  }
  const resolved = path.resolve(overridePath)
  const isDir = Boolean(opts?.isDir)
  const dirMode = opts?.mode ?? 0o755
  const baseParent = isDir ? resolved : path.dirname(resolved)
  const tenantsDir = path.join(baseParent, 'tenants')
  fs.mkdirSync(tenantsDir, { recursive: true, mode: dirMode })
  const tenantsReal = fs.realpathSync.native(tenantsDir)
  const tenantScopedDir = path.join(tenantsReal, slug)
  if (!tenantScopedDir.startsWith(`${tenantsReal}${path.sep}`)) {
    throw new TeamContextError(403, 'Tenant override path boundary violation')
  }
  const existed = fs.existsSync(tenantScopedDir)
  fs.mkdirSync(tenantScopedDir, { recursive: true, mode: dirMode })
  const tenantScopedReal = fs.realpathSync.native(tenantScopedDir)
  if (!tenantScopedReal.startsWith(`${tenantsReal}${path.sep}`)) {
    throw new TeamContextError(403, 'Tenant override path boundary violation')
  }
  if (!existed && opts?.mode !== undefined) {
    try {
      fs.chmodSync(tenantScopedReal, dirMode)
    } catch {}
  }
  if (isDir) return tenantScopedReal
  const fileName = path.basename(resolved)
  const target = path.join(tenantScopedReal, fileName)
  if (!target.startsWith(`${tenantScopedReal}${path.sep}`)) {
    throw new TeamContextError(403, 'Tenant override file boundary violation')
  }
  return target
}

export function assertTeamMemberInDb(
  dbPath: string | undefined,
  slug: string,
  accountKey: string | null,
  opts?: { requireWrite?: boolean },
): void {
  if (!accountKey || !ACCOUNT_KEY_RE.test(accountKey)) {
    throw new TeamContextError(401, 'Human identity required for team workspace')
  }
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new TeamContextError(404, 'Team not found')
  }
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 5000')
    const hasTenants = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_tenants'")
      .get()
    if (!hasTenants) {
      throw new TeamContextError(404, 'Team not found')
    }
    const tenant = db
      .prepare('SELECT slug, owner_id FROM team_tenants WHERE slug = ?')
      .get(slug) as { slug?: string; owner_id?: string } | undefined
    if (!tenant) {
      throw new TeamContextError(404, 'Team not found')
    }
    if (String(tenant.owner_id ?? '').toLowerCase() === accountKey.toLowerCase()) {
      return
    }
    const member = db
      .prepare(
        "SELECT status FROM team_members WHERE team_slug = ? AND LOWER(user_id) = LOWER(?) AND status IN ('active', 'read_only')",
      )
      .get(slug, accountKey) as { status?: string } | undefined
    if (!member) {
      throw new TeamContextError(403, 'Team membership required')
    }
    if (opts?.requireWrite && member.status === 'read_only') {
      throw new TeamContextError(403, 'Team workspace is read-only')
    }
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

export function listTeamMemberUserIds(dbPath: string | undefined, slug: string): Set<string> {
  const out = new Set<string>()
  if (!dbPath || !fs.existsSync(dbPath)) return out
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 5000')
    const hasTenants = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_tenants'")
      .get()
    if (!hasTenants) return out
    const tenant = db.prepare('SELECT owner_id FROM team_tenants WHERE slug = ?').get(slug) as
      | { owner_id?: string }
      | undefined
    if (tenant?.owner_id) out.add(String(tenant.owner_id).toLowerCase())
    const rows = db
      .prepare("SELECT user_id FROM team_members WHERE team_slug = ? AND status IN ('active', 'read_only')")
      .all(slug) as Array<{ user_id?: string }>
    for (const r of rows) {
      if (r.user_id) out.add(String(r.user_id).toLowerCase())
    }
  } catch {
    return out
  } finally {
    try {
      db?.close()
    } catch {}
  }
  return out
}

export function resolveTeamContext(
  req: FastifyRequest,
  opts: {
    adkRoot: string
    dbPath: string | undefined
    actorId?: string | null
    actorKind?: 'human' | 'agent'
    allowQueryFallback?: boolean
  },
): ResolvedTeamContext | null {
  const teamSlug = extractRequestedTeamSlug(req, { allowQueryFallback: opts.allowQueryFallback })
  if (!teamSlug) return null

  if (opts.actorKind === 'agent') {
    // Agents with verified token accessing a tenant workspace still require team existence
    if (!opts.dbPath || !fs.existsSync(opts.dbPath)) {
      throw new TeamContextError(404, 'Team not found')
    }
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(opts.dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 5000')
      const hasTenants = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_tenants'")
        .get()
      if (!hasTenants) throw new TeamContextError(404, 'Team not found')
      const tenant = db.prepare('SELECT 1 FROM team_tenants WHERE slug = ?').get(teamSlug)
      if (!tenant) throw new TeamContextError(404, 'Team not found')
    } finally {
      try {
        db?.close()
      } catch {}
    }
    return { teamSlug, tenantRoot: resolveTenantRoot(opts.adkRoot, teamSlug) }
  }

  let accountKey = opts.actorId ?? null
  if (!accountKey) {
    const trust = (req as any).trust
    if (trust?.trusted && trust?.secretValid && req.headers['x-naia-gate-verified'] === '1') {
      const raw = req.headers['x-ax-account-key']
      if (typeof raw === 'string' && ACCOUNT_KEY_RE.test(raw)) {
        accountKey = raw
      }
    }
  }
  const method = String(req.method ?? 'GET').toUpperCase()
  const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
  assertTeamMemberInDb(opts.dbPath, teamSlug, accountKey, { requireWrite: isWrite })
  return { teamSlug, tenantRoot: resolveTenantRoot(opts.adkRoot, teamSlug) }
}
