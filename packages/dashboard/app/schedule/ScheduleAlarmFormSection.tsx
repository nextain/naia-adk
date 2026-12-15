"use client"

import React from "react"
import { SCHEDULE_ALARM_PRESETS, emptyAlarmFormState, type ScheduleAlarmFormState } from "./schedule-view-model"
import { playTestAlarm } from "./schedule-alarm"
import { useLocale, useT } from "../i18n/provider.tsx"

export interface ScheduleAlarmFormSectionProps {
  value: ScheduleAlarmFormState | undefined | null
  onChange: (next: ScheduleAlarmFormState) => void
  titleForTest?: string
}

function presetLabel(value: number, ko: boolean): string {
  if (value === 0) return ko ? "정시" : "At start"
  if (value === 60) return ko ? "1시간 전" : "1 hour before"
  return ko ? `${value}분 전` : `${value} min before`
}

export function ScheduleAlarmFormSection({ value: rawValue, onChange, titleForTest }: ScheduleAlarmFormSectionProps) {
  const value = rawValue ?? emptyAlarmFormState()
  const locale = useLocale()
  const t = useT()
  const ko = locale !== "en"
  const [testNote, setTestNote] = React.useState<string | null>(null)
  const [customOpen, setCustomOpen] = React.useState(value.mode === "custom")
  React.useEffect(() => { setCustomOpen(value.mode === "custom") }, [value.mode])

  return (
    <section
      data-testid="schedule-alarm-section"
      aria-label={t("sched.alarmSection")}
      className="rounded-lg border border-amber-700/60 bg-amber-950/25 p-3 space-y-2"
    >
      <label className="flex items-center gap-2 cursor-pointer select-none">
        <input
          type="checkbox"
          data-testid="schedule-alarm-enabled"
          checked={value.enabled}
          onChange={(e) => onChange({ ...value, enabled: e.target.checked })}
          className="accent-amber-500 w-4 h-4"
        />
        <span className="text-xs font-bold text-amber-200">
          {t("sched.alarmEnabled")} <span aria-hidden="true">🔔</span>
        </span>
      </label>

      {value.enabled && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("sched.alarmWhen")}>
            {SCHEDULE_ALARM_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                data-testid={`schedule-alarm-preset-${preset}`}
                aria-pressed={!customOpen && value.beforeMinutes === preset}
                onClick={() => { setCustomOpen(false); onChange({ ...value, mode: "preset", beforeMinutes: preset, triggerAt: "" }) }}
                className={`px-2.5 py-1 rounded-md border text-xs font-medium transition-colors ${
                  !customOpen && value.beforeMinutes === preset
                    ? "bg-amber-600 border-amber-400 text-white"
                    : "bg-neutral-900 border-neutral-700 text-neutral-300 hover:text-white"
                }`}
              >
                {presetLabel(preset, ko)}
              </button>
            ))}
            <button
              type="button"
              data-testid="schedule-alarm-preset-custom"
              aria-pressed={customOpen}
              onClick={() => { setCustomOpen(true); onChange({ ...value, mode: "custom" }) }}
              className={`px-2.5 py-1 rounded-md border text-xs font-medium transition-colors ${
                customOpen
                  ? "bg-amber-600 border-amber-400 text-white"
                  : "bg-neutral-900 border-neutral-700 text-neutral-300 hover:text-white"
              }`}
            >
              {t("sched.alarmCustom")}
            </button>
          </div>

          <label className="block text-xs text-neutral-300 space-y-1">
            <span>{t("sched.alarmCustomLabel")}</span>
            <input
              type="datetime-local"
              data-testid="schedule-alarm-trigger-at"
              value={value.triggerAt}
              onChange={(e) => onChange({ ...value, mode: e.target.value ? "custom" : value.mode, triggerAt: e.target.value })}
              onFocus={() => { setCustomOpen(true); if (value.mode !== "custom") onChange({ ...value, mode: "custom" }) }}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-700 bg-neutral-950 text-xs text-white"
            />
          </label>

          <div className="flex flex-wrap items-center gap-3 text-xs text-neutral-200">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="schedule-alarm-sound"
                checked={value.sound}
                onChange={(e) => onChange({ ...value, sound: e.target.checked })}
                className="accent-amber-500"
              />
              {t("sched.alarmSound")}
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="schedule-alarm-vibrate"
                checked={value.vibrate}
                onChange={(e) => onChange({ ...value, vibrate: e.target.checked })}
                className="accent-amber-500"
              />
              {t("sched.alarmVibrate")}
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="schedule-alarm-speak"
                checked={value.speakTitle}
                onChange={(e) => onChange({ ...value, speakTitle: e.target.checked })}
                className="accent-amber-500"
              />
              {t("sched.alarmSpeak")}
            </label>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="schedule-alarm-test-btn"
              onClick={() => {
                const result = playTestAlarm({
                  title: titleForTest ?? "",
                  sound: value.sound,
                  vibrate: value.vibrate,
                  speakTitle: value.speakTitle,
                  lang: locale,
                })
                setTestNote(
                  result.sound || result.vibrated || result.spoken
                    ? t("sched.alarmTestPlayed")
                    : t("sched.alarmTestFallback"),
                )
              }}
              className="px-2.5 py-1 rounded-md border border-amber-600/70 bg-amber-900/40 hover:bg-amber-800/50 text-xs font-semibold text-amber-100 min-h-[44px]"
            >
              {t("sched.alarmTest")}
            </button>
            {testNote && (
              <span data-testid="schedule-alarm-test-note" role="status" className="text-[11px] text-neutral-300">
                {testNote}
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
