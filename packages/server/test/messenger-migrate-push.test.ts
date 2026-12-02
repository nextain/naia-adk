import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createServer } from '../src/server.js'
import { MessengerStore } from '../src/messenger-store.js'
import { runAdkMsgCli, type AdkMsgConfig } from '../src/messenger-cli.js'

process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const binPath = path.resolve(__dirname, '../bin/adk-msg.mjs')

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

interface PushCall {
  subscription: {
    id: string
    actor: string
    endpoint: string
    p256dh: string
    auth: string
    deviceLabel: string | null
  }
  payload: {
    title: string
    body: string
    channelId: string
    messageId: string
    author: string
  }
}

async function startFixture(opts?: { pushNotifier?: { send: (sub: any, payload: any) => Promise<void> | void } }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-pr11-'))
  const tokensFile = path.join(root, 'tokens.json')
  const tokens = {
    'token-coder': 'coder',
    'token-reviewer': 'reviewer',
  }
  fs.writeFileSync(
    tokensFile,
    JSON.stringify(Object.fromEntries(Object.entries(tokens).map(([t, r]) => [hash(t), r]))),
  )
  const app = await createServer({
    root,
    port: 0,
    host: '127.0.0.1',
    messenger: { tokensFile, ...(opts?.pushNotifier ? { pushNotifier: opts.pushNotifier } : {}) } as any,
  })
  ;(app as any).proxySecret = 'pr11-fixture-secret'
  await app.ready()
  const address = await app.listen({ port: 0, host: '127.0.0.1' })
  cleanups.push(async () => {
    await app.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const baseUrl = `${address}/api/portal/messenger`
  const makeHumanHeaders = (accountKey: string): Record<string, string> => ({
    'x-naia-proxy-secret': 'pr11-fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': accountKey,
  })

  const aliceHeaders = makeHumanHeaders('alice')
  const bobHeaders = makeHumanHeaders('bob')
  const charlieHeaders = makeHumanHeaders('charlie')

  const coderConfig: AdkMsgConfig = {
    baseUrl,
    token: 'token-coder',
    actor: 'coder',
  }

  return { app, root, baseUrl, aliceHeaders, bobHeaders, charlieHeaders, coderConfig }
}

function captureIo() {
  let out = ''
  let err = ''
  return {
    stdout: (s: string) => {
      out += s
    },
    stderr: (s: string) => {
      err += s
    },
    getOut: () => out,
    getErr: () => err,
  }
}

describe('PR-11: adk-msg bin cwd, Discord migration, and Web Push API', () => {
  it('1. bin/adk-msg.mjs runs from arbitrary cwd (/tmp) and prints help', () => {
    const res = spawnSync(process.execPath, [binPath, '--help'], {
      cwd: '/tmp',
      encoding: 'utf8',
      timeout: 15_000,
    })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('Usage: adk-msg')
    expect(res.stdout).toContain('migrate')
  })

  it('2a. importDiscordMessages: chronological sort, idempotent txn_id, thread_root_id mapping, and attachment links', async () => {
    const mod = await import('../src/messenger-migrate.js')
    const store = new MessengerStore(':memory:')
    cleanups.push(async () => {
      store.close()
    })

    // Out-of-order Discord dump
    const dump = [
      {
        id: '1002',
        author: { username: 'bob' },
        content: 'Reply to first message',
        timestamp: '2026-11-30T10:05:00.000Z',
        message_reference: { message_id: '1001' },
      },
      {
        id: '1001',
        author: { username: 'alice' },
        content: 'First root message',
        timestamp: '2026-11-30T10:00:00.000Z',
        attachments: [
          { filename: 'spec.pdf', url: 'https://cdn.discordapp.com/attachments/1/2/spec.pdf' },
        ],
      },
      {
        id: '1003',
        author: { username: 'charlie' },
        content: 'Second reply in thread',
        timestamp: '2026-11-30T10:10:00.000Z',
        message_reference: { message_id: '1002' },
      },
    ]

    const firstRun = mod.importDiscordMessages(store, '업무-요청', dump)
    expect(firstRun.imported).toBe(3)
    expect(firstRun.skipped).toBe(0)

    const countAfterFirst = Number(
      (store.db.prepare('SELECT count(*) AS cnt FROM messages WHERE channel_id=?').get('업무-요청') as any).cnt,
    )
    expect(countAfterFirst).toBe(3)

    // Verify chronological order, txn_id, attachment markdown link, and thread_root_id mapping
    const rows = store.db
      .prepare('SELECT id, body, txn_id, thread_root_id FROM messages WHERE channel_id=? ORDER BY id ASC')
      .all('업무-요청') as Array<{ id: string; body: string; txn_id: string; thread_root_id: string | null }>

    expect(rows.map((r) => r.txn_id)).toEqual(['discord:1001', 'discord:1002', 'discord:1003'])
    expect(rows[0].body).toContain('First root message')
    expect(rows[0].body).toContain('[spec.pdf](https://cdn.discordapp.com/attachments/1/2/spec.pdf)')
    expect(rows[0].thread_root_id).toBeNull()
    expect(rows[1].thread_root_id).toBe(rows[0].id)
    expect(rows[2].thread_root_id).toBe(rows[0].id)

    // Second run: completely idempotent
    const secondRun = mod.importDiscordMessages(store, '업무-요청', dump)
    expect(secondRun.imported).toBe(0)
    expect(secondRun.skipped).toBe(3)

    const countAfterSecond = Number(
      (store.db.prepare('SELECT count(*) AS cnt FROM messages WHERE channel_id=?').get('업무-요청') as any).cnt,
    )
    expect(countAfterSecond).toBe(3)
  })

  it('2b. adk-msg migrate CLI imports Discord JSON dump idempotently over HTTP', async () => {
    const { root, baseUrl, coderConfig } = await startFixture()
    const dumpPath = path.join(root, 'discord-dump.json')
    const dump = [
      {
        id: '2002',
        author: { username: 'bob' },
        content: 'Threaded reply via CLI',
        timestamp: '2026-11-30T11:05:00.000Z',
        message_reference: { message_id: '2001' },
      },
      {
        id: '2001',
        author: { username: 'alice' },
        content: 'Root via CLI',
        timestamp: '2026-11-30T11:00:00.000Z',
        attachments: [{ filename: 'notes.md', url: 'https://cdn.discordapp.com/notes.md' }],
      },
    ]
    fs.writeFileSync(dumpPath, JSON.stringify(dump), 'utf8')

    const io1 = captureIo()
    const code1 = await runAdkMsgCli(['migrate', '업무-요청', dumpPath], { ...io1, config: coderConfig })
    expect(code1).toBe(0)
    expect(io1.getErr()).toBe('')
    expect(io1.getOut()).toContain('imported=2')

    const res1 = await fetch(`${baseUrl}/channels/${encodeURIComponent('업무-요청')}/messages?limit=50`, {
      headers: { 'x-ax-agent-token': 'token-coder' },
    })
    const body1 = (await res1.json()) as { messages: Array<{ id: string; body: string; thread_root_id: string | null }> }
    expect(body1.messages).toHaveLength(2)
    const rootMsg = body1.messages.find((m) => m.body.includes('Root via CLI'))!
    const replyMsg = body1.messages.find((m) => m.body.includes('Threaded reply via CLI'))!
    expect(rootMsg.body).toContain('[notes.md](https://cdn.discordapp.com/notes.md)')
    expect(replyMsg.thread_root_id).toBe(rootMsg.id)

    // Second CLI run: idempotent, DB row count unchanged
    const io2 = captureIo()
    const code2 = await runAdkMsgCli(['migrate', '업무-요청', dumpPath], { ...io2, config: coderConfig })
    expect(code2).toBe(0)
    const res2 = await fetch(`${baseUrl}/channels/${encodeURIComponent('업무-요청')}/messages?limit=50`, {
      headers: { 'x-ax-agent-token': 'token-coder' },
    })
    const body2 = (await res2.json()) as { messages: Array<{ id: string }> }
    expect(body2.messages).toHaveLength(2)
  })

  it('3. Web Push subscriptions API: validation, idempotent upsert, actor isolation, and key masking', async () => {
    const { baseUrl, aliceHeaders, bobHeaders } = await startFixture()

    // Reject non-https endpoints
    for (const badEndpoint of ['http://push.example.com/sub1', 'javascript:alert(1)', 'not-a-url']) {
      const badRes = await fetch(`${baseUrl}/push/subscriptions`, {
        method: 'POST',
        headers: { ...aliceHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          endpoint: badEndpoint,
          keys: { p256dh: 'p256dh-secret-key', auth: 'auth-secret-key' },
        }),
      })
      expect(badRes.status).toBe(400)
    }

    // Reject empty p256dh / auth
    for (const badKeys of [
      { p256dh: '', auth: 'valid-auth' },
      { p256dh: 'valid-p256dh', auth: '' },
      { p256dh: '   ', auth: 'valid-auth' },
    ]) {
      const badRes = await fetch(`${baseUrl}/push/subscriptions`, {
        method: 'POST',
        headers: { ...aliceHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'https://push.example.com/sub-bad-keys',
          keys: badKeys,
        }),
      })
      expect(badRes.status).toBe(400)
    }

    // Register alice's subscription
    const post1 = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://push.example.com/alice-1',
        keys: { p256dh: 'ALICE_RAW_P256DH_SECRET', auth: 'ALICE_RAW_AUTH_SECRET' },
        deviceLabel: 'Alice Phone',
      }),
    })
    expect(post1.status).toBe(201)

    // Idempotent upsert for same (actor, endpoint)
    const post2 = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://push.example.com/alice-1',
        keys: { p256dh: 'ALICE_RAW_P256DH_SECRET_V2', auth: 'ALICE_RAW_AUTH_SECRET_V2' },
        deviceLabel: 'Alice Phone Updated',
      }),
    })
    expect([200, 201]).toContain(post2.status)

    // Register bob's subscription
    const postBob = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'POST',
      headers: { ...bobHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://push.example.com/bob-1',
        keys: { p256dh: 'BOB_RAW_P256DH_SECRET', auth: 'BOB_RAW_AUTH_SECRET' },
        deviceLabel: 'Bob Laptop',
      }),
    })
    expect(postBob.status).toBe(201)

    // GET returns only alice's subscriptions and NEVER exposes raw p256dh/auth
    const getAlice = await fetch(`${baseUrl}/push/subscriptions`, { headers: aliceHeaders })
    expect(getAlice.status).toBe(200)
    const aliceText = await getAlice.text()
    expect(aliceText).not.toContain('ALICE_RAW_P256DH_SECRET')
    expect(aliceText).not.toContain('ALICE_RAW_AUTH_SECRET')
    expect(aliceText).not.toContain('https://push.example.com/bob-1')
    const aliceBody = JSON.parse(aliceText) as { subscriptions: Array<Record<string, unknown>> }
    expect(aliceBody.subscriptions).toHaveLength(1)
    expect(aliceBody.subscriptions[0].endpoint).toBe('https://push.example.com/alice-1')
    expect(aliceBody.subscriptions[0].device_label).toBe('Alice Phone Updated')
    expect(aliceBody.subscriptions[0].p256dh).toBeUndefined()
    expect(aliceBody.subscriptions[0].auth).toBeUndefined()

    // Alice cannot delete Bob's subscription
    const delBobByAlice = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'DELETE',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example.com/bob-1' }),
    })
    expect(delBobByAlice.status).toBe(200)
    const delBobJson = (await delBobByAlice.json()) as { deleted: boolean }
    expect(delBobJson.deleted).toBe(false)

    // Bob still has his subscription
    const getBob = await fetch(`${baseUrl}/push/subscriptions`, { headers: bobHeaders })
    const bobBody = (await getBob.json()) as { subscriptions: Array<{ endpoint: string }> }
    expect(bobBody.subscriptions).toHaveLength(1)
    expect(bobBody.subscriptions[0].endpoint).toBe('https://push.example.com/bob-1')

    // Alice deletes her own subscription
    const delAlice = await fetch(`${baseUrl}/push/subscriptions`, {
      method: 'DELETE',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example.com/alice-1' }),
    })
    expect(delAlice.status).toBe(200)
    expect(((await delAlice.json()) as { deleted: boolean }).deleted).toBe(true)

    const getAliceAfter = await fetch(`${baseUrl}/push/subscriptions`, { headers: aliceHeaders })
    expect(((await getAliceAfter.json()) as { subscriptions: unknown[] }).subscriptions).toHaveLength(0)
  })

  it('4. @mention and DM trigger async PushNotifier (excluding author & private non-members) and isolate send failures', async () => {
    const calls: PushCall[] = []
    let shouldFail = false
    const pushNotifier = {
      send: async (subscription: PushCall['subscription'], payload: PushCall['payload']) => {
        if (shouldFail) {
          throw new Error('Simulated push gateway outage')
        }
        calls.push({ subscription, payload })
      },
    }

    const { baseUrl, aliceHeaders, bobHeaders, charlieHeaders } = await startFixture({ pushNotifier })

    // Register push subscriptions for alice, bob, and charlie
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

    // 4a. Public channel @bob and @alice (self) mention -> only bob notified
    const mentionRes = await fetch(`${baseUrl}/channels/${encodeURIComponent('업무-요청')}/messages`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'Hello @bob and @alice!' }),
    })
    expect(mentionRes.status).toBe(200)
    await new Promise((r) => setTimeout(r, 30))
    expect(calls).toHaveLength(1)
    expect(calls[0].subscription.actor).toBe('bob')
    expect(calls[0].payload.body).toContain('@bob')

    // 4b. Private channel: alice creates private channel without charlie, mentions @charlie -> charlie NOT notified
    calls.length = 0
    const privRes = await fetch(`${baseUrl}/channels`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'priv-push-test', name: 'Private Push', visibility: 'private' }),
    })
    expect(privRes.status).toBe(201)

    const privMsgRes = await fetch(`${baseUrl}/channels/priv-push-test/messages`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'Secret @charlie ping' }),
    })
    expect(privMsgRes.status).toBe(200)
    await new Promise((r) => setTimeout(r, 30))
    expect(calls).toHaveLength(0)

    // 4c. DM with bob -> bob notified even without @bob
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
      body: JSON.stringify({ body: 'Direct message without mention' }),
    })
    expect(dmMsgRes.status).toBe(200)
    await new Promise((r) => setTimeout(r, 30))
    expect(calls).toHaveLength(1)
    expect(calls[0].subscription.actor).toBe('bob')
    expect(calls[0].payload.channelId).toBe(dm.id)

    // 4d. pushNotifier.send rejects -> message POST still returns 200 and persists message
    shouldFail = true
    const failMsgRes = await fetch(`${baseUrl}/channels/${encodeURIComponent(dm.id)}/messages`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'Message survives push failure' }),
    })
    expect(failMsgRes.status).toBe(200)
    const failMsg = (await failMsgRes.json()) as { id: string; body: string }
    expect(failMsg.body).toBe('Message survives push failure')
    await new Promise((r) => setTimeout(r, 30))
  })
})
