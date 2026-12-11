import assert from "node:assert/strict"
import { describe, it } from "node:test"

// Regression tests for ax-pwa-no-popup-while-open-20261210:
// while the app is visible, no OS notification may pop up (neither from the
// service worker push handler nor from the in-app SSE path). Hidden-tab
// behavior is unchanged, and both paths share one notification `tag` per
// message_id so the same message never produces two popups.

describe("ax-pwa-no-popup-while-open: visible app suppresses OS notifications", () => {
  it("shouldNotifyIncomingMessage is false while visible even for other channels, true only when hidden", async () => {
    const mod = await import("./pwa-push.ts")
    const base = {
      permission: "granted" as const,
      viewerId: "alice",
      message: { id: "m1", channel_id: "c2", author_id: "bob", author_kind: "human", body: "other channel" },
    }
    // App visible + other channel: must NOT notify (spec item 2).
    assert.equal(
      mod.shouldNotifyIncomingMessage({ ...base, visibilityState: "visible", activeChannelId: "c1" }),
      false,
    )
    // App visible + same channel: must NOT notify.
    assert.equal(
      mod.shouldNotifyIncomingMessage({
        ...base,
        visibilityState: "visible",
        activeChannelId: "c2",
      }),
      false,
    )
    // App hidden: notify as before (spec item 4).
    assert.equal(
      mod.shouldNotifyIncomingMessage({ ...base, visibilityState: "hidden", activeChannelId: "c1" }),
      true,
    )
    assert.equal(
      mod.shouldNotifyIncomingMessage({
        ...base,
        visibilityState: "hidden",
        activeChannelId: "c2",
      }),
      true,
    )
    // Permission/author guards unchanged.
    assert.equal(
      mod.shouldNotifyIncomingMessage({ ...base, permission: "denied", visibilityState: "hidden", activeChannelId: "c1" }),
      false,
    )
    assert.equal(
      mod.shouldNotifyIncomingMessage({
        permission: "granted",
        visibilityState: "hidden",
        activeChannelId: "c1",
        viewerId: "alice",
        message: { id: "m2", channel_id: "c2", author_id: "alice", author_kind: "human", body: "own" },
      }),
      false,
    )
  })

  it("hasVisibleWindowClient reports true only when a window client is visible", async () => {
    const mod = await import("./pwa-push.ts")
    assert.equal(typeof mod.hasVisibleWindowClient, "function")
    assert.equal(mod.hasVisibleWindowClient([{ visibilityState: "visible" }]), true)
    assert.equal(
      mod.hasVisibleWindowClient([{ visibilityState: "hidden" }, { visibilityState: "visible" }]),
      true,
    )
    assert.equal(mod.hasVisibleWindowClient([{ visibilityState: "hidden" }]), false)
    assert.equal(mod.hasVisibleWindowClient([]), false)
  })

  it("showBrowserNotification forwards an explicit tag so callers can override the collapse tag", async () => {
    const mod = await import("./pwa-push.ts")
    const shown: Array<{ title: string; opts: Record<string, unknown> }> = []
    const fakeReg = {
      showNotification: async (title: string, opts: Record<string, unknown>) => {
        shown.push({ title, opts })
      },
    }
    // Node 22 exposes a getter-only global `navigator`; override via defineProperty.
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator")
    const prevNotifDesc = Object.getOwnPropertyDescriptor(globalThis, "Notification")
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
      await mod.showBrowserNotification({ title: "t", body: "b", url: "/messages/c/m", tag: "m1" })
    } finally {
      if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc)
      else delete (globalThis as Record<string, unknown>).navigator
      if (prevNotifDesc) Object.defineProperty(globalThis, "Notification", prevNotifDesc)
      else delete (globalThis as Record<string, unknown>).Notification
    }
    assert.equal(shown.length, 1)
    assert.equal(shown[0].opts.tag, "m1")
  })

  it("sw.js push skips showNotification when a window client is visible, notifies with tag otherwise", async () => {
    const { readFileSync } = await import("node:fs")
    const { runInNewContext } = await import("node:vm")
    const swSrc = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8")

    async function firePush(visibleClients: Array<{ visibilityState: string; url?: string }>, payload: object) {
      const listeners = new Map<string, (event: unknown) => void>()
      const shown: Array<{ title: string; opts: Record<string, unknown> }> = []
      const sandbox: Record<string, unknown> = {
        self: {
          addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
          skipWaiting: () => {},
          clients: {
            claim: () => Promise.resolve(),
            matchAll: () => Promise.resolve(visibleClients),
            openWindow: () => Promise.resolve(undefined),
          },
          registration: {
            showNotification: (title: string, opts: Record<string, unknown>) => {
              shown.push({ title, opts })
              return Promise.resolve()
            },
          },
        },
        URL,
        fetch: () => Promise.resolve({ ok: true }),
      }
      runInNewContext(swSrc, sandbox)
      const pending: Array<Promise<unknown>> = []
      listeners.get("push")!({
        data: { json: () => payload, text: () => JSON.stringify(payload) },
        waitUntil: (p: Promise<unknown>) => {
          pending.push(Promise.resolve(p))
        },
      })
      await Promise.all(pending)
      return shown
    }

    const payload = { title: "NAIA", body: "hi", channel_id: "c1", message_id: "m1" }
    // Visible window open: zero notifications (spec item 1).
    assert.equal((await firePush([{ visibilityState: "visible" }], payload)).length, 0)
    // No visible window: exactly one notification with the fixed collapse tag
    // (ax-pwa-notify-collapse-20261211 supersedes the old per-message tag).
    const hiddenShown = await firePush([{ visibilityState: "hidden" }], payload)
    assert.equal(hiddenShown.length, 1)
    assert.equal(hiddenShown[0].opts.tag, "ax-messenger")
    const closedShown = await firePush([], payload)
    assert.equal(closedShown.length, 1)
    assert.equal(closedShown[0].opts.tag, "ax-messenger")
  })

  it("MessengerView call site passes the fixed collapse tag so in-app and SW alerts replace each other", async () => {
    const { readFileSync } = await import("node:fs")
    // Static call-site check (same src-assertion pattern as
    // messenger.render.test.tsx): the in-app SSE path must use the fixed
    // collapse tag so it replaces (not stacks beside) the SW push
    // notification (ax-pwa-notify-collapse-20261211; supersedes the old
    // tag: msg.id contract from rv-jina-ax-pwa-no-popup-20261210-opus-low).
    const src = readFileSync(new URL("./MessengerView.tsx", import.meta.url), "utf8")
    assert.match(src, /showBrowserNotification\(\{[^}]*tag: MESSENGER_NOTIFICATION_TAG,/)
  })
})
