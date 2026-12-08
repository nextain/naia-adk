import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createServer } from '../src/server.js'
import { normalizeMentionId } from '../src/messenger-store.js'

process.env.NAIA_MESSENGER_ROLES = 'jina:지나,minho:민호,coder'
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-human-filter-'))
  const tokensFile = path.join(root, 'tokens.json')
  fs.writeFileSync(tokensFile, JSON.stringify({
    [hash('token-jina')]: 'jina',
    [hash('token-minho')]: 'minho',
  }))
  const app = await createServer({ root, port: 3241, host: '127.0.0.1', messenger: { tokensFile } })
  ;(app as any).proxySecret = 'fixture-secret'
  let closed = false
  app.addHook('onClose', async () => { closed = true })
  await app.ready()
  cleanups.push(async () => {
    if (!closed) await app.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const human = (id: string) => ({
    host: 'localhost:3241',
    'x-naia-proxy-secret': 'fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': id,
  })
  const agent = (token: string) => ({
    host: 'localhost:3241',
    'x-ax-agent-token': token,
  })
  const url = '/api/portal/messenger'
  return { app, human, agent, url }
}

describe('messenger human/author/mentions filtering', () => {
  it('normalizes Korean role labels and @-prefixed mentions', () => {
    const roles = [
      { id: 'jina', label: '지나' },
      { id: 'minho', label: '민호' },
    ]
    expect(normalizeMentionId('@지나', roles)).toBe('jina')
    expect(normalizeMentionId('지나', roles)).toBe('jina')
    expect(normalizeMentionId('@JINA', roles)).toBe('jina')
    expect(normalizeMentionId('민호', roles)).toBe('minho')
    expect(normalizeMentionId('  @luke.yang  ', roles)).toBe('luke.yang')
  })

  it('filters channel and cross-channel messages by author_kind, author_id, mentions, and since while excluding deleted messages', async () => {
    const { app, human, agent, url } = await fixture()
    const ceo = human('luke-yang')
    const staff = human('alice')
    const jina = agent('token-jina')

    // Create a second public channel and a private channel (jina is NOT a member)
    const pub2Res = await app.inject({ method: 'POST', url: `${url}/channels`, headers: ceo, payload: { name: 'ax사업', visibility: 'public' } })
    expect(pub2Res.statusCode).toBe(201)
    const pub2Id = pub2Res.json().id

    const privRes = await app.inject({ method: 'POST', url: `${url}/channels`, headers: ceo, payload: { name: '임원비공개', visibility: 'private' } })
    expect(privRes.statusCode).toBe(201)
    const privId = privRes.json().id

    const ch1 = encodeURIComponent('업무-요청')
    // Post mixed human & agent messages in ch1
    const m1 = (await app.inject({ method: 'POST', url: `${url}/channels/${ch1}/messages`, headers: ceo, payload: { body: '@지나 1번 지시 진행해' } })).json()
    await app.inject({ method: 'POST', url: `${url}/channels/${ch1}/messages`, headers: jina, payload: { body: '지나 보고 1 (긴 보고서)' } })
    await app.inject({ method: 'POST', url: `${url}/channels/${ch1}/messages`, headers: jina, payload: { body: '지나 보고 2 (또 긴 보고서)' } })
    const mStaff = (await app.inject({ method: 'POST', url: `${url}/channels/${ch1}/messages`, headers: staff, payload: { body: '@민호 배포 부탁드립니다' } })).json()
    const mDeleted = (await app.inject({ method: 'POST', url: `${url}/channels/${ch1}/messages`, headers: ceo, payload: { body: '@지나 취소할 지시' } })).json()
    await app.inject({ method: 'DELETE', url: `${url}/messages/${mDeleted.id}`, headers: ceo })

    // Post in pub2 and priv
    const mPub2 = (await app.inject({ method: 'POST', url: `${url}/channels/${pub2Id}/messages`, headers: ceo, payload: { body: '@jina 아이어스 리뷰해봐' } })).json()
    await app.inject({ method: 'POST', url: `${url}/channels/${privId}/messages`, headers: ceo, payload: { body: '@지나 비공개 급여 내용' } })

    // 1. Channel-scoped author_kind=human excludes agent reports and soft-deleted messages
    const chHumans = await app.inject({ method: 'GET', url: `${url}/channels/${ch1}/messages?author_kind=human`, headers: jina })
    expect(chHumans.statusCode).toBe(200)
    expect(chHumans.json().messages.map((m: any) => m.id)).toEqual([m1.id, mStaff.id])

    // 2. Cross-channel author_kind=human + author_id=LUKE-YANG returns both public channels, NEVER private channel
    const ceoAll = await app.inject({ method: 'GET', url: `${url}/messages?author_kind=human&author_id=LUKE-YANG`, headers: jina })
    expect(ceoAll.statusCode).toBe(200)
    const ceoMsgs = ceoAll.json().messages
    expect(ceoMsgs.map((m: any) => m.id)).toEqual([m1.id, mPub2.id])
    expect(ceoMsgs[1].channel_name).toBe('ax사업')
    expect(ceoMsgs.some((m: any) => m.channel_id === privId)).toBe(false)

    // 3. Mentions filter accepts Korean label (@지나) and matches both @지나 and @jina
    const jinaOrders = await app.inject({ method: 'GET', url: `${url}/messages?author_kind=human&mentions=${encodeURIComponent('지나')}`, headers: jina })
    expect(jinaOrders.statusCode).toBe(200)
    expect(jinaOrders.json().messages.map((m: any) => m.id)).toEqual([m1.id, mPub2.id])

    // 4. Since filter returns only messages strictly after m1.id
    const afterM1 = await app.inject({ method: 'GET', url: `${url}/messages?author_kind=human&since=${m1.id}`, headers: jina })
    expect(afterM1.statusCode).toBe(200)
    expect(afterM1.json().messages.map((m: any) => m.id)).toEqual([mStaff.id, mPub2.id])

    // 5. Private channel direct query is rejected with 403
    const privDeny = await app.inject({ method: 'GET', url: `${url}/messages?channel_id=${privId}&author_kind=human`, headers: jina })
    expect(privDeny.statusCode).toBe(403)

    // 5b. Other-user DM (ceo <-> minho) is NOT leaked to jina in cross-channel or direct query
    const dmRes = await app.inject({ method: 'POST', url: `${url}/dms`, headers: ceo, payload: { peerId: 'minho', peerKind: 'agent' } })
    expect([200, 201]).toContain(dmRes.statusCode)
    const dmId = dmRes.json().id
    await app.inject({ method: 'POST', url: `${url}/channels/${encodeURIComponent(dmId)}/messages`, headers: ceo, payload: { body: '민호 단독 DM 비밀 지시' } })
    const jinaCross = await app.inject({ method: 'GET', url: `${url}/messages?author_kind=human`, headers: jina })
    expect(jinaCross.json().messages.some((m: any) => m.channel_id === dmId)).toBe(false)
    expect((await app.inject({ method: 'GET', url: `${url}/messages?channel_id=${encodeURIComponent(dmId)}`, headers: jina })).statusCode).toBe(403)

    // 6. Invalid author_kind / limit / mentions / duplicate array query params rejected with 400 (never 500 or silent drop)
    expect((await app.inject({ method: 'GET', url: `${url}/messages?author_kind=bot`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/channels/${ch1}/messages?author_kind=bot`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/messages?limit=999`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/messages?mentions=@@@`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/messages?author_kind=human&author_kind=agent`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/channels/${ch1}/messages?before=a&before=b`, headers: jina })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${url}/messages?channel_id=${privId}&channel_id=${privId}`, headers: jina })).statusCode).toBe(400)

    // 7. Forward-cursor since + limit returns oldest unread after since (no skipped messages)
    const forwardOne = await app.inject({ method: 'GET', url: `${url}/messages?author_kind=human&since=${m1.id}&limit=1`, headers: jina })
    expect(forwardOne.statusCode).toBe(200)
    expect(forwardOne.json().messages.map((m: any) => m.id)).toEqual([mStaff.id])
  })
})
