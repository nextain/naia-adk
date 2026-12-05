import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from '../server.js'
import {
  computeAutoModelRouting,
  checkAirlockSecretPath,
  getTeamPlanCapabilities,
} from './portal-teams.js'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-teams-'))
  const dbPath = path.join(root, 'data-company', 'messenger', 'messenger.db')
  const app = await createServer({ root, port: 3241, host: '127.0.0.1', messenger: { dbPath } })
  ;(app as any).proxySecret = 'fixture-secret'
  let closed = false
  app.addHook('onClose', async () => {
    closed = true
  })
  await app.ready()
  cleanups.push(async () => {
    if (!closed) await app.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const makeHeaders = (accountKey: string, role?: string) => ({
    host: 'localhost:3241',
    'x-naia-proxy-secret': 'fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': accountKey,
    ...(role ? { 'x-ax-role': role } : {}),
  })

  return {
    app,
    dbPath,
    ownerHeaders: makeHeaders('alice-owner'),
    memberHeaders: makeHeaders('bob-member', 'member'),
    adminHeaders: makeHeaders('carol-admin', 'admin'),
  }
}

describe('portal-teams API', () => {
  it('validates slug format, blocks reserved words, and reports availability', async () => {
    const { app, ownerHeaders } = await fixture()

    const bad = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/slug-check?slug=A',
      headers: ownerHeaders,
    })
    expect(bad.statusCode).toBe(200)
    expect(bad.json()).toMatchObject({ available: false, reason: 'invalid_format' })

    const reserved = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/slug-check?slug=Admin',
      headers: ownerHeaders,
    })
    expect(reserved.statusCode).toBe(200)
    expect(reserved.json()).toMatchObject({
      available: false,
      normalized: 'admin',
      reason: 'reserved',
      url: '/team/admin',
    })

    const ok = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/slug-check?slug=Acme-Lab',
      headers: ownerHeaders,
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({
      available: true,
      normalized: 'acme-lab',
      url: '/team/acme-lab',
    })
  })

  it('creates a team, stores only SHA-256 hash of pairing token, rejects duplicates with 409, and omits hash in list', async () => {
    const { app, dbPath, ownerHeaders } = await fixture()

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: { name: 'Bad', slug: 'new', execution_mode: 'local_bridge', preset: 'solo' },
    })
    expect(invalid.statusCode).toBe(400)

    const created = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: {
        name: 'Acme Studio',
        slug: 'Acme-Studio',
        execution_mode: 'local_bridge',
        preset: 'product',
      },
    })
    expect(created.statusCode).toBe(201)
    const body = created.json()
    expect(body.url).toBe('/team/acme-studio')
    expect(typeof body.pairing_token).toBe('string')
    expect(body.pairing_token.length).toBeGreaterThanOrEqual(24)
    expect(typeof body.install_cmd).toBe('string')
    expect(body.install_cmd).toContain('acme-studio')
    expect(body.team.slug).toBe('acme-studio')
    expect(body.team.bridge_pairing_token_hash).toBeUndefined()
    expect(body.team.model_routing).toEqual({
      shared_single_cli: true,
      tier3: 'high',
      tier2_dev: 'med',
      tier2_review: 'cross_model',
      fallback_order: [],
    })

    // Verify DB stores SHA-256 hash only, never plaintext token
    const db = new DatabaseSync(dbPath)
    const row = db.prepare('SELECT bridge_pairing_token_hash FROM team_tenants WHERE slug = ?').get('acme-studio') as {
      bridge_pairing_token_hash: string
    }
    db.close()
    const expectedHash = crypto.createHash('sha256').update(body.pairing_token).digest('hex')
    expect(row.bridge_pairing_token_hash).toBe(expectedHash)
    expect(row.bridge_pairing_token_hash).not.toBe(body.pairing_token)

    // Duplicate slug -> 409
    const dup = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: {
        name: 'Duplicate',
        slug: 'acme-studio',
        execution_mode: 'onprem_bridge',
        preset: 'solo',
      },
    })
    expect(dup.statusCode).toBe(409)

    // GET /api/portal/teams excludes bridge_pairing_token_hash
    const list = await app.inject({
      method: 'GET',
      url: '/api/portal/teams',
      headers: ownerHeaders,
    })
    expect(list.statusCode).toBe(200)
    const teams = list.json().teams
    expect(teams).toHaveLength(1)
    expect(teams[0].slug).toBe('acme-studio')
    expect(teams[0].bridge_pairing_token_hash).toBeUndefined()
  })

  it('rejects non-admin settings access with 403 and allows owner/admin PATCH for model_routing and custom_domain', async () => {
    const { app, ownerHeaders, memberHeaders, adminHeaders } = await fixture()

    const created = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: {
        name: 'Beta Ops',
        slug: 'beta-ops',
        execution_mode: 'onprem_bridge',
        preset: 'custom',
      },
    })
    expect(created.statusCode).toBe(201)

    // Non-admin / non-owner GET & PATCH must be 403
    const forbiddenGet = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/beta-ops/settings',
      headers: memberHeaders,
    })
    expect(forbiddenGet.statusCode).toBe(403)

    const forbiddenPatch = await app.inject({
      method: 'PATCH',
      url: '/api/portal/teams/beta-ops/settings',
      headers: memberHeaders,
      payload: { custom_domain: 'team.example.com' },
    })
    expect(forbiddenPatch.statusCode).toBe(403)

    // Invalid custom_domain -> 400
    const badDomain = await app.inject({
      method: 'PATCH',
      url: '/api/portal/teams/beta-ops/settings',
      headers: ownerHeaders,
      payload: { custom_domain: 'not a domain!' },
    })
    expect(badDomain.statusCode).toBe(400)

    // Admin PATCH succeeds -> 200
    const updated = await app.inject({
      method: 'PATCH',
      url: '/api/portal/teams/beta-ops/settings',
      headers: adminHeaders,
      payload: {
        model_routing: {
          shared_single_cli: false,
          tier3: 'high',
          tier2_dev: 'med',
          tier2_review: 'cross_model',
          fallback_order: ['claude', 'codex'],
        },
        custom_domain: 'Team.Example.IO',
      },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toMatchObject({
      slug: 'beta-ops',
      custom_domain: 'team.example.io',
      cname_target: 'teams.naia.land',
      model_routing: {
        shared_single_cli: false,
        tier3: 'high',
        tier2_dev: 'med',
        tier2_review: 'cross_model',
        fallback_order: ['claude', 'codex'],
      },
    })

    // Owner GET reflects updated settings
    const fetched = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/beta-ops/settings',
      headers: ownerHeaders,
    })
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().custom_domain).toBe('team.example.io')
    expect(fetched.json().model_routing.fallback_order).toEqual(['claude', 'codex'])
  })
})

describe('computeAutoModelRouting', () => {
  it('assigns cross-provider review when 2+ CLIs are detected', () => {
    const routing = computeAutoModelRouting([
      { cli: 'agy', models: ['gemini-4-pro', 'gemini-4-flash'] },
      { cli: 'claude', models: ['claude-sonnet-4'] },
    ])
    expect(routing).toMatchObject({
      shared_single_cli: false,
      tier3: 'agy:high',
      tier2_dev: 'agy:med',
      tier2_review: 'claude:review',
      review_mode: 'cross_provider',
      fallback_order: ['agy', 'claude'],
    })
  })

  it('assigns cross-family review when 1 CLI has 2+ model families', () => {
    const routing = computeAutoModelRouting([
      { cli: 'agy', models: ['gemini-4', 'claude-4'] },
    ])
    expect(routing).toMatchObject({
      shared_single_cli: true,
      tier3: 'agy:gemini-4:high',
      tier2_dev: 'agy:gemini-4:med',
      tier2_review: 'agy:claude-4',
      review_mode: 'cross_family',
      fallback_order: ['agy'],
    })
  })

  it('falls back to isolated session with advisory when 1 CLI has <=1 model', () => {
    const routing = computeAutoModelRouting([
      { cli: 'codex', models: ['gpt-5'] },
    ])
    expect(routing).toMatchObject({
      shared_single_cli: true,
      review_mode: 'isolated_session_fallback',
      advisory_add_second_cli: true,
      fallback_order: ['codex'],
    })
  })

  it('keeps defaults and marks unconfigured when CLI pool is empty', () => {
    const routing = computeAutoModelRouting([])
    expect(routing).toMatchObject({
      shared_single_cli: true,
      tier3: 'high',
      tier2_dev: 'med',
      tier2_review: 'cross_model',
      review_mode: 'unconfigured',
      fallback_order: [],
    })
  })
})

describe('portal-teams bridge pairing, nodes, and heartbeat API', () => {
  it('pairs a bridge node with one-time token, auto-computes routing, rejects token reuse with 401, lists nodes, and handles heartbeat', async () => {
    const { app, dbPath, ownerHeaders, memberHeaders } = await fixture()

    const created = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: {
        name: 'Bridge Lab',
        slug: 'bridge-lab',
        execution_mode: 'local_bridge',
        preset: 'product',
      },
    })
    expect(created.statusCode).toBe(201)
    const { pairing_token } = created.json()

    // Invalid token -> 401
    const badPair = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/bridge-lab/bridge/pair',
      headers: ownerHeaders,
      payload: {
        pairing_token: 'wrong-token-value-123456',
        node_name: 'macbook-pro',
        host_os: 'darwin',
        cli_pool: [{ cli: 'agy', models: ['gemini-4'] }],
      },
    })
    expect(badPair.statusCode).toBe(401)

    // Valid token -> 201 + auto-computed routing + consumes token
    const paired = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/bridge-lab/bridge/pair',
      headers: ownerHeaders,
      payload: {
        pairing_token,
        node_name: 'workstation-01',
        host_os: 'linux',
        cli_pool: [
          { cli: 'agy', models: ['gemini-4-pro'] },
          { cli: 'claude', models: ['claude-sonnet-4'] },
        ],
      },
    })
    expect(paired.statusCode).toBe(201)
    const pairBody = paired.json()
    expect(pairBody.node).toMatchObject({
      node_name: 'workstation-01',
      host_os: 'linux',
      mode: 'local_bridge',
      status: 'online',
      cli_pool: [
        { cli: 'agy', models: ['gemini-4-pro'] },
        { cli: 'claude', models: ['claude-sonnet-4'] },
      ],
    })
    expect(typeof pairBody.node.id).toBe('string')
    expect(pairBody.model_routing).toMatchObject({
      shared_single_cli: false,
      tier3: 'agy:high',
      tier2_dev: 'agy:med',
      tier2_review: 'claude:review',
      review_mode: 'cross_provider',
      fallback_order: ['agy', 'claude'],
    })

    // Verify token hash is consumed (NULL) in DB
    const db = new DatabaseSync(dbPath)
    const tenantRow = db
      .prepare('SELECT bridge_pairing_token_hash FROM team_tenants WHERE slug = ?')
      .get('bridge-lab') as { bridge_pairing_token_hash: string | null }
    db.close()
    expect(tenantRow.bridge_pairing_token_hash).toBeNull()

    // Reusing the same pairing token -> 401
    const reuse = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/bridge-lab/bridge/pair',
      headers: ownerHeaders,
      payload: {
        pairing_token,
        node_name: 'attacker-box',
        host_os: 'linux',
        cli_pool: [],
      },
    })
    expect(reuse.statusCode).toBe(401)

    // GET /bridge/nodes returns registered node to member/admin
    const nodesRes = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/bridge-lab/bridge/nodes',
      headers: memberHeaders,
    })
    expect(nodesRes.statusCode).toBe(200)
    const nodesBody = nodesRes.json()
    expect(nodesBody.nodes).toHaveLength(1)
    expect(nodesBody.nodes[0]).toMatchObject({
      id: pairBody.node.id,
      node_name: 'workstation-01',
      host_os: 'linux',
      mode: 'local_bridge',
      status: 'online',
    })

    // POST /heartbeat updates last_seen_at, status, and optional cli_pool
    const hb = await app.inject({
      method: 'POST',
      url: `/api/portal/teams/bridge-lab/bridge/nodes/${pairBody.node.id}/heartbeat`,
      headers: ownerHeaders,
      payload: {
        cli_pool: [
          { cli: 'agy', models: ['gemini-4-pro'] },
          { cli: 'claude', models: ['claude-sonnet-4'] },
          { cli: 'codex', models: ['gpt-5'] },
        ],
      },
    })
    expect(hb.statusCode).toBe(200)
    expect(hb.json().node.status).toBe('online')
    expect(hb.json().node.cli_pool).toHaveLength(3)

    // Non-existent node heartbeat -> 404
    const missingHb = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/bridge-lab/bridge/nodes/nonexistent-node/heartbeat',
      headers: ownerHeaders,
      payload: {},
    })
    expect(missingHb.statusCode).toBe(404)
  })
})

describe('checkAirlockSecretPath & getTeamPlanCapabilities', () => {
  it('blocks secret paths and credential patterns across all plans while allowing normal markdown', () => {
    expect(checkAirlockSecretPath('.ssh/id_rsa')).toMatchObject({ blocked: true })
    expect(checkAirlockSecretPath('config/keys/prod.pem')).toMatchObject({ blocked: true })
    expect(checkAirlockSecretPath('personal/data-private/notes.md')).toMatchObject({ blocked: true })
    expect(
      checkAirlockSecretPath('docs/readme.md', '-----BEGIN RSA PRIVATE KEY-----\nMIIE...')
    ).toMatchObject({ blocked: true })
    expect(checkAirlockSecretPath('docs/readme.md', 'OPENAI_API_KEY=sk-proj-abc123456')).toMatchObject({
      blocked: true,
    })
    expect(checkAirlockSecretPath('docs/readme.md', 'TOKEN=ghp_1234567890abcdef')).toMatchObject({
      blocked: true,
    })
    expect(checkAirlockSecretPath('docs/readme.md', 'GOOGLE_KEY=AIzaSyDummyKey12345')).toMatchObject({
      blocked: true,
    })

    expect(checkAirlockSecretPath('docs/guide.md', '# Team Guide\nHello world')).toEqual({
      blocked: false,
    })
  })

  it('returns accurate Starter, Pro, Team, and Enterprise plan capabilities', () => {
    expect(getTeamPlanCapabilities('starter')).toMatchObject({
      maxSeats: 1,
      maxBridgeNodes: 1,
      threeTierDrawer: false,
      orgAirlockPolicy: false,
      sharedAdminPool: false,
      basicSecretGuard: true,
    })
    expect(getTeamPlanCapabilities('pro')).toMatchObject({
      maxSeats: 3,
      maxBridgeNodes: 3,
      customDomainIncluded: true,
      threeTierDrawer: false,
      orgAirlockPolicy: false,
      sharedAdminPool: false,
      basicSecretGuard: true,
    })
    expect(getTeamPlanCapabilities('team')).toMatchObject({
      maxSeats: 5,
      maxBridgeNodes: -1,
      customDomainIncluded: true,
      threeTierDrawer: true,
      orgAirlockPolicy: true,
      sharedAdminPool: true,
      basicSecretGuard: true,
    })
    expect(getTeamPlanCapabilities('enterprise')).toMatchObject({
      maxSeats: -1,
      maxBridgeNodes: -1,
      customDomainIncluded: true,
      threeTierDrawer: true,
      orgAirlockPolicy: true,
      sharedAdminPool: true,
      basicSecretGuard: true,
    })
  })
})

describe('portal-teams invites and members API', () => {
  it('seeds owner on team create, creates one-time SHA-256 invites (admin-only), enforces 410 on reuse/expiry, and manages member roles/status', async () => {
    const { app, dbPath, ownerHeaders, memberHeaders, adminHeaders } = await fixture()

    const created = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: {
        name: 'Invite Lab',
        slug: 'invite-lab',
        execution_mode: 'local_bridge',
        preset: 'product',
      },
    })
    expect(created.statusCode).toBe(201)

    // Creator is automatically seeded as owner/active
    const initialMembers = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/invite-lab/members',
      headers: ownerHeaders,
    })
    expect(initialMembers.statusCode).toBe(200)
    expect(initialMembers.json().members).toEqual([
      expect.objectContaining({
        team_slug: 'invite-lab',
        user_id: 'alice-owner',
        role: 'owner',
        status: 'active',
      }),
    ])

    // Non-admin cannot create invite -> 403
    const forbiddenInvite = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/invite-lab/invites',
      headers: memberHeaders,
      payload: { role: 'member' },
    })
    expect(forbiddenInvite.statusCode).toBe(403)

    // Owner creates one-time invite -> 201 + DB stores only SHA-256 hash
    const inviteRes = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/invite-lab/invites',
      headers: ownerHeaders,
      payload: { role: 'member' },
    })
    expect(inviteRes.statusCode).toBe(201)
    const inviteBody = inviteRes.json()
    expect(typeof inviteBody.invite_id).toBe('string')
    expect(typeof inviteBody.invite_token).toBe('string')
    expect(inviteBody.invite_token.length).toBeGreaterThanOrEqual(24)
    expect(inviteBody.invite_url).toContain('/team/invite-lab')
    expect(inviteBody.role).toBe('member')
    expect(typeof inviteBody.expires_at).toBe('number')

    const db = new DatabaseSync(dbPath)
    const inviteRow = db.prepare('SELECT token_hash, used_at FROM team_invites WHERE id = ?').get(inviteBody.invite_id) as {
      token_hash: string
      used_at: number | null
    }
    db.close()
    const expectedHash = crypto.createHash('sha256').update(inviteBody.invite_token).digest('hex')
    expect(inviteRow.token_hash).toBe(expectedHash)
    expect(inviteRow.token_hash).not.toBe(inviteBody.invite_token)
    expect(inviteRow.used_at).toBeNull()

    // Invalid invite token -> 401
    const badAccept = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/invite-lab/invites/accept',
      headers: memberHeaders,
      payload: { invite_token: 'invalid-token-1234567890' },
    })
    expect(badAccept.statusCode).toBe(401)

    // Valid invite accept -> 200 + adds member
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/invite-lab/invites/accept',
      headers: memberHeaders,
      payload: { invite_token: inviteBody.invite_token },
    })
    expect(accepted.statusCode).toBe(200)
    expect(accepted.json().member).toMatchObject({
      team_slug: 'invite-lab',
      user_id: 'bob-member',
      role: 'member',
      status: 'active',
    })

    // Reusing the same invite token -> 410 Gone
    const reused = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/invite-lab/invites/accept',
      headers: adminHeaders,
      payload: { invite_token: inviteBody.invite_token },
    })
    expect(reused.statusCode).toBe(410)

    // Expired invite -> 410 Gone
    const expiredInvite = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/invite-lab/invites',
      headers: ownerHeaders,
      payload: { role: 'member', expires_in_ms: -1000 },
    })
    expect(expiredInvite.statusCode).toBe(201)
    const expiredAccept = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/invite-lab/invites/accept',
      headers: adminHeaders,
      payload: { invite_token: expiredInvite.json().invite_token },
    })
    expect(expiredAccept.statusCode).toBe(410)

    // Non-admin PATCH member -> 403
    const forbiddenPatch = await app.inject({
      method: 'PATCH',
      url: '/api/portal/teams/invite-lab/members/bob-member',
      headers: memberHeaders,
      payload: { role: 'admin' },
    })
    expect(forbiddenPatch.statusCode).toBe(403)

    // Owner PATCH member role & status -> 200
    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/portal/teams/invite-lab/members/bob-member',
      headers: ownerHeaders,
      payload: { role: 'admin', status: 'read_only' },
    })
    expect(patched.statusCode).toBe(200)
    expect(patched.json().member).toMatchObject({
      team_slug: 'invite-lab',
      user_id: 'bob-member',
      role: 'admin',
      status: 'read_only',
    })

    // GET members reflects updated role & status
    const membersAfter = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/invite-lab/members',
      headers: ownerHeaders,
    })
    expect(membersAfter.statusCode).toBe(200)
    expect(membersAfter.json().members).toHaveLength(2)
  })
})
