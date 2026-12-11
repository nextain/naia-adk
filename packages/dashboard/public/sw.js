// Service Worker for NAIA AX PWA installability and Web Push notifications.
// Never caches /api/ responses so live SSE and API calls are never stale.

self.addEventListener("install", () => {
  self.skipWaiting()
})

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener("fetch", (event) => {
  if (event.request.mode === "navigate") {
    return
  }
  const url = new URL(event.request.url)
  if (url.pathname.startsWith("/api/")) {
    return
  }
  event.respondWith(fetch(event.request))
})

// Mirrors hasVisibleWindowClient() in app/messages/pwa-push.ts: a service
// worker cannot import TS, so the 1-line check is duplicated here.
function hasVisibleWindowClient(clientList) {
  return Array.isArray(clientList) && clientList.some((c) => c && c.visibilityState === "visible")
}

// One collapsed messenger notification per recipient: this fixed tag (shared
// with MESSENGER_NOTIFICATION_TAG in app/messages/pwa-push.ts) makes every
// new push replace the previous one, so queued pushes never pop one by one
// (ax-pwa-notify-collapse-20261211).
const MESSENGER_COLLAPSE_TAG = "ax-messenger"

self.addEventListener("push", (event) => {
  let payload = {
    title: "NAIA AX",
    body: "",
    url: "/messages",
    channel_id: "",
    message_id: "",
  }
  if (event.data) {
    try {
      const parsed = event.data.json()
      if (parsed && typeof parsed === "object") {
        payload = {
          title: typeof parsed.title === "string" && parsed.title ? parsed.title : "NAIA AX",
          body: typeof parsed.body === "string" ? parsed.body : "",
          url:
            typeof parsed.url === "string" && parsed.url
              ? parsed.url
              : parsed.channel_id && parsed.message_id
                ? `/messages/${encodeURIComponent(parsed.channel_id)}/${encodeURIComponent(parsed.message_id)}`
                : parsed.channel_id
                  ? `/messages/${encodeURIComponent(parsed.channel_id)}`
                  : "/messages",
          channel_id: typeof parsed.channel_id === "string" ? parsed.channel_id : "",
          message_id: typeof parsed.message_id === "string" ? parsed.message_id : "",
        }
      }
    } catch {
      const text = event.data.text()
      if (text) payload.body = text
    }
  }

  // While the app is visible, never pop an OS notification: the open page
  // already receives the message via SSE and surfaces other-channel mail as
  // unread counts (ax-pwa-no-popup-while-open-20261210). Chromium skips its
  // userVisibleOnly enforcement for origins with a visible tab; on engines
  // that still count skipped pushes (Firefox quota, Safari revocation) this
  // is the documented trade-off, see RESULT.md.
  event.waitUntil(
    (async () => {
      try {
        if (
          self.clients &&
          typeof self.clients.matchAll === "function" &&
          hasVisibleWindowClient(
            await self.clients.matchAll({ type: "window", includeUncontrolled: true }),
          )
        ) {
          return undefined
        }
      } catch {
        // fall through and notify: a failed visibility check must not drop alerts
      }
      // Collapse: read the replaced notification's data.count so the new
      // body shows the last message plus the overflow ("외 N건"). When the
      // incoming message is already showing (same data.message_id: the same
      // message arriving via both the push and the in-app SSE path while the
      // tab is hidden), replace it WITHOUT incrementing so one message never
      // counts as "외 1건" by itself (rv-jina-ax-pwa-notify-collapse finding 1).
      let previousCount = 0
      let seenSameMessage = false
      try {
        if (self.registration && typeof self.registration.getNotifications === "function") {
          const previous = await self.registration.getNotifications({ tag: MESSENGER_COLLAPSE_TAG })
          for (const item of previous) {
            const priorData = item && item.data ? item.data : undefined
            const prior = priorData ? priorData.count : undefined
            previousCount += Number.isInteger(prior) && prior > 0 ? prior : 1
            if (
              payload.message_id &&
              priorData &&
              priorData.message_id === payload.message_id
            ) {
              seenSameMessage = true
            }
          }
        }
      } catch {
        // A failed count lookup must not drop the newest message.
      }
      // No previous notification implies seenSameMessage is false, so count >= 1.
      const count = seenSameMessage ? previousCount : previousCount + 1
      const overflow = count - 1
      const body =
        overflow > 0
          ? payload.body
            ? `${payload.body} 외 ${overflow}건`
            : `외 ${overflow}건`
          : payload.body
      return self.registration.showNotification(payload.title, {
        body,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        // Fixed tag shared with the in-app path so every messenger alert
        // replaces the previous one; renotify re-alerts on replacement.
        tag: MESSENGER_COLLAPSE_TAG,
        renotify: true,
        data: {
          url: payload.url,
          channel_id: payload.channel_id,
          message_id: payload.message_id,
          count,
        },
      })
    })(),
  )
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  const targetUrl =
    (event.notification && event.notification.data && event.notification.data.url) || "/messages"

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        try {
          const clientUrl = new URL(client.url)
          if (clientUrl.pathname.startsWith("/messages") && "focus" in client) {
            if ("navigate" in client && targetUrl !== clientUrl.pathname) {
              return client.navigate(targetUrl).then((c) => (c ? c.focus() : undefined))
            }
            return client.focus()
          }
        } catch {
          // ignore malformed client URL
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl)
      }
      return undefined
    }),
  )
})
