import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createServer } from '../src/server.js'

process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  delete process.env.NAIA_MESSENGER_POST_GUARD
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

async function fixture(messenger: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-post-guard-'))
  const tokensFile = path.join(root, 'tokens.json')
  fs.writeFileSync(tokensFile, JSON.stringify({ [hash('agent-test')]: 'coder' }))
  const app = await createServer({ root, port: 3241, host: '127.0.0.1', messenger: { tokensFile, ...messenger } })
  ;(app as any).proxySecret = 'fixture-secret'
  let closed = false
  app.addHook('onClose', async () => { closed = true })
  await app.ready()
  cleanups.push(async () => {
    if (!closed) await app.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const humanHeaders = {
    host: 'localhost:3241',
    'x-naia-proxy-secret': 'fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': 'test-human',
  }
  const agentHeaders = {
    host: 'localhost:3241',
    'x-ax-agent-token': 'agent-test',
  }
  const channelPath = '/api/portal/messenger/channels/' + encodeURIComponent('업무-요청')
  return { app, humanHeaders, agentHeaders, channelPath }
}

describe('portal-messenger agent post-guard (default-on)', () => {
  it('blocks agent POST /channels/:id/messages containing banned praise phrase with HTTP 422 by default', async () => {
    const { app, agentHeaders, channelPath } = await fixture()
    const res = await app.inject({
      method: 'POST',
      url: `${channelPath}/messages`,
      headers: agentHeaders,
      payload: { body: '완벽합니다.' },
    })
    expect(res.statusCode).toBe(422)
    expect(res.body).toContain('완벽합니다')
  })

  it('blocks agent POST /channels/:id/threads containing banned praise phrase with HTTP 422 by default', async () => {
    const { app, agentHeaders, channelPath } = await fixture()
    const res = await app.inject({
      method: 'POST',
      url: `${channelPath}/threads`,
      headers: agentHeaders,
      payload: { title: '결과 보고', body: '완벽합니다.' },
    })
    expect(res.statusCode).toBe(422)
    expect(res.body).toContain('완벽합니다')
  })

  it('blocks agent POST /channels/:id/threads when unclosed code fence in title tries to mask banned phrase in body', async () => {
    const { app, agentHeaders, channelPath } = await fixture()
    const res = await app.inject({
      method: 'POST',
      url: `${channelPath}/threads`,
      headers: agentHeaders,
      payload: { title: '```txt', body: '완벽합니다!' },
    })
    expect(res.statusCode).toBe(422)
    expect(res.body).toContain('완벽합니다')
  })

  it('blocks agent PATCH /messages/:id containing banned praise phrase with HTTP 422', async () => {
    const { app, agentHeaders, channelPath } = await fixture()
    const created = await app.inject({
      method: 'POST',
      url: `${channelPath}/messages`,
      headers: agentHeaders,
      payload: { body: '초안 보고' },
    })
    expect(created.statusCode).toBe(200)
    const messageId = JSON.parse(created.body).id
    const edited = await app.inject({
      method: 'PATCH',
      url: `/api/portal/messenger/messages/${encodeURIComponent(messageId)}`,
      headers: agentHeaders,
      payload: { body: '완벽합니다.' },
    })
    expect(edited.statusCode).toBe(422)
    expect(edited.body).toContain('완벽합니다')
  })

  it('does not false-positive on negated word "부정확합니다" for both messages and threads', async () => {
    const { app, agentHeaders, channelPath } = await fixture()
    const msgRes = await app.inject({
      method: 'POST',
      url: `${channelPath}/messages`,
      headers: agentHeaders,
      payload: { body: '이 수치는 부정확합니다.' },
    })
    expect(msgRes.statusCode).toBe(200)

    const threadRes = await app.inject({
      method: 'POST',
      url: `${channelPath}/threads`,
      headers: agentHeaders,
      payload: { title: '검증 결과', body: '이 수치는 부정확합니다.' },
    })
    expect(threadRes.statusCode).toBe(201)
  })

  it('leaves human messages and threads untouched even when containing banned phrases', async () => {
    const { app, humanHeaders, channelPath } = await fixture()
    const msgRes = await app.inject({
      method: 'POST',
      url: `${channelPath}/messages`,
      headers: humanHeaders,
      payload: { body: '완벽합니다.' },
    })
    expect(msgRes.statusCode).toBe(200)

    const threadRes = await app.inject({
      method: 'POST',
      url: `${channelPath}/threads`,
      headers: humanHeaders,
      payload: { title: '공지', body: '완벽합니다.' },
    })
    expect(threadRes.statusCode).toBe(201)
  })

  it('allows disabling via postGuard.enabled=false or NAIA_MESSENGER_POST_GUARD=off', async () => {
    const { app, agentHeaders, channelPath } = await fixture({ postGuard: { enabled: false } })
    const resOptOff = await app.inject({
      method: 'POST',
      url: `${channelPath}/messages`,
      headers: agentHeaders,
      payload: { body: '완벽합니다.' },
    })
    expect(resOptOff.statusCode).toBe(200)

    process.env.NAIA_MESSENGER_POST_GUARD = 'off'
    const fx2 = await fixture()
    const resEnvOff = await fx2.app.inject({
      method: 'POST',
      url: `${fx2.channelPath}/messages`,
      headers: fx2.agentHeaders,
      payload: { body: '완벽합니다.' },
    })
    expect(resEnvOff.statusCode).toBe(200)
  })
})
