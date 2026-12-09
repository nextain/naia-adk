import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from '../src/server.js'

const cleanups: (() => Promise<void>)[] = []
const prevAdmins = process.env.NAIA_ADMIN_ACCOUNTS
// 905b6b7d: restricted/docs-box 그룹 생성은 팀 관리자만(messenger-store.ts:2318)
beforeEach(() => { process.env.NAIA_ADMIN_ACCOUNTS = "luke" })
afterEach(async () => {
  if (prevAdmins === undefined) delete process.env.NAIA_ADMIN_ACCOUNTS
  else process.env.NAIA_ADMIN_ACCOUNTS = prevAdmins
  for (const fn of cleanups.splice(0)) await fn()
})

describe('Portal docs units from messenger_groups + restricted RBAC + dev folder mapping', () => {
  it('prepends base(기본), maps dev->developer, and shows restricted strategy box only to members', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-docs-units-'))
    fs.mkdirSync(path.join(root, 'docs', 'common'), { recursive: true })
    fs.mkdirSync(path.join(root, 'docs', 'business'), { recursive: true })
    fs.mkdirSync(path.join(root, 'docs', 'developer'), { recursive: true })
    fs.mkdirSync(path.join(root, 'docs', 'brand-marketing'), { recursive: true })
    fs.mkdirSync(path.join(root, 'docs', 'strategy'), { recursive: true })
    fs.writeFileSync(path.join(root, 'docs', 'common', 'readme.md'), '# Common')
    fs.writeFileSync(path.join(root, 'docs', 'business', 'plan.md'), '# Business')
    fs.writeFileSync(path.join(root, 'docs', 'developer', 'arch.md'), '# Dev Arch')
    fs.writeFileSync(path.join(root, 'docs', 'brand-marketing', 'brand.md'), '# Brand')
    fs.writeFileSync(path.join(root, 'docs', 'strategy', 'secret.md'), '# Strategy Secret')

    const app = await createServer({ root, port: 3242, host: '127.0.0.1' })
    ;(app as any).proxySecret = 'test-secret'
    await app.ready()
    cleanups.push(async () => {
      await app.close()
      fs.rmSync(root, { recursive: true, force: true })
    })

    const humanHeaders = (account: string) => ({
      host: 'localhost:3242',
      'x-naia-proxy-secret': 'test-secret',
      'x-naia-peer': '127.0.0.1',
      'x-naia-local': '1',
      'x-naia-origin-ok': '1',
      'x-naia-gate-verified': '1',
      'x-ax-account-key': account,
    })

    // Create groups with has_docs_box=true: base, business, dev, marketing-ops, strategy (restricted, luke is member)
    const mkGroup = async (payload: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/portal/messenger/groups',
        headers: humanHeaders('luke'),
        payload,
      })
      expect(res.statusCode).toBe(201)
      return res.json()
    }
    await mkGroup({ handle: 'base', name: '기본', has_docs_box: true, visibility: 'open', members: [{ member_id: 'luke', member_kind: 'human' }] })
    await mkGroup({ handle: 'business', name: '사업', has_docs_box: true, visibility: 'open', members: [{ member_id: 'luke', member_kind: 'human' }] })
    await mkGroup({ handle: 'dev', name: '개발', has_docs_box: true, visibility: 'open', members: [{ member_id: 'luke', member_kind: 'human' }] })
    await mkGroup({ handle: 'marketing-ops', name: '마켓팅/운영', has_docs_box: true, visibility: 'open', members: [{ member_id: 'luke', member_kind: 'human' }] })
    await mkGroup({ handle: 'strategy', name: '전략', has_docs_box: true, visibility: 'restricted', members: [{ member_id: 'luke', member_kind: 'human' }] })

    // 1. luke (member of @strategy) sees base first + all 4 groups including restricted strategy
    const lukeRes = await app.inject({ method: 'GET', url: '/api/portal', headers: humanHeaders('luke') })
    expect(lukeRes.statusCode).toBe(200)
    const lukeUnits = lukeRes.json().units
    expect(lukeUnits.map((u: any) => u.id)).toEqual(['base', 'business', 'dev', 'marketing-ops', 'strategy'])
    expect(lukeUnits[0].kind).toBe('base')
    const devUnit = lukeUnits.find((u: any) => u.id === 'dev')
    expect(devUnit.docs.some((d: any) => d.source === 'adk' && d.path === 'developer')).toBe(true)
    const lukeDocRes = await app.inject({ method: 'GET', url: '/api/portal/doc?source=adk&path=strategy/secret.md', headers: humanHeaders('luke') })
    expect(lukeDocRes.statusCode).toBe(200)

    // 2. alice (NOT member of @strategy) sees base + open groups, strategy is HIDDEN and doc/text return 404
    const aliceRes = await app.inject({ method: 'GET', url: '/api/portal', headers: humanHeaders('alice') })
    expect(aliceRes.statusCode).toBe(200)
    expect(aliceRes.json().units.map((u: any) => u.id)).toEqual(['base', 'business', 'dev', 'marketing-ops'])
    const aliceDocRes = await app.inject({ method: 'GET', url: '/api/portal/doc?source=adk&path=strategy/secret.md', headers: humanHeaders('alice') })
    expect(aliceDocRes.statusCode).toBe(404)
    const aliceTextRes = await app.inject({ method: 'GET', url: '/api/portal/text?source=adk&path=strategy/secret.md', headers: humanHeaders('alice') })
    expect(aliceTextRes.statusCode).toBe(404)

    // 3. Restricted @admin must NOT classify public common/team/index.md as restricted (deploy healthcheck regression)
    fs.mkdirSync(path.join(root, 'docs', 'common', 'team'), { recursive: true })
    fs.mkdirSync(path.join(root, 'docs', 'admin'), { recursive: true })
    fs.writeFileSync(path.join(root, 'docs', 'common', 'team', 'index.md'), '# Team Index')
    fs.writeFileSync(path.join(root, 'docs', 'admin', 'secret.md'), '# Admin Secret')
    await mkGroup({ handle: 'admin', name: '행정', has_docs_box: true, visibility: 'restricted', members: [{ member_id: 'luke', member_kind: 'human' }] })

    const hcRes = await app.inject({ method: 'GET', url: '/api/portal/doc?source=adk&path=common/team/index.md', headers: { host: '127.0.0.1:3242' } })
    expect(hcRes.statusCode).toBe(200)
    const adminSecretDeny = await app.inject({ method: 'GET', url: '/api/portal/doc?source=adk&path=admin/secret.md', headers: { host: '127.0.0.1:3242' } })
    expect(adminSecretDeny.statusCode).toBe(404)
  })
})
