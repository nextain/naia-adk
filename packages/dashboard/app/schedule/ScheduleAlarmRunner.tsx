"use client"

import React from "react"
import Link from "next/link"
import { playAlarmChime, speakAlarmTitle, vibrateAlarm } from "./schedule-alarm"
import { useLocale, useT } from "../i18n/provider.tsx"

export interface AlarmTriggerPayload {
  kind?: string
  alarmId?: string
  title?: string
  body?: string
  scheduleTitle?: string
  sound?: boolean
  vibrate?: boolean
  speakTitle?: boolean
  url?: string
}

export interface ActiveAlarm {
  id: string
  title: string
  when: string
  sound: boolean
  vibrate: boolean
  speakTitle: boolean
}

const FIRED_STORAGE_KEY = "naia-schedule-alarm-fired-v1"
const SNOOZE_STORAGE_KEY = "naia-schedule-alarm-snooze-v1"
const POLL_MS = 30_000

function readJsonMap(key: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function writeJsonMap(key: string, map: Record<string, number>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(map))
  } catch {
    // ignore quota errors
  }
}

function parseLocalMs(raw: string): number | null {
  const match = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/)
  if (!match) return null
  const [, y, mo, d, h, mi] = match
  const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h ?? "0"), Number(mi ?? "0"), 0, 0)
  return Number.isNaN(date.getTime()) ? null : date.getTime()
}

interface PersonalItem {
  id: string
  title: string
  start: string
  allDay?: boolean
  alarm?: {
    enabled?: boolean
    triggerAt?: string | null
    beforeMinutes?: number
    sound?: boolean
    vibrate?: boolean
    speakTitle?: boolean
    firedAt?: string | null
  } | null
}

export function dueFromPoll(items: PersonalItem[], now: number, fired: Record<string, number>): ActiveAlarm | null {
  for (const item of items) {
    const alarm = item.alarm
    if (!alarm || alarm.enabled !== true || alarm.firedAt) continue
    // Snooze is checked BEFORE the fired skip: a 5-minute snooze survives a
    // page reload via localStorage, so a re-fired poll after reload must still
    // become due once snoozedUntil elapses even though fired[item.id] exists.
    const snoozedUntil = fired[`snooze:${item.id}`]
    if (typeof snoozedUntil === "number") {
      if (now < snoozedUntil) continue
    } else if (fired[item.id]) continue
    let triggerMs: number | null = null
    if (alarm.triggerAt) triggerMs = parseLocalMs(alarm.triggerAt.replace("T", " "))
    else if (!item.allDay) {
      const startMs = parseLocalMs(item.start)
      if (startMs !== null) triggerMs = startMs - (alarm.beforeMinutes ?? 0) * 60_000
    }
    if (triggerMs === null) continue
    if (triggerMs <= now && now - triggerMs <= 15 * 60_000) {
      return {
        id: item.id, title: item.title, when: item.start,
        sound: alarm.sound !== false, vibrate: alarm.vibrate !== false, speakTitle: alarm.speakTitle !== false,
      }
    }
  }
  return null
}

/** Fire sound/vibration/TTS for an alarm; returns whether the chime started. */
export function fireAlarmSignals(
  alarm: Pick<ActiveAlarm, "title" | "sound" | "vibrate" | "speakTitle">,
  onBlocked?: () => void,
): boolean {
  if (alarm.vibrate) vibrateAlarm()
  if (alarm.speakTitle && alarm.title.trim()) speakAlarmTitle(alarm.title)
  if (!alarm.sound) return false
  return playAlarmChime(onBlocked)
}

export function ScheduleAlarmRunner() {
  const locale = useLocale()
  const t = useT()
  const [active, setActive] = React.useState<ActiveAlarm | null>(null)
  const [soundBlocked, setSoundBlocked] = React.useState(false)
  const [snoozed, setSnoozed] = React.useState(false)
  const activeRef = React.useRef<ActiveAlarm | null>(null)
  activeRef.current = active

  const trigger = React.useCallback((alarm: ActiveAlarm) => {
    const fired = readJsonMap(FIRED_STORAGE_KEY)
    fired[alarm.id] = Date.now()
    writeJsonMap(FIRED_STORAGE_KEY, fired)
    // Consume the snooze entry on (re-)fire so later polls don't double-fire.
    const snoozeMap = readJsonMap(SNOOZE_STORAGE_KEY)
    if (`snooze:${alarm.id}` in snoozeMap) {
      delete snoozeMap[`snooze:${alarm.id}`]
      writeJsonMap(SNOOZE_STORAGE_KEY, snoozeMap)
    }
    setSnoozed(false)
    setActive(alarm)
    const started = fireAlarmSignals(alarm, () => setSoundBlocked(true))
    setSoundBlocked(alarm.sound && !started)
  }, [])

  // 1) Service Worker postMessage (works even when the app is open).
  React.useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; payload?: AlarmTriggerPayload } | null
      if (!data || data.type !== "SCHEDULE_ALARM_TRIGGER" || !data.payload) return
      const p = data.payload
      if (!p.alarmId) return
      if (activeRef.current?.id === p.alarmId) return
      trigger({
        id: p.alarmId,
        title: p.scheduleTitle || p.title?.replace(/^중요 일정 알림:\s*/, "") || "",
        when: p.body ?? "",
        sound: p.sound !== false,
        vibrate: p.vibrate !== false,
        speakTitle: p.speakTitle !== false,
      })
    }
    navigator.serviceWorker.addEventListener("message", onMessage)
    return () => navigator.serviceWorker.removeEventListener("message", onMessage)
  }, [trigger])

  // 2) 30s client poll + 3) ?alarm=<id>&speak=1 deep entry.
  React.useEffect(() => {
    let cancelled = false
    const poll = async () => {
      try {
        const res = await fetch("/schedule-personal", { cache: "no-store" })
        if (!res.ok || cancelled) return
        const data = (await res.json().catch(() => null)) as { items?: PersonalItem[] } | null
        const items = Array.isArray(data?.items) ? data!.items! : []
        const fired = readJsonMap(FIRED_STORAGE_KEY)
        const due = dueFromPoll(items, Date.now(), { ...fired, ...readJsonMap(SNOOZE_STORAGE_KEY) })
        if (due && !cancelled && activeRef.current?.id !== due.id) trigger(due)
      } catch {
        // offline or identity-required: retry on the next tick
      }
    }
    const applyQuery = async () => {
      try {
        const params = new URLSearchParams(window.location.search)
        const alarmId = params.get("alarm")
        if (!alarmId || cancelled) return
        if (activeRef.current?.id === alarmId) return
        const res = await fetch("/schedule-personal", { cache: "no-store" })
        if (!res.ok) return
        const data = (await res.json().catch(() => null)) as { items?: PersonalItem[] } | null
        const item = (Array.isArray(data?.items) ? data!.items! : []).find((i) => i.id === alarmId)
        if (!item || cancelled) return
        const speak = params.get("speak") !== "0"
        trigger({
          id: item.id, title: item.title, when: item.start,
          sound: item.alarm?.sound !== false,
          vibrate: item.alarm?.vibrate !== false,
          speakTitle: (item.alarm?.speakTitle !== false) && speak,
        })
      } catch {
        // ignore malformed query/identity states
      }
    }
    void applyQuery()
    const timer = window.setInterval(() => void poll(), POLL_MS)
    void poll()
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [trigger])

  const dismiss = React.useCallback(() => {
    try {
      window.speechSynthesis?.cancel()
    } catch {
      // ignore
    }
    setActive(null)
    setSoundBlocked(false)
    setSnoozed(false)
  }, [])

  const snooze = React.useCallback(() => {
    const current = activeRef.current
    if (!current) return
    // Re-fire time: the 30s poll skips this alarm while now < stored value.
    const map = readJsonMap(SNOOZE_STORAGE_KEY)
    map[`snooze:${current.id}`] = Date.now() + 5 * 60_000
    writeJsonMap(SNOOZE_STORAGE_KEY, map)
    dismiss()
    window.setTimeout(() => {
      const latest = readJsonMap(SNOOZE_STORAGE_KEY)
      if (Date.now() < (latest[`snooze:${current.id}`] ?? Infinity)) return
      // A poll may have already re-fired (and consumed the snooze entry): skip the double.
      if (activeRef.current?.id === current.id) return
      trigger(current)
    }, 5 * 60_000)
    setSnoozed(true)
  }, [dismiss, trigger])

  if (!active) {
    return snoozed ? (
      <p data-testid="schedule-alarm-snoozed-note" role="status" className="sr-only">
        {t("sched.alarmSnoozed")}
      </p>
    ) : null
  }

  return (
    <div
      data-testid="schedule-alarm-modal"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="schedule-alarm-title"
      className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center bg-black/70 p-0 sm:p-4"
    >
      <div className="w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl border-2 border-amber-500/80 bg-neutral-900 text-neutral-100 shadow-2xl p-5 space-y-4">
        <div className="flex items-center gap-2 text-amber-300">
          <span aria-hidden="true" className="text-2xl">🔔</span>
          <h2 id="schedule-alarm-title" className="text-base sm:text-lg font-bold text-white">
            {t("sched.alarmModalTitle")}
          </h2>
        </div>
        <div className="space-y-1">
          <p data-testid="schedule-alarm-modal-title" className="text-lg sm:text-xl font-bold text-white break-words">
            {active.title}
          </p>
          <p data-testid="schedule-alarm-modal-when" className="text-sm text-neutral-300">
            {active.when}
          </p>
        </div>
        {soundBlocked && active.sound && (
          <button
            type="button"
            data-testid="schedule-alarm-sound-retry"
            onClick={() => {
              const started = fireAlarmSignals(active, () => setSoundBlocked(true))
              setSoundBlocked(!started)
            }}
            className="w-full min-h-[44px] px-3 py-2 rounded-lg border border-amber-500/70 bg-amber-950/60 text-sm font-semibold text-amber-100"
          >
            {t("sched.alarmSoundRetry")}
          </button>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <button
            type="button"
            data-testid="schedule-alarm-dismiss"
            onClick={dismiss}
            autoFocus
            className="min-h-[48px] px-4 py-3 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-base font-bold"
          >
            {t("sched.alarmDismiss")}
          </button>
          <button
            type="button"
            data-testid="schedule-alarm-snooze"
            onClick={snooze}
            className="min-h-[48px] px-4 py-3 rounded-xl border border-neutral-600 hover:bg-neutral-800 text-neutral-100 text-base font-semibold"
          >
            {t("sched.alarmSnooze")}
          </button>
        </div>
        <Link
          href="/schedule"
          onClick={dismiss}
          data-testid="schedule-alarm-open"
          className="block text-center text-xs text-neutral-400 underline underline-offset-2"
        >
          {t("sched.alarmOpenSchedule")}
        </Link>
      </div>
    </div>
  )
}
