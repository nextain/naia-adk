// F1-B server regression tests: NAIA_TEAM_BILLING_ENFORCE flag and
// preset seed group name 마케팅·운영. PLAN.md v2.3 §3.2 · §5.1.
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from '../server.js'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  delete process.env.NAIA_TEAM_BILLING_ENFORCE
})

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-teams-f1b-'))
  const dbPath = path.join(root, 'data-company', 'messenger', 'messenger.db')
  const app = await createServer({ root, port: 3241, host: '127.0.0.1', messenger: { dbPath } })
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

  const makeHeaders = (accountKey: string, role?: string) => ({
    host: 'localhost:3241',
    'x-naia-proxy-secret': 'fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': accountKey,
    ...(role ? { 'x-ax-role': role } : {}),
  })

  return {
    app,
    dbPath,
    ownerHeaders: makeHeaders('alice-owner'),
    memberHeaders: makeHeaders('bob-member', 'member'),
  }
}

async function createStarterTeamWithTwoSeats(app: any, ownerHeaders: any, memberHeaders: any, slug: string) {
  const created = await app.inject({
    method: 'POST',
    url: '/api/portal/teams',
    headers: ownerHeaders,
    payload: { name: 'F1B Lab', slug, execution_mode: 'local_bridge', preset: 'solo' },
  })
  expect(created.statusCode).toBe(201)

  const inv = await app.inject({
    method: 'POST',
    url: `/api/portal/teams/${slug}/invites`,
    headers: ownerHeaders,
    payload: { role: 'member' },
  })
  expect(inv.statusCode).toBe(201)

  const acc = await app.inject({
    method: 'POST',
    url: `/api/portal/teams/${slug}/invites/accept`,
    headers: memberHeaders,
    payload: { invite_token: inv.json().invite_token },
  })
  expect(acc.statusCode).toBe(200)
  return acc.json()
}

describe('portal-teams F1-B billing enforce flag', () => {
  it('default (unset) preserves grace / 5000 behavior with 2 seats on starter', async () => {
    delete process.env.NAIA_TEAM_BILLING_ENFORCE
    const { app, ownerHeaders, memberHeaders } = await fixture()
    await createStarterTeamWithTwoSeats(app, ownerHeaders, memberHeaders, 'f1b-default')

    const billing = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/f1b-default/billing',
      headers: ownerHeaders,
    })
    expect(billing.statusCode).toBe(200)
    expect(billing.json()).toMatchObject({ monthly_cost: 5000, billing_status: 'grace' })
  })

  it('NAIA_TEAM_BILLING_ENFORCE=0 keeps billing active and monthly_cost 0 with 2+ members', async () => {
    process.env.NAIA_TEAM_BILLING_ENFORCE = '0'
    const { app, ownerHeaders, memberHeaders } = await fixture()
    const accepted = await createStarterTeamWithTwoSeats(app, ownerHeaders, memberHeaders, 'f1b-dev')
    expect(accepted.member.status).toBe('active')

    const billing = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/f1b-dev/billing',
      headers: ownerHeaders,
    })
    expect(billing.statusCode).toBe(200)
    expect(billing.json()).toMatchObject({ monthly_cost: 0, billing_status: 'active' })
  })

  it('NAIA_TEAM_BILLING_ENFORCE=1 matches default grace / 5000 behavior', async () => {
    process.env.NAIA_TEAM_BILLING_ENFORCE = '1'
    const { app, ownerHeaders, memberHeaders } = await fixture()
    await createStarterTeamWithTwoSeats(app, ownerHeaders, memberHeaders, 'f1b-enforced')

    const billing = await app.inject({
      method: 'GET',
      url: '/api/portal/teams/f1b-enforced/billing',
      headers: ownerHeaders,
    })
    expect(billing.statusCode).toBe(200)
    expect(billing.json()).toMatchObject({ monthly_cost: 5000, billing_status: 'grace' })
  })
})

describe('portal-teams F1-B preset seed group name', () => {
  it('seeds the marketing preset group as 마케팅·운영', async () => {
    delete process.env.NAIA_TEAM_BILLING_ENFORCE
    const { app, dbPath, ownerHeaders } = await fixture()
    const created = await app.inject({
      method: 'POST',
      url: '/api/portal/teams',
      headers: ownerHeaders,
      payload: { name: 'Beta Marketing', slug: 'beta-mkt', execution_mode: 'local_bridge', preset: 'marketing' },
    })
    expect(created.statusCode).toBe(201)

    const db = new DatabaseSync(dbPath)
    try {
      const row = db
        .prepare('SELECT name FROM messenger_groups WHERE team_slug = ? AND handle = ?')
        .get('beta-mkt', 'marketing') as { name: string } | undefined
      expect(row?.name).toBe('마케팅·운영')
    } finally {
      db.close()
    }
  })
})
