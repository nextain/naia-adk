import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ensurePersonalScheduleDir, serializePersonalScheduleYaml } from "@naia-adk/core"
import { MessengerStore } from "../src/messenger-store.js"
import { resolveScheduleAlarmPushTopic } from "../src/schedule-alarm-watcher.js"
import { resolvePushTopicForSubscription } from "../src/messenger-push.js"
import { createServer } from "../src/server.js"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function toLocalInput(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe("schedule alarm watcher server lifecycle", () => {
  it("starts the watcher with the server and stops it cleanly on close", { timeout: 30_000 }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sched-alarm-lifecycle-"))
    const dbPath = path.join(root, "messenger", "messenger.db")
    const tokensFile = path.join(root, "agent-tokens.json")
    fs.writeFileSync(tokensFile, JSON.stringify({}, null, 2), { mode: 0o600 })
    const scheduleDir = ensurePersonalScheduleDir(path.join(root, "sched"))

    const now = new Date(2026, 11, 20, 9, 0, 0).getTime()
    const start = toLocalInput(now + 5 * 60_000)
    fs.writeFileSync(
      path.join(scheduleDir, "luke.yaml"),
      serializePersonalScheduleYaml("luke", [
        { id: "ps-live", title: "공항 출발", start, end: start, allDay: false, memo: "", alarm: { enabled: true, beforeMinutes: 10, sound: true, vibrate: true, speakTitle: false } },
      ]),
      { mode: 0o600 },
    )

    const sent: Array<{ endpoint: string; payload: string; topic?: string }> = []
    const app = await createServer({
      root,
      port: 0,
      host: "127.0.0.1",
      messenger: {
        dbPath,
        wakeSpoolDir: path.join(root, "wake-spool"),
        tokensFile,
        now: () => now,
        personalScheduleDir: scheduleDir,
        scheduleAlarmIntervalMs: 50,
        pushSender: {
          sendNotification: async (sub, payload, options) => {
            sent.push({ endpoint: sub.endpoint, payload, topic: options?.topic })
          },
        },
      },
    })
    await app.listen({ port: 0, host: "127.0.0.1" })
    cleanups.push(async () => {
      try { await app.close() } catch { /* already closed */ }
      fs.rmSync(root, { recursive: true, force: true })
    })

    // Register a push subscription for the schedule owner after boot.
    const setup = new MessengerStore(dbPath)
    try {
      setup.upsertPushSubscription("luke", {
        endpoint: "https://push.test/luke-live",
        keys: { p256dh: "p", auth: "a" },
      })
    } finally {
      setup.close()
    }

    // The running server's watcher must pick up the due alarm without any manual tick.
    const deadline = Date.now() + 25_000
    while (sent.length === 0 && Date.now() < deadline) await sleep(50)
    expect(sent.length).toBeGreaterThan(0)
    const first = sent[0]
    expect(first.endpoint).toBe("https://push.test/luke-live")
    expect(JSON.parse(first.payload)).toMatchObject({ kind: "schedule_alarm", alarmId: "ps-live" })
    expect(first.topic).toBe(resolveScheduleAlarmPushTopic("ps-live"))
    expect(first.topic).not.toBe(resolvePushTopicForSubscription(first.endpoint))

    // firedAt was stamped: the watcher must not re-alert on later ticks.
    await sleep(200)
    expect(sent).toHaveLength(1)

    // Closing the server stops the watcher timer: no further passes, no leaked handles.
    await app.close()
    await sleep(200)
    expect(sent).toHaveLength(1)
  })
})
