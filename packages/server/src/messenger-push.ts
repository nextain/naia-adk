import crypto from 'node:crypto'
import * as webpush from 'web-push'
import type { MessengerMessage, MessengerStore, PushSubscriptionRaw } from './messenger-store.js'

export const DEFAULT_VAPID_SUBJECT = 'mailto:noreply@localhost'
export const MAX_PUSH_BODY_LENGTH = 140

// Web Push collapse key TTL: one day. While the device is offline the push
// service holds queued pushes at most this long (ax-pwa-notify-collapse-20261211).
export const MESSENGER_PUSH_TTL_SECONDS = 86400

// Stable per-subscription collapse topic: every push to the same subscription
// shares one topic so the push service keeps only the last queued payload
// instead of stacking one per message. Derived from the endpoint (sha256,
// base64url, truncated) to stay within the Web Push rule: max 32 chars from
// the URL-safe base64 alphabet [A-Za-z0-9-_].
export function resolvePushTopicForSubscription(endpoint: string): string {
  const digest = crypto.createHash('sha256').update(String(endpoint ?? ''), 'utf8').digest('base64')
  const urlSafe = digest.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `ax-${urlSafe.slice(0, 20)}`
}

export interface VapidConfig {
  publicKey: string
  privateKey: string
  subject: string
}

export interface WebPushPayload {
  title: string
  body: string
  url: string
  channel_id: string
  message_id: string
}

export interface PushSendOptions {
  topic?: string
  TTL?: number
}

export interface PushSender {
  sendNotification(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string,
    options?: PushSendOptions,
  ): Promise<void>
}

export interface MessengerPushLogger {
  warn(obj: Record<string, unknown>, msg: string): void
}

export interface MessengerPushOptions {
  env?: NodeJS.ProcessEnv
  publicKey?: string
  privateKey?: string
  subject?: string
  sender?: PushSender
  logger?: MessengerPushLogger
}

export function resolveVapidPublicKey(
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): string | null {
  const raw = override !== undefined ? override : env.NAIA_PUSH_VAPID_PUBLIC_KEY
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  return trimmed ? trimmed : null
}

export function resolveVapidConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: { publicKey?: string; privateKey?: string; subject?: string },
): VapidConfig | null {
  const publicKey = resolveVapidPublicKey(env, overrides?.publicKey)
  const rawPrivate = overrides?.privateKey !== undefined ? overrides.privateKey : env.NAIA_PUSH_VAPID_PRIVATE_KEY
  const privateKey = typeof rawPrivate === 'string' ? rawPrivate.trim() : ''
  if (!publicKey || !privateKey) return null
  const rawSubject = overrides?.subject !== undefined ? overrides.subject : env.NAIA_PUSH_VAPID_SUBJECT
  const subject = typeof rawSubject === 'string' && rawSubject.trim() ? rawSubject.trim() : DEFAULT_VAPID_SUBJECT
  return { publicKey, privateKey, subject }
}

export function summarizePushBody(body: string, maxLength: number = MAX_PUSH_BODY_LENGTH): string {
  const normalized = String(body ?? '').replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`
}

export function buildWebPushPayload(input: {
  channelId: string
  channelName: string
  channelKind: string
  messageId: string
  authorLabel: string
  body: string
}): WebPushPayload {
  const title =
    input.channelKind === 'dm'
      ? `DM · ${input.authorLabel}`
      : `#${input.channelName} · ${input.authorLabel}`
  return {
    title,
    body: summarizePushBody(input.body),
    url: `/messages/${encodeURIComponent(input.channelId)}/${encodeURIComponent(input.messageId)}`,
    channel_id: input.channelId,
    message_id: input.messageId,
  }
}

export function createWebPushSender(vapid: VapidConfig): PushSender {
  return {
    async sendNotification(subscription, payload, options) {
      await webpush.sendNotification(subscription, payload, {
        vapidDetails: {
          subject: vapid.subject,
          publicKey: vapid.publicKey,
          privateKey: vapid.privateKey,
        },
        ...(options?.topic ? { topic: options.topic } : {}),
        ...(typeof options?.TTL === 'number' ? { TTL: options.TTL } : {}),
      })
    },
  }
}

function extractHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const raw = (error as { statusCode?: unknown; status?: unknown }).statusCode
    ?? (error as { status?: unknown }).status
  const num = Number(raw)
  return Number.isInteger(num) ? num : null
}

export const SCHEDULE_ALARM_PUSH_TTL_SECONDS = MESSENGER_PUSH_TTL_SECONDS

export interface ScheduleAlarmWebPushPayload {
  kind: "schedule_alarm"
  alarmId: string
  title: string
  body: string
  scheduleTitle: string
  sound: boolean
  vibrate: boolean
  speakTitle: boolean
  url: string
}

export function buildScheduleAlarmWebPushPayload(input: {
  alarmId: string
  scheduleTitle: string
  startLabel: string
  triggerLabel?: string | null
  sound?: boolean
  vibrate?: boolean
  speakTitle?: boolean
}): ScheduleAlarmWebPushPayload {
  const when = input.triggerLabel?.trim() || input.startLabel
  return {
    kind: "schedule_alarm",
    alarmId: input.alarmId,
    title: `중요 일정 알림: ${input.scheduleTitle}`,
    body: `${when} · 출발/중요 알람`,
    scheduleTitle: input.scheduleTitle,
    sound: input.sound !== false,
    vibrate: input.vibrate !== false,
    speakTitle: input.speakTitle !== false,
    url: `/schedule?alarm=${encodeURIComponent(input.alarmId)}&speak=1`,
  }
}

export class MessengerPushDispatcher {
  private readonly store: MessengerStore
  private readonly env: NodeJS.ProcessEnv
  private readonly publicKeyOverride?: string
  private readonly privateKeyOverride?: string
  private readonly subjectOverride?: string
  private readonly customSender?: PushSender
  private readonly logger?: MessengerPushLogger

  constructor(store: MessengerStore, opts: MessengerPushOptions = {}) {
    this.store = store
    this.env = opts.env ?? process.env
    this.publicKeyOverride = opts.publicKey
    this.privateKeyOverride = opts.privateKey
    this.subjectOverride = opts.subject
    this.customSender = opts.sender
    this.logger = opts.logger
  }

  getPublicKey(): string | null {
    return resolveVapidPublicKey(this.env, this.publicKeyOverride)
  }

  private getActiveSender(): PushSender | null {
    if (this.customSender) return this.customSender
    const vapid = resolveVapidConfig(this.env, {
      publicKey: this.publicKeyOverride,
      privateKey: this.privateKeyOverride,
      subject: this.subjectOverride,
    })
    if (!vapid) return null
    return createWebPushSender(vapid)
  }

  private resolveSubscriptions(
    channel: { id: string; kind: string; visibility: string; team_slug?: string | null },
    authorId: string,
  ): PushSubscriptionRaw[] {
    const authorLower = authorId.toLowerCase()
    const teamSlug = typeof channel.team_slug === 'string' && channel.team_slug ? channel.team_slug : null
    let tenantAllowed: Set<string> | null = null
    if (teamSlug) {
      try {
        const tenant = this.store.db
          .prepare('SELECT owner_id FROM team_tenants WHERE slug=?')
          .get(teamSlug) as { owner_id?: string } | undefined
        const rows = this.store.db
          .prepare("SELECT user_id FROM team_members WHERE team_slug=? AND status IN ('active','read_only')")
          .all(teamSlug) as Array<{ user_id?: string }>
        tenantAllowed = new Set<string>()
        if (tenant?.owner_id) tenantAllowed.add(String(tenant.owner_id).toLowerCase())
        for (const r of rows) {
          if (r.user_id) tenantAllowed.add(String(r.user_id).toLowerCase())
        }
      } catch {
        return []
      }
    }
    if (channel.kind === 'dm' || channel.visibility === 'private') {
      const memberRows = this.store.db
        .prepare('SELECT member_id FROM channel_members WHERE channel_id=?')
        .all(channel.id) as Array<{ member_id: string }>
      const recipients = memberRows
        .map((row) => String(row.member_id))
        .filter((memberId) => {
          const lower = memberId.toLowerCase()
          if (lower === authorLower) return false
          if (tenantAllowed && !tenantAllowed.has(lower)) return false
          return true
        })
      if (recipients.length === 0) return []
      return this.store.listRawPushSubscriptionsForActors(recipients)
    }
    if (tenantAllowed) {
      const recipients = [...tenantAllowed].filter((u) => u !== authorLower)
      if (recipients.length === 0) return []
      return this.store.listRawPushSubscriptionsForActors(recipients)
    }
    return this.store.listAllRawPushSubscriptions(authorId)
  }

  async dispatchForMessage(message: MessengerMessage): Promise<void> {
    const sender = this.getActiveSender()
    if (!sender) return

    const channel = this.store.db
      .prepare('SELECT id, name, kind, visibility, team_slug FROM channels WHERE id=?')
      .get(message.channel_id) as
      | { id: string; name: string; kind: string; visibility: string; team_slug?: string | null }
      | undefined
    if (!channel) return

    const subscriptions = this.resolveSubscriptions(channel, message.author_id)
    if (subscriptions.length === 0) return

    const authorLabel = (message.author_name && message.author_name.trim()) || message.author_id
    const payload = buildWebPushPayload({
      channelId: message.channel_id,
      channelName: channel.name,
      channelKind: channel.kind,
      messageId: message.id,
      authorLabel,
      body: message.body,
    })
    const serialized = JSON.stringify(payload)

    await Promise.allSettled(
      subscriptions.map(async (sub) => {
        try {
          await sender.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            serialized,
            // Collapse key: the same per-subscription topic on every push so
            // the push service keeps only the last queued payload, with a
            // bounded TTL (ax-pwa-notify-collapse-20261211).
            { topic: resolvePushTopicForSubscription(sub.endpoint), TTL: MESSENGER_PUSH_TTL_SECONDS },
          )
        } catch (error) {
          const status = extractHttpStatus(error)
          if (status === 404 || status === 410) {
            try {
              this.store.deletePushSubscriptionByEndpoint(sub.endpoint)
            } catch (cleanupErr) {
              this.logger?.warn(
                { err: String((cleanupErr as any)?.message ?? cleanupErr), endpoint: sub.endpoint },
                'Failed to delete expired push subscription',
              )
            }
          }
          this.logger?.warn(
            { err: String((error as any)?.message ?? error), status, endpoint: sub.endpoint },
            'VAPID web push notification failed',
          )
        }
      }),
    )
  }
}
