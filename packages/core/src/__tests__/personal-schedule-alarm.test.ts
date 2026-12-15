import { describe, expect, it } from "vitest"
import {
  computeAlarmTriggerMs,
  isValidAlarmTriggerAt,
  normalizePersonalScheduleAlarm,
  parseLocalScheduleMs,
  parsePersonalScheduleYaml,
  serializePersonalScheduleYaml,
  validateAndNormalizeItem,
} from "../personal-schedule.js"

describe("personal schedule important alarm", () => {
  it("validates triggerAt format and beforeMinutes range", () => {
    expect(isValidAlarmTriggerAt("2026-12-20T08:50")).toBe(true)
    expect(isValidAlarmTriggerAt("2026-12-20 08:50")).toBe(false)
    expect(isValidAlarmTriggerAt("2026-13-01T08:50")).toBe(false)
    expect(isValidAlarmTriggerAt("2026-12-20T24:00")).toBe(false)
    expect(normalizePersonalScheduleAlarm(undefined)).toEqual({ ok: true, alarm: undefined })
    expect(normalizePersonalScheduleAlarm(null)).toEqual({ ok: true, alarm: undefined })
    expect(normalizePersonalScheduleAlarm({ enabled: true }).ok).toBe(true)
    expect(normalizePersonalScheduleAlarm({ enabled: "yes" }).ok).toBe(false)
    expect(normalizePersonalScheduleAlarm({ enabled: true, beforeMinutes: -1 }).ok).toBe(false)
    expect(normalizePersonalScheduleAlarm({ enabled: true, beforeMinutes: 10081 }).ok).toBe(false)
    expect(normalizePersonalScheduleAlarm({ enabled: true, beforeMinutes: 0 }))
      .toEqual({ ok: true, alarm: { enabled: true, sound: true, vibrate: true, speakTitle: true, beforeMinutes: 0 } })
    expect(normalizePersonalScheduleAlarm({ enabled: true, triggerAt: "bad" }).ok).toBe(false)
  })

  it("computes trigger ms from start minus beforeMinutes, or from triggerAt", () => {
    const base = { id: "ps-1", title: "출발", start: "2026-12-20 09:00", end: "2026-12-20 10:00", allDay: false, memo: "" }
    expect(computeAlarmTriggerMs({ ...base })).toBeNull()
    expect(computeAlarmTriggerMs({ ...base, alarm: { enabled: false, sound: true, vibrate: true, speakTitle: true } })).toBeNull()
    const atStart = computeAlarmTriggerMs({ ...base, alarm: { enabled: true, beforeMinutes: 0, sound: true, vibrate: true, speakTitle: true } })
    expect(atStart).toBe(parseLocalScheduleMs("2026-12-20 09:00"))
    const before10 = computeAlarmTriggerMs({ ...base, alarm: { enabled: true, beforeMinutes: 10, sound: true, vibrate: true, speakTitle: true } })
    expect(before10).toBe(parseLocalScheduleMs("2026-12-20 08:50"))
    const direct = computeAlarmTriggerMs({
      ...base, allDay: true, start: "2026-12-20", end: "2026-12-20",
      alarm: { enabled: true, triggerAt: "2026-12-20T08:50", sound: true, vibrate: true, speakTitle: true },
    })
    expect(direct).toBe(parseLocalScheduleMs("2026-12-20 08:50"))
    // All-day items without an explicit triggerAt never fire.
    expect(computeAlarmTriggerMs({
      ...base, allDay: true, start: "2026-12-20", end: "2026-12-20",
      alarm: { enabled: true, beforeMinutes: 10, sound: true, vibrate: true, speakTitle: true },
    })).toBeNull()
  })

  it("round-trips alarm through validate + YAML serialize + parse", () => {
    const checked = validateAndNormalizeItem({
      title: "출발 준비", start: "2026-12-20 09:00", end: "2026-12-20 10:00", allDay: false, memo: "",
      alarm: { enabled: true, beforeMinutes: 15, sound: true, vibrate: false, speakTitle: true },
    }, 0)
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    const yamlText = serializePersonalScheduleYaml("luke", [checked.item])
    const parsed = parsePersonalScheduleYaml(yamlText, "luke")
    expect(parsed.warnings).toEqual([])
    expect(parsed.items).toEqual([checked.item])
    expect(parsed.items[0].alarm).toMatchObject({ enabled: true, beforeMinutes: 15, vibrate: false })
  })

  it("rejects bad alarm payloads at the item boundary", () => {
    expect(validateAndNormalizeItem({ title: "x", start: "2026-12-20 09:00", alarm: { enabled: true, triggerAt: "내일 아침" } }).ok).toBe(false)
    expect(validateAndNormalizeItem({ title: "x", start: "2026-12-20 09:00", alarm: { enabled: true, beforeMinutes: 20000 } }).ok).toBe(false)
  })
})
