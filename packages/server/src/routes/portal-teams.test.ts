import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { createServer } from '../server.js'
import * as portalTeamsModule from './portal-teams.js'
import {
  portalTeamsRoutes,
  computeAutoModelRouting,
  checkAirlockSecretPath,
  getTeamPlanCapabilities,
  computeTeamMonthlyCreditCost,
  evaluateTeamBillingState,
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

    // Forged x-ax-role: admin without team_members membership -> 403
    const forgedAdmin = await app.inject({
      method: 'PATCH',
      url: '/api/portal/teams/beta-ops/settings',
      headers: adminHeaders,
      payload: { custom_domain: 'evil.example.io' },
    })
    expect(forgedAdmin.statusCode).toBe(403)

    // Owner PATCH succeeds -> 200
    const updated = await app.inject({
      method: 'PATCH',
      url: '/api/portal/teams/beta-ops/settings',
      headers: ownerHeaders,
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
        pairing_token: 'test-wrong-token-value-123456',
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

    // Non-member GET /bridge/nodes is blocked (IDOR -> 403)
    const nonMemberNodes = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/bridge-lab/bridge/nodes',
      headers: memberHeaders,
    })
    expect(nonMemberNodes.statusCode).toBe(403)

    // GET /bridge/nodes returns registered node to team owner/member
    const nodesRes = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/bridge-lab/bridge/nodes',
      headers: ownerHeaders,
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
    expect(typeof pairBody.node_secret).toBe('string')
    expect(pairBody.node_secret.length).toBeGreaterThanOrEqual(32)

    // POST /heartbeat without Authorization Bearer -> 401
    const unauthHb = await app.inject({
      method: 'POST',
      url: `/api/portal/teams/bridge-lab/bridge/nodes/${pairBody.node.id}/heartbeat`,
      headers: { host: 'localhost:3241' },
      payload: {},
    })
    expect(unauthHb.statusCode).toBe(401)

    // POST /heartbeat with valid Bearer node_secret (headless, no human login headers) -> 200
    const hb = await app.inject({
      method: 'POST',
      url: `/api/portal/teams/bridge-lab/bridge/nodes/${pairBody.node.id}/heartbeat`,
      headers: { host: 'localhost:3241', authorization: `Bearer ${pairBody.node_secret}` },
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

    // Non-existent node heartbeat with dummy Bearer -> 401 (no existence oracle)
    const missingHb = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/bridge-lab/bridge/nodes/nonexistent-node/heartbeat',
      headers: { host: 'localhost:3241', authorization: 'Bearer dummy-secret-token' },
      payload: {},
    })
    expect(missingHb.statusCode).toBe(401)

    // DELETE /bridge/nodes/:nodeId revokes node; subsequent heartbeat -> 401
    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/api/portal/teams/bridge-lab/bridge/nodes/${pairBody.node.id}`,
      headers: ownerHeaders,
    })
    expect(revokeRes.statusCode).toBe(200)
    expect(revokeRes.json().status).toBe('revoked')

    const revokedHb = await app.inject({
      method: 'POST',
      url: `/api/portal/teams/bridge-lab/bridge/nodes/${pairBody.node.id}/heartbeat`,
      headers: { host: 'localhost:3241', authorization: `Bearer ${pairBody.node_secret}` },
      payload: {},
    })
    expect(revokedHb.statusCode).toBe(401)
  })
})

describe('checkAirlockSecretPath & getTeamPlanCapabilities', () => {
  it('blocks secret paths and credential patterns across all plans while allowing normal markdown', () => {
    expect(checkAirlockSecretPath('.ssh/id_rsa')).toMatchObject({ blocked: true })
    expect(checkAirlockSecretPath('config/keys/prod.pem')).toMatchObject({ blocked: true })
    expect(checkAirlockSecretPath('personal/data-private/notes.md')).toMatchObject({ blocked: true })
    expect(
      checkAirlockSecretPath('docs/readme.md', '-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIE...')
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
      payload: { invite_token: 'test-invalid-token-1234567890' },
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

  it('recognizes promoted team_members admin (role=admin, status=active) in assertTeamAdmin and blocks owner demotion with 403', async () => {
    const { app, ownerHeaders, memberHeaders } = await fixture()

    const created = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: {
        name: 'RBAC Guard Lab',
        slug: 'rbac-guard-lab',
        execution_mode: 'local_bridge',
        preset: 'product',
      },
    })
    expect(created.statusCode).toBe(201)

    const inv = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/rbac-guard-lab/invites',
      headers: ownerHeaders,
      payload: { role: 'member' },
    })
    expect(inv.statusCode).toBe(201)

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/rbac-guard-lab/invites/accept',
      headers: memberHeaders,
      payload: { invite_token: inv.json().invite_token },
    })
    expect(accepted.statusCode).toBe(200)

    // Promote bob-member to active admin
    const promoted = await app.inject({
      method: 'PATCH',
      url: '/api/portal/teams/rbac-guard-lab/members/bob-member',
      headers: ownerHeaders,
      payload: { role: 'admin', status: 'active' },
    })
    expect(promoted.statusCode).toBe(200)

    // Promoted member (with x-ax-role: member header) can now access admin-only settings
    const promotedSettings = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/rbac-guard-lab/settings',
      headers: memberHeaders,
    })
    expect(promotedSettings.statusCode).toBe(200)

    // Demoting owner is rejected with 403 (prevents owner-less team)
    const demoteOwner = await app.inject({
      method: 'PATCH',
      url: '/api/portal/teams/rbac-guard-lab/members/alice-owner',
      headers: memberHeaders,
      payload: { role: 'member' },
    })
    expect(demoteOwner.statusCode).toBe(403)
  })
})

describe('computeTeamMonthlyCreditCost and evaluateTeamBillingState', () => {
  it('computes monthly credit cost for starter/pro/team/enterprise with addons and extra seats', () => {
    expect(computeTeamMonthlyCreditCost({ plan: 'starter' })).toBe(0)
    expect(computeTeamMonthlyCreditCost({ plan: 'starter', customDomainAddon: true })).toBe(5000)
    expect(computeTeamMonthlyCreditCost({ plan: 'starter', customDomainAddon: true, extraSeats: 2 })).toBe(15000)
    expect(computeTeamMonthlyCreditCost({ plan: 'pro' })).toBe(10000)
    expect(computeTeamMonthlyCreditCost({ plan: 'pro', extraSeats: 1 })).toBe(15000)
    expect(computeTeamMonthlyCreditCost({ plan: 'team' })).toBe(30000)
    expect(computeTeamMonthlyCreditCost({ plan: 'team', extraSeats: 2 })).toBe(40000)
    expect(computeTeamMonthlyCreditCost({ plan: 'enterprise', extraSeats: 10 })).toBe(0)
  })

  it('transitions active -> grace (7d) -> soft_frozen -> active on top-up with data_preserved=true', () => {
    const DAY = 86_400_000
    const t0 = 1_700_000_000_000

    // Free plan or sufficient credits -> active
    expect(
      evaluateTeamBillingState({ monthlyCost: 0, creditBalance: 0, graceStartedAt: null, now: t0 })
    ).toEqual({
      status: 'active',
      grace_days_remaining: null,
      frozen_features: [],
      data_preserved: true,
    })
    expect(
      evaluateTeamBillingState({ monthlyCost: 10000, creditBalance: 10000, graceStartedAt: t0, now: t0 + 10 * DAY })
    ).toEqual({
      status: 'active',
      grace_days_remaining: null,
      frozen_features: [],
      data_preserved: true,
    })

    // Insufficient credits, grace just started -> grace (7 days remaining)
    expect(
      evaluateTeamBillingState({ monthlyCost: 10000, creditBalance: 2000, graceStartedAt: null, now: t0 })
    ).toEqual({
      status: 'grace',
      grace_days_remaining: 7,
      frozen_features: [],
      data_preserved: true,
    })

    // Day 6.5 (still < 7 days) -> grace (1 day remaining)
    const day6 = evaluateTeamBillingState({
      monthlyCost: 10000,
      creditBalance: 2000,
      graceStartedAt: t0,
      now: t0 + 7 * DAY - 1,
    })
    expect(day6.status).toBe('grace')
    expect(day6.grace_days_remaining).toBe(1)
    expect(day6.frozen_features).toEqual([])
    expect(day6.data_preserved).toBe(true)

    // Exactly 7 days elapsed -> soft_frozen
    const day7 = evaluateTeamBillingState({
      monthlyCost: 10000,
      creditBalance: 2000,
      graceStartedAt: t0,
      now: t0 + 7 * DAY,
    })
    expect(day7).toEqual({
      status: 'soft_frozen',
      grace_days_remaining: 0,
      frozen_features: ['custom_domain', 'extra_seats_write', 'extra_bridge_nodes', 'advanced_routing'],
      data_preserved: true,
    })
  })
})

describe('portal-teams billing & soft-freeze API', () => {
  it('enforces admin-only sync (403), soft-freezes excess members to read_only after 7d grace, and restores active immediately on top-up', async () => {
    const { app, dbPath, ownerHeaders, memberHeaders } = await fixture()
    const DAY = 86_400_000
    const t0 = 1_700_000_000_000

    const created = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: {
        name: 'Billing Lab',
        slug: 'billing-lab',
        execution_mode: 'local_bridge',
        preset: 'product',
      },
    })
    expect(created.statusCode).toBe(201)

    // Upgrade to pro plan (10,000 Cr/mo) and add bob-member
    const db = new DatabaseSync(dbPath)
    db.prepare("UPDATE team_tenants SET plan = 'pro' WHERE slug = ?").run('billing-lab')
    db.close()

    const inv = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/billing-lab/invites',
      headers: ownerHeaders,
      payload: { role: 'member' },
    })
    expect(inv.statusCode).toBe(201)
    const acc = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/billing-lab/invites/accept',
      headers: memberHeaders,
      payload: { invite_token: inv.json().invite_token },
    })
    expect(acc.statusCode).toBe(200)

    // Non-admin cannot sync billing -> 403
    const forbiddenSync = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/billing-lab/billing/sync',
      headers: memberHeaders,
      payload: { credit_balance: 0, now: t0 },
    })
    expect(forbiddenSync.statusCode).toBe(403)

    // Sync with insufficient credits at t0 -> enters grace (7 days)
    const graceSync = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/billing-lab/billing/sync',
      headers: ownerHeaders,
      payload: { credit_balance: 1000, now: t0 },
    })
    expect(graceSync.statusCode).toBe(200)
    expect(graceSync.json()).toMatchObject({
      monthly_cost: 10000,
      credit_balance: 1000,
      billing_status: 'grace',
      grace_days_remaining: 7,
      frozen_features: [],
      data_preserved: true,
    })

    // GET billing reflects grace state
    const getBilling = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/billing-lab/billing',
      headers: ownerHeaders,
    })
    expect(getBilling.statusCode).toBe(200)
    expect(getBilling.json()).toMatchObject({
      monthly_cost: 10000,
      credit_balance: 1000,
      data_preserved: true,
    })

    // Sync at t0 + 7 days -> soft_frozen; non-owner member becomes read_only, owner stays active
    const frozenSync = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/billing-lab/billing/sync',
      headers: ownerHeaders,
      payload: { credit_balance: 1000, now: t0 + 7 * DAY },
    })
    expect(frozenSync.statusCode).toBe(200)
    expect(frozenSync.json()).toMatchObject({
      billing_status: 'soft_frozen',
      grace_days_remaining: 0,
      frozen_features: ['custom_domain', 'extra_seats_write', 'extra_bridge_nodes', 'advanced_routing'],
      data_preserved: true,
    })

    const membersFrozen = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/billing-lab/members',
      headers: ownerHeaders,
    })
    expect(membersFrozen.json().members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ user_id: 'alice-owner', role: 'owner', status: 'active' }),
        expect.objectContaining({ user_id: 'bob-member', role: 'member', status: 'read_only' }),
      ])
    )

    // Top-up credits >= 10000 -> immediately active, grace_started_at cleared, read_only member restored to active
    const restoredSync = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/billing-lab/billing/sync',
      headers: ownerHeaders,
      payload: { credit_balance: 30000, now: t0 + 8 * DAY },
    })
    expect(restoredSync.statusCode).toBe(200)
    expect(restoredSync.json()).toMatchObject({
      billing_status: 'active',
      grace_days_remaining: null,
      frozen_features: [],
      data_preserved: true,
    })

    const membersRestored = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/billing-lab/members',
      headers: ownerHeaders,
    })
    expect(membersRestored.json().members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ user_id: 'alice-owner', role: 'owner', status: 'active' }),
        expect.objectContaining({ user_id: 'bob-member', role: 'member', status: 'active' }),
      ])
    )
  })
})

async function fixtureWithResolver(resolveCname?: (hostname: string) => Promise<string[]>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-teams-dns-'))
  const dbPath = path.join(root, 'data-company', 'messenger', 'messenger.db')
  const app = Fastify()
  app.addHook('onRequest', async (req) => {
    ;(req as any).trust = { trusted: true, secretValid: true, originOk: true }
  })
  await app.register(portalTeamsRoutes, {
    prefix: '/api/portal/teams',
    dbPath,
    ...(resolveCname ? { resolveCname } : {}),
  } as any)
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

describe('verifyCustomDomainDns and buildOnpremInstallBundle', () => {
  it('verifies CNAME matching teams.naia.land (with trailing dot normalization) and handles mismatch/errors', async () => {
    const verifyCustomDomainDns = (portalTeamsModule as any).verifyCustomDomainDns
    expect(typeof verifyCustomDomainDns).toBe('function')

    const matched = await verifyCustomDomainDns('team.example.io', async () => ['TEAMS.NAIA.LAND.'])
    expect(matched).toEqual({
      domain: 'team.example.io',
      cname_target: 'teams.naia.land',
      cname_verified: true,
      tls_status: 'active',
      resolved_records: ['teams.naia.land'],
    })

    const mismatched = await verifyCustomDomainDns('team.example.io', async () => ['other.example.net.'])
    expect(mismatched).toEqual({
      domain: 'team.example.io',
      cname_target: 'teams.naia.land',
      cname_verified: false,
      tls_status: 'pending_dns',
      resolved_records: ['other.example.net'],
    })

    const dnsError = await verifyCustomDomainDns('team.example.io', async () => {
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    })
    expect(dnsError).toEqual({
      domain: 'team.example.io',
      cname_target: 'teams.naia.land',
      cname_verified: false,
      tls_status: 'pending_dns',
      resolved_records: [],
    })

    const invalidHost = await verifyCustomDomainDns('not a valid host!!', async () => ['teams.naia.land'])
    expect(invalidHost).toMatchObject({
      cname_target: 'teams.naia.land',
      cname_verified: false,
      tls_status: 'pending_dns',
      resolved_records: [],
    })
  })

  it('builds safe 1-line Docker/systemd install commands and rejects unsafe slug/token/hubUrl', () => {
    const buildOnpremInstallBundle = (portalTeamsModule as any).buildOnpremInstallBundle
    expect(typeof buildOnpremInstallBundle).toBe('function')

    const token = 'deadbeef00000000deadbeef00000000'
    const bundle = buildOnpremInstallBundle({ slug: 'acme-lab', pairingToken: token })
    expect(bundle.pairing_token).toBe(token)
    expect(bundle.docker_command).toContain('docker run -d --name naia-bridge-acme-lab')
    expect(bundle.docker_command).toContain('NAIA_TEAM_SLUG=acme-lab')
    expect(bundle.docker_command).toContain(`NAIA_PAIRING_TOKEN=${token}`)
    expect(bundle.docker_command).toContain('NAIA_HUB_URL=https://www.naia.land')
    expect(bundle.systemd_command).toContain('curl -fsSL https://www.naia.land/install/naia-bridge.sh')
    expect(bundle.systemd_command).toContain(`NAIA_TEAM_SLUG=acme-lab NAIA_PAIRING_TOKEN=${token}`)
    expect(bundle.env_snippet).toContain('NAIA_TEAM_SLUG=acme-lab')

    expect(() => buildOnpremInstallBundle({ slug: 'bad;rm -rf /', pairingToken: token })).toThrow()
    expect(() => buildOnpremInstallBundle({ slug: 'acme-lab', pairingToken: 'not-hex;whoami' })).toThrow()
    expect(() =>
      buildOnpremInstallBundle({ slug: 'acme-lab', pairingToken: token, hubUrl: 'javascript:alert(1)' })
    ).toThrow()
  })
})

describe('portal-teams custom domain CNAME/TLS verify API', () => {
  it('enforces RBAC (403), missing team (404), plan gating (402 on Starter without addon), and persists verified TLS status', async () => {
    const { app, dbPath, ownerHeaders, memberHeaders } = await fixtureWithResolver(async (host) => {
      if (host === 'team.example.io') return ['teams.naia.land.']
      return []
    })

    // Missing team -> 404
    const missingGet = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/no-such-team/domain',
      headers: ownerHeaders,
    })
    expect(missingGet.statusCode).toBe(404)

    const created = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: {
        name: 'Domain Lab',
        slug: 'domain-lab',
        execution_mode: 'local_bridge',
        preset: 'product',
      },
    })
    expect(created.statusCode).toBe(201)

    // Non-admin -> 403
    const memberVerify = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/domain-lab/domain/verify',
      headers: memberHeaders,
      payload: { custom_domain: 'team.example.io' },
    })
    expect(memberVerify.statusCode).toBe(403)

    // Starter plan without custom_domain_addon -> 402
    const starterVerify = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/domain-lab/domain/verify',
      headers: ownerHeaders,
      payload: { custom_domain: 'team.example.io' },
    })
    expect(starterVerify.statusCode).toBe(402)

    // Upgrade to pro plan -> verify succeeds with active TLS and persists in GET /:slug/domain
    const db = new DatabaseSync(dbPath)
    db.prepare("UPDATE team_tenants SET plan = 'pro' WHERE slug = ?").run('domain-lab')
    db.close()

    const proVerify = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/domain-lab/domain/verify',
      headers: ownerHeaders,
      payload: { custom_domain: 'team.example.io' },
    })
    expect(proVerify.statusCode).toBe(200)
    expect(proVerify.json()).toEqual({
      ok: true,
      domain: 'team.example.io',
      cname_target: 'teams.naia.land',
      cname_verified: true,
      tls_status: 'active',
      resolved_records: ['teams.naia.land'],
    })

    const getDomain = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/domain-lab/domain',
      headers: ownerHeaders,
    })
    expect(getDomain.statusCode).toBe(200)
    expect(getDomain.json()).toEqual({
      custom_domain: 'team.example.io',
      cname_target: 'teams.naia.land',
      cname_verified: true,
      tls_status: 'active',
      plan_eligible: true,
    })
  })
})

describe('portal-teams on-prem 1-line install bundle API', () => {
  it('enforces RBAC (403), generates Docker/systemd bundle with SHA-256 hash only in DB, and pairs once via bridge/pair (reuse -> 401)', async () => {
    const { app, dbPath, ownerHeaders, memberHeaders } = await fixtureWithResolver()

    const created = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: {
        name: 'OnPrem Lab',
        slug: 'onprem-lab',
        execution_mode: 'onprem_bridge',
        preset: 'product',
      },
    })
    expect(created.statusCode).toBe(201)

    // Non-admin -> 403
    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/onprem-lab/bridge/onprem-bundle',
      headers: memberHeaders,
      payload: {},
    })
    expect(forbidden.statusCode).toBe(403)

    // Admin -> 200 with Docker/systemd 1-line commands
    const bundleRes = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/onprem-lab/bridge/onprem-bundle',
      headers: ownerHeaders,
      payload: {},
    })
    expect(bundleRes.statusCode).toBe(200)
    const body = bundleRes.json()
    expect(body.ok).toBe(true)
    expect(body.slug).toBe('onprem-lab')
    expect(body.mode).toBe('onprem_bridge')
    expect(body.pairing_token).toMatch(/^[a-f0-9]{64}$/)
    expect(body.docker_command).toContain('docker run -d --name naia-bridge-onprem-lab')
    expect(body.systemd_command).toContain('curl -fsSL https://www.naia.land/install/naia-bridge.sh')

    // DB stores only SHA-256 hash, never plaintext token
    const db = new DatabaseSync(dbPath)
    const row = db
      .prepare('SELECT bridge_pairing_token_hash FROM team_tenants WHERE slug = ?')
      .get('onprem-lab') as { bridge_pairing_token_hash: string }
    db.close()
    const expectedHash = crypto.createHash('sha256').update(body.pairing_token).digest('hex')
    expect(row.bridge_pairing_token_hash).toBe(expectedHash)
    expect(row.bridge_pairing_token_hash).not.toBe(body.pairing_token)

    // Pair once with issued token -> 201
    const pairOk = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/onprem-lab/bridge/pair',
      headers: ownerHeaders,
      payload: {
        pairing_token: body.pairing_token,
        node_name: 'office-server-01',
        host_os: 'linux',
        cli_pool: [{ cli: 'claude', models: ['claude-sonnet-4'] }],
      },
    })
    expect(pairOk.statusCode).toBe(201)

    // Reuse same token -> 401
    const pairReuse = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/onprem-lab/bridge/pair',
      headers: ownerHeaders,
      payload: {
        pairing_token: body.pairing_token,
        node_name: 'office-server-02',
        host_os: 'linux',
        cli_pool: [{ cli: 'claude', models: ['claude-sonnet-4'] }],
      },
    })
    expect(pairReuse.statusCode).toBe(401)
  })
})

describe('Tier 2 M1: IDOR guards, headless bridge/preview, invite demotion guard, preset multi-team seeding', () => {
  let tmpDir: string | undefined
  let app: ReturnType<typeof Fastify> | undefined
  const ownerHeaders = {
    'x-naia-gate-verified': '1',
    'x-ax-account-key': 'alice-owner',
  }
  const memberHeaders = {
    'x-naia-gate-verified': '1',
    'x-ax-account-key': 'bob-member',
  }

  afterEach(async () => {
    if (app) {
      await app.close()
      app = undefined
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true })
      tmpDir = undefined
    }
  })

  it('blocks IDOR on GET /:slug, /members, /billing, prevents owner demotion, supports headless preview & pair, and seeds multiple teams without handle collision', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'naia-teams-m1-'))
    const dbPath = path.join(tmpDir, 'messenger.sqlite')
    const { MessengerStore } = await import('../messenger-store.js')
    const store = new MessengerStore(dbPath)
    store.close()

    app = Fastify()
    app.addHook('onRequest', async (req: any) => {
      req.trust = { trusted: true, secretValid: true, originOk: true }
    })
    await app.register(portalTeamsRoutes, {
      prefix: '/api/portal/teams',
      dbPath,
      adkRoot: tmpDir,
      messengerStatus: { enabled: true },
    })
    await app.ready()

    // Create Team 1 (product preset) & Team 2 (marketing preset)
    const t1 = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: { name: 'Alpha Product', slug: 'alpha-prod', execution_mode: 'local_bridge', preset: 'product' },
    })
    expect(t1.statusCode).toBe(201)
    const t2 = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: { name: 'Beta Marketing', slug: 'beta-mkt', execution_mode: 'local_bridge', preset: 'marketing' },
    })
    expect(t2.statusCode).toBe(201)

    // Both teams seeded preset channels, groups (handle='base' without UNIQUE collision), and tenant-scoped docs
    const db = new DatabaseSync(dbPath)
    const t1Channels = (db.prepare('SELECT name FROM channels WHERE team_slug = ?').all('alpha-prod') as Array<{ name: string }>).map((r) => r.name)
    const t2Channels = (db.prepare('SELECT name FROM channels WHERE team_slug = ?').all('beta-mkt') as Array<{ name: string }>).map((r) => r.name)
    const t1Groups = (db.prepare('SELECT handle FROM messenger_groups WHERE team_slug = ?').all('alpha-prod') as Array<{ handle: string }>).map((r) => r.handle)
    const t2Groups = (db.prepare('SELECT handle FROM messenger_groups WHERE team_slug = ?').all('beta-mkt') as Array<{ handle: string }>).map((r) => r.handle)
    db.close()
    expect(t1Channels).toEqual(expect.arrayContaining(['일반', '업무-요청', '기획-스펙', '개발-리뷰']))
    expect(t2Channels).toEqual(expect.arrayContaining(['일반', '업무-요청', '콘텐츠-일정', '지표-브리프']))
    expect(t1Groups).toEqual(expect.arrayContaining(['base', 'product']))
    expect(t2Groups).toEqual(expect.arrayContaining(['base', 'marketing']))

    // Tenant-seeded channels do NOT leak into global MessengerStore.listChannels() or canAccess()
    const verifyStore = new MessengerStore(dbPath)
    const globalChannels = verifyStore.listChannels({ id: 'bob-member', kind: 'human' }) as Array<{ id: string; name: string }>
    const t1ChannelRow = verifyStore.db.prepare('SELECT id FROM channels WHERE team_slug = ? LIMIT 1').get('alpha-prod') as { id: string }
    expect(globalChannels.map((c) => c.id)).not.toContain(t1ChannelRow.id)
    expect(verifyStore.canAccess(t1ChannelRow.id, { id: 'bob-member', kind: 'human' })).toBe(false)
    expect(verifyStore.canAccess(t1ChannelRow.id, { id: 'bob-member', kind: 'human' }, 'alpha-prod')).toBe(true)
    verifyStore.close()
    expect(fs.existsSync(path.join(tmpDir, 'data-tenants', 'alpha-prod', 'docs', 'base', 'index.md'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'data-tenants', 'alpha-prod', 'docs', 'product', 'index.md'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'data-tenants', 'beta-mkt', 'docs', 'base', 'index.md'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'data-tenants', 'beta-mkt', 'docs', 'marketing', 'index.md'))).toBe(true)

    // Non-member IDOR blocked across GET /:slug, /members, /billing
    for (const url of [
      '/api/portal/teams/alpha-prod',
      '/api/portal/teams/alpha-prod/members',
      '/api/portal/teams/alpha-prod/billing',
    ]) {
      const blocked = await app.inject({ method: 'GET', url, headers: memberHeaders })
      expect(blocked.statusCode).toBe(403)
    }

    // Create invite -> headless preview works WITHOUT human auth headers
    const invRes = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/invites',
      headers: ownerHeaders,
      payload: { role: 'member' },
    })
    expect(invRes.statusCode).toBe(201)
    const inviteToken = invRes.json().invite_token as string

    const previewRes = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/invites/preview',
      payload: { invite_token: inviteToken },
    })
    expect(previewRes.statusCode).toBe(200)
    expect(previewRes.json()).toMatchObject({ team_name: 'Alpha Product', slug: 'alpha-prod', role: 'member', valid: true })

    // Owner clicking member invite is NOT demoted and does NOT consume the invite token
    const ownerSelfAccept = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/invites/accept',
      headers: ownerHeaders,
      payload: { invite_token: inviteToken },
    })
    expect(ownerSelfAccept.statusCode).toBe(200)
    expect(ownerSelfAccept.json()).toMatchObject({ already_member: true, member: { role: 'owner' } })

    // Invited member can still accept the unconsumed token and now sees the team in GET /api/portal/teams
    const bobAccept = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/invites/accept',
      headers: memberHeaders,
      payload: { invite_token: inviteToken },
    })
    expect(bobAccept.statusCode).toBe(200)
    expect(bobAccept.json().member).toMatchObject({ user_id: 'bob-member', role: 'member', status: 'active' })

    const bobTeams = await app.inject({ method: 'GET', url: '/api/portal/teams', headers: memberHeaders })
    expect(bobTeams.statusCode).toBe(200)
    expect(bobTeams.json().teams.map((t: any) => t.slug)).toContain('alpha-prod')

    const bobSummary = await app.inject({ method: 'GET', url: '/api/portal/teams/alpha-prod', headers: memberHeaders })
    expect(bobSummary.statusCode).toBe(200)
    expect(bobSummary.json().role).toBe('member')

    // Reissue pairing token + headless pair WITHOUT human auth headers
    const reissue = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/bridge/pairing-token',
      headers: ownerHeaders,
    })
    expect(reissue.statusCode).toBe(200)
    const headlessPair = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/bridge/pair',
      payload: {
        pairing_token: reissue.json().pairing_token,
        node_name: 'headless-daemon',
        host_os: 'linux',
        cli_pool: [{ cli: 'codex', models: ['gpt-5'] }],
      },
    })
    expect(headlessPair.statusCode).toBe(201)
    expect(typeof headlessPair.json().node_secret).toBe('string')

    // Expired pairing token & legacy NULL expires_at fail closed (401)
    const reissue2 = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/bridge/pairing-token',
      headers: ownerHeaders,
    })
    expect(reissue2.statusCode).toBe(200)
    const db2 = new DatabaseSync(dbPath)
    db2.prepare('UPDATE team_tenants SET bridge_pairing_expires_at = NULL WHERE slug = ?').run('alpha-prod')
    db2.close()
    const nullExpPair = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/bridge/pair',
      payload: { pairing_token: reissue2.json().pairing_token, node_name: 'stale-box', host_os: 'linux', cli_pool: [] },
    })
    expect(nullExpPair.statusCode).toBe(401)

    // 401 code distinction: auth_required vs invalid_invite_token
    const unauthAccept = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/invites/accept',
      payload: { invite_token: 'anything' },
    })
    expect(unauthAccept.statusCode).toBe(401)
    expect(unauthAccept.json().code).toBe('auth_required')

    const badTokenAccept = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/invites/accept',
      headers: memberHeaders,
      payload: { invite_token: 'definitely-wrong-token' },
    })
    expect(badTokenAccept.statusCode).toBe(401)
    expect(badTokenAccept.json().code).toBe('invalid_invite_token')

    // invites/preview failure states & non-enumerating missing slug
    const usedPreview = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/invites/preview',
      payload: { invite_token: inviteToken },
    })
    expect(usedPreview.statusCode).toBe(200)
    expect(usedPreview.json()).toMatchObject({ valid: false, reason: 'already_used' })

    const missingSlugPreview = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/no-such-team/invites/preview',
      payload: { invite_token: 'bogus' },
    })
    expect(missingSlugPreview.statusCode).toBe(200)
    expect(missingSlugPreview.json()).toEqual({ valid: false, reason: 'invalid_token' })

    const badTokenPreview = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/invites/preview',
      payload: { invite_token: 'bogus' },
    })
    expect(badTokenPreview.statusCode).toBe(200)
    expect(badTokenPreview.json()).toEqual({ valid: false, reason: 'invalid_token' })

    // read_only member accepting an admin invite retains read_only status
    await app.inject({
      method: 'PATCH',
      url: '/api/portal/teams/alpha-prod/members/bob-member',
      headers: ownerHeaders,
      payload: { status: 'read_only' },
    })
    const adminInv = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/invites',
      headers: ownerHeaders,
      payload: { role: 'admin' },
    })
    const bobAdminAccept = await app.inject({
      method: 'POST',
      url: '/api/portal/teams/alpha-prod/invites/accept',
      headers: memberHeaders,
      payload: { invite_token: adminInv.json().invite_token },
    })
    expect(bobAdminAccept.statusCode).toBe(200)
    expect(bobAdminAccept.json().member).toMatchObject({ role: 'admin', status: 'read_only' })
  })

  it('migrates legacy messenger_groups (global handle UNIQUE) without losing messenger_group_members rows', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'naia-legacy-groups-'))
    const dbPath = path.join(tmpDir, 'legacy.sqlite')
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE messenger_groups(
        id TEXT PRIMARY KEY,
        handle TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        has_docs_box INTEGER NOT NULL DEFAULT 0,
        visibility TEXT NOT NULL DEFAULT 'open' CHECK(visibility IN ('open','restricted')),
        master_agent_id TEXT DEFAULT NULL
      );
      CREATE TABLE messenger_group_members(
        group_id TEXT NOT NULL REFERENCES messenger_groups(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL,
        member_kind TEXT NOT NULL CHECK(member_kind IN ('human','agent')),
        PRIMARY KEY(group_id,member_id,member_kind)
      );
      INSERT INTO messenger_groups(id, handle, name, created_by, created_at, has_docs_box, visibility)
        VALUES ('grp-legacy-1', 'base', '기본', 'luke', 1000, 1, 'open');
      INSERT INTO messenger_group_members(group_id, member_id, member_kind)
        VALUES ('grp-legacy-1', 'luke', 'human');
    `)
    legacy.close()

    const { MessengerStore } = await import('../messenger-store.js')
    const store = new MessengerStore(dbPath)
    // Legacy row & member preserved
    const members = store.db.prepare('SELECT * FROM messenger_group_members WHERE group_id = ?').all('grp-legacy-1')
    expect(members).toHaveLength(1)
    // Tenant-scoped group with same handle='base' inserts cleanly without UNIQUE failure
    store.db
      .prepare("INSERT INTO messenger_groups(id, handle, name, created_by, created_at, has_docs_box, visibility, team_slug) VALUES ('grp-t2', 'base', '기본', 'alice', 2000, 1, 'open', 'team-two')")
      .run()
    // Global listGroups() does not leak tenant-scoped groups
    expect(store.listGroups().map((g) => g.id)).toEqual(['grp-legacy-1'])
    expect(store.listGroups(undefined, 'team-two').map((g) => g.id)).toEqual(['grp-t2'])
    store.close()
  })
})
