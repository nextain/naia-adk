import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { playAlarmChime } from "./schedule-alarm.ts"
import { dueFromPoll, fireAlarmSignals } from "./ScheduleAlarmRunner.tsx"

type CtxState = "running" | "suspended"

function installWindow(state: CtxState, resume: "stay" | "reject"): { resumeCalls: () => number } {
  let resumeCalls = 0
  class MockOscillator {
    type = ""
    frequency = { value: 0 }
    connect() {}
    start() {}
    stop() {}
  }
  class MockGain {
    gain = { setValueAtTime() {}, exponentialRampToValueAtTime() {} }
    connect() {}
  }
  class MockCtx {
    state: CtxState = state
    currentTime = 0
    destination = {}
    createOscillator() { return new MockOscillator() }
    createGain() { return new MockGain() }
    resume() {
      resumeCalls += 1
      if (resume === "reject") return Promise.reject(new Error("autoplay blocked"))
      return Promise.resolve()
    }
    close() { return Promise.resolve() }
  }
  const g = globalThis as unknown as Record<string, unknown>
  const prev = g.window
  g.window = {
    AudioContext: MockCtx,
    setTimeout: (fn: (...args: unknown[]) => void) => 0,
  }
  void prev
  return { resumeCalls: () => resumeCalls }
}

function restoreWindow(prev: unknown): void {
  const g = globalThis as unknown as Record<string, unknown>
  if (prev === undefined) delete g.window
  else g.window = prev
}

function withWindow<T>(state: CtxState, resume: "stay" | "reject", fn: (calls: () => number) => T): T {
  const prev = (globalThis as unknown as Record<string, unknown>).window
  const { resumeCalls } = installWindow(state, resume)
  try {
    return fn(resumeCalls)
  } finally {
    restoreWindow(prev)
  }
}

describe("alarm chime autoplay detection (BLOCKER 3)", () => {
  it("plays when the AudioContext is running", () => {
    withWindow("running", "stay", () => {
      let blocked = 0
      assert.equal(playAlarmChime(() => { blocked += 1 }), true)
      assert.equal(blocked, 0)
    })
  })

  it("reports blocked when the context stays suspended (resume never unlocks)", () => {
    withWindow("suspended", "stay", (resumeCalls) => {
      let blocked = 0
      assert.equal(playAlarmChime(() => { blocked += 1 }), false)
      assert.equal(blocked, 1)
      assert.equal(resumeCalls(), 1)
    })
  })

  it("reports blocked when resume() rejects", () => {
    withWindow("suspended", "reject", () => {
      let blocked = 0
      assert.equal(playAlarmChime(() => { blocked += 1 }), false)
      assert.equal(blocked, 1)
    })
  })

  it("reports blocked when there is no AudioContext at all", () => {
    const g = globalThis as unknown as Record<string, unknown>
    const prev = g.window
    g.window = {}
    try {
      let blocked = 0
      assert.equal(playAlarmChime(() => { blocked += 1 }), false)
      assert.equal(blocked, 1)
    } finally {
      restoreWindow(prev)
    }
  })

  it("fireAlarmSignals forwards the blocked callback so soundBlocked can be set", () => {
    withWindow("suspended", "stay", () => {
      let soundBlocked = false
      const started = fireAlarmSignals(
        { title: "공항 출발", sound: true, vibrate: false, speakTitle: false },
        () => { soundBlocked = true },
      )
      assert.equal(started, false)
      assert.equal(soundBlocked, true)
    })
    withWindow("running", "stay", () => {
      let soundBlocked = false
      const started = fireAlarmSignals(
        { title: "공항 출발", sound: true, vibrate: false, speakTitle: false },
        () => { soundBlocked = true },
      )
      assert.equal(started, true)
      assert.equal(soundBlocked, false)
    })
  })
})

function alarmItem(triggerAt: string) {
  return {
    id: "ps-1", title: "공항 출발", start: "2026-12-20 09:00", allDay: false,
    alarm: { enabled: true as const, triggerAt, sound: true, vibrate: true, speakTitle: false },
  }
}

describe("snoozed alarm survives reload (IMPL_NOTE 4)", () => {
  it("re-fires after snoozedUntil even though fired[id] was recorded", () => {
    const now = new Date(2026, 11, 20, 9, 4, 0).getTime()
    const due = dueFromPoll([alarmItem("2026-12-20T09:00")], now, {
      "ps-1": now - 10 * 60_000,
      "snooze:ps-1": now - 1000,
    })
    assert.ok(due, "snoozed alarm must become due after snoozedUntil")
    assert.equal(due.id, "ps-1")
  })

  it("stays silent while the snooze window is still active", () => {
    const now = new Date(2026, 11, 20, 9, 4, 0).getTime()
    const due = dueFromPoll([alarmItem("2026-12-20T09:00")], now, {
      "ps-1": now - 10 * 60_000,
      "snooze:ps-1": now + 60_000,
    })
    assert.equal(due, null)
  })

  it("stays silent when fired without any snooze", () => {
    const now = new Date(2026, 11, 20, 9, 4, 0).getTime()
    const due = dueFromPoll([alarmItem("2026-12-20T09:00")], now, { "ps-1": now - 10 * 60_000 })
    assert.equal(due, null)
  })

  it("fires a fresh due alarm with an empty fired map", () => {
    const now = new Date(2026, 11, 20, 9, 4, 0).getTime()
    const due = dueFromPoll([alarmItem("2026-12-20T09:00")], now, {})
    assert.ok(due)
    assert.equal(due.id, "ps-1")
  })
})
