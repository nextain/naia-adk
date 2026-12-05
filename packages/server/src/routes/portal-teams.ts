import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface PortalTeamsOptions {
  dbPath: string
  now?: () => number
}

export type ExecutionMode = 'local_bridge' | 'onprem_bridge'
export type TeamPreset = 'solo' | 'product' | 'marketing' | 'custom'

export interface ModelRoutingProfile {
  shared_single_cli: boolean
  tier3: string
  tier2_dev: string
  tier2_review: string
  fallback_order: string[]
}

export interface PublicTeamTenant {
  slug: string
  name: string
  owner_id: string
  execution_mode: ExecutionMode
  preset: TeamPreset
  custom_domain: string | null
  plan: string
  model_routing: ModelRoutingProfile
  created_at: number
  updated_at: number
  url: string
}

const ACCOUNT_KEY_RE = /^[a-z][a-z0-9-]{1,31}$/
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const RESERVED_SLUGS = new Set([
  'new',
  'admin',
  'api',
  'settings',
  'auth',
  'login',
  'team',
  'teams',
  'messages',
  'docs',
])
const EXECUTION_MODES = new Set<ExecutionMode>(['local_bridge', 'onprem_bridge'])
const TEAM_PRESETS = new Set<TeamPreset>(['solo', 'product', 'marketing', 'custom'])
const CNAME_TARGET = 'teams.naia.land'

export const DEFAULT_MODEL_ROUTING: ModelRoutingProfile = {
  shared_single_cli: true,
  tier3: 'high',
  tier2_dev: 'med',
  tier2_review: 'cross_model',
  fallback_order: [],
}

const failure = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode })

export function normalizeSlug(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : ''
}

export function validateSlugFormat(normalized: string): 'invalid_format' | 'reserved' | null {
  if (!SLUG_RE.test(normalized)) return 'invalid_format'
  if (RESERVED_SLUGS.has(normalized)) return 'reserved'
  return null
}

function parseModelRouting(raw: string): ModelRoutingProfile {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      return {
        shared_single_cli: Boolean(parsed.shared_single_cli ?? true),
        tier3: typeof parsed.tier3 === 'string' && parsed.tier3.trim() ? parsed.tier3.trim() : 'high',
        tier2_dev: typeof parsed.tier2_dev === 'string' && parsed.tier2_dev.trim() ? parsed.tier2_dev.trim() : 'med',
        tier2_review:
          typeof parsed.tier2_review === 'string' && parsed.tier2_review.trim()
            ? parsed.tier2_review.trim()
            : 'cross_model',
        fallback_order: Array.isArray(parsed.fallback_order)
          ? parsed.fallback_order.filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0)
          : [],
      }
    }
  } catch {
    // fallback to default
  }
  return { ...DEFAULT_MODEL_ROUTING, fallback_order: [] }
}

function toPublicTeam(row: any): PublicTeamTenant {
  return {
    slug: String(row.slug),
    name: String(row.name),
    owner_id: String(row.owner_id),
    execution_mode: row.execution_mode as ExecutionMode,
    preset: row.preset as TeamPreset,
    custom_domain: row.custom_domain ? String(row.custom_domain) : null,
    plan: String(row.plan || 'starter'),
    model_routing: parseModelRouting(String(row.model_routing_json || '{}')),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    url: `/team/${String(row.slug)}`,
  }
}

function buildInstallCmd(slug: string, executionMode: ExecutionMode, pairingToken: string): string {
  if (executionMode === 'onprem_bridge') {
    return `docker run -d --name naia-bridge-${slug} -e NAIA_TEAM=${slug} -e NAIA_PAIRING_TOKEN=${pairingToken} ghcr.io/naia-team/bridge:latest`
  }
  return `npx naia-bridge pair --team ${slug} --token ${pairingToken}`
}

function resolveHumanActor(req: FastifyRequest): { id: string; role: string } {
  const trust = (req as any).trust
  if (!trust?.trusted || !trust?.secretValid || (req.method !== 'GET' && !trust.originOk)) {
    throw failure(403, 'Trusted dashboard required')
  }
  if (req.headers['x-naia-gate-verified'] !== '1') {
    throw failure(401, 'Login gate required')
  }
  const account = req.headers['x-ax-account-key']
  if (typeof account !== 'string' || !ACCOUNT_KEY_RE.test(account)) {
    throw failure(401, 'Human identity required')
  }
  const rawRole = req.headers['x-ax-role']
  const role = typeof rawRole === 'string' ? rawRole.trim().toLowerCase() : 'member'
  return { id: account, role }
}

export const portalTeamsRoutes: FastifyPluginAsync<PortalTeamsOptions> = async (app, opts) => {
  const dbPath = opts.dbPath
  const now = opts.now ?? Date.now
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_tenants (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      execution_mode TEXT NOT NULL,
      preset TEXT NOT NULL,
      custom_domain TEXT,
      plan TEXT NOT NULL DEFAULT 'starter',
      bridge_pairing_token_hash TEXT,
      model_routing_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  app.addHook('onClose', async () => {
    try {
      db.close()
    } catch {
      // ignore already closed
    }
  })

  app.addHook('preHandler', async (req) => {
    ;(req as any).teamActor = resolveHumanActor(req)
  })

  const actor = (req: FastifyRequest) => (req as any).teamActor as { id: string; role: string }

  app.get('/slug-check', async (req) => {
    const q = req.query as Record<string, unknown>
    const normalized = normalizeSlug(q?.slug)
    const formatErr = validateSlugFormat(normalized)
    if (formatErr) {
      return {
        available: false,
        normalized,
        reason: formatErr,
        url: `/team/${normalized}`,
      }
    }
    const existing = db.prepare('SELECT 1 FROM team_tenants WHERE slug = ?').get(normalized)
    if (existing) {
      return {
        available: false,
        normalized,
        reason: 'taken',
        url: `/team/${normalized}`,
      }
    }
    return {
      available: true,
      normalized,
      url: `/team/${normalized}`,
    }
  })

  app.get('/', async (req) => {
    const who = actor(req)
    const rows = db
      .prepare(
        'SELECT slug, name, owner_id, execution_mode, preset, custom_domain, plan, model_routing_json, created_at, updated_at FROM team_tenants WHERE owner_id = ? ORDER BY created_at DESC'
      )
      .all(who.id)
    return { teams: rows.map(toPublicTeam) }
  })

  app.post('/', async (req, reply) => {
    const who = actor(req)
    const body = req.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      throw failure(400, 'Invalid team payload')
    }
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > 80) {
      throw failure(400, 'Invalid team name')
    }
    const slug = normalizeSlug(body.slug)
    const slugErr = validateSlugFormat(slug)
    if (slugErr) {
      throw failure(400, slugErr === 'reserved' ? 'Reserved team slug' : 'Invalid team slug format')
    }
    const executionMode = body.execution_mode as ExecutionMode
    if (!EXECUTION_MODES.has(executionMode)) {
      throw failure(400, 'Invalid execution_mode')
    }
    const preset = body.preset as TeamPreset
    if (!TEAM_PRESETS.has(preset)) {
      throw failure(400, 'Invalid preset')
    }

    const existing = db.prepare('SELECT 1 FROM team_tenants WHERE slug = ?').get(slug)
    if (existing) {
      return reply.code(409).send({ error: 'Slug already exists' })
    }

    const pairingToken = crypto.randomBytes(24).toString('base64url')
    const pairingTokenHash = crypto.createHash('sha256').update(pairingToken).digest('hex')
    const ts = now()
    const routingJson = JSON.stringify(DEFAULT_MODEL_ROUTING)

    db.prepare(
      `INSERT INTO team_tenants (
        slug, name, owner_id, execution_mode, preset, custom_domain, plan,
        bridge_pairing_token_hash, model_routing_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, 'starter', ?, ?, ?, ?)`
    ).run(slug, name, who.id, executionMode, preset, pairingTokenHash, routingJson, ts, ts)

    const row = db
      .prepare(
        'SELECT slug, name, owner_id, execution_mode, preset, custom_domain, plan, model_routing_json, created_at, updated_at FROM team_tenants WHERE slug = ?'
      )
      .get(slug)

    return reply.code(201).send({
      team: toPublicTeam(row),
      url: `/team/${slug}`,
      pairing_token: pairingToken,
      install_cmd: buildInstallCmd(slug, executionMode, pairingToken),
    })
  })

  const assertTeamAdmin = (req: FastifyRequest, slug: string) => {
    const who = actor(req)
    const row = db
      .prepare(
        'SELECT slug, name, owner_id, execution_mode, preset, custom_domain, plan, model_routing_json, created_at, updated_at FROM team_tenants WHERE slug = ?'
      )
      .get(slug) as any
    if (!row) {
      throw failure(404, 'Team not found')
    }
    if (row.owner_id !== who.id && who.role !== 'admin') {
      throw failure(403, 'Admin or owner permission required')
    }
    return row
  }

  app.get('/:slug/settings', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const row = assertTeamAdmin(req, slug)
    const team = toPublicTeam(row)
    return {
      slug: team.slug,
      name: team.name,
      owner_id: team.owner_id,
      plan: team.plan,
      model_routing: team.model_routing,
      custom_domain: team.custom_domain,
      cname_target: team.custom_domain ? CNAME_TARGET : null,
      updated_at: team.updated_at,
    }
  })

  app.patch('/:slug/settings', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const row = assertTeamAdmin(req, slug)
    const body = req.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      throw failure(400, 'Invalid settings payload')
    }

    let nextRouting = parseModelRouting(String(row.model_routing_json || '{}'))
    if (body.model_routing !== undefined) {
      if (!body.model_routing || typeof body.model_routing !== 'object' || Array.isArray(body.model_routing)) {
        throw failure(400, 'Invalid model_routing')
      }
      const mr = body.model_routing as Record<string, unknown>
      nextRouting = {
        shared_single_cli:
          typeof mr.shared_single_cli === 'boolean' ? mr.shared_single_cli : nextRouting.shared_single_cli,
        tier3: typeof mr.tier3 === 'string' && mr.tier3.trim() ? mr.tier3.trim() : nextRouting.tier3,
        tier2_dev: typeof mr.tier2_dev === 'string' && mr.tier2_dev.trim() ? mr.tier2_dev.trim() : nextRouting.tier2_dev,
        tier2_review:
          typeof mr.tier2_review === 'string' && mr.tier2_review.trim()
            ? mr.tier2_review.trim()
            : nextRouting.tier2_review,
        fallback_order: Array.isArray(mr.fallback_order)
          ? mr.fallback_order.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())
          : nextRouting.fallback_order,
      }
    }

    let nextDomain: string | null = row.custom_domain ? String(row.custom_domain) : null
    if (body.custom_domain !== undefined) {
      if (body.custom_domain === null || body.custom_domain === '') {
        nextDomain = null
      } else if (typeof body.custom_domain === 'string') {
        const normalizedDomain = body.custom_domain.trim().toLowerCase()
        if (!HOSTNAME_RE.test(normalizedDomain)) {
          throw failure(400, 'Invalid custom_domain hostname')
        }
        nextDomain = normalizedDomain
      } else {
        throw failure(400, 'Invalid custom_domain')
      }
    }

    const ts = now()
    db.prepare('UPDATE team_tenants SET model_routing_json = ?, custom_domain = ?, updated_at = ? WHERE slug = ?').run(
      JSON.stringify(nextRouting),
      nextDomain,
      ts,
      slug
    )

    return {
      slug,
      name: String(row.name),
      owner_id: String(row.owner_id),
      plan: String(row.plan || 'starter'),
      model_routing: nextRouting,
      custom_domain: nextDomain,
      cname_target: nextDomain ? CNAME_TARGET : null,
      updated_at: ts,
    }
  })
}
