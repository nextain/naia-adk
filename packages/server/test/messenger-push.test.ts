import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createServer } from '../src/server.js'
import { MessengerStore } from '../src/messenger-store.js'
import {
  buildWebPushPayload,
  resolveVapidConfig,
  MessengerPushDispatcher,
  type PushSender,
  type WebPushPayload,
} from '../src/messenger-push.js'

process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

interface SentPush {
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } }
  rawPayload: string
  payload: WebPushPayload
}

async function startPushFixture(opts?: {
  pushSender?: PushSender
  vapidPublicKey?: string
  vapidPrivateKey?: string
  vapidSubject?: string
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-vapid-push-'))
  const tokensFile = path.join(root, 'tokens.json')
  fs.writeFileSync(
    tokensFile,
    JSON.stringify({ [hash('token-coder')]: 'coder' }),
  )
  const app = await createServer({
    root,
    port: 0,
    host: '127.0.0.1',
    messenger: {
      tokensFile,
      ...(opts?.pushSender ? { pushSender: opts.pushSender } : {}),
      ...(opts?.vapidPublicKey !== undefined ? { vapidPublicKey: opts.vapidPublicKey } : {}),
      ...(opts?.vapidPrivateKey !== undefined ? { vapidPrivateKey: opts.vapidPrivateKey } : {}),
      ...(opts?.vapidSubject !== undefined ? { vapidSubject: opts.vapidSubject } : {}),
    },
  })
  ;(app as any).proxySecret = 'vapid-fixture-secret'
  await app.ready()
  const address = await app.listen({ port: 0, host: '127.0.0.1' })
  cleanups.push(async () => {
    await app.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const baseUrl = `${address}/api/portal/messenger`
  const makeHumanHeaders = (accountKey: string, displayName?: string): Record<string, string> => ({
    'x-naia-proxy-secret': 'vapid-fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': accountKey,
    ...(displayName ? { 'x-ax-user': encodeURIComponent(displayName) } : {}),
  })

  return {
    app,
    root,
    baseUrl,
    aliceHeaders: makeHumanHeaders('alice', 'Alice'),
    bobHeaders: makeHumanHeaders('bob', 'Bob'),
    charlieHeaders: makeHumanHeaders('charlie', 'Charlie'),
    agentHeaders: { 'x-ax-agent-token': 'token-coder' },
  }
}

describe('Messenger VAPID Web Push', () => {
  it('resolveVapidConfig returns null when keys are missing and defaults subject', () => {
    expect(resolveVapidConfig({})).toBeNull()
    expect(resolveVapidConfig({ NAIA_PUSH_VAPID_PUBLIC_KEY: 'pub-only' })).toBeNull()
    expect(resolveVapidConfig({ NAIA_PUSH_VAPID_PRIVATE_KEY: 'priv-only' })).toBeNull()

    const withDefaultSubject = resolveVapidConfig({
      NAIA_PUSH_VAPID_PUBLIC_KEY: 'test-public-key',
      NAIA_PUSH_VAPID_PRIVATE_KEY: 'test-private-key',
    })
    expect(withDefaultSubject).toEqual({
      publicKey: 'test-public-key',
      privateKey: 'test-private-key',
      subject: 'mailto:noreply@localhost',
    })

    const withCustomSubject = resolveVapidConfig({
      NAIA_PUSH_VAPID_PUBLIC_KEY: 'test-public-key',
      NAIA_PUSH_VAPID_PRIVATE_KEY: 'test-private-key',
      NAIA_PUSH_VAPID_SUBJECT: 'mailto:ops@example.com',
    })
    expect(withCustomSubject?.subject).toBe('mailto:ops@example.com')
  })

  it('buildWebPushPayload matches sw.js contract and truncates body to <=140 chars', () => {
    const longBody = 'A'.repeat(200)
    const payload = buildWebPushPayload({
      channelId: '업무-요청',
      channelName: '업무-요청',
      channelKind: 'channel',
      messageId: '01JTESTMSG0001',
      authorLabel: 'Alice',
      body: `  hello\n\n  ${longBody}  `,
    })
    expect(payload.title).toContain('업무-요청')
    expect(payload.title).toContain('Alice')
    expect(payload.body.length).toBeLessThanOrEqual(140)
    expect(payload.body).not.toContain('\n')
    expect(payload.channel_id).toBe('업무-요청')
    expect(payload.message_id).toBe('01JTESTMSG0001')
    expect(payload.url).toBe(`/messages/${encodeURIComponent('업무-요청')}/${encodeURIComponent('01JTESTMSG0001')}`)
  })

  it('store supports deletePushSubscriptionByEndpoint and listAllRawPushSubscriptions(excludeUserId)', () => {
    const store = new MessengerStore(':memory:')
    cleanups.push(async () => {
      store.close()
    })

    store.upsertPushSubscription('alice', {
      endpoint: 'https://push.example.com/u/alice',
      keys: { p256dh: 'alice-p256dh', auth: 'alice-auth' },
      deviceLabel: 'Alice Phone',
    })
    store.upsertPushSubscription('bob', {
      endpoint: 'https://push.example.com/u/bob',
      keys: { p256dh: 'bob-p256dh', auth: 'bob-auth' },
      deviceLabel: 'Bob Phone',
    })

    const allSubs = store.listAllRawPushSubscriptions()
    expect(allSubs).toHaveLength(2)

    const excludingAlice = store.listAllRawPushSubscriptions('alice')
    expect(excludingAlice).toHaveLength(1)
    expect(excludingAlice[0].actor).toBe('bob')

    const removed = store.deletePushSubscriptionByEndpoint('https://push.example.com/u/bob')
    expect(removed.deleted).toBe(true)
    expect(store.listAllRawPushSubscriptions()).toHaveLength(1)
    expect(store.deletePushSubscriptionByEndpoint('https://push.example.com/u/bob').deleted).toBe(false)
  })

  it('MessengerPushDispatcher is a quiet no-op when VAPID keys are unset and no custom sender is injected', async () => {
    const store = new MessengerStore(':memory:')
    cleanups.push(async () => {
      store.close()
    })
    store.upsertPushSubscription('bob', {
      endpoint: 'https://push.example.com/noop-bob',
      keys: { p256dh: 'bob-k', auth: 'bob-a' },
    })
    const dispatcher = new MessengerPushDispatcher(store, { env: {} })
    expect(dispatcher.getPublicKey()).toBeNull()
    const msg = store.createMessage('업무-요청', { id: 'alice', kind: 'human' }, 'No-op test')
    await expect(dispatcher.dispatchForMessage(msg)).resolves.toBeUndefined()
  })

  it('GET /push/public-key returns null when unset and configured key when set', async () => {
    const prevKey = process.env.NAIA_PUSH_VAPID_PUBLIC_KEY
    delete process.env.NAIA_PUSH_VAPID_PUBLIC_KEY
    cleanups.push(async () => {
      if (prevKey === undefined) delete process.env.NAIA_PUSH_VAPID_PUBLIC_KEY
      else process.env.NAIA_PUSH_VAPID_PUBLIC_KEY = prevKey
    })

    const f1 = await startPushFixture()
    const rUnset = await fetch(`${f1.baseUrl}/push/public-key`, { headers: f1.aliceHeaders })
    expect(rUnset.status).toBe(200)
    expect(await rUnset.json()).toEqual({ publicKey: null })

    // Unauthenticated request rejected
    const rUnauth = await fetch(`${f1.baseUrl}/push/public-key`)
    expect([401, 403]).toContain(rUnauth.status)

    const f2 = await startPushFixture({ vapidPublicKey: 'TEST_VAPID_PUBLIC_KEY_SAMPLE' })
    const rSet = await fetch(`${f2.baseUrl}/push/public-key`, { headers: f2.aliceHeaders })
    expect(rSet.status).toBe(200)
    expect(await rSet.json()).toEqual({ publicKey: 'TEST_VAPID_PUBLIC_KEY_SAMPLE' })
  })

  it('POST and DELETE /push/subscriptions validate HTTPS/keys, require human session, and isolate users', async () => {
    const { baseUrl, aliceHeaders, bobHeaders, agentHeaders } = await startPushFixture()

    // Agent token rejected on POST /push/subscriptions
    const agentPost = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'POST',
      headers: { ...agentHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://push.example.com/agent-1',
        keys: { p256dh: 'p256dh-val', auth: 'auth-val' },
      }),
    })
    expect(agentPost.status).toBe(403)

    // Non-HTTPS endpoint -> 400
    const badProto = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'http://push.example.com/insecure',
        keys: { p256dh: 'p256dh-val', auth: 'auth-val' },
      }),
    })
    expect(badProto.status).toBe(400)

    // Missing keys -> 400
    const missingKey = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://push.example.com/alice-bad',
        keys: { p256dh: '', auth: 'auth-val' },
      }),
    })
    expect(missingKey.status).toBe(400)

    // Valid upsert
    const ok1 = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://push.example.com/alice-main',
        keys: { p256dh: 'alice-p256dh-1', auth: 'alice-auth-1' },
        deviceLabel: 'Alice Browser',
      }),
    })
    expect(ok1.status).toBe(201)

    const ok2 = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://push.example.com/alice-main',
        keys: { p256dh: 'alice-p256dh-2', auth: 'alice-auth-2' },
        deviceLabel: 'Alice Browser v2',
      }),
    })
    expect(ok2.status).toBe(200)

    // Bob registers
    const bobPost = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'POST',
      headers: { ...bobHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://push.example.com/bob-main',
        keys: { p256dh: 'bob-p256dh', auth: 'bob-auth' },
      }),
    })
    expect(bobPost.status).toBe(201)

    // Alice cannot delete Bob's subscription
    const delOther = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'DELETE',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example.com/bob-main' }),
    })
    expect(delOther.status).toBe(200)
    const delOtherJson = (await delOther.json()) as { ok: boolean; deleted: boolean }
    expect(delOtherJson.ok).toBe(true)
    expect(delOtherJson.deleted).toBe(false)

    // Alice deletes her own subscription
    const delOwn = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'DELETE',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example.com/alice-main' }),
    })
    expect(delOwn.status).toBe(200)
    const delOwnJson = (await delOwn.json()) as { ok: boolean; deleted: boolean }
    expect(delOwnJson.ok).toBe(true)
    expect(delOwnJson.deleted).toBe(true)
  })

  it('message & thread creation dispatch async Web Push (excluding author, DM scoped) and auto-clean 410 Gone', async () => {
    const sent: SentPush[] = []
    const goneEndpoints = new Set<string>()
    const pushSender: PushSender = {
      async sendNotification(subscription, rawPayload) {
        if (goneEndpoints.has(subscription.endpoint)) {
          throw Object.assign(new Error('Gone'), { statusCode: 410 })
        }
        sent.push({
          subscription,
          rawPayload,
          payload: JSON.parse(rawPayload) as WebPushPayload,
        })
      },
    }

    const { baseUrl, aliceHeaders, bobHeaders, charlieHeaders } = await startPushFixture({ pushSender })

    for (const [headers, name] of [
      [aliceHeaders, 'alice'],
      [bobHeaders, 'bob'],
      [charlieHeaders, 'charlie'],
    ] as const) {
      const res = await fetch(`${baseUrl}/push/subscriptions`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          endpoint: `https://push.example.com/${name}`,
          keys: { p256dh: `${name}-p256dh`, auth: `${name}-auth` },
        }),
      })
      expect(res.status).toBe(201)
    }

    // 1. Regular channel message by alice -> notifies bob & charlie (excludes alice)
    const msgRes = await fetch(`${baseUrl}/channels/${encodeURIComponent('자유')}/messages`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'Hello everyone in general channel!' }),
    })
    expect(msgRes.status).toBe(200)
    const createdMsg = (await msgRes.json()) as { id: string; channel_id: string }
    await new Promise((r) => setTimeout(r, 40))

    expect(sent.map((s) => s.subscription.endpoint).sort()).toEqual([
      'https://push.example.com/bob',
      'https://push.example.com/charlie',
    ])
    for (const item of sent) {
      expect(item.payload.channel_id).toBe('자유')
      expect(item.payload.message_id).toBe(createdMsg.id)
      expect(item.payload.url).toBe(`/messages/${encodeURIComponent('자유')}/${encodeURIComponent(createdMsg.id)}`)
      expect(item.payload.body).toBe('Hello everyone in general channel!')
    }

    // 2. Thread creation by alice -> also dispatches push to bob & charlie
    sent.length = 0
    const threadRes = await fetch(`${baseUrl}/channels/${encodeURIComponent('자유')}/threads`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Release checklist', body: 'New thread body for push test' }),
    })
    expect(threadRes.status).toBe(201)
    const threadJson = (await threadRes.json()) as { message: { id: string } }
    await new Promise((r) => setTimeout(r, 40))
    expect(sent.map((s) => s.subscription.endpoint).sort()).toEqual([
      'https://push.example.com/bob',
      'https://push.example.com/charlie',
    ])
    expect(sent[0].payload.message_id).toBe(threadJson.message.id)

    // 3. DM between alice and bob -> ONLY bob notified (charlie NOT notified)
    sent.length = 0
    const dmRes = await fetch(`${baseUrl}/dms`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ peerId: 'bob', peerKind: 'human' }),
    })
    expect([200, 201]).toContain(dmRes.status)
    const dm = (await dmRes.json()) as { id: string }

    const dmMsgRes = await fetch(`${baseUrl}/channels/${encodeURIComponent(dm.id)}/messages`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'Private DM ping' }),
    })
    expect(dmMsgRes.status).toBe(200)
    await new Promise((r) => setTimeout(r, 40))
    expect(sent).toHaveLength(1)
    expect(sent[0].subscription.endpoint).toBe('https://push.example.com/bob')

    // 4. 410 Gone on charlie's endpoint -> message still succeeds AND charlie's subscription is deleted from DB
    sent.length = 0
    goneEndpoints.add('https://push.example.com/charlie')
    const msg2Res = await fetch(`${baseUrl}/channels/${encodeURIComponent('자유')}/messages`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'Trigger 410 cleanup' }),
    })
    expect(msg2Res.status).toBe(200)
    await new Promise((r) => setTimeout(r, 40))
    expect(sent.map((s) => s.subscription.endpoint)).toEqual(['https://push.example.com/bob'])

    // Verify charlie's subscription was actually deleted from DB
    const charlieSubsRes = await fetch(`${baseUrl}/push/subscriptions`, { headers: charlieHeaders })
    expect(charlieSubsRes.status).toBe(200)
    const charlieSubs = (await charlieSubsRes.json()) as { subscriptions: unknown[] }
    expect(charlieSubs.subscriptions).toHaveLength(0)
  })
})
