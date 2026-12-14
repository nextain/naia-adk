import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createServer } from '../src/server.js'
import { MessengerStore } from '../src/messenger-store.js'

process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'

const HUMAN = { id: 'tester', kind: 'human' } as const
const AGENT = { id: 'coder', kind: 'agent' } as const

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

async function routeFixture(tokens: Record<string, string> = { 'agent-test': 'coder' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b1b-origin-'))
  const tokensFile = path.join(root, 'tokens.json')
  fs.writeFileSync(tokensFile, JSON.stringify(Object.fromEntries(Object.entries(tokens).map(([token, role]) => [hash(token), role]))))
  const app = await createServer({ root, port: 3241, host: '127.0.0.1', messenger: { tokensFile } })
  ;(app as any).proxySecret = 'fixture-secret'
  let closed = false
  app.addHook('onClose', async () => { closed = true })
  await app.ready()
  cleanups.push(async () => { if (!closed) await app.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const headers = {
    host: 'localhost:3241',
    'x-naia-proxy-secret': 'fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': 'test-human',
  }
  return { app, headers, url: '/api/portal/messenger', root }
}

function freshChannel(store: MessengerStore, name: string): string {
  return store.createChannel({ name }, { ...HUMAN }).id
}

describe('P1-1 origin context: explicit_thread_reply_count', () => {
  it('reports full thread depth on the root and zero elsewhere', () => {
    const store = new MessengerStore(':memory:')
    try {
      const ch = freshChannel(store, 'depth')
      const root = store.createMessage(ch, { ...AGENT }, 'root post')
      const lone = store.createMessage(ch, { ...AGENT }, 'lone post')
      for (let i = 0; i < 5; i += 1) {
        store.createMessage(ch, { ...AGENT }, `reply ${i}`, undefined, false, { threadRootId: root.id })
      }
      const gotRoot = store.message(root.id, { ...HUMAN })!
      expect(gotRoot.explicit_thread_reply_count).toBe(5)
      const gotLone = store.message(lone.id, { ...HUMAN })!
      expect(gotLone.explicit_thread_reply_count).toBe(0)
      const reply = store.threadMessages(ch, root.id, { ...HUMAN }, 200).messages[0]
      expect(reply.explicit_thread_reply_count).toBe(0)
    } finally { store.close() }
  })

  it('excludes deleted replies from the depth count', () => {
    const store = new MessengerStore(':memory:')
    try {
      const ch = freshChannel(store, 'depth-del')
      const root = store.createMessage(ch, { ...AGENT }, 'root post')
      const r1 = store.createMessage(ch, { ...AGENT }, 'reply 1', undefined, false, { threadRootId: root.id })
      store.createMessage(ch, { ...AGENT }, 'reply 2', undefined, false, { threadRootId: root.id })
      expect(store.message(root.id, { ...HUMAN })!.explicit_thread_reply_count).toBe(2)
      store.deleteMessage({ ...AGENT }, r1.id)
      expect(store.message(root.id, { ...HUMAN })!.explicit_thread_reply_count).toBe(1)
    } finally { store.close() }
  })

  it('exposes the count on GET /messages/:id', async () => {
    const { app, headers, url } = await routeFixture()
    const created = await app.inject({
      method: 'POST', url: `${url}/channels/${encodeURIComponent('자유')}/messages`, headers, payload: { body: 'root for count' },
    })
    expect(created.statusCode).toBe(200)
    const root = JSON.parse(created.body)
    expect(root.explicit_thread_reply_count).toBe(0)
    for (let i = 0; i < 3; i += 1) {
      const r = await app.inject({
        method: 'POST', url: `${url}/channels/${encodeURIComponent('자유')}/messages`, headers, payload: { body: `reply ${i}`, thread_root_id: root.id },
      })
      expect(r.statusCode).toBe(200)
    }
    const fetched = await app.inject({ method: 'GET', url: `${url}/messages/${root.id}`, headers })
    expect(fetched.statusCode).toBe(200)
    expect(JSON.parse(fetched.body).explicit_thread_reply_count).toBe(3)
  })
})

describe('P1-1 thread pagination cursors (saturated threads)', () => {
  it('pages a 650-message thread fully with since cursors and no truncation', () => {
    const store = new MessengerStore(':memory:')
    try {
      const ch = freshChannel(store, 'saturated')
      const root = store.createMessage(ch, { ...AGENT }, 'saturated root')
      const TOTAL = 650
      for (let i = 0; i < TOTAL; i += 1) {
        store.createMessage(ch, { ...AGENT }, `saturated reply ${i}`, undefined, false, { threadRootId: root.id })
      }
      // Depth signal stays exact past the 200 limit.
      expect(store.message(root.id, { ...HUMAN })!.explicit_thread_reply_count).toBe(TOTAL)
      const seen: string[] = []
      let since: string | undefined
      for (let page = 0; page < 10; page += 1) {
        const { messages } = store.threadMessages(ch, root.id, { ...HUMAN }, 200, null, { since })
        if (messages.length === 0) break
        // Ascending within every page.
        for (let i = 1; i < messages.length; i += 1) {
          expect(messages[i].id > messages[i - 1].id).toBe(true)
        }
        seen.push(...messages.map((m) => m.id))
        since = messages[messages.length - 1].id
      }
      expect(seen).toHaveLength(TOTAL)
      expect(new Set(seen).size).toBe(TOTAL)
    } finally { store.close() }
  })

  it('before returns the newest window below the cursor in ascending order', () => {
    const store = new MessengerStore(':memory:')
    try {
      const ch = freshChannel(store, 'before-win')
      const root = store.createMessage(ch, { ...AGENT }, 'root')
      const ids: string[] = []
      for (let i = 0; i < 10; i += 1) {
        ids.push(store.createMessage(ch, { ...AGENT }, `r${i}`, undefined, false, { threadRootId: root.id }).id)
      }
      const { messages } = store.threadMessages(ch, root.id, { ...HUMAN }, 4, null, { before: ids[8] })
      expect(messages.map((m) => m.body)).toEqual(['r4', 'r5', 'r6', 'r7'])
    } finally { store.close() }
  })

  it('rejects bad thread limits and walks via the HTTP route', async () => {
    const { app, headers, url } = await routeFixture()
    const channel = encodeURIComponent('자유')
    const created = await app.inject({ method: 'POST', url: `${url}/channels/${channel}/messages`, headers, payload: { body: 'thread root http' } })
    const root = JSON.parse(created.body)
    for (let i = 0; i < 12; i += 1) {
      await app.inject({ method: 'POST', url: `${url}/channels/${channel}/messages`, headers, payload: { body: `t${i}`, thread_root_id: root.id } })
    }
    const threadUrl = `${url}/channels/${channel}/threads/${root.id}/messages`
    const bad = await app.inject({ method: 'GET', url: `${threadUrl}?limit=201`, headers })
    expect(bad.statusCode).toBe(400)
    const first = JSON.parse((await app.inject({ method: 'GET', url: `${threadUrl}?limit=5`, headers })).body)
    expect(first.messages.map((m: any) => m.body)).toEqual(['t0', 't1', 't2', 't3', 't4'])
    const second = JSON.parse((await app.inject({ method: 'GET', url: `${threadUrl}?limit=5&since=${first.messages[4].id}`, headers })).body)
    expect(second.messages.map((m: any) => m.body)).toEqual(['t5', 't6', 't7', 't8', 't9'])
    const tail = JSON.parse((await app.inject({ method: 'GET', url: `${threadUrl}?limit=5&before=${second.messages[4].id}`, headers })).body)
    expect(tail.messages.map((m: any) => m.body)).toEqual(['t4', 't5', 't6', 't7', 't8'])
  })

  it('supports since on plain channel history', async () => {
    const { app, headers, url } = await routeFixture()
    const channel = encodeURIComponent('자유')
    const ids: string[] = []
    for (let i = 0; i < 5; i += 1) {
      const r = await app.inject({ method: 'POST', url: `${url}/channels/${channel}/messages`, headers, payload: { body: `ch${i}` } })
      ids.push(JSON.parse(r.body).id)
    }
    const res = await app.inject({ method: 'GET', url: `${url}/channels/${channel}/messages?since=${ids[1]}`, headers })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).messages.map((m: any) => m.body)).toEqual(['ch2', 'ch3', 'ch4'])
  })
})

describe('P1-1 /me min_created_at contract', () => {
  async function scopedFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b1b-me-'))
    const tokensFile = path.join(root, 'tokens.json')
    const T0 = Date.UTC(2026, 10, 8, 0, 0, 0)
    fs.writeFileSync(tokensFile, JSON.stringify({
      [hash('scoped-token')]: { role: 'coder', allowedChannels: [], minCreatedAt: T0 },
      [hash('legacy-token')]: 'reviewer',
    }))
    const app = await createServer({ root, port: 3241, host: '127.0.0.1', messenger: { tokensFile } })
    ;(app as any).proxySecret = 'fixture-secret'
    let closed = false
    app.addHook('onClose', async () => { closed = true })
    await app.ready()
    cleanups.push(async () => { if (!closed) await app.close(); fs.rmSync(root, { recursive: true, force: true }) })
    const scopedHeaders = { host: 'localhost:3241', 'x-ax-agent-token': 'scoped-token' }
    const legacyHeaders = { host: 'localhost:3241', 'x-ax-agent-token': 'legacy-token' }
    return { app, scopedHeaders, legacyHeaders, T0 }
  }

  it('keeps the unqueried shape byte-identical (no new keys without the query)', async () => {
    const { app, scopedHeaders, legacyHeaders, T0 } = await scopedFixture()
    const legacy = await app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: legacyHeaders })
    expect(legacy.statusCode).toBe(200)
    expect(JSON.parse(legacy.body)).toEqual({ id: 'reviewer', kind: 'agent' })
    const scoped = await app.inject({ method: 'GET', url: '/api/portal/messenger/me', headers: scopedHeaders })
    expect(scoped.statusCode).toBe(200)
    expect(JSON.parse(scoped.body)).toEqual({ id: 'coder', kind: 'agent', external: false, allowedChannels: [] })
  })

  it('404s a scoped floor probe below the cutoff and 200s at/above it', async () => {
    const { app, scopedHeaders, T0 } = await scopedFixture()
    const below = await app.inject({ method: 'GET', url: `/api/portal/messenger/me?min_created_at=${T0 - 1}`, headers: scopedHeaders })
    expect(below.statusCode).toBe(404)
    expect(JSON.parse(below.body).message).toContain('ORIGIN_AUTH_SCOPE_ERROR')
    const at = await app.inject({ method: 'GET', url: `/api/portal/messenger/me?min_created_at=${T0}`, headers: scopedHeaders })
    expect(at.statusCode).toBe(200)
    const above = await app.inject({ method: 'GET', url: `/api/portal/messenger/me?min_created_at=${T0 + 1000}`, headers: scopedHeaders })
    expect(above.statusCode).toBe(200)
  })

  it('falls back to 200 with the requested floor for unrestricted callers, 400 when malformed', async () => {
    const { app, legacyHeaders } = await scopedFixture()
    const fallback = await app.inject({ method: 'GET', url: '/api/portal/messenger/me?min_created_at=123456', headers: legacyHeaders })
    expect(fallback.statusCode).toBe(200)
    expect(JSON.parse(fallback.body)).toEqual({ id: 'reviewer', kind: 'agent', min_created_at: null, minCreatedAt: null })
    for (const bad of ['abc', '-5', '1.5', '']) {
      const res = await app.inject({ method: 'GET', url: `/api/portal/messenger/me?min_created_at=${bad}`, headers: legacyHeaders })
      expect(res.statusCode, bad).toBe(400)
    }
  })
})
