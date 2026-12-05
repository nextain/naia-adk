import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from '../server.js'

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
