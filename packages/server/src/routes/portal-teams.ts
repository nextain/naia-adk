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
export type ReviewMode =
  | 'cross_provider'
  | 'cross_family'
  | 'isolated_session_fallback'
  | 'unconfigured'

export interface CliPoolEntry {
  cli: string
  models: string[]
}

export interface TeamBridgeNode {
  id: string
  team_slug: string
  node_name: string
  host_os: string
  mode: ExecutionMode
  cli_pool: CliPoolEntry[]
  status: string
  last_seen_at: number
  created_at: number
}

export interface ModelRoutingProfile {
  shared_single_cli: boolean
  tier3: string
  tier2_dev: string
  tier2_review: string
  fallback_order: string[]
  review_mode?: ReviewMode
  advisory_add_second_cli?: boolean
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

const VALID_REVIEW_MODES = new Set<ReviewMode>([
  'cross_provider',
  'cross_family',
  'isolated_session_fallback',
  'unconfigured',
])

function sanitizeCliPool(raw: unknown): CliPoolEntry[] {
  if (!Array.isArray(raw)) return []
  const result: CliPoolEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const cli = typeof (item as any).cli === 'string' ? (item as any).cli.trim() : ''
    if (!cli) continue
    const models = Array.isArray((item as any).models)
      ? (item as any).models
          .filter((m: unknown): m is string => typeof m === 'string' && m.trim().length > 0)
          .map((m: string) => m.trim())
      : []
    result.push({ cli, models })
  }
  return result
}

export function computeAutoModelRouting(cliPool: CliPoolEntry[]): ModelRoutingProfile {
  const normalized = sanitizeCliPool(cliPool)
  if (normalized.length === 0) {
    return {
      ...DEFAULT_MODEL_ROUTING,
      fallback_order: [],
      review_mode: 'unconfigured',
    }
  }
  if (normalized.length >= 2) {
    const first = normalized[0]
    const second = normalized[1]
    return {
      shared_single_cli: false,
      tier3: `${first.cli}:high`,
      tier2_dev: `${first.cli}:med`,
      tier2_review: `${second.cli}:review`,
      review_mode: 'cross_provider',
      fallback_order: normalized.map((entry) => entry.cli),
    }
  }
  const only = normalized[0]
  if (only.models.length >= 2) {
    return {
      shared_single_cli: true,
      tier3: `${only.cli}:${only.models[0]}:high`,
      tier2_dev: `${only.cli}:${only.models[0]}:med`,
      tier2_review: `${only.cli}:${only.models[1]}`,
      review_mode: 'cross_family',
      fallback_order: [only.cli],
    }
  }
  const singleModel = only.models[0]
  return {
    shared_single_cli: true,
    tier3: singleModel ? `${only.cli}:${singleModel}:high` : `${only.cli}:high`,
    tier2_dev: singleModel ? `${only.cli}:${singleModel}:med` : `${only.cli}:med`,
    tier2_review: `${only.cli}:isolated_session`,
    review_mode: 'isolated_session_fallback',
    advisory_add_second_cli: true,
    fallback_order: [only.cli],
  }
}

function parseModelRouting(raw: string): ModelRoutingProfile {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      const profile: ModelRoutingProfile = {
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
      if (typeof parsed.review_mode === 'string' && VALID_REVIEW_MODES.has(parsed.review_mode as ReviewMode)) {
        profile.review_mode = parsed.review_mode as ReviewMode
      }
      if (typeof parsed.advisory_add_second_cli === 'boolean') {
        profile.advisory_add_second_cli = parsed.advisory_add_second_cli
      }
      return profile
    }
  } catch {
    // fallback to default
  }
  return { ...DEFAULT_MODEL_ROUTING, fallback_order: [] }
}

function toBridgeNode(row: any): TeamBridgeNode {
  let cliPool: CliPoolEntry[] = []
  try {
    cliPool = sanitizeCliPool(JSON.parse(String(row.cli_pool_json || '[]')))
  } catch {
    cliPool = []
  }
  return {
    id: String(row.id),
    team_slug: String(row.team_slug),
    node_name: String(row.node_name),
    host_os: String(row.host_os),
    mode: row.mode as ExecutionMode,
    cli_pool: cliPool,
    status: String(row.status || 'online'),
    last_seen_at: Number(row.last_seen_at),
    created_at: Number(row.created_at),
  }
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
    );
    CREATE TABLE IF NOT EXISTS team_bridge_nodes (
      id TEXT PRIMARY KEY,
      team_slug TEXT NOT NULL,
      node_name TEXT NOT NULL,
      host_os TEXT NOT NULL,
      mode TEXT NOT NULL,
      cli_pool_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'online',
      last_seen_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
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

  app.post('/:slug/bridge/pair', async (req, reply) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const body = req.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      throw failure(400, 'Invalid bridge pair payload')
    }
    const pairingToken = typeof body.pairing_token === 'string' ? body.pairing_token.trim() : ''
    const nodeName = typeof body.node_name === 'string' ? body.node_name.trim() : ''
    const hostOs = typeof body.host_os === 'string' ? body.host_os.trim() : ''
    if (!pairingToken || !nodeName || !hostOs) {
      throw failure(400, 'pairing_token, node_name, and host_os are required')
    }

    const tenant = db
      .prepare('SELECT slug, execution_mode, bridge_pairing_token_hash FROM team_tenants WHERE slug = ?')
      .get(slug) as { slug: string; execution_mode: ExecutionMode; bridge_pairing_token_hash: string | null } | undefined
    if (!tenant) {
      throw failure(404, 'Team not found')
    }
    if (!tenant.bridge_pairing_token_hash) {
      return reply.code(401).send({ error: 'Pairing token already consumed or unavailable' })
    }

    const candidateHash = crypto.createHash('sha256').update(pairingToken).digest('hex')
    const expectedBuf = Buffer.from(tenant.bridge_pairing_token_hash, 'utf8')
    const candidateBuf = Buffer.from(candidateHash, 'utf8')
    if (expectedBuf.length !== candidateBuf.length || !crypto.timingSafeEqual(expectedBuf, candidateBuf)) {
      return reply.code(401).send({ error: 'Invalid pairing token' })
    }

    const cliPool = sanitizeCliPool(body.cli_pool)
    const modelRouting = computeAutoModelRouting(cliPool)
    const nodeId = `node_${crypto.randomBytes(12).toString('hex')}`
    const ts = now()

    db.exec('BEGIN IMMEDIATE')
    try {
      const consumed = db
        .prepare(
          'UPDATE team_tenants SET bridge_pairing_token_hash = NULL, model_routing_json = ?, updated_at = ? WHERE slug = ? AND bridge_pairing_token_hash = ?'
        )
        .run(JSON.stringify(modelRouting), ts, slug, tenant.bridge_pairing_token_hash)
      if (!consumed.changes) {
        db.exec('ROLLBACK')
        return reply.code(401).send({ error: 'Pairing token already consumed' })
      }
      db.prepare(
        `INSERT INTO team_bridge_nodes (
          id, team_slug, node_name, host_os, mode, cli_pool_json, status, last_seen_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'online', ?, ?)`
      ).run(nodeId, slug, nodeName, hostOs, tenant.execution_mode, JSON.stringify(cliPool), ts, ts)
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore rollback error
      }
      throw err
    }

    const nodeRow = db.prepare('SELECT * FROM team_bridge_nodes WHERE id = ?').get(nodeId)
    return reply.code(201).send({
      node: toBridgeNode(nodeRow),
      model_routing: modelRouting,
    })
  })

  app.get('/:slug/bridge/nodes', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const tenant = db.prepare('SELECT 1 FROM team_tenants WHERE slug = ?').get(slug)
    if (!tenant) {
      throw failure(404, 'Team not found')
    }
    const rows = db
      .prepare('SELECT * FROM team_bridge_nodes WHERE team_slug = ? ORDER BY created_at DESC')
      .all(slug)
    return { nodes: rows.map(toBridgeNode) }
  })

  app.post('/:slug/bridge/nodes/:nodeId/heartbeat', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const nodeId = typeof (req.params as any)?.nodeId === 'string' ? (req.params as any).nodeId.trim() : ''
    const existing = db
      .prepare('SELECT * FROM team_bridge_nodes WHERE id = ? AND team_slug = ?')
      .get(nodeId, slug) as any
    if (!existing) {
      throw failure(404, 'Bridge node not found')
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
    const ts = now()
    const nextCliPoolJson =
      body.cli_pool !== undefined ? JSON.stringify(sanitizeCliPool(body.cli_pool)) : String(existing.cli_pool_json)

    db.prepare(
      "UPDATE team_bridge_nodes SET status = 'online', last_seen_at = ?, cli_pool_json = ? WHERE id = ? AND team_slug = ?"
    ).run(ts, nextCliPoolJson, nodeId, slug)

    const updated = db.prepare('SELECT * FROM team_bridge_nodes WHERE id = ?').get(nodeId)
    return { node: toBridgeNode(updated) }
  })
}
