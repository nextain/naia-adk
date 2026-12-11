import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { runInNewContext } from "node:vm"
import type { BrowserNotificationOptions } from "./pwa-push.ts"

// Regression tests for ax-pwa-notify-collapse-20261211:
// when the user comes back online, every queued messenger push must NOT pop
// one by one. The service worker keeps exactly ONE messenger notification per
// recipient: each new push replaces the previous one (fixed tag), shows the
// last message, and appends an "외 N건" overflow count accumulated from the
// previous notification's data.count via getNotifications().

const COLLAPSED_TAG = "ax-messenger"

interface PushPayload {
  title?: string
  body?: string
  url?: string
  channel_id?: string
  message_id?: string
}

interface StoredNotification {
  title: string
  opts: {
    body?: string
    tag?: string
    renotify?: boolean
    data?: { url?: string; channel_id?: string; message_id?: string; count?: number }
  }
}

function loadSwHarness(seed: StoredNotification[] = []) {
  const swSrc = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8")
  const listeners = new Map<string, (event: unknown) => void>()
  let notifications: StoredNotification[] = seed.map((n) => ({
    title: n.title,
    opts: { ...n.opts, data: { ...(n.opts.data ?? {}) } },
  }))
  const opened: string[] = []
  let windowClients: Array<{ visibilityState: string; url?: string }> = []

  // Shared notification store with real service-worker semantics: a new
  // notification with an equal tag replaces the previous one. Both the SW
  // registration and the page-side `pageReg` below read/write this one store,
  // mirroring how the SW push path and the in-app SSE path share the single
  // `ax-messenger` notification slot in a real browser.
  function storeShow(title: string, opts: StoredNotification["opts"]) {
    notifications = notifications.filter((n) => n.opts.tag !== opts.tag)
    notifications.push({ title, opts })
    return Promise.resolve()
  }
  // Yield real Notification-shaped objects (data at top level), not the
  // internal {title, opts} store wrapper.
  function storeList(filter?: { tag?: string }) {
    return Promise.resolve(
      (
        filter?.tag ? notifications.filter((n) => n.opts.tag === filter.tag) : [...notifications]
      ).map((n) => ({ title: n.title, ...n.opts })),
    )
  }
  const sandbox: Record<string, unknown> = {
    self: {
      addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
      skipWaiting: () => {},
      clients: {
        claim: () => Promise.resolve(),
        matchAll: () => Promise.resolve(windowClients),
        openWindow: (url: string) => {
          opened.push(url)
          return Promise.resolve(undefined)
        },
      },
      registration: {
        showNotification: storeShow,
        getNotifications: storeList,
      },
    },
    URL,
    fetch: () => Promise.resolve({ ok: true }),
  }
  runInNewContext(swSrc, sandbox)

  async function firePush(payload: PushPayload, clients: typeof windowClients = []) {
    windowClients = clients
    const pending: Array<Promise<unknown>> = []
    listeners.get("push")!({
      data: { json: () => payload, text: () => JSON.stringify(payload) },
      waitUntil: (p: Promise<unknown>) => {
        pending.push(Promise.resolve(p))
      },
    })
    await Promise.all(pending)
    return [...notifications]
  }

  function fireClick(notification: { data?: unknown; close: () => void }) {
    const pending: Array<Promise<unknown>> = []
    listeners.get("notificationclick")!({
      notification,
      waitUntil: (p: Promise<unknown>) => {
        pending.push(Promise.resolve(p))
      },
    })
    return Promise.all(pending)
  }

  // Page-side view of the same store for showBrowserNotification: in a real
  // browser both paths go through the service worker registration.
  const pageReg = { showNotification: storeShow, getNotifications: storeList }
  return { firePush, fireClick, opened, pageReg, list: () => [...notifications] }
}

describe("ax-pwa-notify-collapse: queued pushes collapse to the last one", () => {
  it("uses a fixed collapse tag (not message_id) with renotify on the first push", async () => {
    const { firePush } = loadSwHarness()
    const shown = await firePush({ title: "NAIA", body: "첫 글", channel_id: "c1", message_id: "m1" })
    assert.equal(shown.length, 1)
    assert.equal(shown[0].opts.tag, COLLAPSED_TAG)
    assert.notEqual(shown[0].opts.tag, "m1")
    assert.equal(shown[0].opts.renotify, true)
    assert.equal(shown[0].opts.body, "첫 글")
    assert.equal(shown[0].opts.data?.count, 1)
    assert.equal(shown[0].opts.data?.message_id, "m1")
  })

  it("accumulates 외 N건 from the previous notification data.count via getNotifications", async () => {
    const { firePush } = loadSwHarness([
      {
        title: "NAIA",
        opts: {
          tag: COLLAPSED_TAG,
          data: { url: "/messages/c1/m0", channel_id: "c1", message_id: "m0", count: 2 },
        },
      },
    ])
    const shown = await firePush({ title: "NAIA", body: "새 글", channel_id: "c1", message_id: "m9" })
    assert.equal(shown.length, 1)
    assert.equal(shown[0].opts.body, "새 글 외 2건")
    assert.equal(shown[0].opts.data?.count, 3)
    assert.equal(shown[0].opts.data?.message_id, "m9")
  })

  it("three queued pushes in a row leave one notification with the last body + 외 2건", async () => {
    const { firePush } = loadSwHarness()
    await firePush({ title: "NAIA", body: "첫 글", channel_id: "c1", message_id: "m1" })
    await firePush({ title: "NAIA", body: "둘째 글", channel_id: "c1", message_id: "m2" })
    const shown = await firePush({ title: "NAIA", body: "세 번째", channel_id: "c1", message_id: "m3" })
    assert.equal(shown.length, 1)
    assert.equal(shown[0].opts.tag, COLLAPSED_TAG)
    assert.equal(shown[0].opts.body, "세 번째 외 2건")
    assert.equal(shown[0].opts.data?.count, 3)
    assert.equal(shown[0].opts.data?.message_id, "m3")
    assert.ok((shown[0].opts.data?.url ?? "").includes("m3"))
  })

  it("same message pushed twice does not inflate 외 N건 (duplicate redelivery replaces only)", async () => {
    const { firePush } = loadSwHarness()
    await firePush({ title: "NAIA", body: "hello", channel_id: "c1", message_id: "m1" })
    const shown = await firePush({ title: "NAIA", body: "hello", channel_id: "c1", message_id: "m1" })
    assert.equal(shown.length, 1)
    assert.equal(shown[0].opts.body, "hello")
    assert.equal(shown[0].opts.data?.count, 1)
    assert.equal(shown[0].opts.data?.message_id, "m1")
  })

  it("SW push + in-app SSE alert for the same hidden-tab message keep count 1 (rv finding 1)", async () => {
    const { firePush, pageReg, list } = loadSwHarness()
    // Hidden tab: the SW push path fires (no visible client), then the in-app
    // SSE path fires for the very same message. Both share one store.
    await firePush({ title: "NAIA", body: "hello", channel_id: "c1", message_id: "m1" })
    const mod = await import("./pwa-push.ts")
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator")
    const prevNotifDesc = Object.getOwnPropertyDescriptor(globalThis, "Notification")
    Object.defineProperty(globalThis, "navigator", {
      value: { serviceWorker: { getRegistration: async () => pageReg } },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "Notification", {
      value: { permission: "granted" },
      configurable: true,
      writable: true,
    })
    try {
      await mod.showBrowserNotification({
        title: "NAIA",
        body: "hello",
        url: "/messages/c1/m1",
        messageId: "m1",
      })
    } finally {
      if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc)
      else delete (globalThis as Record<string, unknown>).navigator
      if (prevNotifDesc) Object.defineProperty(globalThis, "Notification", prevNotifDesc)
      else delete (globalThis as Record<string, unknown>).Notification
    }
    const shown = list()
    assert.equal(shown.length, 1)
    assert.equal(shown[0].opts.body, "hello")
    assert.equal(shown[0].opts.data?.count, 1)
    assert.equal(shown[0].opts.data?.message_id, "m1")
  })

  it("keeps the fae31e3 visibility gate: no popup while the app is visible", async () => {
    const { firePush } = loadSwHarness()
    const shown = await firePush(
      { title: "NAIA", body: "보는 중 글", channel_id: "c1", message_id: "m1" },
      [{ visibilityState: "visible" }],
    )
    assert.equal(shown.length, 0)
  })

  it("in-app showBrowserNotification defaults to the fixed collapse tag with renotify and 외 N건", async () => {
    const mod = await import("./pwa-push.ts")
    const shown: Array<{ title: string; opts: Record<string, unknown> }> = []
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator")
    const prevNotifDesc = Object.getOwnPropertyDescriptor(globalThis, "Notification")
    const fakeReg = {
      showNotification: async (title: string, opts: Record<string, unknown>) => {
        shown.push({ title, opts })
      },
      getNotifications: async () => [
        { data: { url: "/messages/c1/m0", count: 2 } },
      ],
    }
    Object.defineProperty(globalThis, "navigator", {
      value: { serviceWorker: { getRegistration: async () => fakeReg } },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "Notification", {
      value: { permission: "granted" },
      configurable: true,
      writable: true,
    })
    try {
      await mod.showBrowserNotification({ title: "t", body: "새 글", url: "/messages/c1/m9" })
    } finally {
      if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc)
      else delete (globalThis as Record<string, unknown>).navigator
      if (prevNotifDesc) Object.defineProperty(globalThis, "Notification", prevNotifDesc)
      else delete (globalThis as Record<string, unknown>).Notification
    }
    assert.equal(shown.length, 1)
    assert.equal(shown[0].opts.tag, "ax-messenger")
    assert.equal(shown[0].opts.renotify, true)
    assert.equal(shown[0].opts.body, "새 글 외 2건")
    assert.equal((shown[0].opts.data as { count?: number })?.count, 3)
  })

  it("notificationclick still navigates to the latest message url", async () => {
    const { firePush, fireClick, opened } = loadSwHarness()
    const shown = await firePush({ title: "NAIA", body: "세 번째", channel_id: "c1", message_id: "m3" })
    assert.equal(shown.length, 1)
    let closed = false
    await fireClick({
      data: shown[0].opts.data,
      close: () => {
        closed = true
      },
    })
    assert.equal(closed, true)
    assert.deepEqual(opened, [shown[0].opts.data?.url])
    assert.ok((opened[0] ?? "").includes("m3"))
  })

  it("new Notification fallback path still passes renotify with the collapse tag", async () => {
    const mod = await import("./pwa-push.ts")
    const seen: Array<{ title: string; opts?: BrowserNotificationOptions }> = []
    function FakeNotification(this: unknown, title: string, opts?: BrowserNotificationOptions) {
      seen.push({ title, opts })
    }
    Object.defineProperty(FakeNotification, "permission", { value: "granted" })
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator")
    const prevNotifDesc = Object.getOwnPropertyDescriptor(globalThis, "Notification")
    // No serviceWorker on navigator forces the `new Notification` fallback.
    Object.defineProperty(globalThis, "navigator", {
      value: {},
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "Notification", {
      value: FakeNotification,
      configurable: true,
      writable: true,
    })
    try {
      await mod.showBrowserNotification({ title: "t", body: "새 글", url: "/messages/c1/m9" })
    } finally {
      if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc)
      else delete (globalThis as Record<string, unknown>).navigator
      if (prevNotifDesc) Object.defineProperty(globalThis, "Notification", prevNotifDesc)
      else delete (globalThis as Record<string, unknown>).Notification
    }
    assert.equal(seen.length, 1)
    assert.equal(seen[0].title, "t")
    assert.equal(seen[0].opts?.tag, "ax-messenger")
    assert.equal(seen[0].opts?.renotify, true)
    assert.equal(seen[0].opts?.body, "새 글")
  })
})
