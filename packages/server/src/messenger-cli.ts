import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  formatDiscordMessageBody,
  sortDiscordMessages,
  type DiscordMessage,
} from './messenger-migrate.js'

export interface AdkMsgConfig {
  baseUrl: string
  token?: string
  actor?: string
  headers?: Record<string, string>
  fetchImpl?: typeof fetch
}

export interface AdkMsgIo {
  stdout: (chunk: string) => void
  stderr: (chunk: string) => void
  config?: AdkMsgConfig
  env?: NodeJS.ProcessEnv
}

export interface MentionEvent {
  channelId: string
  messageId: string
  author: string
  body: string
}

export class AdkMsgError extends Error {
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.name = 'AdkMsgError'
    this.status = status
  }
}

export function resolveConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AdkMsgConfig {
  const baseUrl = (env.ADK_MESSENGER_URL || 'http://127.0.0.1:3241/api/portal/messenger').replace(/\/+$/, '')
  const token = env.ADK_MESSENGER_TOKEN?.trim() || undefined
  const actor = env.ADK_MESSENGER_ACTOR?.trim() || undefined
  return { baseUrl, token, actor }
}

function getFetch(config: AdkMsgConfig): typeof fetch {
  return config.fetchImpl ?? globalThis.fetch
}

function normalizedBaseUrl(config: AdkMsgConfig): string {
  return config.baseUrl.replace(/\/+$/, '')
}

function buildHeaders(config: AdkMsgConfig, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(config.headers ?? {}) }
  if (config.token) {
    headers['x-ax-agent-token'] = config.token
  }
  if (extra) {
    Object.assign(headers, extra)
  }
  return headers
}

async function apiJsonWithHeaders<T>(
  config: AdkMsgConfig,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<{ data: T; headers: Headers }> {
  const fetchFn = getFetch(config)
  const headers = buildHeaders(config, body !== undefined ? { 'content-type': 'application/json' } : undefined)
  const res = await fetchFn(`${normalizedBaseUrl(config)}${routePath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) {
    let detail = res.statusText || 'Request failed'
    try {
      const text = await res.text()
      if (text) {
        try {
          const parsed = JSON.parse(text) as { error?: string; message?: string }
          detail = parsed.error || parsed.message || text
        } catch {
          detail = text
        }
      }
    } catch {
      // ignore body read error
    }
    throw new AdkMsgError(`HTTP ${res.status}: ${detail}`, res.status)
  }
  return { data: (await res.json()) as T, headers: res.headers }
}

async function apiJson<T>(
  config: AdkMsgConfig,
  method: string,
  routePath: string,
  body?: unknown,
): Promise<T> {
  const { data } = await apiJsonWithHeaders<T>(config, method, routePath, body)
  return data
}

async function uploadAttachment(config: AdkMsgConfig, filePath: string): Promise<{ id: string; name: string }> {
  const data = fs.readFileSync(filePath)
  const filename = path.basename(filePath).replace(/["\r\n]/g, '_')
  const boundary = `----adkmsg${crypto.randomBytes(8).toString('hex')}`
  const headerPart = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    'utf8',
  )
  const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  const payload = Buffer.concat([headerPart, data, footerPart])

  const fetchFn = getFetch(config)
  const res = await fetchFn(`${normalizedBaseUrl(config)}/attachments`, {
    method: 'POST',
    headers: buildHeaders(config, { 'content-type': `multipart/form-data; boundary=${boundary}` }),
    body: payload,
  })
  if (!res.ok) {
    let detail = res.statusText || 'Upload failed'
    try {
      const parsed = (await res.json()) as { error?: string; message?: string }
      detail = parsed.error || parsed.message || detail
    } catch {
      // ignore
    }
    throw new AdkMsgError(`HTTP ${res.status}: ${detail}`, res.status)
  }
  return (await res.json()) as { id: string; name: string }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function isMentionForActor(
  message: { body?: string; author_id?: string; mentions?: unknown },
  actor?: string,
): boolean {
  if (!actor) return false
  if (Array.isArray(message.mentions)) {
    for (const m of message.mentions) {
      if (m === actor) return true
      if (m && typeof m === 'object' && (m as any).id === actor) return true
    }
  }
  if (typeof message.body === 'string') {
    const re = new RegExp(`(^|[\\s(])@${escapeRegExp(actor)}(?=$|[\\s,.:;!?\\)\\]])`)
    if (re.test(message.body)) return true
  }
  return false
}

export function formatMentionLine(m: MentionEvent): string {
  return `[${m.channelId}] ${m.messageId} ${m.author}: ${m.body}`
}

export async function waitForMention(
  config: AdkMsgConfig,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<MentionEvent | null> {
  const timeoutMs = opts.timeoutMs ?? 60_000

  // 1. Check unread mentions first
  const unreadRes = await apiJson<{
    mentions?: Array<{ message_id: string; channel_id: string; author?: string; author_id?: string; body: string }>
  }>(config, 'GET', '/mentions?unreadOnly=true')
  const firstUnread = unreadRes.mentions?.[0]
  if (firstUnread) {
    return {
      channelId: firstUnread.channel_id,
      messageId: firstUnread.message_id,
      author: firstUnread.author ?? firstUnread.author_id ?? 'unknown',
      body: firstUnread.body,
    }
  }

  // 2. Connect to SSE /stream with AbortController
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()
  if (opts.signal) {
    if (opts.signal.aborted) return null
    opts.signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined

  try {
    const fetchFn = getFetch(config)
    const res = await fetchFn(`${normalizedBaseUrl(config)}/stream`, {
      method: 'GET',
      headers: buildHeaders(config, { accept: 'text/event-stream' }),
      signal: controller.signal,
    })
    if (!res.ok) {
      throw new AdkMsgError(`HTTP ${res.status}: SSE stream failed`, res.status)
    }
    if (!res.body) return null

    reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    for (;;) {
      const { value, done } = await reader.read()
      if (done) return null
      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split(/\r?\n\r?\n/)
      buffer = blocks.pop() ?? ''

      for (const block of blocks) {
        let eventType = 'message'
        const dataLines: string[] = []
        for (const rawLine of block.split(/\r?\n/)) {
          if (!rawLine || rawLine.startsWith(':')) continue
          if (rawLine.startsWith('event:')) {
            eventType = rawLine.slice(6).trim()
          } else if (rawLine.startsWith('data:')) {
            dataLines.push(rawLine.slice(5).trimStart())
          }
        }
        if (eventType !== 'message' || dataLines.length === 0) continue
        let parsed: any
        try {
          parsed = JSON.parse(dataLines.join('\n'))
        } catch {
          continue
        }
        if (parsed && isMentionForActor(parsed, config.actor)) {
          return {
            channelId: String(parsed.channel_id ?? ''),
            messageId: String(parsed.id ?? ''),
            author: String(parsed.author_id ?? 'unknown'),
            body: String(parsed.body ?? ''),
          }
        }
      }
    }
  } catch (err: any) {
    if (controller.signal.aborted || err?.name === 'AbortError') {
      return null
    }
    throw err
  } finally {
    clearTimeout(timer)
    if (opts.signal) {
      opts.signal.removeEventListener('abort', onExternalAbort)
    }
    controller.abort()
    if (reader) {
      await reader.cancel().catch(() => undefined)
    }
  }
}

function readFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  if (idx === -1 || idx + 1 >= args.length) return undefined
  return args[idx + 1]
}

export async function runAdkMsgCli(argv: string[], io: AdkMsgIo): Promise<number> {
  const config = io.config ?? resolveConfigFromEnv(io.env)
  const [cmd, ...rest] = argv

  if (!cmd || cmd === '-h' || cmd === '--help') {
    io.stdout(
      [
        'Usage: adk-msg <command> [args]',
        'Commands:',
        '  channels',
        '  post <channelId> <replyMsgId|-> <bodyFile>',
        '  read <channelId> [--limit N]',
        '  file <channelId> <replyMsgId|-> <bodyFile> <att1> [att2...]',
        '  mentions [--unread]',
        '  wait [--timeout-ms N]',
        '  approve <approvalId> <approve|reject> [--code <approvalCode>] [note]   (approve requires --code)',
        '  migrate <channelId> <dumpJsonPath>',
      ].join('\n') + '\n',
    )
    return 0
  }

  try {
    switch (cmd) {
      case 'channels': {
        const channels = await apiJson<Array<{ id: string; name?: string; kind?: string; unread?: number }>>(
          config,
          'GET',
          '/channels',
        )
        for (const ch of channels) {
          const unread = ch.unread ? ` (unread:${ch.unread})` : ''
          io.stdout(`${ch.id}\t${ch.kind ?? 'channel'}\t${ch.name ?? ch.id}${unread}\n`)
        }
        return 0
      }

      case 'post': {
        const [channelId, replyMsgId, bodyFile] = rest
        if (!channelId || !replyMsgId || !bodyFile) {
          throw new AdkMsgError('Usage: adk-msg post <channelId> <replyMsgId|-> <bodyFile>')
        }
        const body = fs.readFileSync(bodyFile, 'utf8')
        const payload: Record<string, unknown> = {
          body,
          txn_id: `cli-${crypto.randomUUID().slice(0, 12)}`,
        }
        if (replyMsgId !== '-') {
          payload.thread_root_id = replyMsgId
        }
        const msg = await apiJson<{ id: string }>(
          config,
          'POST',
          `/channels/${encodeURIComponent(channelId)}/messages`,
          payload,
        )
        io.stdout(`${msg.id}\n`)
        return 0
      }

      case 'read': {
        const channelId = rest[0]
        if (!channelId) {
          throw new AdkMsgError('Usage: adk-msg read <channelId> [--limit N]')
        }
        const limitRaw = readFlagValue(rest, '--limit')
        const query = limitRaw ? `?limit=${encodeURIComponent(limitRaw)}` : ''
        const res = await apiJson<{
          messages: Array<{ id: string; author_id: string; body: string; created_at?: string }>
        }>(config, 'GET', `/channels/${encodeURIComponent(channelId)}/messages${query}`)
        for (const m of res.messages) {
          io.stdout(`[${channelId}] ${m.id} ${m.author_id}: ${m.body}\n`)
        }
        return 0
      }

      case 'file': {
        const [channelId, replyMsgId, bodyFile, ...attachments] = rest
        if (!channelId || !replyMsgId || !bodyFile || attachments.length === 0) {
          throw new AdkMsgError('Usage: adk-msg file <channelId> <replyMsgId|-> <bodyFile> <att1> [att2...]')
        }
        const body = fs.readFileSync(bodyFile, 'utf8')
        const attachmentIds: string[] = []
        for (const attPath of attachments) {
          const uploaded = await uploadAttachment(config, attPath)
          attachmentIds.push(uploaded.id)
        }
        const payload: Record<string, unknown> = {
          body,
          txn_id: `cli-${crypto.randomUUID().slice(0, 12)}`,
          attachment_ids: attachmentIds,
        }
        if (replyMsgId !== '-') {
          payload.thread_root_id = replyMsgId
        }
        const msg = await apiJson<{ id: string }>(
          config,
          'POST',
          `/channels/${encodeURIComponent(channelId)}/messages`,
          payload,
        )
        io.stdout(`${msg.id}\n`)
        return 0
      }

      case 'mentions': {
        const unreadOnly = rest.includes('--unread')
        const query = unreadOnly ? '?unreadOnly=true' : ''
        const res = await apiJson<{
          mentions: Array<{ message_id: string; channel_id: string; author?: string; author_id?: string; body: string }>
        }>(config, 'GET', `/mentions${query}`)
        for (const m of res.mentions) {
          io.stdout(
            formatMentionLine({
              channelId: m.channel_id,
              messageId: m.message_id,
              author: m.author ?? m.author_id ?? 'unknown',
              body: m.body,
            }) + '\n',
          )
        }
        return 0
      }

      case 'wait': {
        const timeoutRaw = readFlagValue(rest, '--timeout-ms')
        const timeoutMs = timeoutRaw !== undefined ? Number(timeoutRaw) : 60_000
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
          throw new AdkMsgError('Invalid --timeout-ms value')
        }
        const hit = await waitForMention(config, { timeoutMs })
        if (hit) {
          io.stdout(formatMentionLine(hit) + '\n')
        }
        return 0
      }

      case 'approve': {
        const [approvalId, decision, ...restParts] = rest
        if (!approvalId || (decision !== 'approve' && decision !== 'reject')) {
          throw new AdkMsgError('Usage: adk-msg approve <approvalId> <approve|reject> [--code <approvalCode>] [note]')
        }
        // 승인(approve)은 서버가 승인 코드를 요구한다: --code "PLAN-... STEP-..."
        const noteParts = [...restParts]
        let approvalCode: string | undefined
        const codeAt = noteParts.indexOf('--code')
        if (codeAt >= 0) {
          approvalCode = noteParts[codeAt + 1]
          if (!approvalCode) throw new AdkMsgError('--code requires a value')
          noteParts.splice(codeAt, 2)
        }
        const note = noteParts.length > 0 ? noteParts.join(' ') : undefined
        const payload: Record<string, unknown> = { decision }
        if (note) payload.note = note
        if (approvalCode) payload.code = approvalCode
        const res = await apiJson<{ id: string; approval?: { status?: string } }>(
          config,
          'POST',
          `/approvals/${encodeURIComponent(approvalId)}`,
          payload,
        )
        io.stdout(`${res.id}\t${res.approval?.status ?? decision}\n`)
        return 0
      }

      case 'migrate': {
        const [channelId, dumpJsonPath] = rest
        if (!channelId || !dumpJsonPath) {
          throw new AdkMsgError('Usage: adk-msg migrate <channelId> <dumpJsonPath>')
        }
        const raw = fs.readFileSync(dumpJsonPath, 'utf8')
        const parsed = JSON.parse(raw) as unknown
        if (!Array.isArray(parsed)) {
          throw new AdkMsgError('Discord dump JSON must be an array of messages')
        }
        const sorted = sortDiscordMessages(parsed as DiscordMessage[])
        const idMap = new Map<string, string>()
        const threadRootMap = new Map<string, string>()
        let imported = 0
        let skipped = 0
        for (const msg of sorted) {
          const discordId = String(msg.id ?? '').trim()
          if (!discordId) continue
          const body = formatDiscordMessageBody(msg)
          const refId = msg.message_reference?.message_id
            ? String(msg.message_reference.message_id).trim()
            : ''
          const mappedThreadRootId = refId ? (threadRootMap.get(refId) ?? idMap.get(refId)) : undefined
          const payload: Record<string, unknown> = {
            body,
            txn_id: `discord:${discordId}`,
          }
          if (mappedThreadRootId) {
            payload.thread_root_id = mappedThreadRootId
          }
          const { data: created, headers: resHeaders } = await apiJsonWithHeaders<{
            id: string
            thread_root_id?: string | null
          }>(
            config,
            'POST',
            `/channels/${encodeURIComponent(channelId)}/messages`,
            payload,
          )
          idMap.set(discordId, created.id)
          threadRootMap.set(discordId, created.thread_root_id ?? created.id)
          if (resHeaders.get('x-messenger-existed') === '1') {
            skipped += 1
          } else {
            imported += 1
          }
        }
        io.stdout(`migrated channel=${channelId} imported=${imported} skipped=${skipped}\n`)
        return 0
      }

      default:
        throw new AdkMsgError(`Unknown command: ${cmd}`)
    }
  } catch (err: any) {
    const message = err instanceof Error ? err.message : String(err)
    io.stderr(`adk-msg error: ${message}\n`)
    return 1
  }
}
