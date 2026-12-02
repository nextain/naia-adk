import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createServer } from '../src/server.js'
import { runAdkMsgCli, type AdkMsgConfig } from '../src/messenger-cli.js'

process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../..')

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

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

function makeHumanHeaders(accountKey: string): Record<string, string> {
  return {
    'x-naia-proxy-secret': 'pr12-fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': accountKey,
  }
}

async function bootServerOnVolume(volDir: string) {
  const tokensFile = path.join(volDir, 'tokens.json')
  if (!fs.existsSync(tokensFile)) {
    const tokens = {
      'token-coder': 'coder',
      'token-reviewer': 'reviewer',
    }
    fs.writeFileSync(
      tokensFile,
      JSON.stringify(Object.fromEntries(Object.entries(tokens).map(([t, r]) => [hash(t), r]))),
    )
  }
  const dbPath = path.join(volDir, 'messenger.db')
  const app = await createServer({
    root: volDir,
    port: 0,
    host: '127.0.0.1',
    messenger: { dbPath, tokensFile },
  })
  ;(app as any).proxySecret = 'pr12-fixture-secret'
  await app.ready()
  const address = await app.listen({ port: 0, host: '127.0.0.1' })
  const baseUrl = `${address}/api/portal/messenger`
  const coderConfig: AdkMsgConfig = {
    baseUrl,
    token: 'token-coder',
    actor: 'coder',
  }
  return { app, address, baseUrl, coderConfig }
}

describe('PR-12: persistence E2E, migrate skipped counter, and container packaging contract', () => {
  it('1. adk-msg migrate reports imported=2 skipped=0 on 1st run and imported=0 skipped=2 on 2nd run', async () => {
    const volDir = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-pr12-mig-'))
    const { app, baseUrl, coderConfig } = await bootServerOnVolume(volDir)
    cleanups.push(async () => {
      await app.close()
      fs.rmSync(volDir, { recursive: true, force: true })
    })

    const dumpPath = path.join(volDir, 'discord-dump.json')
    const dump = [
      {
        id: '9001',
        author: { username: 'alice' },
        content: 'Migration root message',
        timestamp: '2026-12-01T01:00:00.000Z',
      },
      {
        id: '9002',
        author: { username: 'bob' },
        content: 'Migration reply message',
        timestamp: '2026-12-01T01:05:00.000Z',
        message_reference: { message_id: '9001' },
      },
    ]
    fs.writeFileSync(dumpPath, JSON.stringify(dump), 'utf8')

    // 1st run: 2 imported, 0 skipped
    const io1 = captureIo()
    const code1 = await runAdkMsgCli(['migrate', '업무-요청', dumpPath], { ...io1, config: coderConfig })
    expect(code1).toBe(0)
    expect(io1.getErr()).toBe('')
    expect(io1.getOut()).toContain('imported=2')
    expect(io1.getOut()).toContain('skipped=0')

    // 2nd run: 0 imported, 2 skipped, and DB row count unchanged
    const io2 = captureIo()
    const code2 = await runAdkMsgCli(['migrate', '업무-요청', dumpPath], { ...io2, config: coderConfig })
    expect(code2).toBe(0)
    expect(io2.getErr()).toBe('')
    expect(io2.getOut()).toContain('imported=0')
    expect(io2.getOut()).toContain('skipped=2')

    const listRes = await fetch(`${baseUrl}/channels/${encodeURIComponent('업무-요청')}/messages?limit=50`, {
      headers: { 'x-ax-agent-token': 'token-coder' },
    })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { messages: Array<{ id: string }> }
    expect(listBody.messages).toHaveLength(2)
  })

  it('2. server restart volume persistence E2E: all state survives full app1.close() -> app2 boot on same volume', async () => {
    const tmpVolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-pr12-vol-'))
    let activeApp: { close: () => Promise<void> } | null = null
    cleanups.push(async () => {
      if (activeApp) await activeApp.close()
      fs.rmSync(tmpVolDir, { recursive: true, force: true })
    })

    const aliceHeaders = makeHumanHeaders('alice')
    const bobHeaders = makeHumanHeaders('bob')

    // --- Instance #1 ---
    const inst1 = await bootServerOnVolume(tmpVolDir)
    activeApp = inst1.app

    // (1) Create private channel + invite bob & coder
    const chRes = await fetch(`${inst1.baseUrl}/channels`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'secret-ops', visibility: 'private' }),
    })
    expect(chRes.status).toBe(201)
    const privateCh = (await chRes.json()) as { id: string; name: string; visibility: string }
    expect(privateCh.visibility).toBe('private')

    for (const member of [
      { memberId: 'bob', memberKind: 'human' },
      { memberId: 'coder', memberKind: 'agent' },
    ]) {
      const invRes = await fetch(`${inst1.baseUrl}/channels/${encodeURIComponent(privateCh.id)}/members`, {
        method: 'POST',
        headers: { ...aliceHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(member),
      })
      expect(invRes.status).toBe(201)
    }

    // (2) Create 1:1 DM between alice and bob + send DM message
    const dmRes = await fetch(`${inst1.baseUrl}/dms`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ peerId: 'bob', peerKind: 'human' }),
    })
    expect(dmRes.status).toBe(201)
    const dmCh = (await dmRes.json()) as { id: string }
    const dmMsgRes = await fetch(`${inst1.baseUrl}/channels/${encodeURIComponent(dmCh.id)}/messages`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'Private DM before restart' }),
    })
    expect(dmMsgRes.status).toBe(200)

    // (3) Post root message, upload binary attachment, and post threaded reply with @coder mention
    const rootMsgRes = await fetch(`${inst1.baseUrl}/channels/${encodeURIComponent(privateCh.id)}/messages`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'Root message v1' }),
    })
    expect(rootMsgRes.status).toBe(200)
    const rootMsg = (await rootMsgRes.json()) as { id: string }

    // Upload real PNG binary attachment
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    ])
    const boundary = '----pr12boundary1234'
    const multipartBody = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="pixel.png"\r\nContent-Type: image/png\r\n\r\n`,
        'utf8',
      ),
      pngBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
    ])
    const upRes = await fetch(`${inst1.baseUrl}/attachments`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: multipartBody,
    })
    expect(upRes.status).toBe(200)
    const uploadedAtt = (await upRes.json()) as { id: string; name: string }

    const replyRes = await fetch(`${inst1.baseUrl}/channels/${encodeURIComponent(privateCh.id)}/messages`, {
      method: 'POST',
      headers: { ...aliceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        body: 'Hey @coder please review attached pixel.png',
        thread_root_id: rootMsg.id,
        attachment_ids: [uploadedAtt.id],
      }),
    })
    expect(replyRes.status).toBe(200)
    const replyMsg = (await replyRes.json()) as { id: string }

    // (4) Edit root message + pin it
    const editRes = await fetch(
      `${inst1.baseUrl}/messages/${encodeURIComponent(rootMsg.id)}`,
      {
        method: 'PATCH',
        headers: { ...aliceHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'Root message v2 (edited)' }),
      },
    )
    expect(editRes.status).toBe(200)

    const pinRes = await fetch(
      `${inst1.baseUrl}/channels/${encodeURIComponent(privateCh.id)}/pins/${encodeURIComponent(rootMsg.id)}`,
      {
        method: 'POST',
        headers: aliceHeaders,
      },
    )
    expect(pinRes.status).toBe(200)

    // (5) Register Web Push subscription for bob
    const pushRes = await fetch(`${inst1.baseUrl}/push/subscriptions`, {
      method: 'POST',
      headers: { ...bobHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://push.example.com/sub/bob-device-1',
        keys: { p256dh: 'bob-p256dh-key-data', auth: 'bob-auth-key-data' },
        deviceLabel: 'Bob Phone',
      }),
    })
    expect(pushRes.status).toBe(201)

    // (6) Run Discord dump migration via adk-msg CLI
    const dumpPath = path.join(tmpVolDir, 'migrate-dump.json')
    fs.writeFileSync(
      dumpPath,
      JSON.stringify([
        {
          id: '7001',
          author: { username: 'legacy-user' },
          content: 'Migrated from Discord before restart',
          timestamp: '2026-12-01T00:00:00.000Z',
        },
      ]),
      'utf8',
    )
    const migIo1 = captureIo()
    const migCode1 = await runAdkMsgCli(['migrate', '업무-요청', dumpPath], {
      ...migIo1,
      config: inst1.coderConfig,
    })
    expect(migCode1).toBe(0)
    expect(migIo1.getOut()).toContain('imported=1')
    expect(migIo1.getOut()).toContain('skipped=0')

    // --- Completely shut down Instance #1 ---
    await inst1.app.close()
    activeApp = null

    // --- Boot Instance #2 on the exact same persistent volume ---
    const inst2 = await bootServerOnVolume(tmpVolDir)
    activeApp = inst2.app

    // Verify (1) private channel & members restored
    const bobChRes = await fetch(`${inst2.baseUrl}/channels`, { headers: bobHeaders })
    expect(bobChRes.status).toBe(200)
    const bobChannels = (await bobChRes.json()) as Array<{ id: string; name: string; visibility: string }>
    expect(bobChannels.some((c) => c.id === privateCh.id && c.visibility === 'private')).toBe(true)

    const membersRes = await fetch(`${inst2.baseUrl}/channels/${encodeURIComponent(privateCh.id)}/members`, {
      headers: bobHeaders,
    })
    expect(membersRes.status).toBe(200)
    const membersBody = (await membersRes.json()) as { members: Array<{ memberId?: string; member_id?: string }> }
    const memberIds = membersBody.members.map((m) => m.memberId ?? m.member_id)
    expect(memberIds).toContain('bob')
    expect(memberIds).toContain('coder')

    // Verify (2) 1:1 DM restored
    const dmAfterRes = await fetch(`${inst2.baseUrl}/channels/${encodeURIComponent(dmCh.id)}/messages?limit=10`, {
      headers: bobHeaders,
    })
    expect(dmAfterRes.status).toBe(200)
    const dmAfterBody = (await dmAfterRes.json()) as { messages: Array<{ body: string }> }
    expect(dmAfterBody.messages.some((m) => m.body === 'Private DM before restart')).toBe(true)

    // Verify (3) edited message + threaded reply restored
    const msgsAfterRes = await fetch(
      `${inst2.baseUrl}/channels/${encodeURIComponent(privateCh.id)}/messages?limit=20`,
      { headers: bobHeaders },
    )
    expect(msgsAfterRes.status).toBe(200)
    const msgsAfterBody = (await msgsAfterRes.json()) as {
      messages: Array<{ id: string; body: string; edited_at?: number | null; thread_root_id?: string | null }>
    }
    const restoredRoot = msgsAfterBody.messages.find((m) => m.id === rootMsg.id)
    expect(restoredRoot?.body).toBe('Root message v2 (edited)')
    expect(restoredRoot?.edited_at).toBeTruthy()
    const restoredReply = msgsAfterBody.messages.find((m) => m.id === replyMsg.id)
    expect(restoredReply?.thread_root_id).toBe(rootMsg.id)

    // Verify attachment binary bytes match byte-for-byte
    const attDlRes = await fetch(`${inst2.baseUrl}/attachments/${encodeURIComponent(uploadedAtt.id)}`, {
      headers: bobHeaders,
    })
    expect(attDlRes.status).toBe(200)
    const downloadedBytes = Buffer.from(await attDlRes.arrayBuffer())
    expect(Buffer.compare(downloadedBytes, pngBytes)).toBe(0)

    // Verify @coder mention inbox restored
    const mentionsRes = await fetch(`${inst2.baseUrl}/mentions`, {
      headers: { 'x-ax-agent-token': 'token-coder' },
    })
    expect(mentionsRes.status).toBe(200)
    const mentionsBody = (await mentionsRes.json()) as { mentions: Array<{ message_id: string }> }
    expect(mentionsBody.mentions.some((m) => m.message_id === replyMsg.id)).toBe(true)

    // Verify (4) pinned message restored
    const pinsRes = await fetch(`${inst2.baseUrl}/channels/${encodeURIComponent(privateCh.id)}/pins`, {
      headers: bobHeaders,
    })
    expect(pinsRes.status).toBe(200)
    const pinsBody = (await pinsRes.json()) as { pins: Array<{ message_id?: string; id?: string }> }
    expect(pinsBody.pins.some((p) => (p.message_id ?? p.id) === rootMsg.id)).toBe(true)

    // Verify (5) Web Push subscription restored
    const pushAfterRes = await fetch(`${inst2.baseUrl}/push/subscriptions`, { headers: bobHeaders })
    expect(pushAfterRes.status).toBe(200)
    const pushAfterBody = (await pushAfterRes.json()) as {
      subscriptions: Array<{ endpoint: string; deviceLabel?: string | null; device_label?: string | null }>
    }
    expect(
      pushAfterBody.subscriptions.some(
        (s) =>
          s.endpoint === 'https://push.example.com/sub/bob-device-1' &&
          (s.deviceLabel ?? s.device_label) === 'Bob Phone',
      ),
    ).toBe(true)

    // Verify (6) migrated Discord message restored + 2nd migrate run skips it
    const migAfterRes = await fetch(
      `${inst2.baseUrl}/channels/${encodeURIComponent('업무-요청')}/messages?limit=20`,
      { headers: { 'x-ax-agent-token': 'token-coder' } },
    )
    expect(migAfterRes.status).toBe(200)
    const migAfterBody = (await migAfterRes.json()) as { messages: Array<{ body: string }> }
    expect(migAfterBody.messages.some((m) => m.body.includes('Migrated from Discord before restart'))).toBe(true)

    const migIo2 = captureIo()
    const migCode2 = await runAdkMsgCli(['migrate', '업무-요청', dumpPath], {
      ...migIo2,
      config: inst2.coderConfig,
    })
    expect(migCode2).toBe(0)
    expect(migIo2.getOut()).toContain('imported=0')
    expect(migIo2.getOut()).toContain('skipped=1')
  })

  it('3. container packaging contract: Dockerfile, docker-compose.yml, README.md exist and meet security/ops rules', () => {
    const deployDir = path.join(repoRoot, 'deploy/messenger')
    const dockerfilePath = path.join(deployDir, 'Dockerfile')
    const composePath = path.join(deployDir, 'docker-compose.yml')
    const readmePath = path.join(deployDir, 'README.md')

    expect(fs.existsSync(dockerfilePath)).toBe(true)
    expect(fs.existsSync(composePath)).toBe(true)
    expect(fs.existsSync(readmePath)).toBe(true)

    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8')
    const compose = fs.readFileSync(composePath, 'utf8')
    const readme = fs.readFileSync(readmePath, 'utf8')

    // Dockerfile: non-root USER, /data volume, HEALTHCHECK, no hardcoded secrets
    expect(dockerfile).toMatch(/^\s*USER\s+(?!root\b)\S+/m)
    expect(dockerfile).toMatch(/VOLUME\s+.*\/data/i)
    expect(dockerfile).toMatch(/^\s*HEALTHCHECK\s+/m)
    expect(dockerfile).not.toMatch(/(?:TOKEN|SECRET|PASSWORD|API_KEY)\s*=\s*["']?[A-Za-z0-9_\-]{12,}/i)

    // docker-compose.yml: /data mount, restart: unless-stopped, ${...} env injection, healthcheck, no hardcoded secrets
    expect(compose).toContain(':/data')
    expect(compose).toContain('restart: unless-stopped')
    expect(compose).toMatch(/\$\{[A-Z0-9_]+/)
    expect(compose).toMatch(/healthcheck:/i)
    expect(compose).not.toMatch(/(?:TOKEN|SECRET|PASSWORD|API_KEY)\s*[:=]\s*["']?[A-Za-z0-9_\-]{12,}/i)

    // README.md: dc.mjs -> adk-msg 1:1 table, docker compose up, volume backup/restore
    expect(readme).toContain('dc.mjs')
    expect(readme).toContain('adk-msg')
    expect(readme).toContain('docker compose up')
    expect(readme).toMatch(/백업|backup/i)
    expect(readme).toMatch(/복원|restore/i)
  })
})
