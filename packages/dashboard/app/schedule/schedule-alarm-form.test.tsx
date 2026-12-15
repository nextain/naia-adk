import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nProvider } from "../i18n/provider.tsx"
import { ScheduleAlarmFormSection } from "./ScheduleAlarmFormSection.tsx"
import { emptyAlarmFormState } from "./schedule-view-model.ts"

function render(locale: "ko" | "en", enabled: boolean): string {
  return renderToStaticMarkup(
    <I18nProvider initialLocale={locale}>
      <ScheduleAlarmFormSection
        value={{ ...emptyAlarmFormState(), enabled, beforeMinutes: 10 }}
        onChange={() => {}}
      />
    </I18nProvider>,
  )
}

describe("important alarm form section (r2 regression)", () => {
  it("ko renders the enable checkbox with the bell and preset buttons when enabled", () => {
    const html = render("ko", true)
    assert.match(html, /data-testid="schedule-alarm-section"/)
    assert.match(html, /data-testid="schedule-alarm-enabled"/)
    assert.match(html, /🔔/)
    assert.match(html, /data-testid="schedule-alarm-preset-10"/)
    assert.match(html, /data-testid="schedule-alarm-sound"/)
    assert.match(html, /data-testid="schedule-alarm-vibrate"/)
    assert.match(html, /data-testid="schedule-alarm-speak"/)
    assert.match(html, /data-testid="schedule-alarm-test-btn"/)
    assert.match(html, /10분 전/)
  })

  it("en renders the same controls with English labels", () => {
    const html = render("en", true)
    assert.match(html, /data-testid="schedule-alarm-section"/)
    assert.match(html, /data-testid="schedule-alarm-preset-10"/)
    assert.match(html, /10 min before/)
  })

  it("hides presets and toggles until the alarm is enabled", () => {
    const html = render("ko", false)
    assert.match(html, /data-testid="schedule-alarm-enabled"/)
    assert.doesNotMatch(html, /data-testid="schedule-alarm-preset-10"/)
    assert.doesNotMatch(html, /data-testid="schedule-alarm-sound"/)
  })
})
