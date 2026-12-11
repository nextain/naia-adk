import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { runInNewContext } from "node:vm"

// Regression tests for rv-jina-ax-pwa-notify-collapse finding 1 follow-up
// (round 2, mechanical gate evidence): same-message redelivery must stay
// idempotent no matter how many times or from which path it arrives, while a
// slot entry WITHOUT a message id (pre-fix notification) must still collapse
// by incrementing. Complements pwa-push-collapse.test.ts, which covers the
// basic SW+in-app same-message case.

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
  let windowClients: Array<{ visibilityState: string }> = []
  function storeShow(title: string, opts: StoredNotification["opts"]) {
    notifications = notifications.filter((n) => n.opts.tag !== opts.tag)
    notifications.push({ title, opts })
    return Promise.resolve()
  }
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
        openWindow: () => Promise.resolve(undefined),
      },
      registration: { showNotification: storeShow, getNotifications: storeList },
    },
    URL,
    fetch: () => Promise.resolve({ ok: true }),
  }
  runInNewContext(swSrc, sandbox)
  async function firePush(payload: PushPayload) {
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
  return { firePush, list: () => [...notifications] }
}

async function withPageReg<T>(
  reg: {
    showNotification: (t: string, o: Record<string, unknown>) => Promise<void>
    getNotifications: (f?: { tag?: string }) => Promise<unknown[]>
  },
  fn: () => Promise<T>,
): Promise<T> {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  const prevNotifDesc = Object.getOwnPropertyDescriptor(globalThis, "Notification")
  Object.defineProperty(globalThis, "navigator", {
    value: { serviceWorker: { getRegistration: async () => reg } },
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, "Notification", {
    value: { permission: "granted" },
    configurable: true,
    writable: true,
  })
  try {
    return await fn()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc)
    else delete (globalThis as Record<string, unknown>).navigator
    if (prevNotifDesc) Object.defineProperty(globalThis, "Notification", prevNotifDesc)
    else delete (globalThis as Record<string, unknown>).Notification
  }
}

describe("ax-pwa-notify-collapse round 2: redelivery idempotence edges", () => {
  it("SW: same message redelivered 3x in a row stays count 1 with a bare body", async () => {
    const { firePush } = loadSwHarness()
    await firePush({ title: "NAIA", body: "hello", channel_id: "c1", message_id: "m1" })
    await firePush({ title: "NAIA", body: "hello", channel_id: "c1", message_id: "m1" })
    const shown = await firePush({ title: "NAIA", body: "hello", channel_id: "c1", message_id: "m1" })
    assert.equal(shown.length, 1)
    assert.equal(shown[0].opts.body, "hello")
    assert.equal(shown[0].opts.data?.count, 1)
  })

  it("SW: in-app-written slot entry dedups the later SW push of the same message (reverse order)", async () => {
    // The in-app SSE path wrote the slot first (hidden tab, SW push delayed);
    // the SW push of the same message must replace without incrementing.
    const { firePush } = loadSwHarness([
      {
        title: "NAIA",
        opts: {
          tag: COLLAPSED_TAG,
          body: "hello",
          data: { url: "/messages/c1/m1", message_id: "m1", count: 1 },
        },
      },
    ])
    const shown = await firePush({ title: "NAIA", body: "hello", channel_id: "c1", message_id: "m1" })
    assert.equal(shown.length, 1)
    assert.equal(shown[0].opts.body, "hello")
    assert.equal(shown[0].opts.data?.count, 1)
  })

  it("SW: legacy slot entry without message_id still collapses by incrementing (no false dedup)", async () => {
    const { firePush } = loadSwHarness([
      {
        title: "NAIA",
        opts: { tag: COLLAPSED_TAG, body: "옛 글", data: { url: "/messages/c1/m0", count: 1 } },
      },
    ])
    const shown = await firePush({ title: "NAIA", body: "새 글", channel_id: "c1", message_id: "m9" })
    assert.equal(shown.length, 1)
    assert.equal(shown[0].opts.body, "새 글 외 1건")
    assert.equal(shown[0].opts.data?.count, 2)
  })

  it("in-app: showBrowserNotification twice for the same message keeps count 1", async () => {
    let store: StoredNotification[] = []
    const pageReg = {
      showNotification: async (title: string, opts: Record<string, unknown>) => {
        store = store.filter((n) => n.opts.tag !== (opts.tag as string))
        store.push({ title, opts: opts as StoredNotification["opts"] })
      },
      getNotifications: async (filter?: { tag?: string }) =>
        (filter?.tag ? store.filter((n) => n.opts.tag === filter.tag) : [...store]).map((n) => ({
          title: n.title,
          ...n.opts,
        })),
    }
    const mod = await import("./pwa-push.ts")
    await withPageReg(pageReg, () =>
      mod.showBrowserNotification({ title: "NAIA", body: "hello", url: "/messages/c1/m1", messageId: "m1" }),
    )
    await withPageReg(pageReg, () =>
      mod.showBrowserNotification({ title: "NAIA", body: "hello", url: "/messages/c1/m1", messageId: "m1" }),
    )
    assert.equal(store.length, 1)
    assert.equal(store[0].opts.body, "hello")
    assert.equal(store[0].opts.data?.count, 1)
  })
})
