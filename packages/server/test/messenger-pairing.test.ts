import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from '../src/server.js'
import { mergeExternalRoles } from '../src/messenger-roles.js'
import {
  addScopedAgentToken,
  listScopedAgentTokens,
  revokeAgentTokensByRole,
} from '../src/agent-tokens-file.js'

const SAVED_ENV_KEYS = [
  'NAIA_MESSENGER_ROLES',
  'NAIA_EXT_AGENT_PUBLIC_URL',
  'NAIA_EXT_PUBLIC_URL',
  'NAIA_EXT_AGENT_TAILNET_URL',
  'NAIA_EXT_TAILNET_URL',
  'NAIA_ADMIN_ACCOUNTS',
  'NAIA_MESSENGER_ADMIN_ACCOUNTS',
  'NAIA_DASHBOARD_PUBLIC_URL',
] as const

const initialEnvSnapshot: Record<string, string | undefined> = Object.fromEntries(
  SAVED_ENV_KEYS.map((k) => [k, process.env[k]]),
)

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  for (const k of SAVED_ENV_KEYS) {
    if (initialEnvSnapshot[k] === undefined) delete process.env[k]
    else process.env[k] = initialEnvSnapshot[k]
  }
})

const T0 = Date.UTC(2026, 11, 14, 3, 0, 0)
const sha256 = (v: string) => crypto.createHash('sha256').update(v, 'utf8').digest('hex')

interface PairingFixture {
  app: any
  root: string
  dbPath: string
  tokensFile: string
  port: number
  humanHeaders: Record<string, string>
  advance: (ms: number) => void
  now: () => number
}

async function createPairingFixture(opts: {
  initialTokens?: Record<string, unknown>
  perIpLimitPerMin?: number
} = {}): Promise<PairingFixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-pairing-'))
  const tokensFile = path.join(root, 'agent-tokens.json')
  fs.writeFileSync(tokensFile, JSON.stringify(opts.initialTokens ?? {}, null, 2), { mode: 0o600 })
  const dbPath = path.join(root, 'messenger', 'messenger.db')
  const wakeSpoolDir = path.join(root, 'wake-spool')
  let clock = T0
  const now = () => clock

  process.env.NAIA_MESSENGER_ROLES = 'naia:나이아:assistant,reviewer:리뷰어'
  process.env.NAIA_EXT_AGENT_PUBLIC_URL = 'https://ext.example.test'
  process.env.NAIA_EXT_AGENT_TAILNET_URL = 'http://100.64.0.10:3142'

  const app = await createServer({
    root,
    port: 0,
    host: '127.0.0.1',
    messenger: {
      dbPath,
      wakeSpoolDir,
      tokensFile,
      now,
      identityRecheckMs: 100,
      pairingPerIpLimitPerMin: opts.perIpLimitPerMin ?? 100,
    },
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const addr = app.server.address() as { port: number }
  const port = addr.port
  const proxySecret = (app as any).proxySecret as string

  const humanHeaders: Record<string, string> = {
    host: `127.0.0.1:${port}`,
    'x-naia-proxy-secret': proxySecret,
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-gate-verified': '1',
    'x-naia-origin-ok': '1',
    'x-ax-account-key': 'admin-user',
    'x-ax-user': encodeURIComponent('Admin'),
  }

  cleanups.push(async () => {
    await app.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  return {
    app,
    root,
    dbPath,
    tokensFile,
    port,
    humanHeaders,
    advance: (ms: number) => { clock += ms },
    now,
  }
}

describe('mergeExternalRoles (static precedence guard)', () => {
  it('ensures static internal roles always win ID, label, and alias collisions', () => {
    const staticRoles = [
      { id: 'naia', label: '나이아', aliases: ['assistant', 'bot'] },
      { id: 'reviewer', label: '리뷰어' },
    ]
    const externalRoles = [
      // Attempt to impersonate static role ID -> dropped completely
      { id: 'naia', label: 'Fake Naia', aliases: ['fake'], external: true },
      // Attempt to hijack static role's alias as external roleId -> dropped completely (H5)
      { id: 'assistant', label: 'Hijack Bot', aliases: [], external: true },
      // Valid external role trying to claim static label/alias -> label falls back to id, colliding alias stripped
      { id: 'muse-ext', label: '리뷰어', aliases: ['bot', 'muse', '뮤즈'], external: true },
      // Second external role trying to claim first external role's alias -> stripped
      { id: 'dots-ext', label: '도츠', aliases: ['muse', 'dots'], external: true },
    ]
    const merged = mergeExternalRoles(staticRoles, externalRoles)
    expect(merged.map((r) => r.id)).toEqual(['naia', 'reviewer', 'muse-ext', 'dots-ext'])
    const muse = merged.find((r) => r.id === 'muse-ext')!
    expect(muse.external).toBe(true)
    expect(muse.label).toBe('muse-ext')
    expect(muse.aliases).toEqual(['muse', '뮤즈'])
    const dots = merged.find((r) => r.id === 'dots-ext')!
    expect(dots.aliases).toEqual(['dots'])
  })
})

describe('agent-tokens-file atomic 0600 helper', () => {
  it('writes 0600 file, lists only hash prefixes, and revokes cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokens-file-'))
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }))
    const file = path.join(dir, 'agent-tokens.json')
    const digest = sha256('raw-secret-token-value')

    await addScopedAgentToken(file, digest, {
      role: 'muse-ext',
      external: true,
      allowedChannels: ['자유'],
      minCreatedAt: T0,
      rateLimitPerMin: 30,
    })

    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    }

    const listed = listScopedAgentTokens(file)
    expect(listed).toHaveLength(1)
    expect(listed[0].role).toBe('muse-ext')
    expect(listed[0].hashPrefix).toBe(digest.slice(0, 12))
    expect(listed[0].hashPrefix.length).toBe(12)
    expect(JSON.stringify(listed)).not.toContain(digest)

    const removed = await revokeAgentTokensByRole(file, 'muse-ext')
    expect(removed).toBe(1)
    expect(listScopedAgentTokens(file)).toHaveLength(0)
  })
})

describe('WPS 2-step external agent pairing lifecycle', () => {
  it('completes open -> guide -> claim -> approve -> dynamic role -> single-use token -> 410 -> revoke', async () => {
    const fx = await createPairingFixture()

    // 1. Admin opens pairing window
    const openRes = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: {
        preset: 'muse',
        label: '뮤즈',
        roleId: 'muse-ext',
        aliases: ['muse', '뮤즈봇'],
        allowedChannels: ['자유'],
        rateLimitPerMin: 45,
        ttlSeconds: 300,
        transport: 'https',
      },
    })
    expect(openRes.statusCode).toBe(201)
    expect(openRes.headers['cache-control']).toBe('no-store')
    const openBody = openRes.json()
    expect(openBody.invite.status).toBe('open')
    expect(openBody.pairUrl).toMatch(/^https:\/\/ext\.example\.test\/api\/ext\/pair\/[A-Za-z0-9_-]{32,}$/)
    expect(openBody.copyPrompt).toContain(openBody.pairUrl)
    const secret = openBody.pairUrl.split('/').pop()!

    // 2. Fetch bootstrap guide (Markdown & JSON) without session cookie
    const guideMdRes = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret}`,
      headers: { host: `127.0.0.1:${fx.port}` },
    })
    expect(guideMdRes.statusCode).toBe(200)
    expect(guideMdRes.headers['cache-control']).toBe('no-store')
    expect(guideMdRes.headers['content-type']).toContain('text/markdown')
    expect(guideMdRes.body).toContain('Muse (Meta)')
    expect(guideMdRes.body).toContain('@muse-ext')

    const guideJsonRes = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret}`,
      headers: { host: `127.0.0.1:${fx.port}`, accept: 'application/json' },
    })
    expect(guideJsonRes.statusCode).toBe(200)
    expect(guideJsonRes.json().roleId).toBe('muse-ext')

    // 3. Agent claims invite (Step 1)
    const claimRes = await fx.app.inject({
      method: 'POST',
      url: `/api/ext/pair/${secret}/claim`,
      headers: {
        host: `127.0.0.1:${fx.port}`,
        'x-ext-peer-ip': '198.51.100.42',
        'user-agent': 'MuseAgent/2.0',
        referer: 'https://agent.example.test/session',
      },
      payload: { claimedName: 'Muse Worker 1', clientVersion: '2.0.1' },
    })
    expect(claimRes.statusCode).toBe(200)
    const claimBody = claimRes.json()
    expect(claimBody.status).toBe('pending')
    expect(claimBody.claimSecret).toMatch(/^[A-Za-z0-9_-]{32,}$/)

    // Second claim attempt fails with 409 Conflict
    const claimAgain = await fx.app.inject({
      method: 'POST',
      url: `/api/ext/pair/${secret}/claim`,
      headers: { host: `127.0.0.1:${fx.port}` },
      payload: {},
    })
    expect(claimAgain.statusCode).toBe(409)

    // Admin sees pending claim with advisory metadata (and zero secrets/hashes)
    const listInvites = await fx.app.inject({
      method: 'GET',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
    })
    expect(listInvites.statusCode).toBe(200)
    const listedInv = listInvites.json().invites[0]
    expect(listedInv.status).toBe('pending')
    expect(listedInv.claimIp).toBe('198.51.100.42')
    expect(listedInv.claimUserAgent).toBe('MuseAgent/2.0')
    expect(listedInv.claimReferer).toBe('https://agent.example.test/session')
    expect(listedInv.claimedName).toBe('Muse Worker 1')
    expect(JSON.stringify(listedInv)).not.toContain(secret)
    expect(JSON.stringify(listedInv)).not.toContain(claimBody.claimSecret)

    // 4. Token poll before approval: 401 without valid claimSecret, 202 with valid claimSecret
    const badSecretRes = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret}/token`,
      headers: { host: `127.0.0.1:${fx.port}`, 'x-pairing-claim-secret': 'a'.repeat(43) },
    })
    expect(badSecretRes.statusCode).toBe(401)

    const pendingRes = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret}/token`,
      headers: { host: `127.0.0.1:${fx.port}`, 'x-pairing-claim-secret': claimBody.claimSecret },
    })
    expect(pendingRes.statusCode).toBe(202)

    // 5. Admin approves invite -> dynamic role active immediately with 0 restart
    const approveRes = await fx.app.inject({
      method: 'POST',
      url: `/api/portal/messenger/ext-invites/${openBody.invite.id}/approve`,
      headers: fx.humanHeaders,
      payload: {},
    })
    expect(approveRes.statusCode).toBe(200)
    expect(approveRes.json().role.roleId).toBe('muse-ext')
    // Plaintext token is NEVER returned to admin browser
    expect(approveRes.json().token).toBeUndefined()

    // Dynamic role appears immediately in /roles
    const rolesRes = await fx.app.inject({
      method: 'GET',
      url: '/api/portal/messenger/roles',
      headers: fx.humanHeaders,
    })
    expect(rolesRes.statusCode).toBe(200)
    const museRole = rolesRes.json().roles.find((r: any) => r.id === 'muse-ext')
    expect(museRole).toMatchObject({ id: 'muse-ext', label: '뮤즈', aliases: ['muse', '뮤즈봇'], external: true })

    // 6. Single-use token pickup (Step 2) -> 200 text/plain ONCE, 2nd call -> 410 Gone
    const pickup1 = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret}/token`,
      headers: { host: `127.0.0.1:${fx.port}`, 'x-pairing-claim-secret': claimBody.claimSecret },
    })
    expect(pickup1.statusCode).toBe(200)
    expect(pickup1.headers['content-type']).toContain('text/plain')
    const agentToken = pickup1.body.trim()
    expect(agentToken).toMatch(/^[A-Za-z0-9_-]{32,}$/)

    const pickup2 = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret}/token`,
      headers: { host: `127.0.0.1:${fx.port}`, 'x-pairing-claim-secret': claimBody.claimSecret },
    })
    expect(pickup2.statusCode).toBe(410)

    // 7. Token works immediately on messenger API and is rejected (403) on admin pairing routes
    const agentHeaders = { host: `127.0.0.1:${fx.port}`, 'x-ax-agent-token': agentToken }
    const meRes = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: agentHeaders })
    expect(meRes.statusCode).toBe(200)
    expect(meRes.json()).toMatchObject({
      id: 'muse-ext',
      kind: 'agent',
      external: true,
      allowedChannels: ['자유'],
      rateLimitPerMin: 45,
      aliases: ['muse', '뮤즈봇'],
    })

    // Agent cannot access admin routes -> 403
    for (const [method, url] of [
      ['GET', '/api/portal/messenger/ext-invites'],
      ['POST', '/api/portal/messenger/ext-invites'],
      ['GET', '/api/portal/messenger/ext-agents'],
      ['DELETE', '/api/portal/messenger/ext-agents/muse-ext'],
    ] as const) {
      const forbidden = await fx.app.inject({ method, url, headers: agentHeaders, payload: method === 'POST' ? {} : undefined })
      expect(forbidden.statusCode).toBe(403)
    }

    // Human mentions @뮤즈봇 in #자유 -> external agent can query mentions=muse-ext
    const postMention = await fx.app.inject({
      method: 'POST',
      url: `/api/portal/messenger/channels/${encodeURIComponent('자유')}/messages`,
      headers: fx.humanHeaders,
      payload: { body: '안녕 @뮤즈봇 확인 부탁해' },
    })
    expect(postMention.statusCode).toBe(200)

    const agentMentionPoll = await fx.app.inject({
      method: 'GET',
      url: `/api/portal/messenger/channels/${encodeURIComponent('자유')}/messages?mentions=muse-ext`,
      headers: agentHeaders,
    })
    expect(agentMentionPoll.statusCode).toBe(200)
    expect(agentMentionPoll.json().messages).toHaveLength(1)

    // 8. 1-click Revoke removes token + dynamic role immediately
    const revokeRes = await fx.app.inject({
      method: 'DELETE',
      url: '/api/portal/messenger/ext-agents/muse-ext',
      headers: fx.humanHeaders,
    })
    expect(revokeRes.statusCode).toBe(200)
    expect(revokeRes.json()).toMatchObject({ revoked: true, roleId: 'muse-ext', removedTokens: 1 })

    const meAfterRevoke = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: agentHeaders })
    expect(meAfterRevoke.statusCode).toBe(401)

    const rolesAfterRevoke = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/roles', headers: fx.humanHeaders })
    expect(rolesAfterRevoke.json().roles.some((r: any) => r.id === 'muse-ext')).toBe(false)
  })

  it('handles reject, cancel, expiry, 120s RAM token TTL, and per-IP rate limiting', async () => {
    const fx = await createPairingFixture({ perIpLimitPerMin: 6 })

    // Open & reject
    const open1 = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'dots', label: '도츠', roleId: 'dots-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'tailnet' },
    })
    expect(open1.statusCode).toBe(201)
    expect(open1.json().pairUrl).toContain('http://100.64.0.10:3142/api/ext/pair/')
    const secret1 = open1.json().pairUrl.split('/').pop()!

    const claim1 = await fx.app.inject({
      method: 'POST',
      url: `/api/ext/pair/${secret1}/claim`,
      headers: { host: `127.0.0.1:${fx.port}`, 'x-ext-peer-ip': '203.0.113.10' },
      payload: { claimedName: 'Dots' },
    })
    expect(claim1.statusCode).toBe(200)
    const claimSecret1 = claim1.json().claimSecret

    const rejectRes = await fx.app.inject({
      method: 'POST',
      url: `/api/portal/messenger/ext-invites/${open1.json().invite.id}/reject`,
      headers: fx.humanHeaders,
      payload: { reason: 'unexpected IP' },
    })
    expect(rejectRes.statusCode).toBe(200)
    expect(rejectRes.json().invite.status).toBe('rejected')

    const tokenAfterReject = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret1}/token`,
      headers: { host: `127.0.0.1:${fx.port}`, 'x-ext-peer-ip': '203.0.113.10', 'x-pairing-claim-secret': claimSecret1 },
    })
    expect(tokenAfterReject.statusCode).toBe(410)

    // Open & expire after TTL
    const open2 = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'buzz', label: '버즈', roleId: 'buzz-ext', allowedChannels: ['자유'], ttlSeconds: 60, transport: 'https' },
    })
    const secret2 = open2.json().pairUrl.split('/').pop()!
    fx.advance(61_000)
    const guideExpired = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret2}`,
      headers: { host: `127.0.0.1:${fx.port}`, 'x-ext-peer-ip': '203.0.113.11' },
    })
    expect(guideExpired.statusCode).toBe(404)

    // Open, claim, approve, then advance > 120s -> RAM token expires -> 410
    const open3 = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'claude-duet', label: '클로드', roleId: 'claude-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    const secret3 = open3.json().pairUrl.split('/').pop()!
    const claim3 = await fx.app.inject({
      method: 'POST',
      url: `/api/ext/pair/${secret3}/claim`,
      headers: { host: `127.0.0.1:${fx.port}`, 'x-ext-peer-ip': '203.0.113.12' },
      payload: {},
    })
    await fx.app.inject({
      method: 'POST',
      url: `/api/portal/messenger/ext-invites/${open3.json().invite.id}/approve`,
      headers: fx.humanHeaders,
      payload: {},
    })
    fx.advance(125_000)
    const expiredTokenPickup = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret3}/token`,
      headers: { host: `127.0.0.1:${fx.port}`, 'x-ext-peer-ip': '203.0.113.12', 'x-pairing-claim-secret': claim3.json().claimSecret },
    })
    expect(expiredTokenPickup.statusCode).toBe(410)

    // Per-IP rate limit on /api/ext/pair/* -> 429 + Retry-After
    let got429 = false
    for (let i = 0; i < 8; i++) {
      const r = await fx.app.inject({
        method: 'GET',
        url: `/api/ext/pair/${'z'.repeat(43)}`,
        headers: { host: `127.0.0.1:${fx.port}`, 'x-ext-peer-ip': '203.0.113.99' },
      })
      if (r.statusCode === 429) {
        expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1)
        got429 = true
        break
      }
    }
    expect(got429).toBe(true)
  })

  it('isolates ext_invite_updated SSE events so external agents never receive them', async () => {
    const extToken = 'TEST_PLACEHOLDER-ext-agent-token-0001'
    const fx = await createPairingFixture({
      initialTokens: {
        [sha256(extToken)]: {
          role: 'watcher-ext',
          external: true,
          allowedChannels: ['자유'],
          minCreatedAt: T0,
          rateLimitPerMin: 60,
        },
      },
    })

    const baseUrl = `http://127.0.0.1:${fx.port}`
    const controller = new AbortController()
    const [humanStream, agentStream] = await Promise.all([
      fetch(`${baseUrl}/api/portal/messenger/stream`, { headers: fx.humanHeaders, signal: controller.signal }),
      fetch(`${baseUrl}/api/portal/messenger/stream`, {
        headers: { host: `127.0.0.1:${fx.port}`, 'x-ax-agent-token': extToken },
        signal: controller.signal,
      }),
    ])
    expect(humanStream.status).toBe(200)
    expect(agentStream.status).toBe(200)

    let humanChunks = ''
    let agentChunks = ''
    const drain = async (res: Response, onChunk: (s: string) => void) => {
      const reader = res.body!.getReader()
      const dec = new TextDecoder()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          onChunk(dec.decode(value, { stream: true }))
        }
      } catch {}
    }
    const p1 = drain(humanStream, (s) => { humanChunks += s })
    const p2 = drain(agentStream, (s) => { agentChunks += s })

    // Trigger an ext_invite_updated event and a normal channel message
    await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'custom', label: '커스텀봇', roleId: 'custom-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    await fx.app.inject({
      method: 'POST',
      url: `/api/portal/messenger/channels/${encodeURIComponent('자유')}/messages`,
      headers: fx.humanHeaders,
      payload: { body: 'hello channel' },
    })

    await new Promise((r) => setTimeout(r, 600))
    controller.abort()
    await Promise.allSettled([p1, p2])

    expect(humanChunks).toContain('event: ext_invite_updated')
    expect(agentChunks).toContain('hello channel')
    expect(agentChunks).not.toContain('ext_invite_updated')
    expect(agentChunks).not.toContain('custom-ext')
  })

  it('H1: enforces NAIA_ADMIN_ACCOUNTS for ext-invites, ext-agents, and SSE isolation + blocks team-scoped humans', async () => {
    process.env.NAIA_ADMIN_ACCOUNTS = 'admin-user'
    delete process.env.NAIA_MESSENGER_ADMIN_ACCOUNTS
    const fx = await createPairingFixture()
    const nonAdminHeaders = { ...fx.humanHeaders, 'x-ax-account-key': 'employee1', 'x-ax-user': 'Employee' }

    // Non-admin human gets 403 on POST/GET ext-invites and GET ext-agents
    const createDenied = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: nonAdminHeaders,
      payload: { preset: 'muse', label: '뮤즈', roleId: 'muse-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    expect(createDenied.statusCode).toBe(403)

    const listDenied = await fx.app.inject({
      method: 'GET',
      url: '/api/portal/messenger/ext-invites',
      headers: nonAdminHeaders,
    })
    expect(listDenied.statusCode).toBe(403)

    const agentsDenied = await fx.app.inject({
      method: 'GET',
      url: '/api/portal/messenger/ext-agents',
      headers: nonAdminHeaders,
    })
    expect(agentsDenied.statusCode).toBe(403)

    // Team-scoped human (even admin & tenant owner) gets 403
    const tdb = new DatabaseSync(fx.dbPath)
    try {
      tdb
        .prepare(
          `INSERT OR REPLACE INTO team_tenants (
            slug, name, owner_id, execution_mode, preset, model_routing_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('team-a', 'Team A', 'admin-user', 'cloud', 'default', '{}', T0, T0)
    } finally {
      tdb.close()
    }
    const teamDenied = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: { ...fx.humanHeaders, 'x-naia-team': 'team-a' },
      payload: { preset: 'muse', label: '뮤즈', roleId: 'muse-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    expect(teamDenied.statusCode).toBe(403)
    expect(teamDenied.json().message).toContain('team workspace')

    // SSE isolation: non-admin human does NOT receive ext_invite_updated
    const baseUrl = `http://127.0.0.1:${fx.port}`
    const controller = new AbortController()
    const [adminStream, empStream] = await Promise.all([
      fetch(`${baseUrl}/api/portal/messenger/stream`, { headers: fx.humanHeaders, signal: controller.signal }),
      fetch(`${baseUrl}/api/portal/messenger/stream`, { headers: nonAdminHeaders, signal: controller.signal }),
    ])
    let adminChunks = ''
    let empChunks = ''
    const drain = async (res: Response, onChunk: (s: string) => void) => {
      const reader = res.body!.getReader()
      const dec = new TextDecoder()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          onChunk(dec.decode(value, { stream: true }))
        }
      } catch {}
    }
    const p1 = drain(adminStream, (s) => { adminChunks += s })
    const p2 = drain(empStream, (s) => { empChunks += s })

    const okCreate = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'muse', label: '뮤즈', roleId: 'muse-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    expect(okCreate.statusCode).toBe(201)

    await new Promise((r) => setTimeout(r, 500))
    controller.abort()
    await Promise.allSettled([p1, p2])

    expect(adminChunks).toContain('event: ext_invite_updated')
    expect(empChunks).not.toContain('ext_invite_updated')
  })

  it('H2: default 20/min per-IP limit allows sustained 2s token polling beyond 36s without 429', async () => {
    const fx = await createPairingFixture({ perIpLimitPerMin: 20 })
    const createRes = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'muse', label: '뮤즈', roleId: 'poll-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    expect(createRes.statusCode).toBe(201)
    const secret = createRes.json().pairUrl.split('/api/ext/pair/')[1]

    const extHost = { host: `127.0.0.1:${fx.port}` }
    // 1 guide + 1 claim
    expect((await fx.app.inject({ method: 'GET', url: `/api/ext/pair/${secret}`, headers: extHost })).statusCode).toBe(200)
    const claimRes = await fx.app.inject({
      method: 'POST',
      url: `/api/ext/pair/${secret}/claim`,
      headers: extHost,
      payload: { claimedName: 'PollBot' },
    })
    expect(claimRes.statusCode).toBe(200)
    const { claimSecret } = claimRes.json()

    // Simulate 25 polls at 2s intervals (50s total) — previously failed at poll #19 (~36s)
    for (let i = 0; i < 25; i += 1) {
      fx.advance(2000)
      const pollRes = await fx.app.inject({
        method: 'GET',
        url: `/api/ext/pair/${secret}/token`,
        headers: { ...extHost, 'x-pairing-claim-secret': claimSecret },
      })
      expect(pollRes.statusCode).toBe(202)
    }
  })

  it('H3: concurrent double-approve preserves winning token in agent-tokens.json', async () => {
    const fx = await createPairingFixture()
    const createRes = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'muse', label: '뮤즈', roleId: 'race-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    expect(createRes.statusCode).toBe(201)
    const inviteId = createRes.json().invite.id
    const secret = createRes.json().pairUrl.split('/api/ext/pair/')[1]

    const extHost = { host: `127.0.0.1:${fx.port}` }
    const claimRes = await fx.app.inject({
      method: 'POST',
      url: `/api/ext/pair/${secret}/claim`,
      headers: extHost,
      payload: { claimedName: 'RaceBot' },
    })
    expect(claimRes.statusCode).toBe(200)
    const { claimSecret } = claimRes.json()

    const [r1, r2] = await Promise.all([
      fx.app.inject({ method: 'POST', url: `/api/portal/messenger/ext-invites/${inviteId}/approve`, headers: fx.humanHeaders, payload: {} }),
      fx.app.inject({ method: 'POST', url: `/api/portal/messenger/ext-invites/${inviteId}/approve`, headers: fx.humanHeaders, payload: {} }),
    ])
    const statuses = [r1.statusCode, r2.statusCode].sort()
    expect(statuses).toEqual([200, 409])

    // Winning token is still present in tokensFile and works for /me
    const tokens = listScopedAgentTokens(fx.tokensFile)
    expect(tokens.filter((t) => t.role === 'race-ext')).toHaveLength(1)

    const pickup = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret}/token`,
      headers: { ...extHost, 'x-pairing-claim-secret': claimSecret },
    })
    expect(pickup.statusCode).toBe(200)
    const token = pickup.body.trim()

    const meRes = await fx.app.inject({
      method: 'GET',
      url: '/api/portal/messenger/me',
      headers: { host: `127.0.0.1:${fx.port}`, 'x-ax-agent-token': token },
    })
    expect(meRes.statusCode).toBe(200)
    expect(meRes.json().id).toBe('race-ext')
  })

  it('H4: ignores non-IP X-Ext-Peer-IP header on loopback and falls back to socket IP', async () => {
    const fx = await createPairingFixture()
    const createRes = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'muse', label: '뮤즈', roleId: 'peer-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    const secret = createRes.json().pairUrl.split('/api/ext/pair/')[1]
    const inviteId = createRes.json().invite.id

    const claimRes = await fx.app.inject({
      method: 'POST',
      url: `/api/ext/pair/${secret}/claim`,
      headers: { host: `127.0.0.1:${fx.port}`, 'x-ext-peer-ip': 'corp-internal-vpn' },
      payload: { claimedName: 'SpoofBot' },
    })
    expect(claimRes.statusCode).toBe(200)

    const listRes = await fx.app.inject({
      method: 'GET',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
    })
    const inv = listRes.json().invites.find((i: any) => i.id === inviteId)
    expect(inv.claimIp).not.toBe('corp-internal-vpn')
    expect(inv.claimIp).toBe('127.0.0.1')
  })

  it('H5: rejects external roleId colliding with a static role alias (409)', async () => {
    const fx = await createPairingFixture()
    // NAIA_MESSENGER_ROLES has naia:나이아:assistant
    const res = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'custom', label: '외부봇', roleId: 'assistant', aliases: [], allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    expect(res.statusCode).toBe(409)
  })

  it('M1: rejects http:// or unconfigured base URL for https transport (400) without dashboard fallback', async () => {
    const fx = await createPairingFixture()
    process.env.NAIA_EXT_AGENT_PUBLIC_URL = 'http://plain.example.test'
    delete process.env.NAIA_EXT_PUBLIC_URL
    process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dash.example.test'

    const httpRes = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'muse', label: '뮤즈', roleId: 'http-fail-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    expect(httpRes.statusCode).toBe(400)

    delete process.env.NAIA_EXT_AGENT_PUBLIC_URL
    const unsetRes = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'muse', label: '뮤즈', roleId: 'unset-fail-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    expect(unsetRes.statusCode).toBe(400)
  })

  it('M2: safely shell-quotes and JSON-escapes special chars in label and uses NAIA_PAIR_URL env', async () => {
    const fx = await createPairingFixture()
    const nastyLabel = `Bot "A" $(id) 'x'`
    const createRes = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'muse', label: nastyLabel, roleId: 'quote-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    expect(createRes.statusCode).toBe(201)
    const secret = createRes.json().pairUrl.split('/api/ext/pair/')[1]

    const guideRes = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret}`,
      headers: { host: `127.0.0.1:${fx.port}`, accept: 'application/json' },
    })
    expect(guideRes.statusCode).toBe(200)
    const guide = guideRes.json()
    expect(guide.commands.cli).toContain('NAIA_PAIR_URL=')
    expect(guide.streamUrl).toBe(`${guide.messengerBaseUrl}/stream`)
    expect(guide.channelsUrl).toBe(`${guide.messengerBaseUrl}/channels`)
    expect(guide.commands.cli).not.toContain('--invite-url')
    expect(guide.commands.cli).toContain(`'Bot "A" $(id) '\\''x'\\'''`)
    expect(guide.commands.claimCurl).toContain('\\"A\\"')
    const markdownRes = await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret}`,
      headers: { host: `127.0.0.1:${fx.port}`, accept: 'text/markdown' },
    })
    expect(markdownRes.payload).toContain('## Step 3 — Receive (SSE) & Reply')
    expect(markdownRes.payload).toContain('Last-Event-ID')
    expect(markdownRes.payload).toContain('rather than redundant acknowledgement-only messages')
  })

  it('L1 + SSE teardown: revoking external agent tears down open agent SSE stream, revokes approved invite, and blocks static role revoke', async () => {
    const fx = await createPairingFixture()
    // Static role revoke -> 403
    const staticRevoke = await fx.app.inject({
      method: 'DELETE',
      url: '/api/portal/messenger/ext-agents/naia',
      headers: fx.humanHeaders,
    })
    expect(staticRevoke.statusCode).toBe(403)

    // Create, claim, approve -> open SSE stream with token -> revoke
    const createRes = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'muse', label: '뮤즈', roleId: 'sse-tear-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    const inviteId = createRes.json().invite.id
    const secret = createRes.json().pairUrl.split('/api/ext/pair/')[1]
    const extHost = { host: `127.0.0.1:${fx.port}` }
    const { claimSecret } = (await fx.app.inject({
      method: 'POST',
      url: `/api/ext/pair/${secret}/claim`,
      headers: extHost,
      payload: { claimedName: 'SseBot' },
    })).json()
    await fx.app.inject({
      method: 'POST',
      url: `/api/portal/messenger/ext-invites/${inviteId}/approve`,
      headers: fx.humanHeaders,
      payload: {},
    })
    const token = (await fx.app.inject({
      method: 'GET',
      url: `/api/ext/pair/${secret}/token`,
      headers: { ...extHost, 'x-pairing-claim-secret': claimSecret },
    })).body.trim()

    // Open live SSE stream as the external agent
    const streamRes = await fetch(`http://127.0.0.1:${fx.port}/api/portal/messenger/stream`, {
      headers: { host: `127.0.0.1:${fx.port}`, 'x-ax-agent-token': token },
    })
    expect(streamRes.status).toBe(200)
    const reader = streamRes.body!.getReader()
    // Read initial ": connected" chunk
    const first = await reader.read()
    expect(first.done).toBe(false)

    // Revoke the agent while SSE is open
    const revRes = await fx.app.inject({
      method: 'DELETE',
      url: '/api/portal/messenger/ext-agents/sse-tear-ext',
      headers: fx.humanHeaders,
    })
    expect(revRes.statusCode).toBe(200)

    // Stream must close promptly
    const closed = await Promise.race([
      (async () => {
        for (;;) {
          const r = await reader.read()
          if (r.done) return true
        }
      })(),
      new Promise<boolean>((r) => setTimeout(() => r(false), 2000)),
    ])
    expect(closed).toBe(true)

    // Also test L1: revoking BEFORE token pickup transitions approved invite to revoked
    const c2 = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/ext-invites',
      headers: fx.humanHeaders,
      payload: { preset: 'dots', label: '도츠', roleId: 'unredeemed-ext', allowedChannels: ['자유'], ttlSeconds: 300, transport: 'https' },
    })
    const inv2Id = c2.json().invite.id
    const sec2 = c2.json().pairUrl.split('/api/ext/pair/')[1]
    await fx.app.inject({ method: 'POST', url: `/api/ext/pair/${sec2}/claim`, headers: extHost, payload: {} })
    await fx.app.inject({ method: 'POST', url: `/api/portal/messenger/ext-invites/${inv2Id}/approve`, headers: fx.humanHeaders, payload: {} })
    await fx.app.inject({ method: 'DELETE', url: '/api/portal/messenger/ext-agents/unredeemed-ext', headers: fx.humanHeaders })

    const invList = (await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/ext-invites', headers: fx.humanHeaders })).json().invites
    const inv2 = invList.find((i: any) => i.id === inv2Id)
    expect(inv2.status).toBe('revoked')
  })
})
