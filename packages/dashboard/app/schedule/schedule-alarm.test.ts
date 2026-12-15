import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  alarmFormStateFromItem,
  emptyAlarmFormState,
  formAlarmToInput,
  type FormState,
} from "./schedule-view-model.ts"

describe("important alarm form state", () => {
  it("defaults to disabled with sound/vibrate/speak on", () => {
    assert.deepEqual(emptyAlarmFormState(), {
      enabled: false, mode: "preset", beforeMinutes: 10, triggerAt: "",
      sound: true, vibrate: true, speakTitle: true,
    })
  })

  it("round-trips preset and custom alarms through the form", () => {
    const preset = alarmFormStateFromItem({
      id: "a", title: "t", start: "2026-12-20 09:00", end: "2026-12-20 10:00",
      allDay: false, memo: "",
      alarm: { enabled: true, beforeMinutes: 15, sound: true, vibrate: false, speakTitle: true },
    })
    assert.deepEqual(preset, {
      enabled: true, mode: "preset", beforeMinutes: 15, triggerAt: "",
      sound: true, vibrate: false, speakTitle: true,
    })
    assert.deepEqual(formAlarmToInput(preset), {
      enabled: true, beforeMinutes: 15, sound: true, vibrate: false, speakTitle: true,
    })
    const custom = alarmFormStateFromItem({
      id: "b", title: "t", start: "2026-12-20", end: "2026-12-20",
      allDay: true, memo: "",
      alarm: { enabled: true, triggerAt: "2026-12-20T08:50", sound: false, vibrate: true, speakTitle: true },
    })
    assert.equal(custom.mode, "custom")
    assert.deepEqual(formAlarmToInput(custom), {
      enabled: true, triggerAt: "2026-12-20T08:50", sound: false, vibrate: true, speakTitle: true,
    })
    const disabled = formAlarmToInput(emptyAlarmFormState())
    assert.equal(disabled, undefined)
  })

  it("keeps a full FormState carrying the alarm section", () => {
    const form: FormState = {
      editingId: null, title: "t", allDay: false,
      startDate: "2026-12-20", startTime: "09:00", endDate: "2026-12-20", endTime: "10:00",
      memo: "", alarm: { ...emptyAlarmFormState(), enabled: true, beforeMinutes: 30 },
    }
    assert.equal(form.alarm.beforeMinutes, 30)
    assert.deepEqual(formAlarmToInput(form.alarm)?.beforeMinutes, 30)
  })
})
