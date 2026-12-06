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

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      data: {
        url: payload.url,
        channel_id: payload.channel_id,
        message_id: payload.message_id,
      },
    }),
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
