import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createServer } from '../src/server.js'
import { MessengerStore } from '../src/messenger-store.js'

process.env.NAIA_MESSENGER_ROLES = 'jina:지나,minho:민호,ext-agent:외부'
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

async function httpFixture(tokens: Record<string, unknown>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-timeline-'))
  const tokensFile = path.join(root, 'tokens.json')
  fs.writeFileSync(tokensFile, JSON.stringify(tokens))
  const app = await createServer({ root, port: 3249, host: '127.0.0.1', messenger: { tokensFile } })
  ;(app as any).proxySecret = 'timeline-secret'
  let closed = false
  app.addHook('onClose', async () => { closed = true })
  await app.ready()
  cleanups.push(async () => {
    if (!closed) await app.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const human = (id: string) => ({
    host: 'localhost:3249',
    'x-naia-proxy-secret': 'timeline-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': id,
  })
  const agent = (token: string) => ({
    host: 'localhost:3249',
    'x-ax-agent-token': token,
  })
  return { app, root, tokensFile, human, agent, url: '/api/portal/messenger' }
}

describe('MessengerStore.listTimelineMessages (unit)', () => {
  it('enforces ACL, DM isolation, min_created_at floor, ordering, filters, and cursor pagination', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-store-'))
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }))
    let clock = 1_700_000_000_000
    const store = new MessengerStore(path.join(dir, 'messenger.db'), () => {
      clock += 1000
      return clock
    })
    cleanups.push(async () => store.close())

    const alice = { id: 'alice', kind: 'human' as const }
    const bob = { id: 'bob', kind: 'human' as const }
    const jina = { id: 'jina', kind: 'agent' as const }
    const minho = { id: 'minho', kind: 'agent' as const }

    const pubA = store.createChannel({ name: 'pub-a', visibility: 'public' }, alice)
    const pubB = store.createChannel({ name: 'pub-b', visibility: 'public' }, alice)
    const priv = store.createChannel({ name: 'priv-secret', visibility: 'private' }, alice)
    const dmAliceMinho = store.openOrCreateDm(alice, 'minho', 'agent')

    const m1 = store.createMessage(pubA.id, alice, 't1 pub-a human')
    const m2 = store.createMessage(pubB.id, jina, 't2 pub-b agent')
    const m3 = store.createMessage(priv.id, alice, 't3 priv secret')
    const m4 = store.createMessage(dmAliceMinho.id, alice, 't4 dm alice-minho')
    const m5 = store.createMessage(pubA.id, alice, 't5 pub-a reply', m1.id, false, { threadRootId: m1.id })
    const m6 = store.createMessage(pubB.id, bob, 't6 pub-b human')
    const mDel = store.createMessage(pubA.id, alice, 't7 deleted msg')
    store.deleteMessage(alice, mDel.id)

    // 1. Default DESC order across accessible channels for jina:
    //    jina sees pub-a & pub-b, NEVER priv or alice<->minho DM, and excludes deleted by default.
    const jinaAll = store.listTimelineMessages(jina)
    expect(jinaAll.order).toBe('desc')
    expect(jinaAll.has_more).toBe(false)
    expect(jinaAll.next_before).toBeNull()
    expect(jinaAll.messages.map((m) => m.id)).toEqual([m6.id, m5.id, m2.id, m1.id])
    expect(jinaAll.messages.some((m) => m.channel_id === priv.id)).toBe(false)
    expect(jinaAll.messages.some((m) => m.channel_id === dmAliceMinho.id)).toBe(false)
    expect(jinaAll.messages.some((m) => m.id === mDel.id)).toBe(false)

    // Verify required fields including channel_name, reply_to_id, thread_root_id, explicit_thread_reply_count
    const m1Item = jinaAll.messages.find((m) => m.id === m1.id)!
    expect(m1Item.channel_name).toBe('pub-a')
    expect(m1Item.explicit_thread_reply_count).toBe(1)
    const m5Item = jinaAll.messages.find((m) => m.id === m5.id)!
    expect(m5Item.reply_to_id).toBe(m1.id)
    expect(m5Item.thread_root_id).toBe(m1.id)

    // 2. Alice sees priv and her DM with minho; Bob does NOT see priv or alice<->minho DM
    const aliceAll = store.listTimelineMessages(alice)
    expect(aliceAll.messages.map((m) => m.id)).toEqual([m6.id, m5.id, m4.id, m3.id, m2.id, m1.id])
    const bobAll = store.listTimelineMessages(bob)
    expect(bobAll.messages.map((m) => m.id)).toEqual([m6.id, m5.id, m2.id, m1.id])

    // 3. Minho sees alice<->minho DM, never priv
    const minhoAll = store.listTimelineMessages(minho)
    expect(minhoAll.messages.map((m) => m.id)).toEqual([m6.id, m5.id, m4.id, m2.id, m1.id])

    // 4. Restricted external agent with allowedChannels=[pubA] and minCreatedAt=m5.created_at
    const restricted = {
      id: 'ext-agent',
      kind: 'agent' as const,
      scope: {
        external: true,
        allowedChannels: new Set([pubA.id]),
        minCreatedAt: m5.created_at,
      },
    }
    const extTimeline = store.listTimelineMessages(restricted, { since: 0 })
    expect(extTimeline.messages.map((m) => m.id)).toEqual([m5.id])
    expect(extTimeline.messages.every((m) => m.channel_id === pubA.id)).toBe(true)
    expect(extTimeline.messages.every((m) => m.created_at >= m5.created_at)).toBe(true)

    // Restricted agent with empty allowedChannels sees nothing
    const emptyExt = {
      id: 'ext-agent',
      kind: 'agent' as const,
      scope: { external: true, allowedChannels: new Set<string>() },
    }
    expect(store.listTimelineMessages(emptyExt)).toEqual({
      messages: [],
      next_before: null,
      next_cursor: null,
      order: 'desc',
      has_more: false,
    })

    // 5. authorKind=human filter + ASC order
    const humansAsc = store.listTimelineMessages(jina, { authorKind: 'human', order: 'asc' })
    expect(humansAsc.order).toBe('asc')
    expect(humansAsc.messages.map((m) => m.id)).toEqual([m1.id, m5.id, m6.id])

    // 6. excludeDeleted=false includes deleted message
    const withDel = store.listTimelineMessages(jina, { excludeDeleted: false })
    expect(withDel.messages.some((m) => m.id === mDel.id)).toBe(true)

    // 7. Pagination cursor (limit=2, desc -> next_before -> page 2)
    const page1 = store.listTimelineMessages(jina, { limit: 2 })
    expect(page1.messages.map((m) => m.id)).toEqual([m6.id, m5.id])
    expect(page1.has_more).toBe(true)
    expect(page1.next_before).toBe(m5.created_at)

    const page2 = store.listTimelineMessages(jina, { limit: 2, before: page1.next_before! })
    expect(page2.messages.map((m) => m.id)).toEqual([m2.id, m1.id])
    expect(page2.has_more).toBe(false)
    expect(page2.next_before).toBeNull()

    // 8. Deleted channel messages are never leaked
    store.deleteChannel(alice, pubB.id)
    const afterDelCh = store.listTimelineMessages(jina)
    expect(afterDelCh.messages.map((m) => m.id)).toEqual([m5.id, m1.id])
  })

  it('paginates 5 same-timestamp messages across 3 pages with zero skips and zero duplicates (desc and asc)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-same-ts-'))
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }))
    const fixedTs = 1_700_000_000_555
    const store = new MessengerStore(path.join(dir, 'messenger.db'), () => fixedTs)
    cleanups.push(async () => store.close())

    const alice = { id: 'alice', kind: 'human' as const }
    const pub = store.createChannel({ name: 'burst', visibility: 'public' }, alice)

    const created = [
      store.createMessage(pub.id, alice, 'burst-1'),
      store.createMessage(pub.id, alice, 'burst-2'),
      store.createMessage(pub.id, alice, 'burst-3'),
      store.createMessage(pub.id, alice, 'burst-4'),
      store.createMessage(pub.id, alice, 'burst-5'),
    ]
    // Confirm all 5 messages have the exact same created_at millisecond timestamp
    expect(new Set(created.map((m) => m.created_at)).size).toBe(1)
    expect(created[0].created_at).toBe(fixedTs)

    const sortedAsc = [...created].sort((a, b) => a.id.localeCompare(b.id)).map((m) => m.id)
    const sortedDesc = [...sortedAsc].reverse()

    // DESC pagination via next_cursor (3 pages: 2 + 2 + 1 = 5)
    const descCollected: string[] = []
    let cursor: string | undefined
    let pages = 0
    while (true) {
      const res = store.listTimelineMessages(alice, { limit: 2, order: 'desc', cursor })
      pages++
      descCollected.push(...res.messages.map((m) => m.id))
      if (!res.has_more) {
        expect(res.next_cursor).toBeNull()
        break
      }
      expect(res.next_cursor).toBe(`${res.messages[res.messages.length - 1].created_at}:${res.messages[res.messages.length - 1].id}`)
      cursor = res.next_cursor!
    }
    expect(pages).toBe(3)
    expect(descCollected).toEqual(sortedDesc)
    expect(new Set(descCollected).size).toBe(5)

    // ASC pagination via next_cursor (3 pages: 2 + 2 + 1 = 5)
    const ascCollected: string[] = []
    cursor = undefined
    pages = 0
    while (true) {
      const res = store.listTimelineMessages(alice, { limit: 2, order: 'asc', cursor })
      pages++
      ascCollected.push(...res.messages.map((m) => m.id))
      if (!res.has_more) {
        expect(res.next_cursor).toBeNull()
        break
      }
      expect(res.next_cursor).toBe(`${res.messages[res.messages.length - 1].created_at}:${res.messages[res.messages.length - 1].id}`)
      cursor = res.next_cursor!
    }
    expect(pages).toBe(3)
    expect(ascCollected).toEqual(sortedAsc)
    expect(new Set(ascCollected).size).toBe(5)

    // Also verify beforeCursor / afterCursor direct options
    const d1 = store.listTimelineMessages(alice, { limit: 2, order: 'desc' })
    const d2 = store.listTimelineMessages(alice, { limit: 2, order: 'desc', beforeCursor: d1.next_cursor! })
    expect([...d1.messages, ...d2.messages].map((m) => m.id)).toEqual(sortedDesc.slice(0, 4))

    const a1 = store.listTimelineMessages(alice, { limit: 2, order: 'asc' })
    const a2 = store.listTimelineMessages(alice, { limit: 2, order: 'asc', afterCursor: a1.next_cursor! })
    expect([...a1.messages, ...a2.messages].map((m) => m.id)).toEqual(sortedAsc.slice(0, 4))
  })
})

describe('GET /api/portal/messenger/timeline (HTTP integration)', () => {
  it('enforces auth, scoped external agent allowlist + min_created_at, DM isolation, filters, and pagination', async () => {
    const tokens: Record<string, unknown> = {
      [hash('tok-jina')]: 'jina',
      [hash('tok-minho')]: 'minho',
    }
    const { app, tokensFile, human, agent, url } = await httpFixture(tokens)
    const ceo = human('ceo-user')
    const staff = human('staff-user')
    const jina = agent('tok-jina')

    // Create channels
    const pub1 = (await app.inject({ method: 'POST', url: `${url}/channels`, headers: ceo, payload: { name: 'timeline-a', visibility: 'public' } })).json()
    const pub2 = (await app.inject({ method: 'POST', url: `${url}/channels`, headers: ceo, payload: { name: 'timeline-b', visibility: 'public' } })).json()
    const priv = (await app.inject({ method: 'POST', url: `${url}/channels`, headers: ceo, payload: { name: 'timeline-priv', visibility: 'private' } })).json()
    const dmRes = await app.inject({ method: 'POST', url: `${url}/dms`, headers: ceo, payload: { peerId: 'minho', peerKind: 'agent' } })
    const dmId = dmRes.json().id

    // Post messages with small delays for distinct timestamps
    const wait = () => new Promise((r) => setTimeout(r, 5))
    const m1 = (await app.inject({ method: 'POST', url: `${url}/channels/${pub1.id}/messages`, headers: ceo, payload: { body: 'old pub1 human' } })).json()
    await wait()
    const m2 = (await app.inject({ method: 'POST', url: `${url}/channels/${pub2.id}/messages`, headers: jina, payload: { body: 'pub2 agent' } })).json()
    await wait()
    await app.inject({ method: 'POST', url: `${url}/channels/${priv.id}/messages`, headers: ceo, payload: { body: 'priv secret' } })
    await wait()
    await app.inject({ method: 'POST', url: `${url}/channels/${encodeURIComponent(dmId)}/messages`, headers: ceo, payload: { body: 'ceo-minho dm secret' } })
    await wait()
    const cutoff = Date.now()
    await wait()
    const m3 = (await app.inject({ method: 'POST', url: `${url}/channels/${pub1.id}/messages`, headers: staff, payload: { body: 'new pub1 human' } })).json()
    await wait()
    const m4 = (await app.inject({ method: 'POST', url: `${url}/channels/${pub2.id}/messages`, headers: ceo, payload: { body: 'new pub2 human' } })).json()

    // Register restricted external agent token with allowedChannels=[pub1.id] and minCreatedAt=cutoff
    fs.writeFileSync(tokensFile, JSON.stringify({
      ...tokens,
      [hash('tok-ext')]: {
        role: 'ext-agent',
        external: true,
        allowedChannels: [pub1.id],
        minCreatedAt: cutoff,
      },
    }))
    const ext = agent('tok-ext')

    // Restricted external agent ONLY sees m3 (in pub1 and created_at >= cutoff)
    const extRes = await app.inject({ method: 'GET', url: `${url}/timeline?since=0`, headers: ext })
    expect(extRes.statusCode).toBe(200)
    const extBody = extRes.json()
    expect(extBody.messages.map((m: any) => m.id)).toEqual([m3.id])
    expect(extBody.messages[0].channel_name).toBe('timeline-a')

    // Restricted external agent requesting unauthorized channel gets 403
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?channel_id=${pub2.id}`, headers: ext })).statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?channel_id=${priv.id}`, headers: jina })).statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?channel_id=${encodeURIComponent(dmId)}`, headers: jina })).statusCode).toBe(403)

    // Jina sees public channels, filtered by author_kind=human, paginated with limit=2 + next_before
    const p1Res = await app.inject({ method: 'GET', url: `${url}/timeline?author_kind=human&limit=2`, headers: jina })
    expect(p1Res.statusCode).toBe(200)
    const p1 = p1Res.json()
    expect(p1.messages.map((m: any) => m.id)).toEqual([m4.id, m3.id])
    expect(p1.has_more).toBe(true)
    expect(p1.next_before).toBe(m3.created_at)
    expect(p1.next_cursor).toBe(`${m3.created_at}:${m3.id}`)

    const p2Res = await app.inject({ method: 'GET', url: `${url}/timeline?author_kind=human&limit=2&cursor=${encodeURIComponent(p1.next_cursor)}`, headers: jina })
    expect(p2Res.statusCode).toBe(200)
    const p2 = p2Res.json()
    expect(p2.messages.map((m: any) => m.id)).toEqual([m1.id])
    expect(p2.has_more).toBe(false)
    expect(p2.next_before).toBeNull()
    expect(p2.next_cursor).toBeNull()

    // Also verify before=<ms>:<id> composite form and legacy before=<ms>
    const p2BeforeComposite = await app.inject({ method: 'GET', url: `${url}/timeline?author_kind=human&limit=2&before=${encodeURIComponent(p1.next_cursor)}`, headers: jina })
    expect(p2BeforeComposite.statusCode).toBe(200)
    expect(p2BeforeComposite.json().messages.map((m: any) => m.id)).toEqual([m1.id])

    // ASC pagination with cursor
    const asc1 = (await app.inject({ method: 'GET', url: `${url}/timeline?author_kind=human&limit=2&order=asc`, headers: jina })).json()
    expect(asc1.messages.map((m: any) => m.id)).toEqual([m1.id, m3.id])
    expect(asc1.has_more).toBe(true)
    expect(asc1.next_cursor).toBe(`${m3.created_at}:${m3.id}`)
    const asc2 = (await app.inject({ method: 'GET', url: `${url}/timeline?author_kind=human&limit=2&order=asc&cursor=${encodeURIComponent(asc1.next_cursor)}`, headers: jina })).json()
    expect(asc2.messages.map((m: any) => m.id)).toEqual([m4.id])
    expect(asc2.has_more).toBe(false)
    expect(asc2.next_cursor).toBeNull()

    // ISO timestamp support for since
    const isoSince = new Date(cutoff).toISOString()
    const sinceRes = await app.inject({ method: 'GET', url: `${url}/timeline?since=${encodeURIComponent(isoSince)}&order=asc`, headers: jina })
    expect(sinceRes.statusCode).toBe(200)
    expect(sinceRes.json().messages.map((m: any) => m.id)).toEqual([m3.id, m4.id])

    // Validation errors -> 400
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?limit=0`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?limit=201`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?author_kind=bot`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?order=sideways`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?since=not-a-date`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?before=-5`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?cursor=not-a-cursor`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?cursor=1700000000000`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?cursor=1700000000000:`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?before=1700000000000:bad:extra`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?cursor=1700000000000:abc&before=1700000000000`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?order=asc&cursor=1700000000000:abc&since=1700000000000`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?exclude_deleted=maybe`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?channel_id=${pub1.id}&channelId=${pub2.id}`, headers: jina })).statusCode).toBe(400)
    // Overlong cursor/before/since (>128 chars) must reject with 400 instead of silently truncating
    const overlongCursor = `1700000000000:${'a'.repeat(60)}${'!'.repeat(80)}`
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?cursor=${encodeURIComponent(overlongCursor)}`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?before=${encodeURIComponent(overlongCursor)}`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?since=${encodeURIComponent(overlongCursor)}`, headers: jina })).statusCode).toBe(400)
    // Also reject valid-prefix cursor whose total length exceeds 128 chars
    const validPrefixOverlong = `${m3.created_at}:${m3.id}${'x'.repeat(120)}`
    expect((await app.inject({ method: 'GET', url: `${url}/timeline?cursor=${encodeURIComponent(validPrefixOverlong)}`, headers: jina })).statusCode).toBe(400)

    // Ensure m2 is returned when unfiltered
    const allJina = (await app.inject({ method: 'GET', url: `${url}/timeline`, headers: jina })).json()
    expect(allJina.messages.map((m: any) => m.id)).toEqual([m4.id, m3.id, m2.id, m1.id])
  })
})
