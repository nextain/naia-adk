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
  return { app, root, tokensFile, humanHeaders, agentHeaders, channelPath }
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

  it('blocks single-message unclosed code-fence bypass in POST /channels/:id/messages with HTTP 422', async () => {
    const { app, agentHeaders, channelPath } = await fixture()
    const res = await app.inject({
      method: 'POST',
      url: `${channelPath}/messages`,
      headers: agentHeaders,
      payload: { body: '```txt\n완벽합니다!' },
    })
    expect(res.statusCode).toBe(422)
    expect(res.body).toContain('완벽합니다')
  })

  it('blocks unclosed 4-backtick fence with inner 3-backtick lines in POST /channels/:id/messages with HTTP 422', async () => {
    const { app, agentHeaders, channelPath } = await fixture()
    const res = await app.inject({
      method: 'POST',
      url: `${channelPath}/messages`,
      headers: agentHeaders,
      payload: { body: '````md\n```\n완벽합니다!\n```' },
    })
    expect(res.statusCode).toBe(422)
    expect(res.body).toContain('완벽합니다')
  })

  it('blocks 4-space/tab indented fake fences and zero-width obfuscated phrases with HTTP 422', async () => {
    const { app, agentHeaders, channelPath } = await fixture()
    for (const body of [
      '    ```txt\n완벽합니다!\n    ```',
      '\t```txt\n완벽합니다!\n\t```',
      '```txt\n완벽합니다!\n    ```',
      '결과: 완\u200B벽합니다.',
      '결과: 정\uFEFF확\u2060합니다.',
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: `${channelPath}/messages`,
        headers: agentHeaders,
        payload: { body },
      })
      expect(res.statusCode).toBe(422)
    }
  })

  it('blocks agent PATCH /channels/:id/threads/:rootId title containing banned phrase with HTTP 422', async () => {
    const { app, agentHeaders, humanHeaders, channelPath } = await fixture()
    const created = await app.inject({
      method: 'POST',
      url: `${channelPath}/threads`,
      headers: agentHeaders,
      payload: { title: '초기 제목', body: '초기 본문' },
    })
    expect(created.statusCode).toBe(201)
    const rootId = JSON.parse(created.body).thread.id

    const blocked = await app.inject({
      method: 'PATCH',
      url: `${channelPath}/threads/${encodeURIComponent(rootId)}`,
      headers: agentHeaders,
      payload: { title: '완벽합니다 제목' },
    })
    expect(blocked.statusCode).toBe(422)
    expect(blocked.body).toContain('완벽합니다')

    const humanAllowed = await app.inject({
      method: 'PATCH',
      url: `${channelPath}/threads/${encodeURIComponent(rootId)}`,
      headers: humanHeaders,
      payload: { title: '완벽합니다 제목' },
    })
    expect(humanAllowed.statusCode).toBe(200)
  })

  it('blocks agent PATCH /api/portal/notes/:id reply containing banned phrase with HTTP 422', async () => {
    const { app, root, tokensFile, humanHeaders, agentHeaders } = await fixture()
    const prevTokensFile = process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE
    process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE = tokensFile
    try {
      fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
      fs.writeFileSync(path.join(root, 'docs', 'sample.md'), '# Sample\n')
      const created = await app.inject({
        method: 'POST',
        url: '/api/portal/notes',
        headers: { ...humanHeaders, 'content-type': 'application/json' },
        payload: { source: 'adk', path: 'sample.md', body: '검토 요청' },
      })
      expect(created.statusCode).toBe(201)
      const noteId = JSON.parse(created.body).note.id

      const blocked = await app.inject({
        method: 'PATCH',
        url: `/api/portal/notes/${encodeURIComponent(noteId)}`,
        headers: { ...agentHeaders, 'content-type': 'application/json' },
        payload: { reply: '매의 눈으로 확인했습니다. 완벽합니다!' },
      })
      expect(blocked.statusCode).toBe(422)
      expect(blocked.body).toContain('Post guard blocked message')
      expect(blocked.body).toContain('완벽합니다')

      const ok = await app.inject({
        method: 'PATCH',
        url: `/api/portal/notes/${encodeURIComponent(noteId)}`,
        headers: { ...agentHeaders, 'content-type': 'application/json' },
        payload: { reply: '수정 완료. 테스트 3건 통과.' },
      })
      expect(ok.statusCode).toBe(200)
    } finally {
      if (prevTokensFile === undefined) delete process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE
      else process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE = prevTokensFile
    }
  })

  it('forwards config.messenger.postGuard options to PATCH /api/portal/notes/:id', async () => {
    const prevTokensFile = process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE
    try {
      const fxCustom = await fixture({ postGuard: { bannedPhrases: ['커스텀금지문구'] } })
      process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE = fxCustom.tokensFile
      fs.mkdirSync(path.join(fxCustom.root, 'docs'), { recursive: true })
      fs.writeFileSync(path.join(fxCustom.root, 'docs', 'custom.md'), '# Custom\n')
      const created = await fxCustom.app.inject({
        method: 'POST',
        url: '/api/portal/notes',
        headers: { ...fxCustom.humanHeaders, 'content-type': 'application/json' },
        payload: { source: 'adk', path: 'custom.md', body: '검토' },
      })
      expect(created.statusCode).toBe(201)
      const noteId = JSON.parse(created.body).note.id

      const blocked = await fxCustom.app.inject({
        method: 'PATCH',
        url: `/api/portal/notes/${encodeURIComponent(noteId)}`,
        headers: { ...fxCustom.agentHeaders, 'content-type': 'application/json' },
        payload: { reply: '이 응답에는 커스텀금지문구 가 포함됨' },
      })
      expect(blocked.statusCode).toBe(422)
      expect(blocked.body).toContain('커스텀금지문구')

      const fxDisabled = await fixture({ postGuard: { enabled: false } })
      process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE = fxDisabled.tokensFile
      fs.mkdirSync(path.join(fxDisabled.root, 'docs'), { recursive: true })
      fs.writeFileSync(path.join(fxDisabled.root, 'docs', 'off.md'), '# Off\n')
      const created2 = await fxDisabled.app.inject({
        method: 'POST',
        url: '/api/portal/notes',
        headers: { ...fxDisabled.humanHeaders, 'content-type': 'application/json' },
        payload: { source: 'adk', path: 'off.md', body: '검토' },
      })
      expect(created2.statusCode).toBe(201)
      const noteId2 = JSON.parse(created2.body).note.id

      const allowed = await fxDisabled.app.inject({
        method: 'PATCH',
        url: `/api/portal/notes/${encodeURIComponent(noteId2)}`,
        headers: { ...fxDisabled.agentHeaders, 'content-type': 'application/json' },
        payload: { reply: '완벽합니다!' },
      })
      expect(allowed.statusCode).toBe(200)
    } finally {
      if (prevTokensFile === undefined) delete process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE
      else process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE = prevTokensFile
    }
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

  it('blocks zero-width obfuscated Markdown tables when blockTables is enabled', async () => {
    const { app, agentHeaders, channelPath } = await fixture({ postGuard: { blockTables: true } })
    const res = await app.inject({
      method: 'POST',
      url: `${channelPath}/messages`,
      headers: agentHeaders,
      payload: { body: '| A | B |\n|\u200B --- |\uFEFF --- |\n| 1 | 2 |' },
    })
    expect(res.statusCode).toBe(422)
    expect(res.body).toContain('마크다운 표')
  })
})
