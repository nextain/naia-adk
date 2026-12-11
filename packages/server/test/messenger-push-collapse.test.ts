import { describe, it, expect, vi } from 'vitest'

vi.mock('web-push', () => ({ sendNotification: vi.fn(async () => ({})) }))

import * as webpush from 'web-push'
import {
  MessengerPushDispatcher,
  MESSENGER_PUSH_TTL_SECONDS,
  createWebPushSender,
  resolvePushTopicForSubscription,
  type MessengerMessage,
  type MessengerStore,
  type PushSender,
  type VapidConfig,
} from '../src/messenger-push.js'

// Regression tests for ax-pwa-notify-collapse-20261211:
// while the device is offline the push service must hold only the last
// message per subscription. The server therefore sends every messenger push
// with a stable per-subscription `topic` (Web Push collapse key, max 32 chars,
// URL-safe base64 alphabet) and a bounded `TTL` (<= 1 day).

const URL_SAFE_TOPIC = /^[A-Za-z0-9\-_]+$/

function makeDispatcher(
  sender: PushSender,
  subscriptions: Array<{ endpoint: string; p256dh: string; auth: string; actor?: string }>,
) {
  const fakeStore = {
    db: {
      prepare: (sql: string) => {
        if (sql.includes('FROM channels')) {
          return {
            get: () => ({ id: 'general', name: 'general', kind: 'channel', visibility: 'public' }),
          }
        }
        return { all: () => [], get: () => undefined }
      },
    },
    listAllRawPushSubscriptions: () =>
      subscriptions.map((s, i) => ({
        id: `sub-${i}`,
        actor: s.actor ?? 'bob',
        endpoint: s.endpoint,
        p256dh: s.p256dh,
        auth: s.auth,
        deviceLabel: null,
        created_at: new Date(0).toISOString(),
      })),
    listRawPushSubscriptionsForActors: () => [],
    deletePushSubscriptionByEndpoint: () => ({ deleted: false }),
  } as unknown as MessengerStore
  return new MessengerPushDispatcher(fakeStore, { sender })
}

function makeMessage(overrides: Partial<MessengerMessage> = {}): MessengerMessage {
  return {
    id: 'm-collapse-1',
    channel_id: 'general',
    author_id: 'alice',
    author_kind: 'human',
    author_name: 'Alice',
    body: 'hello collapse',
    ...overrides,
  } as unknown as MessengerMessage
}

describe('ax-pwa-notify-collapse: push topic collapse key', () => {
  it('resolvePushTopicForSubscription is stable per subscription and URL-safe (<=32 chars)', () => {
    const a1 = resolvePushTopicForSubscription('https://push.example.com/device-alice')
    const a2 = resolvePushTopicForSubscription('https://push.example.com/device-alice')
    expect(typeof a1).toBe('string')
    expect(a1.length).toBeGreaterThan(0)
    expect(a1.length).toBeLessThanOrEqual(32)
    expect(a1).toMatch(URL_SAFE_TOPIC)
    expect(a2).toBe(a1)

    const b = resolvePushTopicForSubscription('https://push.example.com/device-bob')
    expect(b).toMatch(URL_SAFE_TOPIC)
    expect(b.length).toBeLessThanOrEqual(32)
    expect(b).not.toBe(a1)
  })

  it('MESSENGER_PUSH_TTL_SECONDS is bounded to one day', () => {
    expect(Number.isInteger(MESSENGER_PUSH_TTL_SECONDS)).toBe(true)
    expect(MESSENGER_PUSH_TTL_SECONDS).toBeGreaterThan(0)
    expect(MESSENGER_PUSH_TTL_SECONDS).toBeLessThanOrEqual(86400)
  })

  it('dispatchForMessage passes the same per-subscription topic and TTL to the sender', async () => {
    const calls: Array<{
      subscription: { endpoint: string; keys: { p256dh: string; auth: string } }
      payload: string
      options?: { topic?: string; TTL?: number }
    }> = []
    const sender: PushSender = {
      async sendNotification(subscription, payload, options) {
        calls.push({ subscription, payload, options })
      },
    }
    const endpoint = 'https://push.example.com/bob-phone'
    const dispatcher = makeDispatcher(sender, [{ endpoint, p256dh: 'k', auth: 'a' }])

    await dispatcher.dispatchForMessage(makeMessage())
    expect(calls).toHaveLength(1)
    const opts = calls[0].options ?? {}
    expect(opts.topic).toBe(resolvePushTopicForSubscription(endpoint))
    expect(opts.TTL).toBe(MESSENGER_PUSH_TTL_SECONDS)

    // A second message to the same subscription reuses the same topic so the
    // push service replaces the queued payload instead of stacking it.
    await dispatcher.dispatchForMessage(makeMessage({ id: 'm-collapse-2', body: 'second' }))
    expect(calls).toHaveLength(2)
    expect(calls[1].options?.topic).toBe(calls[0].options?.topic)
  })

  it('createWebPushSender forwards topic and TTL to webpush.sendNotification', async () => {
    const mockedSend = vi.mocked(webpush.sendNotification)
    mockedSend.mockClear()
    const vapid: VapidConfig = {
      publicKey: 'test-public-key',
      privateKey: 'test-private-key',
      subject: 'mailto:noreply@localhost',
    }
    const sender = createWebPushSender(vapid)
    const subscription = {
      endpoint: 'https://push.example.com/fwd-1',
      keys: { p256dh: 'k', auth: 'a' },
    }
    const topic = resolvePushTopicForSubscription(subscription.endpoint)
    const dynamicSend = sender.sendNotification as (
      ...args: unknown[]
    ) => Promise<void>
    await dynamicSend(subscription, '{"title":"t"}', { topic, TTL: MESSENGER_PUSH_TTL_SECONDS })

    expect(mockedSend).toHaveBeenCalledTimes(1)
    const forwarded = mockedSend.mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(forwarded).toMatchObject({ topic, TTL: MESSENGER_PUSH_TTL_SECONDS })
    expect(forwarded?.vapidDetails).toBeDefined()
  })
})
