import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createServer } from '../src/server.js'
import { MessengerStore } from '../src/messenger-store.js'
import { isScopedExternal, parseAgentTokenEntry } from '../src/routes/portal-messenger.js'

describe('parseAgentTokenEntry (fail-closed validation)', () => {
  it('accepts legacy strings and minimal scoped objects', () => {
    expect(parseAgentTokenEntry('worker-a')).toEqual({ role: 'worker-a' })
    expect(parseAgentTokenEntry({ role: 'ext-agent', allowedChannels: [] })).toEqual({
      role: 'ext-agent',
      scope: { allowedChannels: new Set() },
    })
    expect(parseAgentTokenEntry({
      role: 'ext-agent',
      allowedChannels: ['ch1'],
      minCreatedAt: 5,
      external: true,
      rateLimitPerMin: 60,
    })).toEqual({
      role: 'ext-agent',
      scope: { allowedChannels: new Set(['ch1']), minCreatedAt: 5, external: true, rateLimitPerMin: 60 },
    })
  })

  it('rejects every malformed shape with 401, including prototype keys', () => {
    const bad = [
      undefined, null, 7, 'Bad Name', '', 'UPPER', 'has space', [],
      {}, { role: '' }, { role: 'Bad' }, { role: 7 },
      { role: 'ext-agent', external: 'yes' }, { role: 'ext-agent', external: true },
      { role: 'ext-agent', allowedChannels: 'ch1' }, { role: 'ext-agent', allowedChannels: [''] },
      { role: 'ext-agent', allowedChannels: ['ok', ' '] }, { role: 'ext-agent', allowedChannels: [null] },
      { role: 'ext-agent', allowedChannels: [], minCreatedAt: -1 },
      { role: 'ext-agent', allowedChannels: [], minCreatedAt: NaN },
      { role: 'ext-agent', allowedChannels: [], minCreatedAt: 1.5 },
      { role: 'ext-agent', allowedChannels: [], minCreatedAt: '5' },
      { role: 'ext-agent', allowedChannels: [], rateLimitPerMin: 0 },
      { role: 'ext-agent', allowedChannels: [], rateLimitPerMin: 10001 },
      { role: 'ext-agent', allowedChannels: [], rateLimitPerMin: 2.5 },
    ]
    for (const entry of bad) {
      expect(() => parseAgentTokenEntry(entry), JSON.stringify(entry)).toThrowError(
        expect.objectContaining({ statusCode: 401 }),
      )
    }
    // null/undefined optionals stay unscoped.
    expect(parseAgentTokenEntry({ role: 'ext-agent', minCreatedAt: null, rateLimitPerMin: undefined })).toEqual({
      role: 'ext-agent',
    })
  })

  it('classifies scoped external actors', () => {
    expect(isScopedExternal({ kind: 'agent' })).toBe(false)
    expect(isScopedExternal({ kind: 'agent', scope: { rateLimitPerMin: 5 } })).toBe(false)
    expect(isScopedExternal({ kind: 'agent', scope: { external: true } })).toBe(true)
    expect(isScopedExternal({ kind: 'agent', scope: { allowedChannels: new Set() } })).toBe(true)
    expect(isScopedExternal({ kind: 'human', scope: { external: true } })).toBe(false)
  })
})

process.env.NAIA_MESSENGER_ROLES = 'ext-agent:외부:helper|bot,reviewer:리뷰어'
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')
const T0 = Date.UTC(2026, 10, 8, 0, 0, 0)

interface Fixture {
  app: any
  root: string
  dbPath: string
  tokensFile: string
  humanHeaders: Record<string, string>
  scopedHeaders: Record<string, string>
  legacyHeaders: Record<string, string>
  port: number
  advance: (ms: number) => void
}

async function fixture(tokens: Record<string, unknown>, messengerOpts: Record<string, unknown> = {}): Promise<Fixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-scoped-'))
  const tokensFile = path.join(root, 'tokens.json')
  fs.writeFileSync(tokensFile, JSON.stringify(tokens))
  let time = T0
  const app = await createServer({
    root,
    port: 3241,
    host: '127.0.0.1',
    messenger: { tokensFile, now: () => time, identityRecheckMs: 50, ...messengerOpts },
  })
  ;(app as any).proxySecret = 'fixture-secret'
  let closed = false
  app.addHook('onClose', async () => { closed = true })
  await app.ready()
  cleanups.push(async () => {
    if (!closed) await app.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const port = app.server.address()?.port ?? 3241
  const humanHeaders = {
    host: `localhost:${port}`,
    'x-naia-proxy-secret': 'fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': 'owner',
  }
  return {
    app,
    root,
    dbPath: path.join(root, 'data-company/messenger/messenger.db'),
    tokensFile,
    humanHeaders,
    scopedHeaders: { host: `localhost:${port}`, 'x-ax-agent-token': 'scoped-token' },
    legacyHeaders: { host: `localhost:${port}`, 'x-ax-agent-token': 'legacy-token' },
    port,
    advance: (ms: number) => { time += ms },
  }
}

const scopedEntry = (overrides: Record<string, unknown> = {}) => ({
  role: 'ext-agent',
  allowedChannels: ['scoped-ch'],
  minCreatedAt: T0,
  external: true,
  rateLimitPerMin: 10000,
  ...overrides,
})

async function withScopedChannel(fx: Fixture) {
  const created = await fx.app.inject({
    method: 'POST',
    url: '/api/portal/messenger/channels',
    headers: fx.humanHeaders,
    payload: { id: 'scoped-ch', name: 'scoped', visibility: 'public' },
  })
  expect(created.statusCode).toBe(201)
}

async function postAsHuman(fx: Fixture, channelId: string, body: string, headers?: Record<string, string>) {
  const res = await fx.app.inject({
    method: 'POST',
    url: `/api/portal/messenger/channels/${encodeURIComponent(channelId)}/messages`,
    headers: headers ?? fx.humanHeaders,
    payload: { body },
  })
  expect(res.statusCode).toBe(200)
  return JSON.parse(res.body)
}

describe('scoped external agent tokens', () => {
  it('rejects malformed token entries with 401 and missing/unreadable files with 503', async () => {
    const malformed: [string, Record<string, unknown>][] = [
      ['missing role', { allowedChannels: ['a'] }],
      ['numeric role', { role: 7 }],
      ['bad role chars', { role: 'Bad Role!' }],
      ['non-array channels', { role: 'ext-agent', external: true, allowedChannels: 'ch1' }],
      ['non-string channel', { role: 'ext-agent', allowedChannels: ['ok', 7] }],
      ['external without channels', { role: 'ext-agent', external: true }],
      ['negative minCreatedAt', { role: 'ext-agent', allowedChannels: [], minCreatedAt: -1 }],
      ['float minCreatedAt', { role: 'ext-agent', allowedChannels: [], minCreatedAt: 1.5 }],
      ['zero rateLimit', { role: 'ext-agent', allowedChannels: [], rateLimitPerMin: 0 }],
      ['oversized rateLimit', { role: 'ext-agent', allowedChannels: [], rateLimitPerMin: 10001 }],
      ['non-boolean external', { role: 'ext-agent', allowedChannels: [], external: 'yes' }],
    ]
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry() })
    for (const [name, entry] of malformed) {
      fs.writeFileSync(fx.tokensFile, JSON.stringify({ [hash('scoped-token')]: entry }))
      const res = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: fx.scopedHeaders })
      expect(res.statusCode, name).toBe(401)
    }
    const protoFx = await fixture(JSON.parse('{"__proto__":"ext-agent"}'))
    const protoRes = await protoFx.app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: protoFx.scopedHeaders })
    expect(protoRes.statusCode).toBe(401)

    const missingFx = await fixture({ [hash('scoped-token')]: scopedEntry() })
    fs.rmSync(missingFx.tokensFile)
    const missing = await missingFx.app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: missingFx.scopedHeaders })
    expect(missing.statusCode).toBe(503)
  })

  it('keeps legacy string tokens working and serializes scoped GET /me with aliases', async () => {
    const fx = await fixture({ [hash('legacy-token')]: 'reviewer', [hash('scoped-token')]: scopedEntry() })
    const legacy = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: fx.legacyHeaders })
    expect(legacy.statusCode).toBe(200)
    expect(JSON.parse(legacy.body)).toEqual({ id: 'reviewer', kind: 'agent' })

    const scoped = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: fx.scopedHeaders })
    expect(scoped.statusCode).toBe(200)
    expect(JSON.parse(scoped.body)).toEqual({
      id: 'ext-agent',
      kind: 'agent',
      external: true,
      allowedChannels: ['scoped-ch'],
      minCreatedAt: T0,
      rateLimitPerMin: 10000,
      aliases: ['helper', 'bot'],
    })
  })

  it('scopes GET /roles: full roster internally, self-only for scoped agents', async () => {
    const fx = await fixture({ [hash('legacy-token')]: 'reviewer', [hash('scoped-token')]: scopedEntry() })
    const internal = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/roles', headers: fx.humanHeaders })
    expect(internal.statusCode).toBe(200)
    expect(JSON.parse(internal.body).roles).toEqual([
      { id: 'ext-agent', label: '외부', aliases: ['helper', 'bot'] },
      { id: 'reviewer', label: '리뷰어' },
    ])
    const scoped = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/roles', headers: fx.scopedHeaders })
    expect(scoped.statusCode).toBe(200)
    expect(JSON.parse(scoped.body)).toEqual({
      roles: [{ id: 'ext-agent', label: '외부', aliases: ['helper', 'bot'] }],
      assistantRoleId: null,
    })
  })

  it('enforces allowedChannels: 403 out of scope, 404 pre-cutoff on GET /messages/:id', async () => {
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry() })
    await withScopedChannel(fx)
    ;fx.advance(-2000)
    const oldMsg = await postAsHuman(fx, 'scoped-ch', 'before cutoff')
    ;fx.advance(2000)
    const newMsg = await postAsHuman(fx, 'scoped-ch', 'after cutoff')
    await postAsHuman(fx, '자유', 'elsewhere')

    const forbidden = await fx.app.inject({
      method: 'GET',
      url: '/api/portal/messenger/channels/%EC%9E%90%EC%9C%A0/messages',
      headers: fx.scopedHeaders,
    })
    expect(forbidden.statusCode).toBe(403)

    const preCutoff = await fx.app.inject({
      method: 'GET',
      url: `/api/portal/messenger/messages/${oldMsg.id}`,
      headers: fx.scopedHeaders,
    })
    expect(preCutoff.statusCode).toBe(404)

    const current = await fx.app.inject({
      method: 'GET',
      url: `/api/portal/messenger/messages/${newMsg.id}`,
      headers: fx.scopedHeaders,
    })
    expect(current.statusCode).toBe(200)
    expect(JSON.parse(current.body).id).toBe(newMsg.id)
  })

  it('applies SQL-level filters before LIMIT and honors the minCreatedAt boundary', async () => {
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry() })
    await withScopedChannel(fx)
    const advance = fx.advance
    advance(-10_000)
    await postAsHuman(fx, 'scoped-ch', 'boundary minus one')
    advance(10_000)
    const inScope: string[] = []
    for (let i = 0; i < 5; i += 1) {
      inScope.push((await postAsHuman(fx, 'scoped-ch', `in-scope marker ${i}`)).id)
    }
    // Newest 60 messages live outside the scope: a post-LIMIT filter would starve the page.
    for (let i = 0; i < 60; i += 1) {
      await postAsHuman(fx, '자유', `out-of-scope filler ${i}`)
    }

    const page = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/messages?limit=5', headers: fx.scopedHeaders })
    expect(page.statusCode).toBe(200)
    expect((JSON.parse(page.body).messages as any[]).map((m) => m.id).sort()).toEqual([...inScope].sort())

    const search = await fx.app.inject({
      method: 'GET',
      url: '/api/portal/messenger/messages/search?q=marker',
      headers: fx.scopedHeaders,
    })
    expect(search.statusCode).toBe(200)
    expect((JSON.parse(search.body).results as any[])).toHaveLength(5)

    const channelMsgs = await fx.app.inject({
      method: 'GET',
      url: '/api/portal/messenger/channels/scoped-ch/messages?limit=50',
      headers: fx.scopedHeaders,
    })
    const bodies = (JSON.parse(channelMsgs.body).messages as any[]).map((m) => m.body)
    expect(bodies).not.toContain('boundary minus one')
    expect(bodies).toContain('in-scope marker 0')

    const emptyScope = await fixture({ [hash('scoped-token')]: scopedEntry({ allowedChannels: [] }) })
    const empty = await emptyScope.app.inject({ method: 'GET', url: '/api/portal/messenger/channels', headers: emptyScope.scopedHeaders })
    expect(empty.statusCode).toBe(200)
    expect(JSON.parse(empty.body)).toEqual([])
    const emptyMsgs = await emptyScope.app.inject({ method: 'GET', url: '/api/portal/messenger/messages', headers: emptyScope.scopedHeaders })
    expect(JSON.parse(emptyMsgs.body)).toEqual({ messages: [] })
  })

  it('resolves @id, @label, and @alias to the canonical role id in mentions', async () => {
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry() })
    await withScopedChannel(fx)
    await postAsHuman(fx, 'scoped-ch', '@ext-agent by id')
    await postAsHuman(fx, 'scoped-ch', '@외부 by label')
    await postAsHuman(fx, 'scoped-ch', '@helper by alias')
    await postAsHuman(fx, 'scoped-ch', '@bot by alias')
    await postAsHuman(fx, 'scoped-ch', 'no mention')

    const mentions = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/mentions', headers: fx.scopedHeaders })
    expect(mentions.statusCode).toBe(200)
    expect((JSON.parse(mentions.body).mentions as any[])).toHaveLength(4)

    const filtered = await fx.app.inject({
      method: 'GET',
      url: '/api/portal/messenger/messages?mentions=helper',
      headers: fx.scopedHeaders,
    })
    expect(filtered.statusCode).toBe(200)
    const items = JSON.parse(filtered.body).messages as any[]
    expect(items).toHaveLength(4)
    expect(items.map((m) => m.body)).toContain('@helper by alias')
    expect(items.map((m) => m.body)).not.toContain('no mention')
  })

  it('denies every external management endpoint with 403', async () => {
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry() })
    await withScopedChannel(fx)
    const msg = await postAsHuman(fx, 'scoped-ch', 'plain')
    const calls: [string, string, unknown?][] = [
      ['POST', '/api/portal/messenger/dms', { peerId: 'reviewer' }],
      ['POST', '/api/portal/messenger/channels', { name: 'nope' }],
      ['POST', '/api/portal/messenger/channels/reorder', { order: ['scoped-ch'] }],
      ['PATCH', '/api/portal/messenger/channels/scoped-ch', { name: 'nope' }],
      ['DELETE', '/api/portal/messenger/channels/scoped-ch'],
      ['POST', '/api/portal/messenger/channels/scoped-ch/members', { memberId: 'reviewer', memberKind: 'agent' }],
      ['DELETE', '/api/portal/messenger/channels/scoped-ch/members/reviewer'],
      ['GET', '/api/portal/messenger/groups'],
      ['POST', '/api/portal/messenger/groups', { handle: 'nope', name: 'nope' }],
      ['PATCH', '/api/portal/messenger/groups/nope', { name: 'nope' }],
      ['DELETE', '/api/portal/messenger/groups/nope'],
      ['POST', '/api/portal/messenger/groups/nope/members', { member_id: 'reviewer', member_kind: 'agent' }],
      ['DELETE', '/api/portal/messenger/groups/nope/members/reviewer'],
      ['POST', '/api/portal/messenger/alerts/dismiss-all'],
      ['POST', `/api/portal/messenger/alerts/${msg.id}/dismiss`],
      ['POST', '/api/portal/messenger/approvals/some-id', { decision: 'reject' }],
      ['GET', '/api/portal/messenger/avatars'],
      ['POST', '/api/portal/messenger/avatars/agents/ext-agent'],
      ['PUT', '/api/portal/messenger/avatars/agents/ext-agent'],
      ['DELETE', '/api/portal/messenger/avatars/agents/ext-agent'],
    ]
    for (const [method, url, payload] of calls) {
      const res = await fx.app.inject({ method, url, headers: fx.scopedHeaders, payload })
      expect(res.statusCode, `${method} ${url}`).toBe(403)
    }
  })

  it('P2-1: removed /notes routes return 404 even for scoped object tokens', async () => {
    const fx = await fixture({ [hash('legacy-token')]: 'reviewer', [hash('scoped-token')]: scopedEntry() })
    const res = await fx.app.inject({
      method: 'PATCH',
      url: '/api/portal/notes/some-note-id',
      headers: { ...fx.scopedHeaders, 'content-type': 'application/json' },
      payload: { reply: 'hi' },
    })
    expect(res.statusCode).toBe(404)
  })

  it('enforces the per-token sliding window with 429 + Retry-After, then recovers', async () => {
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry({ rateLimitPerMin: 3 }) })
    const advance = fx.advance
    for (let i = 0; i < 3; i += 1) {
      const ok = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: fx.scopedHeaders })
      expect(ok.statusCode).toBe(200)
    }
    const limited = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: fx.scopedHeaders })
    expect(limited.statusCode).toBe(429)
    const retryAfter = Number(limited.headers['retry-after'])
    expect(Number.isFinite(retryAfter) && retryAfter >= 1).toBe(true)
    expect(JSON.parse(limited.body).retry_after).toBe(retryAfter)
    advance(61_000)
    const recovered = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: fx.scopedHeaders })
    expect(recovered.statusCode).toBe(200)
  })

  it('shows only post-cutoff alerts to scoped agents', async () => {
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry() })
    await withScopedChannel(fx)
    const advance = fx.advance
    advance(-40 * 60_000)
    const oldMsg = await postAsHuman(fx, 'scoped-ch', '@ext-agent old wake')
    advance(40 * 60_000)
    advance(5_000)
    const newMsg = await postAsHuman(fx, 'scoped-ch', '@ext-agent new wake')
    const store = new MessengerStore(fx.dbPath)
    try {
      store.db.prepare("INSERT OR REPLACE INTO watch_state (message_id, target_id, stage, updated_at) VALUES (?, ?, 'alert30', ?)").run(oldMsg.id, 'ext-agent', store.now())
      store.db.prepare("INSERT OR REPLACE INTO watch_state (message_id, target_id, stage, updated_at) VALUES (?, ?, 'alert30', ?)").run(newMsg.id, 'ext-agent', store.now())
    } finally {
      store.close()
    }
    const scopedAlerts = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/alerts', headers: fx.scopedHeaders })
    expect(scopedAlerts.statusCode).toBe(200)
    const scoped = JSON.parse(scopedAlerts.body) as any[]
    expect(scoped).toHaveLength(1)
    expect(scoped[0].message_id).toBe(newMsg.id)
    expect(scoped.map((a) => a.message_id)).not.toContain(oldMsg.id)
    const humanAlerts = await fx.app.inject({ method: 'GET', url: '/api/portal/messenger/alerts', headers: fx.humanHeaders })
    expect(humanAlerts.statusCode).toBe(200)
    expect(JSON.parse(humanAlerts.body) as any[]).toHaveLength(2)
  })

  it('revokes open SSE streams instantly on token removal and scope shrink', async () => {
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry({ allowedChannels: ['scoped-ch', '자유'] }) })
    await withScopedChannel(fx)
    const listenAddress = await fx.app.listen({ port: 0, host: '127.0.0.1' })
    try {
      const base = listenAddress.replace('[::1]', '127.0.0.1')
      // Once bound, validateHost expects the real port on every request.
      const liveHuman = { ...fx.humanHeaders, host: new URL(base).host }
      const openStream = async () => {
        const response = await fetch(`${base}/api/portal/messenger/stream`, {
          headers: { 'x-ax-agent-token': 'scoped-token' },
        })
        expect(response.status).toBe(200)
        return response
      }
      const readFirst = async (response: Response) => {
        const reader = response.body!.getReader()
        const first = await reader.read()
        expect(first.done).toBe(false)
        return reader
      }
      // Case 1: token file loses the entry -> stream ends on next flush/recheck.
      const first = await openStream()
      const firstReader = await readFirst(first)
      fs.writeFileSync(fx.tokensFile, JSON.stringify({}))
      await postAsHuman(fx, 'scoped-ch', '@ext-agent revoke probe', liveHuman)
      const firstEnd = await Promise.race([
        firstReader.read().then(() => 'closed'),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
      ])
      expect(firstEnd).toBe('closed')

      // Case 2: scope shrink removes a channel -> stream ends without delivering it.
      fs.writeFileSync(fx.tokensFile, JSON.stringify({ [hash('scoped-token')]: scopedEntry({ allowedChannels: ['scoped-ch', '자유'] }) }))
      const second = await openStream()
      const secondReader = await readFirst(second)
      fs.writeFileSync(fx.tokensFile, JSON.stringify({ [hash('scoped-token')]: scopedEntry({ allowedChannels: ['scoped-ch'] }) }))
      await postAsHuman(fx, '자유', '@ext-agent shrink probe', liveHuman)
      let sawShrinkPayload = false
      let sawDone = false
      const deadline = Date.now() + 5000
      for (;;) {
        const next = await Promise.race([
          secondReader.read(),
          new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
        ]) as any
        if (next === 'timeout') break
        if (next.done) {
          sawDone = true
          break
        }
        if (String(next.value && Buffer.from(next.value).toString()).includes('shrink probe')) {
          sawShrinkPayload = true
        }
        if (Date.now() > deadline) break
      }
      expect(sawShrinkPayload).toBe(false)
      expect(sawDone).toBe(true)
    } finally {
      await fx.app.close()
    }
  }, 30000)

  it('F3 blocks scoped external agents from GET /avatars/:kind/:id/image with 403', async () => {
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry() })
    for (const url of [
      '/api/portal/messenger/avatars/human/owner/image',
      '/api/portal/messenger/avatars/agent/ext-agent/image',
    ]) {
      const res = await fx.app.inject({ method: 'GET', url, headers: fx.scopedHeaders })
      expect(res.statusCode, url).toBe(403)
    }
  })

  it('F5 returns 404 when a scoped agent edits/deletes/pins a pre-cutoff message', async () => {
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry() })
    await withScopedChannel(fx)
    fx.advance(-2000)
    const oldMsg = await postAsHuman(fx, 'scoped-ch', 'pre-cutoff secret')
    fx.advance(2000)
    const edit = await fx.app.inject({
      method: 'PATCH',
      url: `/api/portal/messenger/messages/${oldMsg.id}`,
      headers: fx.scopedHeaders,
      payload: { body: 'edited' },
    })
    expect(edit.statusCode).toBe(404)
    const del = await fx.app.inject({
      method: 'DELETE',
      url: `/api/portal/messenger/messages/${oldMsg.id}`,
      headers: fx.scopedHeaders,
    })
    expect(del.statusCode).toBe(404)
    const pin = await fx.app.inject({
      method: 'POST',
      url: `/api/portal/messenger/channels/scoped-ch/pins/${oldMsg.id}`,
      headers: fx.scopedHeaders,
    })
    expect(pin.statusCode).toBe(404)
  })

  it('F4 filters pin_updated/thread_updated bodies for pre-cutoff messages on /stream', async () => {
    const fx = await fixture({ [hash('scoped-token')]: scopedEntry() })
    await withScopedChannel(fx)
    fx.advance(-5000)
    const oldMsg = await postAsHuman(fx, 'scoped-ch', 'F4 pre-cutoff pin secret')
    const threadRes = await fx.app.inject({
      method: 'POST',
      url: '/api/portal/messenger/channels/scoped-ch/threads',
      headers: fx.humanHeaders,
      payload: { title: 'F4 pre-cutoff thread', body: 'F4 pre-cutoff thread secret' },
    })
    expect(threadRes.statusCode).toBe(201)
    const threadId = JSON.parse(threadRes.body).thread.id as string
    fx.advance(5000)
    const listenAddress = await fx.app.listen({ port: 0, host: '127.0.0.1' })
    try {
      const base = listenAddress.replace('[::1]', '127.0.0.1')
      const liveHuman = { ...fx.humanHeaders, host: new URL(base).host }
      const response = await fetch(`${base}/api/portal/messenger/stream`, {
        headers: { 'x-ax-agent-token': 'scoped-token' },
      })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      const first = await reader.read()
      expect(first.done).toBe(false)
      await fx.app.inject({
        method: 'POST',
        url: `/api/portal/messenger/channels/scoped-ch/pins/${oldMsg.id}`,
        headers: liveHuman,
      })
      await fx.app.inject({
        method: 'PATCH',
        url: `/api/portal/messenger/channels/scoped-ch/threads/${threadId}`,
        headers: liveHuman,
        payload: { title: 'F4 updated title' },
      })
      await postAsHuman(fx, 'scoped-ch', 'F4 post-cutoff marker', liveHuman)
      let sawSecret = false
      const deadline = Date.now() + 5000
      for (;;) {
        const next = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
        ]) as any
        if (next === 'timeout' || next.done) break
        const text = String(next.value ? Buffer.from(next.value).toString() : '')
        if (text.includes('F4 pre-cutoff')) sawSecret = true
        if (text.includes('F4 post-cutoff marker')) break
        if (Date.now() > deadline) break
      }
      expect(sawSecret).toBe(false)
      try { await reader.cancel(); } catch {}
    } finally {
      await fx.app.close()
    }
  }, 30000)
})
