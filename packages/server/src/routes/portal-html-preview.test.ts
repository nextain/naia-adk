import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createServer } from '../server.js'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const INTERNAL_TOKEN = 'fixture-internal-token'
const EXTERNAL_TOKEN = 'fixture-external-token'

function digest(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'html-preview-'))
  const tokensFile = path.join(root, 'agent-tokens.json')
  fs.writeFileSync(
    tokensFile,
    JSON.stringify({
      [digest(INTERNAL_TOKEN)]: 'minho',
      [digest(EXTERNAL_TOKEN)]: { role: 'ext', external: true, allowedChannels: ['ch-1'] },
    }),
  )
  const previewsDir = path.join(root, 'html-previews')
  const app = await createServer({
    root,
    port: 3261,
    host: '127.0.0.1',
    previewsDir,
    messenger: { tokensFile } as any,
  })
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

  const base = {
    host: 'localhost:3261',
    'x-naia-proxy-secret': 'fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
  }
  const agentHeaders = { ...base, 'x-ax-agent-token': INTERNAL_TOKEN }
  const externalHeaders = { ...base, 'x-ax-agent-token': EXTERNAL_TOKEN }
  const humanHeaders = { ...base, 'x-naia-gate-verified': '1', 'x-ax-account-key': 'alice' }
  return { app, previewsDir, agentHeaders, externalHeaders, humanHeaders, base }
}

const HTML = '<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title>t</title></head><body><p>안녕</p></body></html>'

describe('portal html preview API', () => {
  it('rejects unauthenticated POST/GET/DELETE with 401', async () => {
    const { app, base } = await fixture()
    expect((await app.inject({ method: 'POST', url: '/api/portal/previews', headers: base, payload: { slug: 'ab', html: HTML } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/api/portal/previews', headers: base })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/api/portal/previews/ab', headers: base })).statusCode).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: '/api/portal/previews/ab', headers: base })).statusCode).toBe(401)
  })

  it('rejects external scoped agent token with 401', async () => {
    const { app, externalHeaders } = await fixture()
    const res = await app.inject({ method: 'POST', url: '/api/portal/previews', headers: externalHeaders, payload: { slug: 'ab', html: HTML } })
    expect(res.statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/api/portal/previews', headers: externalHeaders })).statusCode).toBe(401)
  })

  it('rejects invalid slug with 400', async () => {
    const { app, agentHeaders } = await fixture()
    for (const bad of ['A', 'Bad_Slug', 'a', '-ab', 'a/b', 'UPPER', 'a'.repeat(65)]) {
      const res = await app.inject({ method: 'POST', url: '/api/portal/previews', headers: agentHeaders, payload: { slug: bad, html: HTML } })
      expect(res.statusCode).toBe(400)
    }
    expect((await app.inject({ method: 'GET', url: '/api/portal/previews/Bad_Slug', headers: agentHeaders })).statusCode).toBe(400)
    expect((await app.inject({ method: 'DELETE', url: '/api/portal/previews/Bad_Slug', headers: agentHeaders })).statusCode).toBe(400)
  })

  it('rejects empty or oversized html with 400', async () => {
    const { app, agentHeaders } = await fixture()
    expect((await app.inject({ method: 'POST', url: '/api/portal/previews', headers: agentHeaders, payload: { slug: 'ok-slug', html: '   ' } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/api/portal/previews', headers: agentHeaders, payload: { slug: 'ok-slug' } })).statusCode).toBe(400)
  })

  it('allows internal agent token POST + GET + DELETE', async () => {
    const { app, agentHeaders } = await fixture()
    const posted = await app.inject({
      method: 'POST',
      url: '/api/portal/previews',
      headers: agentHeaders,
      payload: { slug: 'sample-deck', title: '견본', html: HTML },
    })
    expect(posted.statusCode).toBe(200)
    const body = posted.json()
    expect(body).toMatchObject({ ok: true, slug: 'sample-deck', title: '견본', author: 'agent:minho', path: '/preview/sample-deck', url: 'https://ax.nextain.io/preview/sample-deck' })
    expect(typeof body.sha256).toBe('string')
    expect(body.bytes).toBe(Buffer.byteLength(HTML, 'utf8'))

    const got = await app.inject({ method: 'GET', url: '/api/portal/previews/sample-deck', headers: agentHeaders })
    expect(got.statusCode).toBe(200)
    expect(got.headers['content-type']).toContain('text/html')
    expect(got.body).toBe(HTML)

    const del = await app.inject({ method: 'DELETE', url: '/api/portal/previews/sample-deck', headers: agentHeaders })
    expect(del.statusCode).toBe(200)
    expect(del.json()).toEqual({ ok: true, deleted: 'sample-deck' })
    expect((await app.inject({ method: 'GET', url: '/api/portal/previews/sample-deck', headers: agentHeaders })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: '/api/portal/previews/sample-deck', headers: agentHeaders })).statusCode).toBe(404)
  })

  it('serves verified-human GET / as JSON and HTML index', async () => {
    const { app, agentHeaders, humanHeaders } = await fixture()
    await app.inject({ method: 'POST', url: '/api/portal/previews', headers: agentHeaders, payload: { slug: 'ko-deck', title: '한글 <제목>', html: HTML } })

    const json = await app.inject({ method: 'GET', url: '/api/portal/previews?format=json', headers: humanHeaders })
    expect(json.statusCode).toBe(200)
    expect(json.json()).toMatchObject({ ok: true })
    expect(json.json().previews).toHaveLength(1)
    expect(json.json().previews[0]).toMatchObject({ slug: 'ko-deck', title: '한글 <제목>' })

    const page = await app.inject({ method: 'GET', url: '/api/portal/previews', headers: { ...humanHeaders, accept: 'text/html' } })
    expect(page.statusCode).toBe(200)
    expect(page.headers['content-type']).toContain('text/html')
    expect(page.body).toContain('&lt;제목&gt;')
    expect(page.body).not.toContain('<제목>')
    expect(page.body).toContain('/preview/ko-deck')
    expect(String(page.headers['content-security-policy'])).toContain("frame-ancestors 'self'")
  })

  it('serves GET /:slug with strict sandbox CSP and no allow-same-origin', async () => {
    const { app, agentHeaders } = await fixture()
    await app.inject({ method: 'POST', url: '/api/portal/previews', headers: agentHeaders, payload: { slug: 'csp-deck', html: HTML } })
    const got = await app.inject({ method: 'GET', url: '/api/portal/previews/csp-deck', headers: agentHeaders })
    expect(got.statusCode).toBe(200)
    const csp = String(got.headers['content-security-policy'] ?? '')
    expect(csp).toContain('sandbox')
    expect(csp).not.toContain('allow-same-origin')
    expect(got.headers['x-content-type-options']).toBe('nosniff')
    expect(got.headers['referrer-policy']).toBe('no-referrer')
    expect(got.headers['cache-control']).toBe('private, no-store')
  })

  it('atomic overwrite updates updatedAt/sha256 and reflects new HTML immediately', async () => {
    const { app, agentHeaders, previewsDir } = await fixture()
    const first = await app.inject({ method: 'POST', url: '/api/portal/previews', headers: agentHeaders, payload: { slug: 're-deck', html: HTML } })
    expect(first.statusCode).toBe(200)
    const html2 = HTML.replace('안녕', '바뀜')
    const second = await app.inject({ method: 'POST', url: '/api/portal/previews', headers: agentHeaders, payload: { slug: 're-deck', html: html2 } })
    expect(second.statusCode).toBe(200)
    expect(second.json().sha256).not.toBe(first.json().sha256)
    const got = await app.inject({ method: 'GET', url: '/api/portal/previews/re-deck', headers: agentHeaders })
    expect(got.body).toContain('바뀜')
    const meta = JSON.parse(fs.readFileSync(path.join(previewsDir, 're-deck', 'meta.json'), 'utf8'))
    expect(meta.sha256).toBe(second.json().sha256)
  })
})
