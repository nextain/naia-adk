import { messengerUrl } from "./messenger"

export type NotificationStatus = "unsupported" | "default" | "granted" | "denied"

export const NOTIFY_OPT_IN_STORAGE_KEY = "naia-messenger-notify-opt-in"

/**
 * Fixed notification tag shared with `MESSENGER_COLLAPSE_TAG` in
 * `public/sw.js` (a service worker cannot import TS, so the literal is
 * duplicated there): every messenger alert replaces the previous one, so at
 * most one messenger notification stays in the notification area while queued
 * pushes collapse to the last message (ax-pwa-notify-collapse-20261211).
 */
export const MESSENGER_NOTIFICATION_TAG = "ax-messenger"

/**
 * `NotificationOptions` in this TS lib has no `renotify`, but both the
 * service worker `showNotification` and the `new Notification` fallback
 * honor it at runtime, so the collapse slot still re-alerts on replacement
 * (ax-pwa-notify-renotify-type-20261211).
 */
export type BrowserNotificationOptions = NotificationOptions & { renotify?: boolean }

/**
 * Builds the collapsed notification body: the last message plus the overflow
 * ("외 N건") accumulated from previously collapsed alerts.
 */
export function formatCollapsedMessengerBody(body: string, previousCount: number): string {
  if (previousCount <= 0) return body
  return body ? `${body} 외 ${previousCount}건` : `외 ${previousCount}건`
}

export interface BeforeInstallPromptEventLike {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>
}

export interface BadgeNavigatorLike {
  setAppBadge?: (contents?: number) => Promise<void> | void
  clearAppBadge?: () => Promise<void> | void
  standalone?: boolean
}

export interface StandaloneWindowLike {
  matchMedia?: (query: string) => { matches: boolean }
}

/**
 * Returns true when running as an installed standalone PWA (display-mode: standalone
 * or iOS Safari navigator.standalone).
 */
export function isStandalonePwa(
  win: StandaloneWindowLike | undefined = typeof window !== "undefined" ? window : undefined,
  nav: Pick<BadgeNavigatorLike, "standalone"> | undefined = typeof navigator !== "undefined"
    ? (navigator as unknown as BadgeNavigatorLike)
    : undefined,
): boolean {
  try {
    if (win && typeof win.matchMedia === "function" && win.matchMedia("(display-mode: standalone)").matches) {
      return true
    }
  } catch {
    // ignore matchMedia errors
  }
  return Boolean(nav && nav.standalone === true)
}

/**
 * Synchronizes the OS/PWA app icon badge (`navigator.setAppBadge` / `clearAppBadge`)
 * and browser tab title (`(N) NAIA AX` / `NAIA AX`) with the total unread count.
 * Safely no-ops when the Badging API is unavailable.
 */
export function syncAppUnreadBadge(
  count: number,
  doc: { title: string } | undefined = typeof document !== "undefined" ? document : undefined,
  nav: BadgeNavigatorLike | undefined = typeof navigator !== "undefined"
    ? (navigator as unknown as BadgeNavigatorLike)
    : undefined,
): void {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  if (doc) {
    doc.title = n > 0 ? `(${n}) NAIA AX` : "NAIA AX"
  }
  if (!nav) return
  try {
    if (n > 0) {
      if (typeof nav.setAppBadge === "function") {
        void Promise.resolve(nav.setAppBadge(n)).catch(() => undefined)
      }
    } else if (typeof nav.clearAppBadge === "function") {
      void Promise.resolve(nav.clearAppBadge()).catch(() => undefined)
    }
  } catch {
    // ignore unsupported/blocked Badging API errors
  }
}

/**
 * Decodes a base64url-encoded VAPID public key into a Uint8Array suitable for
 * `PushManager.subscribe({ applicationServerKey })`.
 */
export function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/")
  const raw =
    typeof atob === "function"
      ? atob(base64)
      : Buffer.from(base64, "base64").toString("binary")
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i)
  }
  return out
}

export interface IncomingMessageNotifyInput {
  permission: NotificationStatus
  visibilityState: string
  activeChannelId: string | null
  viewerId: string | null
  message: {
    id: string
    channel_id: string
    author_id: string
    author_kind: string
    author_name?: string | null
    body: string
  }
}

/**
 * Returns true when an incoming SSE message should trigger an OS/browser
 * notification: permission must be granted, author must not be the current
 * human viewer, and the tab must be hidden. While the app is visible — even
 * on another channel — no OS notification is shown; other-channel mail is
 * surfaced via the channel list unread count instead
 * (ax-pwa-no-popup-while-open-20261210).
 */
export function shouldNotifyIncomingMessage(input: IncomingMessageNotifyInput): boolean {
  if (input.permission !== "granted") return false
  if (input.viewerId && input.message.author_kind === "human" && input.message.author_id === input.viewerId) {
    return false
  }
  return input.visibilityState === "hidden"
}

export interface WindowVisibilityLike {
  visibilityState?: unknown
}

/**
 * Returns true when any window client is currently visible. The service
 * worker (`public/sw.js`) mirrors this 1-line check inline because a service
 * worker cannot import TS (ax-pwa-no-popup-while-open-20261210).
 */
export function hasVisibleWindowClient(
  clients: ReadonlyArray<WindowVisibilityLike | null | undefined>,
): boolean {
  return clients.some((c) => c?.visibilityState === "visible")
}

export interface SubscribePushOptions {
  fetchFn?: typeof fetch
  requestPermission?: () => Promise<NotificationPermission>
  registerServiceWorker?: (scriptUrl: string) => Promise<ServiceWorkerRegistration | null>
  deviceLabel?: string
}

export interface SubscribePushResult {
  permission: NotificationStatus
  registered: boolean
  webPush: boolean
}

export async function subscribeMessengerPush(opts: SubscribePushOptions = {}): Promise<SubscribePushResult> {
  const fetchFn = opts.fetchFn ?? fetch
  const requestPermission =
    opts.requestPermission ??
    (typeof Notification !== "undefined"
      ? () => Notification.requestPermission()
      : async () => "denied" as NotificationPermission)

  const permission = (await requestPermission()) as NotificationStatus
  if (permission !== "granted") {
    return { permission, registered: false, webPush: false }
  }

  let reg: ServiceWorkerRegistration | null = null
  try {
    if (opts.registerServiceWorker) {
      reg = await opts.registerServiceWorker("/sw.js")
    } else if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      reg = await navigator.serviceWorker.register("/sw.js")
    }
  } catch {
    reg = null
  }

  let webPush = false
  if (reg && "pushManager" in reg && reg.pushManager) {
    try {
      const keyRes = await fetchFn(messengerUrl("/push/public-key"), { cache: "no-store" })
      if (keyRes.ok) {
        const keyJson = (await keyRes.json()) as {
          publicKey?: string
          public_key?: string
          vapidPublicKey?: string
        }
        const vapidKey = keyJson.publicKey || keyJson.public_key || keyJson.vapidPublicKey
        if (typeof vapidKey === "string" && vapidKey.trim()) {
          let sub = await reg.pushManager.getSubscription()
          if (!sub) {
            sub = await reg.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: urlBase64ToUint8Array(vapidKey.trim()) as BufferSource,
            })
          }
          const json = typeof sub.toJSON === "function" ? sub.toJSON() : null
          const endpoint = json?.endpoint || sub.endpoint
          const keys = json?.keys
          if (endpoint && keys?.p256dh && keys?.auth) {
            const subRes = await fetchFn(messengerUrl("/push/subscriptions"), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                endpoint,
                keys: { p256dh: keys.p256dh, auth: keys.auth },
                deviceLabel: opts.deviceLabel,
              }),
            })
            if (subRes.ok) {
              webPush = true
            }
          }
        }
      }
    } catch {
      // Gracefully succeed even if VAPID or PushManager is unavailable on this tenant/browser
    }
  }

  return { permission: "granted", registered: Boolean(reg), webPush }
}

export async function showBrowserNotification(params: {
  title: string
  body: string
  url: string
  tag?: string
  // Deduplicates against the shared collapse slot: when the showing
  // notification already carries this message id (same message arriving via
  // both the SW push and the in-app SSE path), it is replaced WITHOUT
  // incrementing the 외 N건 count (rv-jina-ax-pwa-notify-collapse finding 1).
  messageId?: string
  onClick?: () => void
}): Promise<void> {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return
  // Fixed collapse tag by default so the in-app SSE path replaces (rather
  // than stacks beside) the service worker push notification
  // (ax-pwa-notify-collapse-20261211). An explicit tag is still honored.
  const tag = params.tag ?? MESSENGER_NOTIFICATION_TAG
  try {
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      const reg = await navigator.serviceWorker.getRegistration("/sw.js")
      if (reg && typeof reg.showNotification === "function") {
        let previousCount = 0
        let seenSameMessage = false
        try {
          if (typeof reg.getNotifications === "function") {
            const existing = await reg.getNotifications({ tag })
            for (const item of existing) {
              const priorData = (item as { data?: { count?: unknown; message_id?: unknown } })?.data
              const prior = priorData?.count
              previousCount += Number.isInteger(prior) && (prior as number) > 0 ? (prior as number) : 1
              if (params.messageId && priorData?.message_id === params.messageId) {
                seenSameMessage = true
              }
            }
          }
        } catch {
          // A failed count lookup must not drop the newest message.
        }
        // No previous notification implies seenSameMessage is false, so count >= 1.
        const count = seenSameMessage ? previousCount : previousCount + 1
        const notificationOpts: BrowserNotificationOptions = {
          body: formatCollapsedMessengerBody(params.body, count - 1),
          icon: "/icons/icon-192.png",
          tag,
          renotify: true,
          data: { url: params.url, message_id: params.messageId, count },
        }
        await reg.showNotification(params.title, notificationOpts)
        return
      }
    }
  } catch {
    // Fall back to direct Notification constructor
  }
  try {
    const fallbackOpts: BrowserNotificationOptions = {
      body: params.body,
      icon: "/icons/icon-192.png",
      tag,
      renotify: true,
    }
    const n = new Notification(params.title, fallbackOpts)
    n.onclick = () => {
      try {
        window.focus()
      } catch {
        // ignore
      }
      params.onClick?.()
      n.close()
    }
  } catch {
    // ignore browser notification errors
  }
}
