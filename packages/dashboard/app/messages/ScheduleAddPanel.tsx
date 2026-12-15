"use client"

import React, { useState } from "react"
import Link from "next/link"
import { CalendarPlus, X } from "lucide-react"
import { localDateOnly } from "../schedule/schedule-calendar"
import { getMessengerStrings, type Message } from "./messenger"
import { addToPersonalSchedule, draftScheduleFromMessage, scheduleWriteBody, type ScheduleDraft } from "./schedule-from-message"
import { useLocale, useT } from "../i18n/provider.tsx"

export interface ScheduleAddPanelProps {
  message: Message
  onClose: () => void
  fetchFn?: typeof fetch
  /** 시험용 오늘 날짜(YYYY-MM-DD). */
  today?: string
}

type Status = { kind: "idle" } | { kind: "saving" } | { kind: "done"; href: string } | { kind: "error"; text: string }

// 오른쪽 나뉜 창: 글에서 뽑은 초안을 고쳐서 보는 사람 본인의 개인 일정에 넣는다.
export function ScheduleAddPanel({ message, onClose, fetchFn, today }: ScheduleAddPanelProps) {
  const locale = useLocale()
  const S = getMessengerStrings(locale)
  const t = useT()
  const [draft, setDraft] = useState<ScheduleDraft>(() =>
    draftScheduleFromMessage(message, today ?? localDateOnly(new Date()) ?? "2000-01-01", locale),
  )
  const [status, setStatus] = useState<Status>({ kind: "idle" })
  const set = (patch: Partial<ScheduleDraft>) => setDraft((d) => ({ ...d, ...patch }))

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setStatus({ kind: "saving" })
    try {
      const result = await addToPersonalSchedule(scheduleWriteBody(draft, locale), fetchFn ?? fetch, locale)
      setStatus({ kind: "done", href: result.href })
    } catch (error) {
      setStatus({ kind: "error", text: error instanceof Error ? error.message : String(error) })
    }
  }

  const input = "w-full rounded-md border border-neutral-800 bg-neutral-900 px-2 py-1.5 text-sm text-neutral-100"
  return (
    <section data-testid="schedule-add-panel" aria-label={S.addToSchedule} className="flex h-full min-h-0 flex-col bg-neutral-950">
      <header className="flex items-center gap-2 border-b border-neutral-800 px-3 py-2">
        <CalendarPlus className="w-4 h-4 text-emerald-300" />
        <div className="min-w-0 flex-1 text-sm font-semibold text-neutral-100">{S.addToSchedule}</div>
        <button type="button" aria-label={S.closePanel} onClick={onClose} className="p-1.5 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-900">
          <X className="w-4 h-4" />
        </button>
      </header>
      <form onSubmit={submit} className="min-h-0 flex-1 overflow-y-auto p-3 space-y-3 text-sm">
        <p className="text-xs text-neutral-500">{S.scheduleOwnOnly}</p>
        <label className="block space-y-1">
          <span className="text-xs text-neutral-400">{S.fieldTitle}</span>
          <input data-testid="schedule-add-title" className={input} value={draft.title} maxLength={200} onChange={(e) => set({ title: e.target.value })} />
        </label>
        <div className="flex gap-2">
          <label className="block flex-1 space-y-1">
            <span className="text-xs text-neutral-400">{S.fieldDate}</span>
            <input data-testid="schedule-add-date" type="date" className={input} value={draft.date} onChange={(e) => set({ date: e.target.value })} />
          </label>
          <label className="block w-32 space-y-1">
            <span className="text-xs text-neutral-400">{S.fieldTime}</span>
            <input
              data-testid="schedule-add-time"
              type="time"
              className={input}
              value={draft.time ?? ""}
              disabled={draft.time === null}
              onChange={(e) => set({ time: e.target.value || null })}
            />
          </label>
        </div>
        <label className="flex items-center gap-2 text-neutral-300">
          <input
            data-testid="schedule-add-allday"
            type="checkbox"
            checked={draft.time === null}
            onChange={(e) => set({ time: e.target.checked ? null : "09:00" })}
          />
          {t("sched.allDay")}
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-neutral-400">{t("sched.fieldMemo")}</span>
          <textarea className={`${input} h-28`} value={draft.memo} maxLength={2000} onChange={(e) => set({ memo: e.target.value })} />
        </label>
        <section data-testid="schedule-alarm-section" aria-label={t("sched.alarmSection")} className="rounded-lg border border-amber-700/60 bg-amber-950/25 p-3 space-y-2">
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="schedule-alarm-enabled"
              checked={draft.alarmEnabled}
              onChange={(e) => set({ alarmEnabled: e.target.checked })}
              className="accent-amber-500 w-4 h-4"
            />
            <span className="text-xs font-bold text-amber-200">{t("sched.alarmEnabled")} <span aria-hidden="true">🔔</span></span>
          </label>
          {draft.alarmEnabled && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("sched.alarmWhen")}>
                {[0, 10, 15, 30, 60].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    data-testid={`schedule-alarm-preset-${preset}`}
                    aria-pressed={draft.alarmTriggerAt === "" && draft.alarmBeforeMinutes === preset}
                    onClick={() => set({ alarmBeforeMinutes: preset, alarmTriggerAt: "" })}
                    className={`px-2.5 py-1 rounded-md border text-xs font-medium ${
                      draft.alarmTriggerAt === "" && draft.alarmBeforeMinutes === preset
                        ? "bg-amber-600 border-amber-400 text-white"
                        : "bg-neutral-900 border-neutral-700 text-neutral-300"
                    }`}
                  >
                    {preset === 0 ? t("sched.alarmAtStart") : preset === 60 ? t("sched.alarmHourBefore") : `-${preset}${t("sched.alarmMinSuffix")}`}
                  </button>
                ))}
                <button
                  type="button"
                  data-testid="schedule-alarm-preset-custom"
                  aria-pressed={draft.alarmTriggerAt !== ""}
                  onClick={() => set({ alarmTriggerAt: draft.alarmTriggerAt || `${draft.date}T${draft.time ?? "09:00"}` })}
                  className={`px-2.5 py-1 rounded-md border text-xs font-medium ${
                    draft.alarmTriggerAt !== ""
                      ? "bg-amber-600 border-amber-400 text-white"
                      : "bg-neutral-900 border-neutral-700 text-neutral-300"
                  }`}
                >
                  {t("sched.alarmCustom")}
                </button>
              </div>
              <label className="block text-xs text-neutral-400 space-y-1">
                <span>{t("sched.alarmCustomLabel")}</span>
                <input
                  type="datetime-local"
                  data-testid="schedule-alarm-trigger-at"
                  className={input}
                  value={draft.alarmTriggerAt}
                  onChange={(e) => set({ alarmTriggerAt: e.target.value })}
                />
              </label>
              <div className="flex flex-wrap items-center gap-3 text-xs text-neutral-200">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" data-testid="schedule-alarm-sound" checked={draft.alarmSound} onChange={(e) => set({ alarmSound: e.target.checked })} className="accent-amber-500" />
                  {t("sched.alarmSound")}
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" data-testid="schedule-alarm-vibrate" checked={draft.alarmVibrate} onChange={(e) => set({ alarmVibrate: e.target.checked })} className="accent-amber-500" />
                  {t("sched.alarmVibrate")}
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" data-testid="schedule-alarm-speak" checked={draft.alarmSpeakTitle} onChange={(e) => set({ alarmSpeakTitle: e.target.checked })} className="accent-amber-500" />
                  {t("sched.alarmSpeak")}
                </label>
              </div>
              <button
                type="button"
                data-testid="schedule-alarm-test-btn"
                onClick={() => {
                  try {
                    void import("../schedule/schedule-alarm").then((m) => m.playTestAlarm({
                      title: draft.title, sound: draft.alarmSound, vibrate: draft.alarmVibrate,
                      speakTitle: draft.alarmSpeakTitle, lang: locale,
                    }))
                  } catch { /* ignore */ }
                }}
                className="px-2.5 py-1 rounded-md border border-amber-600/70 bg-amber-900/40 text-xs font-semibold text-amber-100 min-h-[44px]"
              >
                {t("sched.alarmTest")}
              </button>
            </div>
          )}
        </section>
        <div className="flex items-center gap-2">
          <button
            type="submit"
            data-testid="schedule-add-submit"
            disabled={status.kind === "saving" || status.kind === "done"}
            className="px-3 py-1.5 rounded-md bg-emerald-700 text-white hover:bg-emerald-600 disabled:opacity-50"
          >
            {status.kind === "saving" ? S.scheduleSaving : S.addToSchedule}
          </button>
          <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-900">
            {S.cancel}
          </button>
        </div>
        {status.kind === "done" && (
          <p data-testid="schedule-add-done" className="text-emerald-300">
            {S.scheduleAdded}{" "}
            <Link href={status.href} className="underline underline-offset-2">
              {S.scheduleOpen}
            </Link>
          </p>
        )}
        {status.kind === "error" && (
          <p data-testid="schedule-add-error" role="alert" className="text-red-300">
            {status.text}
          </p>
        )}
      </form>
    </section>
  )
}
