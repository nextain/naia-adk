import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createServer } from '../src/server.js'
import { runAdkMsgCli, waitForMention, type AdkMsgConfig } from '../src/messenger-cli.js'

process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

async function startFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-cli-'))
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
    messenger: { tokensFile },
  })
  ;(app as any).proxySecret = 'cli-fixture-secret'
  await app.ready()
  const address = await app.listen({ port: 0, host: '127.0.0.1' })
  cleanups.push(async () => {
    await app.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const baseUrl = `${address}/api/portal/messenger`
  const humanHeaders: Record<string, string> = {
    'x-naia-proxy-secret': 'cli-fixture-secret',
    'x-naia-peer': '127.0.0.1',
    'x-naia-local': '1',
    'x-naia-origin-ok': '1',
    'x-naia-gate-verified': '1',
    'x-ax-account-key': 'test-human',
  }

  const coderConfig: AdkMsgConfig = {
    baseUrl,
    token: 'token-coder',
    actor: 'coder',
  }
  const reviewerConfig: AdkMsgConfig = {
    baseUrl,
    token: 'token-reviewer',
    actor: 'reviewer',
  }
  const humanConfig: AdkMsgConfig = {
    baseUrl,
    actor: 'test-human',
    headers: humanHeaders,
  }

  return { app, root, baseUrl, coderConfig, reviewerConfig, humanConfig, humanHeaders }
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

describe('adk-msg CLI end-to-end (real Fastify + SQLite)', () => {
  it('channels: lists accessible channels with agent auth', async () => {
    const { coderConfig } = await startFixture()
    const io = captureIo()
    const code = await runAdkMsgCli(['channels'], { ...io, config: coderConfig })
    expect(code).toBe(0)
    expect(io.getOut()).toContain('업무-요청')
    expect(io.getErr()).toBe('')
  })

  it('post & read: posts from bodyFile with thread_root_id and reads messages back', async () => {
    const { root, coderConfig } = await startFixture()
    const bodyFile1 = path.join(root, 'msg1.txt')
    const bodyFile2 = path.join(root, 'msg2.txt')
    fs.writeFileSync(bodyFile1, '첫 번째 메시지 본문', 'utf8')
    fs.writeFileSync(bodyFile2, '스레드 답글 본문', 'utf8')

    const io1 = captureIo()
    const code1 = await runAdkMsgCli(['post', '업무-요청', '-', bodyFile1], { ...io1, config: coderConfig })
    expect(code1).toBe(0)
    const msg1Id = io1.getOut().trim()
    expect(msg1Id.length).toBeGreaterThan(0)

    const io2 = captureIo()
    const code2 = await runAdkMsgCli(['post', '업무-요청', msg1Id, bodyFile2], { ...io2, config: coderConfig })
    expect(code2).toBe(0)
    const msg2Id = io2.getOut().trim()
    expect(msg2Id).not.toBe(msg1Id)

    const ioRead = captureIo()
    const codeRead = await runAdkMsgCli(['read', '업무-요청', '--limit', '10'], { ...ioRead, config: coderConfig })
    expect(codeRead).toBe(0)
    expect(ioRead.getOut()).toContain('첫 번째 메시지 본문')
    expect(ioRead.getOut()).toContain('스레드 답글 본문')

    // Verify thread_root_id was persisted in real server
    const res = await fetch(`${coderConfig.baseUrl}/channels/${encodeURIComponent('업무-요청')}/messages?limit=10`, {
      headers: { 'x-ax-agent-token': coderConfig.token! },
    })
    const data = (await res.json()) as { messages: Array<{ id: string; thread_root_id?: string | null }> }
    const reply = data.messages.find((m) => m.id === msg2Id)
    expect(reply?.thread_root_id).toBe(msg1Id)
  })

  it('file: uploads attachment via POST /attachments and attaches to message', async () => {
    const { root, coderConfig } = await startFixture()
    const bodyFile = path.join(root, 'file-body.txt')
    const attFile = path.join(root, 'report.txt')
    fs.writeFileSync(bodyFile, '첨부 파일 보고서입니다', 'utf8')
    fs.writeFileSync(attFile, 'attachment-content-123', 'utf8')

    const io = captureIo()
    const code = await runAdkMsgCli(['file', '업무-요청', '-', bodyFile, attFile], { ...io, config: coderConfig })
    expect(code).toBe(0)
    const msgId = io.getOut().trim()
    expect(msgId.length).toBeGreaterThan(0)

    const res = await fetch(`${coderConfig.baseUrl}/channels/${encodeURIComponent('업무-요청')}/messages?limit=10`, {
      headers: { 'x-ax-agent-token': coderConfig.token! },
    })
    const data = (await res.json()) as { messages: Array<{ id: string; attachments: Array<{ name: string }> }> }
    const posted = data.messages.find((m) => m.id === msgId)
    expect(posted?.attachments).toHaveLength(1)
    expect(posted?.attachments[0]?.name).toBe('report.txt')
  })

  it('mentions --unread: lists unread mentions for actor', async () => {
    const { root, coderConfig, reviewerConfig } = await startFixture()
    const bodyFile = path.join(root, 'mention.txt')
    fs.writeFileSync(bodyFile, '@coder 리뷰 확인 부탁합니다', 'utf8')

    const postIo = captureIo()
    expect(await runAdkMsgCli(['post', '업무-요청', '-', bodyFile], { ...postIo, config: reviewerConfig })).toBe(0)

    const menIo = captureIo()
    const code = await runAdkMsgCli(['mentions', '--unread'], { ...menIo, config: coderConfig })
    expect(code).toBe(0)
    expect(menIo.getOut()).toContain('@coder 리뷰 확인 부탁합니다')
  })

  it('wait: returns immediately when unread mention already exists', async () => {
    const { root, coderConfig, reviewerConfig } = await startFixture()
    const bodyFile = path.join(root, 'pre-mention.txt')
    fs.writeFileSync(bodyFile, '@coder 이미 도착한 멘션', 'utf8')
    expect(await runAdkMsgCli(['post', '업무-요청', '-', bodyFile], { ...captureIo(), config: reviewerConfig })).toBe(0)

    const io = captureIo()
    const code = await runAdkMsgCli(['wait', '--timeout-ms', '3000'], { ...io, config: coderConfig })
    expect(code).toBe(0)
    expect(io.getOut()).toContain('[업무-요청]')
    expect(io.getOut()).toContain('@coder 이미 도착한 멘션')
  })

  it('wait: wakes on live SSE @mention event and exits 0 cleanly', async () => {
    const { root, coderConfig, reviewerConfig } = await startFixture()
    const bodyFile = path.join(root, 'live-mention.txt')
    fs.writeFileSync(bodyFile, '@coder 실시간 SSE 깨움 테스트', 'utf8')

    const io = captureIo()
    const waitPromise = runAdkMsgCli(['wait', '--timeout-ms', '5000'], { ...io, config: coderConfig })

    // Wait briefly for SSE stream to connect, then post mention from another client
    await new Promise((r) => setTimeout(r, 200))
    const postCode = await runAdkMsgCli(['post', '업무-요청', '-', bodyFile], { ...captureIo(), config: reviewerConfig })
    expect(postCode).toBe(0)

    const waitCode = await waitPromise
    expect(waitCode).toBe(0)
    expect(io.getOut()).toContain('[업무-요청]')
    expect(io.getOut()).toContain('reviewer:')
    expect(io.getOut()).toContain('@coder 실시간 SSE 깨움 테스트')
  })

  it('wait: exits 0 quietly on timeout without leaking timers/sockets', async () => {
    const { coderConfig } = await startFixture()
    const started = Date.now()
    const hit = await waitForMention(coderConfig, { timeoutMs: 250 })
    expect(hit).toBeNull()
    expect(Date.now() - started).toBeGreaterThanOrEqual(200)
  })

  it('approve: calls POST /approvals/:id and updates approval status', async () => {
    const { root, coderConfig, humanConfig } = await startFixture()
    const formFile = path.join(root, 'approval.txt')
    fs.writeFileSync(
      formFile,
      '1. 제목: [배포] CLI 테스트\n2. 요약: 승인 검증\n3. 문서: https://dashboard.example.com/d/cli-test\n4. 승인 코드\nPLAN-ABC123 STEP-DEF456',
      'utf8',
    )
    const postIo = captureIo()
    expect(await runAdkMsgCli(['post', '업무-요청', '-', formFile], { ...postIo, config: coderConfig })).toBe(0)
    const approvalId = postIo.getOut().trim()

    const approveIo = captureIo()
    const code = await runAdkMsgCli(['approve', approvalId, 'approve', '--code', 'plan-abc123 step-def456', 'LGTM'], { ...approveIo, config: humanConfig })
    expect(code).toBe(0)
    expect(approveIo.getOut()).toContain('approved')
  })

  it('returns non-zero exit code with clean error message on HTTP 401', async () => {
    const { baseUrl } = await startFixture()
    const io = captureIo()
    const code = await runAdkMsgCli(['channels'], {
      ...io,
      config: { baseUrl, token: 'invalid-token', actor: 'coder' },
    })
    expect(code).not.toBe(0)
    expect(io.getErr()).toContain('401')
    expect(io.getErr()).not.toContain('at ')
  })

  it('bin/adk-msg.mjs: forwards subcommand and flags intact from non-repo cwd', async () => {
    const { baseUrl } = await startFixture()
    const adkMsgBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/adk-msg.mjs')
    const env = {
      ...process.env,
      ADK_MESSENGER_URL: baseUrl,
      ADK_MESSENGER_TOKEN: 'token-coder',
      ADK_MESSENGER_ACTOR: 'coder',
    }
    const invoke = (args: string[]) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [adkMsgBin, ...args], { cwd: os.tmpdir(), env })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (b) => { stdout += String(b) })
        child.stderr.on('data', (b) => { stderr += String(b) })
        child.on('close', (status) => resolve({ status, stdout, stderr }))
      })

    const chRes = await invoke(['channels'])
    expect(chRes.status).toBe(0)
    expect(chRes.stderr).toBe('')
    expect(chRes.stdout).toContain('업무-요청')

    const readRes = await invoke(['read', '업무-요청', '--limit', '5'])
    expect(readRes.status).toBe(0)
    expect(readRes.stderr).toBe('')

    const helpRes = await invoke(['--help'])
    expect(helpRes.status).toBe(0)
    expect(helpRes.stdout).toContain('channels')
  })
})
