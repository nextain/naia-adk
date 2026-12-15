import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  acquirePersonalScheduleLock,
  assertPersonalScheduleUnchanged,
  computeAlarmTriggerMs,
  getPersonalScheduleFilePath,
  readPersonalSchedule,
  safeUserKey,
  serializePersonalScheduleYaml,
  snapshotPersonalSchedule,
  writePersonalScheduleAtomic,
  type PersonalScheduleItem,
} from "@naia-adk/core"
import { SCHEDULE_ALARM_PUSH_TTL_SECONDS, type PushSender } from "./messenger-push.js"

export const SCHEDULE_ALARM_WINDOW_MS = 15 * 60_000
export const SCHEDULE_ALARM_INTERVAL_MS = 30_000
export const SCHEDULE_ALARM_KIND = "schedule_alarm"

/**
 * Dedicated per-alarm Web Push collapse topic.
 *
 * Messenger pushes share one per-subscription topic (`ax-…` in
 * `messenger-push.ts`); reusing it here would let a later messenger push
 * overwrite a queued `schedule_alarm` push on an offline/sleeping device
 * (and vice versa). Deriving the topic from the alarm id keeps each alarm
 * collapsing only with itself. Matches the RFC 8030 Topic token rules
 * (`[A-Za-z0-9_-]{1,32}`).
 */
export function resolveScheduleAlarmPushTopic(alarmId: string): string {
  const digest = crypto.createHash("sha256").update(`schedule-alarm:${String(alarmId ?? "")}`, "utf8").digest("base64")
  const urlSafe = digest.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  return `sched-${urlSafe.slice(0, 20)}`
}

export interface ScheduleAlarmPayload {
  kind: typeof SCHEDULE_ALARM_KIND
  alarmId: string
  title: string
  body: string
  scheduleTitle: string
  sound: boolean
  vibrate: boolean
  speakTitle: boolean
  url: string
}

export interface ScheduleAlarmPushStore {
  listRawPushSubscriptionsForActors(actors: string[]): Array<{
    endpoint: string
    p256dh: string
    auth: string
  }>
  deletePushSubscriptionByEndpoint?(endpoint: string): void
}

function extractHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null
  const raw = (error as { statusCode?: unknown; status?: unknown }).statusCode
    ?? (error as { status?: unknown }).status
  const num = Number(raw)
  return Number.isInteger(num) ? num : null
}

function formatAlarmBody(item: PersonalScheduleItem): string {
  const when = item.allDay ? item.start.slice(0, 10) : item.start
  if (item.alarm?.triggerAt) return `${item.alarm.triggerAt.replace("T", " ")} · 출발/중요 알람`
  return `${when} · 출발/중요 알람`
}

export function buildScheduleAlarmPayload(item: PersonalScheduleItem): ScheduleAlarmPayload {
  const alarm = item.alarm
  return {
    kind: SCHEDULE_ALARM_KIND,
    alarmId: item.id,
    title: `중요 일정 알림: ${item.title}`,
    body: formatAlarmBody(item),
    scheduleTitle: item.title,
    sound: alarm?.sound !== false,
    vibrate: alarm?.vibrate !== false,
    speakTitle: alarm?.speakTitle !== false,
    url: `/schedule?alarm=${encodeURIComponent(item.id)}&speak=1`,
  }
}

/** Pure scan: due alarm items (enabled, not fired, trigger within the 15-min window). */
export function findDueScheduleAlarms(items: readonly PersonalScheduleItem[], nowMs: number): PersonalScheduleItem[] {
  return items.filter((item) => {
    if (!item.alarm || item.alarm.enabled !== true || item.alarm.firedAt) return false
    const triggerMs = computeAlarmTriggerMs(item)
    if (triggerMs === null) return false
    return triggerMs <= nowMs && nowMs - triggerMs <= SCHEDULE_ALARM_WINDOW_MS
  })
}

export function listPersonalScheduleUsers(dir: string): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const users: string[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".yaml")) continue
    const key = entry.name.slice(0, -".yaml".length)
    try {
      users.push(safeUserKey(key))
    } catch {
      // ignore non-user files (locks, audit logs, temp files)
    }
  }
  return users.sort()
}

export interface ScheduleAlarmWatcherOptions {
  dir: string
  store: ScheduleAlarmPushStore
  sender: PushSender | null
  nowMs?: () => number
  logger?: { warn(obj: Record<string, unknown>, msg: string): void }
}

/** One scan pass: push due alarms and stamp firedAt atomically. Returns fired count. */
export async function runScheduleAlarmPass(opts: ScheduleAlarmWatcherOptions): Promise<number> {
  const { dir, store, sender } = opts
  const now = (opts.nowMs ?? Date.now)()
  if (!sender) return 0
  const users = listPersonalScheduleUsers(dir)
  let fired = 0
  for (const user of users) {
    let doc: ReturnType<typeof readPersonalSchedule>
    try {
      doc = readPersonalSchedule(user, dir)
    } catch {
      continue
    }
    if (doc.warnings.length > 0) continue
    const due = findDueScheduleAlarms(doc.items, now)
    if (due.length === 0) continue
    for (const item of due) {
      const payload = JSON.stringify(buildScheduleAlarmPayload(item))
      let subs: ReturnType<ScheduleAlarmPushStore["listRawPushSubscriptionsForActors"]> = []
      try {
        subs = store.listRawPushSubscriptionsForActors([user])
      } catch {
        subs = []
      }
      // Nobody subscribed yet (e.g. server booted before the owner paired a
      // device): leave the alarm due so a later pass notifies after pairing.
      // Stamping firedAt here would silently swallow the alarm before anyone
      // could receive it.
      if (subs.length === 0) continue
      await Promise.allSettled(
        subs.map(async (sub) => {
          try {
            await sender.sendNotification(
              { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
              payload,
              { topic: resolveScheduleAlarmPushTopic(item.id), TTL: SCHEDULE_ALARM_PUSH_TTL_SECONDS },
            )
          } catch (error) {
            const status = extractHttpStatus(error)
            if ((status === 404 || status === 410) && store.deletePushSubscriptionByEndpoint) {
              try { store.deletePushSubscriptionByEndpoint(sub.endpoint) } catch { /* ignore */ }
            }
            opts.logger?.warn(
              { err: String((error as Error)?.message ?? error), status, endpoint: sub.endpoint },
              "schedule alarm web push failed",
            )
          }
        }),
      )
      // Mark fired atomically (lock + revision check) so duplicate polls never re-alert.
      try {
        const file = getPersonalScheduleFilePath(user, dir)
        const release = await acquirePersonalScheduleLock(file)
        try {
          const original = snapshotPersonalSchedule(file)
          const current = readPersonalSchedule(user, dir)
          assertPersonalScheduleUnchanged(file, original)
          const next = current.items.map((entry) =>
            entry.id === item.id && entry.alarm?.enabled === true && !entry.alarm.firedAt
              ? { ...entry, alarm: { ...entry.alarm, firedAt: new Date(now).toISOString() } }
              : entry,
          )
          writePersonalScheduleAtomic(file, serializePersonalScheduleYaml(user, next), original)
          fired += 1
        } finally {
          release()
        }
      } catch {
        // lock busy/conflict: the next 30s pass retries
      }
    }
  }
  return fired
}

export function startScheduleAlarmWatcher(opts: ScheduleAlarmWatcherOptions & { intervalMs?: number }): () => void {
  const intervalMs = opts.intervalMs ?? SCHEDULE_ALARM_INTERVAL_MS
  let stopped = false
  const timer = setInterval(() => {
    if (stopped) return
    void runScheduleAlarmPass(opts).catch((error) => {
      opts.logger?.warn({ err: String((error as Error)?.message ?? error) }, "schedule alarm pass failed")
    })
  }, intervalMs)
  if (typeof (timer as unknown as { unref?: () => void }).unref === "function") {
    (timer as unknown as { unref: () => void }).unref()
  }
  return () => {
    stopped = true
    clearInterval(timer)
  }
}
