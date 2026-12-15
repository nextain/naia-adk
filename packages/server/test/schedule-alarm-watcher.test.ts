import { afterEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ensurePersonalScheduleDir, serializePersonalScheduleYaml } from "@naia-adk/core"
import {
  buildScheduleAlarmPayload,
  findDueScheduleAlarms,
  resolveScheduleAlarmPushTopic,
  runScheduleAlarmPass,
} from "../src/schedule-alarm-watcher.js"
import { buildScheduleAlarmWebPushPayload, resolvePushTopicForSubscription } from "../src/messenger-push.js"

const dirs: string[] = []
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "schedule-alarm-watch-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function toLocalInput(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

describe("schedule alarm watcher", () => {
  it("finds due alarms inside the 15-minute window only", () => {
    const now = new Date(2026, 11, 20, 9, 0, 0).getTime()
    const start = toLocalInput(now + 5 * 60_000)
    const items = [
      { id: "due", title: "출발", start, end: start, allDay: false, memo: "", alarm: { enabled: true, beforeMinutes: 10, sound: true, vibrate: true, speakTitle: true } },
      { id: "future", title: "나중", start: toLocalInput(now + 60 * 60_000), end: toLocalInput(now + 60 * 60_000), allDay: false, memo: "", alarm: { enabled: true, beforeMinutes: 10, sound: true, vibrate: true, speakTitle: true } },
      { id: "stale", title: "오래됨", start: toLocalInput(now - 30 * 60_000), end: toLocalInput(now - 30 * 60_000), allDay: false, memo: "", alarm: { enabled: true, beforeMinutes: 10, sound: true, vibrate: true, speakTitle: true } },
      { id: "off", title: "끔", start, end: start, allDay: false, memo: "", alarm: { enabled: false, sound: true, vibrate: true, speakTitle: true } },
      { id: "fired", title: "발송됨", start, end: start, allDay: false, memo: "", alarm: { enabled: true, beforeMinutes: 10, sound: true, vibrate: true, speakTitle: true, firedAt: new Date(now - 1000).toISOString() } },
    ]
    expect(findDueScheduleAlarms(items, now).map((i) => i.id)).toEqual(["due"])
  })

  it("builds the dedicated schedule_alarm payload (separate from messenger collapse)", () => {
    const payload = buildScheduleAlarmPayload({
      id: "ps-1", title: "공항 출발", start: "2026-12-20 09:00", end: "2026-12-20 10:00", allDay: false, memo: "",
      alarm: { enabled: true, beforeMinutes: 30, sound: true, vibrate: true, speakTitle: true },
    })
    expect(payload).toMatchObject({
      kind: "schedule_alarm", alarmId: "ps-1", scheduleTitle: "공항 출발", sound: true, vibrate: true, speakTitle: true,
    })
    expect(payload.title).toContain("공항 출발")
    expect(payload.url).toBe("/schedule?alarm=ps-1&speak=1")
    const shared = buildScheduleAlarmWebPushPayload({ alarmId: "ps-1", scheduleTitle: "공항 출발", startLabel: "2026-12-20 09:00" })
    expect(shared.kind).toBe("schedule_alarm")
    expect(shared.url).toBe("/schedule?alarm=ps-1&speak=1")
  })

  it("pushes due alarms once and stamps firedAt atomically", async () => {
    const dir = ensurePersonalScheduleDir(path.join(tempDir(), "sched"))
    const now = new Date(2026, 11, 20, 9, 0, 0).getTime()
    const start = toLocalInput(now + 5 * 60_000)
    fs.writeFileSync(
      path.join(dir, "luke.yaml"),
      serializePersonalScheduleYaml("luke", [
        { id: "ps-due", title: "공항 출발", start, end: start, allDay: false, memo: "", alarm: { enabled: true, beforeMinutes: 10, sound: true, vibrate: true, speakTitle: false } },
      ]),
      { mode: 0o600 },
    )
    const sent: Array<{ endpoint: string; payload: string }> = []
    const store = {
      listRawPushSubscriptionsForActors: (actors: string[]) => {
        expect(actors).toEqual(["luke"])
        return [{ endpoint: "https://push.test/e1", p256dh: "p", auth: "a" }]
      },
    }
    const sender = {
      sendNotification: async (sub: { endpoint: string }, payload: string) => {
        sent.push({ endpoint: sub.endpoint, payload })
      },
    }
    const fired = await runScheduleAlarmPass({ dir, store, sender, nowMs: () => now })
    expect(fired).toBe(1)
    expect(sent).toHaveLength(1)
    const parsed = JSON.parse(sent[0].payload)
    expect(parsed.kind).toBe("schedule_alarm")
    expect(parsed.alarmId).toBe("ps-due")
    // Second pass finds nothing (firedAt stamped): no duplicate alert.
    const sent2: unknown[] = []
    const fired2 = await runScheduleAlarmPass({
      dir, store, sender: { sendNotification: async () => { sent2.push(1) } }, nowMs: () => now + 60_000,
    })
    expect(fired2).toBe(0)
    expect(sent2).toHaveLength(0)
  })

  it("leaves the alarm due (no firedAt stamp) when nobody is subscribed yet", async () => {
    const dir = ensurePersonalScheduleDir(path.join(tempDir(), "sched"))
    const now = new Date(2026, 11, 20, 9, 0, 0).getTime()
    const start = toLocalInput(now + 5 * 60_000)
    fs.writeFileSync(
      path.join(dir, "luke.yaml"),
      serializePersonalScheduleYaml("luke", [
        { id: "ps-late-sub", title: "공항 출발", start, end: start, allDay: false, memo: "", alarm: { enabled: true, beforeMinutes: 10, sound: true, vibrate: true, speakTitle: false } },
      ]),
      { mode: 0o600 },
    )
    const before = fs.readFileSync(path.join(dir, "luke.yaml"), "utf8")
    const sent: unknown[] = []
    const sender = { sendNotification: async () => { sent.push(1) } }
    // No subscriptions yet (e.g. server booted before device pairing): no send, no stamp.
    expect(await runScheduleAlarmPass({ dir, store: { listRawPushSubscriptionsForActors: () => [] }, sender, nowMs: () => now })).toBe(0)
    expect(sent).toHaveLength(0)
    expect(fs.readFileSync(path.join(dir, "luke.yaml"), "utf8")).toBe(before)
    // After pairing, the next pass notifies and stamps exactly once.
    const store = { listRawPushSubscriptionsForActors: () => [{ endpoint: "https://push.test/e1", p256dh: "p", auth: "a" }] }
    expect(await runScheduleAlarmPass({ dir, store, sender, nowMs: () => now + 60_000 })).toBe(1)
    expect(sent).toHaveLength(1)
  })

  it("uses a dedicated per-alarm push topic that never collides with the messenger collapse topic", async () => {
    const dir = ensurePersonalScheduleDir(path.join(tempDir(), "sched"))
    const now = new Date(2026, 11, 20, 9, 0, 0).getTime()
    const start = toLocalInput(now + 5 * 60_000)
    fs.writeFileSync(
      path.join(dir, "luke.yaml"),
      serializePersonalScheduleYaml("luke", [
        { id: "ps-topic", title: "공항 출발", start, end: start, allDay: false, memo: "", alarm: { enabled: true, beforeMinutes: 10, sound: true, vibrate: true, speakTitle: false } },
      ]),
      { mode: 0o600 },
    )
    const endpoint = "https://push.test/e1"
    const seen: Array<{ topic?: string }> = []
    const store = {
      listRawPushSubscriptionsForActors: () => [{ endpoint, p256dh: "p", auth: "a" }],
    }
    const sender = {
      sendNotification: async (_sub: unknown, _payload: string, options?: { topic?: string }) => {
        seen.push({ topic: options?.topic })
      },
    }
    expect(await runScheduleAlarmPass({ dir, store, sender, nowMs: () => now })).toBe(1)
    expect(seen).toHaveLength(1)
    const topic = seen[0].topic ?? ""
    // Strictly distinct from the shared messenger collapse topic for the same subscription.
    expect(topic).not.toBe(resolvePushTopicForSubscription(endpoint))
    expect(topic).toBe(resolveScheduleAlarmPushTopic("ps-topic"))
    // RFC 8030 Topic token rules: 1-32 chars from [A-Za-z0-9_-].
    expect(topic.length).toBeGreaterThan(0)
    expect(topic.length).toBeLessThanOrEqual(32)
    expect(topic).toMatch(/^[A-Za-z0-9_-]+$/)
    // Stable per alarm, distinct per alarm.
    expect(resolveScheduleAlarmPushTopic("ps-topic")).toBe(topic)
    expect(resolveScheduleAlarmPushTopic("ps-other")).not.toBe(topic)
  })

  it("treats a missing push setup as a no-op without touching files", async () => {
    const dir = ensurePersonalScheduleDir(path.join(tempDir(), "sched"))
    fs.writeFileSync(path.join(dir, "luke.yaml"), serializePersonalScheduleYaml("luke", []), { mode: 0o600 })
    const before = fs.readFileSync(path.join(dir, "luke.yaml", ), "utf8")
    expect(await runScheduleAlarmPass({ dir, store: { listRawPushSubscriptionsForActors: () => [] }, sender: null })).toBe(0)
    expect(fs.readFileSync(path.join(dir, "luke.yaml"), "utf8")).toBe(before)
  })
})
