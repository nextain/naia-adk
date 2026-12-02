import type { MessengerAuthor, MessengerStore } from './messenger-store.js'

export interface DiscordAttachment {
  filename?: string
  url: string
}

export interface DiscordMessage {
  id: string
  author?: {
    id?: string
    username?: string
  }
  content?: string
  timestamp?: string
  message_reference?: {
    message_id?: string
  } | null
  attachments?: DiscordAttachment[]
}

export interface DiscordMigrationResult {
  imported: number
  skipped: number
  total: number
  idMap: Record<string, string>
}

export interface DiscordMigrationOptions {
  defaultAuthor?: MessengerAuthor
}

export function sortDiscordMessages(messages: DiscordMessage[]): DiscordMessage[] {
  return [...messages].sort((a, b) => {
    const ta = a.timestamp ? Date.parse(a.timestamp) : Number.NaN
    const tb = b.timestamp ? Date.parse(b.timestamp) : Number.NaN
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return ta - tb
    }
    return String(a.id).localeCompare(String(b.id))
  })
}

export function formatDiscordMessageBody(msg: DiscordMessage): string {
  const parts: string[] = []
  const content = typeof msg.content === 'string' ? msg.content.trim() : ''
  if (content) {
    parts.push(content)
  }
  if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
    const links: string[] = []
    for (const att of msg.attachments) {
      if (!att || typeof att.url !== 'string' || !att.url.trim()) continue
      const url = att.url.trim()
      const label = (typeof att.filename === 'string' && att.filename.trim()) ? att.filename.trim() : url
      links.push(`[${label}](${url})`)
    }
    if (links.length > 0) {
      parts.push(links.join('\n'))
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : '[empty message]'
}

function normalizeDiscordAuthor(msg: DiscordMessage, fallback?: MessengerAuthor): MessengerAuthor {
  const raw = msg.author?.username?.trim()
  if (raw && raw.length > 0) {
    return { id: raw.slice(0, 64), kind: fallback?.kind ?? 'human' }
  }
  return fallback ?? { id: 'discord-import', kind: 'human' }
}

export function importDiscordMessages(
  store: MessengerStore,
  channelId: string,
  discordMessages: DiscordMessage[],
  opts?: DiscordMigrationOptions,
): DiscordMigrationResult {
  const sorted = sortDiscordMessages(discordMessages)
  const idMap: Record<string, string> = {}
  const threadRootMap = new Map<string, string>()
  let imported = 0
  let skipped = 0

  for (const msg of sorted) {
    const discordId = String(msg.id ?? '').trim()
    if (!discordId) continue
    const txnId = `discord:${discordId}`
    const author = normalizeDiscordAuthor(msg, opts?.defaultAuthor)
    const body = formatDiscordMessageBody(msg)

    const refId = msg.message_reference?.message_id ? String(msg.message_reference.message_id).trim() : ''
    const mappedThreadRootId = refId ? (threadRootMap.get(refId) ?? idMap[refId]) : undefined

    const { message, existed } = store.createMessageWithStatus(
      channelId,
      author,
      body,
      undefined,
      false,
      {
        txnId,
        threadRootId: mappedThreadRootId,
      },
    )

    idMap[discordId] = message.id
    threadRootMap.set(discordId, message.thread_root_id ?? message.id)

    if (existed) {
      skipped += 1
    } else {
      imported += 1
    }
  }

  return {
    imported,
    skipped,
    total: sorted.length,
    idMap,
  }
}
